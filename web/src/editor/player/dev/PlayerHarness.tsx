/**
 * DEV ONLY: a real-browser harness for the player (C9's manual QA step, and boundary timing
 * measurements). Served by the Vite dev server at /src/editor/player/dev/harness.html; it is
 * not an input of the production build.
 *
 * It plays a synthesised test signal (or a clip made with ./make-clips.sh) through the real
 * player clock with a fixed set of cuts, and logs every join. In "measure" mode an AudioWorklet
 * taps each deck before its gain and reads back the source time reaching the audio graph from
 * a ramp on the right channel, so each crossfade's error is measured where it is heard, not
 * just on the element clocks.
 *
 * `?auto=1` loads and plays at once (for headless Chrome with autoplay allowed) and sets
 * `window.__playerHarness` when the edit has played to the end.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import type { Edit, Media, Transcript } from "../../../api/types";
import { computeTimeline, type Cut, type Timeline } from "../../../timeline/timeline";
import { createEditorStore, type EditorStore } from "../../core/store";
import { createPlayerClock } from "../createPlayerClock";
import { browserEnv } from "../env";
import { PlayerBar } from "../PlayerBar";
import type { BoundaryEvent } from "../playerClock";
import { PlayerVideo } from "../PlayerVideo";
import { synthesizeWav, type SignalKind } from "./signals";
import { RampTap } from "./tap";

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
   * Measured at the graph input from the ramp, in ms, like the event's element-clock errors:
   * out = old deck's source time at the fade-out centre minus the planned end (positive: cut
   * audio heard); in = new deck's source time at the fade-in centre minus the planned start
   * (positive: kept audio skipped; negative: cut audio heard).
   */
  audibleOutMs: number | null;
  audibleInMs: number | null;
}

export interface HarnessResult {
  rows: Row[];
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
  const [slot] = useState(createSlot<Session>);
  const session = useSyncExternalStore(slot.subscribe, slot.get, slot.get);

  useEffect(() => {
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
    const result: HarnessResult = { rows: [], done: false, sampleRate: null, outputLatencyMs: null, userAgent: navigator.userAgent };
    const tapMap = new Map<number, RampTap>();
    const env = browserEnv({
      onDeckSource: (context, source, deck) => {
        result.sampleRate = context.sampleRate;
        result.outputLatencyMs = (("outputLatency" in context ? context.outputLatency : 0) + context.baseLatency) * 1000;
        if (signal !== "measure") return;
        void RampTap.attach(context, source).then((tap) => {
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
      onBoundary: (event) => {
        const i = index++;
        // Let the taps' blocks for the join arrive, then measure.
        const timer = window.setTimeout(() => {
          timers.delete(timer);
          const from = tapMap.get(event.fromDeck);
          const to = tapMap.get(event.toDeck);
          const audibleOutMs =
            event.outAt !== null && from ? subtract(from.contentAt(event.outAt, event.plannedEndMs), event.plannedEndMs) : null;
          const audibleInMs =
            event.inAt !== null && to ? subtract(to.contentAt(event.inAt, event.plannedStartMs), event.plannedStartMs) : null;
          const row: Row = { index: i, event, audibleOutMs, audibleInMs };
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
    let startTimer = 0;
    if (auto) {
      const start = () => {
        if (clock.state.ready) clock.play();
        else startTimer = window.setTimeout(start, 50);
      };
      start();
    }
    return () => {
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
        </>
      )}
      <p>
        {crossfades.length} crossfades, {rows.filter((r) => r.event.kind === "jump").length} jumps. Max |error|: element clocks{" "}
        {fmt(maxAbs(element))} ms, audible (graph input) {fmt(maxAbs(audible))} ms.
      </p>
      <table style={{ borderCollapse: "collapse", fontSize: "0.85rem", fontVariantNumeric: "tabular-nums" }}>
        <thead>
          <tr>
            {["#", "kind", "ranges", "end → start (ms)", "elem out", "elem in", "audible out", "audible in", "gap", "predicted"].map((h) => (
              <th key={h} style={{ textAlign: "left", padding: "0.2rem 0.6rem", borderBottom: "1px solid #888" }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ index, event, audibleOutMs, audibleInMs }) => (
            <tr key={index}>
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
