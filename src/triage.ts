import { archived, digest } from "./dispatch.js";
import { compare } from "./observations.js";

type Report = Awaited<ReturnType<typeof archived>>["report"];
type Task = {
  key: string;
  room: string | null;
  session: string | null;
  priority: number;
  reason: string;
  context: unknown;
};

function sessionWork(sessions: Report["sessions"]) {
  const pending: Task[] = [];
  for (const row of sessions) {
    if (row.outcome === "complete") continue;
    const priority = row.outcome === "disputed" ? 10 : row.outcome === "open" ? 30 : 60;
    pending.push({ key: "session:" + row.id, room: row.room, session: row.id, priority,
      reason: row.outcome, context: row.events.at(-1)?.span ?? null });
  }
  return pending;
}
function clipWork(clips: Report["clips"], rooms: ReadonlyMap<string, string>) {
  const pending: Task[] = [];
  const counts = new Map<string, number>();
  for (const row of clips) {
    if (row.status === "public" || row.status === "internal") continue;
    const key = row.session + "/" + row.id;
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    pending.push({ key: "clip:" + key + "/" + occurrence, room: rooms.get(row.session) ?? null,
      session: row.session, priority: row.status === "conflicting_evidence" ? 15 : 40,
      reason: row.status, context: { span: row.span, window: row.window,
        checks: row.evidence.map(x => ({ id: x.id, seat: x.seat, verdict: x.verdict })) } });
  }
  return pending;
}

function sourceWork(issues: Report["issues"]) {
  return issues.map(row => ({ key: "source:" + row.source + "/" + row.begin, room: null, session: null,
    priority: 20, reason: row.reason, context: row }));
}

function rejections(items: Report["rejected"], rooms: ReadonlyMap<string, string>) {
  return items.flatMap(row => row.reason === "duplicate" ? [] : [{
    key: "action:" + row.span.source + "/" + row.span.begin, room: rooms.get(row.session) ?? null,
    session: row.session, priority: row.reason === "sequence_disputed" ? 15 : 45,
    reason: row.reason, context: { sequence: row.sequence, span: row.span },
  }]);
}

export async function triage(path: string, room?: string) {
  const { checksum, report } = await archived(path);
  const rooms = new Map(report.sessions.map(item => [item.id, item.room]));
  const all = [...sessionWork(report.sessions), ...clipWork(report.clips, rooms),
    ...sourceWork(report.issues), ...rejections(report.rejected, rooms)];
  const tasks = all.filter(row => !room || row.room === room)
    .sort((a, b) => a.priority - b.priority || compare(a.room ?? "", b.room ?? "") || compare(a.key, b.key));
  const counts = new Map<string, number>();
  for (const row of tasks) counts.set(row.reason, (counts.get(row.reason) ?? 0) + 1);
  return {
    show: report.show, cutoff: report.cutoff, report: checksum, room: room ?? null, tasks,
    summary: [...counts].sort(([a], [b]) => compare(a, b)).map(([reason, count]) => ({ reason, count })),
  };
}

export async function followup(before: string, after: string) {
  const [a, b] = await Promise.all([triage(before), triage(after)]);
  if (a.show !== b.show || a.cutoff > b.cutoff) throw new Error("incompatible progress archives");
  const original = new Map(a.tasks.map(row => [row.key, row]));
  const newer = new Map(b.tasks.map(row => [row.key, row]));
  const carried = b.tasks.filter(row => original.has(row.key));
  return {
    show: a.show, before: a.report, after: b.report,
    resolved: a.tasks.filter(row => !newer.has(row.key)),
    newTasks: b.tasks.filter(row => !original.has(row.key)),
    carried: carried.map(row => ({ key: row.key, reasonChanged: original.get(row.key)!.reason !== row.reason,
      evidenceChanged: digest(original.get(row.key)!.context) !== digest(row.context) })),
  };
}
