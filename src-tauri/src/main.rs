#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};
use tauri::{
    image::Image,
    ipc::{InvokeBody, Request, Response},
    path::BaseDirectory,
    AppHandle, Manager,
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
        .map_err(|_| format!("không tìm thấy file {}", path.display()))?;
    // Resolve links before the check, so a link cannot lend its name to another file.
    let real = fs::canonicalize(&found).map_err(|e| e.to_string())?;
    if !is_readable(&real) {
        return Err(format!("{} không phải file Altium", path.display()));
    }
    fs::read(&real).map(Response::new).map_err(|e| e.to_string())
}

/// Document given on the command line, e.g. by a file manager.
#[tauri::command]
fn startup_path() -> Option<PathBuf> {
    std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .find(|path| is_readable(path))
        .and_then(|path| fs::canonicalize(path).ok())
}

/// Where the bundled MCP server lives, for the "connect Claude Code" instructions.
#[tauri::command]
fn mcp_server_path(app: AppHandle) -> Result<PathBuf, String> {
    app.path()
        .resolve("mcp/altium-mcp.mjs", BaseDirectory::Resource)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

/// Takes the PNG as the raw request body: as JSON, a large picture would take seconds.
#[tauri::command]
fn copy_image(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(png) = request.body() else {
        return Err("thiếu dữ liệu ảnh".into());
    };
    let image = Image::from_bytes(png).map_err(|e| e.to_string())?;
    app.clipboard().write_image(&image).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            read_document,
            startup_path,
            mcp_server_path,
            copy_text,
            copy_image
        ])
        .run(tauri::generate_context!())
        .expect("không khởi động được Altium Viewer");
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
        assert_eq!(find_ignoring_case(&root.join("sheets/MAIN.schdoc")).unwrap(), file);
        assert!(find_ignoring_case(&root.join("sheets/other.schdoc")).is_err());
        fs::remove_dir_all(&root).unwrap();
    }
}
