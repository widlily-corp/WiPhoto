use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug)]
struct JpegStreamInfo {
    start: usize,
    length: usize,
    width: u32,
    height: u32,
}

impl JpegStreamInfo {
    fn pixel_count(&self) -> u64 {
        self.width as u64 * self.height as u64
    }
}

/// Fast path: try EXIF JPEGInterchangeFormat offset/length first without reading whole RAW file,
/// then fall back to scanning embedded JPEG streams.
pub fn extract_embedded_jpeg_fast(path: &Path) -> Option<Vec<u8>> {
    if let Ok(file) = File::open(path) {
        let mut bufreader = BufReader::new(file);
        let exif_reader = exif::Reader::new();
        if let Ok(exif_data) = exif_reader.read_from_container(&mut bufreader) {
            if let (Some(thumb_offset), Some(thumb_length)) = (
                exif_data.get_field(exif::Tag::JPEGInterchangeFormat, exif::In::THUMBNAIL),
                exif_data.get_field(exif::Tag::JPEGInterchangeFormatLength, exif::In::THUMBNAIL),
            ) {
                if let (Some(offset), Some(length)) = (
                    thumb_offset.value.get_uint(0),
                    thumb_length.value.get_uint(0),
                ) {
                    if (128..=64 * 1024 * 1024).contains(&length) {
                        let mut file2 = bufreader.into_inner();
                        if file2.seek(SeekFrom::Start(offset as u64)).is_ok() {
                            let mut buf = vec![0u8; length as usize];
                            if file2.read_exact(&mut buf).is_ok()
                                && buf.len() >= 3
                                && buf[0] == 0xFF
                                && buf[1] == 0xD8
                            {
                                return Some(buf);
                            }
                        }
                    }
                }
            }
        }
    }
    extract_embedded_jpeg(path)
}

/// Extract the largest embedded JPEG stream from a RAW file (ARW, CR2, NEF, DNG, etc.)
pub fn extract_embedded_jpeg(path: &Path) -> Option<Vec<u8>> {
    let mut file = File::open(path).ok()?;
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
    // Guard against absurdly huge non-RAW files (> 512 MB)
    if !(4..=512 * 1024 * 1024).contains(&file_len) && file_len != 0 {
        return None;
    }

    let mut data = Vec::with_capacity(file_len as usize);
    file.read_to_end(&mut data).ok()?;

    if data.len() < 4 {
        return None;
    }

    let candidates = scan_all_jpeg_streams(&data);
    if candidates.is_empty() {
        return fallback_scan_raw(&data);
    }

    let best = candidates.iter().max_by(|a, b| {
        let pixels_cmp = a.pixel_count().cmp(&b.pixel_count());
        if pixels_cmp != std::cmp::Ordering::Equal {
            pixels_cmp
        } else {
            a.length.cmp(&b.length)
        }
    })?;

    Some(data[best.start..best.start + best.length].to_vec())
}

fn scan_all_jpeg_streams(data: &[u8]) -> Vec<JpegStreamInfo> {
    let mut streams = Vec::new();
    let mut idx = 0;

    while idx + 3 < data.len() {
        let Some(rel) = memchr::memchr(0xFF, &data[idx..data.len() - 3]) else {
            break;
        };
        idx += rel;
        if data[idx + 1] == 0xD8 && data[idx + 2] == 0xFF {
            if let Some(info) = parse_jpeg_stream(data, idx) {
                if info.length >= 1024 {
                    idx += info.length;
                    streams.push(info);
                    continue;
                }
            }
        }
        idx += 1;
    }

    streams
}

fn parse_jpeg_stream(data: &[u8], start_idx: usize) -> Option<JpegStreamInfo> {
    let mut pos = start_idx + 2;
    let mut width = 0u32;
    let mut height = 0u32;

    while pos + 1 < data.len() {
        while pos < data.len() && data[pos] == 0xFF {
            pos += 1;
        }
        if pos >= data.len() {
            return None;
        }

        let marker = data[pos];
        pos += 1;

        match marker {
            0xD9 => {
                let length = pos - start_idx;
                return Some(JpegStreamInfo {
                    start: start_idx,
                    length,
                    width,
                    height,
                });
            }
            0xD8 | 0x00 | 0xD0..=0xD7 => continue,
            0xDA => {
                if pos + 2 > data.len() {
                    return None;
                }
                let sos_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
                if sos_len < 2 || pos + sos_len > data.len() {
                    return None;
                }
                pos += sos_len;

                while pos + 1 < data.len() {
                    if data[pos] == 0xFF {
                        let next = data[pos + 1];
                        if next == 0xD9 {
                            pos += 2;
                            let length = pos - start_idx;
                            return Some(JpegStreamInfo {
                                start: start_idx,
                                length,
                                width,
                                height,
                            });
                        } else if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                            pos += 2;
                        } else {
                            pos += 1;
                        }
                    } else {
                        pos += 1;
                    }
                }
                return None;
            }
            _ => {
                if pos + 2 > data.len() {
                    return None;
                }
                let seg_len = u16::from_be_bytes([data[pos], data[pos + 1]]) as usize;
                if seg_len < 2 || pos + seg_len > data.len() {
                    return None;
                }

                if (0xC0..=0xC3).contains(&marker) && seg_len >= 7 {
                    let h = u16::from_be_bytes([data[pos + 3], data[pos + 4]]) as u32;
                    let w = u16::from_be_bytes([data[pos + 5], data[pos + 6]]) as u32;
                    height = h;
                    width = w;
                }

                pos += seg_len;
            }
        }
    }

    None
}

fn fallback_scan_raw(data: &[u8]) -> Option<Vec<u8>> {
    if data.len() < 5 {
        return None;
    }

    // Find first SOI (0xFF 0xD8 0xFF) in O(N) using memchr
    let mut pos = 0;
    let mut first_soi = None;
    while pos + 3 < data.len() {
        let Some(rel) = memchr::memchr(0xFF, &data[pos..data.len() - 3]) else {
            break;
        };
        let idx = pos + rel;
        if data[idx + 1] == 0xD8 && data[idx + 2] == 0xFF {
            first_soi = Some(idx);
            break;
        }
        pos = idx + 1;
    }

    let start = first_soi?;

    // Find last EOI (0xFF 0xD9) after start in O(N) using reverse memchr
    let mut end_pos = data.len();
    let mut last_eoi = None;
    while end_pos > start + 4 {
        let Some(rel) = memchr::memrchr(0xFF, &data[start + 3..end_pos - 1]) else {
            break;
        };
        let idx = start + 3 + rel;
        if data[idx + 1] == 0xD9 {
            last_eoi = Some(idx + 2);
            break;
        }
        end_pos = idx + 1;
    }

    let end = last_eoi?;
    if end.saturating_sub(start) >= 100 {
        Some(data[start..end].to_vec())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn test_extract_embedded_jpeg_success() {
        // Arrange
        let dir = std::env::temp_dir();
        let file_path = dir.join("mock_raw_photo.NEF");

        let mut mock_data = vec![0u8; 5000];
        // SOI marker at offset 1000
        mock_data[1000] = 0xFF;
        mock_data[1001] = 0xD8;
        mock_data[1002] = 0xFF;
        // EOI marker at offset 3000
        mock_data[3000] = 0xFF;
        mock_data[3001] = 0xD9;

        {
            let mut file = File::create(&file_path).unwrap();
            file.write_all(&mock_data).unwrap();
        }

        // Act
        let extracted = extract_embedded_jpeg(&file_path);

        // Cleanup
        let _ = std::fs::remove_file(&file_path);

        // Assert
        assert!(extracted.is_some());
        let jpeg = extracted.unwrap();
        assert_eq!(jpeg.len(), 2002); // 3000 + 2 - 1000 = 2002
        assert_eq!(jpeg[0], 0xFF);
        assert_eq!(jpeg[1], 0xD8);
        assert_eq!(jpeg[2], 0xFF);
        assert_eq!(jpeg[2000], 0xFF);
        assert_eq!(jpeg[2001], 0xD9);
    }
}
