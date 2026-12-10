import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { test } from "node:test";
import { digest, issue, verify } from "../src/dispatch.js";
import { auditIntake } from "../src/intake-audit.js";
import { issueRecovery, recovery, verifyRecovery } from "../src/recovery-cases.js";
import { followup, triage } from "../src/triage.js";
import { answer, checksumSource, close, fixture, open, step } from "./fixture.js";

test("triage across closed and ready versions distinguishes resolved and changed findings", async t => {
  const w = await fixture();
  t.after(w.close);
  const early = w.get("early.json");
  const middle = w.get("middle.json");
  const final = w.get("final.json");
  await issue(w.input, 20, early);
  await issue(w.input, 24, middle);
  await issue(w.input, 25, final);
  const work = await triage(early);
  assert.deepEqual(work.tasks.map(row => [row.session, row.reason]), [
    ["Demo", "open"], ["Demo", "incomplete"],
  ]);
  assert.deepEqual((await triage(early, "Other")).tasks, []);
  assert.equal((await triage(early, "Stage")).tasks.length, 2);
  const first = await followup(early, middle);
  assert.deepEqual(first.resolved.map(row => row.reason), ["open"]);
  assert.deepEqual(first.carried.map(row => row.reasonChanged), [true]);
  assert.deepEqual(first.newTasks, []);
  const second = await followup(middle, final);
  assert.deepEqual(second.resolved.map(row => row.reason), ["missing_coverage"]);
  assert.deepEqual(second.carried, []);
  await assert.rejects(followup(final, early), /progress archives/);
});

test("repairs need proper desk, exact evidence, edited timestamp and agreement", async t => {
  const w = await fixture();
  t.after(w.close);
  const path = w.get("review.json");
  const origin = await issue(w.input, 22, path);
  const task = (await triage(path)).tasks.find(row => row.reason === "incomplete")!;
  const target = w.get("repair.json");
  const doc = { schema: "show-repairs/1", report: origin.checksum, show: "SchoolShow", desks: [
    { seat: "Local", rooms: ["Stage"], scope: "venue", waiver: true },
    { seat: "Remote", rooms: ["Spare"], scope: "venue", waiver: true },
    { seat: "Decker", rooms: ["Stage"], scope: "venue", waiver: false },
  ] };
  const write = (tickets: unknown[]) => w.json("repair.json", { ...doc, tickets });
  const ticket = (id: string, stage: string, received: number, seat = "Local", base = digest(task)) =>
    ({ id, issue: task.key, base, seat, stage, received, explanation: "核对现场独立留档" });
  await write([ticket("A", "confirmed", 21), ticket("B", "confirmed", 22, "Remote"),
    ticket("C", "confirmed", 24, "Local", "0".repeat(64)), ticket("D", "confirmed", 25),
    ticket("E", "waived", 26, "Decker"), ticket("F", "waived", 28), ticket("G", "confirmed", 28),
    ticket("H", "reopened", 29)]);
  const at = async (cutoff: number) => (await recovery(path, target, cutoff)).cases.find(row => row.key === task.key)!;
  const prior = await at(24);
  assert.equal(prior.status, "open");
  assert.deepEqual(prior.history.map(row => row.status), ["before_issue", "seat_not_authorized", "evidence_changed"]);
  assert.equal((await at(27)).status, "confirmed");
  assert.equal((await at(28)).status, "disputed");
  assert.equal((await at(29)).status, "open");
  const sealed = w.get("handled.json");
  const completed = await issueRecovery(path, target, 28, sealed);
  assert.equal((await verifyRecovery(path, target, sealed)).checksum, completed.checksum);
  assert.equal((await verify(w.input, path)).verified, true);
  await assert.rejects(issueRecovery(path, target, 29, sealed), /EEXIST/);
  await write([ticket("A", "waived", 30), ticket("A", "confirmed", 30), ticket("A", "confirmed", 30)]);
  const competing = await recovery(path, target, 31);
  assert.deepEqual(competing.extras.map(row => row.reason), ["competing_ticket_id", "competing_ticket_id"]);
  assert.equal(competing.cases.find(row => row.key === task.key)?.status, "open");
  await assert.rejects(verifyRecovery(path, target, sealed), /has changed/);
});

test("intake inspector returns bounded original bytes for parser and session failures", async t => {
  const bad = "event: step\r\nid: Demo\r\ndata: {\r\n\r\n";
  const invalidSeat = step.replace("Presenter", "Guest");
  const w = await fixture(open + bad + invalidSeat + checksumSource.slice(open.length), answer + close);
  t.after(w.close);
  const path = w.get("issued.json");
  await issue(w.input, 25, path);
  const sourceSize = Buffer.byteLength(open + bad + invalidSeat + checksumSource.slice(open.length));
  const checked = await auditIntake(path, w.input.manifest, "Front", 0, sourceSize);
  assert.deepEqual(checked.totals, { parser: 1, session: 1 });
  assert.equal(checked.findings[0].begin, Buffer.byteLength(open));
  assert.equal(checked.findings[0].reason, "invalid event JSON");
  assert.equal(Buffer.from(checked.findings[0].original.data, "base64").toString(), bad);
  assert.equal(checked.findings[1].reason, "seat_not_authorized");
  assert.equal(Buffer.from(checked.findings[1].original.data, "base64").toString(), invalidSeat);
  const limited = await auditIntake(path, w.input.manifest, "Front", Buffer.byteLength(open) + 1,
    Buffer.byteLength(open + bad));
  assert.deepEqual(limited.totals, { parser: 1, session: 0 });
  await assert.rejects(auditIntake(path, w.input.manifest, "Front", 0, sourceSize + 1), /interval/);
  await appendFile(w.get("front.txt"), "\n");
  await assert.rejects(auditIntake(path, w.input.manifest, "Front", 0, sourceSize), /byte count/);
});
