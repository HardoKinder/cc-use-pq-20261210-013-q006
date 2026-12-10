import type { Activity } from "./activity.js";

export interface Seat {
  id: string;
  room: string;
  role: "operator" | "moderator" | "observer";
}

export interface Rejected {
  session: string;
  sequence: number;
  span: Activity["span"];
  reason: string;
}

export interface Session {
  id: string;
  events: Activity[];
  room: string;
  team: string;
  outcome: "complete" | "abandoned" | "open" | "disputed";
}

function order(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function same(a: Activity, b: Activity) {
  const semantic = ({ span: _span, received: _received, ...data }: Activity) => JSON.stringify(data);
  return semantic(a) === semantic(b);
}

function accepts(seat: Seat, event: Activity) {
  if (event.type === "open" || event.type === "close" || event.type === "answer") return seat.role === "moderator";
  return seat.role === "operator";
}

export function assemble(events: readonly Activity[], seats: ReadonlyMap<string, Seat>, cutoff: number) {
  const bySession = new Map<string, Map<number, Activity[]>>();
  const rejected: Rejected[] = [];
  function refuse(event: Activity, reason: string) {
    rejected.push({ session: event.session, sequence: event.sequence, span: event.span, reason });
  }
  for (const row of events) {
    if (row.received > cutoff) continue;
    const seat = seats.get(row.seat);
    if (!seat || !accepts(seat, row) || (row.type === "open" && seat.room !== row.room)) {
      refuse(row, "seat_not_authorized");
      continue;
    }
    const sequence = bySession.get(row.session) ?? new Map<number, Activity[]>();
    const copies = sequence.get(row.sequence) ?? [];
    copies.push(row);
    sequence.set(row.sequence, copies);
    bySession.set(row.session, sequence);
  }
  const sessions: Session[] = [];
  for (const id of [...bySession.keys()].sort(order)) {
    const chosen: Activity[] = [];
    let dispute = false;
    let anchor: Session | undefined;
    let ended = false;
    const rows = bySession.get(id)!;
    for (const [index, copies] of [...rows].sort(([a], [b]) => a - b)) {
      copies.sort((a, b) => a.received - b.received || order(a.span.source, b.span.source)
        || a.span.begin - b.span.begin);
      const [first, ...rest] = copies;
      if (dispute || ended || index !== chosen.length + 1) {
        for (const row of copies) refuse(row, ended ? "after_close" : "sequence_unavailable");
        continue;
      }
      if (rest.some(row => !same(row, first))) {
        dispute = true;
        for (const row of copies) refuse(row, "sequence_disputed");
        continue;
      }
      for (const row of rest) refuse(row, "duplicate");
      if (first.type === "open" && !anchor) {
        anchor = { id, events: chosen, team: first.team, room: first.room, outcome: "open" };
      } else if (!anchor || first.type === "open" || seats.get(first.seat)!.room !== anchor.room
        || first.minute < chosen.at(-1)!.minute) {
        refuse(first, "session_context_mismatch");
        continue;
      }
      chosen.push(first);
      if (first.type === "close") {
        anchor.outcome = first.outcome;
        ended = true;
      }
    }
    if (anchor) {
      if (dispute) anchor.outcome = "disputed";
      sessions.push(anchor);
    }
  }
  return { sessions, rejected };
}
