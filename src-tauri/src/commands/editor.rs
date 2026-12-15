use image::{DynamicImage, GenericImageView, ImageFormat, RgbaImage};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use rayon::prelude::*;
use std::collections::VecDeque;
use std::fs;
use std::io::BufWriter;
use std::path::Path;

const MAX_PREVIEW_CACHE_ITEMS: usize = 4;

static PREVIEW_IMAGE_CACHE: Lazy<Mutex<VecDeque<(String, u32, DynamicImage)>>> =
    Lazy::new(|| Mutex::new(VecDeque::with_capacity(MAX_PREVIEW_CACHE_ITEMS)));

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
    #[serde(default)]
    pub ref_width: Option<u32>,
    #[serde(default)]
    pub ref_height: Option<u32>,
}

fn open_editable_image(path: &str) -> Result<DynamicImage, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err("File not found".into());
    }
    super::export::decode_image_for_processing(p)
        .ok_or_else(|| format!("Failed to open or decode image: {}", path))
}

fn get_or_decode_preview_base(
    path: &str,
    mtime: u64,
    file_size: u64,
    max_preview_size: Option<u32>,
) -> Result<DynamicImage, String> {
    let max_dim = max_preview_size.unwrap_or(0);
    let cache_key = format!("{}|{}|{}", path, mtime, file_size);

    {
        let mut cache = PREVIEW_IMAGE_CACHE.lock();
        if let Some(pos) = cache
            .iter()
            .position(|(k, d, _)| k == &cache_key && *d == max_dim)
        {
            if let Some(entry) = cache.remove(pos) {
                let cloned = entry.2.clone();
                cache.push_back(entry);
                return Ok(cloned);
            }
        }
    }

    let mut img = open_editable_image(path)?;
    if let Some(max) = max_preview_size {
        let (w, h) = img.dimensions();
        if w > max || h > max {
            img = img.resize(max, max, image::imageops::FilterType::Lanczos3);
        }
    }

    {
        let mut cache = PREVIEW_IMAGE_CACHE.lock();
        if cache.len() >= MAX_PREVIEW_CACHE_ITEMS {
            cache.pop_front();
        }
        cache.push_back((cache_key, max_dim, img.clone()));
    }

    Ok(img)
}

fn is_geometry_op(tool: &str) -> bool {
    matches!(tool, "rotate" | "flip_h" | "flip_v" | "straighten")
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
            | "tone_curve"
            | "hsl"
            | "color_grade"
    )
}

#[inline]
fn clamp_u8(val: f64) -> u8 {
    val.clamp(0.0, 255.0) as u8
}

fn parse_json_value<'a>(
    val: &'a serde_json::Value,
) -> Option<std::borrow::Cow<'a, serde_json::Value>> {
    if val.is_object() {
        Some(std::borrow::Cow::Borrowed(val))
    } else if let Some(s) = val.as_str() {
        serde_json::from_str::<serde_json::Value>(s)
            .ok()
            .map(std::borrow::Cow::Owned)
    } else {
        None
    }
}

/// Build a 256-entry LUT using Fritsch-Carlson monotone piecewise cubic Hermite interpolation
fn build_tone_curve_lut(points_val: Option<&serde_json::Value>) -> Option<[u8; 256]> {
    let arr = points_val?.as_array()?;
    if arr.len() < 2 {
        return None;
    }

    let mut pts: Vec<(f64, f64)> = arr
        .iter()
        .filter_map(|item| {
            let pair = item.as_array()?;
            if pair.len() < 2 {
                return None;
            }
            let x = pair[0].as_f64()?;
            let y = pair[1].as_f64()?;
            if x.is_finite() && y.is_finite() {
                Some((x, y))
            } else {
                None
            }
        })
        .collect();

    if pts.len() < 2 {
        return None;
    }

    // Auto-detect normalized [0..1] vs [0..255] points
    let max_coord = pts
        .iter()
        .flat_map(|(x, y)| [*x, *y])
        .fold(0.0f64, f64::max);
    if max_coord <= 1.01 {
        for (x, y) in &mut pts {
            *x *= 255.0;
            *y *= 255.0;
        }
    }

    for (x, y) in &mut pts {
        *x = x.clamp(0.0, 255.0);
        *y = y.clamp(0.0, 255.0);
    }
    pts.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

    // Deduplicate strictly increasing X values
    let mut clean: Vec<(f64, f64)> = Vec::with_capacity(pts.len() + 2);
    for (x, y) in pts {
        if let Some(last) = clean.last_mut() {
            if (x - last.0).abs() < 1e-4 {
                last.1 = y;
                continue;
            }
        }
        clean.push((x, y));
    }
    if clean.first().is_some_and(|p| p.0 > 0.0) {
        clean.insert(0, (0.0, clean[0].1));
    }
    if clean.last().is_some_and(|p| p.0 < 255.0) {
        let last_y = clean[clean.len() - 1].1;
        clean.push((255.0, last_y));
    }
    if clean.len() < 2 {
        return None;
    }

    let n = clean.len();
    let mut dx = vec![0.0; n - 1];
    let mut dy = vec![0.0; n - 1];
    let mut slopes = vec![0.0; n - 1];
    for i in 0..(n - 1) {
        dx[i] = (clean[i + 1].0 - clean[i].0).max(1e-6);
        dy[i] = clean[i + 1].1 - clean[i].1;
        slopes[i] = dy[i] / dx[i];
    }

    let mut tangents = vec![0.0; n];
    tangents[0] = slopes[0];
    tangents[n - 1] = slopes[n - 2];
    for i in 1..(n - 1) {
        if slopes[i - 1] * slopes[i] <= 0.0 {
            tangents[i] = 0.0;
        } else {
            let w1 = 2.0 * dx[i] + dx[i - 1];
            let w2 = dx[i] + 2.0 * dx[i - 1];
            tangents[i] = (w1 + w2) / (w1 / slopes[i - 1] + w2 / slopes[i]);
        }
    }

    // Fritsch-Carlson overshoot prevention
    for i in 0..(n - 1) {
        if slopes[i].abs() < 1e-9 {
            tangents[i] = 0.0;
            tangents[i + 1] = 0.0;
        } else {
            let alpha = tangents[i] / slopes[i];
            let beta = tangents[i + 1] / slopes[i];
            let hyp = alpha * alpha + beta * beta;
            if hyp > 9.0 {
                let tau = 3.0 / hyp.sqrt();
                tangents[i] = tau * alpha * slopes[i];
                tangents[i + 1] = tau * beta * slopes[i];
            }
        }
    }

    let mut lut = [0u8; 256];
    let mut seg = 0usize;
    for (x_i, slot) in lut.iter_mut().enumerate() {
        let x = x_i as f64;
        while seg + 1 < n - 1 && x > clean[seg + 1].0 {
            seg += 1;
        }
        let h = dx[seg];
        let t = ((x - clean[seg].0) / h).clamp(0.0, 1.0);
        let t2 = t * t;
        let t3 = t2 * t;
        let h00 = 2.0 * t3 - 3.0 * t2 + 1.0;
        let h10 = t3 - 2.0 * t2 + t;
        let h01 = -2.0 * t3 + 3.0 * t2;
        let h11 = t3 - t2;
        let y = h00 * clean[seg].1
            + h10 * h * tangents[seg]
            + h01 * clean[seg + 1].1
            + h11 * h * tangents[seg + 1];
        *slot = clamp_u8(y.round());
    }

    Some(lut)
}

#[derive(Clone)]
struct PreparedToneCurve {
    rgb: Option<[u8; 256]>,
    r: Option<[u8; 256]>,
    g: Option<[u8; 256]>,
    b: Option<[u8; 256]>,
}

fn prepare_tone_curve(val: &serde_json::Value) -> Option<PreparedToneCurve> {
    let obj = parse_json_value(val)?;
    let rgb = build_tone_curve_lut(obj.get("rgb"));
    let r = build_tone_curve_lut(obj.get("r"));
    let g = build_tone_curve_lut(obj.get("g"));
    let b = build_tone_curve_lut(obj.get("b"));
    if rgb.is_none() && r.is_none() && g.is_none() && b.is_none() {
        None
    } else {
        Some(PreparedToneCurve { rgb, r, g, b })
    }
}

#[derive(Clone)]
struct PreparedHsl {
    h: [f64; 8],
    s: [f64; 8],
    l: [f64; 8],
}

fn parse_f64_8(val: Option<&serde_json::Value>) -> [f64; 8] {
    let mut out = [0.0; 8];
    if let Some(arr) = val.and_then(|v| v.as_array()) {
        for (i, item) in arr.iter().take(8).enumerate() {
            out[i] = item.as_f64().unwrap_or(0.0).clamp(-100.0, 100.0);
        }
    }
    out
}

fn prepare_hsl(val: &serde_json::Value) -> Option<PreparedHsl> {
    let obj = parse_json_value(val)?;
    let h = parse_f64_8(obj.get("h"));
    let s = parse_f64_8(obj.get("s"));
    let l = parse_f64_8(obj.get("l"));
    let active = h
        .iter()
        .chain(s.iter())
        .chain(l.iter())
        .any(|v| v.abs() > 0.01);
    if active {
        Some(PreparedHsl { h, s, l })
    } else {
        None
    }
}

#[derive(Clone)]
struct PreparedColorGrade {
    shadows_tint: [f64; 3],
    midtones_tint: [f64; 3],
    highlights_tint: [f64; 3],
    pivot: f64,
}

fn hsl_to_rgb_unit(h_deg: f64, s: f64, l: f64) -> [f64; 3] {
    if s <= 1e-6 {
        return [l, l, l];
    }
    let h = h_deg.rem_euclid(360.0) / 360.0;
    let q = if l < 0.5 {
        l * (1.0 + s)
    } else {
        l + s - l * s
    };
    let p = 2.0 * l - q;
    let hue_to_rgb = |t_in: f64| -> f64 {
        let mut t = t_in;
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    [
        hue_to_rgb(h + 1.0 / 3.0),
        hue_to_rgb(h),
        hue_to_rgb(h - 1.0 / 3.0),
    ]
}

fn rgb_unit_to_hsl(r: f64, g: f64, b: f64) -> (f64, f64, f64) {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) * 0.5;
    let d = max - min;
    if d <= 1e-6 {
        return (0.0, 0.0, l);
    }
    let s = if l > 0.5 {
        d / (2.0 - max - min)
    } else {
        d / (max + min)
    };
    let mut h = if (max - r).abs() <= 1e-9 {
        (g - b) / d + if g < b { 6.0 } else { 0.0 }
    } else if (max - g).abs() <= 1e-9 {
        (b - r) / d + 2.0
    } else {
        (r - g) / d + 4.0
    };
    h *= 60.0;
    (h.rem_euclid(360.0), s, l)
}

fn wheel_tint_offset(h_deg: f64, s_pct: f64) -> [f64; 3] {
    let s = (s_pct.clamp(0.0, 100.0) / 100.0) * 0.35;
    if s <= 1e-5 {
        return [0.0, 0.0, 0.0];
    }
    let rgb = hsl_to_rgb_unit(h_deg, 1.0, 0.5);
    [(rgb[0] - 0.5) * s, (rgb[1] - 0.5) * s, (rgb[2] - 0.5) * s]
}

fn prepare_color_grade(val: &serde_json::Value) -> Option<PreparedColorGrade> {
    let obj = parse_json_value(val)?;
    let sh = obj.get("shadows_h").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let ss = obj.get("shadows_s").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let mh = obj
        .get("midtones_h")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let ms = obj
        .get("midtones_s")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let hh = obj
        .get("highlights_h")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let hs = obj
        .get("highlights_s")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let bal = obj
        .get("balance")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
        .clamp(-100.0, 100.0);

    if ss.abs() < 0.01 && ms.abs() < 0.01 && hs.abs() < 0.01 {
        return None;
    }
    Some(PreparedColorGrade {
        shadows_tint: wheel_tint_offset(sh, ss),
        midtones_tint: wheel_tint_offset(mh, ms),
        highlights_tint: wheel_tint_offset(hh, hs),
        pivot: (0.5 - (bal / 100.0) * 0.25).clamp(0.15, 0.85),
    })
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
        ToneCurve(Box<PreparedToneCurve>),
        Hsl(Box<PreparedHsl>),
        ColorGrade(Box<PreparedColorGrade>),
    }

    const HSL_CENTERS: [f64; 8] = [0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 275.0, 315.0];

    let prepared: Vec<PreparedOp> =
        ops.iter()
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
                    "tone_curve" => {
                        prepare_tone_curve(&op.value).map(|tc| PreparedOp::ToneCurve(Box::new(tc)))
                    }
                    "hsl" => prepare_hsl(&op.value).map(|h| PreparedOp::Hsl(Box::new(h))),
                    "color_grade" => prepare_color_grade(&op.value)
                        .map(|cg| PreparedOp::ColorGrade(Box::new(cg))),
                    _ => None,
                }
            })
            .collect();

    if prepared.is_empty() {
        return;
    }

    rgba.par_chunks_mut(4).for_each(|pixel| {
        let mut r = pixel[0] as f64;
        let mut g = pixel[1] as f64;
        let mut b = pixel[2] as f64;

        for op in &prepared {
            match op {
                PreparedOp::Exposure(factor) => {
                    r = (r * *factor).clamp(0.0, 255.0);
                    g = (g * *factor).clamp(0.0, 255.0);
                    b = (b * *factor).clamp(0.0, 255.0);
                }
                PreparedOp::Contrast(factor) => {
                    r = (*factor * (r - 128.0) + 128.0).clamp(0.0, 255.0);
                    g = (*factor * (g - 128.0) + 128.0).clamp(0.0, 255.0);
                    b = (*factor * (b - 128.0) + 128.0).clamp(0.0, 255.0);
                }
                PreparedOp::Brightness(val) => {
                    r = (r + *val).clamp(0.0, 255.0);
                    g = (g + *val).clamp(0.0, 255.0);
                    b = (b + *val).clamp(0.0, 255.0);
                }
                PreparedOp::Highlights(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (lum / 255.0).powi(2);
                    let adj = *scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Shadows(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (1.0 - lum / 255.0).powi(2);
                    let adj = *scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Whites(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (lum / 255.0).powi(4);
                    let adj = *scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Blacks(scale) => {
                    let lum = 0.299 * r + 0.587 * g + 0.114 * b;
                    let mask = (1.0 - lum / 255.0).powi(4);
                    let adj = *scale * mask;
                    r = (r + adj).clamp(0.0, 255.0);
                    g = (g + adj).clamp(0.0, 255.0);
                    b = (b + adj).clamp(0.0, 255.0);
                }
                PreparedOp::Temperature(amount) => {
                    r = (r + *amount * 30.0).clamp(0.0, 255.0);
                    g = (g + *amount * 10.0).clamp(0.0, 255.0);
                    b = (b - *amount * 30.0).clamp(0.0, 255.0);
                }
                PreparedOp::Tint(amount) => {
                    r = (r + *amount * 15.0).clamp(0.0, 255.0);
                    g = (g - *amount * 25.0).clamp(0.0, 255.0);
                    b = (b + *amount * 15.0).clamp(0.0, 255.0);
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
                    let factor = 1.0 + *amount * (1.0 - sat);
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
                    r = ((gray + (rn - gray) * *factor) * 255.0).clamp(0.0, 255.0);
                    g = ((gray + (gn - gray) * *factor) * 255.0).clamp(0.0, 255.0);
                    b = ((gray + (bn - gray) * *factor) * 255.0).clamp(0.0, 255.0);
                }
                PreparedOp::ToneCurve(tc) => {
                    let mut ri = r.round().clamp(0.0, 255.0) as usize;
                    let mut gi = g.round().clamp(0.0, 255.0) as usize;
                    let mut bi = b.round().clamp(0.0, 255.0) as usize;
                    if let Some(ref rgb) = tc.rgb {
                        ri = rgb[ri] as usize;
                        gi = rgb[gi] as usize;
                        bi = rgb[bi] as usize;
                    }
                    if let Some(ref rl) = tc.r {
                        ri = rl[ri] as usize;
                    }
                    if let Some(ref gl) = tc.g {
                        gi = gl[gi] as usize;
                    }
                    if let Some(ref bl) = tc.b {
                        bi = bl[bi] as usize;
                    }
                    r = ri as f64;
                    g = gi as f64;
                    b = bi as f64;
                }
                PreparedOp::Hsl(hsl) => {
                    let (mut hue_deg, mut sat, mut lum) =
                        rgb_unit_to_hsl(r / 255.0, g / 255.0, b / 255.0);
                    if sat > 0.001 {
                        let (b0, b1, t) = if hue_deg >= HSL_CENTERS[7] {
                            let span = 360.0 - HSL_CENTERS[7];
                            (7usize, 0usize, (hue_deg - HSL_CENTERS[7]) / span)
                        } else {
                            let mut found = (0usize, 1usize, 0.0f64);
                            for idx in 0..7 {
                                if hue_deg >= HSL_CENTERS[idx] && hue_deg < HSL_CENTERS[idx + 1] {
                                    let span = HSL_CENTERS[idx + 1] - HSL_CENTERS[idx];
                                    found = (idx, idx + 1, (hue_deg - HSL_CENTERS[idx]) / span);
                                    break;
                                }
                            }
                            found
                        };
                        let wt = 0.5 - 0.5 * (std::f64::consts::PI * t.clamp(0.0, 1.0)).cos();
                        let dh = hsl.h[b0] + (hsl.h[b1] - hsl.h[b0]) * wt;
                        let ds = (hsl.s[b0] + (hsl.s[b1] - hsl.s[b0]) * wt) / 100.0;
                        let dl = (hsl.l[b0] + (hsl.l[b1] - hsl.l[b0]) * wt) / 100.0;
                        let chroma_weight = (sat / 0.12).min(1.0);

                        hue_deg = (hue_deg + dh * 0.30 * chroma_weight).rem_euclid(360.0);
                        sat = (sat * (1.0 + ds)).clamp(0.0, 1.0);
                        if dl >= 0.0 {
                            lum += (1.0 - lum) * dl * 0.5 * chroma_weight;
                        } else {
                            lum *= 1.0 + dl * 0.5 * chroma_weight;
                        }
                        let [nr, ng, nb] = hsl_to_rgb_unit(hue_deg, sat, lum.clamp(0.0, 1.0));
                        r = (nr * 255.0).clamp(0.0, 255.0);
                        g = (ng * 255.0).clamp(0.0, 255.0);
                        b = (nb * 255.0).clamp(0.0, 255.0);
                    }
                }
                PreparedOp::ColorGrade(cg) => {
                    let lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
                    let ws = (1.0 - (lum / cg.pivot).clamp(0.0, 1.0)).powi(2);
                    let wh = (((lum - cg.pivot) / (1.0 - cg.pivot)).clamp(0.0, 1.0)).powi(2);
                    let wm = (1.0 - ws - wh).max(0.0);
                    let dr = (ws * cg.shadows_tint[0]
                        + wm * cg.midtones_tint[0]
                        + wh * cg.highlights_tint[0])
                        * 255.0;
                    let dg = (ws * cg.shadows_tint[1]
                        + wm * cg.midtones_tint[1]
                        + wh * cg.highlights_tint[1])
                        * 255.0;
                    let db = (ws * cg.shadows_tint[2]
                        + wm * cg.midtones_tint[2]
                        + wh * cg.highlights_tint[2])
                        * 255.0;
                    r = (r + dr).clamp(0.0, 255.0);
                    g = (g + dg).clamp(0.0, 255.0);
                    b = (b + db).clamp(0.0, 255.0);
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
                "clarity" => apply_clarity(img, val_f64),
                "dehaze" => apply_dehaze(img, val_f64),
                "sharpness" => apply_unsharp(img, val_f64, 1.5),
                "denoise" => apply_denoise(img, val_f64),
                "vignette" => apply_vignette(img, val_f64),
                "straighten" => apply_straighten(img, val_f64),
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
        let src_path = Path::new(&path);
        if !src_path.exists() {
            return Err("File not found".into());
        }
        let (mtime, file_size) = super::thumbnails::get_file_mtime_and_size(src_path);

        let cache_dir = super::thumbnails::get_preview_cache_dir();
        let hash = {
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            hasher.update(path.as_bytes());
            hasher.update(mtime.to_le_bytes());
            hasher.update(file_size.to_le_bytes());
            hasher.update(format!("{:?}", operations).as_bytes());
            if let Some(m) = max_preview_size {
                hasher.update(m.to_string().as_bytes());
            }
            hex::encode(hasher.finalize())
        };
        let preview_file = cache_dir.join(format!("edit_{}.jpg", hash));

        if fs::metadata(&preview_file).is_ok_and(|m| m.is_file() && m.len() > 0) {
            return Ok::<String, String>(preview_file.to_string_lossy().to_string());
        }

        let mut img = get_or_decode_preview_base(&path, mtime, file_size, max_preview_size)?;
        img = apply_operations_fused(img, &operations);

        super::thumbnails::save_image_atomic(&img, &preview_file, ImageFormat::Jpeg)
            .map_err(|e| format!("Failed to save preview: {}", e))?;
        let _ = super::thumbnails::prune_dir_to_max_bytes(
            &cache_dir,
            super::thumbnails::PREVIEW_CACHE_MAX_BYTES,
        );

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

    // Apply geometry transforms (rotate, flip, straighten) BEFORE crop_rect
    let geom_ops: Vec<EditOp> = operations
        .iter()
        .filter(|op| is_geometry_op(&op.tool))
        .cloned()
        .collect();
    let pixel_ops: Vec<EditOp> = operations
        .iter()
        .filter(|op| !is_geometry_op(&op.tool))
        .cloned()
        .collect();

    if !geom_ops.is_empty() {
        img = apply_operations_fused(img, &geom_ops);
    }

    if let Some(ref rect) = crop_rect {
        let (img_w, img_h) = img.dimensions();
        if img_w > 0 && img_h > 0 && rect.width > 0 && rect.height > 0 {
            let (raw_x, raw_y, raw_w, raw_h) = match (rect.ref_width, rect.ref_height) {
                (Some(rw), Some(rh)) if rw > 0 && rh > 0 && (rw != img_w || rh != img_h) => (
                    ((rect.x as f64 * img_w as f64) / rw as f64).round() as u32,
                    ((rect.y as f64 * img_h as f64) / rh as f64).round() as u32,
                    ((rect.width as f64 * img_w as f64) / rw as f64).round() as u32,
                    ((rect.height as f64 * img_h as f64) / rh as f64).round() as u32,
                ),
                _ => (rect.x, rect.y, rect.width, rect.height),
            };
            let cx = raw_x.min(img_w.saturating_sub(1));
            let cy = raw_y.min(img_h.saturating_sub(1));
            let cw = raw_w.max(1).min(img_w - cx).max(1);
            let ch = raw_h.max(1).min(img_h - cy).max(1);
            img = img.crop(cx, cy, cw, ch);
        }
    }

    if !pixel_ops.is_empty() {
        img = apply_operations_fused(img, &pixel_ops);
    }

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

    let write_res: Result<(), String> = (|| match save_ext.as_str() {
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
            let encoder = image::codecs::avif::AvifEncoder::new_with_speed_quality(writer, 4, q);
            img.write_with_encoder(encoder).map_err(|e| e.to_string())
        }
        _ => {
            let fmt = ImageFormat::from_extension(&save_ext)
                .ok_or_else(|| format!("Unsupported output image format: '{}'", save_ext))?;
            img.save_with_format(&temp_path, fmt)
                .map_err(|e| e.to_string())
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
        let (rating, label, flag, tags) = match crate::commands::xmp::read_xmp_sidecar(path.clone())
        {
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

fn apply_clarity(img: DynamicImage, value: f64) -> DynamicImage {
    if value.abs() < 0.1 {
        return img;
    }
    let amount = (value.clamp(-100.0, 100.0)) / 100.0 * 1.25;
    let blurred = img.blur(10.0);
    let mut rgba = img.to_rgba8();
    let blurred_rgba = blurred.to_rgba8();

    rgba.par_chunks_mut(4)
        .zip(blurred_rgba.as_raw().par_chunks_exact(4))
        .for_each(|(pixel, bp)| {
            let r = pixel[0] as f64;
            let g = pixel[1] as f64;
            let b = pixel[2] as f64;
            let lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
            // Weight midtones strongest (4 * L * (1 - L)) so highlights/shadows avoid clipping
            let midtone_weight = (4.0 * lum * (1.0 - lum)).clamp(0.15, 1.0);
            let k = amount * midtone_weight;
            pixel[0] = clamp_u8(r + (r - bp[0] as f64) * k);
            pixel[1] = clamp_u8(g + (g - bp[1] as f64) * k);
            pixel[2] = clamp_u8(b + (b - bp[2] as f64) * k);
        });
    DynamicImage::ImageRgba8(rgba)
}

fn apply_dehaze(img: DynamicImage, value: f64) -> DynamicImage {
    if value.abs() < 0.1 {
        return img;
    }
    let strength = value.clamp(-100.0, 100.0) / 100.0;
    let mut rgba = img.to_rgba8();

    if strength > 0.0 {
        // Estimate global atmospheric light A from bright low-contrast pixels
        let mut airlight = [220.0f64; 3];
        let mut best_score = -1.0f64;
        for pixel in rgba.pixels().step_by(16) {
            let min_c = pixel[0].min(pixel[1]).min(pixel[2]) as f64;
            if min_c > best_score {
                best_score = min_c;
                airlight = [
                    (pixel[0] as f64).max(160.0),
                    (pixel[1] as f64).max(160.0),
                    (pixel[2] as f64).max(160.0),
                ];
            }
        }
        let omega = strength * 0.85;
        let sat_boost = 1.0 + strength * 0.15;

        rgba.par_chunks_mut(4).for_each(|pixel| {
            let r = pixel[0] as f64;
            let g = pixel[1] as f64;
            let b = pixel[2] as f64;
            let dark_norm = (r / airlight[0])
                .min(g / airlight[1])
                .min(b / airlight[2])
                .clamp(0.0, 1.0);
            let t = (1.0 - omega * dark_norm).max(0.18);
            let mut nr = ((r - airlight[0]) / t + airlight[0]).clamp(0.0, 255.0);
            let mut ng = ((g - airlight[1]) / t + airlight[1]).clamp(0.0, 255.0);
            let mut nb = ((b - airlight[2]) / t + airlight[2]).clamp(0.0, 255.0);
            let lum = 0.299 * nr + 0.587 * ng + 0.114 * nb;
            nr = (lum + (nr - lum) * sat_boost).clamp(0.0, 255.0);
            ng = (lum + (ng - lum) * sat_boost).clamp(0.0, 255.0);
            nb = (lum + (nb - lum) * sat_boost).clamp(0.0, 255.0);
            pixel[0] = nr as u8;
            pixel[1] = ng as u8;
            pixel[2] = nb as u8;
        });
    } else {
        // Negative dehaze adds smooth atmospheric haze veil
        let haze = (-strength) * 0.55;
        rgba.par_chunks_mut(4).for_each(|pixel| {
            pixel[0] = clamp_u8(pixel[0] as f64 * (1.0 - haze) + 235.0 * haze);
            pixel[1] = clamp_u8(pixel[1] as f64 * (1.0 - haze) + 238.0 * haze);
            pixel[2] = clamp_u8(pixel[2] as f64 * (1.0 - haze) + 245.0 * haze);
        });
    }

    DynamicImage::ImageRgba8(rgba)
}

fn apply_denoise(img: DynamicImage, value: f64) -> DynamicImage {
    let clamped = value.clamp(0.0, 100.0);
    if clamped < 0.1 {
        return img;
    }
    let src = img.to_rgba8();
    let (w, h) = src.dimensions();
    if w < 3 || h < 3 {
        return DynamicImage::ImageRgba8(src);
    }

    let range_sigma = 10.0 + (clamped / 100.0) * 55.0;
    let inv_two_sigma_sq = 1.0 / (2.0 * range_sigma * range_sigma);
    let blend = (clamped / 100.0).clamp(0.0, 1.0);
    let src_raw = src.as_raw();
    let width = w as usize;
    let height = h as usize;
    let mut dst = vec![0u8; src_raw.len()];

    dst.par_chunks_mut(width * 4)
        .enumerate()
        .for_each(|(y, row_out)| {
            for x in 0..width {
                let c_idx = (y * width + x) * 4;
                let cr = src_raw[c_idx] as f64;
                let cg = src_raw[c_idx + 1] as f64;
                let cb = src_raw[c_idx + 2] as f64;
                let ca = src_raw[c_idx + 3];

                let mut sum_w = 0.0f64;
                let mut sum_r = 0.0f64;
                let mut sum_g = 0.0f64;
                let mut sum_b = 0.0f64;

                let y0 = y.saturating_sub(1);
                let y1 = (y + 1).min(height - 1);
                let x0 = x.saturating_sub(1);
                let x1 = (x + 1).min(width - 1);

                for ny in y0..=y1 {
                    for nx in x0..=x1 {
                        let n_idx = (ny * width + nx) * 4;
                        let nr = src_raw[n_idx] as f64;
                        let ng = src_raw[n_idx + 1] as f64;
                        let nb = src_raw[n_idx + 2] as f64;
                        let dr = nr - cr;
                        let dg = ng - cg;
                        let db = nb - cb;
                        let dist_sq = (dr * dr + dg * dg + db * db) / 3.0;
                        let w_val = (-dist_sq * inv_two_sigma_sq).exp();
                        sum_w += w_val;
                        sum_r += nr * w_val;
                        sum_g += ng * w_val;
                        sum_b += nb * w_val;
                    }
                }

                let inv_w = if sum_w > 0.0 { 1.0 / sum_w } else { 1.0 };
                let fr = cr + (sum_r * inv_w - cr) * blend;
                let fg = cg + (sum_g * inv_w - cg) * blend;
                let fb = cb + (sum_b * inv_w - cb) * blend;

                let out_idx = x * 4;
                row_out[out_idx] = clamp_u8(fr);
                row_out[out_idx + 1] = clamp_u8(fg);
                row_out[out_idx + 2] = clamp_u8(fb);
                row_out[out_idx + 3] = ca;
            }
        });

    RgbaImage::from_raw(w, h, dst)
        .map(DynamicImage::ImageRgba8)
        .unwrap_or_else(|| DynamicImage::ImageRgba8(src))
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
    let amount = value.clamp(-100.0, 100.0) / 100.0;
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
        let x = (idx % width) as f64 + 0.5;
        let y = (idx / width) as f64 + 0.5;
        let dx = x - cx;
        let dy = y - cy;
        let r = ((dx * dx + dy * dy).sqrt() / max_dist).clamp(0.0, 1.0);
        // Smooth cosine radial falloff (0 at center, 1 at corners)
        let falloff = 0.5 * (1.0 - (std::f64::consts::PI * r).cos());
        if amount < 0.0 {
            let darken = (1.0 + amount * falloff).max(0.0);
            pixel[0] = clamp_u8(pixel[0] as f64 * darken);
            pixel[1] = clamp_u8(pixel[1] as f64 * darken);
            pixel[2] = clamp_u8(pixel[2] as f64 * darken);
        } else {
            let lighten = (amount * falloff).clamp(0.0, 1.0);
            pixel[0] = clamp_u8(pixel[0] as f64 + (255.0 - pixel[0] as f64) * lighten);
            pixel[1] = clamp_u8(pixel[1] as f64 + (255.0 - pixel[1] as f64) * lighten);
            pixel[2] = clamp_u8(pixel[2] as f64 + (255.0 - pixel[2] as f64) * lighten);
        }
    });
    DynamicImage::ImageRgba8(rgba)
}

fn apply_straighten(img: DynamicImage, degrees: f64) -> DynamicImage {
    let clamped = degrees.clamp(-45.0, 45.0);
    if clamped.abs() < 0.01 {
        return img;
    }
    let src = img.to_rgba8();
    let (w, h) = src.dimensions();
    if w < 2 || h < 2 {
        return DynamicImage::ImageRgba8(src);
    }

    let theta = clamped.to_radians();
    let cos_t = theta.cos();
    let sin_t = theta.sin();
    let abs_cos = cos_t.abs();
    let abs_sin = sin_t.abs();

    let wf = w as f64;
    let hf = h as f64;
    // Inscribed scale factor so rotated image fills frame cleanly without black triangles
    let k1 = wf / (wf * abs_cos + hf * abs_sin);
    let k2 = hf / (wf * abs_sin + hf * abs_cos);
    let scale = k1.min(k2).clamp(0.1, 1.0);

    let cx = (wf - 1.0) * 0.5;
    let cy = (hf - 1.0) * 0.5;
    let width = w as usize;
    let height = h as usize;
    let src_raw = src.as_raw();
    let mut dst = vec![0u8; src_raw.len()];

    dst.par_chunks_mut(width * 4)
        .enumerate()
        .for_each(|(y, row_out)| {
            let dy = (y as f64 - cy) * scale;
            for x in 0..width {
                let dx = (x as f64 - cx) * scale;
                // Inverse rotation mapping destination -> source
                let sx = (cx + dx * cos_t + dy * sin_t).clamp(0.0, (width - 1) as f64);
                let sy = (cy - dx * sin_t + dy * cos_t).clamp(0.0, (height - 1) as f64);

                let x0 = sx.floor() as usize;
                let y0 = sy.floor() as usize;
                let x1 = (x0 + 1).min(width - 1);
                let y1 = (y0 + 1).min(height - 1);
                let fx = sx - x0 as f64;
                let fy = sy - y0 as f64;

                let i00 = (y0 * width + x0) * 4;
                let i10 = (y0 * width + x1) * 4;
                let i01 = (y1 * width + x0) * 4;
                let i11 = (y1 * width + x1) * 4;

                let out_idx = x * 4;
                for c in 0..4 {
                    let v00 = src_raw[i00 + c] as f64;
                    let v10 = src_raw[i10 + c] as f64;
                    let v01 = src_raw[i01 + c] as f64;
                    let v11 = src_raw[i11 + c] as f64;
                    let top = v00 + (v10 - v00) * fx;
                    let bot = v01 + (v11 - v01) * fx;
                    row_out[out_idx + c] = clamp_u8((top + (bot - top) * fy).round());
                }
            }
        });

    RgbaImage::from_raw(w, h, dst)
        .map(DynamicImage::ImageRgba8)
        .unwrap_or_else(|| DynamicImage::ImageRgba8(src))
}

fn rotate_image(img: DynamicImage, degrees: f64) -> DynamicImage {
    let norm = degrees.rem_euclid(360.0);
    if (norm - 90.0).abs() < 1e-3 {
        img.rotate90()
    } else if (norm - 180.0).abs() < 1e-3 {
        img.rotate180()
    } else if (norm - 270.0).abs() < 1e-3 {
        img.rotate270()
    } else if norm.abs() < 1e-3 || (norm - 360.0).abs() < 1e-3 {
        img
    } else {
        let signed = if norm > 180.0 { norm - 360.0 } else { norm };
        apply_straighten(img, signed)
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
    let (img_w, img_h) = img.dimensions();
    let cx = x.min(img_w.saturating_sub(1));
    let cy = y.min(img_h.saturating_sub(1));
    let cw = width.min(img_w.saturating_sub(cx)).max(1);
    let ch = height.min(img_h.saturating_sub(cy)).max(1);
    let cropped = img.crop(cx, cy, cw, ch);

    let cache_dir = super::thumbnails::get_preview_cache_dir();

    let hash = {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(path.as_bytes());
        hasher.update(format!("crop_{}_{}_{}_{}", cx, cy, cw, ch).as_bytes());
        hex::encode(hasher.finalize())
    };
    let preview_file = cache_dir.join(format!("crop_{}.jpg", hash));

    super::thumbnails::save_image_atomic(&cropped, &preview_file, ImageFormat::Jpeg)
        .map_err(|e| format!("Failed to save cropped preview: {}", e))?;
    let _ = super::thumbnails::prune_dir_to_max_bytes(
        &cache_dir,
        super::thumbnails::PREVIEW_CACHE_MAX_BYTES,
    );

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

/// Save non-destructive develop settings JSON to SQLite and XMP sidecar
pub fn save_develop_settings(path: String, settings_json: String) -> Result<bool, String> {
    if !settings_json.trim().is_empty() {
        serde_json::from_str::<serde_json::Value>(&settings_json)
            .map_err(|e| format!("Invalid develop settings JSON: {}", e))?;
    }

    let db_updated = crate::db::save_develop_settings_db(&path, &settings_json)
        .map_err(|e| format!("Database error: {}", e))?;

    if Path::new(&path).parent().is_some_and(|p| p.exists()) {
        crate::commands::xmp::write_xmp_develop_settings(&path, &settings_json)?;
        return Ok(true);
    }

    Ok(db_updated)
}

#[tauri::command(rename = "save_develop_settings")]
pub async fn save_develop_settings_cmd(
    path: String,
    settings_json: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || save_develop_settings(path, settings_json))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

/// Retrieve non-destructive develop settings JSON (SQLite first, XMP fallback)
pub fn get_develop_settings(path: String) -> Result<String, String> {
    if let Ok(Some(settings)) = crate::db::get_develop_settings_db(&path) {
        if !settings.is_empty() {
            return Ok(settings);
        }
    }
    if let Ok(Some(xmp)) = crate::commands::xmp::read_xmp_sidecar(path) {
        if !xmp.develop_settings.is_empty() {
            return Ok(xmp.develop_settings);
        }
    }
    Ok(String::new())
}

#[tauri::command(rename = "get_develop_settings")]
pub async fn get_develop_settings_cmd(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || get_develop_settings(path))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

/// Batch apply non-destructive develop settings JSON across multiple images
pub fn batch_apply_develop_settings(
    paths: Vec<String>,
    settings_json: String,
) -> Result<usize, String> {
    if paths.is_empty() {
        return Ok(0);
    }
    if !settings_json.trim().is_empty() {
        serde_json::from_str::<serde_json::Value>(&settings_json)
            .map_err(|e| format!("Invalid develop settings JSON: {}", e))?;
    }

    let db_updated = crate::db::batch_save_develop_settings_db(&paths, &settings_json)
        .map_err(|e| format!("Database error: {}", e))?;

    let xmp_updated: usize = paths
        .par_iter()
        .filter(|p| {
            Path::new(p.as_str())
                .parent()
                .is_some_and(|dir| dir.exists())
        })
        .filter(|p| crate::commands::xmp::write_xmp_develop_settings(p, &settings_json).is_ok())
        .count();

    Ok(xmp_updated.max(db_updated))
}

#[tauri::command(rename = "batch_apply_develop_settings")]
pub async fn batch_apply_develop_settings_cmd(
    paths: Vec<String>,
    settings_json: String,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || batch_apply_develop_settings(paths, settings_json))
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

        let img =
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(8, 8, image::Rgba([128, 64, 32, 255])));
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

    #[test]
    fn test_save_edited_rotates_before_crop_and_runs_new_develop_ops() {
        let temp_dir =
            std::env::temp_dir().join(format!("editor_pro_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).unwrap();
        let src_png = temp_dir.join("rect.png");
        let out_png = temp_dir.join("rect_out.png");

        // 20x10 non-square image; rotating 90 deg makes it 10x20, then cropping 10x20 must preserve 10x20
        let img = DynamicImage::ImageRgba8(RgbaImage::from_pixel(
            20,
            10,
            image::Rgba([140, 90, 50, 255]),
        ));
        img.save_with_format(&src_png, ImageFormat::Png).unwrap();

        let ops = vec![
            EditOp {
                tool: "rotate".to_string(),
                value: serde_json::json!(90),
            },
            EditOp {
                tool: "straighten".to_string(),
                value: serde_json::json!(5.0),
            },
            EditOp {
                tool: "clarity".to_string(),
                value: serde_json::json!(25),
            },
            EditOp {
                tool: "dehaze".to_string(),
                value: serde_json::json!(20),
            },
            EditOp {
                tool: "vignette".to_string(),
                value: serde_json::json!(-30),
            },
            EditOp {
                tool: "denoise".to_string(),
                value: serde_json::json!(15),
            },
            EditOp {
                tool: "hsl".to_string(),
                value: serde_json::json!({
                    "h": [10, 0, 0, 0, 0, 0, 0, 0],
                    "s": [20, 0, 0, 0, 0, 0, 0, 0],
                    "l": [5, 0, 0, 0, 0, 0, 0, 0]
                }),
            },
            EditOp {
                tool: "color_grade".to_string(),
                value: serde_json::json!({
                    "shadows_h": 210, "shadows_s": 25,
                    "midtones_h": 0, "midtones_s": 0,
                    "highlights_h": 40, "highlights_s": 20,
                    "balance": 0
                }),
            },
            EditOp {
                tool: "tone_curve".to_string(),
                value: serde_json::json!({
                    "rgb": [[0, 0], [128, 145], [255, 255]]
                }),
            },
        ];

        let crop = CropRect {
            x: 0,
            y: 0,
            width: 10,
            height: 20,
            ref_width: None,
            ref_height: None,
        };

        let saved = save_edited_core(
            src_png.to_string_lossy().to_string(),
            Some(crop),
            ops,
            Some(out_png.to_string_lossy().to_string()),
            None,
        )
        .expect("Rotate-before-crop and develop ops must succeed");

        assert_eq!(saved, out_png.to_string_lossy());
        let decoded = image::open(&out_png).unwrap();
        assert_eq!(decoded.dimensions(), (10, 20));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_develop_settings_persistence_and_batch_apply() {
        let temp_dir = std::env::temp_dir().join(format!("dev_persist_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).unwrap();
        let img1 = temp_dir.join("a.jpg");
        let img2 = temp_dir.join("b.jpg");
        fs::write(&img1, b"jpg1").unwrap();
        fs::write(&img2, b"jpg2").unwrap();

        let p1 = img1.to_string_lossy().to_string();
        let p2 = img2.to_string_lossy().to_string();
        let settings = r#"{"exposure":25,"contrast":10,"vignette":-20}"#.to_string();

        assert!(save_develop_settings(p1.clone(), settings.clone()).unwrap());
        assert_eq!(get_develop_settings(p1.clone()).unwrap(), settings);

        let batch_settings = r#"{"exposure":40,"clarity":30}"#.to_string();
        let applied =
            batch_apply_develop_settings(vec![p1.clone(), p2.clone()], batch_settings.clone())
                .unwrap();
        assert_eq!(applied, 2);
        assert_eq!(get_develop_settings(p2).unwrap(), batch_settings);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_save_edited_scales_preview_crop_rect_to_full_res() {
        let temp_dir = std::env::temp_dir().join(format!("crop_scale_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).unwrap();
        let src_png = temp_dir.join("full.png");
        let out_png = temp_dir.join("cropped.png");

        // Full-res 400x300, preview ref 200x150 (2x scale)
        let mut rgba = RgbaImage::from_pixel(400, 300, image::Rgba([10, 20, 30, 255]));
        // Paint target crop region [50..250, 50..200] distinct green
        for y in 50..200 {
            for x in 50..250 {
                rgba.put_pixel(x, y, image::Rgba([0, 220, 0, 255]));
            }
        }
        DynamicImage::ImageRgba8(rgba)
            .save_with_format(&src_png, ImageFormat::Png)
            .unwrap();

        let crop = CropRect {
            x: 25,
            y: 25,
            width: 100,
            height: 75,
            ref_width: Some(200),
            ref_height: Some(150),
        };

        save_edited_core(
            src_png.to_string_lossy().to_string(),
            Some(crop),
            vec![],
            Some(out_png.to_string_lossy().to_string()),
            None,
        )
        .expect("Scaled preview->full-res crop must succeed");

        let decoded = image::open(&out_png).unwrap();
        assert_eq!(decoded.dimensions(), (200, 150));
        assert_eq!(decoded.get_pixel(0, 0), image::Rgba([0, 220, 0, 255]));

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
