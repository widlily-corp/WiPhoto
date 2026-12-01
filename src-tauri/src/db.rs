use crate::models::image_info::{FaceEmbedding, ImageInfo};
use once_cell::sync::Lazy;
#[cfg(not(test))]
use once_cell::sync::OnceCell;
#[cfg(test)]
use parking_lot::Mutex;
#[cfg(not(test))]
use r2d2::Pool;
#[cfg(not(test))]
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, Result};
use std::collections::HashMap;
#[cfg(test)]
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

fn get_db_path() -> PathBuf {
    if cfg!(test) {
        let thread_id = format!("{:?}", std::thread::current().id())
            .chars()
            .filter(|c| c.is_alphanumeric())
            .collect::<String>();
        let temp_file = std::env::temp_dir().join(format!(
            "wiphoto_test_{}_{}.db",
            std::process::id(),
            thread_id
        ));
        return temp_file;
    }
    let dir = dirs::home_dir().unwrap_or_default().join(".wiphoto");
    let _ = fs::create_dir_all(&dir);
    dir.join("library.db")
}

#[cfg(test)]
fn open_conn_raw() -> Result<Connection> {
    let path = get_db_path();
    let conn = Connection::open(path)?;
    if let Err(e) = conn.busy_timeout(std::time::Duration::from_millis(5000)) {
        log::warn!("Failed to set SQLite busy timeout: {}", e);
    }
    if let Err(e) = conn.pragma_update(None, "journal_mode", "WAL") {
        log::warn!("Failed to set SQLite journal mode to WAL: {}", e);
    }
    if let Err(e) = conn.pragma_update(None, "synchronous", "NORMAL") {
        log::warn!("Failed to set SQLite synchronous mode: {}", e);
    }
    Ok(conn)
}

#[cfg(not(test))]
static DB_POOL: Lazy<std::result::Result<Pool<SqliteConnectionManager>, String>> =
    Lazy::new(|| {
        let path = get_db_path();
        let manager = SqliteConnectionManager::file(path).with_init(|c| {
            c.busy_timeout(std::time::Duration::from_millis(5000))?;
            c.pragma_update(None, "synchronous", "NORMAL")?;
            Ok(())
        });
        Pool::builder()
            .max_size(10)
            .build(manager)
            .map_err(|e| format!("Failed to create SQLite connection pool: {}", e))
    });

#[cfg(test)]
static TEST_CONNS: Lazy<Mutex<HashMap<std::thread::ThreadId, Connection>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
static TEST_INIT_THREADS: Lazy<Mutex<HashSet<std::thread::ThreadId>>> =
    Lazy::new(|| Mutex::new(HashSet::new()));

#[cfg(not(test))]
static DB_INITIALIZED: OnceCell<()> = OnceCell::new();

pub fn with_db<F, R>(f: F) -> Result<R>
where
    F: FnOnce(&mut Connection) -> Result<R>,
{
    #[cfg(test)]
    {
        let tid = std::thread::current().id();
        let mut map = TEST_CONNS.lock();
        if let std::collections::hash_map::Entry::Vacant(e) = map.entry(tid) {
            let conn = open_conn_raw()?;
            e.insert(conn);
        }
        let conn = map
            .get_mut(&tid)
            .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows)?;
        f(conn)
    }
    #[cfg(not(test))]
    {
        let pool = DB_POOL.as_ref().map_err(|e| {
            rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_ERROR),
                Some(e.clone()),
            )
        })?;
        let mut conn = pool.get().map_err(|e| {
            rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_ERROR),
                Some(e.to_string()),
            )
        })?;
        f(&mut conn)
    }
}

fn ensure_db_initialized() -> Result<()> {
    #[cfg(not(test))]
    {
        if DB_INITIALIZED.get().is_some() {
            return Ok(());
        }
        init_db()
    }
    #[cfg(test)]
    {
        let tid = std::thread::current().id();
        if TEST_INIT_THREADS.lock().contains(&tid) {
            return Ok(());
        }
        init_db()
    }
}

/// Initialize the SQLite database, WAL mode, tables, and indexes once
pub fn init_db() -> Result<()> {
    #[cfg(not(test))]
    if DB_INITIALIZED.get().is_some() {
        return Ok(());
    }
    #[cfg(test)]
    {
        let tid = std::thread::current().id();
        if TEST_INIT_THREADS.lock().contains(&tid) {
            return Ok(());
        }
    }

    let res = with_db(|conn| {
        if let Err(e) = conn.pragma_update(None, "journal_mode", "WAL") {
            log::warn!("Failed to set SQLite journal mode to WAL: {}", e);
        }

        conn.execute(
            "CREATE TABLE IF NOT EXISTS images (
                path TEXT PRIMARY KEY,
                filename TEXT NOT NULL,
                thumbnail TEXT NOT NULL,
                phash TEXT,
                sharpness REAL NOT NULL,
                is_best_in_group INTEGER NOT NULL,
                group_id TEXT,
                faces_count INTEGER NOT NULL,
                animals_count INTEGER NOT NULL,
                gps_latitude REAL,
                gps_longitude REAL,
                aspect_ratio REAL NOT NULL,
                camera_model TEXT NOT NULL,
                date_taken TEXT NOT NULL,
                rating INTEGER NOT NULL,
                file_size INTEGER NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                animal_species TEXT NOT NULL,
                color_label TEXT NOT NULL,
                flag_status TEXT NOT NULL,
                tags TEXT NOT NULL,
                is_video INTEGER NOT NULL,
                is_raw INTEGER NOT NULL,
                modified_time INTEGER NOT NULL,
                embedding BLOB
            )",
            [],
        )?;
        let _ = conn.execute(
            "ALTER TABLE images ADD COLUMN modified_time INTEGER DEFAULT 0",
            [],
        );
        let _ = conn.execute("ALTER TABLE images ADD COLUMN embedding BLOB", []);

        conn.execute(
            "CREATE TABLE IF NOT EXISTS face_embeddings (
                face_id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                embedding BLOB NOT NULL,
                bbox TEXT NOT NULL,
                confidence REAL NOT NULL
            )",
            [],
        )?;

        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_face_embeddings_path ON face_embeddings(path)",
            [],
        )?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_images_gps ON images(gps_latitude, gps_longitude) WHERE gps_latitude IS NOT NULL AND gps_longitude IS NOT NULL",
            [],
        )?;
        Ok(())
    });

    if res.is_ok() {
        #[cfg(not(test))]
        let _ = DB_INITIALIZED.set(());
        #[cfg(test)]
        {
            TEST_INIT_THREADS.lock().insert(std::thread::current().id());
        }
    }

    res
}

fn encode_embedding_bytes(embedding: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(embedding.len() * 4);
    for &val in embedding {
        bytes.extend_from_slice(&val.to_le_bytes());
    }
    bytes
}

fn decode_embedding_value(val: ValueRef<'_>) -> Option<Vec<f32>> {
    match val {
        ValueRef::Blob(bytes) => {
            if bytes.len() < 4 {
                return None;
            }
            let vec: Vec<f32> = bytes
                .chunks_exact(4)
                .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect();
            if vec.is_empty() {
                None
            } else {
                Some(vec)
            }
        }
        ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<f32>>(s).ok())
            .filter(|v| !v.is_empty()),
        _ => None,
    }
}

fn row_to_image_info(row: &rusqlite::Row<'_>) -> Result<ImageInfo> {
    let path_str: String = row.get(0)?;
    let filename: String = row.get(1)?;
    let thumbnail: String = row.get(2)?;
    let phash: Option<String> = row.get(3)?;
    let sharpness: f64 = row.get(4)?;
    let is_best_in_group_int: i32 = row.get(5)?;
    let group_id: Option<String> = row.get(6)?;
    let faces_count: u32 = row.get(7)?;
    let animals_count: u32 = row.get(8)?;
    let gps_latitude: Option<f64> = row.get(9)?;
    let gps_longitude: Option<f64> = row.get(10)?;
    let aspect_ratio: f64 = row.get(11)?;
    let camera_model: String = row.get(12)?;
    let date_taken: String = row.get(13)?;
    let rating: u8 = row.get(14)?;
    let file_size: u64 = row.get(15)?;
    let width: u32 = row.get(16)?;
    let height: u32 = row.get(17)?;
    let animal_species_str: String = row.get(18)?;
    let color_label: String = row.get(19)?;
    let flag_status: String = row.get(20)?;
    let tags_str: String = row.get(21)?;
    let is_video_int: i32 = row.get(22)?;
    let is_raw_int: i32 = row.get(23)?;

    let gps_location = match (gps_latitude, gps_longitude) {
        (Some(lat), Some(lon)) => Some((lat, lon)),
        _ => None,
    };

    let animal_species: Vec<String> = serde_json::from_str(&animal_species_str).unwrap_or_default();
    let tags: Vec<String> = serde_json::from_str(&tags_str).unwrap_or_default();

    Ok(ImageInfo {
        path: path_str,
        filename,
        thumbnail,
        phash,
        sharpness,
        is_best_in_group: is_best_in_group_int != 0,
        group_id,
        faces_count,
        animals_count,
        gps_location,
        aspect_ratio,
        camera_model,
        date_taken,
        rating,
        file_size,
        width,
        height,
        animal_species,
        color_label,
        flag_status,
        tags,
        is_video: is_video_int != 0,
        is_raw: is_raw_int != 0,
    })
}

/// Store a face embedding in the database
pub fn save_face_embedding(face: &FaceEmbedding) -> Result<()> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let bbox_json =
            serde_json::to_string(&face.bbox).unwrap_or_else(|_| "[0,0,0,0]".to_string());
        let embedding_bytes = encode_embedding_bytes(&face.embedding);
        conn.execute(
            "INSERT OR REPLACE INTO face_embeddings (face_id, path, embedding, bbox, confidence)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                face.face_id,
                face.path,
                embedding_bytes,
                bbox_json,
                face.confidence
            ],
        )?;
        Ok(())
    })
}

/// Replace all face embeddings for a given image path inside a single transaction
pub fn replace_face_embeddings_for_path(path: &str, faces: &[FaceEmbedding]) -> Result<()> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM face_embeddings WHERE path = ?", params![path])?;
        if !faces.is_empty() {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO face_embeddings (face_id, path, embedding, bbox, confidence)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for face in faces {
                let bbox_json =
                    serde_json::to_string(&face.bbox).unwrap_or_else(|_| "[0,0,0,0]".to_string());
                let embedding_bytes = encode_embedding_bytes(&face.embedding);
                stmt.execute(params![
                    face.face_id,
                    face.path,
                    embedding_bytes,
                    bbox_json,
                    face.confidence
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    })
}

/// Retrieve all indexed face embeddings
pub fn get_all_face_embeddings() -> Result<Vec<FaceEmbedding>> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let mut stmt =
            conn.prepare("SELECT face_id, path, embedding, bbox, confidence FROM face_embeddings")?;
        let rows = stmt.query_map([], |row| {
            let face_id: String = row.get(0)?;
            let path: String = row.get(1)?;
            let embedding_bytes: Vec<u8> = row.get(2)?;
            let bbox_str: String = row.get(3)?;
            let confidence: f32 = row.get(4)?;

            let bbox: [f32; 4] = serde_json::from_str(&bbox_str).unwrap_or([0.0, 0.0, 0.0, 0.0]);
            let embedding: Vec<f32> = embedding_bytes
                .chunks_exact(4)
                .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect();

            Ok(FaceEmbedding {
                face_id,
                path,
                bbox,
                confidence,
                embedding,
            })
        })?;

        let mut faces = Vec::new();
        for face in rows.flatten() {
            faces.push(face);
        }
        Ok(faces)
    })
}

/// Store a 512-dim embedding for an image path in SQLite as compact binary BLOB
pub fn save_image_embedding(path: &str, embedding: &[f32]) -> Result<()> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let bytes = encode_embedding_bytes(embedding);
        conn.execute(
            "UPDATE images SET embedding = ? WHERE path = ?",
            params![bytes, path],
        )?;
        Ok(())
    })
}

/// Batch update AI analysis tags/counts and 512-dim embedding inside one transaction
pub fn update_ai_analysis_and_embeddings_batch(
    updates: &[(String, Option<crate::onnx::ImageAnalysisResult>, Vec<f32>)],
) -> Result<()> {
    if updates.is_empty() {
        return Ok(());
    }
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let tx = conn.transaction()?;
        {
            let mut select_tags = tx.prepare("SELECT tags FROM images WHERE path = ?")?;
            let mut update_full = tx.prepare(
                "UPDATE images
                 SET faces_count = ?, animals_count = ?, animal_species = ?, tags = ?, embedding = ?
                 WHERE path = ?",
            )?;
            let mut update_emb = tx.prepare("UPDATE images SET embedding = ? WHERE path = ?")?;

            for (path, analysis_opt, embedding) in updates {
                let emb_bytes = encode_embedding_bytes(embedding);
                if let Some(analysis) = analysis_opt {
                    let existing_tags: Vec<String> = select_tags
                        .query_row(params![path], |r| r.get::<_, String>(0))
                        .ok()
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_default();

                    let mut merged_tags = existing_tags;
                    for tag in &analysis.tags {
                        if !merged_tags.contains(tag) {
                            merged_tags.push(tag.clone());
                        }
                    }

                    let species_json = serde_json::to_string(&analysis.animal_species)
                        .unwrap_or_else(|_| "[]".to_string());
                    let tags_json =
                        serde_json::to_string(&merged_tags).unwrap_or_else(|_| "[]".to_string());

                    update_full.execute(params![
                        analysis.faces_count,
                        analysis.animals_count,
                        species_json,
                        tags_json,
                        emb_bytes,
                        path
                    ])?;
                } else {
                    update_emb.execute(params![emb_bytes, path])?;
                }
            }
        }
        tx.commit()?;
        Ok(())
    })
}

/// Retrieve stored embedding for an image path (supports both BLOB and legacy JSON TEXT)
pub fn get_image_embedding(path: &str) -> Result<Option<Vec<f32>>> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let mut stmt = conn.prepare("SELECT embedding FROM images WHERE path = ?")?;
        let mut rows = stmt.query(params![path])?;
        if let Some(row) = rows.next()? {
            return Ok(decode_embedding_value(row.get_ref(0)?));
        }
        Ok(None)
    })
}

/// Perform vector similarity search across indexed images using stored embeddings
pub fn search_clip_semantic_db(query_vec: &[f32], limit: usize) -> Result<Vec<(ImageInfo, f32)>> {
    let _ = ensure_db_initialized();
    let images_with_emb = with_db(|conn| {
        let mut stmt = conn.prepare(
            "SELECT
                path, filename, thumbnail, phash, sharpness, is_best_in_group, group_id,
                faces_count, animals_count, gps_latitude, gps_longitude, aspect_ratio,
                camera_model, date_taken, rating, file_size, width, height,
                animal_species, color_label, flag_status, tags, is_video, is_raw, embedding
            FROM images
            WHERE embedding IS NOT NULL AND embedding != '' AND embedding != '[]'",
        )?;

        let rows = stmt.query_map([], |row| {
            let info = row_to_image_info(row)?;
            let embedding = decode_embedding_value(row.get_ref(24)?);
            Ok((info, embedding))
        })?;

        let mut list = Vec::new();
        for item in rows.flatten() {
            if item.1.is_some() {
                list.push(item);
            }
        }
        Ok(list)
    })?;

    let mut ranked = Vec::new();
    for (info, emb_opt) in images_with_emb {
        if let Some(img_vec) = emb_opt {
            let score = crate::onnx::cosine_similarity(query_vec, &img_vec);
            if score.is_finite() {
                ranked.push((info, score));
            }
        }
    }

    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    if limit > 0 && ranked.len() > limit {
        ranked.truncate(limit);
    }

    Ok(ranked)
}

fn escape_like_pattern(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

/// Retrieve all cached image mtimes for a given folder path (safe escaped LIKE prefix)
pub fn get_folder_mtimes(folder: &str) -> Result<HashMap<String, u64>> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let folder_prefix = if folder.ends_with('/') || folder.ends_with('\\') {
            folder.to_string()
        } else if folder.contains('\\') {
            format!("{}\\", folder)
        } else {
            format!("{}/", folder)
        };

        let mut stmt = conn.prepare(
            "SELECT path, COALESCE(modified_time, 0) FROM images WHERE path LIKE ? ESCAPE '\\'",
        )?;
        let query_param = format!("{}%", escape_like_pattern(&folder_prefix));

        let rows = stmt.query_map(params![query_param], |row| {
            let path_str: String = row.get(0)?;
            let modified_time: i64 = row.get(1)?;
            Ok((path_str, modified_time.max(0) as u64))
        })?;

        let mut cache = HashMap::new();
        for (path_str, val) in rows.flatten() {
            cache.insert(path_str, val);
        }
        Ok(cache)
    })
}

/// Retrieve all images from the database
pub fn get_all_images() -> Result<Vec<ImageInfo>> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let query = "SELECT
            path, filename, thumbnail, phash, sharpness, is_best_in_group, group_id,
            faces_count, animals_count, gps_latitude, gps_longitude, aspect_ratio,
            camera_model, date_taken, rating, file_size, width, height,
            animal_species, color_label, flag_status, tags, is_video, is_raw
        FROM images";

        let mut stmt = conn.prepare(query)?;
        let rows = stmt.query_map([], row_to_image_info)?;

        let mut results = Vec::new();
        for info in rows.flatten() {
            results.push(info);
        }
        Ok(results)
    })
}

/// Geotagged image tuple: (path, filename, latitude, longitude, thumbnail, rating)
pub type GeotaggedImageRow = (String, String, f64, f64, String, u8);

/// Retrieve only geotagged image rows needed for map clustering
pub fn get_geotagged_images() -> Result<Vec<GeotaggedImageRow>> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let mut stmt = conn.prepare(
            "SELECT path, filename, gps_latitude, gps_longitude, thumbnail, rating
             FROM images
             WHERE gps_latitude IS NOT NULL AND gps_longitude IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, f64>(2)?,
                row.get::<_, f64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, u8>(5)?,
            ))
        })?;
        let mut results = Vec::new();
        for item in rows.flatten() {
            results.push(item);
        }
        Ok(results)
    })
}

pub fn get_images_by_paths(paths: &[String]) -> Result<Vec<ImageInfo>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let mut results = Vec::with_capacity(paths.len());
        for chunk in paths.chunks(500) {
            let placeholders: Vec<&str> = vec!["?"; chunk.len()];
            let query = format!(
                "SELECT
                path, filename, thumbnail, phash, sharpness, is_best_in_group, group_id,
                faces_count, animals_count, gps_latitude, gps_longitude, aspect_ratio,
                camera_model, date_taken, rating, file_size, width, height,
                animal_species, color_label, flag_status, tags, is_video, is_raw
            FROM images WHERE path IN ({})",
                placeholders.join(", ")
            );

            let mut stmt = conn.prepare(&query)?;
            let params: Vec<&dyn rusqlite::ToSql> =
                chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();

            let rows = stmt.query_map(&params[..], row_to_image_info)?;
            for info in rows.flatten() {
                results.push(info);
            }
        }

        Ok(results)
    })
}

/// Batch upsert images inside a transaction without wiping stored embeddings
pub fn save_images_batch(images: &[(&ImageInfo, u64)]) -> Result<()> {
    if images.is_empty() {
        return Ok(());
    }
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let tx = conn.transaction()?;

        {
            let mut stmt = tx.prepare(
                "INSERT INTO images (
                    path, filename, thumbnail, phash, sharpness, is_best_in_group, group_id,
                    faces_count, animals_count, gps_latitude, gps_longitude, aspect_ratio,
                    camera_model, date_taken, rating, file_size, width, height,
                    animal_species, color_label, flag_status, tags, is_video, is_raw, modified_time
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(path) DO UPDATE SET
                    filename = excluded.filename,
                    thumbnail = excluded.thumbnail,
                    phash = COALESCE(excluded.phash, images.phash),
                    sharpness = CASE WHEN excluded.sharpness != 0.0 THEN excluded.sharpness ELSE images.sharpness END,
                    is_best_in_group = excluded.is_best_in_group,
                    group_id = COALESCE(excluded.group_id, images.group_id),
                    faces_count = CASE WHEN excluded.faces_count > 0 THEN excluded.faces_count ELSE images.faces_count END,
                    animals_count = CASE WHEN excluded.animals_count > 0 THEN excluded.animals_count ELSE images.animals_count END,
                    gps_latitude = excluded.gps_latitude,
                    gps_longitude = excluded.gps_longitude,
                    aspect_ratio = excluded.aspect_ratio,
                    camera_model = excluded.camera_model,
                    date_taken = excluded.date_taken,
                    rating = excluded.rating,
                    file_size = excluded.file_size,
                    width = excluded.width,
                    height = excluded.height,
                    animal_species = CASE WHEN excluded.animal_species != '[]' THEN excluded.animal_species ELSE images.animal_species END,
                    color_label = excluded.color_label,
                    flag_status = excluded.flag_status,
                    tags = excluded.tags,
                    is_video = excluded.is_video,
                    is_raw = excluded.is_raw,
                    modified_time = excluded.modified_time",
            )?;

            for (info, mtime) in images {
                let gps_lat = info.gps_location.map(|g| g.0);
                let gps_lon = info.gps_location.map(|g| g.1);
                let animal_species_str = serde_json::to_string(&info.animal_species)
                    .unwrap_or_else(|_| "[]".to_string());
                let tags_str =
                    serde_json::to_string(&info.tags).unwrap_or_else(|_| "[]".to_string());

                stmt.execute(params![
                    info.path,
                    info.filename,
                    info.thumbnail,
                    info.phash,
                    info.sharpness,
                    if info.is_best_in_group { 1 } else { 0 },
                    info.group_id,
                    info.faces_count,
                    info.animals_count,
                    gps_lat,
                    gps_lon,
                    info.aspect_ratio,
                    info.camera_model,
                    info.date_taken,
                    info.rating,
                    info.file_size,
                    info.width,
                    info.height,
                    animal_species_str,
                    info.color_label,
                    info.flag_status,
                    tags_str,
                    if info.is_video { 1 } else { 0 },
                    if info.is_raw { 1 } else { 0 },
                    *mtime as i64
                ])?;
            }
        }

        tx.commit()?;
        Ok(())
    })
}

/// Update user metadata fields in SQLite when XMP sidecar changes
pub fn update_image_metadata_fields(
    path: &str,
    rating: u8,
    color_label: &str,
    flag_status: &str,
    tags: &[String],
    modified_time: u64,
) -> Result<()> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let tags_str = serde_json::to_string(tags).unwrap_or_else(|_| "[]".to_string());
        conn.execute(
            "UPDATE images
             SET rating = ?, color_label = ?, flag_status = ?, tags = ?, modified_time = MAX(modified_time, ?)
             WHERE path = ?",
            params![rating, color_label, flag_status, tags_str, modified_time as i64, path],
        )?;
        Ok(())
    })
}

/// Rename/move image path in SQLite (images + face_embeddings)
pub fn rename_image_path(old_path: &str, new_path: &str, new_filename: &str) -> Result<()> {
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM images WHERE path = ? AND ? != ?",
            params![new_path, old_path, new_path],
        )?;
        tx.execute(
            "UPDATE images SET path = ?, filename = ? WHERE path = ?",
            params![new_path, new_filename, old_path],
        )?;
        tx.execute(
            "UPDATE face_embeddings SET path = ? WHERE path = ?",
            params![new_path, old_path],
        )?;
        tx.commit()?;
        Ok(())
    })
}

/// Batch delete images and associated face embeddings inside a transaction
pub fn delete_images_batch(paths: &[String]) -> Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let _ = ensure_db_initialized();
    with_db(|conn| {
        let tx = conn.transaction()?;

        {
            let mut stmt_img = tx.prepare("DELETE FROM images WHERE path = ?")?;
            let mut stmt_face = tx.prepare("DELETE FROM face_embeddings WHERE path = ?")?;
            for p in paths {
                stmt_img.execute(params![p])?;
                stmt_face.execute(params![p])?;
            }
        }

        tx.commit()?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_init_and_cache_db() {
        // Arrange
        let _ = init_db();
        let folder = "C:/test_folder";
        let info1 = ImageInfo {
            path: "C:/test_folder/img1.jpg".into(),
            filename: "img1.jpg".into(),
            thumbnail: "dummy_thumb".into(),
            phash: Some("abcdef".into()),
            sharpness: 0.8,
            is_best_in_group: true,
            group_id: Some("g1".into()),
            faces_count: 1,
            animals_count: 0,
            gps_location: Some((50.0, 10.0)),
            aspect_ratio: 1.5,
            camera_model: "Nikon".into(),
            date_taken: "2024:01:01".into(),
            rating: 4,
            file_size: 1024,
            width: 600,
            height: 400,
            animal_species: vec![],
            color_label: "red".into(),
            flag_status: "picked".into(),
            tags: vec!["land".into()],
            is_video: false,
            is_raw: false,
        };

        // Act
        let save_res = save_images_batch(&[(&info1, 123456u64)]);
        if let Err(ref e) = save_res {
            println!("DB Save Error: {:?}", e);
        }
        assert!(save_res.is_ok());

        let cache = get_folder_mtimes(folder).expect("Failed to get cache");

        // Assert
        assert!(cache.contains_key("C:/test_folder/img1.jpg"));
        let cached_mtime = cache.get("C:/test_folder/img1.jpg").unwrap();
        assert_eq!(*cached_mtime, 123456u64);

        // Test embedding save and search
        let test_emb = vec![0.1f32; crate::onnx::EMBEDDING_DIM];
        let save_emb_res = save_image_embedding("C:/test_folder/img1.jpg", &test_emb);
        assert!(save_emb_res.is_ok());

        let fetched_emb = get_image_embedding("C:/test_folder/img1.jpg").unwrap();
        assert!(fetched_emb.is_some());
        assert_eq!(fetched_emb.unwrap().len(), crate::onnx::EMBEDDING_DIM);

        let search_res = search_clip_semantic_db(&test_emb, 10).unwrap();
        assert!(!search_res.is_empty());
        assert_eq!(search_res[0].0.path, "C:/test_folder/img1.jpg");

        // Delete
        let del_res = delete_images_batch(&["C:/test_folder/img1.jpg".to_string()]);
        assert!(del_res.is_ok());

        let cache_after = get_folder_mtimes(folder).unwrap();
        assert!(!cache_after.contains_key("C:/test_folder/img1.jpg"));
    }

    #[test]
    fn test_empty_paths_returns_empty_and_upsert_preserves_embedding() {
        let _ = init_db();
        let info = ImageInfo::new("C:/my_photos/a.jpg");
        save_images_batch(&[(&info, 100)]).unwrap();

        let emb = vec![0.25f32; crate::onnx::EMBEDDING_DIM];
        save_image_embedding(&info.path, &emb).unwrap();

        // Empty slice must return empty vec (never dump whole table)
        assert!(get_images_by_paths(&[]).unwrap().is_empty());

        // Re-saving via save_images_batch must preserve stored embedding
        save_images_batch(&[(&info, 200)]).unwrap();
        let fetched = get_image_embedding(&info.path).unwrap();
        assert_eq!(
            fetched.as_ref().map(|v| v.len()),
            Some(crate::onnx::EMBEDDING_DIM)
        );

        // LIKE wildcard '_' in folder name must not match 'myXphotos'
        let other = ImageInfo::new("C:/myXphotos/b.jpg");
        save_images_batch(&[(&other, 100)]).unwrap();
        let mtimes = get_folder_mtimes("C:/my_photos").unwrap();
        assert!(mtimes.contains_key("C:/my_photos/a.jpg"));
        assert!(!mtimes.contains_key("C:/myXphotos/b.jpg"));

        let _ = delete_images_batch(&[info.path, other.path]);
    }
}
