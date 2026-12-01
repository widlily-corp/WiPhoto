use once_cell::sync::Lazy;
use parking_lot::Mutex;
use rayon::prelude::*;
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path};

const TRASH_DIR_NAME: &str = ".wiphoto/trash";
static TRASH_METADATA_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

fn get_trash_dir() -> std::path::PathBuf {
    let dir = dirs::home_dir().unwrap_or_default().join(TRASH_DIR_NAME);
    let _ = fs::create_dir_all(&dir);
    dir
}

fn move_file_resilient(src: &Path, dest: &Path) -> bool {
    if fs::rename(src, dest).is_ok() {
        return true;
    }
    if fs::copy(src, dest).is_ok() {
        if fs::remove_file(src).is_ok() {
            return true;
        }
        // Source could not be removed (e.g. locked on Windows); roll back destination copy
        let _ = fs::remove_file(dest);
    }
    false
}

fn load_trash_metadata_locked(metadata_path: &Path) -> HashMap<String, String> {
    if metadata_path.exists() {
        let content = fs::read_to_string(metadata_path).unwrap_or_default();
        serde_json::from_str(&content).unwrap_or_default()
    } else {
        HashMap::new()
    }
}

fn save_trash_metadata_locked(metadata_path: &Path, map: &HashMap<String, String>) {
    let content = serde_json::to_string_pretty(map).unwrap_or_default();
    let tmp_path = metadata_path.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
    if fs::write(&tmp_path, content).is_ok()
        && super::export::atomic_replace_file(&tmp_path, metadata_path).is_err()
    {
        let _ = fs::remove_file(&tmp_path);
    }
}

fn is_single_normal_filename(name: &str) -> bool {
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return false;
    }
    let mut comps = Path::new(name).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// Move files to WiPhoto trash
pub fn delete_files(paths: Vec<String>) -> Result<Vec<String>, String> {
    let trash_dir = get_trash_dir();
    let mut deleted = Vec::new();
    let metadata_path = trash_dir.join(".trash_metadata.json");

    let mut pending_meta_entries = Vec::new();

    for path in &paths {
        let src = Path::new(path);
        if !src.exists() {
            continue;
        }

        let filename = src
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let mut dest = trash_dir.join(&filename);

        if dest.exists() {
            let stem = src
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            let ext = src
                .extension()
                .map(|e| e.to_string_lossy().to_string())
                .unwrap_or_default();
            let mut counter = 1;
            loop {
                let new_name = if ext.is_empty() {
                    format!("{}_{}", stem, counter)
                } else {
                    format!("{}_{}.{}", stem, counter, ext)
                };
                dest = trash_dir.join(&new_name);
                if !dest.exists() {
                    break;
                }
                counter += 1;
            }
        }

        if move_file_resilient(src, &dest) {
            deleted.push(path.clone());
            super::thumbnails::invalidate_thumbnail_cache(path);

            let trash_filename = dest
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            pending_meta_entries.push((trash_filename, path.clone()));

            let xmp_src = Path::new(path).with_extension("xmp");
            if xmp_src.exists() {
                let xmp_dest = dest.with_extension("xmp");
                let _ = move_file_resilient(&xmp_src, &xmp_dest);
            }
        }
    }

    if !deleted.is_empty() {
        {
            let _guard = TRASH_METADATA_LOCK.lock();
            let mut metadata_map = load_trash_metadata_locked(&metadata_path);
            for (k, v) in pending_meta_entries {
                metadata_map.insert(k, v);
            }
            save_trash_metadata_locked(&metadata_path, &metadata_map);
        }
        let _ = crate::db::delete_images_batch(&deleted);
    }

    Ok(deleted)
}

#[tauri::command(rename = "delete_files")]
pub async fn delete_files_cmd(paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || delete_files(paths))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Copy files to destination
pub fn copy_files(paths: Vec<String>, dest_dir: String) -> Result<u32, String> {
    let dest = Path::new(&dest_dir);
    if !dest.exists() {
        return Err("Destination directory does not exist".into());
    }

    let mut count = 0u32;
    for path in &paths {
        let src = Path::new(path);
        if !src.exists() {
            continue;
        }
        let filename = src.file_name().unwrap_or_default();
        let dest_file = dest.join(filename);

        if dest_file == *src {
            continue;
        }

        if fs::copy(src, &dest_file).is_ok() {
            count += 1;
            let xmp_src = src.with_extension("xmp");
            if xmp_src.exists() {
                let xmp_dest = dest_file.with_extension("xmp");
                let _ = fs::copy(&xmp_src, &xmp_dest);
            }
        }
    }

    Ok(count)
}

#[tauri::command(rename = "copy_files")]
pub async fn copy_files_cmd(paths: Vec<String>, dest_dir: String) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || copy_files(paths, dest_dir))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Move files to destination
pub fn move_files(paths: Vec<String>, dest_dir: String) -> Result<Vec<String>, String> {
    let dest = Path::new(&dest_dir);
    if !dest.exists() {
        return Err("Destination directory does not exist".into());
    }

    let mut moved = Vec::new();
    for path in &paths {
        let src = Path::new(path);
        if !src.exists() {
            continue;
        }
        let filename = src.file_name().unwrap_or_default();
        let dest_file = dest.join(filename);

        if dest_file == *src {
            continue;
        }

        if move_file_resilient(src, &dest_file) {
            moved.push(path.clone());
            super::thumbnails::invalidate_thumbnail_cache(path);

            let new_path_str = dest_file.to_string_lossy().to_string();
            let new_fname = filename.to_string_lossy().to_string();
            let _ = crate::db::rename_image_path(path, &new_path_str, &new_fname);

            let xmp_src = src.with_extension("xmp");
            if xmp_src.exists() {
                let xmp_dest = dest_file.with_extension("xmp");
                let _ = move_file_resilient(&xmp_src, &xmp_dest);
            }
        }
    }

    Ok(moved)
}

#[tauri::command(rename = "move_files")]
pub async fn move_files_cmd(paths: Vec<String>, dest_dir: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || move_files(paths, dest_dir))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Permanently delete files (from trash)
pub fn delete_permanently(paths: Vec<String>) -> Result<u32, String> {
    let mut deleted_paths = Vec::new();
    for path in &paths {
        if fs::remove_file(path).is_ok() {
            deleted_paths.push(path.clone());
            super::thumbnails::invalidate_thumbnail_cache(path);
            let xmp_path = Path::new(path).with_extension("xmp");
            let _ = fs::remove_file(&xmp_path);
        }
    }
    if !deleted_paths.is_empty() {
        let _ = crate::db::delete_images_batch(&deleted_paths);
    }
    Ok(deleted_paths.len() as u32)
}

#[tauri::command(rename = "delete_permanently")]
pub async fn delete_permanently_cmd(paths: Vec<String>) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || delete_permanently(paths))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Batch rename files safely without overwriting existing targets
pub fn batch_rename(rename_map: Vec<(String, String)>) -> Result<u32, String> {
    let mut count = 0u32;
    for (old_path, new_path) in &rename_map {
        if old_path == new_path {
            continue;
        }
        let old_p = Path::new(old_path);
        let new_p = Path::new(new_path);
        if !old_p.exists() {
            continue;
        }
        let is_case_only_rename = cfg!(windows) && old_path.eq_ignore_ascii_case(new_path);
        if new_p.exists() && !is_case_only_rename {
            log::warn!(
                "Skipping batch rename from {} to {}: target already exists",
                old_path,
                new_path
            );
            continue;
        }

        if fs::rename(old_p, new_p).is_ok() {
            count += 1;
            super::thumbnails::invalidate_thumbnail_cache(old_path);
            let new_fname = new_p
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            let _ = crate::db::rename_image_path(old_path, new_path, &new_fname);

            let xmp_old = old_p.with_extension("xmp");
            let xmp_new = new_p.with_extension("xmp");
            if xmp_old.exists() {
                let _ = fs::rename(&xmp_old, &xmp_new);
            }
        }
    }
    Ok(count)
}

#[tauri::command(rename = "batch_rename")]
pub async fn batch_rename_cmd(rename_map: Vec<(String, String)>) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || batch_rename(rename_map))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Get directory tree structure
pub fn get_folder_tree(root_path: String) -> Result<Vec<FolderNode>, String> {
    let root = Path::new(&root_path);
    if !root.exists() {
        return Err("Path does not exist".into());
    }
    Ok(build_folder_tree(root, 3))
}

#[tauri::command(rename = "get_folder_tree")]
pub async fn get_folder_tree_cmd(root_path: String) -> Result<Vec<FolderNode>, String> {
    tauri::async_runtime::spawn_blocking(move || get_folder_tree(root_path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct FolderNode {
    pub name: String,
    pub path: String,
    pub children: Vec<FolderNode>,
    pub file_count: u32,
}

fn build_folder_tree(dir: &Path, depth: u32) -> Vec<FolderNode> {
    if depth == 0 {
        return vec![];
    }

    let mut nodes = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let name = path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_string();
                if name.starts_with('.') {
                    continue;
                }
                let file_count = count_images_in_dir(&path);
                let children = build_folder_tree(&path, depth - 1);
                nodes.push(FolderNode {
                    name,
                    path: path.to_string_lossy().to_string(),
                    children,
                    file_count,
                });
            }
        }
    }
    nodes.sort_by_key(|a| a.name.to_lowercase());
    nodes
}

fn count_images_in_dir(dir: &Path) -> u32 {
    let mut count = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry.path().is_file() {
                if let Some(ext) = entry.path().extension() {
                    let ext = ext.to_string_lossy().to_lowercase();
                    if crate::models::image_info::is_supported_extension(&ext) {
                        count += 1;
                    }
                }
            }
        }
    }
    count
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct TrashItem {
    pub filename: String,
    pub path: String,
    pub original_path: String,
    pub file_size: u64,
    pub thumbnail: String,
    pub is_video: bool,
    pub is_raw: bool,
}

/// List all files in the trash with metadata and thumbnails (offloaded + parallelized)
#[tauri::command]
pub async fn list_trash() -> Result<Vec<TrashItem>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let trash_dir = get_trash_dir();
        let metadata_path = trash_dir.join(".trash_metadata.json");

        let metadata_map = {
            let _guard = TRASH_METADATA_LOCK.lock();
            load_trash_metadata_locked(&metadata_path)
        };

        let mut file_paths = Vec::new();
        if let Ok(entries) = fs::read_dir(&trash_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() {
                    let filename = path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_string();
                    if filename == ".trash_metadata.json" || filename.ends_with(".xmp") {
                        continue;
                    }
                    file_paths.push((filename, path));
                }
            }
        }

        let items: Vec<TrashItem> = file_paths
            .into_par_iter()
            .map(|(filename, path)| {
                let file_size = path.metadata().map(|m| m.len()).unwrap_or(0);
                let original_path = metadata_map
                    .get(&filename)
                    .cloned()
                    .unwrap_or_else(|| filename.clone());

                let ext = path
                    .extension()
                    .map(|e| e.to_string_lossy().to_lowercase())
                    .unwrap_or_default();
                let is_video = crate::models::image_info::VIDEO_EXTENSIONS.contains(&ext.as_str());
                let is_raw = crate::models::image_info::RAW_EXTENSIONS.contains(&ext.as_str());

                let path_str = path.to_string_lossy().to_string();
                let thumbnail = super::thumbnails::get_or_generate_thumbnail_sync(&path_str)
                    .unwrap_or_default();

                TrashItem {
                    filename,
                    path: path_str,
                    original_path,
                    file_size,
                    thumbnail,
                    is_video,
                    is_raw,
                }
            })
            .collect();

        Ok(items)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Restore a file from trash back to its original path
pub fn restore_from_trash(filename: String) -> Result<(), String> {
    if !is_single_normal_filename(&filename) {
        return Err("Invalid trash filename".into());
    }

    let trash_dir = get_trash_dir();
    let src_file = trash_dir.join(&filename);
    if !src_file.exists() {
        return Err("File does not exist in trash".into());
    }

    let metadata_path = trash_dir.join(".trash_metadata.json");
    let original_path = {
        let _guard = TRASH_METADATA_LOCK.lock();
        let metadata_map = load_trash_metadata_locked(&metadata_path);
        metadata_map
            .get(&filename)
            .cloned()
            .ok_or_else(|| "Original path not found in metadata".to_string())?
    };

    let dest_file = Path::new(&original_path);
    if let Some(parent) = dest_file.parent() {
        let _ = fs::create_dir_all(parent);
    }

    if move_file_resilient(&src_file, dest_file) {
        super::thumbnails::invalidate_thumbnail_cache(&src_file.to_string_lossy());

        let xmp_src = src_file.with_extension("xmp");
        if xmp_src.exists() {
            let xmp_dest = dest_file.with_extension("xmp");
            let _ = move_file_resilient(&xmp_src, &xmp_dest);
        }

        {
            let _guard = TRASH_METADATA_LOCK.lock();
            let mut metadata_map = load_trash_metadata_locked(&metadata_path);
            metadata_map.remove(&filename);
            save_trash_metadata_locked(&metadata_path, &metadata_map);
        }

        Ok(())
    } else {
        Err("Failed to restore file".into())
    }
}

#[tauri::command(rename = "restore_from_trash")]
pub async fn restore_from_trash_cmd(filename: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || restore_from_trash(filename))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Clear trash completely
pub fn empty_trash() -> Result<(), String> {
    let trash_dir = get_trash_dir();
    let _guard = TRASH_METADATA_LOCK.lock();
    if let Ok(entries) = fs::read_dir(&trash_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let filename = path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_string();
                if filename == ".trash_metadata.json" {
                    continue;
                }
                super::thumbnails::invalidate_thumbnail_cache(&path.to_string_lossy());
                let _ = fs::remove_file(path);
            }
        }
    }
    let metadata_path = trash_dir.join(".trash_metadata.json");
    if metadata_path.exists() {
        let _ = fs::remove_file(metadata_path);
    }
    Ok(())
}

#[tauri::command(rename = "empty_trash")]
pub async fn empty_trash_cmd() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(empty_trash)
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Open a file in the system default media player
#[tauri::command]
pub fn open_in_system_player(app: tauri::AppHandle, path: String) -> Result<(), String> {
    log::info!("Opening file in system player: {}", path);
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<String>)
        .map_err(|e| format!("Failed to open path: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_get_trash_dir() {
        // Act
        let trash_dir = get_trash_dir();

        // Assert
        assert!(trash_dir.exists());
        assert!(trash_dir.to_string_lossy().contains(".wiphoto/trash"));
    }

    #[test]
    fn test_delete_non_existent_file() {
        // Arrange
        let paths = vec!["non_existent_file.jpg".to_string()];

        // Act
        let result = delete_files(paths).expect("Failed to call delete_files");

        // Assert
        assert!(result.is_empty());
    }

    #[test]
    fn test_copy_files() {
        // Arrange
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let src_dir = dir.join("src");
        let dest_dir = dir.join("dest");
        std::fs::create_dir_all(&src_dir).unwrap();
        std::fs::create_dir_all(&dest_dir).unwrap();
        let src_file = src_dir.join("test.txt");
        std::fs::write(&src_file, "content").unwrap();

        // Act
        let result = copy_files(
            vec![src_file.to_string_lossy().to_string()],
            dest_dir.to_string_lossy().to_string(),
        )
        .expect("Failed copy");

        // Assert
        assert_eq!(result, 1);
        assert!(dest_dir.join("test.txt").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_move_files() {
        // Arrange
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let src_dir = dir.join("src");
        let dest_dir = dir.join("dest");
        std::fs::create_dir_all(&src_dir).unwrap();
        std::fs::create_dir_all(&dest_dir).unwrap();
        let src_file = src_dir.join("test.txt");
        std::fs::write(&src_file, "content").unwrap();

        // Act
        let result = move_files(
            vec![src_file.to_string_lossy().to_string()],
            dest_dir.to_string_lossy().to_string(),
        )
        .expect("Failed move");

        // Assert
        assert_eq!(result.len(), 1);
        assert!(!src_file.exists());
        assert!(dest_dir.join("test.txt").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_restore_from_trash_rejects_path_traversal() {
        assert!(restore_from_trash("../evil.jpg".to_string()).is_err());
        assert!(restore_from_trash("sub/file.jpg".to_string()).is_err());
        assert!(restore_from_trash("sub\\file.jpg".to_string()).is_err());
    }
}
