/**
 * A fake PlaybackClock for tests: the SimulatedClock (manual time) plus a log of every call,
 * so a test can assert "clicking a word seeks to its start" without any media.
 *
 *   const clock = createFakeClock();
 *   store.attachClock(clock);        // gets the timeline, as in the app
 *   clock.play(); clock.advance(500); // 500 ms of edited time; frames and updates fire
 *   expect(clock.calls).toContainEqual(["seekSource", 1200]);
 */
import type { Timeline } from "../../timeline/timeline";
import { SimulatedClock } from "../core/simulatedClock";

export type ClockCall =
  | ["play"]
  | ["pause"]
  | ["toggle"]
  | ["seekSource", number]
  | ["seekEdited", number]
  | ["setTimeline", Timeline]
  | ["dispose"];

export class FakeClock extends SimulatedClock {
  /** Every interface call, in order. */
  readonly calls: ClockCall[] = [];

  override play(): void {
    this.calls.push(["play"]);
    super.play();
  }
  override pause(): void {
    this.calls.push(["pause"]);
    super.pause();
  }
  override toggle(): void {
    this.calls.push(["toggle"]);
    // Not super.toggle(), which would log a second call through play()/pause().
    if (this.state.playing) super.pause();
    else super.play();
  }
  override seekSource(ms: number): void {
    this.calls.push(["seekSource", ms]);
    super.seekSource(ms);
  }
  override seekEdited(ms: number): void {
    this.calls.push(["seekEdited", ms]);
    super.seekEdited(ms);
  }
  override setTimeline(timeline: Timeline): void {
    this.calls.push(["setTimeline", timeline]);
    super.setTimeline(timeline);
  }
  override dispose(): void {
    this.calls.push(["dispose"]);
    super.dispose();
  }

  /** The calls of one kind, e.g. `clock.callsOf("seekSource")` → `[["seekSource", 1200]]`. */
  callsOf(kind: ClockCall[0]): ClockCall[] {
    return this.calls.filter((c) => c[0] === kind);
  }
}

export function createFakeClock(options: { timeline?: Timeline; ready?: boolean } = {}): FakeClock {
  return new FakeClock({ ...options, realtime: false });
}
