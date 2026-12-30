#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};
use tauri::{
    image::Image,
    ipc::{InvokeBody, Request, Response},
    path::BaseDirectory,
    AppHandle, Manager, WebviewWindow,
};
use tauri_plugin_clipboard_manager::ClipboardExt;

/// The page may only read Altium documents, never arbitrary files.
const READABLE: [&str; 3] = ["prjpcb", "schdoc", "pcbdoc"];

fn is_readable(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| READABLE.contains(&e.to_ascii_lowercase().as_str()))
}

/// Projects are written on Windows, where `Board.PCBDOC` and `Board.PcbDoc` are one file.
fn find_ignoring_case(path: &Path) -> io::Result<PathBuf> {
    if path.exists() {
        return Ok(path.to_path_buf());
    }
    let mut found = PathBuf::new();
    for part in path.components() {
        let Component::Normal(name) = part else {
            found.push(part);
            continue;
        };
        let exact = found.join(name);
        if exact.exists() {
            found = exact;
            continue;
        }
        let wanted = name.to_string_lossy().to_lowercase();
        found = fs::read_dir(&found)?
            .flatten()
            .find(|entry| entry.file_name().to_string_lossy().to_lowercase() == wanted)
            .map(|entry| entry.path())
            .ok_or(io::ErrorKind::NotFound)?;
    }
    Ok(found)
}

#[tauri::command(async)]
fn read_document(path: PathBuf) -> Result<Response, String> {
    let found = find_ignoring_case(&path)
        .map_err(|_| format!("file not found: {}", path.display()))?;
    // Resolve links before the check, so a link cannot lend its name to another file.
    let real = fs::canonicalize(&found).map_err(|e| e.to_string())?;
    if !is_readable(&real) {
        return Err(format!("{} is not an Altium file", path.display()));
    }
    fs::read(&real).map(Response::new).map_err(|e| e.to_string())
}

/// Document given on the command line, e.g. by a file manager.
/// dunce leaves out the `\\?\` that Windows puts before full paths: the page shows this one and
/// passes it on to Claude Code.
#[tauri::command]
fn startup_path() -> Option<PathBuf> {
    std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .find(|path| is_readable(path))
        .and_then(|path| dunce::canonicalize(path).ok())
}

/// Where the bundled MCP server lives, for the instructions to connect Claude Code or Gemini.
/// Tauri gives the resource folder with `\\?\` before it on Windows, which not every program understands.
#[tauri::command]
fn mcp_server_path(app: AppHandle) -> Result<PathBuf, String> {
    app.path()
        .resolve("mcp/altium-mcp.mjs", BaseDirectory::Resource)
        .map(|path| dunce::simplified(&path).to_path_buf())
        .map_err(|e| e.to_string())
}

/// The schematic editor, when its own installer (schematic-editor/installer/setup.iss) has put it on this computer.
#[tauri::command]
fn schematic_editor_path(app: AppHandle) -> Option<PathBuf> {
    let folder = app.path().local_data_dir().ok()?.join("altium-schematic-editor");
    Some(folder.join("altium-schematic-editor.exe")).filter(|path| path.is_file())
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

/// Takes the PNG as the raw request body: as JSON, a large picture would take seconds.
#[tauri::command]
fn copy_image(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(png) = request.body() else {
        return Err("the image data is missing".into());
    };
    let image = Image::from_bytes(png).map_err(|e| e.to_string())?;
    app.clipboard().write_image(&image).map_err(|e| e.to_string())
}

/// Linux has no Arial or Times New Roman, so add the fonts we ship to those of the system. Drawings are shown as images,
/// which cannot use web fonts. The web view runs in a process of its own and inherits the variable.
#[cfg(target_os = "linux")]
fn use_bundled_fonts(package: &tauri::PackageInfo) {
    if std::env::var_os("FONTCONFIG_FILE").is_some() {
        return;
    }
    let config = tauri::utils::platform::resource_dir(package, &tauri::Env::default())
        .map(|resources| resources.join("mcp/fonts/fonts.conf"));
    if let Ok(config) = config {
        if config.exists() {
            std::env::set_var("FONTCONFIG_FILE", config);
        }
    }
}

/// The page draws the title bar, so the window has no decorations. On Wayland that also takes away the shadow and the
/// edges to resize by. Tauri has put an empty title bar in place there, so decorations can go back on without showing one.
#[cfg(target_os = "linux")]
fn restore_window_frame(window: &WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::*;
    let frame = window.gtk_window()?;
    if !frame.display().backend().is_wayland() {
        return Ok(());
    }
    frame.set_decorated(true);
    // The page rounds its own corners (see has_round_corners); the shadow must follow, with the same radius.
    let css = gtk::CssProvider::new();
    let free = "#viewer:not(.maximized):not(.fullscreen):not(.tiled)";
    let rule = format!("{free}, {free} decoration {{ border-radius: 12px; }}");
    if let (Ok(()), Some(screen)) = (css.load_from_data(rule.as_bytes()), GtkWindowExt::screen(&frame)) {
        gtk::StyleContext::add_provider_for_screen(&screen, &css, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
    }
    frame.set_widget_name("viewer");
    AsRef::<tauri::Webview>::as_ref(window).set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
}

/// Whether the page has to round its corners: only on Wayland, and not while the window is maximized or tiled.
/// Windows rounds them itself, and on X11 nothing would draw a matching shadow.
#[tauri::command]
fn has_round_corners(window: WebviewWindow) -> bool {
    #[cfg(target_os = "linux")]
    if let Ok(frame) = window.gtk_window() {
        use gtk::{gdk::WindowState, prelude::*};
        let attached = WindowState::MAXIMIZED | WindowState::FULLSCREEN | WindowState::TILED;
        return frame.display().backend().is_wayland()
            && frame.window().is_some_and(|w| !w.state().intersects(attached));
    }
    let _ = window;
    false
}

fn main() {
    let context = tauri::generate_context!();
    // Before anything else: threads may read the environment later.
    #[cfg(target_os = "linux")]
    use_bundled_fonts(context.package_info());
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "linux")]
                restore_window_frame(&window)?;
                // Shown only now: an X11 window manager that sees it before its decorations are off may leave it deaf
                // to clicks.
                window.show()?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_document,
            startup_path,
            mcp_server_path,
            schematic_editor_path,
            copy_text,
            copy_image,
            has_round_corners
        ])
        .run(context)
        .expect("could not start Altium Viewer");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_altium_documents_are_readable() {
        assert!(is_readable(Path::new("/x/Board.PCBDOC")));
        assert!(is_readable(Path::new("a.SchDoc")));
        assert!(!is_readable(Path::new("/etc/passwd")));
        assert!(!is_readable(Path::new("/x/PcbDoc")));
        assert!(!is_readable(Path::new("/x/key.pem")));
    }

    #[test]
    fn finds_files_whatever_their_case() {
        let root = std::env::temp_dir().join(format!("altium-viewer-test-{}", std::process::id()));
        fs::create_dir_all(root.join("Sheets")).unwrap();
        let file = root.join("Sheets").join("Main.SchDoc");
        fs::write(&file, b"x").unwrap();
        // Windows finds the file under the other name already, so compare what the names lead to.
        let found = find_ignoring_case(&root.join("sheets/MAIN.schdoc")).unwrap();
        assert_eq!(fs::canonicalize(found).unwrap(), fs::canonicalize(file).unwrap());
        assert!(find_ignoring_case(&root.join("sheets/other.schdoc")).is_err());
        fs::remove_dir_all(&root).unwrap();
    }
}
