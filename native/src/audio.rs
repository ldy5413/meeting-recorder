//! No file paths or device data on disk. Each child holds the devices for one
//! uninterrupted interval. Closing the control pipe aborts, `stop` drains.
use crate::wasapi;
use earshot::{VoiceActivityDetector, VoiceActivityProfile};
use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::mpsc::{self, TryRecvError};
use std::thread;
use std::time::Duration;
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

const RATE: usize = 48_000;
const BLOCK: usize = RATE / 10;

const TICKS: u64 = 10_000_000;

struct Clock(i64);
impl Clock {
    fn new() -> Result<Self, String> {
        let mut frequency = 0;
        unsafe { QueryPerformanceFrequency(&mut frequency) }.map_err(|_| "clock")?;
        Ok(Self(frequency))
    }
    fn now(&self) -> Result<u64, String> {
        let mut counter = 0;
        unsafe { QueryPerformanceCounter(&mut counter) }.map_err(|_| "clock")?;
        Ok((counter as u128 * TICKS as u128 / self.0 as u128) as u64)
    }
}

#[derive(Default)]
struct Track {
    samples: VecDeque<i16>,
    position: Option<u64>,
    valid_until: usize,
}

impl Track {
    // Place packets on the output sample grid by QPC, not by arrival order.
    // Never shift a late packet into a newer (possibly resumed) interval.
    fn place(&mut self, packet: wasapi::Packet, origin: u64, emitted: usize) -> Result<(), String> {
        if packet.qpc == 0 {
            return Err("invalid device timestamp".into());
        }
        let first = ((packet.qpc as i128 - origin as i128) * RATE as i128 + TICKS as i128 - 1)
            .div_euclid(TICKS as i128);
        let end = first + packet.samples.len() as i128;
        if end <= emitted as i128 {
            return Ok(());
        }
        if end > (emitted + RATE) as i128 {
            return Err("capture clock overrun".into());
        }
        if !packet.discontinuity && self.position.is_some_and(|p| packet.position <= p) {
            return Ok(());
        }
        if !packet.discontinuity || self.position.is_none() {
            self.valid_until = end as usize;
        }
        self.position = Some(packet.position);
        let cursor = emitted + self.samples.len();
        if first > cursor as i128 {
            self.samples.resize(first as usize - emitted, 0);
        }
        let skip = (cursor as i128 - first).max(0) as usize;
        self.samples.extend(packet.samples.into_iter().skip(skip));
        Ok(())
    }

    fn take(&mut self, n: usize) -> Vec<i16> {
        let mut samples: Vec<_> = self.samples.drain(..n.min(self.samples.len())).collect();
        samples.resize(n, 0);
        samples
    }

    fn check_mic(&self, elapsed: usize) -> Result<(), String> {
        if elapsed.saturating_sub(self.valid_until) >= RATE {
            return Err("microphone stalled".into());
        }
        Ok(())
    }
}

struct Encoder {
    ambient: bool,
    vad: [VoiceActivityDetector; 2],
}

impl Encoder {
    fn new(ambient: bool) -> Self {
        let vad = std::array::from_fn(|_| VoiceActivityDetector::new(VoiceActivityProfile::LBR));
        Self { ambient, vad }
    }

    fn frame(&mut self, (mic, system): (Vec<i16>, Vec<i16>)) -> Vec<u8> {
        let mut out = Vec::with_capacity(5 + mic.len() * if self.ambient { 2 } else { 6 });
        out.push(2);
        out.extend((mic.len() as u32).to_le_bytes());
        {
            let detectors = &mut self.vad;
            for (track, detector) in [&mic, &system].into_iter().zip(detectors) {
                for frame in track.as_chunks::<480>().0 {
                    if detector.predict_48khz(frame).unwrap_or(false) {
                        out[0] = 3;
                    }
                }
            }
        }
        if self.ambient {
            // Preserve the ambient recorder's 0.5 gain for both sources.
            for (m, s) in mic.into_iter().zip(system) {
                out.extend((((m as i32 + s as i32) / 2) as i16).to_le_bytes());
            }
        } else {
            for sample in mic.iter().chain(&system) {
                out.extend(sample.to_le_bytes());
            }
            for (a, b) in mic.into_iter().zip(system) {
                out.extend(a.saturating_add(b).to_le_bytes());
            }
        }
        out
    }
}

pub fn run(ambient: bool, synthetic: bool) -> Result<(), String> {
    let (stop, control) = mpsc::channel();
    thread::spawn(move || {
        let mut line = String::new();
        if io::stdin().read_line(&mut line).is_ok() && line.trim() == "stop" {
            let _ = stop.send(());
        }
    });
    let mut input = if synthetic {
        None
    } else {
        Some(wasapi::open()?)
    };
    let clock = Clock::new()?;
    let origin = clock.now()?;
    let mut encoder = Encoder::new(ambient);
    let mut mic = Track::default();
    let mut system = Track::default();
    let mut emitted = 0;
    // Absorb short Electron stalls without blocking WASAPI. Five seconds of
    // PCM caps the backlog at 480 KB (ambient) or 1.44 MB (three tracks).
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(5 * RATE / BLOCK);
    let writer = thread::spawn(move || {
        let mut out = io::stdout().lock();
        for msg in rx {
            out.write_all(&msg)?;
            out.flush()?;
        }
        io::Result::Ok(())
    });
    tx.send(vec![1]).map_err(|_| "pipe")?;
    loop {
        let stopping = match control.try_recv() {
            Ok(()) => true,
            Err(TryRecvError::Disconnected) => return Err("parent closed".into()),
            Err(TryRecvError::Empty) => false,
        };
        if let Some(device) = &mut input {
            let (capture, playback) = device.read()?;
            for packet in capture {
                mic.place(packet, origin, emitted)?;
            }
            for packet in playback {
                system.place(packet, origin, emitted)?;
            }
        }
        let elapsed = ((clock.now()? - origin) * RATE as u64 / TICKS) as usize;
        if elapsed - emitted > RATE {
            return Err("capture clock overrun".into());
        }
        if !synthetic {
            mic.check_mic(elapsed)?;
        }
        // Give capture packets 40 ms to arrive. Drain a final partial block on stop.
        while elapsed - emitted >= BLOCK + RATE / 25 || (stopping && elapsed > emitted) {
            let n = (elapsed - emitted).min(BLOCK);
            let tracks = if synthetic {
                (vec![1200; n], vec![-200; n])
            } else {
                (mic.take(n), system.take(n))
            };
            let mut frame = encoder.frame(tracks);
            frame.extend((origin + emitted as u64 * TICKS / RATE as u64).to_le_bytes());
            tx.try_send(frame).map_err(|_| "capture pipe overrun")?;
            emitted += n;
        }
        if stopping {
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    drop(input);
    drop(tx);
    writer
        .join()
        .map_err(|_| "writer stopped")?
        .map_err(|_| "pipe".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(ms: u64, n: usize, value: i16) -> wasapi::Packet {
        wasapi::Packet {
            qpc: TICKS + ms * 10000,
            position: ms * 48,
            discontinuity: false,
            samples: vec![value; n],
        }
    }
    #[test]
    fn silent_loopback_does_not_shift_next_packet() {
        let mut t = Track::default();
        t.place(packet(80, 960, 7), TICKS, 0).unwrap();
        let samples = t.take(BLOCK);
        assert!(samples[..60 * 48].iter().all(|&x| x == 0));
        assert_eq!(&samples[..80 * 48], &[0; 3840]);
        assert_eq!(&samples[80 * 48..], &[7; 960]);
        t.place(packet(80, 960, 7), TICKS, BLOCK).unwrap();
        t.place(packet(95, 480, 9), TICKS, BLOCK).unwrap();
        assert_eq!(t.take(240), vec![9; 240]);
        assert_eq!(t.take(240), vec![0; 240]);
    }
    #[test]
    fn microphone_requires_fresh_data_but_silent_packets_count() {
        let mut t = Track::default();
        assert!(t.check_mic(RATE).is_err());
        t.place(packet(0, 480, 0), TICKS, 0).unwrap();
        assert!(t.check_mic(RATE).is_ok());
        let mut broken = packet(10, 480, 0);
        broken.discontinuity = true;
        t.place(broken, TICKS, 0).unwrap();
        assert!(t.check_mic(RATE + 480).is_err());
        let mut bad = packet(20, 480, 9);
        bad.qpc = 0;
        assert!(t.place(bad, TICKS, 0).is_err());
        assert!(t.place(packet(2000, 480, 9), TICKS, 0).is_err());
    }
    #[test]
    fn clock_skew_and_intermittent_loopback_stay_bounded() {
        let mut t = Track::default();
        for i in 0..5000 {
            t.place(packet(i as u64 * 100, BLOCK + 1, 1), TICKS, i * BLOCK)
                .unwrap();
            assert_eq!(t.take(BLOCK), vec![1; BLOCK]);
            assert!(t.samples.len() <= 1);
        }
    }
    #[test]
    fn speech_on_either_track_reaches_the_consumer_and_returns_to_quiet() {
        let tone: Vec<i16> = (0..BLOCK).map(|i| ((i % 240) as i16 - 120) * 140).collect();
        for mic in [true, false] {
            let mut encoder = Encoder::new(true);
            let pair = if mic {
                (tone.clone(), vec![0; BLOCK])
            } else {
                (vec![0; BLOCK], tone.clone())
            };
            assert_eq!(encoder.frame(pair)[0], 3);
            for _ in 0..10 {
                encoder.frame((vec![0; BLOCK], vec![0; BLOCK]));
            }
            assert_eq!(encoder.frame((vec![0; BLOCK], vec![0; BLOCK]))[0], 2);
        }
    }
    #[test]
    fn gain_extremes_and_wire_order() {
        let tracks = (vec![i16::MAX, i16::MIN], vec![i16::MAX, i16::MIN]);
        let mut enc = Encoder::new(true);
        let packet = enc.frame(tracks.clone());
        assert_eq!(packet, [2, 2, 0, 0, 0, 255, 127, 0, 128]);
        assert_eq!(enc.frame((vec![0; BLOCK], vec![0; BLOCK]))[0], 2);
        let packet = Encoder::new(false).frame((vec![1, -1], vec![2, -2]));
        assert_eq!(
            packet,
            [
                2, 2, 0, 0, 0, 1, 0, 255, 255, 2, 0, 254, 255, 3, 0, 253, 255
            ]
        );
    }
}
