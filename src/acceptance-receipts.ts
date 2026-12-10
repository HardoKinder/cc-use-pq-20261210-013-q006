import { key, object, time } from "./activity.js";
import { archived, digest, writeOnce } from "./dispatch.js";
import { readJSON } from "./ingest.js";
import { compare } from "./observations.js";

interface Copy {
  session: string;
  clip: string;
  begin: number;
  end: number;
  received: number;
  disposition: "ready" | "declined";
}
interface ReceiptList {
  show: string;
  report: string;
  distributor: string;
  copies: Copy[];
}

function receipt(raw: unknown): Copy {
  const row = object(raw, ["session", "clip", "begin", "end", "received", "disposition"], "distribution receipt");
  const begin = time(row.begin, "begin");
  const end = time(row.end, "end", begin + 1);
  if (row.disposition !== "ready" && row.disposition !== "declined") throw new Error("invalid receipt disposition");
  return { session: key(row.session, "session"), clip: key(row.clip, "clip"), begin, end,
    received: time(row.received, "distribution time", end), disposition: row.disposition };
}

export function handoff(raw: unknown): ReceiptList {
  const record = object(raw, ["schema", "show", "report", "distributor", "copies"], "distribution receipts");
  if (record.schema !== "show-receipts/1" || typeof record.report !== "string" || !/^[a-f0-9]{64}$/.test(record.report)) {
    throw new Error("invalid distribution receipt document");
  }
  if (!Array.isArray(record.copies) || record.copies.length > 20_000) throw new Error("invalid receipt count");
  const copies = record.copies.map(receipt).sort((a, b) => compare(a.session, b.session) ||
    compare(a.clip, b.clip) || a.received - b.received || a.begin - b.begin || a.end - b.end ||
    compare(a.disposition, b.disposition));
  return { show: key(record.show, "show"), report: record.report,
    distributor: key(record.distributor, "distributor"), copies };
}

function group(rows: Copy[], notBefore: number, notAfter: number) {
  const result = new Map<string, Copy[]>();
  const early: Copy[] = [];
  for (const row of rows) {
    if (row.received > notAfter) continue;
    if (row.received < notBefore) {
      early.push(row);
      continue;
    }
    const id = row.session + "/" + row.clip;
    const registered = result.get(id) ?? [];
    registered.push(row);
    result.set(id, registered);
  }
  return { result, early };
}

export async function reconcile(report: string, list: string, asOf: number) {
  const [issued, checks] = await Promise.all([archived(report), readJSON(list).then(handoff)]);
  if (checks.show !== issued.report.show || checks.report !== issued.checksum) {
    throw new Error("distribution receipts refer to another report");
  }
  time(asOf, "reconciliation cutoff", issued.report.cutoff);
  const allowed = issued.report.clips.filter(row => row.status === "public");
  const copies = group(checks.copies, issued.report.cutoff, asOf);
  const inventory = new Map(allowed.map(row => [row.session + "/" + row.id, row]));
  const ready = [];
  const pending = [];
  const unauthorized = [];
  for (const id of [...new Set([...inventory.keys(), ...copies.result.keys()])].sort(compare)) {
    const record = inventory.get(id);
    const claims = copies.result.get(id) ?? [];
    if (!record) {
      unauthorized.push({ id, claims });
      continue;
    }
    const distinct = new Map(claims.map(row => [digest(row), row]));
    const candidate = claims[0];
    if (!candidate) {
      pending.push({ id, reason: "missing", claims });
    } else if (distinct.size !== 1) {
      pending.push({ id, reason: "contradictory", claims: [...distinct.values()] });
    } else if (candidate.disposition === "declined") {
      pending.push({ id, reason: "declined", claims: [candidate] });
    } else if (record.window.start !== candidate.begin || record.window.end !== candidate.end) {
      pending.push({ id, reason: "window_mismatch", claims: [candidate] });
    } else {
      ready.push({ id, received: candidate.received, window: record.window });
    }
  }
  return { schema: "show-receipt-audit/1", show: checks.show, report: issued.checksum,
    cutoff: asOf, distributor: checks.distributor, receipts: digest(checks),
    ready, pending, unauthorized, early: copies.early };
}

export async function saveReconciliation(report: string, list: string, asOf: number, output: string) {
  const audit = await reconcile(report, list, asOf);
  const result = { checksum: digest(audit), audit };
  await writeOnce(output, result);
  return result;
}

export async function verifyReconciliation(report: string, list: string, output: string) {
  const envelope = object(await readJSON(output), ["checksum", "audit"], "receipt audit");
  const audit = object(envelope.audit,
    ["schema", "show", "report", "cutoff", "distributor", "receipts", "ready", "pending", "unauthorized", "early"],
    "receipt reconciliation");
  if (audit.schema !== "show-receipt-audit/1" || digest(audit) !== envelope.checksum) {
    throw new Error("receipt audit is invalid");
  }
  const cutoff = time(audit.cutoff, "audit cutoff");
  if (digest(await reconcile(report, list, cutoff)) !== envelope.checksum) {
    throw new Error("reconciled receipts changed");
  }
  return { verified: true, checksum: envelope.checksum };
}
