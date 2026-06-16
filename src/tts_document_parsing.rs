use lol_html::{element, HtmlRewriter, Settings};
use std::cell::RefCell;
use std::rc::Rc;
use std::path::{Path, PathBuf, Component};
use epub::doc::EpubDoc;
use std::io::Cursor;
use regex::Regex;

pub fn get_welcome_html() -> String {
    format!(
        r#"<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <title>EPUB Reader</title>
  <style>
    * {{ box-sizing: border-box; margin: 0; padding: 0; }}
    body {{
      display: flex; align-items: center; justify-content: center;
      min-height: 100vh; background: #f0f0f0; font-family: sans-serif;
    }}
    .open-btn {{
      background: #6f42c1; color: white; border: none; border-radius: 16px;
      padding: 32px 64px; font-size: 1.8rem; font-weight: bold; cursor: pointer;
      box-shadow: 0 6px 24px rgba(111,66,193,0.35); transition: all 0.15s;
    }}
    .open-btn:hover {{ background: #5a32a3; transform: translateY(-3px); box-shadow: 0 10px 28px rgba(111,66,193,0.45); }}
    .open-btn:active {{ transform: translateY(0); }}
    .open-btn:disabled {{ background: #999; cursor: not-allowed; transform: none; box-shadow: none; }}
  </style>
</head>
<body>
  <button class="open-btn" onclick="document.getElementById('epub-input').click()">Open eBook</button>
  <input id="epub-input" type="file" accept=".epub" style="display:none" onchange="loadEpub(this.files[0])">
  <script>
  function loadEpub(file) {{
    if (!file) return;
    const btn = document.querySelector('.open-btn');
    btn.textContent = 'Loading…';
    btn.disabled = true;
    const reader = new FileReader();
    reader.onload = e => {{
      const bytes = new Uint8Array(e.target.result);
      const CHUNK = 8192;
      let bin = '';
      for (let i = 0; i < bytes.length; i += CHUNK)
        bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
      fetch('/load-epub', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{ filename: file.name, content: btoa(bin) }})
      }})
      .then(r => r.json())
      .then(d => {{
        if (d.success) location.reload();
        else {{ btn.textContent = 'Open eBook'; btn.disabled = false; alert('Fehler beim Laden: ' + file.name); }}
      }})
      .catch(() => {{ btn.textContent = 'Open eBook'; btn.disabled = false; alert('Netzwerkfehler'); }});
    }};
    reader.readAsArrayBuffer(file);
  }}
  </script>
</body>
</html>"#
    )
}

pub fn get_xhtml(epub_bytes: &[u8]) -> Result<String, Box<dyn std::error::Error>> {
    let mut doc = EpubDoc::from_reader(Cursor::new(epub_bytes))?;
    
    let script = include_str!("script.js");
    let stylesheet = include_str!("stylesheet.css");

    // 1. Header: Nur CSS und Struktur, noch KEIN Script
    let mut html_output = format!(
        r#"<!DOCTYPE html><html lang="de"><head><meta charset="UTF-8">
        <title>EPUB Reader</title>
        <style>{stylesheet}</style> 
        </head><body>
        <div id="viewer">"#,
        stylesheet = stylesheet
    );

    let spine_ids: Vec<String> = doc.spine.iter().map(|item| item.idref.clone()).collect();
    for (index, spine_id) in spine_ids.into_iter().enumerate() {
        doc.set_current_chapter(index);
        if let Some(xhtml) = doc.get_current_str() {
            // ... (CSS Extraktion und Transformation wie gehabt) ...
            let xhtml_path = doc.get_current_path().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            let css_relative_paths = extract_stylesheet_paths(&xhtml.0);
            let mut combined_css = String::new();
            for rel_path in css_relative_paths {
                let abs_css_path = resolve_path(&xhtml_path, &rel_path);
                if let Some(css_bytes) = doc.get_resource_by_path(&abs_css_path) {
                    if let Ok(css_text) = String::from_utf8(css_bytes) {
                        combined_css.push_str(&css_text);
                        combined_css.push_str("\n");
                    }
                }
            }
            let sanitized_css = sanitize_css_units(&combined_css);
            let component = transform_to_shadow_component(&xhtml.0, &sanitized_css, &spine_id, &xhtml_path);
            html_output.push_str(&component);
        }
    }

    html_output.push_str(&format!(
        r#"</div>
        <script>{script}</script>
        </body></html>"#,
        script = script
    ));

    Ok(html_output)
}

fn transform_to_shadow_component(xhtml: &str, css_content: &str, index: &str, current_xhtml_path: &str) -> String {
    let re_preamble = Regex::new(r"(?si)<\?xml.*?\?>|<!DOCTYPE[^>]*>").unwrap();
    let xhtml_clean = re_preamble.replace_all(xhtml, "");
    let xhtml = xhtml_clean.as_ref();
    let id = format!("chapter-scope-{}", index);
    let body_classes = Rc::new(RefCell::new(String::new()));
    let body_content = Rc::new(RefCell::new(Vec::new()));
    
    let body_classes_inner = Rc::clone(&body_classes);
    let body_content_inner = Rc::clone(&body_content);
    
    let mut rewriter = HtmlRewriter::new(
        Settings {
            element_content_handlers: vec![
                element!("html", |el| { el.remove_and_keep_content(); Ok(()) }),
                element!("head", |el| { el.remove(); Ok(()) }),
                element!("body", |el| {
                    if let Some(cls) = el.get_attribute("class") {
                        *body_classes_inner.borrow_mut() = cls;
                    }
                    el.remove_and_keep_content();
                    Ok(())
                }),
                element!("img", |el| {
                    if let Some(src) = el.get_attribute("src") {
                        let absolute_path = resolve_path(current_xhtml_path, &src);
                        el.set_attribute("src", &format!("/resource?path={}", absolute_path))?;
                    }
                    Ok(())
                }),
                element!("a", |el| { el.remove_attribute("href"); Ok(()) }),
            ],
            ..Settings::default()
        },
        |c: &[u8]| body_content_inner.borrow_mut().extend_from_slice(c),
    );

    rewriter.write(xhtml.as_bytes()).unwrap();
    rewriter.end().unwrap();

    let final_body_content = String::from_utf8(body_content.borrow().clone()).unwrap_or_default();
    
    // Regex für Body-Ersetzung
    let re_body = Regex::new(r"\bbody\b").unwrap();
    let safe_css = re_body.replace_all(css_content, ":scope");

    format!(
        r#"<div id="{id}" class="chapter-wrapper">
        <style> @scope (#{id}) {{ {safe_css} }} </style>
        <div class="epub-body-context {classes}">
        {body}
        </div>
        </div>"#,
        id = id,
        safe_css = safe_css,
        classes = body_classes.borrow(),
        body = final_body_content.trim()
    )
}

fn extract_stylesheet_paths(xhtml: &str) -> Vec<String> {
    let paths = Rc::new(RefCell::new(Vec::new()));
    let paths_inner = Rc::clone(&paths);
    
    let mut rewriter = HtmlRewriter::new(
        Settings {
            element_content_handlers: vec![
                element!("link[rel='stylesheet'], link[type='text/css']", |el| {
                    if let Some(href) = el.get_attribute("href") {
                        paths_inner.borrow_mut().push(href);
                    }
                    Ok(())
                }),
            ],
            ..Settings::default()
        },
        |_: &[u8]| {},
    );

    let _ = rewriter.write(xhtml.as_bytes());
    let _ = rewriter.end();
    paths.borrow().clone()
}

fn resolve_path(current_xhtml_path: &str, relative_path: &str) -> String {
    let base = Path::new(current_xhtml_path).parent().unwrap_or(Path::new(""));
    let joined = base.join(relative_path);
    let mut result = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::ParentDir => { result.pop(); }
            Component::CurDir => {}
            Component::Normal(c) => { result.push(c); }
            Component::RootDir | Component::Prefix(_) => { result.push(component); }
        }
    }
    result.to_str().unwrap_or("").to_string()
}

fn sanitize_css_units(css: &str) -> String {
    let re = Regex::new(r"(\d+(?:\.\d+)?)\s*vh\b").unwrap();
    re.replace_all(css, "$1cqh").into_owned()
}
