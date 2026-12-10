import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { issue } from "../src/dispatch.js";
import { intake, observerLedger } from "../src/observer-receipts.js";
import { answer, available, checksumSource, close, fixture } from "./fixture.js";

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function wire(id: string, data: Record<string, unknown>) {
  return "event: delivery\r\nid: " + id + "\r\ndata: " + JSON.stringify(data) + "\r\n\r\n";
}
function body(checks: unknown[]) {
  return JSON.stringify({ checks });
}
function envelope(checks: unknown[]) {
  const text = body(checks);
  return {
    declared: { sha256: digest(text), length: Buffer.byteLength(text) },
    original: { encoding: "base64", data: Buffer.from(text).toString("base64") },
  };
}
function delivery(seat: string, checks: unknown[], extra: Record<string, unknown> = {}) {
  return { received: 25, chain: [{ seat, received: 24 }], ...envelope(checks), ...extra };
}

const backupCheck = { ...available, id: "Side", seat: "Backup", seen: 25 };

async function stage() {
  const w = await fixture(checksumSource, answer + close, [available, backupCheck]);
  const archive = w.get("issued.json");
  const issued = await issue(w.input, 25, archive);
  return { w, archive, issued };
}

/**
 * Two independent observers. Guest posts the same numbered record to the venue desk
 * and the producer desk directly. Backup is genuinely independent but hands the
 * original to the moderator, so the venue desk receives it under the Host seat.
 */
async function streams() {
  const { w, archive, issued } = await stage();
  const guest = available;
  const backup = backupCheck;
  const backupText = body([backup]);
  const relayed = {
    received: 25,
    chain: [{ seat: "Backup", received: 24 }, { seat: "Host", received: 24 }],
    declared: { sha256: digest(backupText), length: Buffer.byteLength(backupText) },
    original: { encoding: "base64", data: Buffer.from(backupText).toString("base64") },
    note: "观察席原样交给主持转交",
  };
  await w.json("receipts.json", {
    schema: "show-observers/1", show: "SchoolShow", report: issued.checksum,
    channels: [{ id: "Venue", path: "venue.txt" }, { id: "Producer", path: "producer.txt" }],
  });
  await Promise.all([
    w.write("venue.txt", wire("Shared", delivery("Guest", [guest])) + wire("Relay", relayed)),
    w.write("producer.txt", wire("Shared", delivery("Guest", [guest])) +
      wire("Relay", delivery("Backup", [backup], { note: "观察席自己送档" }))),
  ]);
  return { ...w, archive, issued, receipts: w.get("receipts.json"), venue: w.get("venue.txt"),
    producer: w.get("producer.txt"), guest, backup, backupText, relayed };
}

test("a record posted to both desks and a forwarded original both resolve to one copy each", async t => {
  const w = await streams();
  t.after(w.close);
  const result = await intake(w.input.directory, w.receipts, w.archive);
  assert.equal(result.applied, true);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.copies.map(row => [row.copy, row.status, row.channels]), [
    ["Relay", "accepted", ["Producer", "Venue"]], ["Shared", "accepted", ["Producer", "Venue"]],
  ]);
  assert.deepEqual(result.deliveries.map(row => [row.channel, row.copy, row.kind]), [
    ["Producer", "Shared", "independent"], ["Producer", "Relay", "independent"],
    ["Venue", "Shared", "independent"], ["Venue", "Relay", "forwarded"],
  ]);
  const forwarded = result.deliveries.find(row => row.kind === "forwarded")!;
  assert.equal(forwarded.observer, "Backup");
  assert.equal(forwarded.uploader, "Host");
  assert.deepEqual(forwarded.chain, ["Backup", "Host"]);
  assert.deepEqual(result.coverage.map(row => [row.independent, row.both, row.status]),
    [[2, true, "public"]]);
  assert.deepEqual(result.coverage[0].observed.map(row => [row.seat, row.channels, row.forwarded]), [
    ["Backup", ["Producer", "Venue"], true], ["Guest", ["Producer", "Venue"], false],
  ]);
  assert.equal(result.acceptedFingerprint, result.releaseFingerprint);
});

test("half a credential or two disagreeing texts stay pending and never enter the evidence count", async t => {
  const w = await streams();
  t.after(w.close);
  await w.write("venue.txt", wire("Shared", { received: 25, chain: [{ seat: "Guest", received: 24 }],
    declared: envelope([w.guest]).declared, note: "只送来登记值" }) + wire("Relay", w.relayed));
  await w.write("producer.txt", wire("Shared", { received: 25, chain: [{ seat: "Guest", received: 24 }],
    original: envelope([w.guest]).original, note: "只有原件没有登记值" }) +
    wire("Relay", delivery("Backup", [w.backup])));
  const half = await intake(w.input.directory, w.receipts, w.archive);
  assert.deepEqual(half.copies.map(row => [row.copy, row.status, row.reason]),
    [["Relay", "accepted", null], ["Shared", "pending", "half_credential"]]);
  assert.deepEqual(half.pending.map(row => row.copy), ["Shared"]);
  assert.equal(half.coverage[0].status, "single_observer");
  assert.equal(half.coverage[0].independent, 1);
  assert.deepEqual(half.coverage[0].pending.map(row => [row.seat, row.reason]), [["Guest", "half_credential"]]);

  await w.write("venue.txt", wire("Shared", delivery("Guest", [w.guest])) + wire("Relay", w.relayed));
  await w.write("producer.txt", wire("Shared", delivery("Guest",
    [{ ...w.guest, start: 11, end: 18, verdict: "obscured" }])) + wire("Relay", delivery("Backup", [w.backup])));
  const clash = await intake(w.input.directory, w.receipts, w.archive);
  assert.equal(clash.copies[1].status, "pending");
  assert.equal(clash.copies[1].reason, "contested");
  assert.equal(clash.pending[0].copy, "Shared");
  assert.deepEqual(clash.pending[0].deliveries.map(row => row.channel), ["Producer", "Venue"]);
  assert.equal(clash.coverage[0].independent, 1);
  assert.equal(clash.coverage[0].status, "single_observer");
});

test("a record filed under another observer's seat is caught as impersonation", async t => {
  const w = await streams();
  t.after(w.close);
  const borrowed = wire("Relay", delivery("Visiting", [w.backup]));
  await w.write("venue.txt", wire("Shared", delivery("Guest", [w.guest])) + borrowed);
  await w.write("producer.txt", wire("Shared", delivery("Guest", [w.guest])) +
    wire("Relay", delivery("Backup", [w.backup])));
  const result = await intake(w.input.directory, w.receipts, w.archive);
  const forged = result.deliveries.find(row => row.observer === "Visiting")!;
  assert.equal(forged.kind, "impersonation");
  assert.equal(forged.observer, "Visiting");
  assert.ok(forged.issues.includes("source_mismatch"));
  assert.equal(forged.status, "rejected");
  assert.deepEqual(forged.issues, ["impersonation", "source_mismatch"]);
  const genuine = result.deliveries.find(row => row.copy === "Relay" && row.channel === "Producer")!;
  assert.equal(genuine.kind, "independent");
  assert.equal(genuine.status, "accepted");
  assert.equal(result.copies.find(row => row.copy === "Relay")!.status, "accepted");
});

test("the ledger keeps the exact bytes and the whole handover chain for the reviewer", async t => {
  const w = await streams();
  t.after(w.close);
  const ledger = await observerLedger(w.input.directory, w.receipts, w.archive);
  assert.equal(ledger.entries.length, 4);
  assert.deepEqual(ledger.totals, { deliveries: 4, verified: 4, rejected: 0, mismatched: 0, swaps: 0,
    problems: 0 });
  const forwarded = ledger.entries.find(row => row.kind === "forwarded")!;
  assert.deepEqual(forwarded.handover.map(row => [row.seat, row.role, row.received]),
    [["Backup", "observer", 24], ["Host", "moderator", 24]]);
  assert.equal(forwarded.integrity, "match");
  assert.equal(forwarded.source.verdict, "match");
  assert.deepEqual(forwarded.source.observed, ["Backup"]);
  assert.equal(forwarded.verdict, "verified");
  assert.equal(Buffer.from(forwarded.original!.data, "base64").toString(), w.backupText);
  assert.equal(forwarded.recomputed!.sha256, digest(w.backupText));
  assert.equal(forwarded.checks[0].issued!.start, 12);
  assert.equal(forwarded.checks[0].issue, null);
  const record = forwarded.record;
  const raw = Buffer.from(record.base64, "base64").toString();
  assert.ok(raw.startsWith("event: delivery\r\nid: Relay\r\ndata: "));
  const channel = await readFile(w.venue, "utf8");
  assert.equal(raw, channel.slice(record.begin, record.end));
  assert.equal(digest(Buffer.from(record.base64, "base64")), record.sha256);
});

test("a swapped text under the same disclosure is caught even when both halves look complete", async t => {
  const w = await streams();
  t.after(w.close);
  const other = { ...w.guest, start: 11, end: 18 };
  await w.write("producer.txt", wire("Shared", delivery("Guest", [w.guest])) +
    wire("Relay", delivery("Backup", [other])));
  await w.write("venue.txt", wire("Shared", delivery("Guest", [w.guest])) + wire("Relay", w.relayed));
  const ledger = await observerLedger(w.input.directory, w.receipts, w.archive);
  assert.ok(ledger.totals.swaps > 0);
  const relayed = ledger.entries.filter(row => row.copy === "Relay");
  assert.equal(relayed.length, 2);
  for (const row of relayed) {
    assert.ok(row.issues.includes("contested"));
    assert.equal(row.verdict, "rejected");
    assert.equal(row.integrity, "match");
  }
  const result = await intake(w.input.directory, w.receipts, w.archive);
  assert.equal(result.copies.find(row => row.copy === "Relay")!.status, "pending");
  assert.equal(result.coverage[0].independent, 1);
});

test("a malformed record in the stream is reported without disturbing the next delivery", async t => {
  const w = await streams();
  t.after(w.close);
  const broken = "event: delivery\r\nid: Shared\r\ndata: {\r\n\r\n";
  await w.write("venue.txt", broken + wire("Shared", delivery("Guest", [w.guest])) +
    wire("Relay", w.relayed));
  const result = await intake(w.input.directory, w.receipts, w.archive);
  assert.equal(result.problems.length, 1);
  assert.equal(result.problems[0].reason, "invalid event JSON");
  assert.equal(result.problems[0].channel, "Venue");
  assert.equal(result.copies.find(row => row.copy === "Shared")!.status, "accepted");
  assert.equal(result.copies.find(row => row.copy === "Relay")!.status, "accepted");
});

test("receipt manifests reject paths that escape and reports from another handoff", async t => {
  const w = await streams();
  t.after(w.close);
  const write = (path: string, report = w.issued.checksum) => w.json("receipts.json",
    { schema: "show-observers/1", show: "SchoolShow", report, channels: [{ id: "Venue", path }] });
  await write("../escaped.txt");
  await assert.rejects(intake(w.input.directory, w.receipts, w.archive), /invalid channel path/);
  await write("venue.txt", "a".repeat(64));
  await assert.rejects(intake(w.input.directory, w.receipts, w.archive), /another report/);
  await w.json("receipts.json", { schema: "show-observers/1", show: "Another",
    report: w.issued.checksum, channels: [{ id: "Venue", path: "venue.txt" }] });
  await assert.rejects(intake(w.input.directory, w.receipts, w.archive), /another show/);
});

test("a signed ledger can be recomputed from the original stream, and detects a later substitution", async t => {
  const w = await streams();
  t.after(w.close);
  const { writeOnce } = await import("../src/dispatch.js");
  const { verifyObserverLedger } = await import("../src/observer-receipts.js");
  const ledger = await observerLedger(w.input.directory, w.receipts, w.archive);
  const out = w.get("ledger.json");
  await writeOnce(out, { checksum: digest(JSON.stringify(ledger)), ledger });
  await assert.rejects(verifyObserverLedger(w.input.directory, w.receipts, w.archive, out),
    /checksum mismatch/);
  const { ledgerDigest } = await import("../src/observer-receipts.js");
  await w.write("ledger.json", "");
  await writeOnce(w.get("signed.json"), { checksum: ledgerDigest(ledger), ledger });
  assert.equal((await verifyObserverLedger(w.input.directory, w.receipts, w.archive,
    w.get("signed.json"))).verified, true);
  await writeOnce(w.get("second.json"), { checksum: ledgerDigest(ledger), ledger });
  await w.json("receipts.json", { schema: "show-observers/1", show: "SchoolShow",
    report: w.issued.checksum, channels: [{ id: "Venue", path: "venue.txt" }] });
  await assert.rejects(verifyObserverLedger(w.input.directory, w.receipts, w.archive,
    w.get("second.json")), /originals have changed/);
});
