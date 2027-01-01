//! Shared-mode capture. The caller keeps COM initialized on this MTA thread
//! through the last read and the destruction of both streams.

use std::time::{Duration, Instant};
use windows::Win32::Media::Audio::{
    AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_LOOPBACK,
    AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, DEVICE_STATE_ACTIVE, EDataFlow, IAudioCaptureClient,
    IAudioClient, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, WAVE_FORMAT_PCM,
    WAVEFORMATEX, eCapture, eConsole, eRender,
};
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, CoTaskMemFree};

const RATE: u32 = 48_000;
const FORMAT: WAVEFORMATEX = WAVEFORMATEX {
    wFormatTag: WAVE_FORMAT_PCM as u16,
    nChannels: 1,
    nSamplesPerSec: RATE,
    nAvgBytesPerSec: RATE * 2,
    nBlockAlign: 2,
    wBitsPerSample: 16,
    cbSize: 0,
};
const BUFFER_100NS: i64 = 5_000_000; // 500 ms of scheduling headroom
const MAX_BUFFER_FRAMES: u32 = RATE * 2;

type AudioResult<T> = Result<T, Box<dyn std::error::Error>>;

pub struct Packet {
    pub qpc: u64, // GetBuffer reports the first frame time in 100 ns units.
    pub position: u64,
    pub discontinuity: bool,
    pub samples: Vec<i16>,
}

pub struct Sources {
    mic: Stream,
    loopback: Stream,
    devices: IMMDeviceEnumerator,
    last_check: Instant,
}

struct Stream {
    // WASAPI requires the service to be released before its parent client.
    capture: IAudioCaptureClient,
    client: IAudioClient,
    capacity: u32,
    endpoint_id: Vec<u16>,
}

pub fn open() -> Result<Sources, String> {
    let devices: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|e| format!("WASAPI device enumerator: {e}"))?;
    let mic = Stream::open(&devices, eCapture).map_err(|e| format!("WASAPI microphone: {e}"))?;
    let loopback = Stream::open(&devices, eRender).map_err(|e| format!("WASAPI loopback: {e}"))?;
    unsafe { mic.client.Start() }.map_err(|e| format!("WASAPI microphone start: {e}"))?;
    unsafe { loopback.client.Start() }.map_err(|e| format!("WASAPI loopback start: {e}"))?;
    Ok(Sources {
        mic,
        loopback,
        devices,
        last_check: Instant::now(),
    })
}

impl Sources {
    /// Returns (microphone, render loopback). Either may be empty. On error,
    /// drop both streams and reopen against the current defaults.
    pub fn read(&mut self) -> Result<(Vec<Packet>, Vec<Packet>), String> {
        // A default switch can leave the old endpoint active and delivering data.
        if self.last_check.elapsed() >= Duration::from_secs(1) {
            let (_, mic) = default_endpoint(&self.devices, eCapture)
                .map_err(|e| format!("WASAPI default microphone: {e}"))?;
            let (_, render) = default_endpoint(&self.devices, eRender)
                .map_err(|e| format!("WASAPI default render: {e}"))?;
            if mic != self.mic.endpoint_id || render != self.loopback.endpoint_id {
                return Err("WASAPI default endpoint changed".into());
            }
            self.last_check = Instant::now();
        }
        let mic = self.mic.drain().map_err(|_| "WASAPI microphone read")?;
        let render = self.loopback.drain().map_err(|_| "WASAPI loopback read")?;
        Ok((mic, render))
    }
}

fn default_endpoint(
    devices: &IMMDeviceEnumerator,
    flow: EDataFlow,
) -> AudioResult<(IMMDevice, Vec<u16>)> {
    let device = unsafe { devices.GetDefaultAudioEndpoint(flow, eConsole)? };
    if unsafe { device.GetState()? } != DEVICE_STATE_ACTIVE {
        return Err("endpoint inactive".into());
    }
    let id = unsafe { device.GetId()? };
    if id.is_null() {
        return Err("missing endpoint ID".into());
    }
    // GetId returns a NUL-terminated, task-allocated opaque UTF-16 identifier.
    let key = unsafe { id.as_wide().to_vec() };
    unsafe { CoTaskMemFree(Some(id.as_ptr().cast())) };
    Ok((device, key))
}

impl Stream {
    fn open(devices: &IMMDeviceEnumerator, flow: EDataFlow) -> AudioResult<Self> {
        let (device, endpoint_id) = default_endpoint(devices, flow)?;
        let client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None)? };
        // Let the audio engine maintain resampling and channel mixing across packets.
        let mut flags =
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        if flow == eRender {
            flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
        }
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                flags,
                BUFFER_100NS,
                0,
                &FORMAT,
                None,
            )?
        };
        let capacity = unsafe { client.GetBufferSize()? };
        if !(1..=MAX_BUFFER_FRAMES).contains(&capacity) {
            return Err("invalid capture buffer size".into());
        }
        let capture = unsafe { client.GetService()? };
        Ok(Self {
            capture,
            client,
            capacity,
            endpoint_id,
        })
    }

    fn drain(&mut self) -> AudioResult<Vec<Packet>> {
        let mut packets = Vec::new();
        let mut count = 0;
        // Bound work to one endpoint buffer, even if packets keep arriving.
        while count < self.capacity {
            let next = unsafe { self.capture.GetNextPacketSize()? };
            if next > self.capacity {
                return Err("packet exceeds capture buffer".into());
            }
            if next == 0 || next > self.capacity - count {
                break;
            }
            let mut data = std::ptr::null_mut();
            let mut frames = 0;
            let mut flags = 0;
            let mut position = 0;
            let mut qpc = 0;
            let mut samples = Vec::with_capacity(next as usize);
            unsafe {
                self.capture.GetBuffer(
                    &mut data,
                    &mut frames,
                    &mut flags,
                    Some(&mut position),
                    Some(&mut qpc),
                )?
            };
            // The binding maps AUDCLNT_S_BUFFER_EMPTY to Ok with no packet held.
            if frames == 0 {
                break;
            }
            let result = if frames != next {
                Err("unexpected capture packet size".into())
            } else if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                append_pcm16(&mut samples, frames, None)
            } else if data.is_null() {
                Err("missing capture packet data".into())
            } else {
                // GetBuffer owns these bytes until ReleaseBuffer. The negotiated
                // format is exactly two bytes per frame, with no alignment assumed.
                let bytes = unsafe { std::slice::from_raw_parts(data, frames as usize * 2) };
                append_pcm16(&mut samples, frames, Some(bytes))
            };
            // Release every acquired packet, including on validation failure.
            unsafe { self.capture.ReleaseBuffer(frames)? };
            result?;
            count += frames;
            packets.push(Packet {
                qpc: if flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 == 0 {
                    qpc
                } else {
                    0
                },
                position,
                discontinuity: flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 != 0,
                samples,
            });
        }
        Ok(packets)
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = unsafe { self.client.Stop() };
    }
}

fn append_pcm16(out: &mut Vec<i16>, frames: u32, data: Option<&[u8]>) -> AudioResult<()> {
    if frames > MAX_BUFFER_FRAMES {
        return Err("oversized PCM packet".into());
    }
    let count = frames as usize;
    match data {
        None => out.resize(out.len() + count, 0),
        Some(bytes) if bytes.len() == count * 2 => {
            out.extend(
                bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .copied()
                    .map(i16::from_le_bytes),
            );
        }
        Some(_) => return Err("invalid PCM packet length".into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_unaligned_signed_pcm16_without_scaling() {
        let bytes = [0, 0, 128, 255, 255, 0, 0, 1, 0, 255, 127];
        let mut samples = Vec::new();
        append_pcm16(&mut samples, 5, Some(&bytes[1..])).unwrap();
        assert_eq!(samples, [i16::MIN, -1, 0, 1, i16::MAX]);
    }

    #[test]
    fn silent_packet_appends_exactly_its_frame_count() {
        let mut samples = vec![7];
        append_pcm16(&mut samples, 3, None).unwrap();
        append_pcm16(&mut samples, 1, Some(&[2, 1])).unwrap();
        assert_eq!(samples, [7, 0, 0, 0, 258]);
    }

    #[test]
    fn malformed_packets_do_not_change_previous_samples() {
        let mut samples = vec![42];
        assert!(append_pcm16(&mut samples, 2, Some(&[1, 2, 3])).is_err());
        assert!(append_pcm16(&mut samples, 1, Some(&[1, 2, 3, 4])).is_err());
        assert!(append_pcm16(&mut samples, u32::MAX, None).is_err());
        assert_eq!(samples, [42]);
    }
}
