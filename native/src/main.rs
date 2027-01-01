mod audio;
mod probes;
mod screens;
mod wasapi;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};

fn request(req: Value) -> Result<Value, String> {
    match req["op"].as_str() {
        Some("foreground") => Ok(probes::foreground()),
        Some("calls") => Ok(probes::calls()),
        Some("monitors") => screens::bounds(),
        Some("screens") => {
            let frames = screens::capture(&req["displays"], &req["regions"])?;
            Ok(Value::Array(
                frames
                    .into_iter()
                    .map(|s| {
                        json!({
                            "id":s.id, "name":s.name, "width":s.width, "height":s.height,
                            "jpeg":STANDARD.encode(s.jpeg)
                        })
                    })
                    .collect(),
            ))
        }
        _ => Err("unknown operation".into()),
    }
}

fn run() -> Result<(), String> {
    match std::env::args().nth(1).as_deref() {
        Some("--ambient") => audio::run(true, false),
        Some("--meeting") => audio::run(false, false),
        Some("--test-ambient") => audio::run(true, true),
        Some("--test-meeting") => audio::run(false, true),
        Some("--probe") => {
            for line in io::stdin().lock().lines() {
                let req: Value = serde_json::from_str(&line.map_err(|_| "pipe")?)
                    .map_err(|_| "invalid request")?;
                let result = match request(req) {
                    Ok(value) => json!({"value":value}),
                    Err(error) => json!({"error": match error.as_str() {
                        screens::MAPPING_ERROR => "mapping",
                        screens::PRIVACY_ERROR => "redaction",
                        _ => "capture",
                    }}),
                };
                writeln!(io::stdout().lock(), "{result}").map_err(|_| "pipe")?;
            }
            Ok(())
        }
        _ => Err("invalid mode".into()),
    }
}

fn main() -> std::process::ExitCode {
    // SAFETY: one MTA initialization on the entry thread; all COM objects drop before uninitializing.
    unsafe {
        if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
            return std::process::ExitCode::FAILURE;
        }
    }
    let result = run();
    unsafe { CoUninitialize() };
    // Only fixed codes cross the process boundary, never COM details or device IDs.
    std::process::ExitCode::from(exit_code(result.err().as_deref()))
}

fn exit_code(error: Option<&str>) -> u8 {
    match error {
        None => 0,
        Some("WASAPI default endpoint changed") => 10,
        Some("WASAPI microphone read") => 11,
        Some("WASAPI loopback read") => 12,
        Some("capture clock overrun") => 13,
        Some("capture pipe overrun" | "stop pipe") => 14,
        Some("microphone stalled") => 17,
        Some("invalid device timestamp") => 18,
        Some(e) if e.starts_with("WASAPI microphone") => 19,
        Some(e) if e.starts_with("WASAPI loopback") => 20,
        Some(e) if e.starts_with("WASAPI default ") => 15,
        Some(e) if e.starts_with("WASAPI ") => 16,
        Some(_) => 1,
    }
}

#[test]
fn distinguish_missing_inputs_from_stream_read_failures() {
    assert_eq!(exit_code(Some("WASAPI microphone: not found")), 19);
    assert_eq!(exit_code(Some("WASAPI loopback start: unavailable")), 20);
    assert_eq!(exit_code(Some("WASAPI microphone read")), 11);
    assert_eq!(exit_code(Some("WASAPI loopback read")), 12);
}
