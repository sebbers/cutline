/**
 * Live processing status for one media item.
 *
 * Listens to `/v1/events` (SSE). If the stream errors, or nothing arrives for `staleMs`,
 * it closes the stream and polls GET /v1/media/{id} (and the last known job) instead, while
 * retrying the stream every `reconnectMs`. Once a stream opens again, polling stops after
 * one catch-up poll. Everything stops when the media is ready or failed.
 *
 * Framework-free, so tests drive it with a fake EventSource and fake timers; React reads it
 * through `useSyncExternalStore` (see useMediaFeed).
 */
import { UnauthorizedError, describeError } from "../../api/errors";
import type { Job, Media, ServerEvent } from "../../api/types";

export const EVENTS_PATH = "/v1/events";

/** The parts of EventSource the feed uses, so tests can pass a fake. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export const browserEventSource: EventSourceFactory = (url) => new EventSource(url, { withCredentials: true });

export type FeedMode = "connecting" | "live" | "polling" | "stopped";

export interface FeedSnapshot {
  media: Media | null;
  /** The most recent job for this media's project that the feed has seen. */
  job: Job | null;
  mode: FeedMode;
  /** The last polling error, cleared by the next success. */
  error: string | null;
}

export interface MediaFeedOptions {
  mediaId: string;
  /** A job to follow from the start, e.g. the probe job that upload complete returned. */
  jobId?: string | null;
  initialMedia?: Media | null;
  createEventSource: EventSourceFactory;
  fetchMedia: (mediaId: string, signal: AbortSignal) => Promise<Media>;
  fetchJob: (jobId: string, signal: AbortSignal) => Promise<Job>;
  eventsUrl?: string;
  staleMs?: number;
  pollMs?: number;
  reconnectMs?: number;
}

export const DEFAULT_STALE_MS = 30_000;
export const DEFAULT_POLL_MS = 3_000;
export const DEFAULT_RECONNECT_MS = 10_000;

export function isTerminal(media: Media | null): boolean {
  return media?.state === "ready" || media?.state === "failed";
}

function parseEvent(data: unknown): ServerEvent | null {
  if (typeof data !== "string") return null;
  try {
    const value: unknown = JSON.parse(data);
    if (typeof value !== "object" || value === null || !("type" in value)) return null;
    const type = value.type;
    if (type === "media" && "media" in value) return value as ServerEvent;
    if (type === "job" && "job" in value) return value as ServerEvent;
    if (type === "export" && "export" in value) return value as ServerEvent;
    return null;
  } catch {
    return null;
  }
}

export class MediaFeed {
  private snapshot: FeedSnapshot;
  private readonly listeners = new Set<() => void>();
  private source: EventSourceLike | null = null;
  private jobId: string | null;
  private staleTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pollController: AbortController | null = null;
  private started = false;

  private readonly staleMs: number;
  private readonly pollMs: number;
  private readonly reconnectMs: number;

  constructor(private readonly options: MediaFeedOptions) {
    this.jobId = options.jobId ?? null;
    this.snapshot = { media: options.initialMedia ?? null, job: null, mode: "connecting", error: null };
    this.staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.reconnectMs = options.reconnectMs ?? DEFAULT_RECONNECT_MS;
  }

  // useSyncExternalStore API
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): FeedSnapshot => this.snapshot;

  start(): void {
    if (this.started) return;
    this.started = true;
    if (isTerminal(this.snapshot.media)) {
      this.update({ mode: "stopped" });
      return;
    }
    this.update({ mode: "connecting" });
    this.openStream();
  }

  stop(): void {
    this.started = false;
    this.closeStream();
    this.stopPolling();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.snapshot.mode !== "stopped") this.update({ mode: "stopped" });
  }

  /** Follow a new job id (e.g. after upload complete). */
  followJob(jobId: string): void {
    this.jobId = jobId;
  }

  private update(patch: Partial<FeedSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
    if (this.started && isTerminal(this.snapshot.media)) this.stop();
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
      this.onStreamOpen();
    }));
    source.addEventListener("error", mine(() => {
      this.onStreamLost();
    }));
    const onMessage = mine((event) => {
      this.onStreamMessage(event);
    });
    for (const type of ["media", "job", "export", "message"]) source.addEventListener(type, onMessage);
    this.armStaleTimer();
  }

  private closeStream(): void {
    clearTimeout(this.staleTimer);
    this.staleTimer = undefined;
    if (this.source !== null) {
      const source = this.source;
      this.source = null;
      source.close();
    }
  }

  private armStaleTimer(): void {
    clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => {
      this.onStreamLost();
    }, this.staleMs);
  }

  private onStreamOpen(): void {
    this.armStaleTimer();
    const wasPolling = this.pollTimer !== undefined;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.stopPolling();
    this.update({ mode: "live" });
    // Catch up on anything that changed while the stream was down.
    if (wasPolling) void this.poll();
  }

  private onStreamMessage(event: Event): void {
    this.armStaleTimer();
    if (this.snapshot.mode !== "live") {
      this.stopPolling();
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      this.update({ mode: "live" });
    }
    const parsed = parseEvent((event as MessageEvent<unknown>).data);
    if (parsed !== null) this.apply(parsed);
  }

  private onStreamLost(): void {
    this.closeStream();
    if (!this.started) return;
    this.startPolling();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.started) this.openStream();
    }, this.reconnectMs);
  }

  private apply(event: ServerEvent): void {
    if (event.type === "media") {
      if (event.media.id === this.options.mediaId) this.update({ media: event.media });
      return;
    }
    if (event.type === "job") {
      const { job } = event;
      const projectId = this.snapshot.media?.project_id;
      const ours = job.id === this.jobId || (projectId !== undefined && job.project_id === projectId);
      if (!ours) return;
      this.jobId = job.id;
      this.update({ job });
    }
  }

  // --- Polling ---------------------------------------------------------------------------

  private startPolling(): void {
    if (this.pollTimer === undefined) {
      this.pollTimer = setInterval(() => void this.poll(), this.pollMs);
      this.update({ mode: "polling" });
      void this.poll();
    }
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
    try {
      const media = await this.options.fetchMedia(this.options.mediaId, controller.signal);
      const jobId = this.jobId;
      const job = jobId === null ? this.snapshot.job : await this.options.fetchJob(jobId, controller.signal);
      if (controller.signal.aborted) return;
      this.update({ media, job, error: null });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof UnauthorizedError) {
        this.stop();
        return;
      }
      this.update({ error: describeError(error) });
    } finally {
      if (this.pollController === controller) this.pollController = null;
    }
  }
}
