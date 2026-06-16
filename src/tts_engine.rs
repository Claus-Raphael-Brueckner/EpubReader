use std::path::Path;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Seek, SeekFrom};
use std::process::Command;
use anyhow::{Result, anyhow};
use ndarray::{Array1, Array2, ArrayD, s};
use byteorder::{LittleEndian, ReadBytesExt};
use ort::{
    session::{
        builder::GraphOptimizationLevel,
        Session,
        SessionOutputs,
        SessionInputValue,
    },
    value::Tensor,
    Error as OrtError,
};

use lazy_static::lazy_static;

const STYLE_DIMENSION: usize = 256;

pub enum ModelVariant {
    English,
    German,
}


/// Führt espeak mit den Flags "-q --ipa" und der gewählten Stimme aus.
pub fn get_ipa_from_espeak(text: &str, voice: &str) -> Result<String> {
    // Befehl: espeak -q --ipa -v <voice> "Eingabetext"
    let output = Command::new("espeak")
        .args(["-q", "--ipa", "-v", voice, text])
        .output()
        .map_err(|e| anyhow!("Konnte espeak nicht ausführen (ist es installiert und im PATH?): {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("espeak-Befehl fehlgeschlagen. Exit-Code: {:?}\nStderr: {}", output.status.code(), stderr));
    }

    let ipa_output = String::from_utf8(output.stdout)
        .map_err(|e| anyhow!("Konnte espeak-Ausgabe nicht als UTF-8 lesen: {}", e))?;

    Ok(ipa_output.trim().to_string())
}


// --- VOKABULAR & TOKENIZER ---

fn create_kokoro_vocab_map() -> HashMap<&'static str, i64> {
    let vocab_data: [(&'static str, i64); 177] = [
        ("$", 0),       (";", 1),       (":", 2),       (",", 3),
        (".", 4),       ("!", 5),       ("?", 6),       ("\u{00a1}", 7),
        ("\u{00bf}", 8),       ("\u{2014}", 9),       ("\u{2026}", 10),
        ("\"", 11),      ("\u{00ab}", 12),      ("\u{00bb}", 13),
        ("\u{201c}", 14),      ("\u{201d}", 15),      (" ", 16),
        ("A", 17),      ("B", 18),      ("C", 19),      ("D", 20),
        ("E", 21),      ("F", 22),      ("G", 23),      ("H", 24),
        ("I", 25),      ("J", 26),      ("K", 27),      ("L", 28),
        ("M", 29),      ("N", 30),      ("O", 31),      ("P", 32),
        ("Q", 33),      ("R", 34),      ("S", 35),      ("T", 36),
        ("U", 37),      ("V", 38),      ("W", 39),      ("X", 40),
        ("Y", 41),      ("Z", 42),      ("a", 43),      ("b", 44),
        ("c", 45),      ("d", 46),      ("e", 47),      ("f", 48),
        ("g", 49),      ("h", 50),      ("i", 51),      ("j", 52),
        ("k", 53),      ("l", 54),      ("m", 55),      ("n", 56),
        ("o", 57),      ("p", 58),      ("q", 59),      ("r", 60),
        ("s", 61),      ("t", 62),      ("u", 63),      ("v", 64),
        ("w", 65),      ("x", 66),      ("y", 67),      ("z", 68),
        ("\u{0251}", 69), ("\u{0250}", 70), ("\u{0252}", 71), ("\u{00e6}", 72),
        ("\u{0253}", 73), ("\u{0299}", 74), ("\u{03b2}", 75), ("\u{0254}", 76),
        ("\u{0255}", 77), ("\u{00e7}", 78), ("\u{0257}", 79), ("\u{0256}", 80),
        ("\u{00f0}", 81), ("\u{02a4}", 82), ("\u{0259}", 83), ("\u{0258}", 84),
        ("\u{025a}", 85), ("\u{025b}", 86), ("\u{025c}", 87), ("\u{025d}", 88),
        ("\u{025e}", 89), ("\u{025f}", 90), ("\u{0284}", 91), ("\u{0261}", 92),
        ("\u{0260}", 93), ("\u{0262}", 94), ("\u{029b}", 95), ("\u{0266}", 96),
        ("\u{0267}", 97), ("\u{0127}", 98), ("\u{0265}", 99), ("\u{029c}", 100),
        ("\u{0268}", 101), ("\u{026a}", 102), ("\u{029d}", 103), ("\u{026d}", 104),
        ("\u{026c}", 105), ("\u{026b}", 106), ("\u{026e}", 107), ("\u{029f}", 108),
        ("\u{0271}", 109), ("\u{026f}", 110), ("\u{0270}", 111), ("\u{014b}", 112),
        ("\u{0273}", 113), ("\u{0272}", 114), ("\u{0274}", 115), ("\u{00f8}", 116),
        ("\u{0275}", 117), ("\u{0278}", 118), ("\u{03b8}", 119), ("\u{0153}", 120),
        ("\u{0276}", 121), ("\u{0298}", 122), ("\u{0279}", 123), ("\u{027a}", 124),
        ("\u{027e}", 125), ("\u{027b}", 126), ("\u{0280}", 127), ("\u{0281}", 128),
        ("\u{027d}", 129), ("\u{0282}", 130), ("\u{0283}", 131), ("\u{0288}", 132),
        ("\u{02a7}", 133), ("\u{0289}", 134), ("\u{028a}", 135), ("\u{028b}", 136),
        ("\u{2c71}", 137), ("\u{028c}", 138), ("\u{0263}", 139), ("\u{0264}", 140),
        ("\u{028d}", 141), ("\u{03c7}", 142), ("\u{028e}", 143), ("\u{028f}", 144),
        ("\u{0291}", 145), ("\u{0290}", 146), ("\u{0292}", 147), ("\u{0294}", 148),
        ("\u{02a1}", 149), ("\u{0295}", 150), ("\u{02a2}", 151), ("\u{01c0}", 152),
        ("\u{01c1}", 153), ("\u{01c2}", 154), ("\u{01c3}", 155), ("\u{02c8}", 156),
        ("\u{02cc}", 157), ("\u{02d0}", 158), ("\u{02d1}", 159), ("\u{02bc}", 160),
        ("\u{02b4}", 161), ("\u{02b0}", 162), ("\u{02b1}", 163), ("\u{02b2}", 164),
        ("\u{02b7}", 165), ("\u{02e0}", 166), ("\u{02e4}", 167), ("\u{02de}", 168),
        ("\u{2193}", 169), ("\u{2191}", 170), ("\u{2192}", 171), ("\u{2197}", 172),
        ("\u{2198}", 173), ("\u{0329}", 175), ("'", 176), ("\u{1d7b}", 177),
    ];
    
    vocab_data.iter().map(|&(s, id)| (s, id)).collect()
}

lazy_static! {
    static ref KOKORO_VOCAB: HashMap<&'static str, i64> = create_kokoro_vocab_map();
}

pub fn ipa_to_vec(ipa_sequence: &str) -> Result<Vec<i64>> {
    let mut input_ids: Vec<i64> = Vec::new();
    
    let start_token_id = *KOKORO_VOCAB.get("$")
        .ok_or_else(|| anyhow!("Fehler: Start-Token '$' nicht im Vokabular gefunden."))?;
    input_ids.push(start_token_id);
    

    for ch in ipa_sequence.chars() {
        let symbol = ch.to_string();
      /*  let mapped_symbol = match ch {
            'ç' => "ʃ", // 'ich' -> 'sch' (klingt oft natürlicher als ein Fehler)
            'x' => "h", // 'ach' -> 'h' (oder versuche ein spanisches 'j' Äquivalent)
            'ʁ' => "r", // deutsches R -> Standard R
            'ɐ' => "ə", // 'er' am Ende -> Schwa-Laut
            _ => symbol.as_str(),
    };*/
        
        if let Some(&id) = KOKORO_VOCAB.get(symbol.as_str()) {
            input_ids.push(id);
        } else {
            println!("WARN: Unbekanntes IPA-Symbol ignoriert: '{}' (Unicode: U+{:X})", ch, ch as u32);
            continue; 
        }
    }

    input_ids.push(start_token_id);

    Ok(input_ids)
}

// --- STYLE-LADER ---

pub fn load_style_vector<P: AsRef<Path>>(style_path: P, index: usize) -> Result<Vec<f32>> {
    let mut file = File::open(style_path.as_ref())
        .map_err(|e| anyhow!("Fehler beim Öffnen der Style-Datei {:?}: {}", style_path.as_ref(), e))?;

    let bytes_per_style = (STYLE_DIMENSION * std::mem::size_of::<f32>()) as u64;
    let file_size = file.metadata()?.len();

    if file_size % bytes_per_style != 0 {
        return Err(anyhow!("Ungültige Größe der Style-Datei: {} Bytes", file_size));
    }

    let num_styles = (file_size / bytes_per_style) as usize;
    if index >= num_styles {
        return Err(anyhow!("Style-Index {} außerhalb des Bereichs [0, {}]", index, num_styles - 1));
    }

    file.seek(SeekFrom::Start(index as u64 * bytes_per_style))?;

    let mut style = Vec::with_capacity(STYLE_DIMENSION);
    for _ in 0..STYLE_DIMENSION {
        style.push(file.read_f32::<LittleEndian>()?);
    }

    Ok(style)
}

// --- KOKORO TTS MODEL ---

pub struct KokoroTtsModel {
    session: Session,
    variant: ModelVariant,
}

impl KokoroTtsModel {
    pub fn new<P: AsRef<Path>>(model_path: P, variant: ModelVariant) -> std::result::Result<Self, OrtError> {
        let session = Session::builder()?
            .with_optimization_level(GraphOptimizationLevel::Level1)?
            .commit_from_file(model_path)?;

        Ok(KokoroTtsModel { session, variant })
    }

    pub fn synthesize_sync(
        &mut self,
        input_ids: Vec<i64>,
        style_vector: Vec<f32>,
        speed_factor: f32,
    ) -> Result<Vec<f32>> {
        let batch_size = 1;
        let sequence_length = input_ids.len();
        let style_dimension = style_vector.len();

        let input_ids_array = Array2::from_shape_vec((batch_size, sequence_length), input_ids)
            .map_err(|_| anyhow!("Failed to reshape input_ids"))?;
        let input_ids_tensor = Tensor::from_array(input_ids_array.into_dyn())?;

        let style_array = Array2::from_shape_vec((batch_size, style_dimension), style_vector)
            .map_err(|_| anyhow!("Failed to reshape style_vector"))?;
        let style_tensor = Tensor::from_array(style_array.into_dyn())?;

        let speed_array = Array1::from_elem(batch_size, speed_factor);
        let speed_tensor = Tensor::from_array(speed_array.into_dyn())?;

        let token_input_name = match self.variant {
            ModelVariant::English => "input_ids",
            ModelVariant::German => "tokens",
        };

        let inputs: Vec<(&str, SessionInputValue<'_>)> = vec![
            (token_input_name, input_ids_tensor.into_dyn().into()),
            ("style", style_tensor.into_dyn().into()),
            ("speed", speed_tensor.into_dyn().into()),
        ];

        let outputs: SessionOutputs = self.session.run(inputs)?;

        let output_array: ArrayD<f32> = outputs[0].try_extract_array()
            .map_err(|e| anyhow!("Fehler beim Extrahieren des Audio-Arrays: {}", e))?
            .into_owned();

        let raw_audio_vector: Array1<f32> = if output_array.ndim() == 2 {
            output_array.slice(s![0, ..]).to_owned()
                .into_dimensionality()
                .map_err(|e| anyhow!("Fehler bei der Dimensionskonvertierung des Audios: {}", e))?
        } else {
            output_array
                .into_dimensionality()
                .map_err(|e| anyhow!("Fehler bei der Dimensionskonvertierung des Audios: {}", e))?
        };

        Ok(raw_audio_vector.to_vec())
    }
}

pub fn initialize_kokoro_model() -> Result<KokoroTtsModel> {
    let model_path = Path::new("models/kokoro-tts/model.onnx");
    if !model_path.exists() {
        return Err(anyhow!("Kokoro Model-Datei nicht gefunden unter {:?}", model_path));
    }
    KokoroTtsModel::new(model_path, ModelVariant::English)
        .map_err(|e| anyhow!("Fehler bei der ONNX-Initialisierung: {:?}", e))
}

pub fn initialize_german_model() -> Result<KokoroTtsModel> {
    let model_path = Path::new("models/kokoro-de/kokoro-martin.onnx");
    if !model_path.exists() {
        return Err(anyhow!("Deutsches Kokoro-Modell nicht gefunden unter {:?}", model_path));
    }
    KokoroTtsModel::new(model_path, ModelVariant::German)
        .map_err(|e| anyhow!("Fehler bei der ONNX-Initialisierung: {:?}", e))
}

