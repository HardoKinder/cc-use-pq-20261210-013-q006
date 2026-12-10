import { key, object, time, type Activity } from "./activity.js";
import type { Seat, Session } from "./session.js";

export interface Observation {
  id: string;
  session: string;
  clip: string;
  seat: string;
  seen: number;
  start: number;
  end: number;
  verdict: "confirmed" | "obscured";
}
export interface Scope {
  show: string;
  rooms: string[];
  seats: Map<string, Seat>;
}

function list<T>(value: unknown, limit: number, read: (value: unknown) => T) {
  if (!Array.isArray(value) || value.length > limit) throw new Error("unexpected collection");
  return value.map(item => read(item));
}
function index<T extends { id: string }>(rows: T[], label: string) {
  const values = new Map(rows.map(item => [item.id, item]));
  if (values.size !== rows.length) throw new Error("duplicate " + label);
  return values;
}
export function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
export function scope(raw: unknown): Scope {
  const input = object(raw, ["show", "rooms", "seats"], "scope");
  const rooms = list(input.rooms, 100, item => key(item, "room")).sort(compare);
  const allowed = new Set(rooms);
  if (!rooms.length || allowed.size !== rooms.length) throw new Error("empty or duplicate rooms");
  const seats = index(list(input.seats, 1000, item => {
    const row = object(item, ["id", "room", "role"], "seat");
    const room = key(row.room, "room");
    if (!allowed.has(room)) throw new Error("unknown seat room");
    if (row.role !== "moderator" && row.role !== "operator" && row.role !== "observer") {
      throw new Error("unknown seat role");
    }
    return { id: key(row.id, "seat"), room, role: row.role } satisfies Seat;
  }).sort((a, b) => compare(a.id, b.id)), "seat");
  return { show: key(input.show, "show"), rooms, seats };
}

export function observation(item: unknown): Observation {
  const row = object(item, ["id", "session", "clip", "seat", "seen", "start", "end", "verdict"], "observation");
  const start = time(row.start, "start");
  const end = time(row.end, "end", start + 1);
  if (row.verdict !== "confirmed" && row.verdict !== "obscured") throw new Error("invalid verdict");
  return { id: key(row.id, "observation"), session: key(row.session, "session"), clip: key(row.clip, "clip"),
    seat: key(row.seat, "seat"), seen: time(row.seen, "observation receipt", end),
    start, end, verdict: row.verdict } satisfies Observation;
}

export function sortObservations(rows: Observation[]) {
  return rows.slice().sort((a, b) => compare(a.id, b.id) || compare(a.seat, b.seat) || a.seen - b.seen
    || compare(a.session, b.session) || compare(a.clip, b.clip) || a.start - b.start
    || a.end - b.end || compare(a.verdict, b.verdict));
}

export function observations(raw: unknown): Observation[] {
  const input = object(raw, ["checks"], "observations");
  return sortObservations(list(input.checks, 20000, observation));
}



type Clip = Extract<Activity, { type: "clip" }>;

export interface Finding {
  session: string;
  id: string;
  status: "public" | "internal" | "incomplete" | "outside_session" | "missing_coverage" |
    "conflicting_evidence" | "duplicate_clip" | "no_demonstration";
  span: Activity["span"];
  window: { start: number; end: number };
  evidence: Observation[];
}

export function checkClips(sessions: Session[], checks: Observation[], rules: Scope, cutoff: number) {
  const active = checks.filter(row => row.seen <= cutoff);
  const groups = new Map<string, Observation[]>();
  for (const row of active) {
    const identity = row.seat + "/" + row.id;
    const known = groups.get(identity) ?? [];
    known.push(row);
    groups.set(identity, known);
  }
  function forClip(rows: Map<string, Observation[]>, row: Observation) {
    const key = row.session + "/" + row.clip;
    const list = rows.get(key) ?? [];
    list.push(row);
    rows.set(key, list);
  }
  const observationsByClip = new Map<string, Observation[]>();
  const contestedByClip = new Map<string, Observation[]>();
  for (const versions of groups.values()) {
    const [first, ...rest] = versions;
    const same = (a: Observation, b: Observation) => a.session === b.session && a.clip === b.clip
      && a.start === b.start && a.end === b.end && a.verdict === b.verdict;
    if (rest.some(row => !same(row, first))) {
      for (const row of versions) forClip(contestedByClip, row);
    } else forClip(observationsByClip, first);
  }
  const findings: Finding[] = [];
  for (const session of sessions) {
    const clips = session.events.filter((row): row is Clip => row.type === "clip");
    const counts = new Map<string, number>();
    for (const clip of clips) counts.set(clip.clip, (counts.get(clip.clip) ?? 0) + 1);
    const first = session.events[0];
    const last = session.events.at(-1)!;
    for (const clip of clips) {
      const index = session.id + "/" + clip.clip;
      const matches = (row: Observation) => rules.seats.get(row.seat)?.role === "observer"
        && rules.seats.get(row.seat)?.room === session.room && row.start <= clip.start && row.end >= clip.end;
      const evidence = (observationsByClip.get(index) ?? []).filter(matches);
      const conflicts = (contestedByClip.get(index) ?? []).filter(matches);
      const coveredActivity = session.events.some(row => row.type === "step" && row.result === "done"
        && clip.start <= row.minute && row.minute < clip.end);
      let status: Finding["status"];
      if ((counts.get(clip.clip) ?? 0) > 1) status = "duplicate_clip";
      else if (session.outcome !== "complete") status = "incomplete";
      else if (clip.start < first.minute || clip.end > last.minute) status = "outside_session";
      else if (!coveredActivity) status = "no_demonstration";
      else if (conflicts.length || evidence.some(row => row.verdict === "obscured")) status = "conflicting_evidence";
      else if (!evidence.some(row => row.verdict === "confirmed")) status = "missing_coverage";
      else status = clip.access;
      findings.push({ session: session.id, id: clip.clip, status, span: clip.span,
        window: { start: clip.start, end: clip.end }, evidence: [...evidence, ...conflicts] });
    }
  }
  return findings;
}
