// The AudioContext supplies mono at 16 kHz. Transfer 40 ms at a time,
// including the last short block on stop. Nothing is routed to the speakers.
class Microphone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(640);
    this.length = 0;
    this.port.onmessage = ({ data }) => {
      if (data === 'cut') {
        this.length = 0;
        this.port.postMessage('cut');
        return;
      }
      if (this.length) this.port.postMessage(this.buffer.slice(0, this.length));
      this.port.postMessage(null);
    };
  }
  process(inputs) {
    const data = inputs[0]?.[0];
    if (data) for (const sample of data) {
      this.buffer[this.length++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      if (this.length === this.buffer.length) {
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Int16Array(640);
        this.length = 0;
      }
    }
    return true;
  }
}
registerProcessor("editor-microphone", Microphone);
