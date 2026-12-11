import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue } from "../src/dispatch.js";
import { issueWitness, verifyWitness, witness } from "../src/witness.js";
import { fixture, room } from "./fixture.js";

const note = (id: string, data: Record<string, unknown>) =>
  "event: note\r\nid: " + id + "\r\ndata: " + JSON.stringify(data) + "\r\n\r\n";

const direct = {
  session: "Demo", clip: "Main", observer: "Guest", uploader: "Guest", chain: ["Guest"],
  start: 11, end: 19, verdict: "confirmed", seen: 25, copies: ["FieldDesk", "Organizer"],
};
const forwarded = {
  session: "Demo", clip: "Main", observer: "Backup", uploader: "Host", chain: ["Backup", "Host"],
  start: 12, end: 18, verdict: "confirmed", seen: 25, copies: ["Organizer"],
};
const both = note("Obs1", { ...direct, channel: "FieldDesk", received: 26 })
  + note("Obs1", { ...direct, channel: "Organizer", received: 27 })
  + note("Obs2", { ...forwarded, channel: "Organizer", received: 27 });

async function rig(t: import("node:test").TestContext, text: string) {
  const w = await fixture();
  t.after(w.close);
  const report = w.get("release.json");
  const issued = await issue(w.input, 25, report);
  await w.json("desk.json", { schema: "show-witness-desk/1", show: "SchoolShow",
    report: issued.checksum, channels: ["FieldDesk", "Organizer"] });
  await writeFile(w.get("notes.txt"), text);
  await w.json("notes.json", { sources: [{ id: "Notes", path: "notes.txt" }] });
  const input = { report, directory: w.get("directory.json"), desk: w.get("desk.json"),
    manifest: w.get("notes.json"), width: 4096 };
  return { ...w, input, activity: w.input };
}

test("direct and forwarded records from two independent seats clear a release clip", async t => {
  const w = await rig(t, both);
  const view = await witness(w.input, 30);
  assert.deepEqual(view.records.map(row => [row.id, row.status, "classification" in row ? row.classification : null]),
    [["Obs1", "verified", "direct"], ["Obs2", "verified", "forwarded"]]);
  assert.deepEqual("chain" in view.records[1] ? view.records[1].chain : null, ["Backup", "Host"]);
  assert.deepEqual(view.clips[0].independent, ["Backup", "Guest"]);
  assert.equal(view.clips[0].ready, true);
  assert.deepEqual(await witness({ ...w.input, width: 1 }, 30), view);
  const ledger = w.get("ledger.json");
  const issued = await issueWitness(w.input, 30, ledger);
  assert.equal(issued.records, 2);
  assert.equal((await verifyWitness(w.input, ledger)).verified, true);
  await assert.rejects(issueWitness(w.input, 30, ledger), /EEXIST/);
});

test("a record filed to two channels counts only when both copies arrive and agree", async t => {
  const w = await rig(t, both);
  const early = await witness(w.input, 26);
  assert.deepEqual(early.records.map(row => [row.id, row.status]), [["Obs1", "pending"]]);
  assert.equal("reason" in early.records[0] ? early.records[0].reason : null, "half_credential");
  assert.deepEqual(early.clips[0].pending, [{ id: "Obs1", reason: "half_credential" }]);
  assert.deepEqual(early.clips[0].independent, []);
  assert.equal(early.clips[0].ready, false);
  const late = await witness(w.input, 27);
  assert.deepEqual(late.records.map(row => [row.id, row.status]),
    [["Obs1", "verified"], ["Obs2", "verified"]]);
  assert.equal(late.clips[0].ready, true);
});

test("same-numbered copies that disagree stay pending and never enter the evidence count", async t => {
  const clash = note("Obs1", { ...direct, channel: "FieldDesk", received: 26 })
    + note("Obs1", { ...direct, channel: "Organizer", received: 27, end: 20 })
    + note("Obs2", { ...forwarded, channel: "Organizer", received: 27 });
  const w = await rig(t, clash);
  const view = await witness(w.input, 30);
  assert.equal(view.records[0].status, "pending");
  assert.equal("reason" in view.records[0] ? view.records[0].reason : null, "content_mismatch");
  assert.deepEqual(view.clips[0].independent, ["Backup"]);
  assert.deepEqual(view.clips[0].pending, [{ id: "Obs1", reason: "content_mismatch" }]);
  assert.equal(view.clips[0].ready, false);
});

test("forged chains and borrowed records are classified as impersonations", async t => {
  const forged = both
    + note("Obs3", { ...direct, uploader: "Host", chain: ["Guest"], channel: "Organizer", received: 28 })
    + note("Obs4", { ...direct, observer: "Presenter", uploader: "Presenter", chain: ["Presenter"],
      channel: "FieldDesk", received: 28 });
  const w = await rig(t, forged);
  const view = await witness(w.input, 30);
  assert.deepEqual(view.records.map(row => [row.id, row.status, "reason" in row ? row.reason : null]),
    [["Obs1", "verified", null], ["Obs2", "verified", null],
      ["Obs3", "pending", "impersonated"], ["Obs4", "pending", "impersonated"]]);
  const obs3 = view.records.find(row => row.id === "Obs3")!;
  assert.deepEqual(obs3.copies.map(row => row.classification), ["impersonated"]);
  assert.deepEqual(view.clips[0].independent, ["Backup", "Guest"]);
  assert.equal(view.clips[0].ready, true);
});

test("retransmitted identical copies collapse instead of inflating the evidence", async t => {
  const copy = note("Obs1", { ...direct, channel: "FieldDesk", received: 26 });
  const w = await rig(t, copy + copy
    + note("Obs1", { ...direct, channel: "Organizer", received: 27 })
    + note("Obs2", { ...forwarded, channel: "Organizer", received: 27 }));
  const view = await witness(w.input, 30);
  assert.equal(view.records[0].status, "verified");
  assert.deepEqual(view.records[0].copies.map(row => row.channel), ["FieldDesk", "Organizer"]);
  assert.deepEqual(view.clips[0].independent, ["Backup", "Guest"]);
});

test("two records from one seat are not independent and an obscured verdict suspends readiness", async t => {
  const second = { ...direct, start: 10, end: 20, copies: ["Organizer"] };
  const text = both + note("Obs5", { ...second, channel: "Organizer", received: 28 });
  const w = await rig(t, text);
  const view = await witness(w.input, 30);
  assert.deepEqual(view.clips[0].independent, ["Backup", "Guest"]);
  assert.equal(view.clips[0].ready, true);
  await writeFile(w.get("notes.txt"), text
    + note("Obs6", { ...forwarded, verdict: "obscured", channel: "Organizer", received: 29 }));
  const blocked = await witness(w.input, 30);
  assert.equal(blocked.clips[0].obscured, true);
  assert.equal(blocked.clips[0].ready, false);
  const solo = note("Obs1", { ...direct, channel: "FieldDesk", received: 26 })
    + note("Obs1", { ...direct, channel: "Organizer", received: 27 })
    + note("Obs5", { ...second, channel: "Organizer", received: 28 });
  await writeFile(w.get("notes.txt"), solo);
  const single = await witness(w.input, 30);
  assert.deepEqual(single.clips[0].independent, ["Guest"]);
  assert.equal(single.clips[0].ready, false);
});

test("an observation from another room's seat does not cover the session", async t => {
  const remote = { ...forwarded, observer: "Visiting", chain: ["Visiting", "Host"] };
  const w = await rig(t, both + note("Obs7", { ...remote, channel: "Organizer", received: 28 }));
  const view = await witness(w.input, 30);
  const sighting = view.clips[0].observations.find(row => row.id === "Obs7")!;
  assert.equal(sighting.covers, false);
  assert.deepEqual(view.clips[0].independent, ["Backup", "Guest"]);
});

test("records for clips outside the release are registered separately", async t => {
  const stray = { ...direct, clip: "Other", copies: ["FieldDesk"] };
  const w = await rig(t, both + note("Obs8", { ...stray, channel: "FieldDesk", received: 28 }));
  const view = await witness(w.input, 30);
  assert.deepEqual(view.unmatched, [{ id: "Obs8", session: "Demo", clip: "Other", observer: "Guest" }]);
  assert.deepEqual(view.clips[0].independent, ["Backup", "Guest"]);
});

test("the originals ledger binds each copy to its bytes and exposes swapped texts", async t => {
  const first = note("Obs1", { ...direct, channel: "FieldDesk", received: 26 });
  const second = note("Obs1", { ...direct, channel: "Organizer", received: 27 });
  const third = note("Obs2", { ...forwarded, channel: "Organizer", received: 27 });
  const w = await rig(t, first + second + third);
  const ledger = w.get("ledger.json");
  await issueWitness(w.input, 30, ledger);
  assert.equal((await verifyWitness(w.input, ledger)).verified, true);
  const saved = JSON.parse(await readFile(ledger, "utf8"));
  assert.deepEqual(saved.ledger.originals.map((row: { id: string; channel: string }) => [row.id, row.channel]),
    [["Obs1", "FieldDesk"], ["Obs1", "Organizer"], ["Obs2", "Organizer"]]);
  assert.equal(saved.ledger.originals[0].observer, "Guest");
  assert.deepEqual(saved.ledger.originals[2].chain, ["Backup", "Host"]);
  saved.ledger.originals[0].observer = "Backup";
  await writeFile(w.get("tampered.json"), JSON.stringify(saved));
  await assert.rejects(verifyWitness(w.input, w.get("tampered.json")), /invalid/);
  await writeFile(w.get("notes.txt"), third + second + first);
  await assert.rejects(verifyWitness(w.input, ledger), /Obs1/);
});

test("damaged notes are listed as intake issues with their byte span", async t => {
  const broken = "event: note\r\nid: Obs9\r\ndata: {broken\r\n\r\n";
  const w = await rig(t, broken + note("Obs2", { ...forwarded, channel: "Organizer", received: 27 }));
  const view = await witness(w.input, 30);
  assert.equal(view.issues.length, 1);
  assert.equal(view.issues[0].source, "Notes");
  assert.equal(view.issues[0].begin, 0);
  assert.deepEqual(view.records.map(row => row.id), ["Obs2"]);
});

test("the desk file binds the intake to one exact release and directory", async t => {
  const w = await rig(t, both);
  await w.json("desk.json", { schema: "show-witness-desk/1", show: "SchoolShow",
    report: "a".repeat(64), channels: ["FieldDesk", "Organizer"] });
  await assert.rejects(witness(w.input, 30), /another release/);
  const reissued = await issue(w.activity, 25, w.get("other.json"));
  await w.json("desk.json", { schema: "show-witness-desk/1", show: "SchoolShow",
    report: reissued.checksum, channels: ["FieldDesk", "Organizer"] });
  await w.json("directory.json", { show: "SchoolShow", rooms: ["Stage"],
    seats: [{ id: "Host", role: "moderator", room: "Stage" }] });
  await assert.rejects(witness(w.input, 30), /directory differs/);
  await w.json("directory.json", room);
  await assert.rejects(witness(w.input, 20), /cutoff/);
});
