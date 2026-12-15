#![allow(unknown_lints)]
#![allow(clippy::chunks_exact_to_as_chunks)]

pub mod commands;
pub mod db;
pub mod models;
pub mod onnx;

use commands::{
    duplicates, editor, export, file_ops, metadata, scanner, search, settings, thumbnails, xmp,
};

struct FileAndConsoleLogger {
    file: Option<Mutex<File>>,
}

impl log::Log for FileAndConsoleLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::Level::Info
    }

    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            let timestamp = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f%z");
            let msg = format!(
                "[{}] [{}] [{}] {}",
                timestamp,
                record.level(),
                record.target(),
                record.args()
            );

            // Write to console (stderr)
            eprintln!("{}", msg);

            // Write to file if open
            if let Some(ref file_mutex) = self.file {
                if let Ok(mut file) = file_mutex.lock() {
                    let _ = writeln!(file, "{}", msg);
                }
            }
        }
    }

    fn flush(&self) {
        if let Some(ref file_mutex) = self.file {
            if let Ok(mut file) = file_mutex.lock() {
                let _ = file.flush();
            }
        }
    }
}

use parking_lot::RwLock;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

static REGISTERED_SCANNED_ROOTS: once_cell::sync::Lazy<Arc<RwLock<Vec<PathBuf>>>> =
    once_cell::sync::Lazy::new(|| Arc::new(RwLock::new(Vec::new())));

/// Shared application state holding registered scanned folder roots
#[derive(Clone)]
pub struct AppState {
    pub scanned_roots: Arc<RwLock<Vec<PathBuf>>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            scanned_roots: Arc::clone(&REGISTERED_SCANNED_ROOTS),
        }
    }
}

/// Register a scanned folder root so `asset://` can serve media inside it
pub fn register_scanned_root(root: &Path) {
    let canonical = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut roots = REGISTERED_SCANNED_ROOTS.write();
    if !roots.iter().any(|r| r == &canonical) {
        roots.push(canonical);
    }
}

fn wiphoto_home_dir_canonical() -> Option<PathBuf> {
    let home = dirs::home_dir()?.join(".wiphoto");
    std::fs::canonicalize(&home).ok().or(Some(home))
}

fn is_path_within_roots(
    candidate: &Path,
    roots: &[PathBuf],
    wiphoto_dir: Option<&Path>,
    custom_thumb_dir: Option<&Path>,
    allow_temp_dir: bool,
) -> bool {
    if let Some(wp) = wiphoto_dir {
        if candidate.starts_with(wp) {
            return true;
        }
    }
    if let Some(td) = custom_thumb_dir {
        if candidate.starts_with(td) {
            return true;
        }
    }
    if allow_temp_dir {
        let temp = std::env::temp_dir();
        let temp_canon = std::fs::canonicalize(&temp).unwrap_or(temp);
        if candidate.starts_with(&temp_canon) {
            return true;
        }
    }
    roots.iter().any(|r| candidate.starts_with(r))
}

fn is_path_allowed_for_asset_protocol(candidate: &Path) -> bool {
    let wp = wiphoto_home_dir_canonical();
    let settings = commands::settings::load_settings();
    let custom_thumb = if settings.thumbnail_cache_path.trim().is_empty() {
        None
    } else {
        let p = PathBuf::from(settings.thumbnail_cache_path.trim());
        Some(std::fs::canonicalize(&p).unwrap_or(p))
    };
    let roots = REGISTERED_SCANNED_ROOTS.read();
    is_path_within_roots(
        candidate,
        &roots,
        wp.as_deref(),
        custom_thumb.as_deref(),
        cfg!(test),
    )
}

const MAX_LOG_SIZE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_RANGE_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
const MAX_FULL_ASSET_BYTES: u64 = 64 * 1024 * 1024;

fn init_logger() {
    let log_dir = dirs::home_dir()
        .unwrap_or_default()
        .join(".wiphoto")
        .join("logs");
    let _ = std::fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("wiphoto.log");

    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.len() > MAX_LOG_SIZE_BYTES {
            let rotated = log_dir.join("wiphoto.log.1");
            let _ = std::fs::remove_file(&rotated);
            let _ = std::fs::rename(&log_path, &rotated);
        }
    }

    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .ok()
        .map(Mutex::new);

    let logger = FileAndConsoleLogger { file };
    let _ =
        log::set_boxed_logger(Box::new(logger)).map(|_| log::set_max_level(log::LevelFilter::Info));
}

fn asset_error_response(
    status: u16,
    body: &'static [u8],
) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .body(std::borrow::Cow::Borrowed(body))
        .unwrap_or_else(|_| tauri::http::Response::new(std::borrow::Cow::Borrowed(body)))
}

fn parse_byte_range(range_header: &str, file_len: u64) -> Option<Result<(u64, u64), ()>> {
    let range_spec = range_header.strip_prefix("bytes=")?;
    if range_spec.contains(',') {
        return Some(Err(()));
    }
    let (start_part, end_part) = range_spec.split_once('-')?;
    let start_part = start_part.trim();
    let end_part = end_part.trim();

    if file_len == 0 {
        return Some(Err(()));
    }

    let (start, mut end) = if start_part.is_empty() {
        let suffix_len = match end_part.parse::<u64>() {
            Ok(v) if v > 0 => v,
            _ => return Some(Err(())),
        };
        (file_len.saturating_sub(suffix_len), file_len - 1)
    } else {
        let s = match start_part.parse::<u64>() {
            Ok(v) => v,
            Err(_) => return Some(Err(())),
        };
        let e = if end_part.is_empty() {
            file_len - 1
        } else {
            match end_part.parse::<u64>() {
                Ok(v) => v.min(file_len - 1),
                Err(_) => return Some(Err(())),
            }
        };
        (s, e)
    };

    if start > end || start >= file_len {
        return Some(Err(()));
    }

    // Cap single 206 chunk to avoid multi-GB RAM spikes on open-ended video range requests
    if end - start + 1 > MAX_RANGE_CHUNK_BYTES {
        end = start + MAX_RANGE_CHUNK_BYTES - 1;
    }

    Some(Ok((start, end)))
}

pub fn handle_asset_custom_protocol(
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<std::borrow::Cow<'static, [u8]>> {
    let path_str = request.uri().path();
    let decoded_path = decode_percent(path_str);
    let clean_path = if decoded_path.starts_with('/') && decoded_path.chars().nth(2) == Some(':') {
        &decoded_path[1..]
    } else {
        &decoded_path
    };

    let file_path = std::path::Path::new(clean_path);
    if clean_path.is_empty()
        || file_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return asset_error_response(403, b"Forbidden");
    }

    let canonical_path = match std::fs::canonicalize(file_path) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Check parent directory against allowlist before returning 404 to prevent path probing
            if let Some(parent_canon) = file_path
                .parent()
                .and_then(|p| std::fs::canonicalize(p).ok())
            {
                if !is_path_allowed_for_asset_protocol(&parent_canon) {
                    return asset_error_response(403, b"Forbidden");
                }
                return asset_error_response(404, b"Not Found");
            }
            return asset_error_response(403, b"Forbidden");
        }
        Err(_) => return asset_error_response(403, b"Forbidden"),
    };

    if !is_path_allowed_for_asset_protocol(&canonical_path) {
        return asset_error_response(403, b"Forbidden");
    }

    // Single open + metadata syscall instead of exists() + is_file() + metadata() + read()
    let mut file = match std::fs::File::open(&canonical_path) {
        Ok(f) => f,
        Err(_) => return asset_error_response(404, b"Not Found"),
    };
    let meta = match file.metadata() {
        Ok(m) if m.is_file() => m,
        _ => return asset_error_response(404, b"Not Found"),
    };

    let file_len = meta.len();
    let (mtime_secs, mtime_nanos) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));

    let etag = format!("\"{:x}-{:x}-{:x}\"", file_len, mtime_secs, mtime_nanos);

    if let Some(if_none_match) = request.headers().get("if-none-match") {
        if let Ok(val) = if_none_match.to_str() {
            if val == etag || val == "*" {
                return tauri::http::Response::builder()
                    .status(304)
                    .header("ETag", &etag)
                    .header("Cache-Control", "public, max-age=3600, must-revalidate")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(std::borrow::Cow::Borrowed(&[] as &[u8]))
                    .unwrap_or_else(|_| {
                        tauri::http::Response::new(std::borrow::Cow::Borrowed(&[] as &[u8]))
                    });
            }
        }
    }

    let ext = file_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "tiff" | "tif" => "image/tiff",
        "ico" => "image/x-icon",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "arw" => "image/x-sony-arw",
        "cr2" => "image/x-canon-cr2",
        "cr3" => "image/x-canon-cr3",
        "nef" => "image/x-nikon-nef",
        "dng" => "image/x-adobe-dng",
        "orf" => "image/x-olympus-orf",
        "rw2" => "image/x-panasonic-rw2",
        "pef" | "ptx" => "image/x-pentax-pef",
        "raf" => "image/x-fuji-raf",
        "heic" | "heif" => "image/heic",
        "avif" => "image/avif",
        "jxl" => "image/jxl",
        _ => "application/octet-stream",
    };

    if let Some(range_str) = request.headers().get("range").and_then(|h| h.to_str().ok()) {
        if let Some(parsed) = parse_byte_range(range_str, file_len) {
            match parsed {
                Ok((start, end)) => {
                    let range_len = (end - start + 1) as usize;
                    if file.seek(SeekFrom::Start(start)).is_ok() {
                        let mut buffer = vec![0u8; range_len];
                        if file.read_exact(&mut buffer).is_ok() {
                            let content_range = format!("bytes {}-{}/{}", start, end, file_len);
                            if let Ok(resp) = tauri::http::Response::builder()
                                .status(206)
                                .header("Content-Type", mime)
                                .header("Content-Length", range_len.to_string())
                                .header("Content-Range", content_range)
                                .header("Accept-Ranges", "bytes")
                                .header("Cache-Control", "public, max-age=3600, must-revalidate")
                                .header("ETag", &etag)
                                .header("Access-Control-Allow-Origin", "*")
                                .body(std::borrow::Cow::Owned(buffer))
                            {
                                return resp;
                            }
                        }
                    }
                    return asset_error_response(500, b"Read Failed");
                }
                Err(()) => {
                    return tauri::http::Response::builder()
                        .status(416)
                        .header("Content-Range", format!("bytes */{}", file_len))
                        .header("Access-Control-Allow-Origin", "*")
                        .body(std::borrow::Cow::Borrowed(&[] as &[u8]))
                        .unwrap_or_else(|_| {
                            tauri::http::Response::new(std::borrow::Cow::Borrowed(&[] as &[u8]))
                        });
                }
            }
        }
    }

    // For very large files without Range (e.g. big videos), serve first chunk as 206 so player switches to Range requests
    if file_len > MAX_FULL_ASSET_BYTES {
        let chunk_len = MAX_RANGE_CHUNK_BYTES.min(file_len) as usize;
        let mut buffer = vec![0u8; chunk_len];
        if file.read_exact(&mut buffer).is_ok() {
            let content_range = format!("bytes 0-{}/{}", chunk_len - 1, file_len);
            if let Ok(resp) = tauri::http::Response::builder()
                .status(206)
                .header("Content-Type", mime)
                .header("Content-Length", chunk_len.to_string())
                .header("Content-Range", content_range)
                .header("Accept-Ranges", "bytes")
                .header("Cache-Control", "public, max-age=3600, must-revalidate")
                .header("ETag", &etag)
                .header("Access-Control-Allow-Origin", "*")
                .body(std::borrow::Cow::Owned(buffer))
            {
                return resp;
            }
        }
        return asset_error_response(500, b"Read Failed");
    }

    let mut bytes = Vec::with_capacity(file_len as usize);
    if file.read_to_end(&mut bytes).is_ok() {
        if let Ok(resp) = tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", mime)
            .header("Content-Length", bytes.len().to_string())
            .header("Accept-Ranges", "bytes")
            .header("Cache-Control", "public, max-age=3600, must-revalidate")
            .header("ETag", &etag)
            .header("Access-Control-Allow-Origin", "*")
            .body(std::borrow::Cow::Owned(bytes))
        {
            return resp;
        }
    }

    asset_error_response(404, b"Not Found")
}

pub fn decode_percent(s: &str) -> String {
    let mut bytes = Vec::with_capacity(s.len());
    let mut input_bytes = s.bytes();
    while let Some(b) = input_bytes.next() {
        if b == b'%' {
            let h1 = input_bytes.next();
            let h2 = input_bytes.next();
            if let (Some(h1), Some(h2)) = (h1, h2) {
                let hex = [h1, h2];
                if let Ok(hex_str) = std::str::from_utf8(&hex) {
                    if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                        bytes.push(val);
                        continue;
                    }
                }
                bytes.push(b'%');
                bytes.push(h1);
                bytes.push(h2);
            } else {
                bytes.push(b'%');
                if let Some(h1) = h1 {
                    bytes.push(h1);
                }
            }
        } else {
            bytes.push(b);
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logger();
    log::info!(
        "Starting WiPhoto v{} application...",
        env!("CARGO_PKG_VERSION")
    );

    if let Err(e) = db::init_db() {
        log::error!("Failed to initialize database: {}", e);
    }

    // Spawn background task to prune old thumbnails
    std::thread::spawn(|| {
        log::info!("Starting background thumbnail cache pruning...");
        match commands::thumbnails::auto_prune_thumbnail_cache() {
            Ok(count) => log::info!("Pruned {} old thumbnails from cache.", count),
            Err(e) => log::error!("Failed to prune thumbnail cache: {}", e),
        }
    });

    tauri::Builder::default()
        .manage(AppState::default())
        .register_uri_scheme_protocol("asset", |_ctx, req| handle_asset_custom_protocol(req))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            // Scanner
            scanner::scan_folder,
            scanner::count_files,
            // Thumbnails
            thumbnails::get_thumbnail,
            thumbnails::load_full_image,
            thumbnails::clear_thumbnail_cache_cmd,
            thumbnails::get_image_url,
            // Metadata
            metadata::read_exif_cmd,
            metadata::update_photo_metadata_cmd,
            metadata::get_geotagged_photos_cmd,
            metadata::get_metadata_facets_cmd,
            // File operations
            file_ops::delete_files_cmd,
            file_ops::copy_files_cmd,
            file_ops::move_files_cmd,
            file_ops::delete_permanently_cmd,
            file_ops::batch_rename_cmd,
            file_ops::get_folder_tree_cmd,
            file_ops::list_trash,
            file_ops::restore_from_trash_cmd,
            file_ops::empty_trash_cmd,
            file_ops::open_in_system_player,
            // Duplicates
            duplicates::find_duplicates,
            duplicates::get_duplicate_stats,
            duplicates::compute_phash_cmd,
            duplicates::index_faces_cmd,
            duplicates::find_similar_images,
            duplicates::get_indexed_faces_cmd,
            duplicates::group_faces_by_person_cmd,
            duplicates::find_smart_duplicates,
            // Editor
            editor::apply_edit,
            editor::save_edited,
            editor::crop_image_cmd,
            editor::save_cropped_edited_image,
            editor::get_histogram_cmd,
            editor::get_color_palette_cmd,
            editor::save_develop_settings_cmd,
            editor::get_develop_settings_cmd,
            editor::batch_apply_develop_settings_cmd,
            // Export
            export::export_files,
            export::batch_export_advanced,
            // Settings
            settings::load_settings_cmd,
            settings::save_settings_cmd,
            settings::get_app_version,
            settings::get_app_info,
            // XMP
            xmp::read_xmp_sidecar_cmd,
            xmp::write_xmp_sidecar_cmd,
            xmp::sync_xmp_sidecar_cmd,
            // Search
            search::search_clip_semantic_cmd,
            search::search_clip_cmd,
            // Logger
            scanner::log_js,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_decode_percent_utf8_cyrillic() {
        let encoded = "%D1%85";
        let decoded = decode_percent(encoded);
        assert_eq!(decoded, "х");
    }

    #[test]
    fn test_decode_percent_ascii_and_spaces() {
        let encoded = "C:/photos/my%20test%20image.jpg";
        let decoded = decode_percent(encoded);
        assert_eq!(decoded, "C:/photos/my test image.jpg");
    }

    #[test]
    fn test_handle_asset_custom_protocol_range_and_headers() {
        let temp_dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&temp_dir).unwrap();
        let file_path = temp_dir.join("test.arw");
        std::fs::write(&file_path, b"0123456789ABCDEF").unwrap();

        let path_str = file_path.to_string_lossy();
        let uri = format!("asset://localhost/{}", path_str);
        let req = tauri::http::Request::builder()
            .uri(&uri)
            .header("Range", "bytes=4-11")
            .body(vec![])
            .unwrap();

        let resp = handle_asset_custom_protocol(req);
        assert_eq!(resp.status(), 206);
        assert_eq!(
            resp.headers().get("Content-Type").unwrap(),
            "image/x-sony-arw"
        );
        assert_eq!(resp.headers().get("Content-Length").unwrap(), "8");
        assert_eq!(
            resp.headers().get("Content-Range").unwrap(),
            "bytes 4-11/16"
        );
        assert_eq!(resp.body().as_ref(), b"456789AB");

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_handle_asset_custom_protocol_rejects_traversal_and_bad_range() {
        let traversal_req = tauri::http::Request::builder()
            .uri("asset://localhost/C:/photos/../secret.txt")
            .body(vec![])
            .unwrap();
        assert_eq!(handle_asset_custom_protocol(traversal_req).status(), 403);

        let temp_dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&temp_dir).unwrap();
        let file_path = temp_dir.join("test.jpg");
        std::fs::write(&file_path, b"0123456789").unwrap();

        let bad_range_req = tauri::http::Request::builder()
            .uri(format!("asset://localhost/{}", file_path.to_string_lossy()))
            .header("Range", "bytes=abc-5")
            .body(vec![])
            .unwrap();
        assert_eq!(handle_asset_custom_protocol(bad_range_req).status(), 416);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_is_path_within_roots_restricts_unregistered_paths() {
        let root = PathBuf::from("C:/Photos/Trip");
        let wiphoto = PathBuf::from("C:/Users/Test/.wiphoto");
        let inside_root = PathBuf::from("C:/Photos/Trip/2026/img.jpg");
        let inside_wiphoto = PathBuf::from("C:/Users/Test/.wiphoto/cache/thumbnails/abc.jpg");
        let outside = PathBuf::from("C:/Windows/System32/drivers/etc/hosts");

        assert!(is_path_within_roots(
            &inside_root,
            std::slice::from_ref(&root),
            Some(&wiphoto),
            None,
            false
        ));
        assert!(is_path_within_roots(
            &inside_wiphoto,
            std::slice::from_ref(&root),
            Some(&wiphoto),
            None,
            false
        ));
        assert!(!is_path_within_roots(
            &outside,
            &[root],
            Some(&wiphoto),
            None,
            false
        ));
    }
}
