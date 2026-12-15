use crate::models::image_info::{self, ImageInfo, VIDEO_EXTENSIONS};
use image::imageops::FilterType;
use once_cell::sync::Lazy;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc;
use tauri::{AppHandle, Emitter};

const THUMBNAIL_SIZE: u32 = 256;

static ONNX_SCAN_GENERATION: AtomicU64 = AtomicU64::new(0);
static ONNX_QUEUE_TX: Lazy<mpsc::Sender<(u64, Vec<PathBuf>)>> = Lazy::new(|| {
    let (tx, rx) = mpsc::channel::<(u64, Vec<PathBuf>)>();
    std::thread::Builder::new()
        .name("wiphoto-onnx-worker".to_string())
        .spawn(move || {
            while let Ok((gen, files)) = rx.recv() {
                if gen != ONNX_SCAN_GENERATION.load(Ordering::Relaxed) {
                    continue;
                }
                let model_init = crate::onnx::init_model().is_ok();
                let mut batch = Vec::with_capacity(20);

                for file_path in files {
                    if gen != ONNX_SCAN_GENERATION.load(Ordering::Relaxed) {
                        break;
                    }
                    let ext = file_path
                        .extension()
                        .map(|e| e.to_string_lossy().to_lowercase())
                        .unwrap_or_default();
                    if VIDEO_EXTENSIONS.contains(&ext.as_str()) {
                        continue;
                    }
                    let path_str = file_path.to_string_lossy().to_string();
                    let (analysis, embedding, _decoded) = if model_init {
                        crate::onnx::analyze_and_extract_embedding(&file_path)
                    } else {
                        (
                            None,
                            crate::onnx::extract_image_embedding(&file_path),
                            false,
                        )
                    };
                    batch.push((path_str, analysis, embedding));

                    if batch.len() >= 20 {
                        let _ = crate::db::update_ai_analysis_and_embeddings_batch(&batch);
                        batch.clear();
                    }
                }

                if !batch.is_empty() && gen == ONNX_SCAN_GENERATION.load(Ordering::Relaxed) {
                    let _ = crate::db::update_ai_analysis_and_embeddings_batch(&batch);
                }
            }
        })
        .expect("Failed to spawn ONNX worker thread");
    tx
});

fn normalize_path_key(path: &str) -> String {
    let norm = path.replace('\\', "/");
    if cfg!(windows) {
        norm.to_lowercase()
    } else {
        norm
    }
}

/// Collect all supported files from a directory
fn collect_files(root: &str, recursive: bool) -> Vec<PathBuf> {
    let root_path = Path::new(root);
    let mut files = Vec::new();

    if recursive {
        for entry in walkdir::WalkDir::new(root_path)
            .follow_links(false)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if entry.file_type().is_file() {
                if let Some(ext) = entry.path().extension() {
                    let ext_str = ext.to_string_lossy().to_lowercase();
                    if image_info::is_supported_extension(&ext_str) {
                        files.push(entry.path().to_path_buf());
                    }
                }
            }
        }
    } else if let Ok(entries) = fs::read_dir(root_path) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(ext) = path.extension() {
                    let ext_str = ext.to_string_lossy().to_lowercase();
                    if image_info::is_supported_extension(&ext_str) {
                        files.push(path);
                    }
                }
            }
        }
    }

    files
}

fn apply_orientation_value(img: image::DynamicImage, orientation: u32) -> image::DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

fn decode_image_with_known_orientation(
    path: &Path,
    orientation: u32,
) -> Option<image::DynamicImage> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    if ext == "jxl" {
        super::export::load_jxl(path)
    } else if image_info::RAW_EXTENSIONS.contains(&ext.as_str()) {
        super::raw_utils::extract_embedded_jpeg_fast(path)
            .and_then(|bytes| image::load_from_memory(&bytes).ok())
            .map(|img| apply_orientation_value(img, orientation))
    } else {
        image::open(path)
            .ok()
            .map(|img| apply_orientation_value(img, orientation))
    }
}

/// Generate a thumbnail file path (Zero-Copy, keyed by path+mtime+size) using pre-fetched metadata
fn generate_thumbnail_with_meta(
    path: &Path,
    cache_dir: &Path,
    mtime: u64,
    file_size: u64,
    orientation: u32,
) -> (Option<String>, Option<(u32, u32)>) {
    let path_str = path.to_string_lossy().to_string();
    if let Some(cached) = super::thumbnails::get_cached_thumbnail_path(&path_str) {
        return (Some(cached), None);
    }

    let hash = super::thumbnails::versioned_path_hash(&path_str, mtime, file_size, None);
    let cache_file = cache_dir.join(format!("{}.jpg", hash));

    if fs::metadata(&cache_file).is_ok_and(|m| m.is_file() && m.len() > 0) {
        let cache_file_str = cache_file.to_string_lossy().to_string();
        super::thumbnails::update_in_memory_thumbnail_cache_with_meta(
            path_str,
            cache_file_str.clone(),
            mtime,
            file_size,
        );
        return (Some(cache_file_str), None);
    }

    let Some(ext) = path.extension().map(|e| e.to_string_lossy().to_lowercase()) else {
        return (None, None);
    };

    if VIDEO_EXTENSIONS.contains(&ext.as_str()) {
        let res = super::thumbnails::generate_video_placeholder(cache_dir, &hash);
        if let Some(ref thumb_path) = res {
            super::thumbnails::update_in_memory_thumbnail_cache_with_meta(
                path_str,
                thumb_path.clone(),
                mtime,
                file_size,
            );
        }
        return (res, None);
    }

    let Some(img) = decode_image_with_known_orientation(path, orientation) else {
        return (None, None);
    };
    let dims = image::GenericImageView::dimensions(&img);
    let thumb = img.resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, FilterType::Triangle);

    if let Err(e) =
        super::thumbnails::save_image_atomic(&thumb, &cache_file, image::ImageFormat::Jpeg)
    {
        log::warn!("Failed to save thumbnail {:?}: {}", cache_file, e);
        return (None, Some(dims));
    }

    let cache_file_str = cache_file.to_string_lossy().to_string();
    super::thumbnails::update_in_memory_thumbnail_cache_with_meta(
        path_str,
        cache_file_str.clone(),
        mtime,
        file_size,
    );
    (Some(cache_file_str), Some(dims))
}

fn generate_thumbnail(path: &Path, cache_dir: &Path) -> Option<String> {
    let (mtime, file_size) = super::thumbnails::get_file_mtime_and_size(path);
    let orientation = fs::File::open(path)
        .ok()
        .and_then(|f| {
            let mut br = std::io::BufReader::new(f);
            exif::Reader::new().read_from_container(&mut br).ok()
        })
        .and_then(|ex| {
            ex.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
                .and_then(|f| f.value.get_uint(0))
        })
        .unwrap_or(1);
    generate_thumbnail_with_meta(path, cache_dir, mtime, file_size, orientation).0
}

fn extract_rational_f64(field: &exif::Field) -> Option<f64> {
    match &field.value {
        exif::Value::Rational(rats) if !rats.is_empty() => {
            let val = rats[0].to_f64();
            if val.is_finite() && val > 0.0 {
                Some(val)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Process a single image file into ImageInfo
fn process_single_file(path: &Path, cache_dir: &Path, effective_mtime: u64) -> Option<ImageInfo> {
    let mut info = ImageInfo::new(&path.to_string_lossy());

    let (img_mtime, file_size) = super::thumbnails::get_file_mtime_and_size(path);
    info.file_size = file_size;
    let mtime_for_thumb = if img_mtime > 0 {
        img_mtime
    } else {
        effective_mtime
    };

    let mut exif_width = None;
    let mut exif_height = None;
    let mut orientation = 1u32;

    if !info.is_video {
        if let Ok(file) = fs::File::open(path) {
            let mut bufreader = std::io::BufReader::new(file);
            let exif_reader = exif::Reader::new();
            if let Ok(exif_data) = exif_reader.read_from_container(&mut bufreader) {
                if let Some(field) = exif_data.get_field(exif::Tag::Model, exif::In::PRIMARY) {
                    info.camera_model = field
                        .display_value()
                        .to_string()
                        .trim_matches('"')
                        .to_string();
                }
                if let Some(field) = exif_data.get_field(exif::Tag::LensModel, exif::In::PRIMARY) {
                    info.lens_model = field
                        .display_value()
                        .to_string()
                        .trim_matches('"')
                        .to_string();
                }
                if let Some(field) =
                    exif_data.get_field(exif::Tag::PhotographicSensitivity, exif::In::PRIMARY)
                {
                    if let Some(val) = field.value.get_uint(0) {
                        info.iso = val;
                    }
                }
                if let Some(field) = exif_data.get_field(exif::Tag::FNumber, exif::In::PRIMARY) {
                    if let Some(val) = extract_rational_f64(field) {
                        info.aperture = (val * 100.0).round() / 100.0;
                    }
                }
                if let Some(field) = exif_data.get_field(exif::Tag::ExposureTime, exif::In::PRIMARY)
                {
                    info.shutter_speed = field
                        .display_value()
                        .to_string()
                        .trim_matches('"')
                        .to_string();
                }
                if let Some(field) = exif_data.get_field(exif::Tag::FocalLength, exif::In::PRIMARY)
                {
                    if let Some(val) = extract_rational_f64(field) {
                        info.focal_length = (val * 10.0).round() / 10.0;
                    }
                }
                if let Some(field) =
                    exif_data.get_field(exif::Tag::DateTimeOriginal, exif::In::PRIMARY)
                {
                    info.date_taken = field
                        .display_value()
                        .to_string()
                        .trim_matches('"')
                        .to_string();
                }
                if let Some(field) = exif_data.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
                {
                    if let Some(val) = field.value.get_uint(0) {
                        orientation = val;
                    }
                }
                if let (Some(lat_field), Some(lat_ref), Some(lon_field), Some(lon_ref)) = (
                    exif_data.get_field(exif::Tag::GPSLatitude, exif::In::PRIMARY),
                    exif_data.get_field(exif::Tag::GPSLatitudeRef, exif::In::PRIMARY),
                    exif_data.get_field(exif::Tag::GPSLongitude, exif::In::PRIMARY),
                    exif_data.get_field(exif::Tag::GPSLongitudeRef, exif::In::PRIMARY),
                ) {
                    if let (Some(lat), Some(lon)) = (
                        parse_gps_coordinate(
                            &lat_field.value,
                            &lat_ref.display_value().to_string(),
                        ),
                        parse_gps_coordinate(
                            &lon_field.value,
                            &lon_ref.display_value().to_string(),
                        ),
                    ) {
                        info.gps_location = Some((lat, lon));
                    }
                }
                if let Some(w_field) = exif_data
                    .get_field(exif::Tag::ImageWidth, exif::In::PRIMARY)
                    .or_else(|| exif_data.get_field(exif::Tag::PixelXDimension, exif::In::PRIMARY))
                {
                    exif_width = w_field.value.get_uint(0);
                }
                if let Some(h_field) = exif_data
                    .get_field(exif::Tag::ImageLength, exif::In::PRIMARY)
                    .or_else(|| exif_data.get_field(exif::Tag::PixelYDimension, exif::In::PRIMARY))
                {
                    exif_height = h_field.value.get_uint(0);
                }
            }
        }
    }

    let (thumb_opt, decoded_dims) =
        generate_thumbnail_with_meta(path, cache_dir, mtime_for_thumb, file_size, orientation);
    info.thumbnail = thumb_opt.unwrap_or_default();

    if !info.is_video {
        let mut dims = if let Some(d) = decoded_dims {
            // decoded_dims already has orientation applied
            Some(d)
        } else if let (Some(w), Some(h)) = (exif_width, exif_height) {
            let d = if (5..=8).contains(&orientation) {
                (h, w)
            } else {
                (w, h)
            };
            Some(d)
        } else {
            let raw_dims = image::ImageReader::open(path)
                .ok()
                .and_then(|r| r.into_dimensions().ok());
            if (5..=8).contains(&orientation) {
                raw_dims.map(|(w, h)| (h, w))
            } else {
                raw_dims
            }
        };

        if let Some((w, h)) = dims.take() {
            info.width = w;
            info.height = h;
            if h > 0 {
                info.aspect_ratio = w as f64 / h as f64;
            }
        }
    }

    let xmp_path = path.with_extension("xmp");
    if let Ok(content) = fs::read_to_string(&xmp_path) {
        if let Some(xmp) = super::xmp::parse_xmp_content(&content) {
            info.rating = xmp.rating;
            info.color_label = xmp.color_label;
            info.flag_status = xmp.flag_status;
            info.tags = xmp.tags;
            info.develop_settings = xmp.develop_settings;
        }
    }

    Some(info)
}

fn parse_gps_coordinate(value: &exif::Value, reference: &str) -> Option<f64> {
    match value {
        exif::Value::Rational(rats) if rats.len() >= 3 => {
            let deg = rats[0].to_f64();
            let min = rats[1].to_f64();
            let sec = rats[2].to_f64();
            if !deg.is_finite() || !min.is_finite() || !sec.is_finite() {
                return None;
            }
            let mut coord = deg + min / 60.0 + sec / 3600.0;
            if !coord.is_finite() {
                return None;
            }
            let ref_str = reference.trim_matches('"').trim();
            if ref_str == "S" || ref_str == "W" {
                coord = -coord;
            }
            Some(coord)
        }
        _ => None,
    }
}

fn is_direct_child(folder: &Path, file_path: &Path) -> bool {
    let parent = match file_path.parent() {
        Some(p) => p,
        None => return false,
    };
    let parent_str = parent
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    let folder_str = folder
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if cfg!(windows) {
        parent_str.eq_ignore_ascii_case(&folder_str)
    } else {
        parent_str == folder_str
    }
}

fn enqueue_background_onnx_tasks(files: Vec<PathBuf>) {
    if files.is_empty() {
        return;
    }
    let gen = ONNX_SCAN_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let _ = ONNX_QUEUE_TX.send((gen, files));
}

fn get_modified_time(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .and_then(|t| {
            t.duration_since(std::time::SystemTime::UNIX_EPOCH)
                .map_err(std::io::Error::other)
        })
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn get_effective_modified_time(path: &Path) -> u64 {
    let img_mtime = get_modified_time(path);
    let xmp_path = path.with_extension("xmp");
    let xmp_mtime = if xmp_path.exists() {
        get_modified_time(&xmp_path)
    } else {
        0
    };
    img_mtime.max(xmp_mtime)
}

/// Scan a folder and return all image infos
#[tauri::command]
pub async fn scan_folder(
    app: AppHandle,
    path: String,
    recursive: bool,
) -> Result<Vec<ImageInfo>, String> {
    log::info!("Starting folder scan: {} (recursive={})", path, recursive);
    crate::register_scanned_root(Path::new(&path));

    let result = tauri::async_runtime::spawn_blocking(move || {
        let cache_dir = super::thumbnails::get_thumbnail_cache_dir();

        let files = collect_files(&path, recursive);
        let total = files.len() as u32;
        log::info!("Found {} files to scan", total);

        if total == 0 {
            log::info!("Scan completed. No files found.");
            return Ok(vec![]);
        }

        let db_mtimes = crate::db::get_folder_mtimes(&path).unwrap_or_default();
        let db_mtimes_norm: HashMap<String, (String, u64)> = db_mtimes
            .iter()
            .map(|(k, &v)| (normalize_path_key(k), (k.clone(), v)))
            .collect();

        let _ = app.emit(
            "scan-progress",
            serde_json::json!({
                "current": 0,
                "total": total,
                "current_file": ""
            }),
        );

        let file_stats: Vec<(PathBuf, String, u64)> = files
            .par_iter()
            .map(|file_path| {
                let path_str = file_path.to_string_lossy().to_string();
                let norm_key = normalize_path_key(&path_str);
                let mtime = get_effective_modified_time(file_path);
                (file_path.clone(), norm_key, mtime)
            })
            .collect();

        let mut cached_paths = Vec::new();
        let mut uncached_files = Vec::new();
        let mut file_paths_norm_set = HashSet::with_capacity(file_stats.len());

        for (file_path, norm_key, mtime) in file_stats {
            file_paths_norm_set.insert(norm_key.clone());
            if let Some((db_exact_path, cached_mtime)) = db_mtimes_norm.get(&norm_key) {
                if *cached_mtime == mtime {
                    cached_paths.push(db_exact_path.clone());
                    continue;
                }
            }
            uncached_files.push((file_path, mtime));
        }

        let mut final_results = Vec::new();
        let mut current_count = 0;

        let mut cached_infos = if cached_paths.is_empty() {
            Vec::new()
        } else {
            crate::db::get_images_by_paths(&cached_paths).unwrap_or_default()
        };

        let cache_dir_ref = &cache_dir;

        // Parallel thumbnail repair for cached entries using global Rayon pool
        let updated_cached: Vec<(ImageInfo, u64)> = cached_infos
            .par_iter_mut()
            .filter_map(|info| {
                if info.thumbnail.is_empty()
                    || !fs::metadata(Path::new(&info.thumbnail))
                        .is_ok_and(|m| m.is_file() && m.len() > 0)
                {
                    if let Some(thumb) = generate_thumbnail(Path::new(&info.path), cache_dir_ref) {
                        info.thumbnail = thumb;
                        let mtime = get_effective_modified_time(Path::new(&info.path));
                        return Some((info.clone(), mtime));
                    }
                }
                None
            })
            .collect();

        if !updated_cached.is_empty() {
            let to_save: Vec<(&ImageInfo, u64)> =
                updated_cached.iter().map(|(i, m)| (i, *m)).collect();
            let _ = crate::db::save_images_batch(&to_save);
        }

        let chunk_size = if total > 200 { 25 } else { 10 };
        for chunk in cached_infos.chunks(chunk_size) {
            let _ = app.emit("image-scanned-batch", chunk.to_vec());
            current_count += chunk.len() as u32;
            let _ = app.emit(
                "scan-progress",
                serde_json::json!({
                    "current": current_count,
                    "total": total,
                    "current_file": chunk.last().map(|i| i.path.clone()).unwrap_or_default()
                }),
            );
        }
        final_results.append(&mut cached_infos);

        let counter = AtomicU32::new(current_count);
        let (tx, rx) = mpsc::channel();

        let app_clone = app.clone();
        let batch_thread = std::thread::spawn(move || {
            let mut batch = Vec::new();
            for info in rx {
                batch.push(info);
                if batch.len() >= chunk_size {
                    let _ = app_clone.emit("image-scanned-batch", batch.clone());
                    batch.clear();
                }
            }
            if !batch.is_empty() {
                let _ = app_clone.emit("image-scanned-batch", batch);
            }
        });

        let progress_step = if total > 500 {
            10
        } else if total > 100 {
            5
        } else {
            1
        };

        let new_infos: Vec<(ImageInfo, u64)> = uncached_files
            .par_iter()
            .filter_map(|(file_path, mtime)| {
                let path_str = file_path.to_string_lossy().to_string();
                let res = process_single_file(file_path, cache_dir_ref, *mtime);
                if let Some(ref info) = res {
                    let _ = tx.send(info.clone());
                }
                let current = counter.fetch_add(1, Ordering::SeqCst) + 1;
                if current.is_multiple_of(progress_step) || current == total || current == 1 {
                    let _ = app.emit(
                        "scan-progress",
                        serde_json::json!({
                            "current": current,
                            "total": total,
                            "current_file": path_str
                        }),
                    );
                }
                res.map(|info| (info, *mtime))
            })
            .collect();

        drop(tx);
        let _ = batch_thread.join();

        let mut to_save_refs = Vec::new();
        for (info, mtime) in &new_infos {
            final_results.push(info.clone());
            to_save_refs.push((info, *mtime));
        }

        final_results.sort_by(|a, b| a.path.cmp(&b.path));

        if !to_save_refs.is_empty() {
            if let Err(e) = crate::db::save_images_batch(&to_save_refs) {
                log::error!("Failed to save scanned images to database: {}", e);
            }
            let newly_scanned_paths: Vec<PathBuf> =
                uncached_files.into_iter().map(|(p, _)| p).collect();
            enqueue_background_onnx_tasks(newly_scanned_paths);
        }

        let mut to_delete = Vec::new();
        let root_path_buf = PathBuf::from(&path);
        for cached_path in db_mtimes.keys() {
            if !recursive && !is_direct_child(&root_path_buf, Path::new(cached_path)) {
                continue;
            }
            if !file_paths_norm_set.contains(&normalize_path_key(cached_path)) {
                to_delete.push(cached_path.clone());
            }
        }

        if !to_delete.is_empty() {
            if let Err(e) = crate::db::delete_images_batch(&to_delete) {
                log::error!("Failed to delete orphaned database records: {}", e);
            }
        }

        log::info!(
            "Folder scan completed. Successfully processed {} files.",
            final_results.len()
        );

        let _ = app.emit(
            "scan-finished",
            serde_json::json!({
                "total": final_results.len()
            }),
        );

        Ok::<Vec<ImageInfo>, String>(final_results)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))??;

    Ok(result)
}

/// Get file count in a directory (for preview)
#[tauri::command]
pub async fn count_files(path: String, recursive: bool) -> Result<u32, String> {
    let count =
        tauri::async_runtime::spawn_blocking(move || collect_files(&path, recursive).len() as u32)
            .await
            .map_err(|e| format!("Task failed: {}", e))?;
    Ok(count)
}

/// JS error logger command
#[tauri::command]
pub fn log_js(message: String) {
    log::info!("[JS] {}", message);
}
