use image::{DynamicImage, GenericImageView, ImageFormat, RgbaImage};
use rayon::prelude::*;
use std::fs;
use std::io::BufWriter;
use std::path::Path;

#[derive(serde::Deserialize, Clone, Debug)]
pub struct EditOp {
    pub tool: String,
    pub value: serde_json::Value,
}

#[derive(serde::Deserialize, Clone, Debug)]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

fn open_editable_image(path: &str) -> Result<DynamicImage, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err("File not found".into());
    }
    super::export::decode_image_for_processing(p)
        .ok_or_else(|| format!("Failed to open or decode image: {}", path))
}

fn is_pixel_wise_op(tool: &str) -> bool {
    matches!(
        tool,
        "exposure"
            | "contrast"
            | "brightness"
            | "highlights"
            | "shadows"
            | "whites"
            | "blacks"
            | "temperature"
            | "tint"
            | "vibrance"
            | "saturation"
    )
}

#[inline]
fn clamp_u8(val: f64) -> u8 {
    val.clamp(0.0, 255.0) as u8
}

fn apply_pixel_batch_in_place(rgba: &mut RgbaImage, ops: &[&EditOp]) {
    if ops.is_empty() {
        return;
    }

    // Precompute per-op constants outside the pixel loop
    enum PreparedOp {
        Exposure(f64),
        Contrast(f64),
        Brightness(f64),
        Highlights(f64),
        Shadows(f64),
        Whites(f64),
        Blacks(f64),
        Temperature(f64),
        Tint(f64),
        Vibrance(f64),
        Saturation(f64),
    }

    let prepared: Vec<PreparedOp> = ops
        .iter()
        .filter_map(|op| {
            let v = op.value.as_f64().unwrap_or(0.0);
            match op.tool.as_str() {
                "exposure" => Some(PreparedOp::Exposure((2.0f64).powf(v / 100.0))),
                "contrast" => {
                    let clamped_v = v.clamp(-255.0, 255.0);
                    let factor = (259.0 * (clamped_v + 255.0)) / (255.0 * (259.0 - clamped_v));
                    Some(PreparedOp::Contrast(factor))
                }
                "brightness" => Some(PreparedOp::Brightness(v)),
                "highlights" => Some(PreparedOp::Highlights((v / 100.0) * 60.0)),
                "shadows" => Some(PreparedOp::Shadows((v / 100.0) * 60.0)),
                "whites" => Some(PreparedOp::Whites((v / 100.0) * 80.0)),
                "blacks" => Some(PreparedOp::Blacks((v / 100.0) * 80.0)),
                "temperature" => Some(PreparedOp::Temperature(v / 100.0)),
                "tint" => Some(PreparedOp::Tint(v / 100.0)),
                "vibrance" => Some(PreparedOp::Vibrance(v / 100.0)),
                "saturation" => Some(PreparedOp::Saturation(1.0 + v / 100.0)),
                _ => None,
            }
        })
        .collect();

    rgba.par_chunks_mut(4).for_each(|pixel| {
        let mut r = pixel[0] as f64;
        let mut g = pixel[1] as f64;
        let mut b = pixel[2] as f64;

        for op in &prepared {
            match *op {
                PreparedOp::Exposure(factor) => {
                    r = (r * factor).clamp(0.0, 255.0);
                    g = (g * factor).clamp(0.0, 255.0);
                    b = (b * factor).clamp(0.0, 255.0);
                }
                PreparedOp::Contrast(factor) => {
                    r = (factor * (r - 128.0) + 128.0).clamp(0.0, 255.0);
                    g = (factor * (g - 128.0) + 128.0).clamp(0.0, 255.0);
                    b = (factor * (b - 128.0) + 128.0).clamp(0.0, 255.0);
                }
                PreparedOp::Brightness(val) => {
                    r = (r + val).clamp(0.0, 255.0);
                    g = (g + val).clamp(0.0, 255.0);
                    b = (b + val).clamp(0.0, 255.0);
                }
                PreparedOp::Highlights(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (lum / 255.0).powi(2);
                    let adj = scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Shadows(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (1.0 - lum / 255.0).powi(2);
                    let adj = scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Whites(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (lum / 255.0).powi(4);
                    let adj = scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Blacks(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (1.0 - lum / 255.0).powi(4);
                    let adj = scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Temperature(amount) => {
                    r = (r + amount * 30.0).clamp(0.0, 255.0);
                    g = (g + amount * 10.0).clamp(0.0, 255.0);
                    b = (b - amount * 30.0).clamp(0.0, 255.0);
                }
                PreparedOp::Tint(amount) => {
                    r = (r + amount * 15.0).clamp(0.0, 255.0);
                    g = (g - amount * 25.0).clamp(0.0, 255.0);
                    b = (b + amount * 15.0).clamp(0.0, 255.0);
                }
                PreparedOp::Vibrance(amount) => {
                    let rn = r / 255.0;
                    let gn = g / 255.0;
                    let bn = b / 255.0;
                    let max_c = rn.max(gn).max(bn);
                    let min_c = rn.min(gn).min(bn);
                    let sat = if max_c > 0.0 {
                        (max_c - min_c) / max_c
                    } else {
                        0.0
                    };
                    let factor = 1.0 + amount * (1.0 - sat);
                    let gray = 0.299 * rn + 0.587 * gn + 0.114 * bn;
                    r = ((gray + (rn - gray) * factor) * 255.0).clamp(0.0, 255.0);
                    g = ((gray + (gn - gray) * factor) * 255.0).clamp(0.0, 255.0);
                    b = ((gray + (bn - gray) * factor) * 255.0).clamp(0.0, 255.0);
                }
                PreparedOp::Saturation(factor) => {
                    let rn = r / 255.0;
                    let gn = g / 255.0;
                    let bn = b / 255.0;
                    let gray = 0.299 * rn + 0.587 * gn + 0.114 * bn;
                    r = ((gray + (rn - gray) * factor) * 255.0).clamp(0.0, 255.0);
                    g = ((gray + (gn - gray) * factor) * 255.0).clamp(0.0, 255.0);
                    b = ((gray + (bn - gray) * factor) * 255.0).clamp(0.0, 255.0);
                }
            }
        }

        pixel[0] = r as u8;
        pixel[1] = g as u8;
        pixel[2] = b as u8;
    });
}

fn apply_operations_fused(mut img: DynamicImage, operations: &[EditOp]) -> DynamicImage {
    let mut i = 0;
    while i < operations.len() {
        if is_pixel_wise_op(&operations[i].tool) {
            let start = i;
            while i < operations.len() && is_pixel_wise_op(&operations[i].tool) {
                i += 1;
            }
            let batch: Vec<&EditOp> = operations[start..i].iter().collect();
            let mut rgba = img.to_rgba8();
            apply_pixel_batch_in_place(&mut rgba, &batch);
            img = DynamicImage::ImageRgba8(rgba);
        } else {
            let op = &operations[i];
            let val_f64 = op.value.as_f64().unwrap_or(0.0);
            img = match op.tool.as_str() {
                "clarity" => apply_unsharp(img, val_f64, 10.0),
                "sharpness" => apply_unsharp(img, val_f64, 1.5),
                "vignette" => apply_vignette(img, val_f64),
                "rotate" => rotate_image(img, val_f64),
                "flip_h" => img.fliph(),
                "flip_v" => img.flipv(),
                _ => img,
            };
            i += 1;
        }
    }
    img
}

/// Apply an edit operation to an image and return preview file path (Zero-Copy)
#[tauri::command]
pub async fn apply_edit(
    path: String,
    operations: Vec<EditOp>,
    max_preview_size: Option<u32>,
) -> Result<String, String> {
    log::info!(
        "apply_edit called for image: {} with {} operations",
        path,
        operations.len()
    );
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut img = open_editable_image(&path)?;

        // Resize for preview if needed
        if let Some(max) = max_preview_size {
            let (w, h) = img.dimensions();
            if w > max || h > max {
                img = img.resize(max, max, image::imageops::FilterType::Lanczos3);
            }
        }

        img = apply_operations_fused(img, &operations);

        let cache_dir = dirs::home_dir()
            .unwrap_or_default()
            .join(".wiphoto")
            .join("cache")
            .join("previews");
        let _ = fs::create_dir_all(&cache_dir);

        let hash = {
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update(path.as_bytes());
            hasher.update(format!("{:?}", operations).as_bytes());
            if let Some(m) = max_preview_size {
                hasher.update(m.to_string().as_bytes());
            }
            hex::encode(hasher.finalize())
        };
        let preview_file = cache_dir.join(format!("edit_{}.jpg", hash));

        img.save_with_format(&preview_file, ImageFormat::Jpeg)
            .map_err(|e| format!("Failed to save preview: {}", e))?;

        Ok::<String, String>(preview_file.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))??;

    Ok(result)
}

fn save_edited_core(
    path: String,
    crop_rect: Option<CropRect>,
    operations: Vec<EditOp>,
    output_path: Option<String>,
    quality: Option<u8>,
) -> Result<String, String> {
    let mut img = open_editable_image(&path)?;

    if let Some(ref rect) = crop_rect {
        img = img.crop(rect.x, rect.y, rect.width, rect.height);
    }

    img = apply_operations_fused(img, &operations);

    let save_path = output_path.unwrap_or_else(|| {
        let p = Path::new(&path);
        let stem = p.file_stem().unwrap_or_default().to_string_lossy();
        let ext = p.extension().unwrap_or_default().to_string_lossy();
        let ext_lower = ext.to_lowercase();
        let out_ext = if ext.is_empty()
            || ext_lower == "jxl"
            || crate::models::image_info::RAW_EXTENSIONS.contains(&ext_lower.as_str())
        {
            "jpg"
        } else {
            ext.as_ref()
        };
        let parent = p.parent().unwrap_or(Path::new("."));
        parent
            .join(format!("{}_edited.{}", stem, out_ext))
            .to_string_lossy()
            .to_string()
    });

    let save_ext = Path::new(&save_path)
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();

    let temp_path = format!("{}.{}.tmp", save_path, uuid::Uuid::new_v4());

    let write_res: Result<(), String> = (|| {
        match save_ext.as_str() {
            "jpg" | "jpeg" => {
                let q = quality.unwrap_or(95);
                let file = fs::File::create(&temp_path).map_err(|e| e.to_string())?;
                let writer = BufWriter::new(file);
                let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(writer, q);
                img.write_with_encoder(encoder).map_err(|e| e.to_string())
            }
            "avif" => {
                let q = quality.unwrap_or(80);
                let file = fs::File::create(&temp_path).map_err(|e| e.to_string())?;
                let writer = BufWriter::new(file);
                let encoder =
                    image::codecs::avif::AvifEncoder::new_with_speed_quality(writer, 4, q);
                img.write_with_encoder(encoder).map_err(|e| e.to_string())
            }
            _ => {
                let fmt = ImageFormat::from_extension(&save_ext)
                    .ok_or_else(|| format!("Unsupported output image format: '{}'", save_ext))?;
                img.save_with_format(&temp_path, fmt)
                    .map_err(|e| e.to_string())
            }
        }
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(e);
    }

    if let Err(e) = super::export::atomic_replace_file(Path::new(&temp_path), Path::new(&save_path))
    {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Failed to save edited image: {}", e));
    }

    super::thumbnails::invalidate_thumbnail_cache(&save_path);

    // Sync XMP sidecar when crop/edits are saved
    let mut ops_desc = Vec::new();
    if let Some(ref rect) = crop_rect {
        ops_desc.push(format!(
            "crop: {}x{} at ({},{})",
            rect.width, rect.height, rect.x, rect.y
        ));
    }
    for op in &operations {
        ops_desc.push(format!("{}: {}", op.tool, op.value));
    }

    if !ops_desc.is_empty() {
        let entry = format!("Applied edits: {}", ops_desc.join(", "));
        let (rating, label, flag, tags) =
            match crate::commands::xmp::read_xmp_sidecar(path.clone()) {
                Ok(Some(existing)) => (
                    existing.rating,
                    existing.color_label,
                    existing.flag_status,
                    existing.tags,
                ),
                _ => (0, String::new(), String::new(), vec![]),
            };

        let _ = crate::commands::xmp::write_xmp_sidecar(
            path.clone(),
            rating,
            label.clone(),
            flag.clone(),
            tags.clone(),
            Some(entry.clone()),
        );

        if save_path != path {
            let _ = crate::commands::xmp::write_xmp_sidecar(
                save_path.clone(),
                rating,
                label,
                flag,
                tags,
                Some(entry),
            );
        }
    }

    Ok(save_path)
}

/// Save edited image to disk atomically
#[tauri::command]
pub async fn save_edited(
    path: String,
    operations: Vec<EditOp>,
    output_path: Option<String>,
    quality: Option<u8>,
) -> Result<String, String> {
    log::info!(
        "save_edited called for image: {}, output: {:?}",
        path,
        output_path
    );
    tauri::async_runtime::spawn_blocking(move || {
        save_edited_core(path, None, operations, output_path, quality)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

fn apply_unsharp(img: DynamicImage, value: f64, sigma: f32) -> DynamicImage {
    if value.abs() < 0.1 {
        return img;
    }
    let amount = value / 100.0;
    let blurred = img.blur(sigma);
    let mut rgba = img.to_rgba8();
    let blurred_rgba = blurred.to_rgba8();

    rgba.par_chunks_mut(4)
        .zip(blurred_rgba.as_raw().par_chunks_exact(4))
        .for_each(|(pixel, bp)| {
            pixel[0] = clamp_u8(pixel[0] as f64 + (pixel[0] as f64 - bp[0] as f64) * amount);
            pixel[1] = clamp_u8(pixel[1] as f64 + (pixel[1] as f64 - bp[1] as f64) * amount);
            pixel[2] = clamp_u8(pixel[2] as f64 + (pixel[2] as f64 - bp[2] as f64) * amount);
        });
    DynamicImage::ImageRgba8(rgba)
}

fn apply_vignette(img: DynamicImage, value: f64) -> DynamicImage {
    if value.abs() < 0.1 {
        return img;
    }
    let amount = value / 100.0;
    let mut rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    if w == 0 || h == 0 {
        return DynamicImage::ImageRgba8(rgba);
    }
    let cx = w as f64 / 2.0;
    let cy = h as f64 / 2.0;
    let max_dist = (cx * cx + cy * cy).sqrt();
    if max_dist <= 0.0 {
        return DynamicImage::ImageRgba8(rgba);
    }
    let width = w as usize;

    rgba.par_chunks_mut(4).enumerate().for_each(|(idx, pixel)| {
        let x = (idx % width) as f64;
        let y = (idx / width) as f64;
        let dx = x - cx;
        let dy = y - cy;
        let dist = (dx * dx + dy * dy).sqrt() / max_dist;
        let vignette_factor = 1.0 - amount * dist * dist;
        let vf = vignette_factor.max(0.0);
        pixel[0] = clamp_u8(pixel[0] as f64 * vf);
        pixel[1] = clamp_u8(pixel[1] as f64 * vf);
        pixel[2] = clamp_u8(pixel[2] as f64 * vf);
    });
    DynamicImage::ImageRgba8(rgba)
}

fn rotate_image(img: DynamicImage, degrees: f64) -> DynamicImage {
    match degrees as i32 % 360 {
        90 | -270 => img.rotate90(),
        180 | -180 => img.rotate180(),
        270 | -90 => img.rotate270(),
        _ => img,
    }
}

/// Crop an image and return preview file path (Zero-Copy)
pub fn crop_image(path: String, x: u32, y: u32, width: u32, height: u32) -> Result<String, String> {
    log::info!(
        "crop_image called for path: {}, rect: (x: {}, y: {}, w: {}, h: {})",
        path,
        x,
        y,
        width,
        height
    );
    let mut img = open_editable_image(&path)?;
    let cropped = img.crop(x, y, width, height);

    let cache_dir = dirs::home_dir()
        .unwrap_or_default()
        .join(".wiphoto")
        .join("cache")
        .join("previews");
    let _ = fs::create_dir_all(&cache_dir);

    let hash = {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(path.as_bytes());
        hasher.update(format!("crop_{}_{}_{}_{}", x, y, width, height).as_bytes());
        hex::encode(hasher.finalize())
    };
    let preview_file = cache_dir.join(format!("crop_{}.jpg", hash));

    cropped
        .save_with_format(&preview_file, ImageFormat::Jpeg)
        .map_err(|e| format!("Failed to save cropped preview: {}", e))?;

    Ok(preview_file.to_string_lossy().to_string())
}

#[tauri::command(rename = "crop_image")]
pub async fn crop_image_cmd(
    path: String,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crop_image(path, x, y, width, height))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

/// Get image histogram data
pub fn get_histogram(path: String) -> Result<HistogramData, String> {
    let img = open_editable_image(&path)?;
    let rgba = img.to_rgba8();

    let mut r_hist = [0u32; 256];
    let mut g_hist = [0u32; 256];
    let mut b_hist = [0u32; 256];
    let mut l_hist = [0u32; 256];

    for pixel in rgba.pixels() {
        r_hist[pixel[0] as usize] += 1;
        g_hist[pixel[1] as usize] += 1;
        b_hist[pixel[2] as usize] += 1;
        let lum =
            (0.299 * pixel[0] as f64 + 0.587 * pixel[1] as f64 + 0.114 * pixel[2] as f64) as usize;
        l_hist[lum.min(255)] += 1;
    }

    Ok(HistogramData {
        red: r_hist.to_vec(),
        green: g_hist.to_vec(),
        blue: b_hist.to_vec(),
        luminance: l_hist.to_vec(),
    })
}

#[tauri::command(rename = "get_histogram")]
pub async fn get_histogram_cmd(path: String) -> Result<HistogramData, String> {
    tauri::async_runtime::spawn_blocking(move || get_histogram(path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[derive(serde::Serialize)]
pub struct HistogramData {
    pub red: Vec<u32>,
    pub green: Vec<u32>,
    pub blue: Vec<u32>,
    pub luminance: Vec<u32>,
}

/// Extract dominant colors from an image
pub fn get_color_palette(path: String, count: Option<u32>) -> Result<Vec<String>, String> {
    let img = open_editable_image(&path)?;
    let small = img.resize(50, 50, image::imageops::FilterType::Nearest);
    let rgba = small.to_rgba8();

    let count = count.unwrap_or(6) as usize;

    let mut colors: Vec<[f64; 3]> = rgba
        .pixels()
        .map(|p| [p[0] as f64, p[1] as f64, p[2] as f64])
        .collect();

    colors.sort_by(|a, b| {
        let ha = hue(a);
        let hb = hue(b);
        ha.partial_cmp(&hb).unwrap_or(std::cmp::Ordering::Equal)
    });

    let step = colors.len() / count.max(1);
    let palette: Vec<String> = (0..count)
        .map(|i| {
            let idx = (i * step).min(colors.len().saturating_sub(1));
            let c = &colors[idx];
            format!("#{:02x}{:02x}{:02x}", c[0] as u8, c[1] as u8, c[2] as u8)
        })
        .collect();

    Ok(palette)
}

#[tauri::command(rename = "get_color_palette")]
pub async fn get_color_palette_cmd(
    path: String,
    count: Option<u32>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || get_color_palette(path, count))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

fn hue(c: &[f64; 3]) -> f64 {
    let r = c[0] / 255.0;
    let g = c[1] / 255.0;
    let b = c[2] / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    if (max - min).abs() < 1e-6 {
        return 0.0;
    }
    let h = if max == r {
        60.0 * ((g - b) / (max - min)) % 360.0
    } else if max == g {
        60.0 * ((b - r) / (max - min)) + 120.0
    } else {
        60.0 * ((r - g) / (max - min)) + 240.0
    };
    if h < 0.0 {
        h + 360.0
    } else {
        h
    }
}

/// Save edited image with an optional crop rect to disk atomically
#[tauri::command]
pub async fn save_cropped_edited_image(
    path: String,
    crop_rect: Option<CropRect>,
    operations: Vec<EditOp>,
    output_path: Option<String>,
    quality: Option<u8>,
) -> Result<String, String> {
    log::info!(
        "save_cropped_edited_image called for path: {}, crop_rect: {:?}, operations count: {}, output: {:?}",
        path,
        crop_rect,
        operations.len(),
        output_path
    );
    tauri::async_runtime::spawn_blocking(move || {
        save_edited_core(path, crop_rect, operations, output_path, quality)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_save_edited_png_and_contrast_clamp() {
        let temp_dir = std::env::temp_dir().join(format!("editor_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).unwrap();
        let src_png = temp_dir.join("src.png");
        let out_png = temp_dir.join("out.png");

        let img = DynamicImage::ImageRgba8(RgbaImage::from_pixel(8, 8, image::Rgba([128, 64, 32, 255])));
        img.save_with_format(&src_png, ImageFormat::Png).unwrap();

        let ops = vec![
            EditOp {
                tool: "contrast".to_string(),
                value: serde_json::json!(259.0),
            },
            EditOp {
                tool: "exposure".to_string(),
                value: serde_json::json!(10.0),
            },
        ];

        let saved = save_edited_core(
            src_png.to_string_lossy().to_string(),
            None,
            ops,
            Some(out_png.to_string_lossy().to_string()),
            None,
        )
        .expect("Saving non-JPEG PNG must succeed");
        assert_eq!(saved, out_png.to_string_lossy());
        assert!(out_png.exists());
        let decoded = image::open(&out_png).unwrap();
        assert_eq!(decoded.dimensions(), (8, 8));

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
