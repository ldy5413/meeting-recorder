// Feed independent mono inputs to the local detector, never to the speakers.
// The recorder and video encoder keep their own clocks and original samples.
class SpeechFrames extends AudioWorkletProcessor {
  constructor({ numberOfInputs }) {
    super();
    this.frames = Array.from(
      { length: numberOfInputs },
      () => new Float32Array(sampleRate / 5),
    );
    this.offset = 0;
    this.port.onmessage = ({ data }) => {
      this.active = data;
      this.offset = 0;
    };
  }
  process(inputs) {
    if (!this.active) return true;
    if (inputs.some((input) => !input[0]?.length)) {
      this.offset = 0;
      return true;
    }
    const length = inputs[0][0].length;
    for (let pos = 0; pos < length;) {
      const n = Math.min(length - pos, this.frames[0].length - this.offset);
      for (let i = 0; i < inputs.length; i++) {
        const mono = inputs[i][0];
        this.frames[i].set(
          n === length ? mono : mono.subarray(pos, pos + n),
          this.offset,
        );
      }
      this.offset += n;
      pos += n;
      if (this.offset === this.frames[0].length) {
        this.port.postMessage({ frames: this.frames, at: currentTime });
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("speech-frames", SpeechFrames);
