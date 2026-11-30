/** A scriptable EventSource for tests (test-only). */
import type { ServerEvent } from "../../api/types";
import type { EventSourceFactory, EventSourceLike } from "./mediaFeed";

export class FakeEventSource implements EventSourceLike {
  closed = false;
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  close(): void {
    this.closed = true;
  }

  private dispatch(type: string, event: Event): void {
    if (this.closed) return;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.dispatch("open", new Event("open"));
  }

  fail(): void {
    this.dispatch("error", new Event("error"));
  }

  /** The server's keep-alive: a named `ping` event. */
  ping(): void {
    // What Track B's stream sends: `event: ping` with `data: {}`.
    this.dispatch("ping", new MessageEvent("ping", { data: "{}" }));
  }

  /** Send one server event the way the api does: `event: <type>`, `data: <json>`. */
  send(event: ServerEvent): void {
    this.dispatch(event.type, new MessageEvent(event.type, { data: JSON.stringify(event) }));
  }
}

/** A factory that records every source it creates; `latest` is the newest one. */
export function fakeEventSources() {
  const created: FakeEventSource[] = [];
  const factory: EventSourceFactory = (url) => {
    const source = new FakeEventSource(url);
    created.push(source);
    return source;
  };
  return {
    factory,
    created,
    get latest(): FakeEventSource {
      const last = created.at(-1);
      if (!last) throw new Error("no EventSource was created");
      return last;
    },
  };
}
