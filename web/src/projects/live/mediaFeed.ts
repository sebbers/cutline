/**
 * Live processing status for one media item.
 *
 * Listens to `/v1/events` (SSE). The server sends a named `ping` event every 15 s, which only
 * proves the stream is alive. If the stream errors, or nothing (not even a ping) arrives for
 * `staleMs`, it closes the stream and polls GET /v1/media/{id} (and the followed job) instead,
 * while retrying the stream every `reconnectMs`. Every time a stream opens, including the
 * first, it runs one catch-up poll and polling stops. Everything stops at ready or failed.
 *
 * Snapshots can arrive out of order (a slow poll racing an event), so a media or job whose
 * `updated_at` is older than the one already held is ignored.
 *
 * Framework-free, so tests drive it with a fake EventSource and fake timers; React reads it
 * through `useSyncExternalStore` (see useMediaFeed).
 */
import { UnauthorizedError, describeError } from "../../api/errors";
import type { Job, Media, ServerEvent } from "../../api/types";

export const EVENTS_PATH = "/v1/events";
/** The server's keep-alive event. Not part of ServerEvent; it carries no data we use. */
export const PING_EVENT = "ping";
/** The jobs that drive a media item's processing state. */
const FOLLOWED_KINDS: ReadonlySet<Job["kind"]> = new Set(["probe", "transcribe"]);

/** False when `next` is older than `current` (by updated_at). Unparseable times are accepted. */
export function isFresh(next: { updated_at: string }, current: { updated_at: string } | null): boolean {
  if (current === null) return true;
  const a = Date.parse(next.updated_at);
  const b = Date.parse(current.updated_at);
  return Number.isNaN(a) || Number.isNaN(b) || a >= b;
}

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
    source.addEventListener(PING_EVENT, mine(() => {
      this.onStreamAlive();
    }));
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
    this.onStreamAlive();
    // Catch up on anything that changed before this stream existed (the first open too).
    void this.poll();
  }

  /** Any sign of life on the stream: open, ping or an event. */
  private onStreamAlive(): void {
    this.armStaleTimer();
    if (this.snapshot.mode !== "live") {
      this.stopPolling();
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      this.update({ mode: "live" });
    }
  }

  private onStreamMessage(event: Event): void {
    this.onStreamAlive();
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
    if (event.type === "media") this.applyMedia(event.media);
    else if (event.type === "job") this.applyJob(event.job);
  }

  private applyMedia(media: Media): void {
    if (media.id !== this.options.mediaId || !isFresh(media, this.snapshot.media)) return;
    this.update({ media, error: null });
  }

  private applyJob(job: Job): void {
    if (!FOLLOWED_KINDS.has(job.kind)) return;
    const projectId = this.snapshot.media?.project_id;
    const ours = job.id === this.jobId || (projectId !== undefined && job.project_id === projectId);
    if (!ours || !isFresh(job, this.snapshot.job)) return;
    this.jobId = job.id;
    this.update({ job });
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
    // A function, so the check isn't narrowed away across awaits (stop() aborts the poll).
    const aborted = () => controller.signal.aborted;
    // Media first and on its own: a failed job fetch must not drop a media update.
    const fail = (error: unknown): boolean => {
      if (aborted()) return true;
      if (error instanceof UnauthorizedError) {
        this.stop();
        return true;
      }
      this.update({ error: describeError(error) });
      return false;
    };
    try {
      try {
        const media = await this.options.fetchMedia(this.options.mediaId, controller.signal);
        if (aborted()) return;
        this.applyMedia(media);
        if (this.snapshot.error !== null) this.update({ error: null });
      } catch (error) {
        if (fail(error)) return;
      }
      const jobId = this.jobId;
      if (jobId === null || aborted()) return;
      try {
        const job = await this.options.fetchJob(jobId, controller.signal);
        if (aborted()) return;
        this.applyJob(job);
      } catch (error) {
        fail(error);
      }
    } finally {
      if (this.pollController === controller) this.pollController = null;
    }
  }
}
