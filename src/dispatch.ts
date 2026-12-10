import { createHash, randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { key, object, time } from "./activity.js";
import { ingest, inventory, originals, readJSON } from "./ingest.js";
import { checkClips, compare, observations, scope } from "./observations.js";
import { assemble } from "./session.js";

export interface Input {
  manifest: string;
  directory: string;
  observations: string;
  width: number;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => compare(a, b))
    .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
}

export function digest(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export async function preview(input: Input, cutoff: number) {
  time(cutoff, "receipt cutoff");
  const [rules, checks, source] = await Promise.all([readJSON(input.directory).then(scope),
    readJSON(input.observations).then(observations), ingest(input.manifest, input.width)]);
  const result = assemble(source.events, rules.seats, cutoff);
  return {
    schema: "show-handoff/1",
    show: rules.show,
    cutoff,
    inputs: {
      directory: digest({ show: rules.show, rooms: rules.rooms, seats: [...rules.seats.values()] }),
      checks: digest(checks),
      sources: source.sources,
    },
    sessions: result.sessions,
    rejected: result.rejected,
    issues: source.issues,
    clips: checkClips(result.sessions, checks, rules, cutoff),
  };
}
type Report = Awaited<ReturnType<typeof preview>>;

export async function writeOnce(path: string, document: unknown) {
  const staging = join(dirname(path), "." + basename(path) + "." + randomUUID());
  const file = await open(staging, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(document) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await link(staging, path);
  } finally {
    await unlink(staging);
  }
}

export async function issue(input: Input, cutoff: number, path: string) {
  const report = await preview(input, cutoff);
  const envelope = { checksum: digest(report), report };
  await writeOnce(path, envelope);
  return { checksum: envelope.checksum, cutoff, sessions: report.sessions.length };
}

export async function archived(path: string) {
  const value = object(await readJSON(path, 32 * 1024 * 1024), ["checksum", "report"], "archive");
  if (value.checksum !== digest(value.report)) throw new Error("archive checksum mismatch");
  const report = object(value.report, ["schema", "show", "cutoff", "inputs", "sessions", "rejected", "issues", "clips"], "report");
  if (report.schema !== "show-handoff/1") throw new Error("unsupported handoff document");
  key(report.show, "show");
  time(report.cutoff, "cutoff");
  for (const array of ["sessions", "rejected", "issues", "clips"]) {
    if (!Array.isArray(report[array])) throw new Error("invalid report section " + array);
  }
  const input = object(report.inputs, ["directory", "checks", "sources"], "report inputs");
  if (!Array.isArray(input.sources)) throw new Error("invalid report inventory");
  return { checksum: value.checksum as string, report: report as unknown as Report };
}

export async function verify(input: Input, path: string) {
  const prior = await archived(path);
  const actual = await preview(input, prior.report.cutoff);
  if (digest(prior.report.inputs) !== digest(actual.inputs)) throw new Error("report inputs changed");
  if (digest(actual) !== prior.checksum) throw new Error("report results changed");
  return { verified: true, checksum: prior.checksum, cutoff: prior.report.cutoff };
}

export async function evidence(path: string, manifest: string, id: string) {
  const document = await archived(path);
  const session = document.report.sessions.find(x => x.id === id);
  if (!session) throw new Error("missing session");
  const files = new Map(await inventory(manifest));
  const snapshots = new Map(document.report.inputs.sources.map(row => [row.id, row]));
  const grouped = new Map<string, typeof session.events>();
  for (const record of session.events) {
    const group = grouped.get(record.span.source) ?? [];
    group.push(record);
    grouped.set(record.span.source, group);
  }
  const frames = [];
  for (const [id, records] of grouped) {
    const source = files.get(id);
    const expected = snapshots.get(id);
    if (!source || !expected) throw new Error("missing evidence source");
    const wire = await originals(source, expected, records.map(row => row.span));
    frames.push(...records.map((row, index) => ({
      sequence: row.sequence, ...row.span, type: row.type, wire: wire[index],
    })));
  }
  frames.sort((a, b) => a.sequence - b.sequence);
  return { checksum: document.checksum, id, frames };
}

export async function publicList(path: string) {
  const { checksum, report } = await archived(path);
  return { checksum, show: report.show, cutoff: report.cutoff,
    available: report.clips.filter(x => x.status === "public").map(x => ({
      session: x.session, clip: x.id, window: x.window,
    })) };
}
