use serde::{Deserialize, Serialize};

/// Message types that can be broadcast to WebSocket clients.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BroadcastMessage {
    /// A chunk of PCM16 audio data.
    Audio {
        /// The PCM16 samples (little-endian).
        #[serde(skip)]
        data: Vec<i16>,
    },
    /// Metadata about a text chunk that will be synthesized next.
    TextChunk {
        /// Monotonically increasing ID of the SPEAK command that produced this chunk.
        session_id: u64,
        /// Index of the chunk within the current utterance.
        chunk_index: usize,
        /// Character offset of this chunk's start within the original text.
        start_offset: usize,
        /// Character offset of this chunk's end within the original text (exclusive).
        end_offset: usize,
        /// The actual text of this chunk.
        text: String,
        /// Total length of the original text (optional, for progress calculation).
        total_length: Option<usize>,
    },
}
