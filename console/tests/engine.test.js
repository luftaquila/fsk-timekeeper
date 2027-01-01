import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { createRun, evaluateRun, stopRun, endMasterSession, shouldInvalidateOnMasterBoot, isRecord, EngineError, RUN_SCHEMA } from "../src/lib/engine.js";
import { RADIO_PROTO_VERSION, USB_PROTO_VERSION } from "../src/lib/protocol.js";
import { nominalNs } from "../src/lib/event-timing.js";
import { resultNs } from "../src/lib/results.js";

const MS = 16000n;
const T0 = 1_000_000_000n; // boundary tick
const NOW = 1_700_000_000_000;
const tick = (ms) => String(T0 + BigInt(ms) * MS);
const secs = (a, b) => Number(nominalNs(BigInt(b) - BigInt(a))) / 1e9;

// Synthetic event log in the shape eventLog stores rows (seq = insertion order).
function makeLog() {
  const rows = [];
  const seqs = {};
  const base = (node, extra) => ({
    seq: rows.length + 1,
    node_id: node,
    ev_seq: rows.length,
    master_boot_id: 1,
    sensor_boot_id: 100,
    sync_age_ms: 100,
    received_at: NOW,
    flags: 7,
    ...extra,
  });
  const api = {
    rows,
    capture(node, ms, extra = {}) {
      seqs[node] = (seqs[node] || 0) + 1;
      const row = base(node, { kind: "capture", capture_seq: seqs[node], end_seq: seqs[node], master_tick: tick(ms), end_tick: tick(ms), ...extra });
      rows.push(row);
      return row;
    },
    checkpoint(node, ms, extra = {}) {
      const seq = seqs[node] || 0;
      const row = base(node, { kind: "checkpoint", capture_seq: seq, end_seq: seq, master_tick: tick(ms), end_tick: tick(ms), ...extra });
      rows.push(row);
      return row;
    },
    // Known-time loss of `count` captures in [ms, endMs]; unknown: flags 64.
    loss(node, ms, { count = 1, endMs = ms, unknown = false } = {}) {
      const from = (seqs[node] || 0) + 1;
      seqs[node] = from + count - 1;
      const row = base(node, { kind: "loss", capture_seq: from, end_seq: seqs[node], master_tick: unknown ? "0" : tick(ms), end_tick: unknown ? "0" : tick(endMs), flags: unknown ? 64 : 7 });
      rows.push(row);
      return row;
    },
    skip(node, count = 1) {
      seqs[node] = (seqs[node] || 0) + count;
    },
    quarantine(node = "*") {
      const row = base(node, { kind: "quarantine", node_id: node, hseq: rows.length + 1, raw: "E ..." });
      rows.push(row);
      return row;
    },
    masterEnd(ms) {
      const row = base("0", { kind: "loss", capture_seq: 0, end_seq: 0, master_tick: tick(ms), end_tick: tick(ms), flags: 0, sensor_boot_id: 1 });
      rows.push(row);
      return row;
    },
    since(seq) {
      return rows.filter((r) => r.seq > seq);
    },
    findCheckpoint(node, masterBootId, maxTick) {
      return [...rows].reverse().find((r) => r.node_id === node && r.master_boot_id === masterBootId && r.kind === "checkpoint" && BigInt(r.master_tick) <= BigInt(maxTick)) || null;
    },
  };
  return api;
}

function start(log, mode, mappings, { now = NOW, boot = 100, lapTarget = null, debounceMs = 300 } = {}) {
  return createRun({
    mode,
    note: "car 7",
    clock: { master_tick: String(T0), master_boot_id: 1 },
    mappings,
    findCheckpoint: log.findCheckpoint,
    currentSensorBoot: () => boot,
    lastSeq: log.rows.length,
    lapTarget,
    debounceMs,
    now,
  });
}

const SPRINT = [
  { node_id: "A", role: "start" },
  { node_id: "B", role: "finish" },
];
const LAPS = [{ node_id: "A", role: "start" }];

function sprintLog() {
  const log = makeLog();
  log.checkpoint("A", -100);
  log.checkpoint("B", -100);
  return log;
}
function lapsLog() {
  const log = makeLog();
  log.checkpoint("A", -100);
  return log;
}
const ev = (run, log) => evaluateRun(run, log.since(run.cursor), { now: NOW });

describe("createRun", () => {
  it("snapshots each mapped sensor's START checkpoint and the protocol versions", () => {
    const log = makeLog();
    log.capture("A", -5000);
    log.checkpoint("A", -100);
    log.checkpoint("B", -100);
    const run = start(log, "sprint", SPRINT);
    assert.deepEqual(run.nodes, { A: { boot: 100, seq: 1, role: "start", cpSeq: 2 }, B: { boot: 100, seq: 0, role: "finish", cpSeq: 3 } });
    assert.equal(run.cursor, 2);
    assert.equal(run.armed, true);
    assert.equal(run.verification, "pending");
    assert.equal(run.boundaryTick, String(T0));
    assert.equal(run.schema, RUN_SCHEMA);
    assert.equal(run.radioProto, RADIO_PROTO_VERSION);
    assert.equal(run.usbProto, USB_PROTO_VERSION);
    assert.equal(run.calibration, null);
    assert.equal(run.durationNs, null);
  });

  it("keeps the lap target only for the laps mode and freezes the debounce window", () => {
    assert.equal(start(lapsLog(), "laps", LAPS, { lapTarget: 4 }).lapTarget, 4);
    assert.equal(start(lapsLog(), "laps", LAPS, { lapTarget: 0 }).lapTarget, null);
    assert.equal(start(sprintLog(), "sprint", SPRINT, { lapTarget: 4 }).lapTarget, null);
    assert.equal(start(sprintLog(), "sprint", SPRINT, { debounceMs: 1000 }).debounceMs, 1000);
    assert.equal(start(sprintLog(), "sprint", SPRINT, { debounceMs: -1 }).debounceMs, 300);
    assert.equal(start(sprintLog(), "sprint", SPRINT, { debounceMs: 2.5 }).debounceMs, 300);
  });

  it("checks the age of the measurement even when USB just delivered the checkpoint", () => {
    const log = makeLog();
    log.checkpoint("A", -12001);
    assert.throws(() => start(log, "laps", LAPS), /Capture Confirmation Missing/);
    log.checkpoint("A", -12000);
    assert.ok(start(log, "laps", LAPS).armed);
  });

  it("refuses to start without a fresh healthy checkpoint from the current boot", () => {
    const log = makeLog();
    assert.throws(() => start(log, "sprint", SPRINT), (e) => e instanceof EngineError && e.code === "checkpoint" && e.node === "A");
    log.checkpoint("A", -100);
    log.checkpoint("B", -100);
    assert.throws(() => start(log, "sprint", SPRINT, { now: NOW + 13000 }), /Capture Confirmation Missing/);
    assert.throws(() => start(log, "sprint", SPRINT, { boot: 101 }), /Capture Confirmation Missing/);
    const unhealthy = makeLog();
    unhealthy.checkpoint("A", -100, { flags: 6 });
    assert.throws(() => start(unhealthy, "laps", LAPS), /Capture Confirmation Missing/);
    const future = makeLog();
    future.checkpoint("A", 100);
    assert.throws(() => start(future, "laps", LAPS), /Capture Confirmation Missing/);
  });
});

describe("reference cases (D = 300 ms)", () => {
  it("A: a start-sensor loss after S1 does not matter", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("A", 10);
    log.capture("B", 4010);
    log.loss("A", 3000);
    log.checkpoint("A", 6000);
    log.checkpoint("B", 6000);
    const r = ev(run, log);
    assert.equal(r.run.verification, "verified");
    assert.equal(secs(r.run.startTick, r.run.finishTick), 4);
    assert.equal(r.run.closed, false);
    assert.equal(r.run.fault, null);
  });

  it("A0: the same run without the loss", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("A", 10);
    log.capture("B", 4010);
    log.checkpoint("A", 6000);
    log.checkpoint("B", 6000);
    const r = ev(run, log);
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.startTick, tick(10));
    assert.equal(r.run.finishTick, tick(4010));
  });

  it("A1: the two first crossings alone decide it - no checkpoint needed", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("A", 10);
    let r = ev(run, log);
    assert.equal(r.run.verification, "pending");
    assert.equal(r.run.closed, false);
    log.capture("B", 4010);
    r = ev(run, log);
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.closed, false);
    assert.equal(r.run.armed, true);
    assert.equal(secs(r.run.startTick, r.run.finishTick), 4);
  });

  it("keeps recording both sensors after the first finish until Stop", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("A", 1000);
    log.capture("B", 5000);
    let r = ev(run, log);
    log.capture("A", 6000);
    log.capture("B", 7000);
    r = ev(r.run, log);
    assert.equal(r.run.armed, true);
    assert.equal(r.run.closed, false);
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.startTick, tick(1000));
    assert.equal(r.run.finishTick, tick(5000));
    assert.deepEqual(r.crossings.map(c => [c.role, c.tick]), [
      ["start", tick(1000)], ["start", tick(6000)],
      ["finish", tick(5000)], ["finish", tick(7000)],
    ]);
    const stopped = stopRun(r.run);
    assert.equal(stopped.armed, false);
    assert.equal(stopped.closed, true);
    assert.equal(secs(stopped.startTick, stopped.finishTick), 4);

    const ended = ev(endMasterSession(r.run), log).run;
    assert.equal(ended.closed, true);
    assert.equal(ended.armed, false);
    assert.equal(ended.verification, "verified");
    assert.equal(secs(ended.startTick, ended.finishTick), 4);
  });

  it("F: a finish before the first start is ignored without a warning", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("B", 500);
    log.capture("A", 1000);
    log.capture("B", 5000);
    const r = ev(run, log);
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.finishTick, tick(5000));
    assert.equal(secs(r.run.startTick, r.run.finishTick), 4);
    assert.equal(r.run.fault, null);
    assert.deepEqual(
      r.crossings.map((c) => [c.role, c.tick]),
      [
        ["start", tick(1000)],
        ["finish", tick(5000)],
      ],
    );
  });

  it("Stop with a start but no finish preserves the crossing without DNF", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("A", 10);
    const stopped = stopRun(ev(run, log).run);
    assert.equal(stopped.verification, "pending");
    assert.equal(stopped.startTick, tick(10));
    assert.equal(stopped.finishTick, null);
    assert.equal(stopped.closed, true);
    assert.equal(stopped.armed, false);
  });

  it("Stop without a start closes collection without DNS", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("B", 1000); // a finish without a start is ignored
    const stopped = stopRun(ev(run, log).run);
    assert.equal(stopped.verification, "pending");
    assert.equal(stopped.closed, true);
    assert.equal(stopped.startTick, null);
    assert.equal(stopped.finishTick, null);
  });
});

describe("dependency intervals and holes", () => {
  it("a hole straddling the boundary can hide the real S1: invalid", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.loss("A", -100, { endMs: 100 });
    log.capture("A", 500);
    log.capture("B", 3000);
    const r = ev(run, log);
    assert.equal(r.run.verification, "invalid");
    assert.equal(r.run.fault.reasons[0].node_id, "A");
    assert.match(r.run.fault.reasons[0].reason, /Capture Loss/);
    assert.equal(r.run.fault.reasons[0].lo, String(BigInt(tick(-100)) - 1n)); // the hole itself; its window starts before START
  });

  it("a hole wholly before the boundary is irrelevant", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.loss("A", -300, { endMs: -200 });
    log.capture("A", 500);
    log.capture("B", 3000);
    assert.equal(ev(run, log).run.verification, "verified");
  });

  it("a hole inside the debounce window of the last crossing is harmless; one reaching its end is not", () => {
    const inside = lapsLog();
    const run = start(inside, "laps", LAPS);
    inside.capture("A", 1000);
    inside.loss("A", 1100, { endMs: 1299 });
    inside.capture("A", 5000);
    inside.capture("A", 9000);
    let r = ev(run, inside);
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.crossingTicks.length, 3);

    const edge = lapsLog();
    const run2 = start(edge, "laps", LAPS);
    edge.capture("A", 1000);
    edge.loss("A", 1100, { endMs: 1300 }); // an edge at 1300 would have been a crossing
    edge.capture("A", 5000);
    r = ev(run2, edge);
    assert.equal(r.run.verification, "invalid");
    assert.equal(resultNs(r.run), null);
    assert.deepEqual(r.run.crossingTicks, [tick(1000)]);
  });

  it("an unknown-time loss spans the neighbouring records and waits for the upper one", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    log.capture("A", 1000);
    log.loss("A", 0, { unknown: true });
    let r = ev(run, log);
    assert.equal(r.run.verification, "pending"); // bound not known yet
    assert.equal(r.run.closed, false);
    log.capture("A", 1100); // within 300 ms of the crossing at 1000: harmless, and itself a bounce
    log.capture("A", 5000);
    log.capture("A", 9000);
    r = ev(run, log);
    assert.equal(r.run.verification, "verified");
    assert.deepEqual(r.run.crossingTicks, [tick(1000), tick(5000), tick(9000)]);

    const wide = lapsLog();
    const run2 = start(wide, "laps", LAPS);
    wide.capture("A", 1000);
    wide.loss("A", 0, { unknown: true });
    wide.capture("A", 2000);
    r = ev(run2, wide);
    assert.equal(r.run.verification, "invalid");
    assert.match(r.run.fault.reasons[0].reason, /Time Unknown/);
    assert.equal(r.run.fault.reasons[0].lo, tick(1000));
    assert.equal(r.run.fault.reasons[0].hi, tick(2000));
  });

  it("laps stop at the target, whatever crossings follow in the same evidence", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS, { lapTarget: 2 });
    for (const ms of [1000, 5000, 9000, 13000, 17000]) log.capture("A", ms);
    const r = ev(run, log);
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.crossingTicks.length, 3);
    assert.equal(r.laps.length, 2);
  });

  it("a start-sensor reboot after S1 does not matter; before S1 it does", () => {
    const after = sprintLog();
    const run = start(after, "sprint", SPRINT);
    after.capture("A", 1000);
    after.checkpoint("A", 2000, { sensor_boot_id: 101, capture_seq: 0, end_seq: 0 });
    after.capture("B", 4000);
    assert.equal(ev(run, after).run.verification, "verified");

    const before = sprintLog();
    const run2 = start(before, "sprint", SPRINT);
    before.checkpoint("A", 500, { sensor_boot_id: 101, capture_seq: 0, end_seq: 0 });
    before.capture("B", 4000);
    const r = ev(run2, before);
    assert.equal(r.run.verification, "invalid");
    assert.match(r.run.fault.reasons[0].reason, /Reboot During Run|rebooted/);
  });

  it("a master timebase end keeps what was already decided", () => {
    const decided = sprintLog();
    const run = start(decided, "sprint", SPRINT);
    decided.capture("A", 1000);
    decided.capture("B", 1500);
    decided.masterEnd(2000);
    assert.equal(ev(run, decided).run.verification, "verified");

    const open = sprintLog();
    const run2 = start(open, "sprint", SPRINT);
    open.capture("A", 1000);
    open.masterEnd(2000);
    const r = ev(run2, open);
    assert.equal(r.run.verification, "invalid");
    assert.equal(r.run.fault.reasons[0].node_id, "0");
    assert.match(r.run.fault.reasons[0].reason, /timebase/);
  });

  it("a master reboot seen by the console ends an open run the same way", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    for (const ms of [1000, 6000, 11000]) log.capture("A", ms);
    const r = evaluateRun(endMasterSession(run), log.since(run.cursor));
    assert.equal(r.run.verification, "invalid");
    assert.deepEqual(r.run.crossingTicks, [tick(1000), tick(6000), tick(11000)]);
    assert.equal(resultNs(r.run), null);
    assert.match(r.run.fault.reasons[0].reason, /Reboot During Run|rebooted/);
  });

  it("capture times out of order are a fault of that sensor", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS, { debounceMs: 0 });
    log.capture("A", 1000);
    log.capture("A", 1000);
    const r = ev(run, log);
    assert.equal(r.run.verification, "invalid");
    assert.match(r.run.fault.reasons[0].reason, /Out of Order/);
  });

  it("withdraws only the crossings at or beyond a reversed timestamp", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    for (const t of [1000, 3000, 5000, 7000]) log.capture("A", t);
    const first = ev(run, log).run;
    log.loss("A", 0, { unknown: true });
    log.capture("A", 5000);
    const result = ev(first, log);
    assert.equal(result.run.verification, "invalid");
    assert.match(result.run.fault.reasons[0].reason, /Out of Order/);
    assert.deepEqual(result.run.crossingTicks, [tick(1000), tick(3000)]);
    assert.equal(result.laps.length, 1);
    assert.equal(resultNs(result.run), null);
  });

  it("ignores a loss range only when every capture is present", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    log.capture("A", 1000);
    log.loss("A", 3000, { count: 2, endMs: 5000 });
    log.capture("A", 7000);
    log.capture("A", 3000, { capture_seq: 2, end_seq: 2 });
    assert.equal(ev(run, log).run.verification, "invalid");
    log.capture("A", 5000, { capture_seq: 3, end_seq: 3 });
    const result = ev(run, log).run;
    assert.equal(result.verification, "verified");
    assert.deepEqual(result.crossingTicks, [1000, 3000, 5000, 7000].map(tick));
  });

  it("an unhealthy capture is an edge of unknown time", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    log.capture("A", 1000);
    log.capture("A", 3000, { flags: 5 });
    log.capture("A", 6000);
    const r = ev(run, log);
    assert.equal(r.run.verification, "invalid");
    assert.match(r.run.fault.reasons[0].reason, /Invalid Capture Clock/);
  });

  it("a missing record stalls the sensor; a quarantined event in its place is a hole", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    log.capture("A", 1000);
    log.skip("A");
    log.capture("A", 5000);
    let r = ev(run, log);
    assert.equal(r.run.verification, "pending");
    assert.deepEqual(r.run.crossingTicks, [tick(1000)]);

    const q = lapsLog();
    const run2 = start(q, "laps", LAPS);
    q.capture("A", 1000);
    q.skip("A");
    q.quarantine("A");
    q.capture("A", 5000);
    r = ev(run2, q);
    assert.equal(r.run.verification, "invalid");
    assert.match(r.run.fault.reasons[0].reason, /Quarantined/);
  });

  it("withdraws a lap total until a skipped capture arrives or the run ends", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    log.capture("A", 1000);
    log.capture("A", 11000);
    const first = ev(run, log).run;
    log.skip("A");
    log.capture("A", 31000);
    log.checkpoint("A", 32000);
    const pending = ev(first, log).run;
    assert.equal(pending.verification, "pending");
    assert.equal(resultNs(pending), null);
    assert.equal(pending.recordedAt, first.recordedAt);
    for (const ended of [stopRun(pending), endMasterSession(pending)]) {
      const closed = ev(ended, log).run;
      assert.equal(closed.verification, "invalid");
      assert.deepEqual(closed.crossingTicks, [tick(1000), tick(11000)]);
      assert.equal(resultNs(closed), null);
      assert.match(closed.fault.reasons[0].reason, /Capture Loss/);
    }
    log.capture("A", 21000, { capture_seq: 3, end_seq: 3 });
    const recovered = ev(pending, log).run;
    assert.equal(recovered.verification, "verified");
    assert.equal(resultNs(recovered), 30_000_000_000n);
  });

  it("a checkpoint alone can reveal a missing capture, including at sequence wrap", () => {
    const log = lapsLog();
    log.rows[0].capture_seq = 0xfffffffd;
    const run = start(log, "laps", LAPS);
    log.capture("A", 1000, { capture_seq: 0xfffffffe });
    log.capture("A", 3000, { capture_seq: 0xffffffff });
    log.checkpoint("A", 5000, { capture_seq: 0 });
    assert.equal(ev(run, log).run.verification, "pending");
    assert.equal(ev(stopRun(run), log).run.verification, "invalid");
  });

  it("rows from another master session are ignored", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("A", 500);
    const b = log.capture("B", 1200);
    log.rows.push({ ...b, seq: log.rows.length + 1, master_tick: tick(900), end_tick: tick(900), master_boot_id: 2 }); // a stale copy under another session
    log.rows.splice(log.rows.indexOf(b), 1);
    let r = ev(run, log);
    assert.equal(r.run.verification, "pending");
    log.rows.push({ ...b, seq: log.rows.length + 1 });
    r = ev(run, log);
    assert.equal(secs(r.run.startTick, r.run.finishTick), 0.7);
  });

  it("collapses bounce edges per sensor inside the debounce window", () => {
    const log = sprintLog();
    const run = start(log, "sprint", SPRINT);
    log.capture("A", 1000);
    log.capture("A", 1065);
    log.capture("A", 1139);
    log.capture("B", 3000);
    log.capture("B", 3299);
    const r = ev(run, log);
    assert.equal(r.crossings.length, 2);
    assert.equal(secs(r.run.startTick, r.run.finishTick), 2);
    assert.equal(evaluateRun({ ...run, debounceMs: 0 }, log.since(run.cursor)).crossings.length, 5);
  });
});

describe("laps", () => {
  it("accumulates laps without a target; verified so far and still open", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    for (const ms of [1000, 16000, 31000, 46000]) log.capture("A", ms);
    const r = ev(run, log);
    assert.equal(r.laps.length, 3);
    assert.deepEqual(r.run.crossingTicks, [tick(1000), tick(16000), tick(31000), tick(46000)]);
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.closed, false);
    assert.equal(r.run.armed, true);
  });

  it("auto-stops at the lap target and ignores later crossings", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS, { lapTarget: 4 });
    for (const ms of [1000, 6000, 11500, 16500, 21000, 26000, 31000]) log.capture("A", ms);
    const r = ev(run, log);
    assert.deepEqual(r.run.crossingTicks, [1000, 6000, 11500, 16500, 21000].map(tick));
    assert.equal(r.run.verification, "verified");
    assert.equal(r.run.closed, true);
    assert.equal(r.run.armed, false);
  });

  it("Stop preserves the laps without waiting for another checkpoint", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    for (const ms of [1000, 11000, 21000]) log.capture("A", ms);
    const current = ev(run, log).run;
    const stopped = stopRun(current);
    assert.deepEqual(stopped, { ...current, armed: false, closed: true });
    assert.equal(stopped.verification, "verified");
    assert.deepEqual(stopped.crossingTicks, [1000, 11000, 21000].map(tick));
  });

  it("Stop preserves an existing loss and the laps before it", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS);
    for (const ms of [1000, 11000, 21000]) log.capture("A", ms);
    log.loss("A", 0, { unknown: true });
    log.checkpoint("A", 23000);
    const stopped = stopRun(ev(run, log).run);
    assert.equal(stopped.verification, "invalid");
    assert.equal(resultNs(stopped), null);
    assert.deepEqual(stopped.crossingTicks, [1000, 11000, 21000].map(tick));
  });

  it("a significant hole before the target keeps only the laps before it", () => {
    const log = lapsLog();
    const run = start(log, "laps", LAPS, { lapTarget: 4 });
    for (const ms of [1000, 6000, 11000]) log.capture("A", ms);
    log.loss("A", 13000);
    log.capture("A", 16000);
    log.capture("A", 21000);
    const r = ev(run, log);
    assert.equal(r.run.verification, "invalid");
    assert.equal(r.run.closed, true);
    assert.equal(resultNs(r.run), null);
    assert.deepEqual(r.run.crossingTicks, [1000, 6000, 11000].map(tick));
  });

  it("Stop with zero or one lap crossing assigns neither DNS nor DNF", () => {
    for (const crossings of [[], [1000]]) {
      const log = lapsLog();
      const run = start(log, "laps", LAPS);
      for (const ms of crossings) log.capture("A", ms);
      const stopped = stopRun(ev(run, log).run);
      assert.equal(stopped.verification, "pending");
      assert.equal(stopped.closed, true);
      assert.deepEqual(stopped.crossingTicks, crossings.map(tick));
    }
  });
});

describe("records", () => {
  it("a sprint becomes a record at its decided result and stays one when a later fault voids it", () => {
    const log = sprintLog();
    let run = start(log, "sprint", SPRINT);
    log.capture("A", 1000);
    run = ev(run, log).run;
    assert.equal(run.recordedAt, null);
    assert.equal(isRecord(run), false);
    log.capture("B", 3000);
    run = ev(run, log).run;
    assert.equal(run.verification, "verified");
    assert.equal(run.recordedAt, NOW);
    // An out-of-order capture below S1 withdraws it: the record follows the evaluation.
    log.capture("A", 500);
    run = evaluateRun(run, log.since(run.cursor), { now: NOW + 1 }).run;
    assert.equal(run.verification, "invalid");
    assert.equal(run.startTick, null);
    assert.equal(run.recordedAt, NOW);
    assert.equal(isRecord(run), true);
  });

  it("laps record at the first lap; Stop alone records nothing, a classification lists the run", () => {
    const log = lapsLog();
    let run = start(log, "laps", LAPS);
    log.capture("A", 1000);
    const single = stopRun(ev(run, log).run);
    assert.equal(isRecord(single), false);
    assert.equal(isRecord({ ...single, classification: "DNS" }), true);
    log.capture("A", 6000);
    run = ev(run, log).run;
    assert.equal(run.verification, "verified");
    assert.equal(isRecord(run), true);
    assert.equal(isRecord({ ...run, deleted: true }), false);
  });
});

describe("run state helpers", () => {
  it("master boot change only matters for an open run", () => {
    const run = { armed: true, closed: false, masterBootId: 1 };
    assert.equal(shouldInvalidateOnMasterBoot(run, 2), true);
    assert.equal(shouldInvalidateOnMasterBoot(run, 1), false);
    assert.equal(shouldInvalidateOnMasterBoot({ ...run, armed: false }, 2), true);
    assert.equal(shouldInvalidateOnMasterBoot({ ...run, closed: true }, 2), false);
    assert.equal(shouldInvalidateOnMasterBoot(null, 2), false);
  });
});
