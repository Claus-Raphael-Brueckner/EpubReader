use crate::{tts_engine, tts_utils, types};
use serde::Deserialize;
use std::collections::VecDeque;
use tokio::sync::mpsc;

const SAMPLE_RATE: usize = 24000;
const PADDING_MS: usize = 25;
const PADDING_SAMPLES: usize = (SAMPLE_RATE * PADDING_MS) / 1000;
const NOISE_THRESHOLD: f32 = 0.005;

#[derive(Deserialize, Clone)]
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
    Speak { text: String, settings: TtsSettings },
    AddText { content: String },
    ClearQueue,
    UpdateSettings { settings: TtsSettings },
}

pub struct TtsModule {
    tx: mpsc::UnboundedSender<TtsCommand>,
}

impl TtsModule {
    pub fn new(audio_tx: mpsc::UnboundedSender<types::BroadcastMessage>) -> Self {
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TtsCommand>();

        // Wir nutzen std::thread, da die Inferenz (ONNX/Kokoro) CPU-gebunden ist
        // und Tokio-Executor-Threads nicht blockieren sollte.
        std::thread::spawn(move || {
            let mut model =
                tts_engine::initialize_kokoro_model().expect("Modell-Load fehlgeschlagen");
            let style_path = std::path::Path::new("models/kokoro-tts/am_michael.bin");
            let mut current_style_vec =
                tts_engine::load_style_vector(style_path, 10).expect("Style-Fehler");
            let mut current_settings = TtsSettings::default();
            let mut queue = VecDeque::new();
            let mut current_full_text = String::new();
            let mut current_total_length = 0;
            let mut chunk_counter = 0;

            loop {
                // 1. Befehle abarbeiten (Nicht blockierend)
                while let Ok(cmd) = cmd_rx.try_recv() {
                    match cmd {
                        TtsCommand::Speak { text, settings } => {
                            queue.clear();
                            current_full_text = text.clone();
                            current_total_length = current_full_text.len();
                            chunk_counter = 0;
                            if settings.style_index != current_settings.style_index {
                                if let Ok(s) =
                                    tts_engine::load_style_vector(style_path, settings.style_index)
                                {
                                    current_style_vec = s;
                                }
                            }
                            current_settings = settings;
                            let chunks = tts_utils::split_text_with_offsets(&current_full_text);
                            for (chunk_text, start, end) in chunks {
                                queue.push_back((chunk_text, start, end));
                            }
                        }
                        TtsCommand::AddText { content } => {
                            current_full_text.push_str(&content);
                            current_total_length = current_full_text.len();
                            let chunks = tts_utils::split_text_with_offsets(&content);
                            // Offsets müssen relativ zum Gesamttext sein; split_text_with_offsets gibt Offsets relativ zum content.
                            // Wir müssen sie anpassen, da content an das Ende von current_full_text angehängt wird.
                            let base_offset = current_total_length - content.len();
                            for (chunk_text, start, end) in chunks {
                                let global_start = base_offset + start;
                                let global_end = base_offset + end;
                                queue.push_back((chunk_text, global_start, global_end));
                            }
                        }
                        TtsCommand::UpdateSettings { settings } => {
                            if settings.style_index != current_settings.style_index {
                                if let Ok(s) =
                                    tts_engine::load_style_vector(style_path, settings.style_index)
                                {
                                    current_style_vec = s;
                                }
                            }
                            current_settings = settings;
                        }
                        TtsCommand::ClearQueue => queue.clear(),
                    }
                }

                // 2. Queue abarbeiten
                if let Some((text, start, end)) = queue.pop_front() {
                    if !text.trim().is_empty() {
                        // Sende Metadaten vor der Audio-Synthese
                        let metadata = types::BroadcastMessage::TextChunk {
                            chunk_index: chunk_counter,
                            start_offset: start,
                            end_offset: end,
                            text: text.clone(),
                            total_length: Some(current_total_length),
                        };
                        let _ = audio_tx.send(metadata);
                        chunk_counter += 1;

                        if let Some(audio) = process_audio_sync(
                            &mut model,
                            &text,
                            &current_settings,
                            &current_style_vec,
                        ) {
                            let _ = audio_tx.send(types::BroadcastMessage::Audio { data: audio });
                        }
                    }
                } else {
                    // Wenn nichts zu tun ist, kurz schlafen um CPU zu sparen
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
        });

        Self { tx: cmd_tx }
    }

    pub fn speak(&self, text: String, settings: TtsSettings) {
        let _ = self.tx.send(TtsCommand::Speak { text, settings });
    }

    pub fn enqueue(&self, text: String) {
        let _ = self.tx.send(TtsCommand::AddText { content: text });
    }

    pub fn stop(&self) {
        let _ = self.tx.send(TtsCommand::ClearQueue);
    }

    pub fn update_settings(&self, settings: TtsSettings) {
        let _ = self.tx.send(TtsCommand::UpdateSettings { settings });
    }
}

fn process_audio_sync(
    model: &mut tts_engine::KokoroTtsModel,
    text: &str,
    settings: &TtsSettings,
    style_vec: &Vec<f32>,
) -> Option<Vec<i16>> {
    let ipa = tts_engine::get_ipa_from_espeak(text, &settings.voice).ok()?;
    let ids = tts_engine::ipa_to_vec(&ipa).ok()?;
    let audio_f32 = model
        .synthesize_sync(ids, style_vec.clone(), settings.speed)
        .ok()?;

    let first = audio_f32
        .iter()
        .position(|&s| s.abs() > NOISE_THRESHOLD)
        .unwrap_or(0);
    let last = audio_f32
        .iter()
        .rposition(|&s| s.abs() > NOISE_THRESHOLD)
        .unwrap_or(audio_f32.len());

    let start = first.saturating_sub(PADDING_SAMPLES);
    let end = (last + PADDING_SAMPLES).min(audio_f32.len());

    if start >= end {
        return None;
    }

    Some(
        audio_f32[start..end]
            .iter()
            .map(|&s| (s.clamp(-1.0, 1.0) * 32767.0) as i16)
            .collect(),
    )
}
