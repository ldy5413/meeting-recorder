// Fixed Windows PowerShell command, bundled with the main process. No profiles,
// policy changes or caller-supplied source. Core Audio is queried only on demand.
// The COM declarations follow mmdeviceapi.h and audiopolicy.h. Unused methods
// preserve vtable order. Failed HRESULTs become exceptions unless marked.
export const windowsCallAudio = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

public class MeetingAudio {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumerator {}
    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        void EnumAudioEndpoints(int flow, int states, out IMMDeviceCollection devices);
    }
    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection {
        void GetCount(out int count);
        void Item(int index, out IMMDevice device);
    }
    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        void Activate(ref Guid iid, int context, IntPtr args, out IAudioSessionManager2 manager);
        void OpenPropertyStore();
        void GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    }
    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2 {
        void GetAudioSessionControl();
        void GetSimpleAudioVolume();
        void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }
    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator {
        void GetCount(out int count);
        void GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
    }
    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2 {
        void GetState(out int state);
        void GetDisplayName(); void SetDisplayName();
        void GetIconPath(); void SetIconPath();
        void GetGroupingParam(); void SetGroupingParam();
        void RegisterAudioSessionNotification(); void UnregisterAudioSessionNotification();
        void GetSessionIdentifier(); void GetSessionInstanceIdentifier();
        [PreserveSig] int GetProcessId(out int pid);
    }

    // No browser hosts: a generic WebView session cannot establish a call.
    static readonly string[][] Apps = {
        new[] { "ms-teams", "Teams" }, new[] { "WXWork" },
        new[] { "wemeetapp", "VooVMeetingApp" }
    };
    static HashSet<string> previousDevices;
    readonly Stack<object> references = new Stack<object>();
    readonly Dictionary<int, int> clients = new Dictionary<int, int>();
    readonly HashSet<string> devices = new HashSet<string>();

    int Active(IMMDeviceEnumerator source, int flow) {
        IMMDeviceCollection list;
        source.EnumAudioEndpoints(flow, 1, out list); // DEVICE_STATE_ACTIVE
        references.Push(list);
        int count, result = 0;
        list.GetCount(out count);
        if (count == 0) throw new InvalidOperationException();
        for (int i = 0; i < count; ++i) {
            IMMDevice device;
            list.Item(i, out device);
            references.Push(device);
            string id;
            device.GetId(out id);
            devices.Add(id);
            Guid iid = typeof(IAudioSessionManager2).GUID;
            IAudioSessionManager2 manager;
            device.Activate(ref iid, 23, IntPtr.Zero, out manager); // CLSCTX_ALL
            references.Push(manager);
            IAudioSessionEnumerator sessions;
            manager.GetSessionEnumerator(out sessions);
            references.Push(sessions);
            int size;
            sessions.GetCount(out size);
            for (int j = 0; j < size; ++j) {
                object session;
                sessions.GetSession(j, out session);
                references.Push(session);
                IAudioSessionControl2 control = (IAudioSessionControl2)session;
                int state, pid, app;
                control.GetState(out state);
                if (state != 1) continue; // AudioSessionStateActive
                int status = control.GetProcessId(out pid);
                Marshal.ThrowExceptionForHR(status);
                if (!clients.TryGetValue(pid, out app)) continue;
                // A multi-process session cannot establish inactivity either.
                if (status != 0) throw new InvalidOperationException();
                result |= app;
            }
        }
        return result;
    }

    public static string Sample() {
        var probe = new MeetingAudio();
        int running = 0, session;
        using (var self = Process.GetCurrentProcess()) session = self.SessionId;
        for (int app = 0; app < Apps.Length; ++app) {
            foreach (var name in Apps[app]) {
                foreach (var client in Process.GetProcessesByName(name)) {
                    using (client) {
                        if (client.SessionId != session) continue;
                        probe.clients.Add(client.Id, 1 << app);
                        running |= 1 << app;
                    }
                }
            }
        }
        if (running == 0) return "-";
        try {
            var source = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            probe.references.Push(source);
            int capture = probe.Active(source, 1), playback = probe.Active(source, 0);
            bool changed = previousDevices != null && !previousDevices.SetEquals(probe.devices);
            previousDevices = probe.devices;
            // Return only application masks. No audio, titles, paths or IDs.
            return changed ? "-" : running + " " + capture + " " + playback;
        } finally {
            foreach (var reference in probe.references) Marshal.ReleaseComObject(reference);
        }
    }
}
'@
while ([Console]::ReadLine() -eq 'sample') {
    try { [Console]::WriteLine([MeetingAudio]::Sample()) }
    catch { [Console]::WriteLine('-') }
}
`;
