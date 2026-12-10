import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { activity, key, object, type Activity } from "./activity.js";
import { EventStream } from "./event-stream.js";
import { compare } from "./observations.js";

const bound = 12 * 1024 * 1024;

export async function bounded<T>(path: string, maximum: number, read: (file: Awaited<ReturnType<typeof open>>, size: number) => Promise<T>) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)) throw new Error("expected bounded regular input");
    const value = await read(handle, Number(before.size));
    const after = await handle.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error("input changed during read");
    }
    return value;
  } finally {
    await handle.close();
  }
}

export async function exact(handle: Awaited<ReturnType<typeof open>>, start: number, end: number) {
  const bytes = Buffer.alloc(end - start);
  for (let cursor = 0; cursor < bytes.length;) {
    const part = await handle.read(bytes, cursor, bytes.length - cursor, start + cursor);
    if (!part.bytesRead) throw new Error("unexpected input end");
    cursor += part.bytesRead;
  }
  return bytes;
}
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function readJSON(path: string, maximum = 4 * 1024 * 1024): Promise<unknown> {
  return bounded(path, maximum, async (file, size) => JSON.parse(utf8.decode(await exact(file, 0, size))));
}

export async function inventory(manifest: string) {
  const root = await realpath(dirname(manifest));
  const record = object(await readJSON(manifest, 128 * 1024), ["sources"], "source inventory");
  if (!Array.isArray(record.sources) || !record.sources.length || record.sources.length > 64) {
    throw new Error("invalid source quantity");
  }
  const files = new Map<string, string>();
  for (const item of record.sources) {
    const row = object(item, ["id", "path"], "source");
    const id = key(row.id, "source");
    if (typeof row.path !== "string" || isAbsolute(row.path) || row.path.includes("\0")
        || row.path.split(/[\\/]/).some(p => !p || p === "." || p === "..")) throw new Error("invalid source path");
    if (files.has(id)) throw new Error("duplicate source");
    const location = await realpath(resolve(root, row.path));
    const local = relative(root, location);
    if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) throw new Error("source escaped inventory");
    files.set(id, location);
  }
  return [...files].sort(([a], [b]) => compare(a, b));
}

export interface Issue {
  source: string;
  begin: number;
  end: number;
  reason: string;
}

export async function ingest(manifest: string, width: number) {
  if (!Number.isSafeInteger(width) || width < 1 || width > 1024 * 1024) throw new Error("invalid read width");
  const events: Activity[] = [];
  const issues: Issue[] = [];
  const sources = [];
  let total = 0;
  for (const [id, path] of await inventory(manifest)) {
    const input = await bounded(path, bound, async (file, size) => {
      total += size;
      if (total > 48 * 1024 * 1024) throw new Error("aggregate source limit exceeded");
      const decoder = new EventStream(id, frame => {
        if (events.length + issues.length >= 100_000) throw new Error("event count exceeds limit");
        const { source, begin, end } = frame;
        if (!frame.ok) {
          issues.push({ source, begin, end, reason: frame.reason });
          return;
        }
        try {
          events.push(activity(frame));
        } catch (e) {
          if (!(e instanceof Error)) throw e;
          issues.push({ source, begin, end, reason: e.message });
        }
      });
      const hash = createHash("sha256");
      let length = 0;
      for await (const bytes of file.createReadStream({ autoClose: false, highWaterMark: width })) {
        const chunk = bytes as Buffer;
        length += chunk.length;
        hash.update(chunk);
        decoder.push(chunk);
      }
      if (length !== size) throw new Error("input size changed");
      decoder.finish();
      return { id, length, hash: hash.digest("hex") };
    });
    sources.push(input);
  }
  return { events, issues, sources };
}

interface Span {
  begin: number;
  end: number;
}
export async function originals(path: string, expected: { length: number; hash: string }, spans: readonly Span[], format: "utf8" | "base64" = "utf8") {
  return bounded(path, bound, async (file, size) => {
    if (expected.length !== size) throw new Error("different source byte count");
    let total = 0;
    for (const { begin, end } of spans) {
      if (!Number.isInteger(begin) || !Number.isInteger(end) || begin < 0 || begin >= end || end > size) {
        throw new Error("invalid original evidence span");
      }
      total += end - begin;
      if (total > bound) throw new Error("original evidence exceeds byte budget");
    }
    const hash = createHash("sha256");
    for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
    if (hash.digest("hex") !== expected.hash) throw new Error("different source digest");
    const rows = [];
    for (const { begin, end } of spans) {
      const bytes = await exact(file, begin, end);
      rows.push(format === "utf8" ? utf8.decode(bytes) : bytes.toString("base64"));
    }
    return rows;
  });
}
