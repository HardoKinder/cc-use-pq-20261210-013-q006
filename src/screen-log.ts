import { key, object, time } from "./activity.js";
import { digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";
import { scheduled } from "./programme-archive.js";

interface ScreenLog {
  id: string;
  seat: string;
  request: string;
  room: string;
  from: number;
  to: number;
  recorded: number;
  audience: number;
  result: "played" | "interrupted" | "cancelled";
}
interface DeliveryInput {
  programme: string;
  show: string;
  seats: { id: string; room: string }[];
  observations: ScreenLog[];
}

function list<T>(raw: unknown, limit: number, label: string, read: (x: unknown) => T) {
  if (!Array.isArray(raw) || raw.length > limit) throw new Error("invalid " + label + " collection");
  return raw.map(read);
}

function observed(item: unknown): ScreenLog {
  const row = object(item, ["id", "seat", "request", "room", "from", "to", "recorded", "audience", "result"],
    "screen observation");
  const from = time(row.from, "actual start");
  const to = time(row.to, "actual end", from + 1);
  if (row.result !== "played" && row.result !== "interrupted" && row.result !== "cancelled") {
    throw new Error("invalid playback outcome");
  }
  return { id: key(row.id, "observation"), seat: key(row.seat, "observer"), request: key(row.request, "request"),
    room: key(row.room, "room"), from, to, recorded: time(row.recorded, "receipt time", to),
    audience: time(row.audience, "actual audience"), result: row.result };
}

function precedence(a: ScreenLog, b: ScreenLog) {
  return compare(a.seat, b.seat) || compare(a.id, b.id) || a.recorded - b.recorded
    || compare(a.request, b.request) || compare(a.room, b.room) || a.from - b.from
    || a.to - b.to || a.audience - b.audience || compare(a.result, b.result);
}

async function input(path: string): Promise<DeliveryInput> {
  const record = object(await readJSON(path), ["schema", "programme", "show", "seats", "observations"], "venue log");
  if (record.schema !== "show-venue/1" || typeof record.programme !== "string" ||
      !/^[a-f0-9]{64}$/.test(record.programme)) throw new Error("invalid venue log");
  const seats = list(record.seats, 1000, "venue seats", item => {
    const row = object(item, ["id", "room"], "venue seat");
    return { id: key(row.id, "venue seat"), room: key(row.room, "venue room") };
  }).sort((a, b) => compare(a.id, b.id));
  if (new Set(seats.map(row => row.id)).size !== seats.length) throw new Error("duplicate venue seat");
  const observations = list(record.observations, 30_000, "observations", observed).sort(precedence);
  return { programme: record.programme, show: key(record.show, "show"), seats, observations };
}

function add<K, T>(groups: Map<K, T[]>, key: K, observation: T) {
  const rows = groups.get(key) ?? [];
  rows.push(observation);
  groups.set(key, rows);
}

type Booking = Awaited<ReturnType<typeof scheduled>>["programme"]["booked"][number];
type Disposition = "verified" | "missing" | "disputed" | "venue_mismatch" | "outside_slot" |
  "over_capacity" | "interrupted" | "cancelled";
interface Finding {
  request: string;
  clip: string;
  room: string;
  status: Disposition;
  observations: ScreenLog[];
}

function actualSignature({ id: _id, seat: _seat, recorded: _recorded, ...actual }: ScreenLog) {
  return digest(actual);
}

function inspect(item: Booking, evidence: ScreenLog[], conflicting: boolean): Finding {
  const base = { request: item.request, clip: item.clip, room: item.slot.room, observations: evidence };
  const result = (status: Disposition) => ({ ...base, status });
  if (conflicting || new Set(evidence.map(actualSignature)).size > 1) return result("disputed");
  const [first] = evidence;
  if (!first) return result("missing");
  if (first.room !== item.slot.room) return result("venue_mismatch");
  if (first.from < item.slot.begin || first.to > item.slot.end) return result("outside_slot");
  if (first.audience > item.slot.capacity) return result("over_capacity");
  if (first.result !== "played") return result(first.result);
  return result("verified");
}

export async function venueReview(archive: string, log: string, cutoff: number) {
  const [issued, paper] = await Promise.all([scheduled(archive), input(log)]);
  if (issued.checksum !== paper.programme || issued.programme.show !== paper.show) {
    throw new Error("venue log refers to another programme");
  }
  time(cutoff, "venue cutoff", issued.programme.cutoff);
  const seatRooms = new Map(paper.seats.map(row => [row.id, row.room]));
  const bookings = new Map(issued.programme.booked.map(row => [row.request, row]));
  const byIssuer = new Map<string, ScreenLog[]>();
  const ignored = [];
  for (const row of paper.observations) {
    if (row.recorded > cutoff) continue;
    if (row.recorded < issued.programme.cutoff) {
      ignored.push({ reason: "before_issue", observation: row });
    } else if (seatRooms.get(row.seat) !== row.room) {
      ignored.push({ reason: "unqualified_seat", observation: row });
    } else if (!bookings.has(row.request)) {
      ignored.push({ reason: "unexpected_request", observation: row });
    } else add(byIssuer, row.seat + "/" + row.id, row);
  }
  const groups = new Map<string, ScreenLog[]>();
  const disputed = new Set<string>();
  for (const rows of byIssuer.values()) {
    const [first, ...rest] = rows;
    if (rest.some(row => actualSignature(row) !== actualSignature(first))) {
      for (const row of rows) {
        disputed.add(row.request);
        add(groups, row.request, row);
      }
    } else add(groups, first.request, first);
  }
  const findings = [...bookings.values()].map(row => inspect(row, groups.get(row.request) ?? [], disputed.has(row.request)))
    .sort((a, b) => compare(a.request, b.request));
  return {
    schema: "show-screen-review/1",
    show: paper.show, programme: paper.programme, source: digest(paper), cutoff,
    findings, ignored,
  };
}

export async function issueVenue(archive: string, log: string, cutoff: number, out: string) {
  const audit = await venueReview(archive, log, cutoff);
  const envelope = { checksum: digest(audit), audit };
  await writeOnce(out, envelope);
  return envelope;
}

export async function verifyVenue(archive: string, log: string, out: string) {
  const envelope = object(await readJSON(out), ["checksum", "audit"], "venue envelope");
  const audit = object(envelope.audit, ["schema", "show", "programme", "source", "cutoff", "findings", "ignored"],
    "venue audit");
  if (audit.schema !== "show-screen-review/1" || envelope.checksum !== digest(audit)) {
    throw new Error("invalid venue audit");
  }
  if (digest(await venueReview(archive, log, time(audit.cutoff, "cutoff"))) !== envelope.checksum) {
    throw new Error("venue review has changed");
  }
  return { verified: true, checksum: envelope.checksum };
}
