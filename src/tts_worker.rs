use crate::{tts_engine, tts_utils, types};
use serde::Deserialize;
use std::collections::VecDeque;
use tokio::sync::mpsc;
use ort;

const SAMPLE_RATE: usize = 24000;
const PADDING_MS: usize = 25;
const PADDING_SAMPLES: usize = (SAMPLE_RATE * PADDING_MS) / 1000;
const NOISE_THRESHOLD: f32 = 0.005;

fn default_language() -> String { String::from("en") }

#[derive(Deserialize, Clone)]
pub struct TtsSettings {
    pub voice: String,
    pub speed: f32,
    pub style_index: usize,
    #[serde(default = "default_language")]
    pub language: String, // "en" oder "de"
}

impl Default for TtsSettings {
    fn default() -> Self {
        Self {
            voice: String::from("en-us"),
            speed: 1.0,
            style_index: 10,
            language: String::from("en"),
        }
    }
}

fn style_path_for(language: &str) -> &'static std::path::Path {
    match language {
        "de" => std::path::Path::new("models/kokoro-de/martin.bin"),
        _    => std::path::Path::new("models/kokoro-tts/am_michael.bin"),
    }
}

pub enum TtsCommand {
    Speak { session_id: u64, text: String, settings: TtsSettings },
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
            ort::init().with_name("kokoro-tts-inference").commit();
            let mut model_en =
                tts_engine::initialize_kokoro_model().expect("Englisches Modell nicht ladbar");
            let mut model_de =
                tts_engine::initialize_german_model().expect("Deutsches Modell nicht ladbar");
            let mut current_settings = TtsSettings::default();
            let mut current_style_vec =
                tts_engine::load_style_vector(style_path_for(&current_settings.language), current_settings.style_index)
                    .expect("Style-Fehler");
            let mut queue: VecDeque<(String, usize, usize)> = VecDeque::new();
            let mut current_full_text = String::new();
            let mut current_total_length = 0;
            let mut chunk_counter = 0;
            let mut current_session_id: u64 = 0;

            // Drain the command channel and apply all pending commands.
            // Returns the session_id that was active after draining.
            let drain_commands = |cmd_rx: &mut mpsc::UnboundedReceiver<TtsCommand>,
                                  queue: &mut VecDeque<(String, usize, usize)>,
                                  current_full_text: &mut String,
                                  current_total_length: &mut usize,
                                  chunk_counter: &mut usize,
                                  current_session_id: &mut u64,
                                  current_settings: &mut TtsSettings,
                                  current_style_vec: &mut Vec<f32>| {
                while let Ok(cmd) = cmd_rx.try_recv() {
                    match cmd {
                        TtsCommand::Speak { session_id, text, settings } => {
                            queue.clear();
                            *current_session_id = session_id;
                            *current_full_text = text.clone();
                            *current_total_length = current_full_text.len();
                            *chunk_counter = 0;
                            let style_changed = settings.style_index != current_settings.style_index
                                || settings.language != current_settings.language;
                            if style_changed {
                                if let Ok(s) = tts_engine::load_style_vector(
                                    style_path_for(&settings.language),
                                    settings.style_index,
                                ) {
                                    *current_style_vec = s;
                                }
                            }
                            *current_settings = settings;
                            let chunks = tts_utils::split_text_with_offsets(current_full_text);
                            for (chunk_text, start, end) in chunks {
                                queue.push_back((chunk_text, start, end));
                            }
                        }
                        TtsCommand::AddText { content } => {
                            current_full_text.push_str(&content);
                            *current_total_length = current_full_text.len();
                            let base_offset = *current_total_length - content.len();
                            let chunks = tts_utils::split_text_with_offsets(&content);
                            for (chunk_text, start, end) in chunks {
                                queue.push_back((chunk_text, base_offset + start, base_offset + end));
                            }
                        }
                        TtsCommand::UpdateSettings { settings } => {
                            let style_changed = settings.style_index != current_settings.style_index
                                || settings.language != current_settings.language;
                            if style_changed {
                                if let Ok(s) = tts_engine::load_style_vector(
                                    style_path_for(&settings.language),
                                    settings.style_index,
                                ) {
                                    *current_style_vec = s;
                                }
                            }
                            *current_settings = settings;
                        }
                        TtsCommand::ClearQueue => {
                            queue.clear();
                        }
                    }
                }
            };

            loop {
                drain_commands(
                    &mut cmd_rx, &mut queue, &mut current_full_text,
                    &mut current_total_length, &mut chunk_counter, &mut current_session_id,
                    &mut current_settings, &mut current_style_vec,
                );

                if let Some((text, start, end)) = queue.pop_front() {
                    if !text.trim().is_empty() {
                        let chunk_session = current_session_id;

                        let model = match current_settings.language.as_str() {
                            "de" => &mut model_de,
                            _    => &mut model_en,
                        };
                        let audio = process_audio_sync(model, &text, &current_settings, &current_style_vec);

                        // Re-drain after blocking synthesis: a new SPEAK may have arrived.
                        drain_commands(
                            &mut cmd_rx, &mut queue, &mut current_full_text,
                            &mut current_total_length, &mut chunk_counter, &mut current_session_id,
                            &mut current_settings, &mut current_style_vec,
                        );

                        // Send TextChunk + Audio together, and only if synthesis succeeded
                        // and the session is still current. This guarantees 1:1 pairing so
                        // the client's metadata queue never drifts out of sync.
                        if chunk_session == current_session_id {
                            if let Some(data) = audio {
                                let _ = audio_tx.send(types::BroadcastMessage::TextChunk {
                                    session_id: chunk_session,
                                    chunk_index: chunk_counter,
                                    start_offset: start,
                                    end_offset: end,
                                    text: text.clone(),
                                    total_length: Some(current_total_length),
                                });
                                chunk_counter += 1;
                                let _ = audio_tx.send(types::BroadcastMessage::Audio { data });
                            }
                        }
                    }
                } else {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
        });

        Self { tx: cmd_tx }
    }

    pub fn speak(&self, session_id: u64, text: String, settings: TtsSettings) {
        let _ = self.tx.send(TtsCommand::Speak { session_id, text, settings });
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
