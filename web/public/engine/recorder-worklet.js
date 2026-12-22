// Copies the microphone's samples to the page, block by block, for recording.
class RecorderProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      this.port.postMessage(input.map((channel) => channel.slice()));
    }
    return true;
  }
}
registerProcessor('recorder-processor', RecorderProcessor);
