# EPUB Reader with TTS

A local EPUB reader with built-in Text-to-Speech, written in Rust. Opens EPUB files in the browser and reads them aloud using the Kokoro TTS model — with synchronized text highlighting.

## Features

- Open EPUB files via file picker (up to 256 MB)
- Read selected text or read continuously from a click position
- Synchronized text highlighting during playback
- Pause / Resume / Stop
- Speed control (0.5× – 2.0×)
- English and German voices
- Scoped CSS per chapter (EPUB styles don't bleed into the UI)
- Automatic WebSocket reconnect

## Architecture

```
Browser (HTML + JS)
    │  file upload (POST /load-epub)
    │  resource requests (GET /resource?path=...)
    │  WebSocket (ws://127.0.0.1:63533/ws)
    ▼
Axum HTTP Server  (src/main.rs)
    │
    ├── EPUB parsing & HTML generation  (src/tts_document_parsing.rs)
    │       epub crate → lol_html transformer → single-page HTML
    │
    └── TTS pipeline  (src/tts_worker.rs + tts_engine.rs)
            text → espeak (IPA) → Kokoro ONNX model → PCM16 audio
            audio chunks streamed via WebSocket to the browser
```

The browser receives raw PCM16 audio over the WebSocket and schedules it with the Web Audio API. Text-chunk metadata (offsets, session ID) arrives as JSON messages on the same socket and is used to drive the highlight.

## Dependencies

### System

- **espeak** — phoneme conversion (text → IPA). Must be in `PATH`.

  ```
  # Arch / Manjaro
  sudo pacman -S espeak-ng

  # Debian / Ubuntu
  sudo apt install espeak-ng
  ```

### Models

Place the model files in the following directories (already tracked via Git LFS):

```
models/
├── kokoro-tts/          # English
│   ├── model.onnx
│   ├── tokenizer.json
│   └── am_michael.bin   # default voice style
└── kokoro-de/           # German
    ├── kokoro-martin.onnx
    └── martin.bin
```

Additional voice style files (`af.bin`, `af_sarah.bin`, `am_adam.bin`, …) can be placed in `models/kokoro-tts/` and referenced by style index.

## Build & Run

```bash
cargo build --release
cargo run --release
```

The server starts on `http://127.0.0.1:63533`. Open that URL in a browser to use the reader.

> **Note:** The ONNX models are loaded at startup. The first synthesis request per session may take a moment while the model warms up.

## Usage

1. Click **Open eBook** and select an `.epub` file.
2. The book loads as a single scrollable page.
3. To read aloud:
   - **Selection** — select text, then click **Play selection** or use the right-click context menu → *Vorlesen*.
   - **From cursor** — click somewhere in the text (a blue cursor marker appears), then click **Play from cursor**.
4. Use the TTS panel at the top to adjust speed and language, or to pause/stop playback.

## Project Structure

```
src/
├── main.rs                   # Axum server, routes, WebSocket handler
├── tts_document_parsing.rs   # EPUB → single-page HTML transformer
├── tts_engine.rs             # Kokoro ONNX inference, espeak IPA, style loader
├── tts_worker.rs             # TTS command queue, worker thread
├── tts_utils.rs              # Sentence splitting
├── types.rs                  # Shared message types (BroadcastMessage)
├── script.js                 # Browser-side audio, UI, WebSocket client
└── stylesheet.css            # Reader styles
```
