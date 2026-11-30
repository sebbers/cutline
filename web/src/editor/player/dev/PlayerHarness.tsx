/**
 * DEV ONLY: a real-browser harness for the player (C9's manual QA step, and boundary timing
 * measurements). Served by the Vite dev server at /src/editor/player/dev/harness.html; it is
 * not an input of the production build.
 *
 * It plays a synthesised test signal (or a clip made with ./make-clips.sh) through the real
 * player clock with a fixed set of cuts, and logs every join. In "measure" mode an AudioWorklet
 * taps each deck before and after its gain and reads back, for every output sample, the
 * source time it came from (a position ramp on the right channel) and the gain applied. It
 * reports CUT LEAKAGE: any sample from inside a cut played with gain above 0.01 (C9's worst
 * failure: a cut word being heard), per join and in total; and where each deck really was
 * when its fade-out ended / fade-in began.
 *
 * `?auto=1` loads and plays at once (for headless Chrome with autoplay allowed) and sets
 * `window.__playerHarness` when the edit has played to the end.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { Edit, Media, Transcript } from "../../../api/types";
import { computeTimeline, type Cut, type Timeline } from "../../../timeline/timeline";
import { createEditorStore, type EditorStore } from "../../core/store";
import { createPlayerClock } from "../createPlayerClock";
import { browserEnv } from "../env";
import { PlayerBar } from "../PlayerBar";
import type { BoundaryEvent } from "../playerClock";
import { PlayerVideo } from "../PlayerVideo";
import { synthesizeWav, type SignalKind } from "./signals";
import { LeakTap, type Leak } from "./tap";

const DURATION_MS = 20_000;
const NO_CUTS: readonly (readonly [number, number])[] = [];

/** Removed source spans: long ranges, a 13 ms cut, 150 and 60 ms kept ranges, a cut at the end. */
const PRESETS: Record<string, readonly (readonly [number, number])[]> = {
  mixed: [
    [2000, 2500],
    [4000, 4013],
    [5000, 6000],
    [6150, 6400],
    [6460, 7000],
    [7300, 7310],
    [9000, 12000],
    [14000, 20000],
  ],
  "cut at start": [
    [0, 700],
    [3000, 3400],
    [6000, 9000],
  ],
  "many short": Array.from({ length: 30 }, (_, i) => [600 + i * 600, 600 + i * 600 + 250] as const),
};

interface Row {
  index: number;
  event: BoundaryEvent;
  /**
   * Measured at the graph from the ramp, in ms, like the event's element-clock errors: out =
   * the old deck's source time when its fade-out ended minus the planned end (must be ≤ 0);
   * in = the new deck's source time when its fade-in began minus the planned start (must be
   * ≥ 0).
   */
  audibleOutMs: number | null;
  audibleInMs: number | null;
  /** Cut audio heard around this join: ms of samples, and the highest gain among them. */
  leakMs: number;
  leakMaxGain: number;
}

export interface HarnessResult {
  rows: Row[];
  /** Every run of cut audio heard (gain > 0.01), wherever it happened. */
  leaks: Leak[];
  done: boolean;
  sampleRate: number | null;
  outputLatencyMs: number | null;
  userAgent: string;
}

declare global {
  interface Window {
    __playerHarness?: HarnessResult;
  }
}

function timelineFor(removed: readonly (readonly [number, number])[], durationMs: number): Timeline {
  const cuts: Cut[] = removed.map(([a, b]) => ({ kind: "pause", gap: 0, start_ms: a, end_ms: b }));
  return computeTimeline({ words: [], duration_ms: durationMs, cuts });
}

function storeFor(media: Media, cuts: Cut[]): EditorStore {
  const now = new Date().toISOString();
  const transcript: Transcript = { id: "harness", media_id: media.id, model: "none", version: 1, created_at: now, words: [] };
  const edit: Edit = { project_id: media.project_id, revision: 0, cuts, base_transcript_version: null, transcript_id: null };
  return createEditorStore({ media, transcript, edit });
}

const fmt = (x: number | null) => (x === null ? "—" : x.toFixed(2));

type Session = { clock: ReturnType<typeof createPlayerClock>; store: EditorStore };

/** A one-value external store: the effect publishes the session it started, React reads it. */
function createSlot<T>() {
  let value: T | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: T | null) => {
      value = next;
      for (const l of [...listeners]) l();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function PlayerHarness() {
  const params = new URLSearchParams(window.location.search);
  const auto = params.get("auto") === "1";
  const rate = Number(params.get("rate") ?? "1");
  const [signal, setSignal] = useState<SignalKind | "file">((params.get("signal") as SignalKind | null) ?? "measure");
  const [file, setFile] = useState(params.get("clip") ?? "./clips/tone.mp4");
  const [preset, setPreset] = useState(params.get("preset") ?? "mixed");
  const removed = PRESETS[preset] ?? NO_CUTS;
  const timeline = useMemo(() => timelineFor(removed, DURATION_MS), [removed]);

  return (
    <main style={{ maxWidth: "70rem", margin: "1rem auto", padding: "0 1rem", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: "1.4rem" }}>Player harness (dev only)</h1>
      <p>
        Kept ranges: {timeline.kept.map(([a, b]) => `${a}–${b}`).join(", ")} ({timeline.total_ms} ms of {DURATION_MS} ms).
      </p>
      <div style={{ display: "flex", gap: "1rem", flexWrap: "wrap", alignItems: "center" }}>
        <label>
          Signal{" "}
          <select
            value={signal}
            onChange={(e) => {
              setSignal(e.currentTarget.value as SignalKind | "file");
            }}
          >
            <option value="measure">measure (sine + position ramp)</option>
            <option value="listen">listen (1 kHz sine)</option>
            <option value="file">file (from make-clips.sh)</option>
          </select>
        </label>
        {signal === "file" && (
          <label>
            Clip{" "}
            <input
              value={file}
              onChange={(e) => {
                setFile(e.currentTarget.value);
              }}
            />
          </label>
        )}
        <label>
          Cuts{" "}
          <select
            value={preset}
            onChange={(e) => {
              setPreset(e.currentTarget.value);
            }}
          >
            {Object.keys(PRESETS).map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
      </div>
      <HarnessSession key={`${signal}|${file}|${preset}`} signal={signal} file={file} removed={removed} auto={auto} rate={rate} />
    </main>
  );
}

function HarnessSession({
  signal,
  file,
  removed,
  auto,
  rate,
}: {
  signal: SignalKind | "file";
  file: string;
  removed: readonly (readonly [number, number])[];
  auto: boolean;
  rate: number;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [leaks, setLeaks] = useState<Leak[]>([]);
  const [slot] = useState(createSlot<Session>);
  const editRef = useRef<(() => void) | null>(null);
  const session = useSyncExternalStore(slot.subscribe, slot.get, slot.get);

  useEffect(() => {
    const guardParam = new URLSearchParams(window.location.search).get("guardMs");
    const guardOverride = guardParam === null ? null : Number(guardParam);
    const url = signal === "file" ? new URL(file, window.location.href).href : URL.createObjectURL(synthesizeWav(signal, DURATION_MS / 1000));
    const isVideo = signal === "file" && /\.(mp4|webm|mov)$/i.test(file);
    const now = new Date().toISOString();
    const media: Media = {
      id: "harness",
      project_id: "harness",
      mime: isVideo ? "video/mp4" : "audio/wav",
      original_filename: "harness",
      size_bytes: 0,
      state: "ready",
      created_at: now,
      updated_at: now,
      duration_ms: DURATION_MS,
      has_video: isVideo,
      playback_url: url,
    };
    const cuts: Cut[] = removed.map(([a, b]) => ({ kind: "pause", gap: 0, start_ms: a, end_ms: b }));
    const store = storeFor(media, cuts);
    const result: HarnessResult = { rows: [], leaks: [], done: false, sampleRate: null, outputLatencyMs: null, userAgent: navigator.userAgent };
    const tapMap = new Map<number, LeakTap>();
    let audio: AudioContext | null = null;
    // What counts as cut: the edit's cuts, or nothing while "Play original" is on.
    let kept: readonly (readonly [number, number])[] = store.getState().timeline.kept;
    const env = browserEnv({
      onDeckSource: (context, source, gain, deck) => {
        audio = context;
        result.sampleRate = context.sampleRate;
        result.outputLatencyMs = (("outputLatency" in context ? context.outputLatency : 0) + context.baseLatency) * 1000;
        if (signal !== "measure") return;
        void LeakTap.attach(context, source, gain, deck, (leak) => {
          console.warn("[player-harness] CUT AUDIO HEARD", JSON.stringify(leak));
          result.leaks = [...result.leaks, leak];
          setLeaks(result.leaks);
        }).then((tap) => {
          tap.setKept(kept, DURATION_MS);
          tapMap.set(deck, tap);
        });
      },
    });
    let index = 0;
    const timers = new Set<number>();
    const clock = createPlayerClock({
      media,
      timeline: store.getState().timeline,
      getPlaybackUrl: () => Promise.resolve(url),
      env,
      // `?guardMs=-8` (a positive control): fade-outs end 8 ms INTO each cut, which the leak
      // tap must report. Never use outside this harness.
      ...(guardOverride === null ? {} : { config: { guardMs: guardOverride } }),
      onBoundary: (event) => {
        const i = index++;
        const at = audio?.currentTime ?? 0;
        // Let the taps' blocks for the join arrive, then measure.
        const timer = window.setTimeout(() => {
          timers.delete(timer);
          const from = tapMap.get(event.fromDeck);
          const to = tapMap.get(event.toDeck);
          const audibleOutMs = event.outAt !== null && from ? subtract(from.contentAt(event.outAt), event.plannedEndMs) : null;
          const audibleInMs = event.inAt !== null && to ? subtract(to.contentAt(event.inAt), event.plannedStartMs) : null;
          // Leaks around this join: from 150 ms before it was planned to settle to 150 ms after.
          const lo = Math.min(event.outAt ?? at, at) - 0.15;
          const hi = Math.max(event.inAt ?? at, at) + 0.15;
          const near = result.leaks.filter((l) => l.to >= lo && l.from <= hi);
          const rate = result.sampleRate ?? 48_000;
          const leakMs = near.reduce((sum, l) => sum + (l.samples / rate) * 1000, 0);
          const leakMaxGain = near.reduce((m, l) => Math.max(m, l.maxGain), 0);
          const row: Row = { index: i, event, audibleOutMs, audibleInMs, leakMs, leakMaxGain };
          console.info("[player-harness]", JSON.stringify(row));
          result.rows = [...result.rows, row];
          if (event.kind === "end") {
            result.done = true;
            window.__playerHarness = result;
          }
          setRows(result.rows);
        }, 300);
        timers.add(timer);
      },
    });
    slot.set({ clock, store });
    if (rate !== 1) clock.setRate(rate);
    // The timeline the clock plays ("Cut 300 ms just ahead" replaces it during playback).
    let current = store.getState().timeline;
    const everything: readonly (readonly [number, number])[] = [[0, DURATION_MS]];
    const offControls = clock.subscribeControls(() => {
      const next = clock.controls.original ? everything : current.kept;
      if (next !== kept) {
        kept = next;
        for (const tap of tapMap.values()) tap.setKept(kept, DURATION_MS);
      }
    });
    editRef.current = () => {
      const pos = Math.round(clock.state.sourceMs);
      const more = [...removed, [pos + 60, pos + 360] as const].sort((a, b) => a[0] - b[0]);
      current = timelineFor(more, DURATION_MS);
      clock.setTimeline(current);
      if (!clock.controls.original) {
        kept = current.kept;
        for (const tap of tapMap.values()) tap.setKept(kept, DURATION_MS);
      }
    };
    let startTimer = 0;
    if (auto) {
      const start = () => {
        if (clock.state.ready) clock.play();
        else startTimer = window.setTimeout(start, 50);
      };
      start();
    }
    return () => {
      offControls();
      editRef.current = null;
      window.clearTimeout(startTimer);
      for (const t of timers) window.clearTimeout(t);
      clock.dispose();
      if (signal !== "file") URL.revokeObjectURL(url);
      slot.set(null);
    };
  }, [signal, file, removed, auto, rate, slot]);

  const crossfades = rows.filter((r) => r.event.kind === "crossfade");
  const audible = crossfades.flatMap((r) => [r.audibleOutMs, r.audibleInMs]).filter((x): x is number => x !== null);
  const element = crossfades.flatMap((r) => [r.event.outErrorMs, r.event.inErrorMs]).filter((x): x is number => x !== null);
  const maxAbs = (xs: number[]) => (xs.length === 0 ? null : Math.max(...xs.map(Math.abs)));
  const sampleRate = 48_000;
  const leakTotalMs = leaks.reduce((sum, l) => sum + (l.samples / sampleRate) * 1000, 0);
  const leakMaxGain = leaks.reduce((m, l) => Math.max(m, l.maxGain), 0);

  return (
    <>
      {session !== null && (
        <>
          {session.clock.controls.hasVideo && (
            <div style={{ maxWidth: "36rem", margin: "1rem 0" }}>
              <PlayerVideo store={session.store} clock={session.clock} aspect="16:9" />
            </div>
          )}
          <div style={{ margin: "1rem 0" }}>
            <PlayerBar store={session.store} clock={session.clock} />
          </div>
          <button
            type="button"
            onClick={() => {
              editRef.current?.();
            }}
          >
            Cut 300 ms just ahead (an edit during playback)
          </button>
        </>
      )}
      <p>
        {crossfades.length} crossfades, {rows.filter((r) => r.event.kind === "jump").length} jumps. Max |error|: element clocks{" "}
        {fmt(maxAbs(element))} ms, at the graph {fmt(maxAbs(audible))} ms.
      </p>
      {signal === "measure" && (
        <p role="status" style={{ fontWeight: 600, color: leaks.length === 0 ? "inherit" : "#b00020" }}>
          Cut audio heard (gain &gt; 0.01): {leaks.length === 0 ? "none" : `${leaks.length} runs, ${fmt(leakTotalMs)} ms in all, max gain ${fmt(leakMaxGain)}`}
          {leaks.length > 0 &&
            ` (first at source ${leaks[0]?.fromMs.toFixed(1) ?? ""}–${leaks[0]?.toMs.toFixed(1) ?? ""} ms on deck ${String(leaks[0]?.deck ?? "")})`}
        </p>
      )}
      <table style={{ borderCollapse: "collapse", fontSize: "0.85rem", fontVariantNumeric: "tabular-nums" }}>
        <thead>
          <tr>
            {["#", "kind", "ranges", "end → start (ms)", "elem out", "elem in", "graph out", "graph in", "gap", "predicted", "cut heard (ms)", "max gain"].map((h) => (
              <th key={h} style={{ textAlign: "left", padding: "0.2rem 0.6rem", borderBottom: "1px solid #888" }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ index, event, audibleOutMs, audibleInMs, leakMs, leakMaxGain: rowGain }) => (
            <tr key={index} style={leakMs > 0 ? { color: "#b00020", fontWeight: 600 } : undefined}>
              <td style={{ padding: "0.2rem 0.6rem" }}>{index}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>
                {event.kind}
                {event.reason === undefined ? "" : ` (${event.reason})`}
              </td>
              <td style={{ padding: "0.2rem 0.6rem" }}>
                {event.fromRange} → {event.toRange}
              </td>
              <td style={{ padding: "0.2rem 0.6rem" }}>
                {event.plannedEndMs} → {event.plannedStartMs}
              </td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(event.outErrorMs)}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(event.inErrorMs)}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(audibleOutMs)}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(audibleInMs)}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(event.gapMs)}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(event.predictedErrorMs)}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(leakMs)}</td>
              <td style={{ padding: "0.2rem 0.6rem" }}>{fmt(rowGain)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function subtract(a: number | null, b: number): number | null {
  return a === null ? null : a - b;
}
