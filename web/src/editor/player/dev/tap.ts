/**
 * An AudioWorklet tap for the dev harness, one per deck. Input 0 is the deck's source (before
 * its gain), input 1 its gain node's output. From the "measure" signal's position ramp it
 * knows, for every sample, the source time and the gain applied to it, and reports:
 * - leaks: runs of samples whose source time lies in a CUT while the gain is above EPSILON
 *   (cut audio being heard: C9's worst failure);
 * - blocks: per render quantum, the audio time and source time, so the main thread can ask
 *   where the deck was at any moment (`contentAt`).
 */
import { RAMP_FLOOR } from "./signals";

const EPSILON = 0.01;

/** A run of consecutive cut samples heard. */
export interface LeakRun {
  /** Audio-clock times (s) of the first and last leaking sample. */
  from: number;
  to: number;
  samples: number;
  maxGain: number;
  /** Source times (ms) heard. */
  fromMs: number;
  toMs: number;
}

export interface TapState {
  kept: readonly (readonly [number, number])[];
  durationMs: number;
  floor: number;
  epsilon: number;
  run: LeakRun | null;
  blocks: number[];
}

export type TapMessage = { leak: LeakRun } | { blocks: number[] };

/**
 * One render quantum: `pre` is the ramp channel before the deck's gain, `post` after it.
 * Self-contained (it runs inside the worklet from its source text): no outside references.
 */
export function processQuantum(
  state: TapState,
  pre: Float32Array | undefined,
  post: Float32Array | undefined,
  time: number,
  sampleRate: number,
  emit: (message: TapMessage) => void,
): void {
  const flush = () => {
    if (state.run !== null) emit({ leak: state.run });
    state.run = null;
  };
  if (pre !== undefined && pre.length > 0) {
    const n = pre.length;
    const toMs = (v: number) => ((v - state.floor) / (1 - state.floor)) * state.durationMs;
    const first = pre[0] ?? 0;
    const last = pre[n - 1] ?? 0;
    const playing = first >= state.floor * 0.5;
    state.blocks.push(time, playing ? toMs(first) : -1, playing ? toMs(last) : -1, n);
    for (let i = 0; i < n; i += 1) {
      const v = pre[i] ?? 0;
      if (v < state.floor * 0.5) {
        flush(); // a paused deck: silence
        continue;
      }
      const gain = post === undefined ? 1 : Math.abs((post[i] ?? 0) / v);
      const ms = toMs(v);
      const kept = state.kept.some(([a, b]) => ms >= a && ms < b);
      if (gain > state.epsilon && !kept) {
        const t = time + i / sampleRate;
        state.run ??= { from: t, to: t, samples: 0, maxGain: 0, fromMs: ms, toMs: ms };
        state.run.to = t;
        state.run.samples += 1;
        state.run.toMs = ms;
        state.run.maxGain = Math.max(state.run.maxGain, gain);
      } else {
        flush();
      }
    }
  }
  if (state.blocks.length >= 4 * 32) {
    emit({ blocks: state.blocks });
    state.blocks = [];
  }
}

const PROCESSOR = `
const processQuantum = ${processQuantum.toString()};
class LeakTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.state = { kept: [], durationMs: 1, floor: ${RAMP_FLOOR}, epsilon: ${EPSILON}, run: null, blocks: [] };
    this.port.onmessage = (e) => { this.state.kept = e.data.kept; this.state.durationMs = e.data.durationMs; };
  }
  process(inputs) {
    const pre = inputs[0] && (inputs[0][1] || inputs[0][0]);
    const post = inputs[1] && (inputs[1][1] || inputs[1][0]);
    processQuantum(this.state, pre, post, currentTime, sampleRate, (m) => this.port.postMessage(m));
    return true;
  }
}
registerProcessor("leak-tap", LeakTap);
`;

let moduleUrl: string | null = null;

export interface Leak extends LeakRun {
  deck: number;
}

interface Block {
  t: number;
  first: number;
  last: number;
  n: number;
}

export class LeakTap {
  private blocks: Block[] = [];
  readonly leaks: Leak[] = [];
  private readonly node: AudioWorkletNode;

  private constructor(
    node: AudioWorkletNode,
    private readonly sampleRate: number,
    private readonly deck: number,
    private readonly onLeak: (leak: Leak) => void,
  ) {
    this.node = node;
  }

  static async attach(
    context: AudioContext,
    source: AudioNode,
    gain: AudioNode,
    deck: number,
    onLeak: (leak: Leak) => void,
  ): Promise<LeakTap> {
    moduleUrl ??= URL.createObjectURL(new Blob([PROCESSOR], { type: "text/javascript" }));
    await context.audioWorklet.addModule(moduleUrl);
    const node = new AudioWorkletNode(context, "leak-tap", { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1] });
    const sink = context.createGain();
    sink.gain.value = 0;
    source.connect(node, 0, 0);
    gain.connect(node, 0, 1);
    node.connect(sink);
    sink.connect(context.destination);
    const tap = new LeakTap(node, context.sampleRate, deck, onLeak);
    node.port.onmessage = (event: MessageEvent<TapMessage>) => {
      const message = event.data;
      if ("leak" in message) {
        const full = { ...message.leak, deck: tap.deck };
        tap.leaks.push(full);
        tap.onLeak(full);
      } else {
        const { blocks } = message;
        for (let i = 0; i + 3 < blocks.length; i += 4) {
          tap.blocks.push({ t: blocks[i] ?? 0, first: blocks[i + 1] ?? -1, last: blocks[i + 2] ?? -1, n: blocks[i + 3] ?? 128 });
        }
        if (tap.blocks.length > 2000) tap.blocks.splice(0, tap.blocks.length - 2000);
      }
    };
    return tap;
  }

  /** Tell the worklet which source ranges are kept (call on every edit). */
  setKept(kept: readonly (readonly [number, number])[], durationMs: number): void {
    this.node.port.postMessage({ kept, durationMs });
  }

  /** The source time (ms) entering the graph at audio time `t` (s), or null if the deck was silent. */
  contentAt(t: number): number | null {
    const dt = 1 / this.sampleRate;
    for (const b of this.blocks) {
      if (t < b.t || t >= b.t + b.n * dt) continue;
      if (b.first < 0 || b.last < 0) return null;
      return b.first + ((b.last - b.first) * (t - b.t)) / ((b.n - 1) * dt);
    }
    return null;
  }
}
