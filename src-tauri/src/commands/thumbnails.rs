use crate::models::image_info::{RAW_EXTENSIONS, VIDEO_EXTENSIONS};
use image::imageops::FilterType;
use once_cell::sync::Lazy;
use parking_lot::RwLock;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const THUMBNAIL_SIZE: u32 = 256;
const MAX_THUMBNAIL_CACHE_ENTRIES: usize = 20_000;
pub const PREVIEW_CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone)]
struct CachedThumbEntry {
    thumb_path: String,
    mtime: u64,
    file_size: u64,
    last_seq: Arc<AtomicU64>,
}

struct BoundedThumbCache {
    map: HashMap<String, CachedThumbEntry>,
    order: VecDeque<(String, u64)>,
    capacity: usize,
    seq: AtomicU64,
}

impl BoundedThumbCache {
    fn new() -> Self {
        Self::with_capacity(MAX_THUMBNAIL_CACHE_ENTRIES)
    }

    fn with_capacity(capacity: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            capacity: capacity.max(1),
            seq: AtomicU64::new(0),
        }
    }

    fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn get(&self, path: &str) -> Option<&CachedThumbEntry> {
        let entry = self.map.get(path)?;
        entry.last_seq.store(self.next_seq(), Ordering::Relaxed);
        Some(entry)
    }

    fn insert(&mut self, path: String, mut entry: CachedThumbEntry) {
        let s = self.next_seq();
        entry.last_seq = Arc::new(AtomicU64::new(s));

        if self.map.contains_key(&path) {
            self.order.retain(|(k, _)| k != &path);
            self.order.push_back((path.clone(), s));
            self.map.insert(path, entry);
            return;
        }

        while self.map.len() >= self.capacity {
            if let Some((oldest_key, recorded_seq)) = self.order.pop_front() {
                if let Some(cur_entry) = self.map.get(&oldest_key) {
                    let cur_seq = cur_entry.last_seq.load(Ordering::Relaxed);
                    if cur_seq != recorded_seq {
                        // Accessed more recently than recorded_seq; move to back with current seq
                        self.order.push_back((oldest_key, cur_seq));
                        continue;
                    }
                    self.map.remove(&oldest_key);
                }
            } else {
                break;
            }
        }
        self.order.push_back((path.clone(), s));
        self.map.insert(path, entry);
    }

    fn remove(&mut self, path: &str) {
        if self.map.remove(path).is_some() {
            self.order.retain(|(k, _)| k != path);
        }
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
    }
}

static THUMBNAIL_PATH_CACHE: Lazy<RwLock<BoundedThumbCache>> =
    Lazy::new(|| RwLock::new(BoundedThumbCache::new()));

/// Save a DynamicImage atomically using a temp file in the target directory + atomic_replace_file
pub fn save_image_atomic(
    img: &image::DynamicImage,
    target: &Path,
    fmt: image::ImageFormat,
) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let ext = target.extension().and_then(|e| e.to_str()).unwrap_or("jpg");
    let tmp_path = target.with_extension(format!("{}.{}.tmp", ext, uuid::Uuid::new_v4()));
    if let Err(e) = img.save_with_format(&tmp_path, fmt) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to encode image: {}", e));
    }
    if let Err(e) = super::export::atomic_replace_file(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to replace image atomically: {}", e));
    }
    Ok(())
}

fn is_non_empty_file(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

pub fn get_file_mtime_and_size(path: &Path) -> (u64, u64) {
    match fs::metadata(path) {
        Ok(m) => {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            (mtime, m.len())
        }
        Err(_) => (0, 0),
    }
}

pub fn get_thumbnail_cache_dir() -> PathBuf {
    let settings = super::settings::load_settings();
    let dir = if settings.thumbnail_cache_path.trim().is_empty() {
        dirs::home_dir()
            .unwrap_or_default()
            .join(".wiphoto")
            .join("cache")
            .join("thumbnails")
    } else {
        PathBuf::from(settings.thumbnail_cache_path)
    };
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn get_preview_cache_dir() -> PathBuf {
    let dir = dirs::home_dir()
        .unwrap_or_default()
        .join(".wiphoto")
        .join("cache")
        .join("previews");
    let _ = fs::create_dir_all(&dir);
    dir
}

pub fn versioned_path_hash(path: &str, mtime: u64, file_size: u64, extra: Option<u32>) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    hasher.update(b"|");
    hasher.update(mtime.to_le_bytes());
    hasher.update(file_size.to_le_bytes());
    if let Some(ex) = extra {
        hasher.update(ex.to_le_bytes());
    }
    hex::encode(hasher.finalize())
}

/// Helper: Store thumbnail mapping in memory cache
pub fn update_in_memory_thumbnail_cache(path: String, thumb_path: String) {
    let (mtime, file_size) = get_file_mtime_and_size(Path::new(&path));
    THUMBNAIL_PATH_CACHE.write().insert(
        path,
        CachedThumbEntry {
            thumb_path,
            mtime,
            file_size,
            last_seq: Arc::new(AtomicU64::new(0)),
        },
    );
}

/// Helper: Store thumbnail mapping with already-known mtime & size
pub fn update_in_memory_thumbnail_cache_with_meta(
    path: String,
    thumb_path: String,
    mtime: u64,
    file_size: u64,
) {
    THUMBNAIL_PATH_CACHE.write().insert(
        path,
        CachedThumbEntry {
            thumb_path,
            mtime,
            file_size,
            last_seq: Arc::new(AtomicU64::new(0)),
        },
    );
}

/// Invalidate cached thumbnail entry when an image is modified/moved/deleted
pub fn invalidate_thumbnail_cache(path: &str) {
    THUMBNAIL_PATH_CACHE.write().remove(path);
}

/// Helper: Lookup thumbnail path from memory cache (verifies existence & mtime/size, refreshes O(1) LRU)
pub fn get_cached_thumbnail_path(path: &str) -> Option<String> {
    let cache = THUMBNAIL_PATH_CACHE.read();
    let entry = cache.get(path)?;
    if is_non_empty_file(Path::new(&entry.thumb_path)) {
        if entry.mtime != 0 || entry.file_size != 0 {
            let (cur_mtime, cur_size) = get_file_mtime_and_size(Path::new(path));
            if cur_mtime != entry.mtime || cur_size != entry.file_size {
                return None;
            }
        }
        return Some(entry.thumb_path.clone());
    }
    None
}

/// Helper: Generate or load cached video placeholder thumbnail
pub fn generate_video_placeholder(cache_dir: &Path, hash: &str) -> Option<String> {
    let cache_file = cache_dir.join(format!("vid_{}.jpg", hash));
    if is_non_empty_file(&cache_file) {
        return Some(cache_file.to_string_lossy().to_string());
    }

    let mut img = image::RgbaImage::new(THUMBNAIL_SIZE, THUMBNAIL_SIZE);
    for pixel in img.pixels_mut() {
        *pixel = image::Rgba([40, 44, 58, 255]);
    }
    let cx = THUMBNAIL_SIZE as f32 / 2.0;
    let cy = THUMBNAIL_SIZE as f32 / 2.0;
    let size = 40.0f32;
    for y in 0..THUMBNAIL_SIZE {
        for x in 0..THUMBNAIL_SIZE {
            let fx = x as f32 - cx + size * 0.3;
            let fy = y as f32 - cy;
            if fx >= -size * 0.5 && fx <= size * 0.5 {
                let max_y = size * 0.5 * (1.0 - fx / (size * 0.5));
                if fy.abs() <= max_y {
                    img.put_pixel(x, y, image::Rgba([200, 200, 200, 220]));
                }
            }
        }
    }
    let _ = fs::create_dir_all(cache_dir);
    let dyn_img = image::DynamicImage::ImageRgba8(img);
    if save_image_atomic(&dyn_img, &cache_file, image::ImageFormat::Jpeg).is_err() {
        return None;
    }
    Some(cache_file.to_string_lossy().to_string())
}

/// Helper: Get cached thumbnail path or generate thumbnail synchronously on disk
pub fn get_or_generate_thumbnail_sync(path: &str) -> Result<String, String> {
    let file_path = Path::new(path);
    if !file_path.exists() {
        return Err("File not found".into());
    }

    if let Some(cached_file) = get_cached_thumbnail_path(path) {
        return Ok(cached_file);
    }

    let cache_dir = get_thumbnail_cache_dir();
    let (mtime, file_size) = get_file_mtime_and_size(file_path);
    let hash = versioned_path_hash(path, mtime, file_size, None);
    let cache_file = cache_dir.join(format!("{}.jpg", hash));
    let cache_file_str = cache_file.to_string_lossy().to_string();

    if is_non_empty_file(&cache_file) {
        THUMBNAIL_PATH_CACHE.write().insert(
            path.to_string(),
            CachedThumbEntry {
                thumb_path: cache_file_str.clone(),
                mtime,
                file_size,
                last_seq: Arc::new(AtomicU64::new(0)),
            },
        );
        return Ok(cache_file_str);
    }

    let ext = file_path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    if VIDEO_EXTENSIONS.contains(&ext.as_str()) {
        if let Some(vid_path) = generate_video_placeholder(&cache_dir, &hash) {
            THUMBNAIL_PATH_CACHE.write().insert(
                path.to_string(),
                CachedThumbEntry {
                    thumb_path: vid_path.clone(),
                    mtime,
                    file_size,
                    last_seq: Arc::new(AtomicU64::new(0)),
                },
            );
            return Ok(vid_path);
        }
        return Err("Failed to generate video placeholder".into());
    }

    let img = if ext == "jxl" {
        super::export::load_jxl(file_path)
            .ok_or_else(|| "Failed to decode JXL image".to_string())?
    } else if RAW_EXTENSIONS.contains(&ext.as_str()) {
        if let Some(bytes) = super::raw_utils::extract_embedded_jpeg_fast(file_path) {
            let decoded = image::load_from_memory(&bytes)
                .map_err(|e| format!("Failed to decode embedded RAW JPEG: {}", e))?;
            super::export::apply_exif_orientation(decoded, file_path)
        } else {
            return Err("Failed to extract preview from RAW file".into());
        }
    } else {
        let decoded = image::open(file_path).map_err(|e| format!("Failed to open image: {}", e))?;
        super::export::apply_exif_orientation(decoded, file_path)
    };

    let thumb = img.resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, FilterType::Triangle);

    save_image_atomic(&thumb, &cache_file, image::ImageFormat::Jpeg)
        .map_err(|e| format!("Failed to save thumbnail: {}", e))?;

    THUMBNAIL_PATH_CACHE.write().insert(
        path.to_string(),
        CachedThumbEntry {
            thumb_path: cache_file_str.clone(),
            mtime,
            file_size,
            last_seq: Arc::new(AtomicU64::new(0)),
        },
    );
    Ok(cache_file_str)
}

/// Retrieve cached thumbnail file path (Zero-Copy)
#[tauri::command]
pub async fn get_thumbnail(path: String) -> Result<String, String> {
    if let Some(cached_file) = get_cached_thumbnail_path(&path) {
        return Ok(cached_file);
    }
    let path_clone = path.clone();
    tauri::async_runtime::spawn_blocking(move || get_or_generate_thumbnail_sync(&path_clone))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Load full-resolution image file path (Zero-Copy, with versioned preview cache for RAW/resized)
#[tauri::command]
pub async fn load_full_image(path: String, max_size: Option<u32>) -> Result<String, String> {
    let file_path = Path::new(&path);
    if !file_path.exists() {
        return Err("File not found".into());
    }

    let ext = file_path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    let is_raw = RAW_EXTENSIONS.contains(&ext.as_str());

    // If standard image and no max_size resize requested, return original file path directly
    if !is_raw && max_size.is_none() && ext != "jxl" {
        return Ok(path);
    }

    let path_clone = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let src_path = Path::new(&path_clone);
        let cache_dir = get_preview_cache_dir();
        let (mtime, file_size) = get_file_mtime_and_size(src_path);
        let hash = versioned_path_hash(&path_clone, mtime, file_size, max_size);
        let preview_file = cache_dir.join(format!("{}.jpg", hash));

        if is_non_empty_file(&preview_file) {
            return Ok(preview_file.to_string_lossy().to_string());
        }

        let img = super::export::decode_image_for_processing(src_path)
            .ok_or_else(|| "Failed to decode image preview".to_string())?;

        let img = if let Some(max) = max_size {
            let (w, h) = image::GenericImageView::dimensions(&img);
            if w > max || h > max {
                img.resize(max, max, FilterType::Triangle)
            } else {
                img
            }
        } else {
            img
        };

        save_image_atomic(&img, &preview_file, image::ImageFormat::Jpeg)
            .map_err(|e| format!("Failed to save preview: {}", e))?;
        let _ = prune_dir_to_max_bytes(&cache_dir, PREVIEW_CACHE_MAX_BYTES);

        Ok(preview_file.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

fn clear_jpg_cache_dir(dir: &Path) -> u32 {
    let mut count = 0u32;
    if dir.exists() {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().is_some_and(|e| e == "jpg") && fs::remove_file(p).is_ok() {
                    count += 1;
                }
            }
        }
    }
    count
}

fn prune_jpg_cache_dir(dir: &Path, max_age: std::time::Duration) -> u32 {
    if !dir.exists() {
        return 0;
    }
    let mut count = 0u32;
    let now = std::time::SystemTime::now();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "jpg") {
                let should_delete = fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|modified| now.duration_since(modified).ok())
                    .is_some_and(|age| age > max_age);
                if should_delete && fs::remove_file(path).is_ok() {
                    count += 1;
                }
            }
        }
    }
    count
}

/// LRU-prune `.jpg` files in `dir` by modified timestamp until total size <= `max_bytes`
pub fn prune_dir_to_max_bytes(dir: &Path, max_bytes: u64) -> u32 {
    if !dir.exists() {
        return 0;
    }
    let mut entries_meta: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total_size: u64 = 0;

    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "jpg") {
                if let Ok(meta) = fs::metadata(&path) {
                    if meta.is_file() {
                        let len = meta.len();
                        let mtime = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                        total_size = total_size.saturating_add(len);
                        entries_meta.push((path, len, mtime));
                    }
                }
            }
        }
    }

    if total_size <= max_bytes {
        return 0;
    }

    entries_meta.sort_by_key(|(_, _, mtime)| *mtime);

    let mut removed = 0u32;
    for (path, len, _) in entries_meta {
        if total_size <= max_bytes {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total_size = total_size.saturating_sub(len);
            removed += 1;
        }
    }
    removed
}

/// Clear thumbnail and preview caches
pub fn clear_thumbnail_cache() -> Result<u32, String> {
    THUMBNAIL_PATH_CACHE.write().clear();
    let thumb_dir = get_thumbnail_cache_dir();
    let preview_dir = get_preview_cache_dir();
    Ok(clear_jpg_cache_dir(&thumb_dir) + clear_jpg_cache_dir(&preview_dir))
}

#[tauri::command(rename = "clear_thumbnail_cache")]
pub async fn clear_thumbnail_cache_cmd() -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(clear_thumbnail_cache)
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Auto-prune thumbnail and preview cache files older than 30 days and cap previews at 512 MB
pub fn auto_prune_thumbnail_cache() -> Result<u32, String> {
    let max_age = std::time::Duration::from_secs(30 * 24 * 60 * 60);
    let thumb_dir = get_thumbnail_cache_dir();
    let preview_dir = get_preview_cache_dir();
    let age_pruned =
        prune_jpg_cache_dir(&thumb_dir, max_age) + prune_jpg_cache_dir(&preview_dir, max_age);
    let size_pruned = prune_dir_to_max_bytes(&preview_dir, PREVIEW_CACHE_MAX_BYTES);
    Ok(age_pruned + size_pruned)
}

fn encode_asset_url_path(path: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(path.len());
    for byte in path.as_bytes() {
        match byte {
            b'%'
            | b'#'
            | b'?'
            | b' '
            | b'&'
            | b'+'
            | b'"'
            | b'<'
            | b'>'
            | b'|'
            | b'^'
            | b'`'
            | b'{'
            | b'}'
            | b'['
            | b']'
            | 0x00..=0x1F
            | 0x7F => {
                let _ = write!(out, "%{:02X}", byte);
            }
            _ => out.push(*byte as char),
        }
    }
    out
}

/// Get asset protocol URL for zero-copy rendering (PROJECT.md contract)
#[tauri::command]
pub fn get_image_url(path: String) -> String {
    format!("asset://localhost/{}", encode_asset_url_path(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_get_image_url() {
        let url = get_image_url("C:/photos/test.jpg".into());
        assert_eq!(url, "asset://localhost/C:/photos/test.jpg");
    }

    #[test]
    fn test_get_image_url_encodes_reserved_chars() {
        let url = get_image_url("C:/photos/my #1 photo?.jpg".into());
        assert_eq!(url, "asset://localhost/C:/photos/my%20%231%20photo%3F.jpg");
        let path_part = url.strip_prefix("asset://localhost/").unwrap();
        assert_eq!(
            crate::decode_percent(path_part),
            "C:/photos/my #1 photo?.jpg"
        );
    }

    #[test]
    fn test_bounded_thumb_cache_true_lru_and_remove() {
        let mut cache = BoundedThumbCache::with_capacity(2);
        let mk = |t: &str| CachedThumbEntry {
            thumb_path: t.to_string(),
            mtime: 1,
            file_size: 10,
            last_seq: Arc::new(AtomicU64::new(0)),
        };

        cache.insert("a".to_string(), mk("ta"));
        cache.insert("b".to_string(), mk("tb"));
        // Access "a" so "b" becomes LRU
        assert_eq!(cache.get("a").unwrap().thumb_path, "ta");
        // Insert "c" -> should evict "b", NOT "a"
        cache.insert("c".to_string(), mk("tc"));
        assert!(cache.map.contains_key("a"));
        assert!(!cache.map.contains_key("b"));
        assert!(cache.map.contains_key("c"));
        assert_eq!(cache.order.len(), cache.map.len());

        // Remove "a" -> order must shrink too
        cache.remove("a");
        assert!(!cache.map.contains_key("a"));
        assert_eq!(cache.order.len(), 1);
        assert_eq!(cache.order.front().map(|(k, _)| k.as_str()), Some("c"));
    }
}
