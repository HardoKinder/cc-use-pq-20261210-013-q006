import { key, object, time } from "./activity.js";
import { digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";
import { triage } from "./triage.js";

type Issue = Awaited<ReturnType<typeof triage>>["tasks"][number];
interface Ticket {
  id: string;
  issue: string;
  base: string;
  seat: string;
  stage: "confirmed" | "waived" | "reopened";
  received: number;
  explanation: string;
}
interface Contact {
  seat: string;
  rooms: string[];
  scope: "venue" | "intake";
  waiver: boolean;
}

function symbol(value: unknown, label: string) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("invalid " + label + " hash");
  return value;
}
function description(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 2048) {
    throw new Error("invalid " + label);
  }
  return value;
}

function list<T>(raw: unknown, maximum: number, read: (x: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > maximum) throw new Error("invalid follow-up array");
  return raw.map(read);
}

function ticket(input: unknown): Ticket {
  const row = object(input, ["id", "issue", "base", "seat", "stage", "received", "explanation"], "repair ticket");
  if (row.stage !== "confirmed" && row.stage !== "waived" && row.stage !== "reopened") {
    throw new Error("invalid follow-up stage");
  }
  return { id: key(row.id, "repair ticket"), issue: description(row.issue, "issue"),
    base: symbol(row.base, "issue fingerprint"), seat: key(row.seat, "responsible desk"), stage: row.stage,
    received: time(row.received, "repair receipt"), explanation: description(row.explanation, "explanation") };
}

function contact(input: unknown): Contact {
  const row = object(input, ["seat", "rooms", "scope", "waiver"], "repair desk");
  if (row.scope !== "venue" && row.scope !== "intake") throw new Error("invalid desk scope");
  if (typeof row.waiver !== "boolean") throw new Error("invalid waiver permission");
  const rooms = list(row.rooms, 150, item => key(item, "assigned room")).sort(compare);
  if (new Set(rooms).size !== rooms.length) throw new Error("duplicate assigned room");
  return { seat: key(row.seat, "desk"), scope: row.scope, waiver: row.waiver, rooms };
}

async function source(path: string) {
  const data = object(await readJSON(path), ["schema", "report", "show", "desks", "tickets"], "repair file");
  if (data.schema !== "show-repairs/1") throw new Error("unknown repair log");
  const desks = list(data.desks, 500, contact).sort((a, b) => compare(a.seat, b.seat));
  if (new Set(desks.map(row => row.seat)).size !== desks.length) throw new Error("duplicate repair desk");
  const tickets = list(data.tickets, 20_000, ticket).sort((a, b) =>
    a.received - b.received || compare(a.id, b.id) || compare(digest(a), digest(b)));
  return { report: symbol(data.report, "report"), show: key(data.show, "show"), desks, tickets };
}

function permitted(desk: Contact | undefined, issue: Issue, action: Ticket) {
  if (!desk || (action.stage === "waived" && (!desk.waiver || issue.priority <= 20))) return false;
  if (issue.room === null) return desk.scope === "intake";
  return desk.scope === "venue" && desk.rooms.includes(issue.room);
}

function evaluate(row: Issue, tickets: Ticket[], desks: ReadonlyMap<string, Contact>, start: number) {
  let current: "open" | "confirmed" | "waived" | "disputed" = "open";
  const history = [];
  const byTime = new Map<number, Ticket[]>();
  for (const item of tickets) {
    let rejection: string | undefined;
    if (item.base !== digest(row)) rejection = "evidence_changed";
    else if (item.received < start) rejection = "before_issue";
    else if (!permitted(desks.get(item.seat), row, item)) rejection = "seat_not_authorized";
    if (rejection) {
      history.push({ action: item, status: rejection });
      continue;
    }
    const gathered = byTime.get(item.received) ?? [];
    gathered.push(item);
    byTime.set(item.received, gathered);
  }
  for (const grouped of byTime.values()) {
    const options = [...new Set(grouped.map(r => r.stage))];
    if (options.length > 1) current = "disputed";
    else if (options[0] === "reopened") current = "open";
    else current = options[0];
    for (const item of grouped) {
      history.push({ action: item, status: options.length > 1 ? "conflict" : "accepted" });
    }
  }
  history.sort((a, b) => a.action.received - b.action.received || compare(a.action.id, b.action.id));
  return { key: row.key, priority: row.priority, room: row.room, reason: row.reason, status: current, history };
}

export async function recovery(archive: string, incoming: string, cutoff: number) {
  const [plan, actions] = await Promise.all([triage(archive), source(incoming)]);
  if (actions.report !== plan.report || actions.show !== plan.show) throw new Error("repair file cites another archive");
  time(cutoff, "repair cutoff", plan.cutoff);
  const known = new Set(plan.tasks.map(row => row.key));
  const offices = new Map(actions.desks.map(row => [row.seat, row]));
  const groups = new Map<string, Ticket[]>();
  const extras = [];
  const records = new Set<string>();
  const byId = new Map<string, Set<string>>();
  for (const row of actions.tickets) {
    if (row.received > cutoff) continue;
    const hash = digest(row);
    if (records.has(hash)) continue;
    records.add(hash);
    const values = byId.get(row.id) ?? new Set<string>();
    values.add(hash);
    byId.set(row.id, values);
  }
  for (const row of actions.tickets) {
    if (row.received > cutoff) continue;
    const hash = digest(row);
    if (!records.delete(hash)) continue;
    if (byId.get(row.id)!.size > 1) {
      extras.push({ ticket: row, reason: "competing_ticket_id" });
    } else if (!known.has(row.issue)) {
      extras.push({ ticket: row, reason: "unknown_issue" });
    } else {
      const chain = groups.get(row.issue) ?? [];
      chain.push(row);
      groups.set(row.issue, chain);
    }
  }
  return { schema: "show-recovery/1", show: plan.show, report: plan.report, cutoff, source: digest(actions),
    cases: plan.tasks.map(issue => evaluate(issue, groups.get(issue.key) ?? [], offices, plan.cutoff)), extras };
}

export async function issueRecovery(archive: string, incoming: string, cutoff: number, path: string) {
  const cases = await recovery(archive, incoming, cutoff);
  const output = { checksum: digest(cases), cases };
  await writeOnce(path, output);
  return output;
}

export async function verifyRecovery(archive: string, incoming: string, path: string) {
  const envelope = object(await readJSON(path, 32 * 1024 * 1024), ["checksum", "cases"], "recovery envelope");
  const checksum = symbol(envelope.checksum, "recovery");
  const cases = object(envelope.cases, ["schema", "show", "report", "cutoff", "source", "cases", "extras"], "recovery report");
  if (cases.schema !== "show-recovery/1" || digest(cases) !== checksum) throw new Error("invalid recovery report");
  if (digest(await recovery(archive, incoming, time(cases.cutoff, "cutoff"))) !== checksum) {
    throw new Error("recovery evidence has changed");
  }
  return { verified: true, checksum };
}
