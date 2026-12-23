import { execFile } from "node:child_process";

const script = String.raw`
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ForegroundWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
}
'@
$handle = [ForegroundWindow]::GetForegroundWindow()
if ($handle -eq [IntPtr]::Zero) { exit 0 }
$processId = 0
[void][ForegroundWindow]::GetWindowThreadProcessId($handle, [ref]$processId)
$title = New-Object System.Text.StringBuilder 1024
[void][ForegroundWindow]::GetWindowText($handle, $title, $title.Capacity)
try { $process = (Get-Process -Id $processId -ErrorAction Stop).ProcessName } catch { $process = "" }
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($process + [char]10 + $title.ToString()))
`;

export interface ActiveWindow {
  process: string;
  title: string;
}

export function readActiveWindow(): Promise<ActiveWindow | undefined> {
  if (process.platform !== "win32" || !process.env.SystemRoot)
    return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 1500, maxBuffer: 16 * 1024 },
      (error, stdout) => {
        if (error) return resolve(undefined);
        try {
          const [processName = "", title = ""] = Buffer.from(
            stdout.trim(),
            "base64",
          )
            .toString("utf8")
            .split("\n");
          if (!processName.trim()) return resolve(undefined);
          resolve({ process: processName.trim(), title: title.trim() });
        } catch {
          resolve(undefined);
        }
      },
    );
  });
}
