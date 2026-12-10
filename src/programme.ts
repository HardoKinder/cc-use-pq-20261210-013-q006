import { key, object, time } from "./activity.js";
import { archived, digest } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";

interface Slot {
  id: string;
  room: string;
  begin: number;
  end: number;
  capacity: number;
}

interface Request {
  id: string;
  session: string;
  clip: string;
  audience: number;
  priority: number;
  submitted: number;
  preference: string[];
}

function list<T>(data: unknown, label: string, count: number, read: (value: unknown) => T) {
  if (!Array.isArray(data) || data.length > count) throw new Error("invalid " + label);
  return data.map(item => read(item));
}

function unique<T>(items: T[], verb: string, identity: (row: T) => string) {
  const map = new Map(items.map(row => [identity(row), row]));
  if (map.size !== items.length) throw new Error("duplicate " + verb);
  return map;
}

function slot(input: unknown): Slot {
  const row = object(input, ["id", "room", "begin", "end", "capacity"], "programme slot");
  const begin = time(row.begin, "start");
  return { id: key(row.id, "slot"), room: key(row.room, "room"), begin,
    end: time(row.end, "finish", begin + 1), capacity: time(row.capacity, "audience capacity", 1) };
}

function request(input: unknown): Request {
  const row = object(input, ["id", "session", "clip", "audience", "priority", "submitted", "preference"],
    "programme request");
  const picks = list(row.preference, "preference", 30, raw => key(raw, "slot preference"));
  if (!picks.length || new Set(picks).size !== picks.length) throw new Error("invalid slot preference");
  return { id: key(row.id, "request"), session: key(row.session, "session"), clip: key(row.clip, "clip"),
    audience: time(row.audience, "requested attendance", 1), priority: time(row.priority, "priority", 1),
    submitted: time(row.submitted, "request receipt"), preference: picks };
}

async function programme(input: string) {
  const row = object(await readJSON(input), ["schema", "show", "report", "edition", "slots", "requests"], "programme");
  if (row.schema !== "show-programme/1" || typeof row.report !== "string" || !/^[a-f0-9]{64}$/.test(row.report)) {
    throw new Error("unsupported programme");
  }
  const slots = list(row.slots, "slots", 600, slot).sort((a, b) => compare(a.id, b.id));
  const requests = list(row.requests, "requests", 4000, request).sort((a, b) => compare(a.id, b.id));
  unique(slots, "slot", s => s.id);
  unique(requests, "request", r => r.id);
  return { show: key(row.show, "show"), report: row.report, edition: key(row.edition, "programme"),
    slots, requests };
}

type Situation = "missing_slot" | "audience_too_large" | "time_too_short" | "room_booked" | "already_scheduled" | "slot_ok";
interface Trial {
  preferred: string;
  situation: Situation;
  conflicts: string[];
}

interface Decision {
  id: string;
  clip: string;
  state: "not_received" | "not_publishable" | "no_fit" | "scheduled";
  picked?: Slot;
  attempts: Trial[];
}
type Assigned = { request: string; clip: string; slot: Slot };

function rank(a: Request, b: Request) {
  return b.priority - a.priority || a.submitted - b.submitted || compare(a.id, b.id);
}

function trySlot(chosen: Map<string, Assigned[]>, used: Set<string>, slots: Map<string, Slot>,
  id: string, info: Request, duration: number, item: string): { trial: Trial; selected?: Slot } {
  const slot = slots.get(id);
  const failure = (situation: Situation) => ({ trial: { preferred: id, situation, conflicts: [] } });
  if (!slot) return failure("missing_slot");
  if (used.has(item)) return failure("already_scheduled");
  if (slot.capacity < info.audience) return failure("audience_too_large");
  if (slot.end - slot.begin < duration) return failure("time_too_short");
  const conflicts = (chosen.get(slot.room) ?? []).filter(row => row.slot.begin < slot.end && slot.begin < row.slot.end)
    .map(row => row.request).sort(compare);
  if (conflicts.length) return { trial: { preferred: id, situation: "room_booked", conflicts } };
  return { trial: { preferred: id, situation: "slot_ok", conflicts: [] }, selected: slot };
}

export async function schedule(report: string, plan: string, cutoff: number) {
  const [archive, draft] = await Promise.all([archived(report), programme(plan)]);
  if (archive.checksum !== draft.report || archive.report.show !== draft.show) {
    throw new Error("programme refers to different handoff");
  }
  time(cutoff, "programme cutoff", archive.report.cutoff);
  const publicClips = archive.report.clips.filter(row => row.status === "public");
  const clips = unique(publicClips, "approved clip", c => c.session + "/" + c.id);
  const slots = unique(draft.slots, "slot", x => x.id);
  const used = new Set<string>();
  const chosen = new Map<string, Assigned[]>();
  const decisions: Decision[] = [];
  for (const entry of draft.requests.slice().sort(rank)) {
    const clip = entry.session + "/" + entry.clip;
    const base = { id: entry.id, clip, attempts: [] as Trial[] };
    if (entry.submitted > cutoff) {
      decisions.push({ ...base, state: "not_received" });
      continue;
    }
    const target = clips.get(clip);
    if (!target) {
      decisions.push({ ...base, state: "not_publishable" });
      continue;
    }
    let picked: Slot | undefined;
    for (const id of entry.preference) {
      const candidate = trySlot(chosen, used, slots, id, entry, target.window.end - target.window.start, clip);
      base.attempts.push(candidate.trial);
      if (!candidate.selected) continue;
      picked = candidate.selected;
      const room = chosen.get(picked.room) ?? [];
      room.push({ request: entry.id, clip, slot: picked });
      chosen.set(picked.room, room);
      used.add(clip);
      break;
    }
    decisions.push(picked ? { ...base, state: "scheduled", picked } : { ...base, state: "no_fit" });
  }
  const booked = [...chosen].sort(([a], [b]) => compare(a, b)).flatMap(([, items]) =>
    items.sort((a, b) => a.slot.begin - b.slot.begin || compare(a.request, b.request)));
  return {
    schema: "show-schedule/1",
    show: draft.show, report: archive.checksum, edition: draft.edition, cutoff,
    source: digest(draft), booked, decisions,
  };
}
