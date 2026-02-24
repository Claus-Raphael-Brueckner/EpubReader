#![allow(clippy::collapsible_if)]

use epub::doc::EpubDoc;

use serde::{Deserialize, Serialize};
use std::fs;

use axum::{
    Router,
    extract::{Json, Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use std::io::Cursor;
use std::sync::Arc;
use tokio::sync::Mutex;

use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};

mod tts_document_parsing;
mod tts_engine;
mod tts_utils;
mod tts_worker;
mod types;

use crate::tts_document_parsing::get_xhtml;
use crate::tts_utils::split_into_sentences;
use crate::tts_worker::TtsSettings;
use crate::types::BroadcastMessage;
use base64::Engine;

#[derive(Deserialize)]
struct ResourceQuery {
    path: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE")]
enum IpcCommand {
    Speak {
        content: String,
        settings: TtsSettings,
    },
    AddText {
        content: String,
    }, // Dynamisches Nachlegen
    Stop, // Sofortiger Abbruch
    UpdateSettings {
        settings: TtsSettings,
    },
}

#[derive(Deserialize)]
struct LoadEpubRequest {
    filename: String,
    content: String, // base64 encoded EPUB content
}

use crate::tts_worker::TtsModule;
struct AppState {
    // Mutex ist nötig, da EpubDoc nicht Thread-sicher ist
    doc: Mutex<EpubDoc<Cursor<Vec<u8>>>>,
    epub_path: Mutex<String>,
    tts: TtsModule,
    audio_broadcast_tx: tokio::sync::broadcast::Sender<BroadcastMessage>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let file_name = "ebook.epub";

    // 1. Audio-Infrastruktur aufbauen
    let (audio_tx, mut audio_rx) = tokio::sync::mpsc::unbounded_channel::<BroadcastMessage>();
    let (bcast_tx, _) = tokio::sync::broadcast::channel::<BroadcastMessage>(32);
    let tts_module = TtsModule::new(audio_tx);
    let bcast_tx_clone = bcast_tx.clone();

    // Relais-Task: Verteilt Nachrichten vom Worker an alle verbundenen WebSockets
    tokio::spawn(async move {
        while let Some(message) = audio_rx.recv().await {
            let _ = bcast_tx_clone.send(message);
        }
    });

    // 2. EPUB Dokument für den State laden
    let data = std::fs::read(file_name).expect("EPUB Datei nicht gefunden");
    let doc = EpubDoc::from_reader(Cursor::new(data)).expect("Fehler beim Parsen");

    let shared_state = Arc::new(AppState {
        doc: Mutex::new(doc),
        epub_path: Mutex::new(String::from(file_name)),
        tts: tts_module,
        audio_broadcast_tx: bcast_tx,
    });

    // 3. Router-Konfiguration
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/resource", get(handle_resource))
        .route("/load-epub", post(load_epub_handler))
        .with_state(shared_state);

    // 4. Server-Start auf festem Port
    let listener = tokio::net::TcpListener::bind("127.0.0.1:63533")
        .await
        .unwrap();
    println!("Server bereit: http://127.0.0.1:63533/resource?path=reader.html");

    axum::serve(listener, app).await.unwrap();

    Ok(())
}

async fn handle_resource(
    Query(params): Query<ResourceQuery>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    if params.path == "reader.html" {
        // Wir nutzen den Pfad aus dem State
        let epub_path = state.epub_path.lock().await;
        match get_xhtml(&epub_path) {
            Ok(html_content) => {
                return (
                    [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                    html_content,
                )
                    .into_response();
            }
            Err(e) => {
                eprintln!("Fehler in get_xhtml: {}", e);
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }

    // Sperre den Mutex, um auf das EpubDoc zuzugreifen
    let mut doc = state.doc.lock().await;

    // Wir nutzen get_resource_by_path, um die Bytes direkt zu laden
    match doc.get_resource_by_path(&params.path) {
        Some(bytes) => {
            // Bestimme den MIME-Type anhand der Dateiendung im Pfad
            let mime = mime_guess::from_path(&params.path).first_or_octet_stream();

            // Baue die Response mit korrektem Header
            Response::builder()
                .header(header::CONTENT_TYPE, mime.to_string())
                // Cache-Control ist sinnvoll, damit der Browser Bilder nicht jedes Mal neu lädt
                .header(header::CACHE_CONTROL, "max-age=3600")
                .body(axum::body::Body::from(bytes))
                .unwrap()
        }
        None => {
            // Falls der Pfad im EPUB nicht existiert
            eprintln!("Ressource nicht gefunden: {}", params.path);
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

#[derive(Serialize)]
struct LoadEpubResponse {
    success: bool,
    filename: String,
}

async fn load_epub_handler(
    State(state): State<Arc<AppState>>,
    Json(request): Json<LoadEpubRequest>,
) -> impl IntoResponse {
    println!("Loading EPUB: {}", request.filename);

    // Decode base64 content
    let epub_bytes = match base64::engine::general_purpose::STANDARD.decode(&request.content) {
        Ok(bytes) => bytes,
        Err(e) => {
            eprintln!("Failed to decode base64 EPUB content: {}", e);
            return (
                StatusCode::BAD_REQUEST,
                Json(LoadEpubResponse {
                    success: false,
                    filename: request.filename,
                }),
            )
                .into_response();
        }
    };

    // Create temporary file path
    let temp_filename = format!(
        "temp_{}.epub",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );

    // Write EPUB to temporary file
    if let Err(e) = fs::write(&temp_filename, &epub_bytes) {
        eprintln!("Failed to write EPUB file: {}", e);
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(LoadEpubResponse {
                success: false,
                filename: request.filename,
            }),
        )
            .into_response();
    }

    // Try to load the EPUB
    let doc_result = EpubDoc::from_reader(Cursor::new(epub_bytes));

    match doc_result {
        Ok(doc) => {
            // Clean up old temporary file if it exists
            {
                let old_epub_path = state.epub_path.lock().await;
                if old_epub_path.starts_with("temp_") && old_epub_path.ends_with(".epub") {
                    if let Err(e) = fs::remove_file(&*old_epub_path) {
                        eprintln!(
                            "Warning: Failed to remove old temp file {}: {}",
                            old_epub_path, e
                        );
                    } else {
                        println!("Removed old temporary file: {}", old_epub_path);
                    }
                }
            }

            // Update the application state
            let mut state_doc = state.doc.lock().await;
            *state_doc = doc;
            drop(state_doc); // Release lock

            // Update EPUB path in state
            let mut epub_path = state.epub_path.lock().await;
            *epub_path = temp_filename.clone();
            drop(epub_path);

            println!("Successfully loaded EPUB: {}", request.filename);

            (
                StatusCode::OK,
                Json(LoadEpubResponse {
                    success: true,
                    filename: request.filename,
                }),
            )
                .into_response()
        }
        Err(e) => {
            eprintln!("Failed to parse EPUB: {}", e);
            // Clean up temporary file
            let _ = fs::remove_file(&temp_filename);

            (
                StatusCode::BAD_REQUEST,
                Json(LoadEpubResponse {
                    success: false,
                    filename: request.filename,
                }),
            )
                .into_response()
        }
    }
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<Arc<AppState>>) -> impl IntoResponse {
    ws.on_upgrade(|socket| handle_socket(socket, state))
}

use futures_util::{sink::SinkExt, stream::StreamExt}; // Nötig für split() und Senden/Empfangen

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    println!("WebView ist verbunden!");

    // 1. Den WebSocket in einen Sender und einen Empfänger aufteilen
    let (mut ws_sender, mut ws_receiver) = socket.split();

    // 2. Den globalen Audio-Kanal abonnieren
    let mut audio_rx = state.audio_broadcast_tx.subscribe();

    // --- TASK 1: Audio- und Metadaten an den Client senden ---
    let mut send_task = tokio::spawn(async move {
        while let Ok(message) = audio_rx.recv().await {
            match message {
                BroadcastMessage::Audio { data } => {
                    // Konvertiere Vec<i16> zu Vec<u8> (Little Endian Byte-Reihenfolge)
                    let mut byte_buffer = Vec::with_capacity(data.len() * 2);
                    for sample in data {
                        byte_buffer.extend_from_slice(&sample.to_le_bytes());
                    }
                    // Versende das binäre Paket über den WebSocket
                    if let Err(e) = ws_sender.send(Message::Binary(byte_buffer.into())).await {
                        eprintln!("Fehler beim Senden von Audio: {}", e);
                        break;
                    }
                }
                BroadcastMessage::TextChunk {
                    chunk_index,
                    start_offset,
                    end_offset,
                    text,
                    total_length,
                } => {
                    // Versende Metadaten als JSON
                    let json = serde_json::json!({
                        "type": "text_chunk",
                        "chunk_index": chunk_index,
                        "start_offset": start_offset,
                        "end_offset": end_offset,
                        "text": text,
                        "total_length": total_length,
                    });
                    if let Err(e) = ws_sender
                        .send(Message::Text(Utf8Bytes::from(json.to_string())))
                        .await
                    {
                        eprintln!("Fehler beim Senden von Metadaten: {}", e);
                        break;
                    }
                }
            }
        }
    });

    // --- TASK 2: Befehle vom Client empfangen ---
    let state_for_recv = state.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws_receiver.next().await {
            if let Message::Text(text) = msg {
                if let Ok(cmd) = serde_json::from_str::<IpcCommand>(&text) {
                    match cmd {
                        IpcCommand::Speak { content, settings } => {
                            // Den TTS-Vorgang anstoßen
                            state_for_recv.tts.speak(content, settings);
                        }
                        IpcCommand::AddText { content } => {
                            let sentences = split_into_sentences(&content);
                            for sentence in sentences {
                                // Hier schieben wir es später in die Queue des TtsModules
                                state_for_recv.tts.enqueue(sentence);
                            }
                        }
                        IpcCommand::Stop => {
                            state_for_recv.tts.stop();
                        }
                        IpcCommand::UpdateSettings { settings } => {
                            state_for_recv.tts.update_settings(settings);
                        }
                    }
                }
            }
        }
    });

    // 3. Warten, bis einer der beiden Tasks beendet wird (z.B. durch Verbindungsabbruch)
    tokio::select! {
        _ = (&mut send_task) => {
            println!("Audio-Send-Task beendet.");
            recv_task.abort();
        },
        _ = (&mut recv_task) => {
            println!("Nachrichten-Empfangs-Task beendet.");
            send_task.abort();
        },
    }

    println!("WebView Verbindung geschlossen.");
}
