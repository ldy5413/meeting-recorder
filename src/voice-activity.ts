import { createWebrtcValidator } from "auditok-webrtcvad";

/** A separate adaptive noise model per source avoids masking a quiet speaker. */
export async function createSpeechDetector(inputCount: number) {
  const validators = await Promise.all(
    Array.from({ length: inputCount }, () =>
      createWebrtcValidator({ sampleRate: 48000, mode: 1, aggregation: "any" }),
    ),
  );
  return (frames: Float32Array[]): boolean | null => {
    if (
      !inputCount ||
      frames.length !== inputCount ||
      frames.some(
        (frame) => frame.length !== 9600 || !frame.every(Number.isFinite),
      )
    )
      return null;
    // Feed every frame even after a match to keep all noise models up to date.
    const results = validators.map((classify, index) =>
      classify([frames[index]]),
    );
    return results.includes(true);
  };
}
