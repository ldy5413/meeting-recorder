<div align="center">

# Meeting Recorder

**Why did we decide that? What changed? What should we ask next?**

[简体中文](README.zh-CN.md) · [Get started](#get-started) · [Your data](#your-data) · [Run from source](#run-from-source)

[**Download for Windows 11 x64**](https://github.com/ldy5413/meeting-recorder/releases/latest/download/Meeting-Recorder-Setup.exe) · [SHA-256](https://github.com/ldy5413/meeting-recorder/releases/latest/download/Meeting-Recorder-Setup.exe.sha256) · [Releases](https://github.com/ldy5413/meeting-recorder/releases/latest)

</div>

Meeting Recorder is a local-first desktop app for keeping track of a project across meetings. Each time you analyze a meeting, **Project memory** connects decisions, open actions and updates to the words that support them. Open the project before your next meeting to see what needs a follow-up and hear the original discussion.

![Search pilot overview with a question for the next meeting, a followed action and three recent meetings](docs/assets/project-memory-en.png)

<sub>The desktop app showing a fictional project, Search pilot.</sub>

## One decision across three meetings

On Monday, the team rolls out a new search feature to 10% of users. On Wednesday, they agree to expand the pilot once long queries are stable. By Friday, short queries meet the target, but long ones still time out at peak hours.

You're leading the meeting next Monday. Open the project to pick up where the team left off.

- **Why are we still at 10%?** Open **Ask project**, then follow up with “When did we agree on the conditions for expanding the pilot?” Click a citation to read the exchange or use its timestamp to play the recording, if available.
- **What happened to the latency tests?** Expand the action in **Threads**. The quotes from kickoff and the rollout review show how a general request to retest became a specific check at peak hours. Star the thread to keep its updates under **Following**.
- **What should we ask first?** **Meeting prep** puts open actions you follow first and lists decisions to keep in mind. The first three questions also appear on the recording screen for a new project meeting.
- **What changed last week?** Switch **Weekly brief** to last week and copy the progress, reported completions and decision changes into your update. Each item names the meeting it came from.

**Project memory updates automatically. Verification is optional.** Correcting a thread's wording leaves the original minutes intact. Only a manual verification creates or changes a verified record. An action that goes unmentioned in three consecutive analyzed meetings stays open with a “No update in three meetings” label.

## Get started

The Windows installer includes the native capture helper, transcription runtime and FFmpeg. You don't need to install Rust, Python or CUDA. The installer is unsigned. Before running it, open PowerShell in your downloads folder and compare `Get-FileHash .\Meeting-Recorder-Setup.exe -Algorithm SHA256` with the linked `.sha256` file.

### Record your first meeting locally

1. Select **New project** in the sidebar, then create a meeting in that project. Record your microphone and system audio, capture a window or display on Windows, or import existing audio or video.
2. On Windows, choose Chinese or English and select **Stop and transcribe locally** when you're done. The app downloads the [speech model](docs/bundled-asr.md) on first use, about 1.02 GB for Chinese or 276 MB for English. After that, transcription runs offline on your CPU.
3. Open **Transcript and playback**. Check names, numbers and speaker labels against the audio by clicking timestamps. Saving edits preserves earlier versions. To try editing without recording anything, import the [sample transcript](fixtures/transcript.json).

### Build project memory

1. In **Settings and backup**, enter the endpoint, model and key for a Chat Completions compatible service and review what you allow the app to send. You can host the service yourself. **Minutes and Q&A require an analysis service. Recording and local Windows transcription work independently.**
2. Open the meeting, select **Generate analysis** and choose a template and report language. Expand a finding to check its sources. For video, you can also review key frames.
3. Select the project in the sidebar and star an open action. Add your next meeting to the same project and analyze it to see related updates together.

### Turn an impromptu conversation into a meeting

On Windows, the **Ambient work log** is off by default. **You can only recover a conversation if capture was already running and usable audio is available.** It saves microphone and system audio in clips and takes periodic screenshots of every display. It doesn't record continuous video. Get consent first and review window exclusions, screenshot redactions and retention settings.

When you close the main window during an ambient session, choose whether to continue in the tray, stop and quit, or cancel. Continuing releases the window, not the main process. Use the tray to pause, stop, reopen or quit. See [Windows capture and verification](docs/windows-capture.md).

In **All-day workspace**, choose a date and select **Create meeting from a time range**. Preview the audio and choose whether to keep the screenshots. The meeting gets its own copy of the media, so you can still play it after the original clips expire. See the [time range guide](docs/usage.md#从全天记录补建会议).

## Your data

Your library lives on your device by default. When you use a remote service, the data you authorize leaves your device and the provider's retention policy applies.

| Operation                                                        | How the app handles your data                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recording, importing, editing and built-in Windows transcription | These run locally. Downloading models doesn't upload recordings. If you choose external transcription, the configured service receives audio, context and keywords.                                                                      |
| Project memory, meeting prep and weekly briefs                   | The app organizes existing analyses locally. Opening a project doesn't resend past meetings. Analyzing a new meeting may send verified records, automatic summaries of project items and your corrections as context.                    |
| Minutes, language detection and Q&A                              | The analysis service receives relevant transcript excerpts and context. Q&A also sends your question, retrieved material and citations. Conversations are stored locally. Follow-ups can include excerpts from the last three exchanges. |
| Image analysis                                                   | With separate permission, selected frames and related text go to an image-capable model. Check for sensitive content before sharing.                                                                                                     |
| Event and daily summaries                                        | The analysis service receives activity details and related meeting content. Sharing ambient transcript excerpts requires separate permission. You can also opt to share window titles for manual event summaries.                        |

Electron `safeStorage` encrypts service keys. **Meeting files and backups are not encrypted as a whole.** Export Markdown or SRT, or move your library with a full backup. Backups include media, version history and recently deleted meetings. They exclude service keys and connection settings. Moving meetings to Recently deleted keeps their files on disk.

Speaker labels group similar voices and cannot establish identity. Models can misinterpret an accurate quote. Check important conclusions against the recording. This is a personal workspace without multi-user collaboration or cloud sync.

## Run from source

Use **Node.js 24** and npm. On Windows x64, install **Rust** with Cargo on `PATH` and **Python 3.12** for the transcription runtime. Use the default MSVC toolchain with Visual Studio C++ Build Tools and the Windows SDK, or the `x86_64-pc-windows-gnu` toolchain with a compatible linker and assembler (see [the Windows build notes](docs/windows-capture.md)). `npm run build` uses the active toolchain and `native/Cargo.lock` to build `.local/bundled/meeting-capture.exe`. It honors `CARGO_TARGET_DIR`. Other platforms skip the Rust build.

```sh
git clone https://github.com/ldy5413/meeting-recorder.git
cd meeting-recorder
npm ci
```

On Windows, run `npm run prepare:local-asr` before the first launch and after changes to Python inference code to prepare the runtime and FFmpeg. Start Electron with `npm run dev`. Set `MEETING_DATA_DIR` to use a separate data directory for development or testing.

**macOS 14.2+ on Apple Silicon** uses an [external transcription service](docs/transcription.md) and requires FFmpeg and FFprobe. The ARM64 DMG is available only on [GitLab Releases](https://gitlab.lingduyu.top/ldy/meeting-recorder/-/releases) with upstream access. The app has an ad hoc signature and lacks Apple notarization. Screen recording support and full device testing are pending. The Linux desktop app hasn't been validated.

<details>
<summary>Checks and packaging</summary>

```sh
npm run format:check
npm test
npm run build
# Requires a desktop environment capable of running Electron
npm run test:e2e
```

```powershell
# Windows x64 installer, written to release/
npm run dist:win -- --publish never
```

```sh
# Build on an Apple Silicon Mac
npm run dist:mac -- --publish never
```

</details>

## Documentation and contributions

Most detailed guides are in Chinese.

- [User guide](docs/usage.md) · [Project memory](docs/usage.md#项目记忆) · [Screen recording and reminders](docs/screen-recording.md) · [Video analysis](docs/video-analysis.md)
- [Windows transcription](docs/bundled-asr.md) · [Model evaluation](docs/lightweight-asr.md) · [Self-hosted transcription](docs/transcription.md) · [Speaker grouping](docs/speaker-resolution.md)
- [Context and templates](docs/context-and-templates.md) · [Meeting minutes](docs/meeting-minutes.md) · [Development](docs/development.md) · [Contributing](CONTRIBUTING.md)

Development, merges and releases happen on GitLab. GitHub hosts reviewed source snapshots with an independent public history, Windows installers and SHA-256 checksums.

## License and acknowledgements

Project code is available under the [MIT License](LICENSE). Thanks to [Electron](https://github.com/electron/electron), [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), [Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR), [SenseVoice](https://github.com/FunAudioLLM/SenseVoice), [VibeVoice](https://github.com/microsoft/VibeVoice) and [FFmpeg](https://ffmpeg.org/).

Third-party components and models retain their own licenses. See the [model catalog](shared/asr-models.json) and installer notices for sources, checksums and licensing details.
