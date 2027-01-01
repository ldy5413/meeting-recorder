use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use windows::Win32::Foundation::{ERROR_NO_MORE_FILES, S_OK};
use windows::Win32::Media::Audio::{
    AudioSessionStateActive, DEVICE_STATE_ACTIVE, EDataFlow, IAudioSessionControl2,
    IAudioSessionManager2, IMMDeviceEnumerator, MMDeviceEnumerator, eCapture, eRender,
};
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, CoTaskMemFree};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId,
};
use windows::core::{HRESULT, Interface, Owned};

// ToolHelp exposes executable basenames without opening processes or reading paths.
fn each_process(mut visit: impl FnMut(&PROCESSENTRY32W) -> Option<()>) -> Option<()> {
    unsafe {
        let snapshot = Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        Process32FirstW(*snapshot, &mut entry).ok()?;
        loop {
            visit(&entry)?;
            if let Err(error) = Process32NextW(*snapshot, &mut entry) {
                return (error.code() == ERROR_NO_MORE_FILES.to_hresult()).then_some(());
            }
        }
    }
}

fn process_name(entry: &PROCESSENTRY32W) -> String {
    let name = entry
        .szExeFile
        .split(|&c| c == 0)
        .next()
        .unwrap_or_default();
    let mut name = String::from_utf16_lossy(name);
    if name.to_ascii_lowercase().ends_with(".exe") {
        name.truncate(name.len() - 4);
    }
    name
}

pub fn foreground() -> Value {
    let mut pid = 0;
    let mut title = [0u16; 1024];
    let len = unsafe {
        let window = GetForegroundWindow();
        if window.is_invalid() || GetWindowThreadProcessId(window, Some(&mut pid)) == 0 || pid == 0
        {
            return Value::Null;
        }
        GetWindowTextW(window, &mut title) as usize
    };
    let mut process = String::new();
    let scan = each_process(|entry| {
        if entry.th32ProcessID == pid {
            process = process_name(entry);
        }
        Some(())
    });
    if scan.is_none() || process.trim().is_empty() {
        return Value::Null;
    }
    json!({ "process": process, "title": String::from_utf16_lossy(&title[..len]) })
}

// Generic browser and WebView processes are not evidence of a meeting.
fn app_mask(name: &str) -> u8 {
    match name.to_ascii_lowercase().as_str() {
        "ms-teams" | "teams" => 1,
        "wxwork" => 2,
        "wemeetapp" | "voovmeetingapp" => 4,
        _ => 0,
    }
}

fn session_id(pid: u32) -> Option<u32> {
    let mut id = 0;
    unsafe { ProcessIdToSessionId(pid, &mut id) }.ok()?;
    Some(id)
}

fn session_mask(status: HRESULT, app: Option<u8>) -> Option<u8> {
    if status.is_err() || (app.is_some() && status != S_OK) {
        return None;
    }
    Some(app.unwrap_or(0))
}

type Devices = HashSet<Vec<u16>>;

fn active(
    source: &IMMDeviceEnumerator,
    flow: EDataFlow,
    clients: &HashMap<u32, u8>,
    devices: &mut Devices,
) -> Option<u8> {
    let mut mask = 0;
    unsafe {
        let list = source.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE).ok()?;
        let count = list.GetCount().ok()?;
        if count == 0 {
            return None;
        }
        for i in 0..count {
            let device = list.Item(i).ok()?;
            let id = device.GetId().ok()?;
            if id.is_null() {
                return None;
            }
            let key = id.as_wide().to_vec();
            CoTaskMemFree(Some(id.as_ptr().cast()));
            devices.insert(key);
            let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None).ok()?;
            let sessions = manager.GetSessionEnumerator().ok()?;
            for j in 0..sessions.GetCount().ok()? {
                let control: IAudioSessionControl2 = sessions.GetSession(j).ok()?.cast().ok()?;
                if control.GetState().ok()? != AudioSessionStateActive {
                    continue;
                }
                // The generated wrapper discards successful nonzero HRESULTs.
                // A multi-process session naming a client cannot prove inactivity.
                let mut pid = 0;
                let status = (control.vtable().GetProcessId)(control.as_raw(), &mut pid);
                mask |= session_mask(status, clients.get(&pid).copied())?;
            }
        }
    }
    Some(mask)
}

fn devices_changed(devices: Devices) -> bool {
    // Only complete scans on the worker's MTA thread advance the baseline.
    thread_local! {
        static PREVIOUS: RefCell<Option<Devices>> = const { RefCell::new(None) };
    }
    PREVIOUS.with_borrow_mut(|last| {
        let changed = last.as_ref().is_some_and(|old| old != &devices);
        *last = Some(devices);
        changed
    })
}

fn sample() -> Option<String> {
    let session = session_id(std::process::id())?;
    let mut clients = HashMap::new();
    let mut running = 0;
    each_process(|entry| {
        let app = app_mask(&process_name(entry));
        let pid = entry.th32ProcessID;
        if app != 0 && session_id(pid)? == session {
            clients.insert(pid, app);
            running |= app;
        }
        Some(())
    })?;
    if running == 0 {
        return None;
    }
    let source = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.ok()?;
    let mut devices = Devices::new();
    let capture = active(&source, eCapture, &clients, &mut devices)?;
    let playback = active(&source, eRender, &clients, &mut devices)?;
    if devices_changed(devices) {
        return None;
    }
    Some(format!("{running} {capture} {playback}"))
}

pub fn calls() -> Value {
    // Only app masks or unknown cross the pipe; never IDs, names, titles or audio.
    Value::String(sample().unwrap_or_else(|| "-".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::{E_FAIL, S_FALSE};

    #[test]
    fn only_known_clients_map_to_app_bits() {
        for (name, mask) in [
            ("ms-teams.exe", 1),
            ("Teams.EXE", 1),
            ("WXWork.exe", 2),
            ("wemeetapp.exe", 4),
            ("VooVMeetingApp.exe", 4),
            ("msedgewebview2.exe", 0),
            ("Teams.helper.exe", 0),
        ] {
            let mut entry = PROCESSENTRY32W::default();
            for (dest, ch) in entry.szExeFile.iter_mut().zip(name.encode_utf16()) {
                *dest = ch;
            }
            assert_eq!(app_mask(&process_name(&entry)), mask);
        }
    }

    #[test]
    fn ambiguous_client_sessions_are_unknown_not_silence() {
        assert_eq!(session_mask(S_OK, Some(4)), Some(4));
        assert_eq!(session_mask(S_FALSE, Some(4)), None);
        assert_eq!(session_mask(S_FALSE, None), Some(0));
        assert_eq!(session_mask(E_FAIL, None), None);
    }

    #[test]
    fn device_changes_invalidate_one_sample_regardless_of_order() {
        assert!(!devices_changed(Devices::from([vec![1], vec![2]])));
        assert!(!devices_changed(Devices::from([vec![2], vec![1]])));
        assert!(devices_changed(Devices::from([vec![1], vec![3]])));
        assert!(!devices_changed(Devices::from([vec![1], vec![3]])));
    }
}
