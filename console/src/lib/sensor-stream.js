import { FLAG_HEALTHY, FLAG_TIME_UNKNOWN, NODE_MASTER } from "./protocol";

const HALF = 0x80000000;
const KIND_ORDER = { capture: 0, loss: 1, checkpoint: 2 };

const GAP_REASON = {
  loss: "Capture Loss",
  unknownLoss: "Capture Loss (Time Unknown)",
  unhealthy: "Invalid Capture Clock",
  order: "Capture Times Out of Order",
  quarantine: "Invalid Event Quarantined",
  reboot: "Reboot During Run",
};

const distance = (seq, base) => (seq - base) >>> 0;
const tickOf = (row, field = "master_tick") => BigInt(row[field]);
const healthy = (row) => (row.flags & FLAG_HEALTHY) === FLAG_HEALTHY && !(row.flags & FLAG_TIME_UNKNOWN);
const max = (a, b) => (a == null || b > a ? b : a);

// First timebase-end record of the run's master session at or after the boundary.
export function masterTimebaseEnd(run, rows) {
  const boundary = BigInt(run.boundaryTick);
  let end = null;
  for (const row of rows) {
    if (row.node_id !== NODE_MASTER || row.kind !== "loss" || row.master_boot_id !== run.masterBootId) continue;
    const t = tickOf(row);
    if (t >= boundary && (end == null || t < end)) end = t;
  }
  return end;
}

export function sensorCrossings(run, node, rows, { after, debounceTicks, sessionEnd }) {
  const src = run.nodes[node];
  const boundary = BigInt(run.boundaryTick);
  const order = (a, b) =>
    distance(a.capture_seq, src.seq) - distance(b.capture_seq, src.seq) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.seq - b.seq;
  const current = [];
  const markers = [];
  let rebooted = false;
  let unordered = false;
  for (const row of rows) {
    if (row.kind === "quarantine") {
      if ((row.node_id === node || row.node_id === "*") && (row.master_boot_id == null || row.master_boot_id === run.masterBootId)) markers.push(row.seq);
      continue;
    }
    if (row.node_id !== node || row.master_boot_id !== run.masterBootId || KIND_ORDER[row.kind] == null) continue;
    if (row.sensor_boot_id !== src.boot) {
      if (!(row.flags & FLAG_TIME_UNKNOWN) && tickOf(row) >= boundary) rebooted = true;
      continue;
    }
    if (distance(row.capture_seq, src.seq) >= HALF) continue;
    if (current.length && order(current.at(-1), row) > 0) unordered = true;
    current.push(row);
  }
  if (unordered) current.sort(order);

  const ended = run.closed || sessionEnd != null || rebooted;
  const accepted = [];
  let next = 1;
  let lastTick = null;
  let lastSeq = src.cpSeq ?? run.cursor ?? 0;
  let delivered;
  let pending = null;
  let gap = null;

  // A gap covers (lo, hi]. A clock reversal can move it before already accepted crossings.
  function markGap(lo, hi, reason, master = false) {
    if (hi != null && hi <= after) return;
    if (gap && gap.lo <= lo) return;
    while (accepted.length && accepted.at(-1) > lo) accepted.pop();
    if (typeof hi === "bigint" && accepted.length && hi - accepted.at(-1) < debounceTicks) return;
    gap = { lo, hi, reason, master };
  }
  function closePending(hi) {
    if (pending) markGap(lastTick ?? boundary - 1n, hi, pending);
    pending = null;
  }

  for (const row of current) {
    const d = distance(row.capture_seq, src.seq);
    const checkpoint = row.kind === "checkpoint";
    if (checkpoint ? d >= next : d > next) {
      const quarantined = markers.some((seq) => seq > lastSeq && seq < row.seq);
      pending ??= quarantined ? GAP_REASON.quarantine : GAP_REASON.loss;
      if (!quarantined && !ended) break;
      next = checkpoint ? d + 1 : d;
    }

    if (row.kind === "loss") {
      const end = distance(row.end_seq, src.seq);
      if (end < next) continue;
      delivered ??= new Set(current.filter((r) => r.kind === "capture" && healthy(r)).map((r) => distance(r.capture_seq, src.seq)));
      let missing = next;
      while (missing <= end && delivered.has(missing)) missing++;
      if (missing > end) continue;
      next = end + 1;
      if (row.flags & FLAG_TIME_UNKNOWN) {
        pending ??= GAP_REASON.unknownLoss;
      } else {
        const t = tickOf(row);
        const endTick = tickOf(row, "end_tick");
        closePending(t);
        markGap(max(lastTick, t - 1n), endTick, GAP_REASON.loss);
        lastTick = max(lastTick, endTick);
      }
    } else {
      const valid = healthy(row);
      if (checkpoint ? d !== next - 1 || !valid : d < next) continue;
      next = d + 1;
      if (!valid) {
        pending ??= GAP_REASON.unhealthy;
      } else {
        const t = tickOf(row);
        if (lastTick != null && (t < lastTick || (!checkpoint && t === lastTick))) {
          markGap(t - 1n, Infinity, GAP_REASON.order);
          pending = null;
          break;
        }
        closePending(t);
        if (!checkpoint && !gap && t > after && (!accepted.length || t - accepted.at(-1) >= debounceTicks)) accepted.push(t);
        lastTick = t;
      }
    }
    lastSeq = row.seq;
  }

  closePending(ended ? Infinity : null);
  if (rebooted) markGap(max(lastTick, boundary - 1n), Infinity, GAP_REASON.reboot);
  else if (sessionEnd) markGap(max(lastTick, boundary - 1n), Infinity, sessionEnd, true);
  return { node_id: node, role: src.role, accepted, gap };
}
