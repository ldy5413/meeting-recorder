import { BrowserWindow, screen } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  OverlayAction,
  OverlayState,
  Reminder,
} from "../shared/recording-guard";

const page = join(__dirname, "../dist/recording-overlay.html");
const mini = { width: 226, height: 66 };
const prompt = { width: 368, height: 212 };

/** A top-level window so minimizing the recorder leaves the controls available. */
export class RecordingOverlay {
  private window?: BrowserWindow;
  private state?: OverlayState;
  private ready = false;
  private hideMini = false;
  private failed = false;
  private revision = 0;
  private awaitingPaint?: NodeJS.Timeout;

  constructor(
    private onAction: (action: OverlayAction) => void,
    private onUnavailable?: () => void,
    private onDisplayed?: (reason: Reminder) => void,
  ) {}

  update(state: OverlayState) {
    if (this.failed) return;
    const { locale, elapsed, paused, mini, reminder, remaining } = state;
    const changed = !this.window || reminder !== this.state?.reminder;
    // Send only display data to the overlay, never meeting metadata or settings.
    this.state = { locale, elapsed, paused, mini, reminder, remaining };
    if (!reminder && (!mini || this.hideMini)) return this.destroy();
    try {
      const win = this.window ?? this.create();
      if (changed) {
        this.revision++;
        this.position(win);
        clearTimeout(this.awaitingPaint);
        this.awaitingPaint = setTimeout(() => this.unavailable(), 5000);
      }
      if (this.ready) this.render(win);
    } catch {
      this.unavailable();
    }
  }

  close() {
    this.destroy();
    this.state = undefined;
    this.hideMini = this.failed = false;
  }

  private destroy() {
    clearTimeout(this.awaitingPaint);
    this.awaitingPaint = undefined;
    const win = this.window;
    this.window = undefined;
    this.ready = false;
    if (win && !win.isDestroyed()) win.destroy();
  }

  private unavailable() {
    this.failed = true;
    this.destroy();
    this.onUnavailable?.();
  }

  private position(win: BrowserWindow) {
    const size = this.state?.reminder ? prompt : mini;
    const bounds = win.isVisible() ? win.getBounds() : undefined;
    const { workArea } = bounds
      ? screen.getDisplayMatching(bounds)
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    // Keep the right and bottom edges anchored when a dragged bar expands.
    const right = workArea.x + workArea.width;
    const bottom = workArea.y + workArea.height;
    const x = (bounds ? bounds.x + bounds.width : right - 16) - size.width;
    const y = (bounds ? bounds.y + bounds.height : bottom - 16) - size.height;
    win.setBounds({
      x: Math.max(workArea.x, Math.min(x, right - size.width)),
      y: Math.max(workArea.y, Math.min(y, bottom - size.height)),
      ...size,
    });
  }

  private render(win: BrowserWindow) {
    win.webContents.send("overlay:state", this.state, this.revision);
  }

  private create() {
    const win = new BrowserWindow({
      ...(this.state?.reminder ? prompt : mini),
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      webPreferences: {
        preload: join(__dirname, "recording-overlay-preload.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.window = win;
    if (process.platform !== "darwin") win.setMenu(null);
    win.setAlwaysOnTop(true, "screen-saver");
    if (process.platform === "win32" || process.platform === "darwin")
      win.setContentProtection(true);
    const fail = () => {
      if (win === this.window) this.unavailable();
    };
    win.on("unresponsive", fail);
    win.on("closed", fail);
    win.on("hide", () => {
      if (this.state?.reminder) fail();
    });
    win.on("close", (event) => {
      if (this.window !== win) return;
      event.preventDefault();
      if (this.state?.reminder) this.onAction("continue");
      else {
        this.hideMini = true;
        this.destroy();
      }
    });
    const contents = win.webContents;
    contents.on("preload-error", fail);
    contents.on("render-process-gone", fail);
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.ipc.on("overlay:event", (event, revision, action) => {
      if (
        this.window !== win ||
        revision !== this.revision ||
        event.senderFrame !== contents.mainFrame ||
        event.senderFrame.url !== pathToFileURL(page).href
      )
        return;
      const reason = this.state?.reminder;
      if (action === "painted" && this.awaitingPaint) {
        clearTimeout(this.awaitingPaint);
        this.awaitingPaint = undefined;
        if (!win.isVisible()) win.showInactive();
        if (!win.isVisible()) return fail();
        if (reason) this.onDisplayed?.(reason);
      } else if (
        action === "stop" ||
        (reason && action === "continue") ||
        (!reason && action === (this.state?.paused ? "resume" : "pause"))
      )
        this.onAction(action);
    });
    void win
      .loadFile(page)
      .then(() => {
        if (this.window !== win) return;
        this.ready = true;
        this.render(win);
      })
      .catch(fail);
    return win;
  }
}
