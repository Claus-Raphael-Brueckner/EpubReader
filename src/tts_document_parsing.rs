use lol_html::{element, HtmlRewriter, Settings};
use std::cell::RefCell;
use std::rc::Rc;
use std::path::{Path, PathBuf, Component};
use epub::doc::EpubDoc;
use std::io::BufReader;
use std::fs::File;
use regex::Regex;

pub fn get_xhtml(file_name: &str) -> Result<String, Box<dyn std::error::Error>> {
    let file = File::open(file_name)?;
    let mut doc = EpubDoc::from_reader(BufReader::new(file))?;
    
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
        <div id="custom-menu" style="display: none; position: absolute; z-index: 10000; background: white; border: 1px solid            #ccc; box-shadow: 2px 2px 5px rgba(0,0,0,0.2);">
          <ul style="list-style: none; margin: 0; padding: 5px;">
            <li onclick="read()" style="cursor: pointer; padding: 5px 10px;">Vorlesen</li>
          </ul>
        </div>
        <script>
        {script}
        </script>
        </body></html>"#,
        script = script
    ));

    Ok(html_output)
}

fn transform_to_shadow_component(xhtml: &str, css_content: &str, index: &str, current_xhtml_path: &str) -> String {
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
