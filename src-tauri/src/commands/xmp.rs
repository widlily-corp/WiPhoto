use crate::models::image_info::{XmpData, XmpMetadata};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

static XMP_PATH_LOCKS: Lazy<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn get_xmp_lock(xmp_path: &Path) -> Arc<Mutex<()>> {
    let key = xmp_path.to_string_lossy().replace('\\', "/").to_lowercase();
    let mut map = XMP_PATH_LOCKS.lock();
    if map.len() > 8192 {
        map.retain(|_, v| Arc::strong_count(v) > 1);
    }
    Arc::clone(map.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn is_sharing_or_lock_error(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
    ) || matches!(e.raw_os_error(), Some(32) | Some(33))
}

fn read_and_parse_xmp_with_retry(path: &Path) -> Result<Option<XmpData>, String> {
    let mut retries = 25;
    let mut delay = Duration::from_millis(2);

    loop {
        let err_msg = match fs::read_to_string(path) {
            Ok(content) => {
                if content.is_empty() {
                    let file_size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
                    if file_size == 0 {
                        return Ok(None);
                    }
                }

                if let Some(data) = parse_xmp_content(&content) {
                    return Ok(Some(data));
                }

                "Failed to parse XMP content (possible incomplete read or malformed XML)"
                    .to_string()
            }
            Err(e) => {
                if e.kind() == std::io::ErrorKind::NotFound {
                    return Ok(None);
                }
                if !is_sharing_or_lock_error(&e) && retries < 22 {
                    return Err(format!("Failed to read existing sidecar file: {}", e));
                }
                format!("Failed to read existing sidecar file: {}", e)
            }
        };

        if retries == 0 {
            return Err(err_msg);
        }
        retries -= 1;
        thread::sleep(delay);
        delay = (delay * 2).min(Duration::from_millis(50));
    }
}

fn write_file_with_sync(target_path: &Path, content: &str) -> std::io::Result<()> {
    let parent = target_path.parent().unwrap_or_else(|| Path::new("."));
    let mut retries = 25;
    let mut delay = Duration::from_millis(2);

    loop {
        let tmp_path = parent.join(format!(
            ".tmp_{}_{}.xmp",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let res = (|| -> std::io::Result<()> {
            {
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .open(&tmp_path)?;
                file.write_all(content.as_bytes())?;
                file.sync_all()?;
            }
            super::export::atomic_replace_file(&tmp_path, target_path)?;
            Ok(())
        })();

        match res {
            Ok(()) => return Ok(()),
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                if retries == 0 {
                    return Err(e);
                }
                retries -= 1;
                thread::sleep(delay);
                delay = (delay * 2).min(Duration::from_millis(50));
            }
        }
    }
}

fn format_and_write_xmp(
    xmp_path: &Path,
    rating: u8,
    color_label: &str,
    flag_status: &str,
    tags: &[String],
    history: &[String],
    develop_settings: &str,
) -> Result<(), String> {
    let tags_xml = if tags.is_empty() {
        String::new()
    } else {
        let items: String = tags
            .iter()
            .map(|t| format!("          <rdf:li>{}</rdf:li>\n", xml_escape(t)))
            .collect();
        format!(
            "      <dc:subject>\n        <rdf:Bag>\n{}        </rdf:Bag>\n      </dc:subject>\n",
            items
        )
    };

    let history_xml = if history.is_empty() {
        String::new()
    } else {
        let items: String = history
            .iter()
            .map(|h| format!("          <rdf:li>{}</rdf:li>\n", xml_escape(h)))
            .collect();
        format!(
            "      <xmpMM:History>\n        <rdf:Seq>\n{}        </rdf:Seq>\n      </xmpMM:History>\n",
            items
        )
    };

    let develop_attr = if develop_settings.is_empty() {
        String::new()
    } else {
        format!(
            "\n      xmlns:wiphoto=\"http://wiphoto.app/ns/1.0/\"\n      wiphoto:DevelopSettings=\"{}\"",
            xml_escape(develop_settings)
        )
    };

    let xmp_content = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmp:Rating="{rating}"
      xmp:Label="{color_label}"
      xmp:FlagStatus="{flag_status}"{develop_attr}>
{tags_xml}{history_xml}    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#,
        rating = rating,
        color_label = xml_escape(color_label),
        flag_status = xml_escape(flag_status),
        develop_attr = develop_attr,
        tags_xml = tags_xml,
        history_xml = history_xml,
    );

    write_file_with_sync(xmp_path, &xmp_content).map_err(|e| format!("Write error: {}", e))
}

/// Read XMP sidecar for an image
pub fn read_xmp_sidecar(path: String) -> Result<Option<XmpData>, String> {
    let xmp_path = Path::new(&path).with_extension("xmp");
    let lock = get_xmp_lock(&xmp_path);
    let _guard = lock.lock();
    read_and_parse_xmp_with_retry(&xmp_path)
}

#[tauri::command(rename = "read_xmp_sidecar")]
pub async fn read_xmp_sidecar_cmd(path: String) -> Result<Option<XmpData>, String> {
    tauri::async_runtime::spawn_blocking(move || read_xmp_sidecar(path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Sync XMP sidecar for an image (PROJECT.md contract)
pub fn sync_xmp_sidecar(image_path: String, metadata: XmpMetadata) -> Result<(), String> {
    let xmp_path = Path::new(&image_path).with_extension("xmp");
    let lock = get_xmp_lock(&xmp_path);
    let _guard = lock.lock();

    let existing = if metadata.history.is_empty() || metadata.develop_settings.is_empty() {
        read_and_parse_xmp_with_retry(&xmp_path)?
    } else {
        None
    };

    let history = if metadata.history.is_empty() {
        existing
            .as_ref()
            .map(|d| d.history.clone())
            .unwrap_or_default()
    } else {
        metadata.history
    };

    let develop_settings = if metadata.develop_settings.is_empty() {
        existing.map(|d| d.develop_settings).unwrap_or_default()
    } else {
        metadata.develop_settings
    };

    format_and_write_xmp(
        &xmp_path,
        metadata.rating,
        &metadata.color_label,
        &metadata.flag_status,
        &metadata.tags,
        &history,
        &develop_settings,
    )
}

#[tauri::command(rename = "sync_xmp_sidecar")]
pub async fn sync_xmp_sidecar_cmd(image_path: String, metadata: XmpMetadata) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || sync_xmp_sidecar(image_path, metadata))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Write XMP sidecar for an image
pub fn write_xmp_sidecar(
    path: String,
    rating: u8,
    color_label: String,
    flag_status: String,
    tags: Vec<String>,
    history_entry: Option<String>,
) -> Result<(), String> {
    let xmp_path = Path::new(&path).with_extension("xmp");
    let lock = get_xmp_lock(&xmp_path);
    let _guard = lock.lock();

    // Read existing history & develop_settings under per-path lock
    let mut history = Vec::new();
    let mut develop_settings = String::new();
    if let Some(existing) = read_and_parse_xmp_with_retry(&xmp_path)? {
        history = existing.history;
        develop_settings = existing.develop_settings;
    }

    // Append new history entry
    if let Some(entry) = history_entry {
        history.push(entry);
    }

    format_and_write_xmp(
        &xmp_path,
        rating,
        &color_label,
        &flag_status,
        &tags,
        &history,
        &develop_settings,
    )
}

/// Persist develop_settings JSON in XMP sidecar while preserving rating/label/flag/tags/history
pub fn write_xmp_develop_settings(path: &str, develop_settings: &str) -> Result<(), String> {
    let xmp_path = Path::new(path).with_extension("xmp");
    let lock = get_xmp_lock(&xmp_path);
    let _guard = lock.lock();

    let existing = read_and_parse_xmp_with_retry(&xmp_path)?.unwrap_or_default();
    format_and_write_xmp(
        &xmp_path,
        existing.rating,
        &existing.color_label,
        &existing.flag_status,
        &existing.tags,
        &existing.history,
        develop_settings,
    )
}

#[tauri::command(rename = "write_xmp_sidecar")]
pub async fn write_xmp_sidecar_cmd(
    path: String,
    rating: u8,
    color_label: String,
    flag_status: String,
    tags: Vec<String>,
    history_entry: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_xmp_sidecar(path, rating, color_label, flag_status, tags, history_entry)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Parse XMP content string into XmpData using roxmltree across all Description nodes
pub fn parse_xmp_content(content: &str) -> Option<XmpData> {
    let doc = roxmltree::Document::parse(content).ok()?;

    let mut data = XmpData::default();
    let mut crs_map = serde_json::Map::new();

    for desc_node in doc.descendants().filter(|n| n.has_tag_name("Description")) {
        for attr in desc_node.attributes() {
            match attr.name() {
                "Rating" if data.rating == 0 => {
                    let parsed_i32: i32 = attr.value().trim().parse().unwrap_or(0);
                    if parsed_i32 < 0 {
                        data.rating = 0;
                        if data.flag_status.is_empty() {
                            data.flag_status = "rejected".to_string();
                        }
                    } else {
                        data.rating = parsed_i32.clamp(0, 5) as u8;
                    }
                }
                "Label" if data.color_label.is_empty() => {
                    data.color_label = attr.value().to_string();
                }
                "FlagStatus" if data.flag_status.is_empty() => {
                    data.flag_status = attr.value().to_string();
                }
                "DevelopSettings" if data.develop_settings.is_empty() => {
                    data.develop_settings = attr.value().to_string();
                }
                "Exposure2012" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("exposure".to_string(), serde_json::json!(v * 20.0));
                    }
                }
                "Contrast2012" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("contrast".to_string(), serde_json::json!(v));
                    }
                }
                "Highlights2012" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("highlights".to_string(), serde_json::json!(v));
                    }
                }
                "Shadows2012" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("shadows".to_string(), serde_json::json!(v));
                    }
                }
                "Whites2012" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("whites".to_string(), serde_json::json!(v));
                    }
                }
                "Blacks2012" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("blacks".to_string(), serde_json::json!(v));
                    }
                }
                "Clarity2012" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("clarity".to_string(), serde_json::json!(v));
                    }
                }
                "Dehaze" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("dehaze".to_string(), serde_json::json!(v));
                    }
                }
                "Vibrance" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("vibrance".to_string(), serde_json::json!(v));
                    }
                }
                "Saturation" => {
                    if let Ok(v) = attr.value().trim().parse::<f64>() {
                        crs_map.insert("saturation".to_string(), serde_json::json!(v));
                    }
                }
                _ => {}
            }
        }

        if data.develop_settings.is_empty() {
            if let Some(ds_node) = desc_node
                .descendants()
                .find(|n| n.has_tag_name("DevelopSettings"))
            {
                if let Some(txt) = ds_node.text() {
                    data.develop_settings = txt.trim().to_string();
                }
            }
        }

        if data.rating == 0 {
            if let Some(r_node) = desc_node.descendants().find(|n| n.has_tag_name("Rating")) {
                if let Some(txt) = r_node.text() {
                    data.rating = txt.trim().parse().unwrap_or(0);
                }
            }
        }
        if data.color_label.is_empty() {
            if let Some(l_node) = desc_node.descendants().find(|n| n.has_tag_name("Label")) {
                if let Some(txt) = l_node.text() {
                    data.color_label = txt.trim().to_string();
                }
            }
        }
        if data.flag_status.is_empty() {
            if let Some(f_node) = desc_node
                .descendants()
                .find(|n| n.has_tag_name("FlagStatus"))
            {
                if let Some(txt) = f_node.text() {
                    data.flag_status = txt.trim().to_string();
                }
            }
        }

        for subject_node in desc_node
            .descendants()
            .filter(|n| n.has_tag_name("subject"))
        {
            for li in subject_node.descendants().filter(|n| n.has_tag_name("li")) {
                if let Some(text) = li.text() {
                    let t = text.trim();
                    if !t.is_empty() {
                        let t_owned = t.to_string();
                        if !data.tags.contains(&t_owned) {
                            data.tags.push(t_owned);
                        }
                    }
                }
            }
        }

        for history_node in desc_node
            .descendants()
            .filter(|n| n.has_tag_name("History"))
        {
            for li in history_node.descendants().filter(|n| n.has_tag_name("li")) {
                if let Some(text) = li.text() {
                    let t = text.trim();
                    if !t.is_empty() {
                        data.history.push(t.to_string());
                    }
                }
            }
        }
    }

    if data.develop_settings.is_empty() && !crs_map.is_empty() {
        data.develop_settings = serde_json::Value::Object(crs_map).to_string();
    }

    Some(data)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_xmp_content_double_quotes() {
        // Arrange
        let content = r#"<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:dc="http://purl.org/dc/elements/1.1/"
      xmp:Rating="4"
      xmp:Label="blue"
      xmp:FlagStatus="picked">
      <dc:subject>
        <rdf:Bag>
          <rdf:li>Nature</rdf:li>
          <rdf:li>Landscape</rdf:li>
        </rdf:Bag>
      </dc:subject>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        // Act
        let data = parse_xmp_content(content).expect("Failed to parse double-quoted XMP");

        // Assert
        assert_eq!(data.rating, 4);
        assert_eq!(data.color_label, "blue");
        assert_eq!(data.flag_status, "picked");
        assert_eq!(data.tags, vec!["Nature", "Landscape"]);
    }

    #[test]
    fn test_parse_xmp_content_single_quotes() {
        // Arrange
        let content = r#"<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x='adobe:ns:meta/'>
  <rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'>
    <rdf:Description
      xmlns:xmp='http://ns.adobe.com/xap/1.0/'
      xmlns:dc='http://purl.org/dc/elements/1.1/'
      xmp:Rating='3'
      xmp:Label='red'
      xmp:FlagStatus='rejected'>
      <dc:subject>
        <rdf:Bag>
          <rdf:li>Vacation &amp; Travel</rdf:li>
        </rdf:Bag>
      </dc:subject>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        // Act
        let data = parse_xmp_content(content).expect("Failed to parse single-quoted XMP");

        // Assert
        assert_eq!(data.rating, 3);
        assert_eq!(data.color_label, "red");
        assert_eq!(data.flag_status, "rejected");
        assert_eq!(data.tags, vec!["Vacation & Travel"]);
    }

    #[test]
    fn test_parse_xmp_content_element_style() {
        // Arrange
        let content = r#"<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <xmp:Rating>5</xmp:Rating>
      <xmp:Label>purple</xmp:Label>
      <xmp:FlagStatus>picked</xmp:FlagStatus>
      <dc:subject>
        <rdf:Bag>
          <rdf:li>Architecture</rdf:li>
        </rdf:Bag>
      </dc:subject>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        // Act
        let data = parse_xmp_content(content).expect("Failed to parse element-style XMP");

        // Assert
        assert_eq!(data.rating, 5);
        assert_eq!(data.color_label, "purple");
        assert_eq!(data.flag_status, "picked");
        assert_eq!(data.tags, vec!["Architecture"]);
    }

    #[test]
    fn test_write_and_read_xmp_sidecar_creation_and_update() {
        // Arrange
        let temp_dir = std::env::temp_dir();
        let img_path = temp_dir
            .join("test_xmp_sync_sample.jpg")
            .to_string_lossy()
            .to_string();
        let sidecar_path = std::path::Path::new(&img_path).with_extension("xmp");

        // Clean up previous test runs if any
        let _ = fs::remove_file(&sidecar_path);

        // Act 1: Initial creation of XMP sidecar
        let create_res = write_xmp_sidecar(
            img_path.clone(),
            5,
            "green".to_string(),
            "picked".to_string(),
            vec!["Portrait".to_string(), "Studio".to_string()],
            Some("Initial edit session".to_string()),
        );

        // Assert 1
        assert!(create_res.is_ok());
        assert!(sidecar_path.exists());

        let read_1 = read_xmp_sidecar(img_path.clone())
            .expect("Read failed")
            .expect("Should exist");
        assert_eq!(read_1.rating, 5);
        assert_eq!(read_1.color_label, "green");
        assert_eq!(read_1.flag_status, "picked");
        assert_eq!(read_1.tags, vec!["Portrait", "Studio"]);
        assert_eq!(read_1.history, vec!["Initial edit session"]);

        // Act 2: Update XMP sidecar with new values and append to history
        let update_res = write_xmp_sidecar(
            img_path.clone(),
            4,
            "yellow".to_string(),
            "picked".to_string(),
            vec!["Portrait".to_string(), "Outdoor".to_string()],
            Some("Applied exposure +0.5".to_string()),
        );

        // Assert 2
        assert!(update_res.is_ok());
        let read_2 = read_xmp_sidecar(img_path.clone())
            .expect("Read failed")
            .expect("Should exist");
        assert_eq!(read_2.rating, 4);
        assert_eq!(read_2.color_label, "yellow");
        assert_eq!(read_2.flag_status, "picked");
        assert_eq!(read_2.tags, vec!["Portrait", "Outdoor"]);
        assert_eq!(
            read_2.history,
            vec!["Initial edit session", "Applied exposure +0.5"]
        );

        // Cleanup
        let _ = fs::remove_file(&sidecar_path);
    }

    #[test]
    fn test_sync_xmp_sidecar() {
        let temp_dir = std::env::temp_dir();
        let img_path = temp_dir
            .join("test_sync_xmp_contract.jpg")
            .to_string_lossy()
            .to_string();
        let sidecar_path = std::path::Path::new(&img_path).with_extension("xmp");

        let _ = fs::remove_file(&sidecar_path);

        let metadata = XmpMetadata {
            rating: 5,
            color_label: "blue".to_string(),
            flag_status: "picked".to_string(),
            tags: vec!["Nature".to_string()],
            history: vec!["Contract sync test".to_string()],
            develop_settings: String::new(),
        };

        let res = sync_xmp_sidecar(img_path.clone(), metadata);
        assert!(res.is_ok());
        assert!(sidecar_path.exists());

        let read = read_xmp_sidecar(img_path.clone()).unwrap().unwrap();
        assert_eq!(read.rating, 5);
        assert_eq!(read.color_label, "blue");
        assert_eq!(read.flag_status, "picked");

        let _ = fs::remove_file(&sidecar_path);
    }

    #[test]
    fn test_write_xmp_sidecar_retries_and_preserves_history() {
        let temp_dir = std::env::temp_dir();
        let img_path = temp_dir
            .join("test_xmp_retry_preserves_history.jpg")
            .to_string_lossy()
            .to_string();
        let sidecar_path = std::path::Path::new(&img_path).with_extension("xmp");

        let _ = fs::remove_file(&sidecar_path);

        for i in 1..=50 {
            let res = write_xmp_sidecar(
                img_path.clone(),
                (i % 5) as u8,
                "blue".to_string(),
                "picked".to_string(),
                vec![format!("tag_{}", i)],
                Some(format!("step_{}", i)),
            );
            assert!(res.is_ok(), "write_xmp_sidecar failed at iteration {}", i);

            let read = read_xmp_sidecar(img_path.clone())
                .expect("read_xmp_sidecar error")
                .expect("sidecar should exist");

            assert_eq!(
                read.history.len(),
                i,
                "History length truncated at iteration {}",
                i
            );
            assert_eq!(read.history[i - 1], format!("step_{}", i));
        }

        let _ = fs::remove_file(&sidecar_path);
    }

    #[test]
    fn test_xmp_develop_settings_roundtrip_and_fast_not_found() {
        let temp_dir = std::env::temp_dir();
        let missing = temp_dir.join(format!("missing_{}.jpg", uuid::Uuid::new_v4()));
        let start = std::time::Instant::now();
        let res = read_xmp_sidecar(missing.to_string_lossy().to_string()).unwrap();
        assert!(res.is_none());
        assert!(
            start.elapsed() < std::time::Duration::from_millis(50),
            "Missing XMP should not sleep"
        );

        let img_path = temp_dir
            .join(format!("dev_xmp_{}.jpg", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .to_string();
        let sidecar = std::path::Path::new(&img_path).with_extension("xmp");

        write_xmp_sidecar(
            img_path.clone(),
            4,
            "blue".to_string(),
            "picked".to_string(),
            vec!["Landscape".to_string()],
            None,
        )
        .unwrap();

        let dev_json = r#"{"exposure":30,"tone_curve":{"rgb":[[0,0],[255,255]]}}"#;
        write_xmp_develop_settings(&img_path, dev_json).unwrap();

        let parsed = read_xmp_sidecar(img_path).unwrap().unwrap();
        assert_eq!(parsed.rating, 4);
        assert_eq!(parsed.color_label, "blue");
        assert_eq!(parsed.flag_status, "picked");
        assert_eq!(parsed.tags, vec!["Landscape"]);
        assert_eq!(parsed.develop_settings, dev_json);

        let _ = fs::remove_file(&sidecar);
    }
}
