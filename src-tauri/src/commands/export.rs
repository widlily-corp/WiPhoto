use crate::models::image_info::{RAW_EXTENSIONS, VIDEO_EXTENSIONS};
use ab_glyph::{FontVec, PxScale};
use image::{DynamicImage, GenericImageView};
use imageproc::drawing::draw_text_mut;
use once_cell::sync::OnceCell;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::BufWriter;
use std::path::{Path, PathBuf};
use std::time::Instant;
use tauri::{AppHandle, Emitter};

static SYSTEM_FONT_CACHE: OnceCell<Option<FontVec>> = OnceCell::new();

fn load_system_font() -> Option<&'static FontVec> {
    SYSTEM_FONT_CACHE
        .get_or_init(|| {
            let font_paths = [
                "C:\\Windows\\Fonts\\arial.ttf",
                "C:\\Windows\\Fonts\\segoeui.ttf",
                "C:\\Windows\\Fonts\\calibri.ttf",
                "/System/Library/Fonts/Helvetica.ttc",
                "/System/Library/Fonts/Cache/Arial.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            ];
            for path in &font_paths {
                if let Ok(bytes) = fs::read(path) {
                    if let Ok(font) = FontVec::try_from_vec(bytes) {
                        return Some(font);
                    }
                }
            }
            None
        })
        .as_ref()
}

/// Apply EXIF Orientation (1..=8) to a decoded DynamicImage if present
pub fn apply_exif_orientation(img: DynamicImage, path: &Path) -> DynamicImage {
    let Ok(file) = fs::File::open(path) else {
        return img;
    };
    let mut bufreader = std::io::BufReader::new(file);
    let Ok(exif_data) = exif::Reader::new().read_from_container(&mut bufreader) else {
        return img;
    };
    let Some(orientation) = exif_data
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
    else {
        return img;
    };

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

fn apply_watermark(img: &mut DynamicImage, text: &str) {
    if let Some(font) = load_system_font() {
        let (width, height) = img.dimensions();
        let scale_val = (width as f32 * 0.025).clamp(16.0, 72.0);
        let scale = PxScale::from(scale_val);

        let text_width = (text.chars().count() as f32 * scale_val * 0.55) as u32;
        let text_height = scale_val as u32;

        let margin_x = (width as f32 * 0.02) as u32;
        let margin_y = (height as f32 * 0.02) as u32;

        let x = width.saturating_sub(text_width).saturating_sub(margin_x) as i32;
        let y = height.saturating_sub(text_height).saturating_sub(margin_y) as i32;

        let mut rgba_img = img.to_rgba8();

        // Shadow
        draw_text_mut(
            &mut rgba_img,
            image::Rgba([0, 0, 0, 180]),
            x + 2,
            y + 2,
            scale,
            font,
            text,
        );

        // White Text
        draw_text_mut(
            &mut rgba_img,
            image::Rgba([255, 255, 255, 255]),
            x,
            y,
            scale,
            font,
            text,
        );

        *img = DynamicImage::ImageRgba8(rgba_img);
    }
}

#[inline]
fn f32_sample_to_u8(sample: f32) -> u8 {
    (sample.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// Helper to load JXL images using jxl-oxide crate
pub fn load_jxl<P: AsRef<Path>>(path: P) -> Option<DynamicImage> {
    let path = path.as_ref();
    let file = fs::File::open(path).ok()?;
    let jxl_img = jxl_oxide::JxlImage::builder().read(file).ok()?;
    let render = jxl_img.render_frame(0).ok()?;
    let fb = render.image_all_channels();
    let width = fb.width() as u32;
    let height = fb.height() as u32;
    let channels = fb.channels();
    if width == 0 || height == 0 || channels == 0 {
        return None;
    }

    let buf = fb.buf();
    let pixel_count = (width as usize).checked_mul(height as usize)?;
    if buf.len() < pixel_count.checked_mul(channels)? {
        return None;
    }

    if channels >= 4 {
        let mut rgba_vec = Vec::with_capacity(pixel_count * 4);
        for px in buf.chunks_exact(channels).take(pixel_count) {
            rgba_vec.push(f32_sample_to_u8(px[0]));
            rgba_vec.push(f32_sample_to_u8(px[1]));
            rgba_vec.push(f32_sample_to_u8(px[2]));
            rgba_vec.push(f32_sample_to_u8(px[3]));
        }
        image::RgbaImage::from_raw(width, height, rgba_vec).map(DynamicImage::ImageRgba8)
    } else if channels == 3 {
        let mut rgb_vec = Vec::with_capacity(pixel_count * 3);
        for px in buf.chunks_exact(3).take(pixel_count) {
            rgb_vec.push(f32_sample_to_u8(px[0]));
            rgb_vec.push(f32_sample_to_u8(px[1]));
            rgb_vec.push(f32_sample_to_u8(px[2]));
        }
        image::RgbImage::from_raw(width, height, rgb_vec).map(DynamicImage::ImageRgb8)
    } else if channels == 2 {
        let mut la_vec = Vec::with_capacity(pixel_count * 2);
        for px in buf.chunks_exact(2).take(pixel_count) {
            la_vec.push(f32_sample_to_u8(px[0]));
            la_vec.push(f32_sample_to_u8(px[1]));
        }
        image::GrayAlphaImage::from_raw(width, height, la_vec).map(DynamicImage::ImageLumaA8)
    } else {
        let mut gray_vec = Vec::with_capacity(pixel_count);
        for px in buf.chunks_exact(channels).take(pixel_count) {
            gray_vec.push(f32_sample_to_u8(px[0]));
        }
        image::GrayImage::from_raw(width, height, gray_vec).map(DynamicImage::ImageLuma8)
    }
}

/// Resilient atomic file replacement helper for Windows (remove/copy fallback)
pub fn atomic_replace_file(temp_path: &Path, target_path: &Path) -> std::io::Result<()> {
    if fs::rename(temp_path, target_path).is_ok() {
        return Ok(());
    }
    let _ = fs::remove_file(target_path);
    if fs::rename(temp_path, target_path).is_ok() {
        return Ok(());
    }
    fs::copy(temp_path, target_path)?;
    let _ = fs::remove_file(temp_path);
    Ok(())
}

/// Helper to strip APP1 (EXIF) segments from a JPEG file atomically
pub fn strip_exif_from_jpeg_file(path: &Path) -> std::io::Result<()> {
    let data = fs::read(path)?;
    let cleaned = strip_exif_from_jpeg_bytes(&data);
    if cleaned.len() != data.len() {
        let tmp_path = path.with_extension(format!("tmp_{}", uuid::Uuid::new_v4()));
        fs::write(&tmp_path, cleaned)?;
        if let Err(e) = atomic_replace_file(&tmp_path, path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    }
    Ok(())
}

/// Extract APP1 (EXIF/XMP) and APP2 (ICC) segments from a JPEG byte slice
pub fn extract_jpeg_app1_app2_segments(data: &[u8]) -> Vec<u8> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return Vec::new();
    }
    let mut segments = Vec::new();
    let mut i = 2;
    while i < data.len() {
        if data[i] != 0xFF {
            break;
        }
        if i + 1 >= data.len() {
            break;
        }
        let marker = data[i + 1];

        // Start of Scan (0xDA) or End of Image (0xD9): metadata headers are finished
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        // Standalone markers without payload length
        if marker == 0xD8 || marker == 0x00 || (0xD0..=0xD7).contains(&marker) {
            i += 2;
            continue;
        }
        if i + 3 >= data.len() {
            break;
        }
        let length = ((data[i + 2] as usize) << 8) | (data[i + 3] as usize);
        if length < 2 {
            break;
        }
        let next_i = i + 2 + length;
        if next_i > data.len() {
            break;
        }
        if marker == 0xE1 || marker == 0xE2 {
            let mut seg = data[i..next_i].to_vec();
            if marker == 0xE1 {
                reset_exif_orientation_in_app1(&mut seg);
            }
            segments.extend_from_slice(&seg);
        }
        i = next_i;
    }
    segments
}

/// Reset TIFF IFD0 Orientation tag (0x0112) to 1 inside an APP1 Exif segment so already-upright pixels don't double-rotate
fn reset_exif_orientation_in_app1(seg: &mut [u8]) {
    // seg layout: [0xFF, 0xE1, len_hi, len_lo, 'E','x','i','f',0,0, TIFF...]
    if seg.len() < 18 || &seg[4..10] != b"Exif\x00\x00" {
        return;
    }
    let tiff = &mut seg[10..];
    if tiff.len() < 8 {
        return;
    }
    let big_endian = match &tiff[0..2] {
        b"MM" => true,
        b"II" => false,
        _ => return,
    };
    let read_u16 = |b: &[u8]| -> u16 {
        if big_endian {
            u16::from_be_bytes([b[0], b[1]])
        } else {
            u16::from_le_bytes([b[0], b[1]])
        }
    };
    let read_u32 = |b: &[u8]| -> u32 {
        if big_endian {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        }
    };
    if read_u16(&tiff[2..4]) != 42 {
        return;
    }
    let ifd0_offset = read_u32(&tiff[4..8]) as usize;
    if ifd0_offset + 2 > tiff.len() {
        return;
    }
    let count = read_u16(&tiff[ifd0_offset..ifd0_offset + 2]) as usize;
    let entries_start = ifd0_offset + 2;
    for idx in 0..count {
        let entry = entries_start + idx * 12;
        if entry + 12 > tiff.len() {
            break;
        }
        let tag = read_u16(&tiff[entry..entry + 2]);
        let typ = read_u16(&tiff[entry + 2..entry + 4]);
        let cnt = read_u32(&tiff[entry + 4..entry + 8]);
        if tag == 0x0112 && typ == 3 && cnt == 1 {
            let cur = read_u16(&tiff[entry + 8..entry + 10]);
            if cur != 1 {
                let one = if big_endian {
                    1u16.to_be_bytes()
                } else {
                    1u16.to_le_bytes()
                };
                tiff[entry + 8] = one[0];
                tiff[entry + 9] = one[1];
            }
            break;
        }
    }
}

/// Inject extracted APP1/APP2 segments immediately after JPEG SOI (0xFF 0xD8)
pub fn inject_jpeg_segments(jpeg_bytes: &[u8], segments: &[u8]) -> Vec<u8> {
    if segments.is_empty() || jpeg_bytes.len() < 2 || jpeg_bytes[0] != 0xFF || jpeg_bytes[1] != 0xD8
    {
        return jpeg_bytes.to_vec();
    }
    let mut out = Vec::with_capacity(jpeg_bytes.len() + segments.len());
    out.push(0xFF);
    out.push(0xD8);
    out.extend_from_slice(segments);
    out.extend_from_slice(&jpeg_bytes[2..]);
    out
}

/// Strip APP1 EXIF markers (0xFF 0xE1) from JPEG bytes
pub fn strip_exif_from_jpeg_bytes(data: &[u8]) -> Vec<u8> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return data.to_vec();
    }
    let mut out = Vec::with_capacity(data.len());
    out.push(data[0]);
    out.push(data[1]);

    let mut i = 2;
    while i < data.len() {
        if data[i] != 0xFF {
            out.extend_from_slice(&data[i..]);
            break;
        }
        if i + 1 >= data.len() {
            out.push(data[i]);
            break;
        }
        let marker = data[i + 1];

        // Standalone markers without payload length
        if marker == 0xD8 || marker == 0xD9 {
            out.push(data[i]);
            out.push(marker);
            i += 2;
            continue;
        }
        if marker == 0x00 || (0xD0..=0xD7).contains(&marker) {
            out.push(data[i]);
            out.push(marker);
            i += 2;
            continue;
        }

        if i + 3 >= data.len() {
            out.extend_from_slice(&data[i..]);
            break;
        }

        let length = ((data[i + 2] as usize) << 8) | (data[i + 3] as usize);
        let next_i = i + 2 + length;
        if next_i > data.len() {
            out.extend_from_slice(&data[i..]);
            break;
        }

        // APP1 marker is 0xE1 (EXIF / XMP)
        if marker == 0xE1 {
            // Skip this APP1 EXIF segment
            i = next_i;
        } else {
            out.extend_from_slice(&data[i..next_i]);
            i = next_i;
        }
    }
    out
}

/// Shared image decoder supporting JXL, RAW embedded previews, and EXIF orientation
pub fn decode_image_for_processing(src_path: &Path) -> Option<DynamicImage> {
    let ext = src_path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    if ext == "jxl" {
        load_jxl(src_path)
    } else if RAW_EXTENSIONS.contains(&ext.as_str()) {
        super::raw_utils::extract_embedded_jpeg_fast(src_path)
            .and_then(|bytes| image::load_from_memory(&bytes).ok())
            .map(|img| apply_exif_orientation(img, src_path))
    } else {
        image::open(src_path)
            .ok()
            .map(|img| apply_exif_orientation(img, src_path))
    }
}

fn resolve_export_ext(src_ext: &str, format: &str) -> String {
    match format {
        "jpeg" | "jpg" => "jpg".to_string(),
        "png" => "png".to_string(),
        "webp" => "webp".to_string(),
        "avif" => "avif".to_string(),
        _ => {
            if src_ext == "jxl" || RAW_EXTENSIONS.contains(&src_ext) || src_ext.is_empty() {
                "jpg".to_string()
            } else {
                src_ext.to_string()
            }
        }
    }
}

fn assign_unique_output_paths(
    paths: &[String],
    dest_dir: &Path,
    format: &str,
) -> Vec<(String, PathBuf, String)> {
    let mut used_names: HashSet<String> = HashSet::with_capacity(paths.len());
    let mut plan = Vec::with_capacity(paths.len());

    for path_str in paths {
        let src_path = Path::new(path_str);
        let src_ext = src_path
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();

        let out_ext = if VIDEO_EXTENSIONS.contains(&src_ext.as_str()) {
            src_ext.clone()
        } else {
            resolve_export_ext(&src_ext, format)
        };

        let stem = src_path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "export".to_string());

        let mut candidate = if out_ext.is_empty() {
            stem.clone()
        } else {
            format!("{}.{}", stem, out_ext)
        };
        let mut counter = 1u32;
        while !used_names.insert(candidate.to_lowercase()) {
            candidate = if out_ext.is_empty() {
                format!("{}_{}", stem, counter)
            } else {
                format!("{}_{}.{}", stem, counter, out_ext)
            };
            counter += 1;
        }

        plan.push((path_str.clone(), dest_dir.join(candidate), out_ext));
    }

    plan
}

fn write_bytes_atomic(out_path: &Path, bytes: &[u8]) -> bool {
    let ext = out_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin");
    let tmp_path = out_path.with_extension(format!("{}.{}.tmp", ext, uuid::Uuid::new_v4()));
    if fs::write(&tmp_path, bytes).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    if atomic_replace_file(&tmp_path, out_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    true
}

fn encode_image_to_path_with_metadata(
    image: &DynamicImage,
    src_path: &Path,
    out_path: &Path,
    out_ext: &str,
    quality: Option<u8>,
    strip_exif: bool,
) -> bool {
    let tmp_path = out_path.with_extension(format!("{}.{}.tmp", out_ext, uuid::Uuid::new_v4()));
    let encoded_ok = match out_ext {
        "jpg" | "jpeg" => {
            let q = quality.unwrap_or(95);
            let mut jpeg_buf = Vec::new();
            let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_buf, q);
            if image.write_with_encoder(encoder).is_err() {
                return false;
            }
            let final_bytes = if !strip_exif {
                let src_ext = src_path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_lowercase())
                    .unwrap_or_default();
                if matches!(src_ext.as_str(), "jpg" | "jpeg" | "jpe" | "jfif") {
                    if let Ok(src_bytes) = fs::read(src_path) {
                        let segments = extract_jpeg_app1_app2_segments(&src_bytes);
                        inject_jpeg_segments(&jpeg_buf, &segments)
                    } else {
                        jpeg_buf
                    }
                } else {
                    jpeg_buf
                }
            } else {
                jpeg_buf
            };
            return write_bytes_atomic(out_path, &final_bytes);
        }
        "avif" => {
            let q = quality.unwrap_or(80);
            if let Ok(file) = fs::File::create(&tmp_path) {
                let writer = BufWriter::new(file);
                let encoder =
                    image::codecs::avif::AvifEncoder::new_with_speed_quality(writer, 4, q);
                image.write_with_encoder(encoder).is_ok()
            } else {
                false
            }
        }
        _ => {
            if let Some(fmt) = image::ImageFormat::from_extension(out_ext) {
                image.save_with_format(&tmp_path, fmt).is_ok()
            } else {
                image.save(&tmp_path).is_ok()
            }
        }
    };

    if !encoded_ok {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }

    if atomic_replace_file(&tmp_path, out_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return false;
    }
    true
}

/// Batch export files to destination folder with format conversion, resizing, watermarking, and EXIF stripping
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn export_files(
    paths: Vec<String>,
    dest_dir: String,
    format: String,
    quality: Option<u8>,
    max_width: Option<u32>,
    max_height: Option<u32>,
    watermark_text: Option<String>,
    strip_exif: Option<bool>,
) -> Result<u32, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        let dest_path = Path::new(&dest_dir);
        if !dest_path.exists() {
            return Err("Destination directory does not exist".into());
        }

        let count = std::sync::atomic::AtomicU32::new(0);
        let should_strip_exif = strip_exif.unwrap_or(false);
        let plan = assign_unique_output_paths(&paths, dest_path, &format);

        plan.par_iter().for_each(|(path_str, out_path, out_ext)| {
            let src_path = Path::new(path_str);
            if !src_path.exists() {
                return;
            }

            let ext = src_path
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if VIDEO_EXTENSIONS.contains(&ext.as_str()) {
                let tmp_vid =
                    out_path.with_extension(format!("{}.{}.tmp", out_ext, uuid::Uuid::new_v4()));
                let copied = fs::copy(src_path, &tmp_vid).is_ok()
                    && atomic_replace_file(&tmp_vid, out_path).is_ok();
                if !copied {
                    let _ = fs::remove_file(&tmp_vid);
                } else {
                    count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
                return;
            }

            if let Some(mut image) = decode_image_for_processing(src_path) {
                if max_width.is_some() || max_height.is_some() {
                    let w = max_width.unwrap_or(u32::MAX);
                    let h = max_height.unwrap_or(u32::MAX);
                    image = image.resize(w, h, image::imageops::FilterType::Lanczos3);
                }

                if let Some(ref text) = watermark_text {
                    if !text.is_empty() {
                        apply_watermark(&mut image, text);
                    }
                }

                if encode_image_to_path_with_metadata(
                    &image,
                    src_path,
                    out_path,
                    out_ext,
                    quality,
                    should_strip_exif,
                ) {
                    count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);

                    if !should_strip_exif && format == "original" {
                        let xmp_src = src_path.with_extension("xmp");
                        if xmp_src.exists() {
                            let xmp_dest = out_path.with_extension("xmp");
                            let _ = fs::copy(&xmp_src, xmp_dest);
                        }
                    }
                }
            }
        });

        Ok::<u32, String>(count.load(std::sync::atomic::Ordering::SeqCst))
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))??;

    Ok(result)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportSummary {
    pub exported: u32,
    pub failed: u32,
    pub total_size_bytes: u64,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExportProgress {
    pub current: u32,
    pub total: u32,
    pub current_file: String,
}

/// Advanced batch export with presets, progress reporting, and summaries
#[tauri::command]
pub async fn batch_export_advanced(
    app: AppHandle,
    paths: Vec<String>,
    dest_dir: String,
    preset: String,
    watermark_text: Option<String>,
) -> Result<ExportSummary, String> {
    let (max_dim, quality, format, strip_exif) = match preset.as_str() {
        "web" => (1920, 85, "jpg", true),
        "print" => (4000, 95, "jpg", false),
        "social" => (1080, 80, "jpg", true),
        _ => (1920, 90, "jpg", true),
    };

    let result = tauri::async_runtime::spawn_blocking(move || {
        let start_time = Instant::now();
        let dest_path = Path::new(&dest_dir);
        if !dest_path.exists() {
            return Err("Destination directory does not exist".into());
        }

        let plan = assign_unique_output_paths(&paths, dest_path, format);
        let total = plan.len() as u32;
        let progress_step = if total > 200 {
            10
        } else if total > 50 {
            5
        } else {
            1
        };

        let exported_count = std::sync::atomic::AtomicU32::new(0);
        let failed_count = std::sync::atomic::AtomicU32::new(0);
        let total_bytes = std::sync::atomic::AtomicU64::new(0);
        let processed = std::sync::atomic::AtomicU32::new(0);

        plan.par_iter().for_each(|(path_str, out_path, out_ext)| {
            let src_path = Path::new(path_str);
            if !src_path.exists() {
                failed_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            } else if let Some(mut image) = decode_image_for_processing(src_path) {
                image = image.resize(max_dim, max_dim, image::imageops::FilterType::Lanczos3);

                if let Some(ref text) = watermark_text {
                    if !text.is_empty() {
                        apply_watermark(&mut image, text);
                    }
                }

                if encode_image_to_path_with_metadata(
                    &image,
                    src_path,
                    out_path,
                    out_ext,
                    Some(quality),
                    strip_exif,
                ) {
                    exported_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if let Ok(meta) = fs::metadata(out_path) {
                        total_bytes.fetch_add(meta.len(), std::sync::atomic::Ordering::SeqCst);
                    }
                } else {
                    failed_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
            } else {
                failed_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }

            let current = processed.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            if current.is_multiple_of(progress_step) || current == total || current == 1 {
                let _ = app.emit(
                    "export-progress",
                    ExportProgress {
                        current,
                        total,
                        current_file: path_str.clone(),
                    },
                );
            }
        });

        let elapsed = start_time.elapsed().as_millis() as u64;

        Ok::<ExportSummary, String>(ExportSummary {
            exported: exported_count.load(std::sync::atomic::Ordering::SeqCst),
            failed: failed_count.load(std::sync::atomic::Ordering::SeqCst),
            total_size_bytes: total_bytes.load(std::sync::atomic::Ordering::SeqCst),
            elapsed_ms: elapsed,
        })
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))??;

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_watermark_position_unicode() {
        // Arrange: width 1000, height 1000.
        let width = 1000u32;
        let scale_val = 25.0f32;

        let text_ascii = "Watermark"; // 9 chars
        let text_cyrillic = "Ватермарк"; // 9 chars (but 18 bytes in UTF-8!)

        // Act
        let text_width_ascii = (text_ascii.chars().count() as f32 * scale_val * 0.55) as u32;
        let text_width_cyrillic = (text_cyrillic.chars().count() as f32 * scale_val * 0.55) as u32;

        // Assert: Both should have the same calculated text width since character counts are identical!
        assert_eq!(text_width_ascii, text_width_cyrillic);
        assert_eq!(text_width_ascii, 123);

        // Verify that x position remains identical and positive
        let margin_x = (width as f32 * 0.02) as u32;
        let x_ascii = width
            .saturating_sub(text_width_ascii)
            .saturating_sub(margin_x);
        let x_cyrillic = width
            .saturating_sub(text_width_cyrillic)
            .saturating_sub(margin_x);

        assert_eq!(x_ascii, x_cyrillic);
        assert_eq!(x_ascii, 857);
    }

    #[test]
    fn test_apply_watermark_no_panic() {
        // Arrange
        let mut img = image::DynamicImage::ImageRgba8(image::RgbaImage::new(100, 100));
        let text = "Test Watermark";

        // Act
        apply_watermark(&mut img, text);

        // Assert
        assert_eq!(img.width(), 100);
        assert_eq!(img.height(), 100);
    }

    #[test]
    fn test_strip_exif_from_jpeg_bytes() {
        // Arrange: Fake JPEG bytes with APP1 marker (0xFF, 0xE1)
        let mut fake_jpeg = vec![0xFF, 0xD8]; // SOI
                                              // Add fake APP1 EXIF segment (len = 8 -> 2 bytes length + 6 payload bytes)
        fake_jpeg.extend_from_slice(&[0xFF, 0xE1, 0x00, 0x08, b'E', b'x', b'i', b'f', 0x00, 0x00]);
        // Add fake DQT segment (0xFF, 0xDB)
        fake_jpeg.extend_from_slice(&[0xFF, 0xDB, 0x00, 0x04, 0x01, 0x02]);
        // Add EOI (0xFF, 0xD9)
        fake_jpeg.extend_from_slice(&[0xFF, 0xD9]);

        // Act
        let stripped = strip_exif_from_jpeg_bytes(&fake_jpeg);

        // Assert: APP1 segment should be omitted
        assert_eq!(stripped.len(), fake_jpeg.len() - 10);
        assert_eq!(&stripped[0..2], &[0xFF, 0xD8]);
        assert_eq!(&stripped[2..4], &[0xFF, 0xDB]);
        assert_eq!(&stripped[stripped.len() - 2..], &[0xFF, 0xD9]);
    }

    #[test]
    fn test_avif_round_trip() {
        use image::{DynamicImage, RgbaImage};
        let img = DynamicImage::ImageRgba8(RgbaImage::new(10, 10));
        let mut bytes = Vec::new();
        {
            let encoder =
                image::codecs::avif::AvifEncoder::new_with_speed_quality(&mut bytes, 8, 50);
            if img.write_with_encoder(encoder).is_err() {
                return;
            }
        }
        if let Ok(decoded) = image::load_from_memory_with_format(&bytes, image::ImageFormat::Avif) {
            assert_eq!(decoded.width(), 10);
            assert_eq!(decoded.height(), 10);
        }
    }

    #[test]
    fn test_load_jxl_missing_file() {
        assert!(load_jxl("non_existent_file.jxl").is_none());
    }

    #[test]
    fn test_export_summary_serialization() {
        let summary = ExportSummary {
            exported: 10,
            failed: 2,
            total_size_bytes: 1024,
            elapsed_ms: 100,
        };
        let json = serde_json::to_string(&summary).unwrap();
        assert!(json.contains("\"exported\":10"));
    }

    #[test]
    fn test_preset_resolution() {
        let preset = "web";
        let (max_dim, quality, format, strip_exif) = match preset {
            "web" => (1920, 85, "jpg", true),
            "print" => (4000, 95, "jpg", false),
            "social" => (1080, 80, "jpg", true),
            _ => (1920, 90, "jpg", true),
        };
        assert_eq!(max_dim, 1920);
        assert_eq!(quality, 85);
        assert_eq!(format, "jpg");
        assert!(strip_exif);
    }

    #[tokio::test]
    async fn test_export_preserves_app1_app2_when_strip_exif_false() {
        let dir = std::env::temp_dir().join(format!("export_preserve_{}", uuid::Uuid::new_v4()));
        let src_dir = dir.join("src");
        let dest_keep = dir.join("keep");
        let dest_strip = dir.join("strip");
        fs::create_dir_all(&src_dir).unwrap();
        fs::create_dir_all(&dest_keep).unwrap();
        fs::create_dir_all(&dest_strip).unwrap();

        let img = DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            32,
            32,
            image::Rgb([100, 150, 200]),
        ));
        let mut raw_jpg = Vec::new();
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut raw_jpg, 90);
        img.write_with_encoder(encoder).unwrap();

        // Inject APP1 (EXIF) + APP2 (ICC)
        let mut with_meta = Vec::new();
        with_meta.extend_from_slice(&raw_jpg[..2]);
        let app1 = b"Exif\x00\x00TestExifPayload";
        let len1 = (app1.len() + 2) as u16;
        with_meta.extend_from_slice(&[0xFF, 0xE1, (len1 >> 8) as u8, len1 as u8]);
        with_meta.extend_from_slice(app1);
        let app2 = b"ICC_PROFILE\x00TestICC";
        let len2 = (app2.len() + 2) as u16;
        with_meta.extend_from_slice(&[0xFF, 0xE2, (len2 >> 8) as u8, len2 as u8]);
        with_meta.extend_from_slice(app2);
        with_meta.extend_from_slice(&raw_jpg[2..]);

        let src_path = src_dir.join("photo.jpg");
        fs::write(&src_path, &with_meta).unwrap();

        let kept_count = export_files(
            vec![src_path.to_string_lossy().to_string()],
            dest_keep.to_string_lossy().to_string(),
            "jpeg".to_string(),
            Some(90),
            None,
            None,
            None,
            Some(false),
        )
        .await
        .unwrap();
        assert_eq!(kept_count, 1);

        let keep_bytes = fs::read(dest_keep.join("photo.jpg")).unwrap();
        assert!(keep_bytes.windows(2).any(|w| w == [0xFF, 0xE1]));
        assert!(keep_bytes.windows(2).any(|w| w == [0xFF, 0xE2]));

        let stripped_count = export_files(
            vec![src_path.to_string_lossy().to_string()],
            dest_strip.to_string_lossy().to_string(),
            "jpeg".to_string(),
            Some(90),
            None,
            None,
            None,
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(stripped_count, 1);

        let strip_bytes = fs::read(dest_strip.join("photo.jpg")).unwrap();
        assert!(!strip_bytes.windows(2).any(|w| w == [0xFF, 0xE1]));

        let _ = fs::remove_dir_all(&dir);
    }
}
