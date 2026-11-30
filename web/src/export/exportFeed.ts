/**
 * Live state of a project's exports, for the export dialog.
 *
 * Holds the exports (newest first) and, for each one rendering, the progress of its job.
 * While any export is queued or rendering it listens to `/v1/events` (ExportEvent for
 * the state, JobEvent for the progress of the export's `job_id`) and polls
 * GET /v1/exports/{id} for those exports whenever the stream isn't live: before it has
 * opened, after it errors, or when nothing (not even a ping) arrived for `staleMs`. A
 * lost stream is retried every `reconnectMs`. When nothing is in flight, everything stops.
 *
 * Snapshots can arrive out of order, so an export older (by updated_at) than the one held
 * is ignored. Framework-free; React reads it with useSyncExternalStore (useExportFeed).
 */
import { UnauthorizedError, describeError } from "../api/errors";
import type { Export, Job, ServerEvent } from "../api/types";
import { EVENTS_PATH, PING_EVENT, isFresh, type EventSourceFactory, type EventSourceLike } from "../projects/live/mediaFeed";

export type ExportFeedMode = "idle" | "live" | "polling";

export interface ExportFeedSnapshot {
  /** Newest first. */
  exports: readonly Export[];
  /** export id → 0..1 progress of its render job, when the worker reports one. */
  progress: ReadonlyMap<string, number>;
  mode: ExportFeedMode;
  /** The last polling error, cleared by the next success. */
  error: string | null;
}

export interface ExportFeedOptions {
  projectId: string;
  createEventSource: EventSourceFactory;
  fetchExport: (exportId: string, signal: AbortSignal) => Promise<Export>;
  eventsUrl?: string;
  staleMs?: number;
  pollMs?: number;
  reconnectMs?: number;
}

export const DEFAULT_STALE_MS = 30_000;
export const DEFAULT_POLL_MS = 3_000;
export const DEFAULT_RECONNECT_MS = 10_000;

export function isActive(e: Export): boolean {
  return e.state === "queued" || e.state === "rendering";
}

function parseEvent(data: unknown): ServerEvent | null {
  if (typeof data !== "string") return null;
  try {
    const value: unknown = JSON.parse(data);
    if (typeof value !== "object" || value === null || !("type" in value)) return null;
    if (value.type === "export" && "export" in value) return value as ServerEvent;
    if (value.type === "job" && "job" in value) return value as ServerEvent;
    return null;
  } catch {
    return null;
  }
}

function byNewest(a: Export, b: Export): number {
  return Date.parse(b.created_at) - Date.parse(a.created_at);
}

export class ExportFeed {
  private snapshot: ExportFeedSnapshot = { exports: [], progress: new Map(), mode: "idle", error: null };
  private readonly listeners = new Set<() => void>();
  private source: EventSourceLike | null = null;
  private live = false;
  private started = false;
  private staleTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pollController: AbortController | null = null;
  private readonly staleMs: number;
  private readonly pollMs: number;
  private readonly reconnectMs: number;

  constructor(private readonly options: ExportFeedOptions) {
    this.staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.reconnectMs = options.reconnectMs ?? DEFAULT_RECONNECT_MS;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ExportFeedSnapshot => this.snapshot;

  start(): void {
    this.started = true;
    this.reconcile();
  }

  stop(): void {
    this.started = false;
    this.halt();
  }

  /** Add or refresh exports (a list fetch, a create's answer). Older copies are ignored. */
  upsert(exports: readonly Export[]): void {
    let next = [...this.snapshot.exports];
    let progress = this.snapshot.progress;
    let changed = false;
    for (const incoming of exports) {
      if (incoming.project_id !== this.options.projectId) continue;
      const i = next.findIndex((x) => x.id === incoming.id);
      const current = i >= 0 ? next[i] : undefined;
      // Some publishers leave job_id out; keep the one we know so JobEvent progress still matches.
      const e: Export =
        incoming.job_id == null && current?.job_id != null ? { ...incoming, job_id: current.job_id } : incoming;
      if (current !== undefined && (current === incoming || !isFresh(e, current))) continue;
      if (current !== undefined && current.updated_at === e.updated_at && current.state === e.state) continue;
      changed = true;
      if (i >= 0) next[i] = e;
      else next.push(e);
      if (!isActive(e) && progress.has(e.id)) {
        const without = new Map(progress);
        without.delete(e.id);
        progress = without;
      }
    }
    if (!changed) return;
    next = next.sort(byNewest);
    this.update({ exports: next, progress });
  }

  private update(patch: Partial<ExportFeedSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
    this.reconcile();
  }

  private hasActive(): boolean {
    return this.snapshot.exports.some(isActive);
  }

  /** Run the stream and polling only while started and something is in flight. */
  private reconcile(): void {
    if (!this.started || !this.hasActive()) {
      if (this.source !== null || this.pollTimer !== undefined || this.reconnectTimer !== undefined) this.halt();
      return;
    }
    if (this.source === null && this.reconnectTimer === undefined) this.openStream();
    if (!this.live) this.startPolling();
  }

  private halt(): void {
    this.closeStream();
    this.stopPolling();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.snapshot.mode !== "idle") {
      this.snapshot = { ...this.snapshot, mode: "idle" };
      for (const listener of [...this.listeners]) listener();
    }
  }

  // --- SSE -------------------------------------------------------------------------------

  private openStream(): void {
    this.closeStream();
    const source = this.options.createEventSource(this.options.eventsUrl ?? EVENTS_PATH);
    this.source = source;
    const mine = (fn: (event: Event) => void) => (event: Event) => {
      if (this.source === source) fn(event);
    };
    source.addEventListener("open", mine(() => {
      this.onAlive();
      void this.poll(); // catch up on what changed before the stream existed
    }));
    source.addEventListener("error", mine(() => {
      this.onLost();
    }));
    const onMessage = mine((event) => {
      this.onAlive();
      const parsed = parseEvent((event as MessageEvent<unknown>).data);
      if (parsed !== null) this.apply(parsed);
    });
    for (const type of ["export", "job", "message"]) source.addEventListener(type, onMessage);
    source.addEventListener(PING_EVENT, mine(() => {
      this.onAlive();
    }));
    this.armStaleTimer();
  }

  private closeStream(): void {
    clearTimeout(this.staleTimer);
    this.staleTimer = undefined;
    this.live = false;
    if (this.source !== null) {
      const source = this.source;
      this.source = null;
      source.close();
    }
  }

  private armStaleTimer(): void {
    clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => {
      this.onLost();
    }, this.staleMs);
  }

  private onAlive(): void {
    this.armStaleTimer();
    if (!this.live) {
      this.live = true;
      this.stopPolling();
      this.update({ mode: "live" });
    }
  }

  private onLost(): void {
    this.closeStream();
    if (!this.started) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.reconcile();
    }, this.reconnectMs);
    this.startPolling();
  }

  private apply(event: ServerEvent): void {
    if (event.type === "export") this.upsert([event.export]);
    else if (event.type === "job") this.applyJob(event.job);
  }

  private applyJob(job: Job): void {
    if (job.kind !== "export") return;
    const target = this.snapshot.exports.find((e) => e.job_id === job.id);
    if (target === undefined || !isActive(target)) return;
    if (job.state === "dead" || job.state === "succeeded") {
      // The export row has (or soon has) its final state; fetch it in case its event was missed.
      void this.poll();
      return;
    }
    if (typeof job.progress === "number" && this.snapshot.progress.get(target.id) !== job.progress) {
      const progress = new Map(this.snapshot.progress);
      progress.set(target.id, job.progress);
      this.update({ progress });
    }
  }

  // --- Polling ---------------------------------------------------------------------------

  private startPolling(): void {
    if (this.pollTimer !== undefined) return;
    this.pollTimer = setInterval(() => void this.poll(), this.pollMs);
    if (this.snapshot.mode !== "polling") this.update({ mode: "polling" });
  }

  private stopPolling(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.pollController?.abort();
    this.pollController = null;
  }

  private async poll(): Promise<void> {
    if (!this.started || this.pollController !== null) return;
    const controller = new AbortController();
    this.pollController = controller;
    const aborted = () => controller.signal.aborted;
    try {
      const fresh: Export[] = [];
      for (const e of this.snapshot.exports.filter(isActive)) {
        try {
          fresh.push(await this.options.fetchExport(e.id, controller.signal));
        } catch (error) {
          if (aborted()) return;
          if (error instanceof UnauthorizedError) {
            this.stop();
            return;
          }
          this.update({ error: describeError(error) });
        }
        if (aborted()) return;
      }
      if (this.snapshot.error !== null && fresh.length > 0) this.update({ error: null });
      this.upsert(fresh);
    } finally {
      if (this.pollController === controller) this.pollController = null;
    }
  }
}
