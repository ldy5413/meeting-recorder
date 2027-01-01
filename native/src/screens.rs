use image::{ImageBuffer, Rgb, RgbImage, Rgba, codecs::jpeg::JpegEncoder, imageops};
use serde::Deserialize;
use serde_json::Value;
use windows::{
    Win32::{
        Foundation::{LPARAM, RECT},
        Graphics::Gdi::*,
        UI::HiDpi::{
            DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            SetThreadDpiAwarenessContext,
        },
    },
    core::{BOOL, Owned},
};

pub struct Screen {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub jpeg: Vec<u8>,
}

#[derive(Deserialize)]
struct Display {
    id: String,
    name: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Region {
    display_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

pub const MAPPING_ERROR: &str = "Screen mapping unavailable or changed";
pub const PRIVACY_ERROR: &str = "Invalid or unmapped screen redaction";
const CAPTURE_ERROR: &str = "Screen capture failed";

pub fn bounds() -> Result<Value, String> {
    let _dpi = DpiContext::enter()?;
    let rects = monitors()?
        .into_iter()
        .map(|(_, r)| {
            serde_json::json!({
                "x": r.left, "y": r.top, "width": r.right - r.left, "height": r.bottom - r.top
            })
        })
        .collect();
    Ok(Value::Array(rects))
}

/// The caller joins DesktopCapturerSource.id/name to physical-pixel bounds via
/// source.display_id. Neither monitor enumeration order nor device names are IDs.
pub fn capture(displays: &Value, regions: &Value) -> Result<Vec<Screen>, String> {
    if cfg!(test) {
        return Err("Screen capture disabled in tests".into());
    }
    let displays = Vec::<Display>::deserialize(displays).map_err(|_| MAPPING_ERROR)?;
    let regions = Vec::<Region>::deserialize(regions).map_err(|_| PRIVACY_ERROR)?;
    validate_regions(&displays, &regions)?;

    let _dpi = DpiContext::enter()?;
    let desktop = Desktop {
        dc: unsafe { GetDC(None) },
    };
    if desktop.dc.is_invalid() {
        return Err(CAPTURE_ERROR.into());
    }
    let before = monitors()?;
    validate_mapping(&displays, &before)?;
    let mut screens = Vec::with_capacity(displays.len());
    for display in displays {
        let image = snapshot(desktop.dc, &display, &regions)?;
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 82)
            .encode_image(&image)
            .map_err(|_| "Screen JPEG encoding failed")?;
        screens.push(Screen {
            id: display.id,
            name: display.name,
            width: image.width(),
            height: image.height(),
            jpeg,
        });
    }
    let after = monitors()?;
    if before.len() != after.len() || before.iter().any(|monitor| !after.contains(monitor)) {
        return Err(MAPPING_ERROR.into());
    }
    Ok(screens)
}

fn validate_regions(displays: &[Display], regions: &[Region]) -> Result<(), String> {
    if regions.len() > 100
        || regions.iter().any(|r| {
            !displays.iter().any(|d| d.id == r.display_id)
                || !(0.0..=1.0).contains(&r.x)
                || !(0.0..=1.0).contains(&r.y)
                || !(r.width > 0.0 && r.width <= 1.0 && r.height > 0.0 && r.height <= 1.0)
        })
    {
        return Err(PRIVACY_ERROR.into());
    }
    Ok(())
}

fn validate_mapping(displays: &[Display], monitors: &[(HMONITOR, RECT)]) -> Result<(), String> {
    if displays.is_empty() || displays.len() != monitors.len() {
        return Err(MAPPING_ERROR.into());
    }
    for (i, d) in displays.iter().enumerate() {
        let right = d.x.checked_add(d.width).ok_or(MAPPING_ERROR)?;
        let bottom = d.y.checked_add(d.height).ok_or(MAPPING_ERROR)?;
        let bounds = RECT {
            left: d.x,
            top: d.y,
            right,
            bottom,
        };
        if d.id.is_empty()
            || d.id.encode_utf16().count() > 300
            || d.width <= 0
            || d.height <= 0
            || i64::from(d.width) * i64::from(d.height) > 64 * 1024 * 1024
            || !monitors.iter().any(|(_, rect)| *rect == bounds)
        {
            return Err(MAPPING_ERROR.into());
        }
        // Overlap could expose a masked area through another display's image.
        for other in &displays[..i] {
            if other.id == d.id
                || (other.x < right
                    && d.x < other.x + other.width
                    && other.y < bottom
                    && d.y < other.y + other.height)
            {
                return Err(MAPPING_ERROR.into());
            }
        }
    }
    Ok(())
}

fn monitors() -> Result<Vec<(HMONITOR, RECT)>, String> {
    unsafe extern "system" fn collect(
        handle: HMONITOR,
        _: HDC,
        rect: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        // EnumDisplayMonitors invokes this synchronously with a valid rectangle.
        unsafe { (*(data.0 as *mut Vec<(HMONITOR, RECT)>)).push((handle, *rect)) };
        BOOL(1)
    }
    let mut result = Vec::new();
    let data = LPARAM((&raw mut result) as isize);
    if !unsafe { EnumDisplayMonitors(None, None, Some(collect), data) }.as_bool() {
        return Err(MAPPING_ERROR.into());
    }
    Ok(result)
}

struct DpiContext(DPI_AWARENESS_CONTEXT);

impl DpiContext {
    fn enter() -> Result<Self, String> {
        let previous =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        // -1 (DPI_AWARENESS_CONTEXT_UNAWARE) is a valid previous context.
        if previous.0.is_null() {
            return Err(CAPTURE_ERROR.into());
        }
        Ok(Self(previous))
    }
}

impl Drop for DpiContext {
    fn drop(&mut self) {
        unsafe {
            let _ = SetThreadDpiAwarenessContext(self.0);
        }
    }
}

struct Desktop {
    dc: HDC,
}

impl Drop for Desktop {
    fn drop(&mut self) {
        if !self.dc.is_invalid() {
            unsafe {
                let _ = ReleaseDC(None, self.dc);
            }
        }
    }
}

fn snapshot(dc: HDC, d: &Display, regions: &[Region]) -> Result<RgbImage, String> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: d.width,
            biHeight: -d.height, // Top-down BGRX, four bytes per pixel, no row padding.
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bitmap = unsafe {
        Owned::new(
            CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)
                .map_err(|_| CAPTURE_ERROR)?,
        )
    };
    if bits.is_null() {
        return Err(CAPTURE_ERROR.into());
    }
    unsafe {
        let memory = CreateCompatibleDC(Some(dc));
        if memory.is_invalid() {
            return Err(CAPTURE_ERROR.into());
        }
        let old = SelectObject(memory, (*bitmap).into());
        let copied = !old.is_invalid()
            && BitBlt(
                memory,
                0,
                0,
                d.width,
                d.height,
                Some(dc),
                d.x,
                d.y,
                SRCCOPY | CAPTUREBLT,
            )
            .is_ok()
            && GdiFlush().as_bool();
        if !old.is_invalid() {
            let _ = SelectObject(memory, old);
        }
        let _ = DeleteDC(memory);
        if !copied {
            return Err(CAPTURE_ERROR.into());
        }
    }
    // The bounded DIB remains owned until processing finishes; GDI has flushed
    // and the bitmap is no longer selected into a DC.
    let len = d.width as usize * d.height as usize * 4;
    let pixels = unsafe { std::slice::from_raw_parts_mut(bits.cast::<u8>(), len) };
    thumbnail(pixels, d, regions)
}

fn thumbnail(pixels: &mut [u8], d: &Display, regions: &[Region]) -> Result<RgbImage, String> {
    let (w, h) = (d.width as u32, d.height as u32);
    let scale = (1600.0 / w as f64).min(900.0 / h as f64).min(1.0);
    let width = (w as f64 * scale).round().max(1.0) as u32;
    let height = (h as f64 * scale).round().max(1.0) as u32;
    // Mask before downsampling so protected pixels cannot bleed into neighbors,
    // then enforce the exact Electron floor/ceil coverage on the thumbnail.
    redact(pixels, w, h, &d.id, regions);
    let mut small;
    let bgrx = if (width, height) != (w, h) {
        let raw = ImageBuffer::<Rgba<u8>, _>::from_raw(w, h, &*pixels).ok_or(CAPTURE_ERROR)?;
        small = imageops::thumbnail(&raw, width, height);
        redact(&mut small, width, height, &d.id, regions);
        small.as_raw().as_slice()
    } else {
        &*pixels
    };
    Ok(RgbImage::from_fn(width, height, |x, y| {
        let i = ((y * width + x) * 4) as usize;
        Rgb([bgrx[i + 2], bgrx[i + 1], bgrx[i]])
    }))
}

fn redact(pixels: &mut [u8], width: u32, height: u32, id: &str, regions: &[Region]) {
    let (w, h) = (width as f64, height as f64);
    for r in regions.iter().filter(|r| r.display_id == id) {
        let left = (r.x * w).floor() as usize;
        let top = (r.y * h).floor() as usize;
        let right = ((r.x + r.width) * w).ceil().min(w) as usize;
        let bottom = ((r.y + r.height) * h).ceil().min(h) as usize;
        for y in top..bottom {
            let row = y * width as usize;
            pixels[(row + left) * 4..(row + right) * 4].fill(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn matches_physical_bounds_not_monitor_order_and_rejects_ambiguous_ids() {
        let mut displays = Vec::<Display>::deserialize(json!([
            {"id":"screen:1:0", "name":"Left", "x":-4, "y":0, "width":4, "height":2},
            {"id":"screen:0:0", "name":"Main", "x":0, "y":0, "width":2, "height":4}
        ]))
        .unwrap();
        let monitors = [
            (
                HMONITOR::default(),
                RECT {
                    left: 0,
                    top: 0,
                    right: 2,
                    bottom: 4,
                },
            ),
            (
                HMONITOR::default(),
                RECT {
                    left: -4,
                    top: 0,
                    right: 0,
                    bottom: 2,
                },
            ),
        ];
        assert!(validate_mapping(&displays, &monitors).is_ok());
        displays[0].x = 0;
        assert!(validate_mapping(&displays, &monitors).is_err());
        displays[0].x = -4;
        let mut overlapping = monitors;
        overlapping[1].1.right = 1;
        displays[0].width = 5;
        assert!(validate_mapping(&displays, &overlapping).is_err());
        displays[0].width = 4;
        displays[0].id = displays[1].id.clone();
        assert!(validate_mapping(&displays, &monitors).is_err());
    }

    #[test]
    fn redacts_only_matching_screen_with_outward_rounding_and_clipping() {
        let d = Display::deserialize(
            json!({"id":"A", "name":"A", "x":0, "y":0, "width":4, "height":2}),
        )
        .unwrap();
        let mut regions = Vec::<Region>::deserialize(json!([
            {"displayId":"A", "x":0.49, "y":0.6, "width":0.1, "height":1},
            {"displayId":"B", "x":0, "y":0, "width":1, "height":1}
        ]))
        .unwrap();
        assert!(validate_regions(std::slice::from_ref(&d), &regions).is_err());
        let mut pixels = [1, 2, 3, 0].repeat(8);
        let image = thumbnail(&mut pixels, &d, &regions).unwrap();
        for (x, y, pixel) in image.enumerate_pixels() {
            let masked = y == 1 && (1..=2).contains(&x);
            assert_eq!(pixel.0, if masked { [0; 3] } else { [3, 2, 1] });
        }
        regions.pop();
        regions[0].width = 0.0;
        assert!(validate_regions(&[d], &regions).is_err());
    }

    #[test]
    fn masks_before_and_after_scaling() {
        let d = Display::deserialize(
            json!({"id":"A", "name":"A", "x":0, "y":0, "width":3200, "height":2}),
        )
        .unwrap();
        let regions = Vec::<Region>::deserialize(json!([
            {"displayId":"A", "x":0, "y":0, "width":0.0001, "height":1}
        ]))
        .unwrap();
        let mut pixels = vec![255; 3200 * 2 * 4];
        let image = thumbnail(&mut pixels, &d, &regions).unwrap();
        assert_eq!(image.dimensions(), (1600, 1));
        assert_eq!(&pixels[..4], &[0; 4]);
        assert_eq!(image[(0, 0)].0, [0; 3]);
        assert_eq!(image[(1, 0)].0, [255; 3]);
    }
}
