use std::path::{Path, PathBuf, Component};

use epub::doc::EpubDoc;
use std::io::BufReader;
use std::fs::File;


use serde::Deserialize;

use axum::{
    extract::{Query, State},
    response::{IntoResponse,Response},
    routing::get,
    http::{header, StatusCode},
    Router,
};
use std::sync::Arc;
use tokio::sync::Mutex;
use std::io::Cursor;
use mime_guess;

use axum::extract::ws::{WebSocketUpgrade, WebSocket, Message};

mod tts_engine;
mod tts_worker;


use crate::tts_worker::TtsSettings;

#[derive(Deserialize)]
struct ResourceQuery {
    path: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE")]
enum IpcCommand {
    Speak { content: String },
    AddText { content: String },    // Dynamisches Nachlegen
    Stop,                           // Sofortiger Abbruch
    UpdateSettings { settings: TtsSettings },
}


use crate::tts_worker::TtsModule;
struct AppState {
    // Mutex ist nötig, da EpubDoc nicht Thread-sicher ist
    doc: Mutex<EpubDoc<Cursor<Vec<u8>>>>,
    epub_path: String,
    tts: TtsModule,
    audio_broadcast_tx: tokio::sync::broadcast::Sender<Vec<i16>>,
}



#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let file_name = "ebook.epub";

    // 1. Audio-Infrastruktur aufbauen
    let (audio_tx, mut audio_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<i16>>();
    let (bcast_tx, _) = tokio::sync::broadcast::channel::<Vec<i16>>(32);
    let tts_module = TtsModule::new(audio_tx);
    let bcast_tx_clone = bcast_tx.clone();

    // Relais-Task: Verteilt Audio vom Worker an alle verbundenen WebSockets
    tokio::spawn(async move {
        while let Some(samples) = audio_rx.recv().await {
            let _ = bcast_tx_clone.send(samples);
        }
    });

    // 2. EPUB Dokument für den State laden
    let data = std::fs::read(file_name).expect("EPUB Datei nicht gefunden");
    let doc = EpubDoc::from_reader(Cursor::new(data)).expect("Fehler beim Parsen");
    
    let shared_state = Arc::new(AppState {
        doc: Mutex::new(doc),
        epub_path: String::from(file_name),
        tts: tts_module,
        audio_broadcast_tx: bcast_tx,
    });

    // 3. Router-Konfiguration
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/resource", get(handle_resource))
        .with_state(shared_state);

    // 4. Server-Start auf festem Port
    let listener = tokio::net::TcpListener::bind("127.0.0.1:63533").await.unwrap();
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
        match get_xhtml(&state.epub_path) {
            Ok(html_content) => {
                return (
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                    html_content,
                ).into_response();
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

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(|socket| handle_socket(socket,state))
}

use futures_util::{sink::SinkExt, stream::StreamExt}; // Nötig für split() und Senden/Empfangen
use tokio::sync::broadcast;

use crate::tts_worker::split_into_sentences;

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    println!("WebView ist verbunden!");

    // 1. Den WebSocket in einen Sender und einen Empfänger aufteilen
    let (mut ws_sender, mut ws_receiver) = socket.split();

    // 2. Den globalen Audio-Kanal abonnieren
    let mut audio_rx = state.audio_broadcast_tx.subscribe();

    // --- TASK 1: Audio-Samples an den Client senden ---
    let mut send_task = tokio::spawn(async move {
        while let Ok(audio_samples) = audio_rx.recv().await {
            // Konvertiere Vec<i16> zu Vec<u8> (Little Endian Byte-Reihenfolge)
            // Jedes i16 belegt 2 Bytes.
            let mut byte_buffer = Vec::with_capacity(audio_samples.len() * 2);
            for sample in audio_samples {
                byte_buffer.extend_from_slice(&sample.to_le_bytes());
            }

            // Versende das binäre Paket über den WebSocket
            if let Err(e) = ws_sender.send(Message::Binary(byte_buffer.into())).await {
                eprintln!("Fehler beim Senden von Audio: {}", e);
                break;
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
                        IpcCommand::Speak { content } => {
                            let settings = TtsSettings {
                                voice: "en-us".to_string(),
                                speed: 1.0,
                                style_index: 0,
                            };
                            // Den TTS-Vorgang anstoßen
                            state_for_recv.tts.speak(content, settings);
                        },
                        IpcCommand::AddText { content } => {
                            let sentences = split_into_sentences(&content);
                            for sentence in sentences {
                                // Hier schieben wir es später in die Queue des TtsModules
                                state_for_recv.tts.enqueue(sentence); 
                            }
                        },
                        IpcCommand::Stop => {
                            state_for_recv.tts.stop();
                        },
                        IpcCommand::UpdateSettings { settings: String } => {

                        },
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

/*async fn handle_socket(mut socket: WebSocket, state: Arc<AppState>) {
    println!("WebView ist verbunden!");

    while let Some(Ok(msg)) = socket.recv().await {
        if let Message::Text(text) = msg {
            if let Ok(cmd) = serde_json::from_str::<IpcCommand>(&text) {
                match cmd {
                    IpcCommand::Speak { content } => {
                        //println!("Empfange Text für Kokoro: {}...", &content[..20.min(content.len())]);
                        let settings = TtsSettings {
                            voice: "de".to_string(),
                            speed: 1.0,
                            style_index: 0,
                        };

                        // Sende den Befehl an den TtsWorker-Thread
                        state.tts.speak(content, settings);
                    }
                }
            }
        }
    }
    println!("WebView Verbindung geschlossen.");
}*/


fn run_app(file_name: &str) -> Result<(), Box<dyn std::error::Error>> {
    let xhtml=get_xhtml(file_name)?;
    println!("{}",xhtml);

    Ok(())
}

fn read_text(payload: serde_json::Value) {
    println!("read_text called!");
}

fn get_xhtml(file_name: &str) -> Result<String, Box<dyn std::error::Error>> {
    let file = File::open(file_name)?;//"ebook.epub")?;
    let reader = BufReader::new(file);
    let mut doc = EpubDoc::from_reader(reader)?;
    let script=include_str!("script.js");
    let stylesheet=include_str!("stylesheet.css");
    let mut html_output = format!(r#"<!DOCTYPE html>
<html lang="de">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>EPUB Reader</title>
<!--<link rel="stylesheet" href="../styles/stylesheet.css">-->

</head>
<body>
<div id="custom-menu" style="display: none; position: absolute; z-index: 1000;">
  <ul>
    <li onclick="read()">Read</li>
  </ul>
</div>
<script>
{script}
</script>
<style>
{stylesheet}
</style>
    <div id="viewer">"#,
    script = script,
    stylesheet = stylesheet);

    let spine_ids: Vec<String> = doc.spine.iter()
        .map(|item| item.idref.clone()) // Hier idref nutzen!
        .collect();
    for (index, spine_id) in spine_ids.into_iter().enumerate() {
        doc.set_current_chapter(index);

        let xhtml_path = doc.get_current_path()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if let Some(xhtml) = doc.get_current_str() {
            //let s=transform_to_shadow_component(xhtml.0.as_str(), &"");
            //let p=extract_stylesheet_paths(xhtml.0.as_str());
            
            let css_relative_paths = extract_stylesheet_paths(xhtml.0.as_str());
            let mut combined_css = String::new();
            for rel_path in css_relative_paths {
                 // 2. Pfad normalisieren (relativ zu xhtml_path)
                let abs_css_path = resolve_path(xhtml_path.as_str(), &rel_path);
            
                // 3. CSS aus dem EPUB laden
                // // Korrigiert: get_resource_by_path gibt direkt das Vec<u8> zurück
                if let Some(css_bytes) = doc.get_resource_by_path(&abs_css_path) {
                    if let Ok(css_text) = String::from_utf8(css_bytes) {
                        combined_css.push_str(&css_text);
                        combined_css.push_str("\n");
                    }
                }
            }
            let combined_css=sanitize_css_units(&combined_css);
            let component = transform_to_shadow_component(xhtml.0.as_str(), &combined_css, &spine_id, &xhtml_path);
            //chapter_index += 1;
            html_output.push_str(&component);
        }
    }
    html_output.push_str(r#"
    </div>
</body>
</html>"#);

   // Ok(())
   Ok(html_output)
}


use lol_html::{element, HtmlRewriter, Settings};
use std::cell::RefCell;
use std::rc::Rc;

pub fn transform_to_shadow_component(xhtml: &str, css_content: &str, index: &str, current_xhtml_path: &str) -> String {
    let id = format!("chapter-scope-{}", index);
    let body_classes = Rc::new(RefCell::new(String::new()));
    let body_content = Rc::new(RefCell::new(Vec::new()));
    
    // 1. Schritt: Body-Inhalt und Klassen extrahieren
    {
        let body_classes_inner = Rc::clone(&body_classes);
        let body_content_inner = Rc::clone(&body_content);
        
        let mut rewriter = HtmlRewriter::new(
            Settings {
                element_content_handlers: vec![
                    // WICHTIG: html nicht löschen, sonst verschwindet alles darin.
                    // Stattdessen nur die Tags selbst entfernen.
                    element!("html", |el| {
                        el.remove_and_keep_content();
                        Ok(())
                    }),
                    // Head und dessen gesamte Kinder (meta, link, title) entfernen.
                    element!("head", |el| {
                        el.remove();
                        Ok(())
                    }),
                    element!("body", |el| {
                        // Klassen des Body-Tags für den späteren Kontext sichern
                        if let Some(cls) = el.get_attribute("class") {
                            *body_classes_inner.borrow_mut() = cls;
                        }
                        // Wir entfernen nur die <body></body> Tags, behalten aber den Inhalt
                        el.remove_and_keep_content();
                        Ok(())
                    }),
                    element!("img", |el| {
                        if let Some(src) = el.get_attribute("src") {
                            let absolute_path = resolve_path(current_xhtml_path, &src);
        
                            // Den Pfad so umschreiben, dass der Server ihn ausliefern kann
                            // z.B. /resource?path=OEBPS/Images/cover.jpg
                            let new_src = format!("/resource?path={}", absolute_path); 
                            el.set_attribute("src", &new_src)?;
                        }
                        Ok(())
                    }),
                    element!("a", |el| {
                        // Wir entfernen das href-Attribut komplett.
                        // Das macht den Link zu einem einfachen <span>-ähnlichen Element.
                        el.remove_attribute("href");
                        Ok(())
                    }),
                ],
                ..Settings::default()
            },
            |c: &[u8]| body_content_inner.borrow_mut().extend_from_slice(c),
        );

        // Falls das XHTML ein XML-Processing-Instruction (<?xml...?>) hat, 
        // wird lol-html dies als Kommentar oder Text behandeln. 
        // Für sauberes HTML-Streaming ist das meist unproblematisch.
        rewriter.write(xhtml.as_bytes()).unwrap();
        rewriter.end().unwrap();
    }

    let final_body_content = String::from_utf8(body_content.borrow().clone())
        .unwrap_or_else(|_| "Fehler beim Dekodieren des Inhalts".to_string());
    
    let classes = body_classes.borrow();
    let re_body = Regex::new(r"\bbody\b").unwrap();
    let safe_css = re_body.replace_all(css_content, ":scope").into_owned();

    // 2. Schritt: Zusammenbau im Shadow DOM Format
    // Das trim() entfernt überflüssige Whitespaces vom Anfang/Ende des extrahierten Bodys.
    format!(
        r#"<div id="{id}" class="chapter-wrapper">
  <!--<template shadowrootmode="open">-->
    <style>
@scope (#{id}) {{
{safe_css}
}}
    </style>
    <div class="epub-body-context {classes}">
{body}
    </div>
<!--  </template>-->
</div>"#,
        id=id,
        safe_css=safe_css, 
        classes=*classes,
        body=final_body_content.trim()
    )
}

pub fn extract_stylesheet_paths(xhtml: &str) -> Vec<String> {
    let paths = Rc::new(RefCell::new(Vec::new()));

    {
        let paths_inner = Rc::clone(&paths);
        let mut rewriter = HtmlRewriter::new(
            Settings {
                element_content_handlers: vec![
                    element!("link[rel='stylesheet']", |el| {
                        if let Some(href) = el.get_attribute("href") {
                            paths_inner.borrow_mut().push(href);
                        }
                        Ok(())
                    }),
                    // Alternative für manche EPUBs, die nur den Typ angeben
                    element!("link[type='text/css']", |el| {
                        if let Some(href) = el.get_attribute("href") {
                            let mut p = paths_inner.borrow_mut();
                            if !p.contains(&href) {
                                p.push(href);
                            }
                        }
                        Ok(())
                    }),
                ],
                ..Settings::default()
            },
            |_: &[u8]| {}, // Wir brauchen den Output-Stream hier nicht
        );

        // Wir ignorieren Fehler beim Schreiben, da wir nur extrahieren
        let _ = rewriter.write(xhtml.as_bytes());
        let _ = rewriter.end();
    }

    // Wandelt den RefCell-Inhalt in einen normalen Vec<String> um
    let result = paths.borrow().clone();
    result
}

fn resolve_path(current_xhtml_path: &str, relative_css_path: &str) -> String {
    let base = Path::new(current_xhtml_path).parent().unwrap_or(Path::new(""));
    let joined = base.join(relative_css_path);
    
    let mut result = PathBuf::new();
    
    for component in joined.components() {
        match component {
            Component::ParentDir => {
                // Bei ".." gehen wir eine Ebene zurück
                result.pop();
            }
            Component::CurDir => {
                // "." wird einfach ignoriert
            }
            Component::Normal(c) => {
                // Normaler Ordner- oder Dateiname
                result.push(c);
            }
            Component::RootDir | Component::Prefix(_) => {
                // EPUB-interne Pfade sind meist relativ zum Archiv-Root, 
                // daher behandeln wir Root wie einen normalen Startpunkt.
                result.push(component);
            }
        }
    }
    
    result.to_str().unwrap_or("").to_string()
}

use regex::Regex;

pub fn sanitize_css_units(css: &str) -> String {
    // Sucht nach: (Zahl)(vh) aber nur wenn danach ein Ende-Zeichen kommt
    // Verhindert Treffer in .klasse-vh oder aktivhormon
    let re = Regex::new(r"(\d+(?:\.\d+)?)\s*vh\b").unwrap();
    
    // Wir ersetzen vh durch cqh (Container Query Height)
    // Damit orientiert sich das Bild an der Höhe des Kapitels
    re.replace_all(css, "$1cqh").into_owned()
}
