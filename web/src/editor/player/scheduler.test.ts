import { describe, expect, it } from "vitest";

import type { Range } from "../../timeline/timeline";
import {
  decide,
  DEFAULT_SCHEDULER_CONFIG as C,
  editedAt,
  locate,
  minPreroll,
  prerollThatFits,
  standbyTarget,
  type StandbyView,
  type TickInput,
} from "./scheduler";

// Three kept ranges: [1000, 5000), [6000, 9000), [9500, 12000).
const kept: Range[] = [
  [1000, 5000],
  [6000, 9000],
  [9500, 12000],
];

function tick(posMs: number, standby: StandbyView, extra: Partial<TickInput> = {}) {
  return decide({ kept, rate: 1, active: { range: 0, posMs }, standby, ...extra });
}

const target = { startMs: 6000, seekMs: 6000 - C.prerollMs };
/** The same scheduler with rate nudging on (off by default; see SchedulerConfig.maxNudge). */
const NUDGE = { ...C, maxNudge: 0.5, reprepareMs: Infinity };
const prerolling = (posMs: number, rate = 1, advancing = true): StandbyView => ({
  phase: "prerolling",
  target,
  posMs,
  advancing,
  rate,
});

describe("standbyTarget and the preroll that fits", () => {
  it("uses the full preroll when there is time, less for a short range, never below the minimum", () => {
    expect(standbyTarget(6000, 3000, 1)).toEqual({ startMs: 6000, seekMs: 6000 - C.prerollMs });
    const fits = 200 - C.seekBudgetMs - C.startLeadMs;
    expect(standbyTarget(6000, 200, 1)).toEqual({ startMs: 6000, seekMs: 6000 - fits });
    expect(standbyTarget(6000, 50, 1)).toEqual({ startMs: 6000, seekMs: 6000 - minPreroll(1) });
  });

  it("never seeks before the media start", () => {
    expect(standbyTarget(100, 3000, 1).seekMs).toBe(0);
  });

  it("needs a longer minimum preroll at higher rates (it must outlast the commit window)", () => {
    expect(minPreroll(1)).toBe(Math.max(C.minPrerollMs, C.commitMs + C.prerollLookaheadMs));
    expect(minPreroll(2)).toBe(2 * (C.commitMs + C.prerollLookaheadMs));
    const fits = (150 - C.seekBudgetMs - C.startLeadMs) * 2;
    expect(standbyTarget(6000, 150, 2).seekMs).toBe(6000 - fits);
  });

  it("says when no preroll fits at all", () => {
    expect(prerollThatFits(3000, 1)).toBe(C.prerollMs);
    expect(prerollThatFits(C.seekBudgetMs + C.startLeadMs + minPreroll(1), 1)).toBe(minPreroll(1));
    expect(prerollThatFits(C.seekBudgetMs + C.startLeadMs + minPreroll(1) - 1, 1)).toBeNull();
  });
});

describe("decide: preparing the standby", () => {
  it("points an idle standby at the next range's preroll point", () => {
    expect(tick(1000, { phase: "idle" })).toEqual([{ type: "prepare", target }]);
  });

  it("re-points a standby aimed at a stale range (an edit during playback)", () => {
    const stale = { startMs: 7000, seekMs: 6750 };
    expect(tick(2000, { phase: "ready", target: stale })).toEqual([{ type: "prepare", target }]);
    expect(tick(2000, { phase: "prerolling", target: stale, posMs: 6800, advancing: true, rate: 1 })).toEqual([
      { type: "prepare", target },
    ]);
  });

  it("waits for a seeking standby, and jumps if it isn't ready at the commit", () => {
    expect(tick(3000, { phase: "seeking", target })).toEqual([]);
    expect(tick(5000 - C.commitMs, { phase: "seeking", target })).toEqual([
      { type: "jump", range: 1, inMs: C.commitMs - C.guardMs, toMs: 6000, reason: "not-ready" },
    ]);
  });

  it("jumps when there is no time left to prepare at all", () => {
    expect(tick(4990, { phase: "idle" })).toEqual([{ type: "jump", range: 1, inMs: 10 - C.guardMs, toMs: 6000, reason: "not-ready" }]);
  });

  it("waits for a busy standby, and jumps if it is still busy at the commit", () => {
    expect(tick(3000, { phase: "busy" })).toEqual([]);
    expect(tick(4980, { phase: "busy" })).toEqual([{ type: "jump", range: 1, inMs: 20 - C.guardMs, toMs: 6000, reason: "busy" }]);
  });
});

describe("decide: preroll", () => {
  const lead = C.prerollMs + C.startLeadMs;

  it("asks for the preroll up to one lookahead early, with the exact delay", () => {
    expect(tick(5000 - lead - C.prerollLookaheadMs - 1, { phase: "ready", target })).toEqual([]);
    expect(tick(5000 - lead - C.prerollLookaheadMs, { phase: "ready", target })).toEqual([
      { type: "preroll", inMs: C.prerollLookaheadMs },
    ]);
    expect(tick(5000 - lead, { phase: "ready", target })).toEqual([{ type: "preroll", inMs: 0 }]);
  });

  it("uses the start latency it is given (the engine learns it)", () => {
    const config = { ...C, startLeadMs: 40 };
    expect(
      decide({ kept, rate: 1, active: { range: 0, posMs: 5000 - C.prerollMs - 40 - 3 }, standby: { phase: "ready", target }, config }),
    ).toEqual([{ type: "preroll", inMs: 3 }]);
  });

  it("starts at once when the range is already shorter than the lead", () => {
    expect(tick(5000 - 100, { phase: "ready", target })).toEqual([{ type: "preroll", inMs: 0 }]);
  });

  it("never prerolls once the commit is due: jump", () => {
    expect(tick(5000 - C.commitMs, { phase: "ready", target })).toEqual([
      { type: "jump", range: 1, inMs: C.commitMs - C.guardMs, toMs: 6000, reason: "not-started" },
    ]);
  });

  it("at double speed, starts half as early", () => {
    const wallLead = C.prerollMs / 2 + C.startLeadMs;
    const at = 5000 - 2 * wallLead;
    expect(tick(at - 2 * C.prerollLookaheadMs - 2, { phase: "ready", target }, { rate: 2 })).toEqual([]);
    expect(tick(at, { phase: "ready", target }, { rate: 2 })).toEqual([{ type: "preroll", inMs: 0 }]);
  });

  it("waits for a started standby to move, and jumps if it never did", () => {
    expect(tick(4800, prerolling(5750, 1, false))).toEqual([]);
    expect(tick(4980, prerolling(5750, 1, false))).toEqual([
      { type: "jump", range: 1, inMs: 20 - C.guardMs, toMs: 6000, reason: "not-started" },
    ]);
  });
});

describe("decide: a standby that is off", () => {
  it("leaves a standby within the re-prepare margin alone", () => {
    expect(tick(4800, prerolling(5800 + C.reprepareMs - 1))).toEqual([]);
    expect(tick(4800, prerolling(5800 - C.reprepareMs + 1))).toEqual([]);
  });

  it("re-prepares a standby that is well early or late, when a preroll still fits", () => {
    // 200 wall ms left: early by 30, late by 30.
    const fresh = { type: "prepare", target: standbyTarget(6000, 200, 1) };
    expect(tick(4800, prerolling(5830))).toEqual([fresh]);
    expect(tick(4800, prerolling(5770))).toEqual([fresh]);
    // Too close to the boundary for a fresh preroll: left to the commit.
    expect(tick(4900, prerolling(5930))).toEqual([]);
  });

  it("re-prepares a standby far too early after the range grew with an edit", () => {
    expect(tick(2000, prerolling(5800))).toEqual([{ type: "prepare", target }]);
  });
});

describe("decide: nudging the prerolling standby (when enabled)", () => {
  const nudge = (posMs: number, standby: StandbyView, rate = 1) =>
    decide({ kept, rate, active: { range: 0, posMs }, standby, config: NUDGE });

  it("leaves an on-time standby alone", () => {
    expect(nudge(4800, prerolling(5800))).toEqual([]);
  });

  it("speeds up a late standby and slows down an early one, over the horizon, within the limit", () => {
    // 300 wall ms left; the standby is 30 ms late / 30 ms early. Horizon: 120 ms.
    expect(nudge(4700, prerolling(5670))).toEqual([{ type: "nudge", rate: 1 + 30 / NUDGE.nudgeHorizonMs }]);
    expect(nudge(4700, prerolling(5730))).toEqual([{ type: "nudge", rate: 1 - 30 / NUDGE.nudgeHorizonMs }]);
    expect(nudge(4700, prerolling(5500))).toEqual([{ type: "nudge", rate: 1 + NUDGE.maxNudge }]);
  });

  it("doesn't nudge again when the rate is already right", () => {
    expect(nudge(4700, prerolling(5670, 1 + 30 / NUDGE.nudgeHorizonMs))).toEqual([]);
  });

  it("hands back the nominal rate in the settle window before the commit", () => {
    const at = 5000 - NUDGE.commitMs - NUDGE.settleMs;
    expect(nudge(at, prerolling(at + 1000 - 10, 1.2))).toEqual([{ type: "nudge", rate: 1 }]);
    expect(nudge(at, prerolling(at + 1000 - 10, 1))).toEqual([]);
  });

  it("scales the nudge limits with the rate", () => {
    expect(nudge(4400, prerolling(5000, 2), 2)).toEqual([{ type: "nudge", rate: 2 * (1 + NUDGE.maxNudge) }]);
  });
});

describe("decide: committing the join (every fade inside kept audio)", () => {
  const due = 5000 - C.commitMs;

  it("ends the fade-out a guard before the range end and starts the fade-in a guard after the next start", () => {
    // On time: the standby reaches 6000 exactly when the active deck reaches 5000.
    expect(tick(due, prerolling(6000 - C.commitMs))).toEqual([
      { type: "crossfade", range: 1, outEndInMs: C.commitMs - C.guardMs, inStartInMs: C.commitMs + C.guardMs, errorMs: 0 },
    ]);
  });

  it("a late standby: the fade-in waits for it (a short silence, never cut audio)", () => {
    expect(tick(due, prerolling(6000 - C.commitMs - 10))).toEqual([
      { type: "crossfade", range: 1, outEndInMs: C.commitMs - C.guardMs, inStartInMs: C.commitMs + 10 + C.guardMs, errorMs: 10 },
    ]);
  });

  it("an early standby: the fade-in starts when it reaches its range (briefly overlapping kept audio), nothing skipped", () => {
    expect(tick(due, prerolling(6000 - C.commitMs + 8))).toEqual([
      { type: "crossfade", range: 1, outEndInMs: C.commitMs - C.guardMs, inStartInMs: C.commitMs - 8 + C.guardMs, errorMs: -8 },
    ]);
  });

  it("falls back to a jump when the standby is far off", () => {
    expect(tick(due, prerolling(6000 - C.commitMs - C.maxLateMs - 1))[0]).toMatchObject({ type: "jump", reason: "too-late" });
    expect(tick(due, prerolling(6000 - C.commitMs + C.maxEarlyMs + 1))[0]).toMatchObject({ type: "jump", reason: "too-early" });
  });

  it("commits at once when the tick came late (the boundary already passed): the fade-out ends now", () => {
    expect(tick(5003, prerolling(6003))).toEqual([{ type: "crossfade", range: 1, outEndInMs: 0, inStartInMs: 0, errorMs: -3 }]);
  });

  it("works in content ms at other rates", () => {
    // Rate 2: 20 wall ms to the boundary; the standby 60 content ms away = 30 wall ms: 10 wall late.
    const [action] = tick(4960, prerolling(5940, 2), { rate: 2 });
    expect(action).toEqual({ type: "crossfade", range: 1, outEndInMs: 20 - C.guardMs, inStartInMs: 30 + C.guardMs, errorMs: 20 });
  });
});

describe("decide: ends and odd timelines", () => {
  it("ends at the end of the last range, the fade-out a guard before it, and not before the commit window", () => {
    expect(decide({ kept, rate: 1, active: { range: 2, posMs: 11000 }, standby: { phase: "idle" } })).toEqual([]);
    expect(decide({ kept, rate: 1, active: { range: 2, posMs: 11990 }, standby: { phase: "idle" } })).toEqual([
      { type: "end", inMs: 10 - C.guardMs },
    ]);
  });

  it("ends at once on an empty timeline or a range past the end", () => {
    expect(decide({ kept: [], rate: 1, active: { range: 0, posMs: 0 }, standby: { phase: "idle" } })).toEqual([{ type: "end", inMs: 0 }]);
    expect(decide({ kept, rate: 1, active: { range: 3, posMs: 0 }, standby: { phase: "idle" } })).toEqual([{ type: "end", inMs: 0 }]);
  });

  it("handles a cut at the very start (first range starts late) and at the very end", () => {
    const k: Range[] = [[1250, 3000]];
    expect(decide({ kept: k, rate: 1, active: { range: 0, posMs: 1250 }, standby: { phase: "idle" } })).toEqual([]);
    expect(decide({ kept: k, rate: 1, active: { range: 0, posMs: 2980 }, standby: { phase: "idle" } })).toEqual([
      { type: "end", inMs: 20 - C.guardMs },
    ]);
  });

  it("handles adjacent tiny ranges: a busy standby or no time to prepare means a jump", () => {
    const tiny: Range[] = [
      [0, 1000],
      [1500, 1520],
      [1600, 1640],
      [2000, 3000],
    ];
    expect(decide({ kept: tiny, rate: 1, active: { range: 1, posMs: 1500 }, standby: { phase: "busy" } })).toEqual([
      { type: "jump", range: 2, inMs: 20 - C.guardMs, toMs: 1600, reason: "busy" },
    ]);
    expect(decide({ kept: tiny, rate: 1, active: { range: 2, posMs: 1630 }, standby: { phase: "idle" } })).toEqual([
      { type: "jump", range: 3, inMs: 10 - C.guardMs, toMs: 2000, reason: "not-ready" },
    ]);
  });

  it("prepares a shorter preroll ahead of a short range", () => {
    const short: Range[] = [
      [0, 150],
      [400, 480],
      [900, 1000],
    ];
    expect(decide({ kept: short, rate: 1, active: { range: 0, posMs: 0 }, standby: { phase: "idle" } })).toEqual([
      { type: "prepare", target: { startMs: 400, seekMs: 400 - (150 - C.seekBudgetMs - C.startLeadMs) } },
    ]);
    expect(decide({ kept: short, rate: 1, active: { range: 1, posMs: 400 }, standby: { phase: "idle" } })).toEqual([
      { type: "prepare", target: { startMs: 900, seekMs: 900 - minPreroll(1) } },
    ]);
  });
});

describe("locate", () => {
  it("finds the range, the cut, or the end", () => {
    expect(locate(kept, 1000)).toEqual({ kind: "inside", range: 0 });
    expect(locate(kept, 4999)).toEqual({ kind: "inside", range: 0 });
    expect(locate(kept, 5000)).toEqual({ kind: "cut", range: 1 });
    expect(locate(kept, 0)).toEqual({ kind: "cut", range: 0 });
    expect(locate(kept, 9200)).toEqual({ kind: "cut", range: 2 });
    expect(locate(kept, 12000)).toEqual({ kind: "end" });
    expect(locate([], 0)).toEqual({ kind: "end" });
  });

  it("tolerates a deck reporting a few ms before its range start, when asked to", () => {
    expect(locate(kept, 5990, 15)).toEqual({ kind: "inside", range: 1 });
    expect(locate(kept, 5980, 15)).toEqual({ kind: "cut", range: 1 });
  });
});

describe("editedAt", () => {
  const offsets = [0, 4000, 7000];
  it("maps a range position to edited time, continuously across a join", () => {
    expect(editedAt(kept, offsets, 0, 1000)).toBe(0);
    expect(editedAt(kept, offsets, 1, 6000)).toBe(4000);
    expect(editedAt(kept, offsets, 1, 5995)).toBe(3995);
    expect(editedAt(kept, offsets, 0, 5200)).toBe(4000);
    expect(editedAt(kept, offsets, 9, 0)).toBe(0);
  });
});
