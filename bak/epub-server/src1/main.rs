use std::fs;
use std::io;
use std::path::{Path, PathBuf, Component};
use tempfile::{tempdir, TempDir};
use zip::ZipArchive;
use scraper::{Html, Selector};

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

#[derive(Deserialize)]
struct ResourceQuery {
    path: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE")]
enum IpcCommand {
    Speak { content: String },
}

struct AppState {
    // Mutex ist nötig, da EpubDoc nicht Thread-sicher ist
    doc: Mutex<EpubDoc<Cursor<Vec<u8>>>>,
    epub_path: String,
}

pub struct TempArchive {
    // Das Feld muss erhalten bleiben, damit der Drop-Handler nicht feuert
    _tmp_dir: TempDir,
    path: PathBuf,
}

impl TempArchive {
    /// Erstellt ein temporäres Verzeichnis und entpackt das ZIP dort hinein
    pub fn extract_new(zip_path: impl AsRef<Path>) -> io::Result<Self> {
        let tmp_dir = tempdir()?;
        let path = tmp_dir.path().to_path_buf();

        let file = fs::File::open(zip_path)?;
        let mut archive = ZipArchive::new(file)?;

        for i in 0..archive.len() {
            let mut file = archive.by_index(i)?;
            let outpath = match file.enclosed_name() {
                Some(p) => path.join(p),
                None => continue,
            };

            if file.is_dir() {
                fs::create_dir_all(&outpath)?;
            } else {
                if let Some(p) = outpath.parent() {
                    fs::create_dir_all(p)?;
                }
                let mut outfile = fs::File::create(&outpath)?;
                io::copy(&mut file, &mut outfile)?;
            }
        }

        Ok(Self { _tmp_dir: tmp_dir, path })
    }

    /// Gibt den Pfad zum entpackten Archiv zurück
    pub fn path(&self) -> &Path {
        &self.path
    }
}

//fn main() -> io::Result<()> {
#[tokio::main]
async fn main() ->  Result<(), Box<dyn std::error::Error>> {
    // Die main bleibt extrem sauber
    let file_name="ebook.epub";
    let archive = TempArchive::extract_new(file_name.clone())?;

    //println!("Archiv bereit unter: {:?}", archive.path());

    run_app(&archive, file_name)?;

    //println!("Programm endet, Archiv wird jetzt gelöscht.");
    
    let data = std::fs::read(file_name).expect("EPUB Datei nicht gefunden");
    let doc = EpubDoc::from_reader(Cursor::new(data)).expect("Fehler beim Parsen");
    
    let shared_state = Arc::new(AppState {
        doc: Mutex::new(doc),
        epub_path: String::from(file_name)
    });

    // 2. Router aufsetzen
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/resource", get(handle_resource))
        .with_state(shared_state);

    // 3. Dynamischen Port finden (0 bedeutet: OS wählt freien Port)
    let listener = tokio::net::TcpListener::bind("127.0.0.1:63533").await.unwrap();
    let addr = listener.local_addr().unwrap();
    println!("Test-Server läuft auf: http://{}", addr);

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
    State(_state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(|socket| handle_socket(socket))
}

async fn handle_socket(mut socket: WebSocket) {
    println!("WebView ist verbunden!");

    while let Some(Ok(msg)) = socket.recv().await {
        if let Message::Text(text) = msg {
            if let Ok(cmd) = serde_json::from_str::<IpcCommand>(&text) {
                match cmd {
                    IpcCommand::Speak { content } => {
                        println!("Empfange Text für Kokoro: {}...", &content[..20.min(content.len())]);
                        // Hier kommt später dein Channel-Sender für Kokoro rein
                    }
                }
            }
        }
    }
    println!("WebView Verbindung geschlossen.");
}


fn run_app(archive: &TempArchive, file_name: &str) -> Result<(), Box<dyn std::error::Error>> {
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
        doc.set_current_page(index);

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
            let mut combined_css=sanitize_css_units(&combined_css);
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

fn rewrite_css(stylesheet_path: &str, id: &str) -> String {
    let css = fs::read_to_string(stylesheet_path).unwrap_or_default();
    let mut rewritten = String::new();
    
    // Wir teilen das CSS grob in Blöcke auf. 
    // Ein echter Parser wäre sicherer, aber für EPUB-Konformität reicht oft dies:
    let mut parts = css.split('}');
    
    for part in parts {
        if part.trim().is_empty() { continue; }
        
        let sub_parts: Vec<&str> = part.split('{').collect();
        if sub_parts.len() != 2 {
            rewritten.push_str(part); // Fallback für fehlerhaftes CSS
            continue;
        }

        let selectors = sub_parts[0];
        let declarations = sub_parts[1];
        
        // Selektoren umschreiben
        let new_selectors: Vec<String> = selectors
            .split(',')
            .map(|s| {
                let s = s.trim();
                if s.is_empty() { return s.to_string(); }
                
                // 1. Ersetze 'body' durch die ID
                // 2. Präfixe alles andere mit der ID
                if s == "body" || s == "html" {
                    format!("#{}", id)
                } else if s.starts_with("body ") {
                    s.replace("body", &format!("#{}", id))
                } else {
                    format!("#{} {}", id, s)
                }
            })
            .collect();

        rewritten.push_str(&new_selectors.join(", "));
        rewritten.push_str(" {");
        rewritten.push_str(declarations);
        rewritten.push_str("}\n");
    }
    
    rewritten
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
