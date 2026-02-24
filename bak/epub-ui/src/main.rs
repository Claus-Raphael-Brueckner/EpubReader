use tao::{
  event::{Event, WindowEvent},
  event_loop::{ControlFlow, EventLoop},
  window::WindowBuilder,
};
use wry::WebViewBuilder;

fn main() -> Result<()> {
        run_wry_from_string(xhtml.as_str(), &archive.path);

        Ok(())
}

#[derive(Deserialize)]
struct JsRequest {
    cmd: String,
    payload: serde_json::Value,
}

fn run_wry(path: &Path) -> wry::Result<()> {
  let url: String = path.to_string_lossy().into_owned();

  let url = format!("file://{}", path.display());
  println!("url: {}", url);

  let event_loop = EventLoop::new();
  let window = WindowBuilder::new().build(&event_loop).unwrap();

  let builder = WebViewBuilder::new()
    .with_url(url)
    .with_new_window_req_handler(|url, features| {
      println!("new window req: {url} {features:?}");
      wry::NewWindowResponse::Allow
    })
    .with_ipc_handler(|msg| {
        // 1. JSON parsen
        let msg = msg.body();
        println!("Empfangen: {}", msg);
        if let Ok(request) = serde_json::from_str::<JsRequest>(msg) {
            // 2. Command-Dispatcher (Routing)
            match request.cmd.as_str() {
                "read" => read_text(request.payload),
                _ => println!("Unbekannter Befehl: {}", request.cmd),
            }
        }
    });

  #[cfg(feature = "drag-drop")]
  let builder = builder.with_drag_drop_handler(|e| {
    match e {
      wry::DragDropEvent::Enter { paths, position } => {
        println!("DragEnter: {position:?} {paths:?} ")
      }
      wry::DragDropEvent::Over { position } => println!("DragOver: {position:?} "),
      wry::DragDropEvent::Drop { paths, position } => {
        println!("DragDrop: {position:?} {paths:?} ")
      }
      wry::DragDropEvent::Leave => println!("DragLeave"),
      _ => {}
    }

    true
  });

  #[cfg(any(
    target_os = "windows",
    target_os = "macos",
    target_os = "ios",
    target_os = "android"
  ))]
  let _webview = builder.build(&window)?;
  #[cfg(not(any(
    target_os = "windows",
    target_os = "macos",
    target_os = "ios",
    target_os = "android"
  )))]
  let _webview = {
    use tao::platform::unix::WindowExtUnix;
    use wry::WebViewBuilderExtUnix;
    let vbox = window.default_vbox().unwrap();
    builder.build_gtk(vbox)?
  };

  event_loop.run(move |event, _, control_flow| {
    *control_flow = ControlFlow::Wait;

    if let Event::WindowEvent {
      event: WindowEvent::CloseRequested,
      ..
    } = event
    {
      *control_flow = ControlFlow::Exit;
    }
  });
}

fn run_wry_from_string(xhtml: &str, path: &PathBuf) -> wry::Result<()> {
    // Erstellt eine Datei im Temp-Ordner des Systems
    let mut temp_dir = path.clone();//std::env::temp_dir();
    temp_dir.push("OEBPS");
    temp_dir.push("xhtml");
    let temp_path = temp_dir.join("wry_session_content.html");

    // Inhalt schreiben
    fs::write(&temp_path, xhtml).map_err(|e| {
        std::io::Error::new(
            std::io::ErrorKind::Other,
            format!("Fehler beim Schreiben der Temp-Datei: {e}"),
        )
    })?;

    // Jetzt die Pfad-basierte Funktion aufrufen
    let result = run_wry(&temp_path);

    // Optional: Aufräumen nach Beendigung der Event-Loop
    let _ = fs::remove_file(&temp_path);

    result
}


