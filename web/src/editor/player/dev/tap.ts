/**
 * An AudioWorklet tap for the dev harness: records, per render quantum, the audio-clock time
 * and the first and last sample of the ramp channel reaching one deck's source node. From
 * that, `contentAt(t)` says which source time was entering the graph at audio time t.
 */
import { rampToMs } from "./signals";

const PROCESSOR = `
class RampTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = []; }
  process(inputs) {
    const input = inputs[0];
    const ch = input && (input[1] || input[0]);
    if (ch && ch.length > 0) {
      this.buf.push(currentTime, ch[0], ch[ch.length - 1], ch.length);
      if (this.buf.length >= 4 * 32) { this.port.postMessage(this.buf); this.buf = []; }
    }
    return true;
  }
}
registerProcessor("ramp-tap", RampTap);
`;

let moduleUrl: string | null = null;

interface Block {
  t: number;
  first: number;
  last: number;
  n: number;
}

export class RampTap {
  private blocks: Block[] = [];

  private constructor(private readonly sampleRate: number) {}

  static async attach(context: AudioContext, source: AudioNode): Promise<RampTap> {
    moduleUrl ??= URL.createObjectURL(new Blob([PROCESSOR], { type: "text/javascript" }));
    await context.audioWorklet.addModule(moduleUrl);
    const node = new AudioWorkletNode(context, "ramp-tap", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    const sink = context.createGain();
    sink.gain.value = 0;
    source.connect(node);
    node.connect(sink);
    sink.connect(context.destination);
    const tap = new RampTap(context.sampleRate);
    node.port.onmessage = (event: MessageEvent<number[]>) => {
      const data = event.data;
      for (let i = 0; i + 3 < data.length; i += 4) {
        tap.blocks.push({ t: data[i] ?? 0, first: data[i + 1] ?? 0, last: data[i + 2] ?? 0, n: data[i + 3] ?? 128 });
      }
      // Keep ~5 s.
      if (tap.blocks.length > 2000) tap.blocks.splice(0, tap.blocks.length - 2000);
    };
    return tap;
  }

  /**
   * The source time (ms) entering the graph at audio time `t` (s), near `nearMs`; null if
   * the deck wasn't playing then (silence, or not yet recorded).
   */
  contentAt(t: number, nearMs: number): number | null {
    const dt = 1 / this.sampleRate;
    for (const b of this.blocks) {
      const end = b.t + b.n * dt;
      if (t < b.t || t >= end) continue;
      const a = rampToMs(b.first, nearMs);
      const z = rampToMs(b.last, a);
      const span = z - a;
      // A playing deck moves ~(n-1)/sampleRate per block (times the rate); silence doesn't.
      if (span <= 0 || span > 50) return null;
      return a + (span * (t - b.t)) / ((b.n - 1) * dt);
    }
    return null;
  }
}
