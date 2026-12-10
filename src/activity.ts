import type { Frame } from "./event-stream.js";

type Good = Extract<Frame, { ok: true }>;
interface Span { source: string; begin: number; end: number }
interface Base {
  session: string;
  sequence: number;
  minute: number;
  received: number;
  seat: string;
  span: Span;
}
export type Activity =
  | (Base & { type: "open"; team: string; room: string })
  | (Base & { type: "step"; tool: string; result: "done" | "error"; note: string })
  | (Base & { type: "answer"; topic: string; text: string })
  | (Base & { type: "clip"; clip: string; start: number; end: number; access: "public" | "internal" })
  | (Base & { type: "close"; outcome: "complete" | "abandoned" });

export function object(value: unknown, allowed: readonly string[], name: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid " + name);
  const fields = value as Record<string, unknown>;
  for (const field of Object.keys(fields)) {
    if (!allowed.includes(field)) throw new Error("unknown " + name + " field " + field);
  }
  return fields;
}
export function key(value: unknown, name: string) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) throw new Error("invalid " + name);
  return value;
}

export function time(value: unknown, name: string, min = 0) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > 1_000_000) {
    throw new Error("invalid " + name);
  }
  return value;
}

function description(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > 2048) {
    throw new Error("invalid " + label);
  }
  return value.normalize("NFC");
}

const common = ["sequence", "minute", "received", "seat"];
const fields = {
  open: ["team", "room"], step: ["tool", "result", "note"], answer: ["topic", "text"],
  clip: ["clip", "start", "end", "access"], close: ["outcome"],
} as const satisfies Record<string, string[]>;
type ActivityType = keyof typeof fields;

export function activity(frame: Good) {
  if (!Object.hasOwn(fields, frame.type)) throw new Error("invalid event type");
  const type = frame.type as ActivityType;
  const data = object(frame.data, [...common, ...fields[type]], type);
  const minute = time(data.minute, "event time");
  const base = {
    session: frame.id, sequence: time(data.sequence, "event sequence", 1),
    minute, received: time(data.received, "event receipt", minute), seat: key(data.seat, "seat"),
    span: { source: frame.source, begin: frame.begin, end: frame.end },
  };
  switch (type) {
    case "open":
      return { ...base, type, team: key(data.team, "team"), room: key(data.room, "room") } as Activity;
    case "step":
      if (data.result !== "done" && data.result !== "error") throw new Error("invalid step result");
      return { ...base, type, tool: key(data.tool, "tool"), result: data.result,
        note: description(data.note, "note") } as Activity;
    case "answer":
      return { ...base, type, topic: key(data.topic, "topic"), text: description(data.text, "answer") } as Activity;
    case "clip": {
      if (data.access !== "public" && data.access !== "internal") throw new Error("invalid access");
      const start = time(data.start, "clip start");
      const end = time(data.end, "clip end", start + 1);
      return { ...base, type, clip: key(data.clip, "clip"), start, end, access: data.access } as Activity;
    }
    case "close":
      if (data.outcome !== "complete" && data.outcome !== "abandoned") throw new Error("invalid outcome");
      return { ...base, type, outcome: data.outcome } as Activity;
  }
}
