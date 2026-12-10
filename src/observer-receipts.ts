import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import { key, object, time } from "./activity.js";
import { archived } from "./dispatch.js";
import { EventStream, type Frame } from "./event-stream.js";
import { digest, sha256 } from "./hash.js";
import { bounded, originals, readJSON } from "./ingest.js";
import { compare, observation, scope, sortObservations, type Observation, type Scope } from "./observations.js";
import type { Seat } from "./session.js";

const maximumChannels = 16;
const maximumRecords = 30_000;
const maximumOriginal = 256 * 1024;
const maximumAggregate = 32 * 1024 * 1024;
const bound = 12 * 1024 * 1024;

export type Reason =
  | "half_credential" | "invalid_credential" | "digest_mismatch" | "length_mismatch" | "invalid_text"
  | "source_mismatch" | "impersonation" | "unqualified_handler" | "not_observer" | "wrong_room"
  | "unknown_session" | "unknown_clip" | "clip_mismatch" | "chain_order" | "contested"
  | "conflicting_observations" | "mixed_authors";

export interface Hop {
  seat: string;
  received: number;
}
export interface Claim {
  sha256: string;
  length: number;
}
export interface Source {
  id: string;
  length: number;
  hash: string;
}
export interface Problem {
  channel: string;
  begin: number;
  end: number;
  reason: string;
}
interface ClipWindow {
  start: number;
  end: number;
}
interface Wire {
  copy: string;
  received: number;
  chain: Hop[];
  declared: Claim | null;
  declaredInvalid: boolean;
  original: string | null;
  originalInvalid: boolean;
  note: string;
}
interface Delivery extends Wire {
  id: string;
  channel: string;
  bytes: Buffer | null;
  record: { channel: string; begin: number; end: number; sha256: string; base64: string };
}
interface Manifest {
  show: string;
  report: string | null;
  channels: { id: string; path: string }[];
}
interface Audit {
  sessions: Map<string, string>;
  clips: Map<string, ClipWindow>;
}

function list<T>(raw: unknown, limit: number, label: string, read: (value: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > limit) throw new Error("invalid " + label + " collection");
  return raw.map(read);
}

function hash(value: unknown, label = "observation digest") {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("invalid " + label);
  return value;
}

function noteText(value: unknown) {
  if (value === undefined) return "";
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 2048) {
    throw new Error("invalid delivery note");
  }
  return value.normalize("NFC");
}

function hop(raw: unknown): Hop {
  const row = object(raw, ["seat", "received"], "handover hop");
  return { seat: key(row.seat, "handover seat"), received: time(row.received, "handover receipt") };
}

function claim(raw: unknown): Claim {
  const row = object(raw, ["sha256", "length"], "observation credential");
  return { sha256: hash(row.sha256), length: time(row.length, "observation byte count") };
}

function encodedOriginal(raw: unknown) {
  const row = object(raw, ["encoding", "data"], "observation original");
  if (row.encoding !== "base64" || typeof row.data !== "string" || !row.data.length) {
    throw new Error("invalid observation original");
  }
  if (row.data.length % 4 || row.data.length > Math.ceil(maximumOriginal / 3) * 4
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(row.data)) throw new Error("invalid observation original");
  const bytes = Buffer.from(row.data, "base64");
  if (bytes.toString("base64") !== row.data) throw new Error("invalid observation original");
  return row.data;
}

export function manifest(raw: unknown): Manifest {
  const record = object(raw, ["schema", "show", "report", "channels"], "observer receipts");
  if (record.schema !== "show-observers/1") throw new Error("unsupported observer receipts");
  const channels = list(record.channels, maximumChannels, "observer channel", item => {
    const row = object(item, ["id", "path"], "observer channel");
    if (typeof row.path !== "string" || !row.path || isAbsolute(row.path) || row.path.includes("\0")) {
      throw new Error("invalid channel path");
    }
    if (row.path.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
      throw new Error("invalid channel path");
    }
    return { id: key(row.id, "channel"), path: row.path };
  }).sort((a, b) => compare(a.id, b.id));
  if (!channels.length || new Set(channels.map(row => row.id)).size !== channels.length) {
    throw new Error("duplicate or empty channel");
  }
  return { show: key(record.show, "show"),
    report: Object.hasOwn(record, "report") ? hash(record.report, "report") : null, channels };
}

function wire(frame: Frame & { ok: true }): Wire {
  const data = object(frame.data, ["received", "chain", "declared", "original", "note"], "delivery");
  const chain = list(data.chain, 8, "handover", hop);
  if (!chain.length) throw new Error("missing handover chain");
  let declared: Claim | null = null;
  let declaredInvalid = false;
  if (Object.hasOwn(data, "declared")) {
    try {
      declared = claim(data.declared);
    } catch {
      declaredInvalid = true;
    }
  }
  let original: string | null = null;
  let originalInvalid = false;
  if (Object.hasOwn(data, "original")) {
    try {
      original = encodedOriginal(data.original);
    } catch {
      originalInvalid = true;
    }
  }
  if (!declared && !original && !declaredInvalid && !originalInvalid) {
    throw new Error("delivery carries neither credential nor original");
  }
  return { copy: frame.id, received: time(data.received, "delivery receipt"), chain,
    declared, declaredInvalid, original, originalInvalid, note: noteText(data.note) };
}

interface Scan {
  sources: Source[];
  deliveries: Delivery[];
  problems: Problem[];
}

async function channelFiles(manifestPath: string, entries: Manifest["channels"]) {
  const root = await realpath(dirname(manifestPath));
  const files: { id: string; location: string }[] = [];
  for (const entry of entries) {
    const location = await realpath(resolvePath(root, entry.path));
    const local = relative(root, location);
    if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) {
      throw new Error("channel escaped receipt manifest");
    }
    files.push({ id: entry.id, location });
  }
  return files;
}

export async function scan(manifestPath: string, entries: Manifest): Promise<Scan> {
  const sources: Source[] = [];
  const deliveries: Delivery[] = [];
  const problems: Problem[] = [];
  let aggregate = 0;
  for (const channel of await channelFiles(manifestPath, entries.channels)) {
    const wires: Wire[] = [];
    const spans: { begin: number; end: number }[] = [];
    const source = await bounded(channel.location, bound, async (file, size) => {
      aggregate += size;
      if (aggregate > maximumAggregate) throw new Error("aggregate receipt limit exceeded");
      const decoder = new EventStream(channel.id, frame => {
        if (deliveries.length + wires.length >= maximumRecords) throw new Error("receipt count exceeds limit");
        if (!frame.ok) {
          problems.push({ channel: channel.id, begin: frame.begin, end: frame.end, reason: frame.reason });
          return;
        }
        try {
          wires.push(wire(frame));
          spans.push({ begin: frame.begin, end: frame.end });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          problems.push({ channel: channel.id, begin: frame.begin, end: frame.end, reason: error.message });
        }
      }, ["delivery"]);
      const hashState = createHash("sha256");
      let length = 0;
      for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: 64 * 1024 })) {
        const bytes = chunk as Buffer;
        length += bytes.length;
        hashState.update(bytes);
        decoder.push(bytes);
      }
      if (length !== size) throw new Error("channel size changed");
      decoder.finish();
      return { id: channel.id, length, hash: hashState.digest("hex") };
    });
    sources.push(source);
    const records = await originals(channel.location, source, spans, "base64");
    wires.forEach((row, index) => {
      const span = spans[index];
      deliveries.push({ ...row, id: channel.id + "/" + span.begin, channel: channel.id,
        bytes: row.original === null ? null : Buffer.from(row.original, "base64"),
        record: { channel: channel.id, begin: span.begin, end: span.end,
          base64: records[index], sha256: sha256(Buffer.from(records[index], "base64")) } });
    });
  }
  deliveries.sort((a, b) => compare(a.record.channel, b.record.channel) || a.record.begin - b.record.begin);
  sources.sort((a, b) => compare(a.id, b.id));
  return { sources, deliveries, problems };
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function parsed(bytes: Buffer): Observation[] {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new Error("invalid observation text");
  }
  const record = object(value, ["checks"], "observation original");
  return sortObservations(list(record.checks, 20_000, "observation", observation));
}

export const reasons: Reason[] = ["contested", "invalid_credential", "digest_mismatch", "length_mismatch",
  "mixed_authors", "impersonation", "source_mismatch", "unqualified_handler", "not_observer",
  "unknown_session", "unknown_clip", "wrong_room", "clip_mismatch", "chain_order", "half_credential",
  "invalid_text", "conflicting_observations"];

export function reasonOf(issues: Iterable<Reason>) {
  const set = new Set(issues);
  return reasons.find(row => set.has(row)) ?? null;
}

interface Evaluated {
  row: Delivery;
  issues: Set<Reason>;
  checks: Observation[];
  computed: Claim | null;
  integrity: "match" | "mismatch" | "absent";
  source: "match" | "mismatch" | "absent";
  deliveryStatus: "accepted" | "pending" | "rejected";
  copyStatus: "accepted" | "pending";
  reason: Reason | null;
}

function evaluate(row: Delivery, rules: Scope, audit: Audit): Evaluated {
  const issues = new Set<Reason>();
  let checks: Observation[] = [];
  let computed: Claim | null = null;
  let integrity: Evaluated["integrity"] = "absent";
  let source: Evaluated["source"] = "absent";

  if (row.declaredInvalid || row.originalInvalid) issues.add("invalid_credential");
  if (!row.declared || !row.bytes) issues.add("half_credential");
  if (row.bytes) {
    computed = { sha256: sha256(row.bytes), length: row.bytes.length };
    if (row.declared) {
      if (row.declared.length !== computed.length) {
        integrity = "mismatch";
        issues.add("length_mismatch");
      } else if (row.declared.sha256 !== computed.sha256) {
        integrity = "mismatch";
        issues.add("digest_mismatch");
      } else integrity = "match";
    }
    try {
      checks = parsed(row.bytes);
    } catch {
      issues.add("invalid_text");
    }
  }

  const issuer = row.chain[0];
  const issuerSeat: Seat | undefined = rules.seats.get(issuer.seat);
  if (!issuerSeat || issuerSeat.role !== "observer") issues.add("not_observer");
  for (let index = 1; index < row.chain.length; index++) {
    if (row.chain[index].received < row.chain[index - 1].received) issues.add("chain_order");
    const handler: Seat | undefined = rules.seats.get(row.chain[index].seat);
    if (!handler || handler.role !== "moderator") issues.add("unqualified_handler");
  }
  if (issuer.received > row.received) issues.add("chain_order");

  const authors = [...new Set(checks.map(check => check.seat))].sort(compare);
  if (authors.length) {
    source = authors.length === 1 && authors[0] === issuer.seat ? "match" : "mismatch";
    if (authors.length !== 1) issues.add("mixed_authors");
    else if (authors[0] !== issuer.seat) issues.add("source_mismatch");
    for (const check of checks) {
      const seat: Seat | undefined = rules.seats.get(check.seat);
      if (!seat || seat.role !== "observer") issues.add("not_observer");
      const room = audit.sessions.get(check.session);
      if (room === undefined) issues.add("unknown_session");
      else if (seat && seat.room !== room) issues.add("wrong_room");
      const window = audit.clips.get(check.session + "/" + check.clip);
      if (!window) issues.add("unknown_clip");
      else if (check.start > window.start || check.end < window.end) issues.add("clip_mismatch");
    }
  }
  return { row, issues, checks, computed, integrity, source,
    deliveryStatus: "pending", copyStatus: "pending", reason: null };
}

function identity(row: Delivery) {
  return digest({ copy: row.copy, channel: row.channel, received: row.received, chain: row.chain,
    declared: row.declared, original: row.original, note: row.note });
}

function discardable(row: Evaluated) {
  return row.integrity === "mismatch" || row.issues.has("invalid_credential") ||
    row.issues.has("invalid_text") || row.issues.has("source_mismatch");
}

function unverified(row: Evaluated) {
  return row.issues.size > 0 || row.integrity !== "match" || row.source !== "match";
}

/**
 * A body that names one observer but arrives under a different claiming seat is
 * someone else's record being presented as their own. Only the borrowing delivery
 * is marked; the genuine issue keeps the seat that matches the body.
 */
function provenance(rows: Evaluated[]) {
  for (const row of rows) {
    if (row.source === "mismatch") row.issues.add("impersonation");
  }
}

interface CopyResult {
  copy: string;
  items: Evaluated[];
  status: "accepted" | "pending";
  reason: Reason | null;
  accepted: Evaluated[];
}

/**
 * Resolve one disclosure number across both channels. A copy is only counted into
 * the evidence when its text is unique and some delivery of the same number carries a
 * credential that the bytes actually match. Half credentials, mismatching texts and
 * text-without-credential stay pending and are never folded into the evidence count.
 */
function resolveCopy(copy: string, items: Evaluated[]): CopyResult {
  const bodies = items.filter(item => item.row.bytes && !item.row.originalInvalid);
  const claims = items.filter(item => item.row.declared && !item.row.declaredInvalid);
  const contents = new Map<string, Evaluated[]>();
  for (const item of bodies) {
    if (!item.computed) continue;
    const rows = contents.get(item.computed.sha256) ?? [];
    rows.push(item);
    contents.set(item.computed.sha256, rows);
  }
  const declared = new Set(claims.map(item => item.row.declared!.sha256));
  let reason: Reason | null = null;
  if (contents.size > 1) reason = "contested";
  else if (declared.size > 1) reason = "contested";
  else if (contents.size === 0) reason = "half_credential";
  else if (declared.size === 0) reason = "half_credential";
  else if (![...contents.keys()].some(row => declared.has(row))) reason = "digest_mismatch";

  if (reason) {
    for (const item of items) {
      const extra = [...item.issues];
      item.copyStatus = "pending";
      item.deliveryStatus = discardable(item) ? "rejected" : "pending";
      item.reason = reasonOf([reason, ...extra]) ?? reason;
    }
    return { copy, items, status: "pending", reason, accepted: [] };
  }

  const only = [...contents.keys()][0];
  const winners = contents.get(only)!.filter(item => !unverified(item) && !discardable(item))
    .sort((a, b) => a.row.received - b.row.received || compare(a.row.id, b.row.id));
  if (!winners.length) {
    for (const item of items) {
      item.copyStatus = "pending";
      item.deliveryStatus = discardable(item) ? "rejected" : "pending";
      item.reason = reasonOf(item.issues) ?? "source_mismatch";
    }
    return { copy, items, status: "pending", reason: reasonOf(items.flatMap(item => [...item.issues])) ??
      "source_mismatch", accepted: [] };
  }
  const canonical = winners[0];
  for (const item of items) {
    if (winners.includes(item)) {
      item.copyStatus = "accepted";
      item.deliveryStatus = "accepted";
      item.reason = null;
      continue;
    }
    item.copyStatus = "accepted";
    item.deliveryStatus = discardable(item) ? "rejected" : "pending";
    item.reason = reasonOf(item.issues) ?? (item.row.bytes ? "contested" : "half_credential");
  }
  return { copy, items, status: "accepted", reason: null, accepted: winners };
}

export interface DeliveryReport {
  id: string;
  copy: string;
  channel: string;
  kind: "independent" | "forwarded" | "credential" | "impersonation";
  observer: string;
  uploader: string;
  chain: string[];
  received: number;
  record: { channel: string; begin: number; end: number; sha256: string };
  declared: Claim | null;
  computed: Claim | null;
  integrity: Evaluated["integrity"];
  source: Evaluated["source"];
  status: Evaluated["deliveryStatus"];
  reason: Reason | null;
  issues: Reason[];
  note: string;
}

function kind(row: Evaluated): DeliveryReport["kind"] {
  if (row.issues.has("source_mismatch") || row.issues.has("impersonation") ||
      row.issues.has("unqualified_handler") || row.issues.has("mixed_authors")) return "impersonation";
  if (!row.row.bytes) return "credential";
  return row.row.chain.length > 1 ? "forwarded" : "independent";
}

function report(row: Evaluated): DeliveryReport {
  return { id: row.row.id, copy: row.row.copy, channel: row.row.channel, kind: kind(row),
    observer: row.row.chain[0].seat, uploader: row.row.chain[row.row.chain.length - 1].seat,
    chain: row.row.chain.map(item => item.seat), received: row.row.received,
    record: { channel: row.row.record.channel, begin: row.row.record.begin, end: row.row.record.end,
      sha256: row.row.record.sha256 },
    declared: row.row.declared, computed: row.computed, integrity: row.integrity, source: row.source,
    status: row.deliveryStatus, reason: row.reason, issues: [...row.issues].sort(compare),
    note: row.row.note };
}

export interface Coverage {
  session: string;
  clip: string;
  window: ClipWindow;
  access: "public" | "internal";
  status: "public" | "internal" | "incomplete" | "outside_session" | "missing_coverage" |
    "conflicting_evidence" | "duplicate_clip" | "no_demonstration" | "uncovered" | "single_observer" |
    "contested" | "conflicting_observations";
  independent: number;
  both: boolean;
  observed: { seat: string; delivered: string[]; channels: string[]; forwarded: boolean;
    verdicts: ("confirmed" | "obscured")[] }[];
  pending: { seat: string; copies: string[]; channels: string[]; reason: Reason }[];
}

export interface Intake {
  schema: "show-observer-intake/1";
  show: string;
  report: string;
  cutoff: number;
  applied: boolean;
  releaseFingerprint: string;
  acceptedFingerprint: string;
  sources: Source[];
  problems: Problem[];
  deliveries: DeliveryReport[];
  copies: {
    copy: string;
    observer: string;
    status: "accepted" | "pending";
    reason: Reason | null;
    channels: string[];
    deliveries: string[];
    uploaders: string[];
  }[];
  pending: {
    copy: string;
    observer: string;
    reason: Reason;
    deliveries: { id: string; channel: string; observer: string; uploader: string; issue: Reason | null }[];
  }[];
  coverage: Coverage[];
  totals: { deliveries: number; duplicates: number; copies: number; accepted: number; pending: number;
    rejected: number };
}

function fingerprint(rows: Observation[]) {
  return digest(sortObservations(rows));
}

async function context(directory: string, receiptPath: string, reportPath: string) {
  const [rules, entries, issued] = await Promise.all([
    readJSON(directory).then(value => scope(value)),
    readJSON(receiptPath, 128 * 1024).then(manifest),
    archived(reportPath),
  ]);
  if (rules.show !== issued.report.show || entries.show !== issued.report.show) {
    throw new Error("observer receipts refer to another show");
  }
  if (entries.report !== null && entries.report !== issued.checksum) {
    throw new Error("observer receipts refer to another report");
  }
  const audit: Audit = {
    sessions: new Map(issued.report.sessions.map(row => [row.id, row.room])),
    clips: new Map(issued.report.clips.map(row => [row.session + "/" + row.id,
      { start: row.window.start, end: row.window.end }])),
  };
  return { rules, entries, issued, audit };
}

function cutoffOf(issued: Awaited<ReturnType<typeof archived>>, cutoff: number | undefined) {
  return cutoff === undefined ? issued.report.cutoff :
    time(cutoff, "observer cutoff", issued.report.cutoff);
}

function collect(rows: Delivery[], rules: Scope, audit: Audit) {
  const seen = new Set<string>();
  const kept: Evaluated[] = [];
  let duplicates = 0;
  for (const row of rows) {
    const id = identity(row);
    if (seen.has(id)) {
      duplicates++;
      continue;
    }
    seen.add(id);
    kept.push(evaluate(row, rules, audit));
  }
  provenance(kept);
  return { rows: kept, duplicates };
}

function resolveAll(rows: Evaluated[]) {
  const groups = new Map<string, Evaluated[]>();
  for (const row of rows) {
    const items = groups.get(row.row.copy) ?? [];
    items.push(row);
    groups.set(row.row.copy, items);
  }
  return [...groups.keys()].sort(compare).map(copy => resolveCopy(copy, groups.get(copy)!));
}

function unique(rows: Observation[]) {
  const known = new Map<string, Observation>();
  for (const row of rows) known.set(digest(row), row);
  return [...known.values()];
}

export async function intake(directory: string, receiptPath: string, reportPath: string,
    cutoff?: number): Promise<Intake> {
  const { rules, entries, issued, audit } = await context(directory, receiptPath, reportPath);
  const asOf = cutoffOf(issued, cutoff);
  const scanned = await scan(receiptPath, entries);
  const { rows, duplicates } = collect(scanned.deliveries.filter(row => row.received <= asOf), rules, audit);
  const copies = resolveAll(rows);
  const accepted = copies.filter(row => row.status === "accepted");
  const acceptedRows = accepted.flatMap(row => row.accepted);
  const used = unique(acceptedRows.flatMap(row => row.checks));
  const applied = fingerprint(used.filter(row => row.seen <= issued.report.cutoff)) ===
    issued.report.inputs.checks;

  const coverage: Coverage[] = issued.report.clips.map(row => {
    const window = { start: row.window.start, end: row.window.end };
    const observed: Coverage["observed"] = [];
    const pending: Coverage["pending"] = [];
    const seenChecks = (item: Evaluated) => item.checks.filter(check =>
      check.session === row.session && check.clip === row.id && check.seen <= issued.report.cutoff &&
      check.start <= window.start && check.end >= window.end);
    for (const copy of copies) {
      for (const item of copy.items) {
        const matching = seenChecks(item);
        if (!matching.length) continue;
        const seat = item.row.chain[0].seat;
        if (copy.status === "accepted" && item.deliveryStatus === "accepted" &&
            kind(item) !== "impersonation") {
          const found = observed.find(entry => entry.seat === seat);
          if (found) {
            if (!found.delivered.includes(item.row.id)) found.delivered.push(item.row.id);
            if (!found.channels.includes(item.row.channel)) found.channels.push(item.row.channel);
            found.forwarded ||= item.row.chain.length > 1;
            found.verdicts.push(...matching.map(check => check.verdict));
          } else observed.push({ seat, delivered: [item.row.id], channels: [item.row.channel],
            forwarded: item.row.chain.length > 1, verdicts: matching.map(check => check.verdict) });
        } else if (copy.status === "pending" || kind(item) === "impersonation") {
          const reason = kind(item) === "impersonation" ? "impersonation" as Reason :
            copy.reason ?? item.reason ?? "contested";
          const found = pending.find(entry => entry.seat === seat);
          if (found) found.copies.push(item.row.copy);
          else pending.push({ seat, copies: [item.row.copy], channels: [item.row.channel], reason });
        }
      }
    }
    observed.sort((a, b) => compare(a.seat, b.seat));
    for (const entry of observed) {
      entry.delivered.sort(compare);
      entry.channels.sort(compare);
    }
    pending.sort((a, b) => compare(a.seat, b.seat) || compare(a.reason, b.reason));
    const confirmed = new Set(observed.filter(entry => entry.verdicts.includes("confirmed"))
      .map(entry => entry.seat));
    const obscured = observed.some(entry => entry.verdicts.includes("obscured"));
    let status: Coverage["status"];
    if (row.status !== "public" && row.status !== "internal") status = row.status;
    else if (obscured) status = "conflicting_observations";
    else if (confirmed.size >= 2) status = row.status;
    else if (confirmed.size === 1) status = "single_observer";
    else if (pending.length) status = "contested";
    else status = "uncovered";
    return { session: row.session, clip: row.id, window, access: row.status === "public" ? "public" : "internal",
      status, independent: confirmed.size, both: confirmed.size >= 2 && !obscured, observed, pending };
  });

  return {
    schema: "show-observer-intake/1",
    show: rules.show,
    report: issued.checksum,
    cutoff: asOf,
    applied,
    releaseFingerprint: issued.report.inputs.checks,
    acceptedFingerprint: fingerprint(used),
    sources: scanned.sources,
    problems: scanned.problems,
    deliveries: rows.map(report).sort((a, b) => a.received - b.received || compare(a.id, b.id)),
    copies: copies.map(copy => ({
      copy: copy.copy,
      observer: copy.items[0].row.chain[0].seat,
      status: copy.status,
      reason: copy.reason,
      channels: [...new Set(copy.items.map(item => item.row.channel))].sort(compare),
      deliveries: copy.items.map(item => item.row.id).sort(compare),
      uploaders: [...new Set(copy.items.map(item => item.row.chain[item.row.chain.length - 1].seat))]
        .sort(compare),
    })),
    pending: copies.filter(copy => copy.status === "pending").map(copy => ({
      copy: copy.copy,
      observer: copy.items[0].row.chain[0].seat,
      reason: copy.reason ?? "contested",
      deliveries: copy.items.map(item => ({ id: item.row.id, channel: item.row.channel,
        observer: item.row.chain[0].seat, uploader: item.row.chain[item.row.chain.length - 1].seat,
        issue: item.reason })),
    })),
    coverage,
    totals: { deliveries: rows.length, duplicates, copies: copies.length,
      accepted: copies.filter(copy => copy.status === "accepted").length,
      pending: copies.filter(copy => copy.status === "pending").length,
      rejected: rows.filter(row => row.deliveryStatus === "rejected").length },
  };
}

export interface Ledger {
  schema: "show-observer-ledger/1";
  show: string;
  report: string;
  cutoff: number;
  sources: Source[];
  problems: Problem[];
  entries: {
    id: string;
    copy: string;
    channel: string;
    kind: DeliveryReport["kind"];
    observer: string;
    uploader: string;
    received: number;
    handover: { seat: string; role: string; received: number }[];
    record: { channel: string; begin: number; end: number; sha256: string; base64: string };
    declared: Claim | null;
    recomputed: Claim | null;
    integrity: Evaluated["integrity"];
    source: { claimed: string; observed: string[]; verdict: Evaluated["source"] };
    checks: { id: string; seat: string; session: string; clip: string; start: number; end: number;
      seen: number; verdict: string; issued: ClipWindow | null; issue: Reason | null }[];
    original: { encoding: "base64"; data: string } | null;
    issues: Reason[];
    verdict: "verified" | "rejected";
  }[];
  totals: { deliveries: number; verified: number; rejected: number; mismatched: number;
    swaps: number; problems: number };
}

export async function observerLedger(directory: string, receiptPath: string, reportPath: string,
    cutoff?: number): Promise<Ledger> {
  const { rules, entries, issued, audit } = await context(directory, receiptPath, reportPath);
  const asOf = cutoffOf(issued, cutoff);
  const scanned = await scan(receiptPath, entries);
  const rows = scanned.deliveries.filter(row => row.received <= asOf)
    .map(row => evaluate(row, rules, audit));
  provenance(rows);

  const copyContents = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.computed) continue;
    const contents = copyContents.get(row.row.copy) ?? new Set<string>();
    contents.add(row.computed.sha256);
    copyContents.set(row.row.copy, contents);
  }
  let swaps = 0;
  for (const row of rows) {
    if (row.computed && (copyContents.get(row.row.copy)?.size ?? 0) > 1) row.issues.add("contested");
  }

  const entriesOut = rows.map(row => {
    const issues = [...row.issues].sort(compare);
    if (issues.includes("contested")) swaps++;
    return {
      id: row.row.id, copy: row.row.copy, channel: row.row.channel, kind: kind(row),
      observer: row.row.chain[0].seat, uploader: row.row.chain[row.row.chain.length - 1].seat,
      received: row.row.received,
      handover: row.row.chain.map(item => ({ seat: item.seat, received: item.received,
        role: rules.seats.get(item.seat)?.role ?? "unknown" })),
      record: row.row.record,
      declared: row.row.declared, recomputed: row.computed, integrity: row.integrity,
      source: { claimed: row.row.chain[0].seat,
        observed: [...new Set(row.checks.map(check => check.seat))].sort(compare), verdict: row.source },
      checks: row.checks.map(check => {
        const window = audit.clips.get(check.session + "/" + check.clip) ?? null;
        const issue: Reason | null = !window ? "unknown_clip"
          : check.start > window.start || check.end < window.end ? "clip_mismatch" : null;
        return { id: check.id, seat: check.seat, session: check.session, clip: check.clip,
          start: check.start, end: check.end, seen: check.seen, verdict: check.verdict,
          issued: window, issue };
      }),
      original: row.row.original ? { encoding: "base64" as const, data: row.row.original } : null,
      issues,
      verdict: issues.length ? "rejected" as const : "verified" as const,
    };
  });
  return {
    schema: "show-observer-ledger/1",
    show: rules.show,
    report: issued.checksum,
    cutoff: asOf,
    sources: scanned.sources,
    problems: scanned.problems,
    entries: entriesOut,
    totals: { deliveries: entriesOut.length,
      verified: entriesOut.filter(row => row.verdict === "verified").length,
      rejected: entriesOut.filter(row => row.verdict === "rejected").length,
      mismatched: entriesOut.filter(row => row.integrity === "mismatch").length,
      swaps, problems: scanned.problems.length },
  };
}

export function ledgerDigest(ledger: Ledger) {
  return digest(ledger);
}

export async function verifyObserverLedger(directory: string, receiptPath: string, reportPath: string,
    path: string) {
  const envelope = object(await readJSON(path, 64 * 1024 * 1024), ["checksum", "ledger"],
    "observer ledger envelope");
  if (envelope.checksum !== digest(envelope.ledger)) throw new Error("observer ledger checksum mismatch");
  const ledger = object(envelope.ledger, ["schema", "show", "report", "cutoff", "sources", "problems",
    "entries", "totals"], "observer ledger");
  if (ledger.schema !== "show-observer-ledger/1") throw new Error("unsupported observer ledger");
  const cutoff = time(ledger.cutoff, "ledger cutoff");
  if (digest(await observerLedger(directory, receiptPath, reportPath, cutoff)) !== envelope.checksum) {
    throw new Error("observer originals have changed");
  }
  return { verified: true, checksum: envelope.checksum as string };
}
