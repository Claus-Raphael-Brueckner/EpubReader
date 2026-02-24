use crate::tts_engine; // Zugriff auf die Inferenz-Logik
use serde::Deserialize;


pub struct TtsModule {
    tx: tokio::sync::mpsc::UnboundedSender<TtsCommand>,
}

#[derive(Deserialize)]
pub struct TtsSettings {
    pub voice: String,
    pub speed: f32,
    pub style_index: usize,
}

impl Default for TtsSettings {
    fn default() -> Self {
        Self {
            voice: String::from("en-us"),
            speed: 1.0,
            style_index: 10,
        }
    }
}

pub enum TtsCommand {
    Speak { 
        text: String, 
        settings: TtsSettings 
    },
    Stop,
    ProcessPart(String),
    ClearQueue,
    AddText { content: String },
    UpdateSettings { settings: TtsSettings }
}

impl TtsModule {
	pub fn new(audio_tx: tokio::sync::mpsc::UnboundedSender<Vec<i16>>) -> Self {
	    let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::unbounded_channel::<TtsCommand>();
	
	    std::thread::spawn(move || {
	        let mut model = tts_engine::initialize_kokoro_model().expect("Modell-Load fehlgeschlagen");
	        let style_path = std::path::Path::new("models/kokoro-tts/am_michael.bin");
	        let mut current_style_vec = tts_engine::load_style_vector(style_path, 10)
	            .expect("Style-Vektor konnte nicht geladen werden");
	
	        let mut queue = std::collections::VecDeque::new();
	        let mut current_settings = TtsSettings::default();
	        
	        // Parameter für das Padding
	        const SAMPLE_RATE: usize = 24000;
	        const PADDING_MS: usize = 25;
	        const PADDING_SAMPLES: usize = (SAMPLE_RATE * PADDING_MS) / 1000;
	
	        loop {
	            while let Ok(cmd) = cmd_rx.try_recv() {
	                match cmd {
	                    TtsCommand::Speak { text, settings } => {
	                        queue.clear();
	                        if settings.style_index != current_settings.style_index {
	                            if let Ok(s) = tts_engine::load_style_vector(style_path, settings.style_index) {
	                                current_style_vec = s;
	                            }
	                        }
	                        current_settings = settings;
	                        let parts = split_text_for_streaming(&text);
	                        queue.extend(parts);
	                    }
	                    TtsCommand::AddText { content } => {
	                        let parts = split_text_for_streaming(&content);
	                        queue.extend(parts);
	                    }
	                    TtsCommand::ProcessPart(text) => {
	                        queue.push_back(text);
	                    }
	                    TtsCommand::ClearQueue | TtsCommand::Stop => {
	                        queue.clear();
	                    }
	                    TtsCommand::UpdateSettings { settings } => {
	                        if settings.style_index != current_settings.style_index {
	                            if let Ok(s) = tts_engine::load_style_vector(style_path, settings.style_index) {
	                                current_style_vec = s;
	                            }
	                        }
	                        current_settings = settings;
	                    }
	                }
	            }   
	
	            if let Some(text_to_speak) = queue.pop_front() {
	                if text_to_speak.trim().is_empty() { continue; }
	
	                if let Ok(ipa) = tts_engine::get_ipa_from_espeak(&text_to_speak, &current_settings.voice) {
	                    if let Ok(ids) = tts_engine::ipa_to_vec(&ipa) {
	                        if let Ok(audio_f32) = model.synthesize_sync(ids, current_style_vec.clone(), current_settings.speed) {
	                            
	                            // 1. Finde die echten Audio-Grenzen
	                            let threshold = 0.005;
	                            let first_idx = audio_f32.iter().position(|&s| s.abs() > threshold).unwrap_or(0);
	                            let last_idx = audio_f32.iter().rposition(|&s| s.abs() > threshold).unwrap_or(audio_f32.len());
	
	                            // 2. Padding berechnen (25ms dazu, aber innerhalb der Array-Grenzen bleiben)
	                            let start = first_idx.saturating_sub(PADDING_SAMPLES);
	                            let end = (last_idx + PADDING_SAMPLES).min(audio_f32.len());
	
	                            let trimmed_with_padding = &audio_f32[start..end];
	
	                            // 3. Konvertierung zu i16
	                            let audio_i16: Vec<i16> = trimmed_with_padding.iter()
	                                .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0) as i16)
	                                .collect();
	                        
	                            let _ = audio_tx.send(audio_i16);
	                            continue; 
	                        }
	                    }
	                }
	            }
	            std::thread::sleep(std::time::Duration::from_millis(5));
	        }
	    });
	
	    Self { tx: cmd_tx }
	}

    /*pub fn new(audio_tx: tokio::sync::mpsc::UnboundedSender<Vec<i16>>) -> Self {
        let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::unbounded_channel();

        std::thread::spawn(move || {
            // Modell einmalig laden
            let mut model = tts_engine::initialize_kokoro_model().expect("Modell-Load fehlgeschlagen");


            //while let Some(cmd) = cmd_rx.blocking_recv() {
              //  // ... Inferenz via tts_engine ausführen und via audio_tx senden ...
            //}
			while let Some(cmd) = cmd_rx.blocking_recv() {
			    match cmd {
			        TtsCommand::Speak { text, settings } => {
            			// 1. IPA generieren mit settings.voice
			            if let Ok(ipa) = tts_engine::get_ipa_from_espeak(&text, &settings.voice) {
				            // 2. Tokenisieren
    	        			if let Ok(ids) = tts_engine::ipa_to_vec(&ipa) {
	                     		// 3. Style laden mit settings.style_index
    	                		// (Pfad zum Model-Ordner muss hier bekannt sein)
        	            		let style_path = std::path::Path::new("models/kokoro-tts/am_michael.bin");
            	    	    	if let Ok(style_vec) = tts_engine::load_style_vector(style_path, settings.style_index) {
                	        		// 4. Inferenz mit settings.speed
            	            		if let Ok(audio_f32) = model.synthesize_sync(ids, style_vec, settings.speed) {
        	                    		// 5. Konvertieren & über den audio_tx Kanal zurückschicken
    	                    			let audio_i16 = audio_f32.iter()
				                            .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0) as i16)
            			                	.collect();
                        				let _ = audio_tx.send(audio_i16);
                    				}
                				}
             				}
            			}
        			},
		        TtsCommand::Stop => {
            		// Logik zum Abbrechen, falls implementiert
        		},
                TtsCommand::ProcessPart(_text) => {},
                TtsCommand::ClearQueue => {}
    		}
		}
        });

        Self { tx: cmd_tx }
    }*/
    pub fn speak(&self, text: String, settings: TtsSettings) {
        let cmd = TtsCommand::Speak {
            text,
            settings,
        };
        
        if let Err(e) = self.tx.send(cmd) {
            eprintln!("Fehler beim Senden an TTS-Worker: {}", e);
        }
    }

    pub fn enqueue(&self, text: String) {
        // Wir nutzen hier den vorhandenen Sender, um den Text 
        // an den Hintergrund-Thread zu schicken.
        // Falls Sie ein neues Kommando-Enum für den Worker haben, nutzen Sie dieses.
        let _ = self.tx.send(TtsCommand::ProcessPart(text)); 
    }
    pub fn stop(&self) {
        // Wir sagen dem Worker: Alles löschen, was du noch vorhattest
        let _ = self.tx.send(TtsCommand::ClearQueue);
    }
}

use regex::Regex;

pub fn split_into_sentences(text: &str) -> Vec<String> {
    // Dieser Regex sucht nach Satzendzeichen (. ! ?) gefolgt von Leerzeichen und einem Großbuchstaben
    // Er versucht, einfache Abkürzungen zu ignorieren (negatives Lookbehind für gängige Kürzel)
    // Hinweis: Für eine perfekte Lösung bräuchte man NLP-Libraries, aber das hier reicht meistens.
    let re = Regex::new(r"(?x)
        (?P<sentence>               # Gruppe für den Satz
            .+?                     # Mindestens ein Zeichen (non-greedy)
            (?:                     # Satzende-Logik:
                [.!?]+(?=\s+[A-Z\d]) # Punkt/Ausrufezeichen gefolgt von Leerzeichen + Großbuchstabe
                | \n+                # Oder Zeilenumbrüche
                | $                  # Oder das Ende des Textes
            )
        )
    ").unwrap();

    re.captures_iter(text)
        .map(|cap| cap["sentence"].trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn split_text_for_streaming(text: &str) -> Vec<String> {
    let mut result = Vec::new();
    // 1. Grober Split nach Satzende (. ! ? \n)
    let re_sentence = Regex::new(r"(.+?[.!?\n]+|.+?$)").unwrap();
    
    for cap in re_sentence.captures_iter(text) {
        let sentence = cap[0].trim();
        if sentence.is_empty() { continue; }

        // 2. Sub-Split: Wenn Satz zu lang (> 12 Wörter), am Komma oder Leerzeichen trennen
        let words: Vec<&str> = sentence.split_whitespace().collect();
        if words.len() > 12 {
            let mut current_chunk = Vec::new();
            for word in words {
                current_chunk.push(word);
                // Sobald wir 10 Wörter haben oder ein Komma vorkommt
                if current_chunk.len() >= 10 || word.ends_with(',') {
                    result.push(current_chunk.join(" "));
                    current_chunk.clear();
                }
            }
            if !current_chunk.is_empty() {
                result.push(current_chunk.join(" "));
            }
        } else {
            result.push(sentence.to_string());
        }
    }
    result
}


use std::collections::VecDeque;
use tokio::sync::mpsc;

pub async fn run_worker(
    mut receiver: mpsc::UnboundedReceiver<TtsCommand>,
    audio_tx: mpsc::UnboundedSender<Vec<i16>>,
    // engine: KokoroEngine, // Deine Inferenz-Engine
) {
    let mut queue = VecDeque::new();
    let mut current_settings = TtsSettings::default();

    loop {
        // 1. Nicht-blockierend schauen, ob neue Texte reingekommen sind
        // Wir leeren den Channel komplett in die Queue
        while let Ok(cmd) = receiver.try_recv() {
            match cmd {
                TtsCommand::ProcessPart(text) => {
                    queue.push_back(text);
                },
                TtsCommand::Speak {text, settings} => {
                    queue.clear(); // Bei neuem "Speak" alles Alte verwerfen
                    current_settings = settings;
                    // Den neuen Text splitten und einreihen
                    let parts = split_text_for_streaming(&text);
                    queue.extend(parts);
                }
                TtsCommand::ClearQueue => {
                    queue.clear();
                }
                _ => {}
            }
        }

        // 2. Den nächsten Teil aus der Queue verarbeiten
        if let Some(text_to_process) = queue.pop_front() {
            // SYNC Signal senden (optional, falls du einen Event-Channel hast)
            // println!("Verarbeite jetzt: {}", text_to_process);

            // Inferenz durchführen (das ist der langsame Teil)
            // let samples = engine.infer(&text_to_process, &current_settings);
            
            // Samples sofort abschicken
            // audio_tx.send(samples).ok();
        } else {
            // Wenn die Queue leer ist, kurz warten, um die CPU nicht zu grillen
            tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
        }
    }
}
