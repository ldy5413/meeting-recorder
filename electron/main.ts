import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  session,
  desktopCapturer,
  nativeImage,
  protocol,
  safeStorage,
  powerMonitor,
  powerSaveBlocker,
  shell,
  net,
  Tray,
  Menu,
  globalShortcut,
} from "electron";
import { join, extname, basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
  createReadStream,
  copyFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { Readable } from "node:stream";
import { z } from "zod";
import { describeMessage, translateMessage } from "../shared/messages";
import { resolveUiLocale, type UiLocale } from "../shared/language";
import {
  guardDefaults,
  type GuardControl,
  type GuardView,
} from "../shared/recording-guard";
import { RecordingOverlay } from "./recording-overlay";
import { watchMeetingCalls } from "./call-activity";
import {
  RequestSchema,
  type AskProgress,
  type AskTurn,
  SettingsSchema,
  SegmentSchema,
  type Meeting,
  type Settings,
  type Job,
  type Project,
} from "../shared/types";
import { Store } from "./store";
import { mediaLocation } from "./media-location";
import { Recording, recoverRecording } from "./audio";
import { Services, endpoint } from "./services";
import { suggestTitles } from "./meeting-titles";
import { LocalAsr } from "./local-asr";
import { AsrModels } from "./asr-models";
import asrCatalog from "../shared/asr-models.json";
import { subtitle, markdown } from "./export";
import { backup, stageRestore, activateRestore } from "./backup";
import { startDevBridge } from "./dev-bridge";
import {
  importMedia,
  frameDirectory,
  captureFrame,
  mediaCommand,
} from "./video";
import {
  ScreenRecording,
  capturePath,
  finalizeScreenRecording,
} from "./screen-recording";
import { AmbientService } from "./ambient";
import { NativeAmbient } from "./native-ambient";
import {
  configureNative,
  closeProbes,
  openPcm,
  useNativeCapture,
} from "./native-worker";
import { MeetingInput } from "./meeting-input";
import { describeLegacyFrames } from "./ambient-history";
import { ambientRange, createRangeMeeting } from "./ambient-range";
import { generateAmbientDailySummary } from "./ambient-summary";
import { populateEvents } from "./ambient-event-summary";
import { saveAmbientMarkdown } from "./ambient-export";
import { ambientMediaPath } from "./ambient-media";
import {
  AmbientSettingsSchema,
  ambientDefaults,
  ambientShift,
} from "../shared/ambient";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "meeting",
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
    },
  },
]);
if (process.env.MEETING_DATA_DIR)
  app.setPath("userData", process.env.MEETING_DATA_DIR);
if (!app.requestSingleInstanceLock()) app.exit(0);
let background = false;
let quitting = false;
let nativeAmbient: NativeAmbient | undefined;
let previewGeneration = 0;
const meetingInput = new MeetingInput(openPcm, () => finishRecording(true));
function showMainWindow() {
  if (!win || quitting) return;
  background = false;
  if (win.isDestroyed()) return void createMainWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
app.on("second-instance", showMainWindow);
let win: BrowserWindow,
  store: Store,
  services: Services,
  asrModels: AsrModels,
  recording: { id: string; writer: Recording } | null = null,
  maintenance = false,
  activeRequests = 0;
const mediaOperations = new Set<string>();
let screenRecording: {
  id: string;
  writer: ScreenRecording;
  blocker: number;
} | null = null;
let screenSelection: {
  id: string;
  name: string;
  system: boolean;
  expires: number;
} | null = null;
let screenGrant: { name: string } | null = null;
let ambient: AmbientService;
let ambientTray: Tray | null = null;
let quitAfterCapture = false;
const finalizingScreens = new Map<string, Promise<void>>();
function updateAmbientTray() {
  if (!ambientTray) return;
  const status = ambient?.state().status ?? "off";
  ambientTray.setToolTip(`会议手记 · 全天记录：${status}`);
  ambientTray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: status === "paused" ? "恢复全天记录" : "暂停全天记录",
        enabled: !!ambient?.state().sessionId && !ambient.state().meetingActive,
        click: () => {
          if (!ambient?.state().sessionId) return;
          if (status === "paused") ambient.resume();
          else ambient.pause();
          updateAmbientTray();
        },
      },
      { type: "separator" },
      {
        label: "停止全天记录",
        enabled: !!ambient?.state().sessionId,
        click: () => stopAmbient(true),
      },
      { label: "打开会议手记", click: showMainWindow },
      { label: "退出", click: () => app.quit() },
    ]),
  );
}
function createAmbientTray() {
  if (ambientTray) return;
  const icon = nativeImage.createFromPath(
    join(__dirname, "../dist/app-icon.png"),
  );
  ambientTray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  ambientTray.on("click", showMainWindow);
  updateAmbientTray();
  globalShortcut.register("CommandOrControl+Alt+Shift+M", () => {
    if (!ambient?.state().sessionId) return;
    const status = ambient.state().status;
    if (status === "paused") ambient.resume();
    else ambient.pause();
    updateAmbientTray();
    if (win && !win.isDestroyed())
      win.webContents.send("ambient:state", ambient.state());
  });
}
const library = () => join(app.getPath("userData"), "library");
const audioDir = () => join(library(), "audio");
const settingsPath = () => join(app.getPath("userData"), "settings.json");
const defaults: Settings = {
  ambient: ambientDefaults,
  asrMode: process.platform === "win32" ? "local" : "remote",
  asrProtocol: "jobs",
  asrUrl: "http://127.0.0.1:8765",
  baseUrl: "https://api.example.com/v1",
  model: "",
  contextBudget: 200000 + 32768,
  maxOutputTokens: 32768,
  consent: false,
};
function settings(): Settings {
  if (!existsSync(settingsPath())) return defaults;
  const stored = JSON.parse(readFileSync(settingsPath(), "utf8"));
  return SettingsSchema.parse({
    ...defaults,
    ...stored,
    ambient: AmbientSettingsSchema.parse({
      ...ambientDefaults,
      ...(stored.ambient ?? {}),
    }),
  });
}
const uiText = (text: string) =>
  translateMessage(
    resolveUiLocale(settings().uiLanguage, app.getLocale()),
    text,
  );
// Only the current live recorder may publish controls. No media leaves the
// recorder for either the floating window or the optional Windows probe.
let guardOverlay: RecordingOverlay | undefined;
let stopWatchingCalls: (() => void) | undefined;
let stopAmbientCalls: (() => void) | undefined;
let guardPreferences = guardDefaults;
let guardLocale: UiLocale;
function closeRecordingGuard() {
  stopWatchingCalls?.();
  stopWatchingCalls = undefined;
  guardOverlay?.close();
  guardOverlay = undefined;
  if (win && !win.isDestroyed()) win.webContents.setBackgroundThrottling(true);
}
function updateRecordingGuard(id: string, view: GuardView) {
  const send = (control: GuardControl) => {
    if (
      guardOverlay &&
      !win.isDestroyed() &&
      (recording ?? screenRecording)?.id === id
    )
      win.webContents.send("meeting:guard", id, control);
  };
  if (!guardOverlay) {
    const prefs = settings();
    guardPreferences = prefs.recordingGuard ?? guardDefaults;
    guardLocale = resolveUiLocale(prefs.uiLanguage, app.getLocale());
    guardOverlay = new RecordingOverlay(
      (action) => send({ action }),
      () => send({ action: "unavailable" }),
      (reason) => send({ action: "shown", reason }),
    );
    win.webContents.setBackgroundThrottling(false);
  }
  if (view.paused) {
    stopWatchingCalls?.();
    stopWatchingCalls = undefined;
  } else if (guardPreferences.callDetection && !stopWatchingCalls) {
    stopWatchingCalls = watchMeetingCalls(
      () => send({ action: "call-ended" }),
      () => send({ action: "call-resumed" }),
    );
  }
  guardOverlay.update({
    ...view,
    mini: guardPreferences.mini,
    locale: guardLocale,
  });
}
function secret(kind: "key" | "asrKey") {
  const path = join(app.getPath("userData"), `${kind}.encrypted`);
  return existsSync(path) ? safeStorage.decryptString(readFileSync(path)) : "";
}
function openStore(resume = false) {
  asrModels ??= new AsrModels(
    join(app.getPath("userData"), "models", asrCatalog.version),
    asrCatalog,
    (input, init) => net.fetch(String(input), init),
  );
  const resources = app.isPackaged
    ? process.resourcesPath
    : join(app.getAppPath(), ".local", "bundled");
  configureNative(resources, app.isPackaged);
  for (const tool of ["ffmpeg", "ffprobe"] as const) {
    const binary = join(
      resources,
      "media",
      process.platform === "win32" ? `${tool}.exe` : tool,
    );
    if (existsSync(binary)) process.env[tool.toUpperCase()] = binary;
  }
  mkdirSync(audioDir(), { recursive: true });
  store = new Store(join(library(), "library.sqlite"), settings);
  const localAsr = new LocalAsr(
    join(resources, "local-asr"),
    join(library(), "work"),
    asrModels,
  );
  ambient = new AmbientService(
    store,
    library,
    settings,
    (command) => {
      if (nativeAmbient) return nativeAmbient.command(command.action);
      if (win && !win.isDestroyed())
        win.webContents.send("ambient:command", command);
    },
    localAsr,
    updateAmbientTray,
    (audio, transcript, signal) =>
      services.transcribeAmbient(audio, transcript, signal),
  );
  if (useNativeCapture())
    nativeAmbient = new NativeAmbient(ambient, () => {
      stopAmbientCalls?.();
      stopAmbientCalls = undefined;
      // One fast retry after an established stream fails. Failed opens and
      // repeated faults fall back to the normal 15-second schedule.
      if (
        ambient.manuallyPaused ||
        ambient.state().status !== "recording" ||
        !currentShift ||
        Date.now() < nextFastRetry
      )
        return;
      const failedService = ambient;
      nextFastRetry = Date.now() + 15_000;
      ambientRetry = setTimeout(() => {
        if (ambient === failedService && ambient.state().status === "error")
          checkAmbientSchedule();
      }, 1000).unref();
    });
  const interrupted = store.recover();
  store.recoverAmbientSessions();
  ambient.restoreCandidate(
    store
      .ambientCandidates()
      .filter((candidate) => ["candidate", "ended"].includes(candidate.status))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .at(-1),
  );
  for (const m of store.interruptedMedia())
    if (m.capture && m.capture.status !== "complete") {
      void finishScreenCapture(m.id, true);
    } else if (
      m.status === "interrupted" &&
      m.audio?.endsWith(".wav") &&
      m.mediaType !== "video"
    ) {
      recoverRecording(
        join(audioDir(), `${m.id}-mic.wav`),
        join(audioDir(), `${m.id}-system.wav`),
        join(audioDir(), m.audio),
        m.sampleRate,
      );
    }
  services = new Services(
    store,
    audioDir(),
    settings,
    secret,
    localAsr,
    (picture) => {
      const image = nativeImage.createFromDataURL(picture);
      const size = image.getSize();
      if (image.isEmpty() || size.width * size.height > 2560 * 1440) return;
      return { ...size, pixels: image.toBitmap() };
    },
    () => net.isOnline(),
  );
  ambient.resumeTranscriptions();
  // A restored backup must never cause automatic data transmission.
  if (resume) services.resumeInterrupted(interrupted);
}
function idle() {
  if (ambient.busy) throw new Error("请先结束全天记录，并等待环境转写完成");
  if (
    recording ||
    screenRecording ||
    mediaOperations.size ||
    activeRequests > 1 ||
    services.controllers.size
  )
    throw new Error("请先结束录音，并等待后台任务和文件操作结束");
}
function noActiveMeetingJob(id: string) {
  store.activeMeeting(id);
  if (mediaOperations.has(id))
    throw new Error("正在导入或提取此会议的媒体，请稍后重试");
  if (
    store
      .all<Job>("jobs")
      .some(
        (j) => j.meetingId === id && ["queued", "running"].includes(j.status),
      )
  )
    throw new Error("请先结束此会议的后台任务");
}
function mediaFile(host: string, name: string) {
  if (
    host === "audio" &&
    /^[a-f0-9-]{36}\.(wav|mp3|m4a|mp4|ogg|webm|flac)$/i.test(name) &&
    store.hasMeetingMedia("audio", name)
  )
    return join(audioDir(), name);
  if (
    host === "frames" &&
    /^[a-f0-9-]{36}\.jpg$/i.test(name) &&
    store.hasMeetingMedia("frames", name)
  )
    return join(frameDirectory(audioDir()), name);
  if (host !== "ambient-audio" && host !== "ambient-frames") return;
  const [id, file] = name.split("/");
  if (!id || !file) return;
  return ambientMediaPath(
    host,
    name,
    host === "ambient-audio" ? store.ambientClips(id, file) : [],
    host === "ambient-frames" ? store.ambientFrames(id, file) : [],
    (sessionId) => {
      const session = store.ambientSession(sessionId);
      return session.settings.storageDirectory || join(library(), "ambient");
    },
  );
}
function finishRecording(interrupted = false) {
  if (!recording) return;
  closeRecordingGuard();
  const { id, writer } = recording;
  recording = null;
  meetingInput.abort();
  try {
    writer.close();
    const m = store.get<Meeting>("meetings", id);
    m.status = interrupted ? "interrupted" : "ready";
    store.put("meetings", m);
  } finally {
    if (quitAfterCapture) app.quit();
  }
}
function finishScreenCapture(id: string, interrupted = false): Promise<void> {
  const existing = finalizingScreens.get(id);
  if (existing) return existing;
  const work = (async () => {
    if (screenRecording?.id === id) {
      closeRecordingGuard();
      screenRecording.writer.close();
      powerSaveBlocker.stop(screenRecording.blocker);
      screenRecording = null;
    }
    screenGrant = null;
    const m = store.get<Meeting>("meetings", id);
    if (!m.capture || m.capture.status === "complete") return;
    mediaOperations.add(id);
    m.capture.status = "finalizing";
    m.capture.recovered ||= interrupted;
    m.status = "interrupted";
    store.put("meetings", m);
    try {
      const result = await finalizeScreenRecording(
        audioDir(),
        id,
        m.capture.bytes,
        AbortSignal.timeout(10 * 60 * 1000),
      );
      const latest = store.get<Meeting>("meetings", id);
      latest.audio = result.file;
      latest.video = result.video;
      latest.mediaType = "video";
      latest.status = "ready";
      latest.capture!.status = "complete";
      delete latest.capture!.error;
      store.put("meetings", latest);
      try {
        unlinkSync(capturePath(audioDir(), id));
      } catch {
        /* Finalized media is already durable. */
      }
    } catch (error) {
      const latest = store.get<Meeting>("meetings", id);
      latest.capture!.status = "failed";
      latest.capture!.error =
        error instanceof Error ? error.message : String(error);
      latest.status = "interrupted";
      store.put("meetings", latest);
    } finally {
      mediaOperations.delete(id);
    }
  })().finally(() => {
    finalizingScreens.delete(id);
    if (quitAfterCapture && !finalizingScreens.size) app.quit();
  });
  finalizingScreens.set(id, work);
  return work;
}
function requestCaptureQuit() {
  if (quitAfterCapture) return;
  quitAfterCapture = true;
  const capture = recording ?? screenRecording;
  if (!capture) return; // An already finalizing screen capture quits on completion.
  if (!win.isDestroyed()) win.webContents.send("meeting:capture-stop");
  // Allow the audio worklet's five-second flush timeout and queued IPC writes.
  setTimeout(
    () => {
      if (recording === capture) finishRecording(true);
      if (screenRecording === capture)
        void finishScreenCapture(capture.id, true);
    },
    recording ? 7000 : 5000,
  ).unref();
}
let currentShift: string | null = null;
let nextFastRetry = 0;
let ambientRetry: NodeJS.Timeout | undefined;
function startAmbient(automatic = false) {
  const prefs = settings().ambient;
  if (process.platform !== "win32")
    throw new Error("全天记录首版仅支持 Windows 11");
  if (!prefs?.enabled || !prefs.consent)
    throw new Error(
      "请先允许全天工作记录，并确认采集麦克风、系统声音和所有显示器截图",
    );
  if (
    recording ||
    screenRecording ||
    finalizingScreens.size ||
    mediaOperations.size ||
    ambient.state().meetingActive ||
    maintenance
  )
    throw new Error("请先结束当前录制或文件操作");
  if (ambient.state().sessionId) return ambient.state();
  clearTimeout(ambientRetry);
  currentShift = ambientShift(new Date(), prefs);
  if (!automatic)
    store.db.exec("DELETE FROM meta WHERE key='ambientStoppedShift'");
  const state = ambient.start();
  stopAmbientCalls?.();
  stopAmbientCalls = watchMeetingCalls(
    () => ambient.callEnded(),
    () => {},
    () => ambient.callStarted(),
    () => ambient.callLost(),
  );
  updateAmbientTray();
  return state;
}
function stopAmbient(manual = false, interrupted = false) {
  clearTimeout(ambientRetry);
  if (manual && currentShift)
    store.db
      .prepare("INSERT OR REPLACE INTO meta VALUES ('ambientStoppedShift', ?)")
      .run(currentShift);
  stopAmbientCalls?.();
  stopAmbientCalls = undefined;
  return ambient.stop(interrupted);
}
function checkAmbientSchedule() {
  if (
    process.platform !== "win32" ||
    maintenance ||
    quitting ||
    !win ||
    (!nativeAmbient && win.isDestroyed())
  )
    return;
  const prefs = settings().ambient;
  const shift = prefs && ambientShift(new Date(), prefs);
  if (ambient.state().sessionId) {
    if (!prefs?.enabled || !prefs.consent) {
      nativeAmbient?.revoke();
      stopAmbient();
    } else if (currentShift && currentShift !== shift) stopAmbient();
    else if (shift) currentShift = shift;
    return;
  }
  if (
    !shift ||
    ambient.manuallyPaused ||
    ambient.state().meetingActive ||
    !prefs?.enabled ||
    !prefs.consent ||
    recording ||
    screenRecording ||
    finalizingScreens.size ||
    mediaOperations.size ||
    powerMonitor.getSystemIdleState(300) !== "active"
  )
    return;
  if (
    store.db
      .prepare("SELECT value FROM meta WHERE key='ambientStoppedShift'")
      .get()?.value !== shift
  )
    startAmbient(true);
}
app.whenReady().then(async () => {
  openStore(true);
  createAmbientTray();
  ambient.cleanup();
  const ambientCleanupTimer = setInterval(
    () => {
      if (!maintenance) ambient.cleanup();
    },
    60 * 60 * 1000,
  );
  ambientCleanupTimer.unref();
  powerMonitor.on("lock-screen", () => ambient.screenLocked(true));
  powerMonitor.on("unlock-screen", () => ambient.screenLocked(false));
  const ambientScheduleTimer = setInterval(checkAmbientSchedule, 15_000);
  ambientScheduleTimer.unref();
  const dailySummaryTimer = setInterval(() => {
    if (maintenance) return;
    const prefs = settings().ambient;
    if (!prefs?.dailySummaryEnabled) return;
    const now = new Date();
    const [hours, minutes] = prefs.dailySummaryTime.split(":").map(Number);
    if (now.getHours() !== hours || now.getMinutes() !== minutes) return;
    const date = now.toLocaleDateString("sv-SE");
    activeRequests++;
    void generateAmbientDailySummary(store, services, date)
      .catch(() => {})
      .finally(() => {
        activeRequests--;
      });
  }, 60_000);
  dailySummaryTimer.unref();
  powerMonitor.on("suspend", () => {
    meetingInput.abort();
    const state = ambient.state();
    if (state.sessionId) stopAmbient(state.status === "paused", true);
    if (screenRecording) void finishScreenCapture(screenRecording.id, true);
    if (recording) finishRecording(true);
  });
  protocol.handle("meeting", async (req) => {
    try {
      const url = new URL(req.url),
        name = url.pathname.slice(1);
      const file = mediaFile(url.host, name);
      if (!file) return new Response(null, { status: 404 });
      const size = statSync(file).size;
      let start = 0,
        end = size - 1;
      const range = req.headers.get("range");
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (!match) return new Response(null, { status: 416 });
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), end) : end;
        if (start > end || start >= size)
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${size}` },
          });
      }
      const types: Record<string, string> = {
        ".wav": "audio/wav",
        ".mp3": "audio/mpeg",
        ".m4a": "audio/mp4",
        ".mp4": "video/mp4",
        ".ogg": "audio/ogg",
        ".webm": "video/webm",
        ".jpg": "image/jpeg",
        ".flac": "audio/flac",
      };
      return new Response(
        Readable.toWeb(
          createReadStream(file, { start, end }),
        ) as ReadableStream,
        {
          status: range ? 206 : 200,
          headers: {
            "Content-Type": types[extname(name)],
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
            ...(range
              ? { "Content-Range": `bytes ${start}-${end}/${size}` }
              : {}),
          },
        },
      );
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  const page = pathToFileURL(join(__dirname, "../dist/index.html")).href;
  session.defaultSession.setPermissionRequestHandler(
    (contents, permission, callback) =>
      callback(
        !!win &&
          !win.isDestroyed() &&
          contents === win.webContents &&
          contents.getURL() === page &&
          ["media", "display-capture"].includes(permission),
      ),
  );
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission) =>
      !!win &&
      !win.isDestroyed() &&
      contents === win.webContents &&
      contents.getURL() === page &&
      ["media", "display-capture"].includes(permission),
  );
  session.defaultSession.setDisplayMediaRequestHandler(
    async (request, callback) => {
      try {
        if (
          !win ||
          win.isDestroyed() ||
          request.frame !== win.webContents.mainFrame
        )
          return callback({});
        const generation = previewGeneration;
        if (screenSelection) {
          const selection = screenSelection;
          screenSelection = null;
          if (selection.expires < Date.now()) return callback({});
          const sources = await desktopCapturer.getSources({
            types: ["screen", "window"],
            thumbnailSize: { width: 0, height: 0 },
          });
          const source = sources.find((s) => s.id === selection.id);
          if (!source || generation !== previewGeneration) return callback({});
          screenGrant = { name: selection.name };
          return callback({
            video: source,
            ...(selection.system && request.audioRequested
              ? { audio: "loopback" as const }
              : {}),
          });
        }
        const sources = await desktopCapturer.getSources({ types: ["screen"] });
        if (generation !== previewGeneration) return callback({});
        callback(sources[0] ? { video: sources[0], audio: "loopback" } : {});
      } catch {
        callback({});
      }
    },
    { useSystemPicker: true },
  );
  // Use the same file snapshots for the renderer and its revision.
  const stateInputs = () => {
    const models =
      process.platform === "win32" ? asrModels.snapshot() : undefined;
    const prefs = settings();
    const revision = store.revision(
      models,
      prefs,
      existsSync(join(app.getPath("userData"), "key.encrypted")),
      existsSync(join(app.getPath("userData"), "asrKey.encrypted")),
    );
    return { models, prefs, revision };
  };
  const dispatch = async (
    input: unknown,
    progress?: (value: AskProgress) => void,
  ) => {
    try {
      const r = RequestSchema.parse(input);
      if (maintenance) throw new Error("正在备份或恢复，请稍后");
      activeRequests++;
      try {
        let value: unknown;
        if (nativeAmbient && r.op.startsWith("ambient.audio."))
          throw new Error("采集已由本机助手接管");
        if (
          "id" in r &&
          typeof r.id === "string" &&
          [
            "meeting.update",
            "meeting.context",
            "meeting.reloadDefaults",
            "audio.import",
            "record.start",
            "screen.start",
            "screen.recover",
            "transcript.save",
            "transcript.import",
            "analysis.notes",
            "job.start",
            "video.frame.exclude",
            "video.frame.refresh",
            "video.frame.add",
            "proposal.accept",
          ].includes(r.op)
        )
          store.activeMeeting(r.id);
        switch (r.op) {
          case "state": {
            const { models, prefs, revision } = stateInputs();
            const date = new Date().toLocaleDateString("sv-SE");
            const summaryRevision = store.summaryRevision(date);
            const capture = ambient.state();
            if (r.view && r.view !== "capture-settings")
              delete capture.activeWindow;
            const live = {
              ...(r.view &&
                (r.loadView || r.revision !== revision) && {
                  pageData: store.pageData(r.view, r.projectId),
                }),
              revision,
              summaryRevision,
              ambient: capture,
              ambientCandidate: ambient.candidate(),
            };
            if (
              r.revision === revision &&
              r.summaryRevision === summaryRevision
            ) {
              value = live;
              break;
            }
            const snapshot = {
              ...live,
              ambientDailySummary: store.ambientDailySummary(date),
            };
            if (r.revision === revision) {
              value = snapshot;
              break;
            }
            const jobs = store.jobViews();
            value = {
              ...snapshot,
              supportsCallDetection: process.platform === "win32",
              asrModels: models,
              appVersion: app.getVersion(),
              systemLocale: app.getLocale(),
              meetings: r.view ? store.meetingList(jobs) : store.meetingViews(),
              projects: store.all("projects"),
              records: store.all("records"),
              jobs,
              templates: store.templates(),
              settings: {
                ...prefs,
                hasKey: !!secret("key"),
                hasAsrKey: !!secret("asrKey"),
              },
            };
            break;
          }
          case "state.changed":
            value = r.revision !== stateInputs().revision;
            break;
          case "job.get":
            value = store.get<Job>("jobs", r.id);
            break;
          case "analysis.raw": {
            const raw = store
              .get<Meeting>("meetings", r.id)
              .analyses.find((a) => a.id === r.analysisId)?.raw;
            if (raw === undefined) throw new Error("分析不存在");
            value = raw;
            break;
          }
          case "asr.models.download":
            if (process.platform !== "win32")
              throw new Error("本地转写目前仅支持 Windows");
            asrModels.start(r.language);
            break;
          case "asr.models.cancel":
            asrModels.cancel(r.language);
            break;
          case "project.create":
            value = store.createProject(r.name);
            break;
          case "meeting.context":
            value = store.configure("meetings", r.id, r.context);
            break;
          case "project.memory":
            store.editMemory(r.id, r.itemId, r.edit);
            break;
          case "project.context":
            value = store.configure("projects", r.id, r.context);
            break;
          case "meeting.reloadDefaults":
            value = store.reloadDefaults(r.id);
            break;
          case "template.save":
            value = store.saveTemplate(r.name, r.requirements, r.id);
            break;
          case "template.delete":
            value = store.deleteTemplate(r.id);
            break;
          case "meeting.create":
            value = store.createMeeting(r.title, r.projectId, r.occurredAt);
            break;
          case "meeting.delete":
            noActiveMeetingJob(r.id);
            if (
              store
                .all<Job>("jobs")
                .some(
                  (job) =>
                    job.meetingId === r.id && services.controllers.has(job.id),
                )
            )
              throw new Error("请先结束此会议的录制和后台任务，再删除会议");
            value = store.deleteMeeting(r.id);
            break;
          case "meeting.restore":
            value = store.restoreMeeting(r.id);
            break;
          case "meeting.suggestTitles":
            noActiveMeetingJob(r.id);
            value = await suggestTitles(services, r);
            break;
          case "meeting.update": {
            noActiveMeetingJob(r.id);
            const m = store.get<Meeting>("meetings", r.id);
            if (r.projectId) store.get<Project>("projects", r.projectId);
            if (
              m.projectId !== r.projectId &&
              store
                .all<any>("records")
                .some(
                  (x) =>
                    x.meetingId === m.id ||
                    x.history.some((h: any) => h.meetingId === m.id),
                )
            )
              throw new Error("已有正式项目记录，不能迁移会议");
            Object.assign(m, { title: r.title, projectId: r.projectId });
            if (r.occurredAt !== undefined) m.occurredAt = r.occurredAt;
            store.put("meetings", m);
            value = m;
            break;
          }
          case "media.location":
            value = mediaLocation(
              audioDir(),
              store.get<Meeting>("meetings", r.id),
            );
            break;
          case "media.reveal": {
            const file = mediaLocation(
              audioDir(),
              store.get<Meeting>("meetings", r.id),
            ).files.find((f) => f.kind === r.kind);
            if (!file?.exists)
              throw new Error("文件未找到，可能已被移动或删除");
            shell.showItemInFolder(file.path);
            break;
          }
          case "audio.import": {
            noActiveMeetingJob(r.id);
            const m = store.get<Meeting>("meetings", r.id);
            if (m.audio || m.capture || m.segments.length)
              throw new Error("请新建会议导入，以保留现有原始资料");
            const result = await dialog.showOpenDialog(win, {
              properties: ["openFile"],
              filters: [
                {
                  name: uiText("录音"),
                  extensions: [
                    "wav",
                    "mp3",
                    "m4a",
                    "mp4",
                    "ogg",
                    "webm",
                    "flac",
                  ],
                },
              ],
            });
            if (!result.canceled) {
              const latest = store.get<Meeting>("meetings", r.id);
              if (latest.audio || latest.segments.length)
                throw new Error("会议内容已改变，请新建会议导入");
              noActiveMeetingJob(r.id);
              Object.assign(m, latest);
              mediaOperations.add(r.id);
              try {
                value = await importMedia(
                  store,
                  audioDir(),
                  r.id,
                  result.filePaths[0],
                );
              } finally {
                mediaOperations.delete(r.id);
              }
            }
            break;
          }
          case "ambient.start":
            value = startAmbient();
            break;
          case "ambient.stop":
            value = stopAmbient(true);
            break;
          case "ambient.meeting": {
            if (recording || screenRecording || quitAfterCapture) break;
            const generation = ++previewGeneration;
            if (!r.active) {
              meetingInput.abort();
              screenSelection = null;
              screenGrant = null;
            }
            if (!r.active && ambient.state().sessionId) {
              const prefs = settings().ambient;
              if (
                !prefs?.enabled ||
                !prefs.consent ||
                (currentShift &&
                  currentShift !== ambientShift(new Date(), prefs))
              )
                stopAmbient();
            }
            ambient.setMeetingActive(r.active);
            if (r.active) {
              await nativeAmbient?.settled();
              if (generation !== previewGeneration)
                throw new Error("已取消设备检查");
            }
            break;
          }
          case "ambient.pause":
            value = ambient.pause();
            break;
          case "ambient.resume":
            value = ambient.resume();
            break;
          case "ambient.summary":
            value = ambient.summary();
            break;
          case "ambient.errors.get":
            value = store
              .ambientEventsOnDate(r.date)
              .filter((event) => event.kind === "error")
              .sort((a, b) => a.at.localeCompare(b.at))
              .map(({ at, detail }) => ({ at, detail }));
            break;
          case "ambient.candidate.ignore":
            value = await ambient.ignoreCandidate();
            break;
          case "ambient.candidate.confirm":
            stopAmbientCalls?.();
            stopAmbientCalls = undefined;
            value = await ambient.confirmCandidate();
            break;
          case "ambient.range.preview":
            value = await ambientRange(store, library(), r);
            break;
          case "ambient.range.create":
            value = await createRangeMeeting(store, library(), r);
            if (r.candidateId && ambient.candidate()?.id === r.candidateId)
              ambient.restoreCandidate(store.ambientCandidate(r.candidateId));
            break;
          case "ambient.transcript.retry":
            value = ambient.retryTranscript(r.id);
            break;
          case "ambient.dailySummary.generate":
            value = await generateAmbientDailySummary(store, services, r.date);
            break;
          case "ambient.dailySummary.get":
            value = store.ambientDailySummary(
              r.date ?? new Date().toLocaleDateString("sv-SE"),
            );
            break;
          case "ambient.events.generate":
          case "ambient.timeline.get": {
            const timeline = store.ambientTimeline(r.date);
            await describeLegacyFrames(store, library(), timeline.blocks);
            const generate = r.op === "ambient.events.generate";
            await populateEvents(store, services, timeline, generate);
            value = generate ? undefined : timeline;
            break;
          }
          case "ambient.export": {
            const out = await dialog.showSaveDialog(win, {
              defaultPath: `ambient-${r.date}.md`,
              filters: [{ name: "Markdown", extensions: ["md"] }],
            });
            if (out.filePath)
              value = saveAmbientMarkdown(out.filePath, r.content);
            break;
          }
          case "ambient.audio.start":
            ambient.audioStarted(r.sessionId);
            break;
          case "ambient.audio.chunk":
            ambient.appendAudio(
              r.sessionId,
              r.seq,
              r.startedAt,
              r.endedAt,
              r.data,
              r.vad,
            );
            break;
          case "ambient.audio.vad":
            ambient.setVad(r.sessionId, r.vad);
            break;
          case "ambient.audio.error":
            stopAmbientCalls?.();
            stopAmbientCalls = undefined;
            ambient.audioError(r.sessionId, r.message);
            break;
          case "ambient.audio.stop":
            ambient.audioStopped(r.sessionId);
            break;
          case "record.input.prepare": {
            if (!useNativeCapture()) {
              value = null;
              break;
            }
            const generation = previewGeneration;
            await nativeAmbient?.settled();
            if (generation !== previewGeneration)
              throw new Error("已取消设备检查");
            if (
              !ambient.state().meetingActive ||
              recording ||
              screenRecording ||
              screenSelection ||
              screenGrant ||
              finalizingScreens.size ||
              quitAfterCapture ||
              quitting
            )
              throw new Error("请先结束当前录制或预览");
            value = await meetingInput.prepare();
            if (generation !== previewGeneration)
              throw new Error("已取消设备检查");
            break;
          }
          case "record.input.read":
            value = meetingInput.read(r.token);
            break;
          case "record.input.pause":
            meetingInput.setPaused(r.token, r.paused);
            break;
          case "record.start": {
            noActiveMeetingJob(r.id);
            if (
              recording ||
              screenRecording ||
              finalizingScreens.size ||
              (ambient.state().sessionId && !ambient.state().meetingActive)
            )
              throw new Error("已有录制进行中，请先结束全天记录");
            const m = store.get<Meeting>("meetings", r.id);
            if (m.audio || m.segments.length)
              throw new Error("请新建会议开始录音");
            meetingInput.validateStart(r.inputToken, r.sampleRate);
            let writer: Recording | undefined;
            try {
              writer = new Recording(
                [`${r.id}-mic.wav`, `${r.id}-system.wav`, `${r.id}.wav`].map(
                  (n) => join(audioDir(), n),
                ),
                r.sampleRate,
              );
              m.status = "recording";
              m.audio = `${r.id}.wav`;
              m.sampleRate = r.sampleRate;
              store.put("meetings", m);
            } catch (error) {
              if (r.inputToken) meetingInput.abort();
              writer?.discardEmpty();
              throw error;
            }
            recording = { id: r.id, writer };
            if (r.inputToken) meetingInput.start(writer);
            break;
          }
          case "record.chunk":
            if (meetingInput.busy || recording?.id !== r.id)
              throw new Error("录音已停止");
            try {
              recording.writer.append(r.seq, r.mic, r.system);
            } catch (e) {
              finishRecording(true);
              throw e;
            }
            break;
          case "record.stop":
            meetingInput.checkFailure(r.inputToken);
            if (recording?.id === r.id) {
              const current = recording;
              try {
                await meetingInput.stop();
              } catch (e) {
                if (recording === current) finishRecording(true);
                meetingInput.checkFailure(r.inputToken);
                throw e;
              }
              if (recording === current) finishRecording(r.interrupted);
            }
            break;
          case "record.guard":
            if ((recording ?? screenRecording)?.id === r.id)
              updateRecordingGuard(r.id, r.view);
            break;
          case "screen.sources": {
            if (process.platform !== "win32")
              throw new Error(
                "应用内录屏当前先支持 Windows；其他系统可导入录像",
              );
            const sources = await desktopCapturer.getSources({
              types: ["screen", "window"],
              thumbnailSize: { width: 320, height: 180 },
            });
            value = sources
              .filter((s) => s.id !== win.getMediaSourceId())
              .map((s) => ({
                id: s.id,
                name: s.name,
                thumbnail: s.thumbnail.toDataURL(),
                kind: s.id.startsWith("screen:") ? "screen" : "window",
              }));
            break;
          }
          case "screen.select": {
            const generation = previewGeneration;
            if (meetingInput.busy) throw new Error("请先结束当前录制或预览");
            if (process.platform !== "win32")
              throw new Error("应用内录屏当前先支持 Windows");
            if (
              recording ||
              screenRecording ||
              finalizingScreens.size ||
              (ambient.state().sessionId && !ambient.state().meetingActive)
            )
              throw new Error("已有录制进行中，请先结束全天记录");
            await Promise.all([
              mediaCommand("ffmpeg", ["-version"], AbortSignal.timeout(10000)),
              mediaCommand("ffprobe", ["-version"], AbortSignal.timeout(10000)),
            ]);
            const sources = await desktopCapturer.getSources({
              types: ["screen", "window"],
              thumbnailSize: { width: 0, height: 0 },
            });
            const source = sources.find(
              (s) => s.id === r.sourceId && s.id !== win.getMediaSourceId(),
            );
            if (!source)
              throw new Error("所选窗口或显示器已不可用，请重新选择");
            if (
              generation !== previewGeneration ||
              (ambient.state().sessionId && !ambient.state().meetingActive)
            )
              throw new Error("已取消设备检查");
            screenSelection = {
              id: source.id,
              name: source.name,
              system: r.system,
              expires: Date.now() + 60000,
            };
            screenGrant = null;
            break;
          }
          case "screen.start": {
            if (meetingInput.busy) throw new Error("请先结束当前录制或预览");
            noActiveMeetingJob(r.id);
            if (
              recording ||
              screenRecording ||
              finalizingScreens.size ||
              (ambient.state().sessionId && !ambient.state().meetingActive) ||
              !screenGrant
            )
              throw new Error("请重新检查录制来源与权限");
            const m = store.get<Meeting>("meetings", r.id);
            if (m.audio || m.capture || m.segments.length)
              throw new Error("请新建会议开始录屏");
            const writer = new ScreenRecording(audioDir(), r.id);
            screenRecording = {
              id: r.id,
              writer,
              blocker: powerSaveBlocker.start("prevent-app-suspension"),
            };
            m.capture = {
              status: "recording",
              sourceName: screenGrant.name,
              bytes: 0,
              nextSeq: 0,
            };
            m.mediaType = "video";
            m.status = "recording";
            store.put("meetings", m);
            break;
          }
          case "screen.chunk": {
            if (screenRecording?.id !== r.id)
              throw new Error("录像已停止，已保存部分将进行恢复");
            try {
              screenRecording.writer.append(r.seq, r.data);
              const m = store.get<Meeting>("meetings", r.id);
              m.capture!.bytes = screenRecording.writer.bytes;
              m.capture!.nextSeq = screenRecording.writer.nextSeq;
              store.put("meetings", m);
            } catch (error) {
              void finishScreenCapture(r.id, true);
              throw error;
            }
            break;
          }
          case "screen.stop":
            await finishScreenCapture(r.id, r.interrupted);
            value = store.get<Meeting>("meetings", r.id);
            break;
          case "screen.recover":
            noActiveMeetingJob(r.id);
            if (screenRecording || recording)
              throw new Error("请先结束当前录制");
            await finishScreenCapture(r.id, true);
            value = store.get<Meeting>("meetings", r.id);
            break;
          case "transcript.save":
            value = store.saveTranscript(
              r.id,
              r.version,
              r.segments,
              r.speakers,
            );
            break;
          case "transcript.import": {
            noActiveMeetingJob(r.id);
            const result = await dialog.showOpenDialog(win, {
              properties: ["openFile"],
              filters: [
                { name: uiText("统一转录 JSON"), extensions: ["json"] },
              ],
            });
            if (!result.canceled) {
              const raw = readFileSync(result.filePaths[0], "utf8"),
                data = JSON.parse(raw),
                m = store.get<Meeting>("meetings", r.id);
              const segments = z
                .array(SegmentSchema)
                .parse(Array.isArray(data) ? data : data.segments);
              value = store.saveTranscript(m.id, m.version, segments, {}, raw);
            }
            break;
          }
          case "analysis.notes": {
            const m = store.get<Meeting>("meetings", r.id),
              a = m.analyses.find((a) => a.id === r.analysisId);
            if (!a) throw new Error("分析不存在");
            a.editedNotes = r.notes;
            store.put("meetings", m);
            break;
          }
          case "job.start":
            if (
              process.platform !== "win32" &&
              (r.kind === "transcribeLocal" ||
                (r.kind === "transcribeAndAnalyze" &&
                  settings().asrMode === "local"))
            )
              throw new Error("本地转写目前仅支持 Windows");
            noActiveMeetingJob(r.id);
            value = services.start(
              r.id,
              r.kind,
              r.useVisuals,
              r.sourceAnalysisId,
              true,
              undefined,
              r.expectedSpeakers,
            );
            break;
          case "video.frame.exclude": {
            noActiveMeetingJob(r.id);
            const m = store.get<Meeting>("meetings", r.id),
              frame = m.video?.frames.find((f) => f.id === r.frameId);
            if (!frame) throw new Error("画面不存在");
            if (frame.excluded !== r.excluded) {
              frame.excluded = r.excluded;
              if (!r.excluded && !frame.text) {
                // Give an automatically excluded, empty observation another look.
                frame.needsRecognition = true;
                delete frame.model;
                delete frame.contentType;
              }
              m.video!.revision++;
              store.put("meetings", m);
            }
            break;
          }
          case "video.frame.refresh": {
            noActiveMeetingJob(r.id);
            const m = store.get<Meeting>("meetings", r.id);
            const frame = m.video?.frames.find((f) => f.id === r.frameId);
            if (!frame) throw new Error("画面不存在");
            if (frame.excluded) throw new Error("请先将此画面重新用于分析");
            frame.needsRecognition = true;
            m.video!.revision++;
            store.put("meetings", m);
            value = services.start(r.id, "visuals");
            break;
          }
          case "video.frame.add": {
            noActiveMeetingJob(r.id);
            const m = store.get<Meeting>("meetings", r.id);
            if (!m.video?.extracted || !m.audio || m.mediaType === "audio")
              throw new Error("请先提取关键画面");
            if (r.time >= m.video.duration || m.video.frames.length >= 1000)
              throw new Error("画面时间或数量超出范围");
            mediaOperations.add(r.id);
            try {
              const frame = await captureFrame(
                join(audioDir(), m.audio),
                frameDirectory(audioDir()),
                r.time,
                m.video.frames.find((f) => f.start > r.time)?.start ??
                  m.video.duration,
                AbortSignal.timeout(60000),
              );
              const latest = store.get<Meeting>("meetings", r.id);
              latest.video!.frames.push(frame);
              latest.video!.frames.sort((a, b) => a.start - b.start);
              latest.video!.revision++;
              store.put("meetings", latest);
              value = frame;
            } finally {
              mediaOperations.delete(r.id);
            }
            break;
          }
          case "job.retry":
            value = services.retry(r.id);
            break;
          case "job.cancel":
            await services.cancel(r.id);
            break;
          case "proposal.accept":
            value = store.accept(r.id, r.analysisId, r.index);
            break;
          case "settings.save": {
            const oldSettings = settings();
            const serviceFields = Object.keys(SettingsSchema.shape).filter(
              (key) =>
                ![
                  "uiLanguage",
                  "defaultReportLanguage",
                  "recordingGuard",
                  "ambient",
                ].includes(key),
            ) as (keyof Settings)[];
            const serviceChanged =
              serviceFields.some(
                (key) => oldSettings[key] !== r.settings[key],
              ) ||
              r.key !== undefined ||
              r.asrKey !== undefined;
            if (
              serviceChanged &&
              (services.controllers.size || activeRequests > 1)
            )
              throw new Error("请等待后台请求结束后修改服务配置");
            endpoint(r.settings.asrUrl, "health");
            endpoint(r.settings.baseUrl, "chat/completions");
            for (const kind of ["key", "asrKey"] as const)
              if (r[kind] !== undefined) {
                if (!safeStorage.isEncryptionAvailable())
                  throw new Error("系统凭据加密不可用");
                writeFileSync(
                  join(app.getPath("userData"), `${kind}.encrypted`),
                  safeStorage.encryptString(r[kind]!),
                );
              }
            writeFileSync(`${settingsPath()}.tmp`, JSON.stringify(r.settings));
            renameSync(`${settingsPath()}.tmp`, settingsPath());
            if (
              oldSettings.ambient?.remoteAsrUrl &&
              (!r.settings.ambient?.enabled ||
                !r.settings.ambient.consent ||
                !r.settings.ambient.transcriptionEnabled ||
                r.settings.ambient.remoteAsrUrl !==
                  oldSettings.ambient.remoteAsrUrl ||
                !r.settings.consent ||
                r.settings.asrMode !== oldSettings.asrMode ||
                r.settings.asrUrl !== oldSettings.asrUrl ||
                r.settings.asrProtocol !== oldSettings.asrProtocol ||
                r.settings.asrModel !== oldSettings.asrModel ||
                r.asrKey !== undefined)
            )
              ambient.cancelRemoteTranscriptions();
            if (
              ambient.state().sessionId &&
              (!r.settings.ambient?.enabled || !r.settings.ambient.consent)
            ) {
              nativeAmbient?.revoke();
              ambient.pause();
              stopAmbient(true);
            }
            if (
              !oldSettings.ambient?.transcriptionEnabled &&
              r.settings.ambient?.transcriptionEnabled
            )
              ambient.resumeTranscriptions();
            guardLocale = resolveUiLocale(
              r.settings.uiLanguage,
              app.getLocale(),
            );
            break;
          }
          case "settings.test":
            await services.chat('只输出 JSON {"ok":true}。', {
              test: "连接测试，不含会议内容",
            });
            value = "分析接口连接成功";
            break;
          case "settings.testVision": {
            // A public-domain one-pixel PNG tests the image request format without meeting data.
            await services.chat(
              '只输出 JSON {"ok":true}。',
              { test: "图片接口连接测试，不含会议内容" },
              undefined,
              [
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aETsAAAAASUVORK5CYII=",
              ],
            );
            value = "图片接口请求成功；实际小字与图表识别质量需用录像核对";
            break;
          }
          case "evidence.resolve":
            value = store.resolveEvidence(r.evidence);
            break;
          case "ask.list":
            value = store.conversations.list();
            break;
          case "ask.open":
            value = store.conversations.open(r.threadId);
            break;
          case "ask.delete":
            store.conversations.delete(r.threadId);
            break;
          case "ask": {
            const respond = (history: AskTurn[]) =>
              services.ask(r.question, r.projectId, r.meetingId, r.from, r.to, {
                full: r.full,
                progress,
                history,
              });
            value = r.threadId
              ? await store.conversations.send(
                  r.threadId,
                  r,
                  r.question,
                  !!r.full,
                  respond,
                )
              : await respond([]);
            break;
          }
          case "export": {
            const m = store.get<Meeting>("meetings", r.id),
              out = await dialog.showSaveDialog(win, {
                defaultPath: `${m.title.replace(/[<>:"/\\|?*]/g, "_")}.${r.format}`,
                filters: [{ name: r.format, extensions: [r.format] }],
              });
            if (out.filePath) {
              const assetFolder = `${basename(out.filePath)}.assets`;
              if (r.format === "md" && r.scope !== "minutes") {
                const analysis = r.analysisId
                  ? m.analyses.find((a) => a.id === r.analysisId)
                  : m.analyses.at(-1);
                const frames =
                  analysis?.visual?.frames.filter((f) =>
                    analysis.claims.some((c) =>
                      c.evidence.some((e) => e.frameId === f.id),
                    ),
                  ) ?? [];
                if (frames.length)
                  mkdirSync(join(dirname(out.filePath), assetFolder), {
                    recursive: true,
                  });
                for (const frame of frames)
                  copyFileSync(
                    join(frameDirectory(audioDir()), frame.file),
                    join(dirname(out.filePath), assetFolder, frame.file),
                  );
              }
              writeFileSync(
                out.filePath,
                r.format === "md"
                  ? markdown(m, r.analysisId, assetFolder, {
                      minutesId: r.minutesId,
                      scope: r.scope,
                    })
                  : subtitle(m),
              );
            }
            break;
          }
          case "backup": {
            idle();
            maintenance = true;
            try {
              const out = await dialog.showSaveDialog(win, {
                defaultPath: `meeting-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`,
              });
              if (out.filePath) {
                const preferences = settings();
                store.db
                  .prepare("INSERT OR REPLACE INTO meta VALUES (?,?)")
                  .run(
                    "languagePreferences",
                    JSON.stringify({
                      uiLanguage: preferences.uiLanguage ?? "system",
                      defaultReportLanguage:
                        preferences.defaultReportLanguage ?? "auto",
                    }),
                  );
                value = await backup(
                  store,
                  library(),
                  out.filePath,
                  preferences.ambient?.retentionDays,
                );
              }
            } finally {
              maintenance = false;
            }
            break;
          }
          case "restore": {
            idle();
            maintenance = true;
            try {
              const input = await dialog.showOpenDialog(win, {
                properties: ["openFile"],
                filters: [{ name: uiText("会议备份"), extensions: ["gz"] }],
              });
              if (!input.canceled) {
                const staging = await stageRestore(
                  input.filePaths[0],
                  library(),
                );
                store.close();
                try {
                  value = activateRestore(staging, library());
                } finally {
                  openStore();
                }
                const preferences = store.db
                  .prepare(
                    "SELECT value FROM meta WHERE key='languagePreferences'",
                  )
                  .get();
                if (preferences) {
                  const restored = SettingsSchema.pick({
                    uiLanguage: true,
                    defaultReportLanguage: true,
                  }).parse(JSON.parse(preferences.value as string));
                  writeFileSync(
                    `${settingsPath()}.tmp`,
                    JSON.stringify({ ...settings(), ...restored }),
                  );
                  renameSync(`${settingsPath()}.tmp`, settingsPath());
                }
              }
            } finally {
              maintenance = false;
            }
            break;
          }
        }
        return { ok: true, value };
      } finally {
        activeRequests--;
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return { ok: false, error, errorMessage: describeMessage(error) };
    }
  };
  ipcMain.handle(
    "meeting:request",
    async (event, input, requestId?: string) => {
      if (
        !win ||
        win.isDestroyed() ||
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame ||
        event.senderFrame.url !== page
      )
        return { ok: false, error: "未授权的界面" };
      const frame = event.senderFrame;
      return dispatch(
        input,
        requestId
          ? (value) => {
              if (!frame.detached && frame.url === page)
                frame.send("meeting:ask-progress", requestId, value);
            }
          : undefined,
      );
    },
  );
  if (!app.isPackaged && process.env.MEETING_DEV_BROWSER === "1") {
    const fixtureFiles: Record<string, string | undefined> = {
      july: process.env.MEETING_DEV_FIXTURE_JULY,
      august: process.env.MEETING_DEV_FIXTURE_AUGUST,
    };
    const bridge = await startDevBridge({
      dist: join(__dirname, "../dist"),
      userData: app.getPath("userData"),
      dispatch: async (input) => {
        if (
          (input as { op?: string })?.op === "record.guard" ||
          (input as { op?: string })?.op?.startsWith("record.input.") ||
          (input as { inputToken?: string })?.inputToken ||
          (input as { op?: string })?.op?.startsWith("screen.")
        )
          return { ok: false, error: "请在桌面应用中录屏" };
        if ((input as { op?: string })?.op !== "dev.audio.import")
          return dispatch(input);
        try {
          const r = z
            .object({
              op: z.literal("dev.audio.import"),
              fixture: z.enum(["july", "august"]),
              id: z.string().uuid(),
            })
            .strict()
            .parse(input);
          if (maintenance) throw new Error("正在备份或恢复");
          noActiveMeetingJob(r.id);
          const file = fixtureFiles[r.fixture];
          if (!file || extname(file).toLowerCase() !== ".mp4")
            throw new Error("此开发音频未在启动环境中授权");
          const m = store.get<Meeting>("meetings", r.id);
          if (m.audio || m.segments.length || recording?.id === r.id)
            throw new Error("请新建会议导入");
          activeRequests++;
          mediaOperations.add(r.id);
          try {
            return {
              ok: true,
              value: await importMedia(store, audioDir(), r.id, file),
            };
          } finally {
            activeRequests--;
            mediaOperations.delete(r.id);
          }
        } catch (e) {
          return {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          };
        }
      },
      audio: (name) => mediaFile("audio", name),
      frame: (name) => mediaFile("frames", name),
    });
    app.once("before-quit", () => bridge.close());
  }
  await createMainWindow();
});

async function createMainWindow() {
  const icon = join(__dirname, "../dist/app-icon.png");
  if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(icon);
  win = new BrowserWindow({
    icon,
    width: 1440,
    height: 960,
    minWidth: 1060,
    minHeight: 720,
    backgroundColor: "#f6f7fc",
    show: false,
    title: uiText("会议手记"),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once("ready-to-show", () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const detachPreview = () => {
    previewGeneration++;
    meetingInput.abort();
    screenSelection = null;
    screenGrant = null;
    if (!recording && !screenRecording && !quitting)
      ambient.setMeetingActive(false);
  };
  win.webContents.on("render-process-gone", () => {
    closeRecordingGuard();
    if (recording) finishRecording(true);
    if (screenRecording) void finishScreenCapture(screenRecording.id, true);
    detachPreview();
    if (!quitting && !win.isDestroyed()) win.reload();
  });
  win.webContents.on("did-start-navigation", (event) => {
    if (!event.isMainFrame || event.isSameDocument) return;
    if (recording && meetingInput.busy) finishRecording(true);
    detachPreview();
  });
  win.on("closed", detachPreview);
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  const window = win;
  let confirming = false;
  win.on("close", (e) => {
    const capture = recording ?? screenRecording;
    const busy = !!capture || !!finalizingScreens.size;
    const id = ambient.state().sessionId;
    if (
      !busy &&
      (quitting ||
        background ||
        !nativeAmbient ||
        !id ||
        ambient.state().status === "stopping")
    )
      return;
    e.preventDefault();
    if (confirming || quitAfterCapture) return;
    confirming = true;
    // A synchronous dialog would stall the PCM pipe and block privacy checks.
    const options: Electron.MessageBoxOptions = busy
      ? {
          type: "question",
          buttons: [
            recording ? uiText("继续录音") : uiText("继续录制"),
            uiText("保存并退出"),
          ],
          defaultId: 0,
          cancelId: 0,
          message: recording
            ? uiText("会议仍在录音，是否保存并退出？")
            : uiText("录像仍在录制或整理，是否保存并退出？"),
        }
      : {
          type: "question",
          buttons: [
            uiText("后台继续记录"),
            uiText("停止并退出"),
            uiText("取消"),
          ],
          defaultId: 2,
          cancelId: 2,
          message: uiText("全天记录已开启。关闭窗口后是否继续在托盘运行？"),
          detail: uiText(
            "后台模式会按设置采集麦克风、系统声音和屏幕截图。可从托盘暂停或停止。",
          ),
        };
    void dialog
      .showMessageBox(window, options)
      .then(({ response }) => {
        if (window.isDestroyed() || quitting) return;
        const active = recording ?? screenRecording;
        if (active && active !== capture) {
          if (response === 1)
            setImmediate(() => {
              if (!window.isDestroyed() && !quitting) window.close();
            });
          return;
        }
        if (response === 1) app.quit();
        else if (!busy && response === 0 && id === ambient.state().sessionId) {
          background = true;
          window.close();
        }
      })
      .catch(() => {})
      .finally(() => {
        confirming = false;
      });
  });
  await win.loadFile(join(__dirname, "../dist/index.html"));
}
app.on("window-all-closed", () => {
  if (!background && !quitting) app.quit();
});
app.on("before-quit", (e) => {
  quitting = true;
  if (recording || screenRecording || finalizingScreens.size) {
    e.preventDefault();
    requestCaptureQuit();
    return;
  }
  stopAmbientCalls?.();
  stopAmbientCalls = undefined;
  meetingInput.abort();
  if (ambient?.state().sessionId && nativeAmbient) {
    e.preventDefault();
    ambient.stop();
    void nativeAmbient.settled().finally(() => {
      nativeAmbient?.abort();
      app.quit();
    });
    return;
  }
  if (ambient?.state().sessionId) ambient.stop(true);
  closeProbes();
  services?.controllers.forEach((controller) => controller.abort());
  asrModels?.close();
});
