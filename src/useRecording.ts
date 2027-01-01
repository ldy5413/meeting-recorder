import { useEffect, useRef, useState } from "react";
import type { Bridge, State } from "../shared/types";
import {
  guardDefaults,
  type GuardControl,
  type GuardView,
} from "../shared/recording-guard";
import { t } from "./i18n";
import type { RecordOptions } from "./RecordPanel";
import { Recorder } from "./recorder";
import { ScreenRecorder } from "./screen-recorder";
import { RecordingGuard } from "./recording-guard";

function hasAudio(recorder: Recorder | ScreenRecorder) {
  return (
    (recorder instanceof Recorder && !!recorder.inputToken) ||
    recorder.streams.some((stream) => stream.getAudioTracks().length > 0)
  );
}

export function useRecording(
  api: Bridge,
  state: State | null,
  refresh: () => Promise<void>,
  setError: (message: string) => void,
  setNotice: (message: string) => void,
  setMeetingActive: (active: boolean) => Promise<void>,
) {
  const [recordState, setRecordState] = useState<
    "idle" | "recording" | "paused" | "saving"
  >("idle");
  const [levels, setLevels] = useState([0, 0]);
  const [captureName, setCaptureName] = useState("");
  const [recordTransition, setRecordTransition] = useState(false);
  const [view, setView] = useState<GuardView>({ elapsed: 0, paused: false });
  const recorder = useRef<Recorder | ScreenRecorder | null>(null);
  const guard = useRef<RecordingGuard | null>(null);
  const lastView = useRef<GuardView | null>(null);
  const transitioning = useRef(false);
  const saving = useRef(false);
  const saved = state?.settings.recordingGuard ?? guardDefaults;
  const preferences = state?.supportsCallDetection
    ? saved
    : { ...saved, callDetection: false };

  const stop = async ({
    notice,
    transcribe,
    minutes,
  }: { notice?: string; transcribe?: boolean; minutes?: boolean } = {}) => {
    const current = recorder.current;
    if (!current || saving.current) return;
    saving.current = true;
    guard.current = null;
    setRecordState("saving");
    try {
      await current.stop().finally(releaseDevices);
      if (minutes && current.id) {
        await api.invoke({
          op: "job.start",
          id: current.id,
          kind: "recordingMinutes",
        });
      } else if (transcribe && current.id) {
        await api.invoke({
          op: "job.start",
          id: current.id,
          kind: "transcribeLocal",
        });
        setNotice(t("录制已保存，已提交本地转录任务。"));
      } else if (notice) setNotice(notice);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      recorder.current = null;
      saving.current = false;
      setRecordState("idle");
      await refresh().catch((error) => setError(error.message));
    }
  };

  const publish = () => {
    const active = guard.current,
      id = recorder.current?.id;
    if (!active || !id || transitioning.current) return;
    const next = active.view(),
      previous = lastView.current;
    if (next.remaining === 0) {
      void stop({ notice: t("已在倒计时结束后自动保存录制。") });
      return;
    }
    if (
      previous &&
      previous.elapsed === next.elapsed &&
      previous.paused === next.paused &&
      previous.speechUnavailable === next.speechUnavailable &&
      previous.reminder === next.reminder &&
      previous.remaining === next.remaining
    )
      return;
    lastView.current = next;
    setView(next);
    if (api.onGuardControl)
      void api.invoke({ op: "record.guard", id, view: next }).catch(() => {
        if (active !== guard.current) return;
        active.control({ action: "unavailable" });
        setNotice(t("悬浮窗不可用，本次录制已改为仅在应用内提醒。"));
      });
  };

  const togglePause = async (pause: boolean) => {
    const current = recorder.current;
    if (
      !current ||
      current.stopping ||
      transitioning.current ||
      current.paused === pause
    )
      return;
    transitioning.current = true;
    setRecordTransition(true);
    guard.current?.control({ action: "continue" });
    try {
      if (pause) await current.pause();
      else await current.resume();
      if (!current.stopping) {
        guard.current?.setPaused(pause);
        setRecordState(pause ? "paused" : "recording");
      }
    } catch (error) {
      setError((error as Error).message);
    } finally {
      transitioning.current = false;
      setRecordTransition(false);
      publish();
    }
  };
  const control = (event: GuardControl) => {
    if (!guard.current) return;
    if (event.action === "stop") return void stop();
    if (event.action === "pause" || event.action === "resume")
      return void togglePause(event.action === "pause");
    if (event.action === "unavailable")
      setNotice(t("悬浮窗不可用，本次录制已改为仅在应用内提醒。"));
    guard.current.control(event);
    publish();
  };
  useEffect(() => {
    const listener = () => void stop();
    window.addEventListener("meeting-stop-request", listener);
    const unsubscribe = api.onGuardControl?.((id, event) => {
      if (recorder.current?.id === id) control(event);
    });
    return () => {
      window.removeEventListener("meeting-stop-request", listener);
      unsubscribe?.();
    };
  }, [api]);
  useEffect(() => {
    if (recordState !== "recording") return;
    const timer = setInterval(publish, 250);
    return () => clearInterval(timer);
  }, [recordState]);
  useEffect(() => {
    const active = state?.meetings.find((m) => m.id === recorder.current?.id);
    if (!guard.current || !active) return;
    if (
      recorder.current instanceof ScreenRecorder
        ? active.capture && active.capture.status !== "recording"
        : active.audio && active.status === "interrupted"
    )
      void stop();
  }, [state, recordState]);

  const releaseDevices = () =>
    setMeetingActive(false).catch((error) => setError(error.message));
  const releasing = useRef(Promise.resolve());
  const generation = useRef(0);
  const reset = () => {
    generation.current++;
    const previous = recorder.current;
    recorder.current = null;
    setCaptureName("");
    if (previous)
      releasing.current = previous.dispose().finally(releaseDevices);
    return releasing.current;
  };
  const prepare = async (options: RecordOptions) => {
    const released = reset();
    const attempt = generation.current;
    await released;
    if (generation.current !== attempt) throw new Error(t("已取消设备检查"));
    const failed = (message: string) => {
      if (recorder.current !== current) return;
      setError(message);
      if (current.stopping) void stop();
    };
    const sample = (speech: boolean | null) => {
      if (recorder.current === current) guard.current?.sample(speech);
    };
    const listen =
      preferences.silence || preferences.callDetection ? sample : undefined;
    const windowEnded = () => {
      if (recorder.current === current)
        void stop({ notice: t("所选窗口已关闭，录像已保存。") });
    };
    const current = options.screen
      ? new ScreenRecorder(api, setLevels, failed, listen, windowEnded)
      : new Recorder(api, setLevels, failed, listen);
    recorder.current = current;
    try {
      await setMeetingActive(true);
      if (recorder.current !== current) throw new Error(t("已取消设备检查"));
      if (current instanceof ScreenRecorder) {
        setCaptureName(options.sourceName);
        await current.prepare(options);
      } else
        await current.prepare(
          options.deviceId,
          options.system,
          options.microphone,
        );
      if (recorder.current !== current) throw new Error(t("已取消设备检查"));
      return current instanceof ScreenRecorder ? current.preview : undefined;
    } catch (error) {
      if (recorder.current === current) await reset();
      throw error;
    }
  };
  const start = async (id: string, autoStop: boolean) => {
    const current = recorder.current;
    if (!current) throw new Error(t("设备检查已结束，请重新检查"));
    try {
      await current.start(id);
      if (recorder.current !== current || current.stopping) return;
    } catch (error) {
      if (recorder.current === current) await reset();
      throw error;
    }
    guard.current = new RecordingGuard(
      { ...preferences, autoStop },
      undefined,
      hasAudio(current),
    );
    lastView.current = null;
    setRecordState("recording");
    publish();
  };
  return {
    recordState,
    recordTransition,
    levels,
    captureName,
    recordingId: recorder.current?.id,
    canGenerateMinutes: !!(
      state?.settings.consent &&
      state.settings.model.trim() &&
      (state.settings.asrMode !== "local" || state.asrModels) &&
      recorder.current &&
      hasAudio(recorder.current)
    ),
    canTranscribeLocally:
      !!state?.asrModels && !!recorder.current && hasAudio(recorder.current),
    view,
    preferences,
    prepare,
    start,
    reset,
    stop,
    togglePause,
    keepRecording: () => control({ action: "continue" }),
  };
}
