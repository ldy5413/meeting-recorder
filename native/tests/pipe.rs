//! Exercise the release protocol without hardware, window or microphone access.
use std::{
    io::{Read, Write},
    process::{Command, Stdio},
};

#[test]
fn slow_consumer_drains_contiguous_audio() {
    for mode in ["--test-ambient", "--test-meeting"] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_meeting-capture"))
            .arg(mode)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut output = child.stdout.take().unwrap();
        let mut ready = [0];
        output.read_exact(&mut ready).unwrap();
        assert_eq!(ready, [1]);
        std::thread::sleep(std::time::Duration::from_secs(3));
        assert_eq!(child.try_wait().unwrap(), None);
        writeln!(child.stdin.take().unwrap(), "stop").unwrap();
        let mut data = Vec::new();
        output.read_to_end(&mut data).unwrap();
        assert!(child.wait().unwrap().success());
        let mut total = 0;
        let mut next = None;
        let mut rest = data.as_slice();
        while !rest.is_empty() {
            let samples = u32::from_le_bytes(rest[1..5].try_into().unwrap()) as usize;
            let end = 5 + samples * if mode == "--test-ambient" { 2 } else { 6 };
            let time = u64::from_le_bytes(rest[end..end + 8].try_into().unwrap());
            if let Some(expected) = next {
                assert_eq!(time, expected);
            }
            next = Some(time + samples as u64 * 10_000_000 / 48_000);
            total += samples;
            rest = &rest[end + 8..];
        }
        assert!(total >= 3 * 48_000);
    }
}

#[test]
fn stalled_consumer_has_a_bounded_backlog() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_meeting-capture"))
        .arg("--test-meeting")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = [0];
    child
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut ready)
        .unwrap();
    for _ in 0..80 {
        if let Some(status) = child.try_wait().unwrap() {
            assert_eq!(status.code(), Some(14));
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    child.kill().unwrap();
    child.wait().unwrap();
    panic!("stalled audio was not bounded");
}

#[test]
fn synthetic_frames_and_parent_disconnect() {
    for (mode, expected) in [
        ("--test-ambient", &[500_i16][..]),
        ("--test-meeting", &[1200, -200, 1000][..]),
    ] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_meeting-capture"))
            .arg(mode)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut output = child.stdout.take().unwrap();
        let mut header = [0; 6];
        output.read_exact(&mut header).unwrap();
        assert_eq!(header[0], 1);
        assert!(matches!(header[1], 2 | 3));
        assert_eq!(u32::from_le_bytes(header[2..].try_into().unwrap()), 4800);
        let mut track = vec![0; 9600];
        for sample in expected {
            output.read_exact(&mut track).unwrap();
            assert!(
                track
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .all(|&v| i16::from_le_bytes(v) == *sample)
            );
        }
        let mut timestamp = [0; 8];
        output.read_exact(&mut timestamp).unwrap();
        assert!(u64::from_le_bytes(timestamp) > 0);
        let mut control = child.stdin.take().unwrap();
        let graceful = mode == "--test-ambient";
        if graceful {
            writeln!(control, "stop").unwrap();
        }
        drop(control);
        let mut tail = Vec::new();
        output.read_to_end(&mut tail).unwrap();
        assert_eq!(child.wait().unwrap().success(), graceful);
        if graceful {
            assert!(!tail.is_empty());
        }
    }
}
