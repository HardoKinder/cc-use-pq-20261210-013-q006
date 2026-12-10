import { key, object, time } from "./activity.js";
import { digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";
import { schedule } from "./programme.js";

type Programme = Awaited<ReturnType<typeof schedule>>;

export async function issueSchedule(report: string, plan: string, cutoff: number, output: string) {
  const programme = await schedule(report, plan, cutoff);
  const envelope = { checksum: digest(programme), programme };
  await writeOnce(output, envelope);
  return envelope;
}

function definedList(raw: unknown, label: string) {
  if (!Array.isArray(raw) || raw.length > 4000) throw new Error("invalid programme " + label);
  return raw;
}
function hash(raw: unknown, label: string) {
  if (typeof raw !== "string" || !/^[a-f0-9]{64}$/.test(raw)) throw new Error("invalid " + label + " digest");
  return raw;
}

export async function scheduled(path: string) {
  const doc = object(await readJSON(path, 16 * 1024 * 1024), ["checksum", "programme"], "schedule envelope");
  const checksum = hash(doc.checksum, "schedule");
  if (checksum !== digest(doc.programme)) throw new Error("schedule checksum mismatch");
  const record = object(doc.programme, ["schema", "show", "report", "edition", "cutoff", "source",
    "booked", "decisions"], "schedule");
  if (record.schema !== "show-schedule/1") throw new Error("invalid schedule version");
  key(record.show, "show");
  key(record.edition, "schedule edition");
  time(record.cutoff, "cutoff");
  hash(record.report, "report");
  hash(record.source, "source");
  const ids = definedList(record.decisions, "decisions").map(row => {
    const item = object(row, ["id", "clip", "state", "picked", "attempts"], "schedule decision");
    return key(item.id, "request");
  });
  if (new Set(ids).size !== ids.length) throw new Error("duplicate scheduled request");
  const requests = new Set(ids);
  for (const item of definedList(record.booked, "booked")) {
    const row = object(item, ["request", "clip", "slot"], "booking");
    if (!requests.has(key(row.request, "request"))) throw new Error("unknown booked request");
  }
  return { checksum, programme: record as unknown as Programme };
}

export async function verifySchedule(report: string, plan: string, archive: string) {
  const old = await scheduled(archive);
  if (digest(await schedule(report, plan, old.programme.cutoff)) !== old.checksum) {
    throw new Error("programme has changed");
  }
  return { checksum: old.checksum, verified: true, edition: old.programme.edition };
}

export async function compareSchedules(before: string, after: string) {
  const [a, b] = await Promise.all([scheduled(before), scheduled(after)]);
  const first = a.programme;
  const last = b.programme;
  if (first.show !== last.show || first.edition !== last.edition || first.cutoff > last.cutoff) {
    throw new Error("schedules differ by programme or receipt order");
  }
  const old = new Map(first.decisions.map(row => [row.id, row]));
  const next = new Map(last.decisions.map(row => [row.id, row]));
  const differences = [...new Set([...old.keys(), ...next.keys()])].sort(compare).flatMap(id => {
    const before = old.get(id) ?? null;
    const after = next.get(id) ?? null;
    return digest(before) === digest(after) ? [] : [{ id, before, after }];
  });
  return { show: first.show, edition: first.edition, before: a.checksum, after: b.checksum,
    reportsChanged: first.report !== last.report, differences };
}
