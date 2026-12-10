import { archived, digest } from "./dispatch.js";
import type { Finding } from "./observations.js";
import { compare } from "./observations.js";
import type { Session } from "./session.js";

function changed<T>(old: T[], next: T[], by: (row: T) => string) {
  const left = new Map(old.map(row => [by(row), row]));
  const right = new Map(next.map(row => [by(row), row]));
  const index = [...new Set([...left.keys(), ...right.keys()])].sort(compare);
  return index.flatMap(id => {
    const a = left.get(id) ?? null;
    const b = right.get(id) ?? null;
    return digest(a) === digest(b) ? [] : [{ id, before: a, after: b }];
  });
}

function summary(row: Session) {
  return { id: row.id, outcome: row.outcome, team: row.team, room: row.room,
    extent: row.events.length, last: row.events.at(-1)?.minute ?? null };
}

function clip(row: Finding) {
  return { session: row.session, clip: row.id, status: row.status, window: row.window,
    observations: row.evidence.map(x => ({ seat: x.seat, id: x.id, verdict: x.verdict })) };
}

export async function changes(first: string, second: string) {
  const [before, after] = await Promise.all([archived(first), archived(second)]);
  const left = before.report;
  const right = after.report;
  if (left.show !== right.show) throw new Error("reports belong to different shows");
  if (left.cutoff > right.cutoff) throw new Error("reports are out of receipt order");
  return {
    show: left.show,
    span: { start: left.cutoff, end: right.cutoff },
    reports: { before: before.checksum, after: after.checksum },
    sessions: changed(left.sessions.map(summary), right.sessions.map(summary), row => row.id),
    clips: changed(left.clips.map(clip), right.clips.map(clip), row => row.session + "/" + row.clip),
    sources: changed(left.inputs.sources, right.inputs.sources, row => row.id),
    observersChanged: left.inputs.checks !== right.inputs.checks,
  };
}
