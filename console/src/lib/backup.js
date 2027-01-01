/* Portable JSON recovery. Local DB keys are remapped; imported runs never arm hardware. */
import { deflateSync, inflateSync, strFromU8, strToU8 } from "fflate";
import { PPS_RETENTION_MS } from "./constants";
import * as eventLog from "./eventLog";
import * as runLog from "./runLog";
import * as deviceLog from "./deviceLog";
import * as ppsLog from "./ppsLog";
import { transaction, request, done, openExisting } from "./idb";
import { enqueue } from "./storageQueue";
import { rowKey, parseEventLine } from "./protocol";
import { resultNs, lapsNs, resultTicks, frozenDurationNs } from "./results";
import { freezeCalibration } from "./calibration";
import { RUN_SCHEMA, isRecord } from "./engine";

export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
const VERSION = 4;
const PAGE = 2048;
const MAX_ROWS = 500000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 192 * 1024 * 1024;
// PPS pruning runs at startup. Allow one more day of edges.
const rowLimit = name => name === "pps" ? PPS_RETENTION_MS / 1000 + 86401 : MAX_ROWS;
const stores = { runs: runLog.STORE_RUNS, events: eventLog.STORE_EVENTS,
  pps: eventLog.STORE_PPS, quarantine: eventLog.STORE_QUARANTINE, log: eventLog.STORE_LOG };
const fail = message => { throw new Error(message); };
const object = v => v && typeof v === "object" && !Array.isArray(v);
const uint = v => Number.isSafeInteger(v) && v >= 0;
const tick = v => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= 18446744073709551615n;
const optionalTick = v => v == null || tick(v);
const decimal = v => typeof v === "string" && /^-?\d{1,80}$/.test(v);
const localFields = new Set(["id", "seq", "cursor", "throughSeq", "evidenceSeqs", "cpSeq", "imported", "durable"]);
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function portable(value) {
  if (Array.isArray(value)) return value.map(portable);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !localFields.has(k)).map(([k, v]) => [k, portable(v)]));
}
function equivalent(a, b, run = false) {
  const normalize = v => portable(run ? { ...v, armed: false, closed: true } : v);
  return canonical(normalize(a)) === canonical(normalize(b));
}
export async function checksum(value) {
  const bytes = new TextEncoder().encode(canonical(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), n => n.toString(16).padStart(2, "0")).join("");
}

async function readStore(store) {
  const rows = [];
  let range = null;
  for (;;) {
    const page = await request(store.getAll(range, PAGE));
    rows.push(...page);
    if (page.length < PAGE) return rows;
    const last = page.at(-1);
    const key = Array.isArray(store.keyPath) ? store.keyPath.map(k => last[k]) : last[store.keyPath];
    range = IDBKeyRange.lowerBound(key, true);
  }
}

async function readDatabase(db) {
  const tx = transaction(db, Object.values(stores));
  const [arrays] = await Promise.all([
    Promise.all(Object.values(stores).map(store => readStore(tx.objectStore(store)))),
    done(tx),
  ]);
  const data = Object.fromEntries(Object.keys(stores).map((key, i) => [key, arrays[i]]));
  data.runs = data.runs.filter(r => !r.deleted);
  return data;
}

function combine(stored, memory, key) {
  const rows = new Map();
  for (const row of stored) rows.set(key(row), row);
  for (const row of memory) rows.set(key(row), row);
  return [...rows.values()];
}

export function snapshot(memoryPps = []) {
  return enqueue(async () => {
    const db = eventLog.getDb();
    let reader, disk;
    try {
      reader = db || await openExisting(eventLog.DB_NAME, eventLog.DB_VERSION);
      disk = await readDatabase(reader);
      if (db && db === eventLog.getDb()) return disk;
    } catch {
      disk = { runs: [], events: [], pps: [], quarantine: [], log: [], partial: true };
    } finally {
      if (reader && reader !== db) reader.close();
    }
    // A failed write leaves the older evidence on disk and newer rows in memory.
    disk.runs = combine(disk.runs, runLog.all(), r => r.runId).filter(r => !runLog.isDeleted(r.runId));
    disk.events = combine(disk.events, eventLog.since(0), r => r.seq);
    disk.pps = combine(disk.pps, [...ppsLog.memoryEdges(), ...memoryPps], r => r.master_boot_id + ":" + r.tick);
    disk.quarantine = combine(eventLog.memoryQuarantine(), disk.quarantine, r => r.line);
    disk.log = deviceLog.withMemory(disk.log);
    return disk;
  });
}

const ppsFields = ["master_boot_id", "tick", "seg", "n", "utc", "received_at"];

function expand(name, value) {
  if (!Array.isArray(value)) return value;
  if (name === "pps" && value.length === ppsFields.length) {
    return Object.fromEntries(ppsFields.map((key, i) => [key, value[i]]));
  }
  if (name === "events" && value.length === 4) {
    const [seq, received_at, raw, usb_proto] = value;
    if (uint(seq) && uint(received_at) && uint(usb_proto) && typeof raw === "string") {
      const parsed = parseEventLine(raw);
      if (parsed.stage === "valid" && parsed.kind === "K" && parsed.rows.length === 1) {
        return { ...parsed.rows[0], seq, received_at, usb_proto };
      }
    }
  }
  fail("Invalid compact recovery row.");
}

// Compact only rows that decode exactly, including local metadata.
function compact(name, row) {
  if (name === "pps" && Object.keys(row).length === ppsFields.length &&
      ppsFields.every(k => row[k] !== undefined)) return ppsFields.map(k => row[k]);
  if (name !== "events" || row.kind !== "checkpoint" || typeof row.raw !== "string" ||
      !uint(row.received_at) || !uint(row.usb_proto) || !uint(row.seq)) return row;
  const tuple = [row.seq, row.received_at, row.raw, row.usb_proto];
  const parsed = parseEventLine(row.raw);
  if (parsed.stage !== "valid" || parsed.kind !== "K") return row;
  const source = parsed.rows[0];
  const restored = { ...source, seq: row.seq, received_at: row.received_at, usb_proto: row.usb_proto };
  if (Object.keys(restored).length !== Object.keys(row).length) return row;
  for (const key of Object.keys(restored)) {
    if (key === "radio_history" ? canonical(restored[key]) !== canonical(row[key]) : restored[key] !== row[key]) return row;
  }
  return tuple;
}

function encodePage(rows) {
  const bytes = strToU8(JSON.stringify(rows));
  if (bytes.length > MAX_PAGE_BYTES) fail("Backup page too large.");
  return [bytes.length, btoa(strFromU8(deflateSync(bytes), true))];
}

function decodePage([size, payload]) {
  try {
    // One extra byte distinguishes oversized output from an exact fit.
    const bytes = inflateSync(strToU8(atob(payload), true), { out: new Uint8Array(size + 1) });
    if (bytes.length !== size) fail("Invalid page size.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("Invalid compressed backup page.");
  }
}

// The checksum covers ordered page hashes per store.
async function pages(History, data, write) {
  const manifest = {};
  let expanded = 0;
  const names = ["History", ...Object.keys(stores)];
  for (const [index, name] of names.entries()) {
    const rows = name === "History" ? History : data[name];
    const compressed = name === "events" || name === "pps";
    const encoded = compressed && !write;
    const limit = encoded ? Math.ceil(rowLimit(name) / PAGE) : rowLimit(name);
    if (!Array.isArray(rows) || rows.length > limit) fail("Invalid " + name + " records.");
    if (write) {
      if (index === 1) write(',"recovery":{');
      write((index === 1 ? "" : ",") + JSON.stringify(name) + ":[");
    }
    const hashes = [];
    manifest[name] = hashes;
    const step = encoded ? 1 : PAGE;
    for (let start = 0; start < rows.length; start += step) {
      let page = rows.slice(start, start + step);
      if (write && compressed) page = page.map(row => compact(name, row));
      validateTree(page);
      if (compressed) {
        if (write) page = [encodePage(page)];
        const entry = page[0];
        if (!Array.isArray(entry) || entry.length !== 2 || !uint(entry[0]) || !entry[0] ||
            entry[0] > MAX_PAGE_BYTES || typeof entry[1] !== "string" || !entry[1] ||
            entry[1].length > MAX_PAGE_BYTES * 2) fail("Invalid compressed backup page.");
        expanded += entry[0];
        if (expanded > MAX_EXPANDED_BYTES) fail("Expanded backup exceeds the size limit.");
      }
      if (write) {
        const text = JSON.stringify(page, null, name === "History" ? 2 : 0);
        write((start ? "," : "") + text.slice(1, -1));
      }
      hashes.push(await checksum(page));
    }
    if (write) write("]");
  }
  return checksum(data.partial ? { partial: true, manifest } : manifest);
}

export async function packBlob(History, recovery) {
  const header = { format: "fsk-timekeeper", version: VERSION, exportedAt: new Date().toISOString() };
  if (recovery.partial) header.partial = true;
  else checkReferences(recovery);
  const parts = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  function write(text) {
    const part = encoder.encode(text);
    bytes += part.length;
    if (bytes > MAX_BACKUP_BYTES) fail("JSON exceeds the 64 MiB limit. No records were removed.");
    parts.push(part);
  }
  write(JSON.stringify(header).slice(0, -1));
  const hash = await pages(History, recovery, write);
  write('},"sha256":' + JSON.stringify(hash) + '}');
  return new Blob(parts, { type: "application/json" });
}

export async function pack(History, recovery) {
  return (await packBlob(History, recovery)).text();
}

function validateTree(v, depth = 0) {
  if (depth > 24) fail("JSON nesting is too deep.");
  if (typeof v === "number" && !Number.isFinite(v)) fail("Invalid number.");
  if (!v || typeof v !== "object") return;
  for (const [key, item] of Object.entries(v)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) fail("Invalid JSON field.");
    validateTree(item, depth + 1);
  }
}
function validateRun(r) {
  if (!object(r) || typeof r.runId !== "string" || !r.runId.length || r.runId.length > 160 ||
      !["sprint", "laps"].includes(r.mode) || !["pending", "verified", "invalid"].includes(r.verification) ||
      (r.classification != null && !["DNS", "DNF", "DSQ"].includes(r.classification))) fail("Invalid run record.");
  if (r.schema !== RUN_SCHEMA) fail("Unsupported run schema.");
  for (const key of ["startTick", "finishTick", "boundaryTick"]) if (!optionalTick(r[key])) fail("Invalid run timestamp.");
  if (r.durationNs != null && (!decimal(r.durationNs) || BigInt(r.durationNs) < 0n)) fail("Invalid result duration.");
  if (r.masterBootId != null && !tick(r.masterBootId)) fail("Invalid master session.");
  if (r.crossingTicks != null && (!Array.isArray(r.crossingTicks) || r.crossingTicks.some(t => !tick(t)))) fail("Invalid lap timestamps.");
  if (r.recordedAt != null && !uint(r.recordedAt)) fail("Invalid record time.");
  if (r.throughSeq != null && !uint(r.throughSeq)) fail("Invalid evidence cursor.");
  if (!object(r.nodes) || typeof r.armed !== "boolean" || typeof r.closed !== "boolean" || !uint(r.cursor)) fail("Invalid run snapshot.");
  if (r.calibration) {
    const c = r.calibration;
    if (c.version !== 1 || !["nominal", "gps", "gps-extrapolated"].includes(c.method) || !object(c.points)) fail("Invalid calibration.");
    for (const [t, p] of Object.entries(c.points)) {
      if (!tick(t) || !object(p) || !decimal(p.num) || !decimal(p.den) || BigInt(p.den) <= 0n) fail("Invalid calibration point.");
    }
  }
  try { resultNs(r); lapsNs(r); } catch { fail("Invalid timing data."); }
}

function validateEvidenceRefs(row, events) {
  if (row.evidenceSeqs == null) return;
  const refs = row.evidenceSeqs;
  if (!Array.isArray(refs) || refs.length > MAX_ROWS || refs.some(n => !uint(n) || n === 0 || !events.has(n)) ||
      new Set(refs).size !== refs.length) fail("Invalid evidence references.");
}

function checkReferences(data) {
  if (data.partial) fail("A partial backup cannot be restored.");
  const events = new Map();
  for (const e of data.events) events.set(e.seq, e);
  if (events.size !== data.events.length) fail("Duplicate evidence sequence.");
  for (const r of data.runs) {
    validateEvidenceRefs(r, events);
    for (const [node, ref] of Object.entries(r.nodes)) {
      const cp = events.get(ref?.cpSeq);
      if (!uint(ref?.cpSeq) || !ref.cpSeq || cp?.kind !== "checkpoint" || cp.node_id !== node ||
          cp.master_boot_id !== r.masterBootId || (ref.boot != null && cp.sensor_boot_id !== ref.boot) ||
          (ref.seq != null && cp.capture_seq !== ref.seq)) fail("Missing or mismatched Start checkpoint.");
    }
  }
  for (const row of data.log) validateEvidenceRefs(row, events);
}

// Import closes unfinished snapshots: frozen with same-session PPS, else nominal timing.
function finalizeImported(row, edges, old, now) {
  if (row.calibration || !resultTicks(row).length) return row;
  const withoutCalibration = r => ({ ...r, calibration: null, durationNs: null });
  const reuse = old?.calibration && equivalent(withoutCalibration(old), withoutCalibration(row), true);
  const calibration = reuse ? old.calibration : freezeCalibration(edges.filter(e => e.master_boot_id === row.masterBootId), resultTicks(row), now);
  const next = { ...row, calibration };
  next.durationNs = frozenDurationNs(next);
  return next;
}

export async function unpack(text) {
  if (typeof text !== "string" || text.length > MAX_BACKUP_BYTES || new Blob([text]).size > MAX_BACKUP_BYTES) {
    fail("JSON exceeds the 64 MiB limit.");
  }
  let file;
  try { file = JSON.parse(text); } catch { fail("Invalid JSON file."); }
  if (file?.partial === true) fail("A partial backup cannot be restored.");
  if (file?.format !== "fsk-timekeeper" || file.version !== VERSION || typeof file.exportedAt !== "string" || !object(file.recovery) ||
      !Array.isArray(file.History) || Object.keys(file.recovery).length !== Object.keys(stores).length ||
      Object.keys(file).some(k => !["format", "version", "exportedAt", "History", "recovery", "sha256"].includes(k))) {
    fail("Unsupported recovery JSON format.");
  }
  const data = file.recovery;
  if (file.sha256 !== await pages(file.History, data)) fail("JSON integrity check failed.");
  for (const name of ["events", "pps"]) {
    const encoded = data[name], rows = [];
    for (const [i, entry] of encoded.entries()) {
      if (i) await new Promise(resolve => setTimeout(resolve, 0));
      const page = decodePage(entry);
      if (!Array.isArray(page) || !page.length || page.length > PAGE || rows.length + page.length > rowLimit(name) ||
          (i < encoded.length - 1 && page.length !== PAGE)) fail("Invalid " + name + " page.");
      validateTree(page);
      for (const row of page) rows.push(expand(name, row));
    }
    data[name] = rows;
  }
  const ids = new Set();
  for (const r of data.runs) {
    validateRun(r);
    if (ids.has(r.runId)) fail("Duplicate run ID in file.");
    ids.add(r.runId);
  }
  for (const e of data.events) {
    if (!object(e) || !uint(e.seq) || e.seq === 0 ||
        !["capture", "checkpoint", "loss", "quarantine"].includes(e.kind) ||
        !(e.kind === "quarantine" ? optionalTick(e.master_boot_id) : tick(e.master_boot_id)) || typeof e.node_id !== "string") fail("Invalid evidence row.");
    if (e.kind !== "quarantine" && (!tick(e.sensor_boot_id) || !tick(e.master_tick) || !uint(e.capture_seq))) fail("Invalid evidence timestamp.");
  }
  for (const e of data.pps) {
    if (!object(e) || !tick(e.master_boot_id) || !tick(e.tick) || !uint(e.n) || !uint(e.seg) || e.seg < 1 || !uint(e.received_at)) fail("Invalid PPS edge.");
  }
  for (const r of data.quarantine) if (!object(r) || typeof r.line !== "string" || typeof r.raw !== "string") fail("Invalid quarantine row.");
  for (const r of data.log) {
    if (!object(r) || !uint(r.at) || typeof r.kind !== "string") fail("Invalid device log row.");
  }
  checkReferences(data);
  return data;
}

const evidenceKey = r => r.kind === "quarantine" ? `q:${r.master_boot_id}:${r.hseq}` : rowKey(r);

// Checked while merging in one transaction: any conflict rolls every store back.
export function merge(data) {
  return enqueue(async () => {
    checkReferences(data);
    const db = eventLog.getDb();
    if (!db) fail("Browser storage is unavailable. Import was not applied.");
    const tx = transaction(db, Object.values(stores), "readwrite");
    const finished = done(tx);
    // Install the rejection handler before doing request-level work.
    finished.catch(() => {});
    const addedEvents = [], addedRuns = [];
    let added = 0, skipped = 0;
    try {
      const values = await Promise.all(Object.values(stores).map(s => readStore(tx.objectStore(s))));
      const existing = Object.fromEntries(Object.keys(stores).map((k, i) => [k, values[i]]));
      const runsById = new Map(existing.runs.map(r => [r.runId, r]));
      const edges = [...new Map([...existing.pps, ...data.pps].map(e => [`${e.master_boot_id}:${e.tick}`, e])).values()];
      const now = Date.now();
      data = { ...data, runs: data.runs.map(r => finalizeImported(r, edges, runsById.get(r.runId), now)) };
      for (const r of data.runs) {
        const old = runsById.get(r.runId);
        if (old && !old.deleted && !equivalent(old, r, true)) fail(`Conflicting run: ${r.runId}. Nothing was imported.`);
      }
      const eventIds = new Map(existing.events.map(r => [evidenceKey(r), r]));
      const remap = new Map();
      const ordered = [...data.events].sort((a, b) => a.seq - b.seq);
      const eventStore = tx.objectStore(stores.events);
      for (let start = 0; start < ordered.length; start += PAGE) {
        const page = ordered.slice(start, start + PAGE);
        const inserts = [];
        for (const e of page) {
          const key = evidenceKey(e), old = eventIds.get(key);
          if (old) {
            // Reception time is local.
            if (!equivalent({ ...old, received_at: 0 }, { ...e, received_at: 0 })) fail("Conflicting evidence. Nothing was imported.");
          } else {
            const row = { ...e };
            delete row.seq;
            eventIds.set(key, row);
            inserts.push(row);
          }
        }
        const keys = await Promise.all(inserts.map(row => request(eventStore.add(row))));
        inserts.forEach((row, i) => { row.seq = keys[i]; });
        addedEvents.push(...inserts);
        for (const e of page) remap.set(e.seq, eventIds.get(evidenceKey(e)).seq);
      }
      const sourceSeqs = [...remap.keys()].sort((a, b) => a - b);
      // Seq ranges are source-local: keep membership and order, even of an earlier import's list.
      const evidence = (row, from = row.cursor ?? 0) => {
        const source = row.evidenceSeqs ?? sourceSeqs.filter(seq => seq > from && (row.throughSeq == null || seq <= row.throughSeq));
        const evidenceSeqs = [...new Set(source.map(seq => remap.get(seq)))];
        const low = evidenceSeqs.reduce((n, seq) => Math.min(n, seq), Infinity);
        const high = evidenceSeqs.reduce((n, seq) => Math.max(n, seq), 0);
        return { evidenceSeqs, from: low === Infinity ? 0 : low - 1, throughSeq: high };
      };
      for (const name of ["pps", "quarantine", "log"]) {
        const key = r => name === "pps" ? `${r.master_boot_id}:${r.tick}` : name === "quarantine" ? r.line : canonical(portable(r));
        const known = new Map(existing[name].map(r => [key(r), r]));
        const inserts = [];
        for (const r of data[name]) {
          const old = known.get(key(r));
          if (old) {
            if (name !== "log" && !equivalent({ ...old, received_at: 0, at: 0 }, { ...r, received_at: 0, at: 0 })) fail(`Conflicting ${name}. Nothing was imported.`);
            continue;
          }
          const row = { ...r }; delete row.id;
          if (name === "log" && row.throughSeq != null) {
            const refs = evidence(row, 0);
            row.evidenceSeqs = refs.evidenceSeqs;
            row.throughSeq = refs.throughSeq;
          }
          inserts.push(row);
          known.set(key(r), r);
        }
        const store = tx.objectStore(stores[name]);
        for (let start = 0; start < inserts.length; start += PAGE) {
          await Promise.all(inserts.slice(start, start + PAGE).map(row => request(store.add(row))));
        }
      }
      for (const r of data.runs) {
        if (runsById.has(r.runId) && !runsById.get(r.runId).deleted) {
          const old = runsById.get(r.runId);
          if (old.durable === false) {
            const saved = { ...old, durable: true };
            await request(tx.objectStore(stores.runs).put(saved)); addedRuns.push(saved);
          }
          if (isRecord(r)) skipped++;
          continue;
        }
        // Explicit import may restore a previously deleted record.
        const refs = evidence(r);
        const row = { ...r, durable: true, armed: false, closed: true, imported: true, cursor: refs.from,
          throughSeq: refs.throughSeq, evidenceSeqs: refs.evidenceSeqs,
          nodes: Object.fromEntries(Object.entries(r.nodes).map(([node, v]) => [node, { ...v, cpSeq: remap.get(v.cpSeq) }])) };
        await request(tx.objectStore(stores.runs).put(row)); addedRuns.push(row);
        if (isRecord(row)) added++;
      }
      await finished;
    } catch (error) {
      try { tx.abort(); } catch { /* already aborted */ }
      await finished.catch(() => {});
      throw error;
    }
    runLog.adopt(addedRuns);
    eventLog.adopt(addedEvents);
    return { added, skipped };
  });
}
