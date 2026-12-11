import { createHash } from "node:crypto";
import { key, object, time } from "./activity.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { EventStream, type Frame } from "./event-stream.js";
import { bounded, exact, inventory, originals, readJSON } from "./ingest.js";
import { compare, scope } from "./observations.js";
import type { Seat } from "./session.js";

const bound = 12 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

interface Span {
  source: string;
  begin: number;
  end: number;
}

interface Note {
  id: string;
  session: string;
  clip: string;
  observer: string;
  uploader: string;
  channel: string;
  chain: string[];
  start: number;
  end: number;
  verdict: "confirmed" | "obscured";
  seen: number;
  received: number;
  copies: string[];
  span: Span;
}

interface Desk {
  show: string;
  report: string;
  channels: string[];
}

export interface WitnessInput {
  report: string;
  directory: string;
  desk: string;
  manifest: string;
  width: number;
}

type Good = Extract<Frame, { ok: true }>;

function list<T>(value: unknown, limit: number, read: (value: unknown) => T) {
  if (!Array.isArray(value) || !value.length || value.length > limit) throw new Error("unexpected collection");
  return value.map(item => read(item));
}

function note(frame: Good): Note {
  const data = object(frame.data, ["session", "clip", "observer", "uploader", "channel", "chain",
    "start", "end", "verdict", "seen", "received", "copies"], "note");
  const start = time(data.start, "observation start");
  const end = time(data.end, "observation end", start + 1);
  const seen = time(data.seen, "observation time", end);
  if (data.verdict !== "confirmed" && data.verdict !== "obscured") throw new Error("invalid verdict");
  const chain = list(data.chain, 8, item => key(item, "chain seat"));
  const copies = list(data.copies, 16, item => key(item, "channel")).sort(compare);
  if (new Set(copies).size !== copies.length) throw new Error("duplicate declared channel");
  return {
    id: frame.id, session: key(data.session, "session"), clip: key(data.clip, "clip"),
    observer: key(data.observer, "observer"), uploader: key(data.uploader, "uploader"),
    channel: key(data.channel, "channel"), chain, start, end, verdict: data.verdict, seen,
    received: time(data.received, "note receipt", seen), copies,
    span: { source: frame.source, begin: frame.begin, end: frame.end },
  };
}

async function desk(path: string): Promise<Desk> {
  const data = object(await readJSON(path, 128 * 1024), ["schema", "show", "report", "channels"], "witness desk");
  if (data.schema !== "show-witness-desk/1" || typeof data.report !== "string"
      || !/^[a-f0-9]{64}$/.test(data.report)) throw new Error("invalid witness desk");
  const channels = list(data.channels, 16, item => key(item, "channel")).sort(compare);
  if (new Set(channels).size !== channels.length) throw new Error("duplicate channel");
  return { show: key(data.show, "show"), report: data.report, channels };
}

async function intake(manifest: string, width: number) {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) throw new Error("invalid read width");
  const notes: Note[] = [];
  const issues: { source: string; begin: number; end: number; reason: string }[] = [];
  const sources: { id: string; length: number; hash: string }[] = [];
  const files = await inventory(manifest);
  let total = 0;
  for (const [id, path] of files) {
    const input = await bounded(path, bound, async (file, size) => {
      total += size;
      if (total > 48 * 1024 * 1024) throw new Error("aggregate source limit exceeded");
      const decoder = new EventStream(id, frame => {
        if (notes.length + issues.length >= 100_000) throw new Error("note count exceeds limit");
        const { source, begin, end } = frame;
        if (!frame.ok) {
          issues.push({ source, begin, end, reason: frame.reason });
          return;
        }
        try {
          if (frame.type !== "note") throw new Error("unexpected activity event");
          notes.push(note(frame));
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          issues.push({ source, begin, end, reason: error.message });
        }
      });
      const hash = createHash("sha256");
      let length = 0;
      for await (const bytes of file.createReadStream({ autoClose: false, highWaterMark: width })) {
        const chunk = bytes as Buffer;
        length += chunk.length;
        hash.update(chunk);
        decoder.push(chunk);
      }
      if (length !== size) throw new Error("input size changed");
      decoder.finish();
      return { id, length, hash: hash.digest("hex") };
    });
    sources.push(input);
  }
  return { notes, issues, sources, files };
}

type Classification = "direct" | "forwarded" | "impersonated";

function classify(item: Note, seats: ReadonlyMap<string, Seat>, channels: ReadonlySet<string>): Classification {
  const chainOk = item.chain[0] === item.observer && item.chain.at(-1) === item.uploader
    && item.chain.every(seat => seats.has(seat));
  const credible = seats.get(item.observer)?.role === "observer" && seats.has(item.uploader)
    && channels.has(item.channel) && item.copies.includes(item.channel)
    && item.copies.every(copy => channels.has(copy)) && chainOk;
  if (!credible) return "impersonated";
  return item.chain.length === 1 ? "direct" : "forwarded";
}

interface CopyRow {
  channel: string;
  uploader: string;
  received: number;
  classification: Classification;
}
interface Kept {
  note: Note;
  classification: Classification;
}
interface VerifiedRow {
  id: string;
  status: "verified";
  classification: Classification;
  session: string;
  clip: string;
  observer: string;
  uploader: string;
  chain: string[];
  start: number;
  end: number;
  verdict: "confirmed" | "obscured";
  seen: number;
  declared: string[];
  copies: CopyRow[];
  items: Kept[];
}
interface PendingRow {
  id: string;
  status: "pending";
  reason: "impersonated" | "content_mismatch" | "half_credential";
  references: { session: string; clip: string }[];
  copies: CopyRow[];
  items: Kept[];
}
type RecordRow = VerifiedRow | PendingRow;

function contentOf(row: Note) {
  return { session: row.session, clip: row.clip, observer: row.observer, uploader: row.uploader,
    chain: row.chain, start: row.start, end: row.end, verdict: row.verdict, seen: row.seen,
    copies: row.copies };
}

function assembleRecords(notes: Note[], seats: ReadonlyMap<string, Seat>, channels: ReadonlySet<string>,
  cutoff: number) {
  const groups = new Map<string, Note[]>();
  for (const row of notes) {
    if (row.received > cutoff) continue;
    const group = groups.get(row.id) ?? [];
    group.push(row);
    groups.set(row.id, group);
  }
  const records: RecordRow[] = [];
  for (const id of [...groups.keys()].sort(compare)) {
    const byChannel = new Map<string, Note[]>();
    for (const row of groups.get(id)!) {
      const copies = byChannel.get(row.channel) ?? [];
      copies.push(row);
      byChannel.set(row.channel, copies);
    }
    const kept: Kept[] = [];
    for (const channel of [...byChannel.keys()].sort(compare)) {
      const arrived = byChannel.get(channel)!.sort((a, b) => a.received - b.received
        || compare(a.span.source, b.span.source) || a.span.begin - b.span.begin);
      const seen = new Set<string>();
      for (const row of arrived) {
        const fingerprint = digest(contentOf(row));
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        kept.push({ note: row, classification: classify(row, seats, channels) });
      }
    }
    const copies: CopyRow[] = kept.map(row => ({ channel: row.note.channel, uploader: row.note.uploader,
      received: row.note.received, classification: row.classification }));
    const impersonated = kept.some(row => row.classification === "impersonated");
    const distinct = new Set(kept.map(row => digest(contentOf(row.note))));
    if (impersonated || distinct.size > 1) {
      const references = [...new Map(kept.map(row => [row.note.session + "/" + row.note.clip,
        { session: row.note.session, clip: row.note.clip }])).values()]
        .sort((a, b) => compare(a.session, b.session) || compare(a.clip, b.clip));
      records.push({ id, status: "pending",
        reason: impersonated ? "impersonated" : "content_mismatch", references, copies, items: kept });
      continue;
    }
    const canonical = kept[0].note;
    if (canonical.copies.some(channel => !kept.some(row => row.note.channel === channel))) {
      records.push({ id, status: "pending", reason: "half_credential",
        references: [{ session: canonical.session, clip: canonical.clip }], copies, items: kept });
      continue;
    }
    records.push({ id, status: "verified", classification: kept[0].classification,
      session: canonical.session, clip: canonical.clip, observer: canonical.observer,
      uploader: canonical.uploader, chain: canonical.chain, start: canonical.start, end: canonical.end,
      verdict: canonical.verdict, seen: canonical.seen, declared: canonical.copies, copies, items: kept });
  }
  return records;
}

async function prepare(input: WitnessInput, cutoff: number) {
  time(cutoff, "witness cutoff");
  const [release, rules, deskConfig, stream] = await Promise.all([archived(input.report),
    readJSON(input.directory).then(scope), desk(input.desk), intake(input.manifest, input.width)]);
  if (deskConfig.report !== release.checksum || deskConfig.show !== release.report.show) {
    throw new Error("witness desk refers to another release");
  }
  const directory = digest({ show: rules.show, rooms: rules.rooms, seats: [...rules.seats.values()] });
  if (directory !== release.report.inputs.directory) throw new Error("directory differs from release");
  time(cutoff, "witness cutoff", release.report.cutoff);
  const records = assembleRecords(stream.notes, rules.seats, new Set(deskConfig.channels), cutoff);
  const rooms = new Map(release.report.sessions.map(row => [row.id, row.room]));
  const verified = records.filter((row): row is VerifiedRow => row.status === "verified");
  const clips = release.report.clips.map(clip => {
    const room = rooms.get(clip.session);
    const observations = verified.filter(row => row.session === clip.session && row.clip === clip.id)
      .map(row => ({ id: row.id, observer: row.observer, verdict: row.verdict,
        covers: row.start <= clip.window.start && row.end >= clip.window.end
          && room !== undefined && rules.seats.get(row.observer)?.room === room }))
      .sort((a, b) => compare(a.id, b.id));
    const independent = [...new Set(observations.filter(row => row.covers && row.verdict === "confirmed")
      .map(row => row.observer))].sort(compare);
    const obscured = observations.some(row => row.covers && row.verdict === "obscured");
    const pending = records.filter((row): row is PendingRow => row.status === "pending"
      && row.references.some(ref => ref.session === clip.session && ref.clip === clip.id))
      .map(row => ({ id: row.id, reason: row.reason }));
    return { session: clip.session, clip: clip.id, window: clip.window, status: clip.status,
      independent, obscured, observations, pending, ready: independent.length >= 2 && !obscured };
  });
  const known = new Set(release.report.clips.map(row => row.session + "/" + row.id));
  const unmatched = verified.filter(row => !known.has(row.session + "/" + row.clip))
    .map(row => ({ id: row.id, session: row.session, clip: row.clip, observer: row.observer }));
  const view = {
    schema: "show-witness/1" as const,
    show: release.report.show,
    report: release.checksum,
    cutoff,
    sources: stream.sources,
    clips,
    records: records.map(({ items: _items, ...row }) => row),
    unmatched,
    issues: stream.issues,
  };
  const files = new Map(stream.files);
  const snapshots = new Map(stream.sources.map(row => [row.id, row]));
  const bySource = new Map<string, { record: string; item: Kept }[]>();
  for (const row of records) {
    for (const item of row.items) {
      const group = bySource.get(item.note.span.source) ?? [];
      group.push({ record: row.id, item });
      bySource.set(item.note.span.source, group);
    }
  }
  const ledgerOriginals = [];
  for (const [source, group] of [...bySource].sort(([a], [b]) => compare(a, b))) {
    const path = files.get(source);
    const expected = snapshots.get(source);
    if (!path || !expected) throw new Error("missing original source");
    group.sort((a, b) => a.item.note.span.begin - b.item.note.span.begin);
    const texts = await originals(path, expected, group.map(row => row.item.note.span));
    for (const [index, row] of group.entries()) {
      ledgerOriginals.push({ id: row.record, channel: row.item.note.channel,
        uploader: row.item.note.uploader, observer: row.item.note.observer, chain: row.item.note.chain,
        classification: row.item.classification, source, begin: row.item.note.span.begin,
        end: row.item.note.span.end, sha256: createHash("sha256").update(texts[index]).digest("hex") });
    }
  }
  ledgerOriginals.sort((a, b) => compare(a.id, b.id) || compare(a.channel, b.channel));
  return { view, originals: ledgerOriginals };
}

export async function witness(input: WitnessInput, cutoff: number) {
  return (await prepare(input, cutoff)).view;
}

export async function issueWitness(input: WitnessInput, cutoff: number, output: string) {
  const { view, originals: rows } = await prepare(input, cutoff);
  const ledger = { ...view, schema: "show-witness-ledger/1", originals: rows };
  const envelope = { checksum: digest(ledger), ledger };
  await writeOnce(output, envelope);
  return { checksum: envelope.checksum, cutoff, records: view.records.length };
}

function ledgerRow(raw: unknown) {
  const row = object(raw, ["id", "channel", "uploader", "observer", "chain", "classification",
    "source", "begin", "end", "sha256"], "ledger original");
  if (row.classification !== "direct" && row.classification !== "forwarded"
      && row.classification !== "impersonated") throw new Error("invalid ledger classification");
  if (typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256)) {
    throw new Error("invalid ledger digest");
  }
  const begin = row.begin;
  const end = row.end;
  if (typeof begin !== "number" || !Number.isSafeInteger(begin) || begin < 0
      || typeof end !== "number" || !Number.isSafeInteger(end) || end <= begin) {
    throw new Error("invalid ledger span");
  }
  return { id: key(row.id, "record"), channel: key(row.channel, "channel"),
    uploader: key(row.uploader, "uploader"), observer: key(row.observer, "observer"),
    chain: list(row.chain, 8, item => key(item, "chain seat")), classification: row.classification,
    source: key(row.source, "source"), begin, end, sha256: row.sha256 };
}

export async function verifyWitness(input: WitnessInput, path: string) {
  const envelope = object(await readJSON(path, 32 * 1024 * 1024), ["checksum", "ledger"], "witness ledger envelope");
  const ledger = object(envelope.ledger, ["schema", "show", "report", "cutoff", "sources", "clips", "records",
    "unmatched", "issues", "originals"], "witness ledger");
  if (ledger.schema !== "show-witness-ledger/1" || typeof envelope.checksum !== "string"
      || digest(ledger) !== envelope.checksum) throw new Error("witness ledger is invalid");
  const cutoff = time(ledger.cutoff, "witness cutoff");
  if (!Array.isArray(ledger.originals) || ledger.originals.length > 100_000) {
    throw new Error("invalid ledger originals");
  }
  const rows = ledger.originals.map(ledgerRow);
  const files = new Map(await inventory(input.manifest));
  for (const row of rows) {
    const location = files.get(row.source);
    if (!location) throw new Error("missing original source");
    const text = await bounded(location, bound, async file => utf8.decode(await exact(file, row.begin, row.end)));
    let parsed: Note | undefined;
    try {
      const frames: Frame[] = [];
      const decoder = new EventStream(row.source, frame => frames.push(frame));
      decoder.push(Buffer.from(text, "utf8"));
      decoder.finish();
      if (frames.length === 1 && frames[0].ok && frames[0].type === "note") parsed = note(frames[0]);
    } catch {
      parsed = undefined;
    }
    if (!parsed || parsed.id !== row.id || parsed.observer !== row.observer
        || parsed.uploader !== row.uploader || parsed.channel !== row.channel
        || JSON.stringify(parsed.chain) !== JSON.stringify(row.chain)) {
      throw new Error("observation source mismatch for record " + row.id);
    }
    if (createHash("sha256").update(text).digest("hex") !== row.sha256) {
      throw new Error("different original bytes for record " + row.id);
    }
  }
  const fresh = await prepare(input, cutoff);
  const recomputed = digest({ ...fresh.view, schema: "show-witness-ledger/1", originals: fresh.originals });
  if (recomputed !== envelope.checksum) {
    if (digest(fresh.view.sources) !== digest(ledger.sources)) throw new Error("original source changed");
    throw new Error("witness ledger changed");
  }
  return { verified: true, checksum: envelope.checksum };
}
