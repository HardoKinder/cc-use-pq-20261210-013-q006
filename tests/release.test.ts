import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, symlink, writeFile } from "node:fs/promises";
import { archived, evidence, issue, preview, publicList, verify } from "../src/dispatch.js";
import { inventory } from "../src/ingest.js";
import { answer, available, checksumSource, clip, close, fixture, frame, open, step } from "./fixture.js";

test("all input order and chunk differences preserve event identities and evidence", async t => {
  const w = await fixture();
  t.after(w.close);
  const baseline = await preview(w.input, 30);
  assert.deepEqual(await preview({ ...w.input, width: 1 }, 30), baseline);
  assert.deepEqual(await preview({ ...w.input, width: 19 }, 30), baseline);
  const event = baseline.sessions[0].events[1];
  assert.equal(event.type, "step");
  assert.equal(event.span.begin, Buffer.byteLength(open));
  assert.equal(event.span.end, Buffer.byteLength(open + step));
  assert.equal(baseline.clips[0].status, "public");
  await w.json("sources.json", { sources: [{ id: "Front", path: "front.txt" }, { id: "Back", path: "back.txt" }] });
  assert.deepEqual(await preview(w.input, 30), baseline);
});

test("receipt and closure are separate conditions for publication", async t => {
  const w = await fixture();
  t.after(w.close);
  const stages = await Promise.all([20, 24, 25].map(at => preview(w.input, at)));
  assert.deepEqual(stages.map(view => view.sessions[0].outcome), ["open", "complete", "complete"]);
  assert.deepEqual(stages.map(view => view.clips[0].status), ["incomplete", "missing_coverage", "public"]);
  const [before, after] = [w.get("first.json"), w.get("second.json")];
  await issue(w.input, 20, before);
  await issue(w.input, 25, after);
  assert.deepEqual((await publicList(before)).available, []);
  assert.deepEqual((await publicList(after)).available, [{ session: "Demo", clip: "Main", window: { start: 12, end: 18 } }]);
  assert.equal((await archived(before)).report.sessions[0].outcome, "open");
  assert.equal((await verify(w.input, before)).verified, true);
  assert.equal((await verify(w.input, after)).verified, true);
});

test("duplicate versus conflicting event never depends on arbitrary read order", async t => {
  const w = await fixture(checksumSource, step + answer + close);
  t.after(w.close);
  const clean = await preview(w.input, 30);
  assert.equal(clean.sessions[0].outcome, "complete");
  assert.deepEqual(clean.rejected.map(x => x.reason), ["duplicate"]);
  const competing = step.replace("分数曲线示例", "另一份事件");
  await writeFile(w.get("back.txt"), competing + answer + close);
  const clash = await preview(w.input, 30);
  assert.equal(clash.sessions[0].outcome, "disputed");
  assert.deepEqual(clash.sessions[0].events.map(x => x.type), ["open"]);
  assert.equal(clash.rejected.filter(x => x.reason === "sequence_disputed").length, 2);
  assert.deepEqual(clash.clips, []);
});

test("seat roles, source replay, independent observations and negative evidence", async t => {
  const wrongSeat = step.replace("Presenter", "Guest");
  const w = await fixture(open + wrongSeat + step + clip, answer + close, [
    { ...available, seat: "Visiting" }, { ...available, id: "Partial", start: 14 },
    available, { ...available, id: "Against", seat: "Backup", seen: 28, verdict: "obscured" },
  ]);
  t.after(w.close);
  const before = await preview(w.input, 27);
  assert.deepEqual(before.rejected.map(x => x.reason), ["seat_not_authorized"]);
  assert.equal(before.clips[0].status, "public");
  assert.deepEqual(before.clips[0].evidence.map(x => x.id), ["Check"]);
  const after = await preview(w.input, 28);
  assert.equal(after.clips[0].status, "conflicting_evidence");
  assert.deepEqual(after.clips[0].evidence.map(x => x.id), ["Against", "Check"]);
});

test("reopens the exact event bytes and rejects an altered source", async t => {
  const w = await fixture();
  t.after(w.close);
  const path = w.get("signed.json");
  await issue(w.input, 25, path);
  const traced = await evidence(path, w.input.manifest, "Demo");
  assert.equal(traced.frames.length, 5);
  assert.equal(traced.frames[1].wire, step);
  assert.equal(traced.frames[4].wire, close);
  await assert.rejects(evidence(path, w.input.manifest, "Other"), /missing session/);
  await assert.rejects(issue(w.input, 26, path), /EEXIST/);
  await appendFile(w.get("front.txt"), "\n");
  await assert.rejects(evidence(path, w.input.manifest, "Demo"), /different source byte count/);
  await assert.rejects(verify(w.input, path), /inputs changed/);
});

test("path manifest fails before opening a file outside the fixture", async t => {
  const w = await fixture();
  t.after(w.close);
  await w.json("sources.json", { sources: [{ id: "Edge", path: "../outside" }] });
  await assert.rejects(inventory(w.input.manifest), /invalid source path/);
  await symlink("/etc/hosts", w.get("other.txt"));
  await w.json("sources.json", { sources: [{ id: "Edge", path: "other.txt" }] });
  await assert.rejects(inventory(w.input.manifest), /escaped inventory/);
});

test("changing the cutoff reports only the session and clip that actually changed", async t => {
  const { changes } = await import("../src/reconciliation.js");
  const w = await fixture();
  t.after(w.close);
  const paths = ["draft", "closed", "ready", "equal"].map(x => w.get(x + ".json"));
  for (const [i, at] of [22, 24, 25, 25].entries()) await issue(w.input, at, paths[i]);
  const closing = await changes(paths[0], paths[1]);
  assert.deepEqual(closing.sessions.map(r => [r.id, r.before?.outcome, r.after?.outcome]),
    [["Demo", "open", "complete"]]);
  assert.deepEqual(closing.clips.map(r => [r.id, r.before?.status, r.after?.status]),
    [["Demo/Main", "incomplete", "missing_coverage"]]);
  assert.deepEqual(closing.sources, []);
  const discovery = await changes(paths[1], paths[2]);
  assert.deepEqual(discovery.sessions, []);
  assert.deepEqual(discovery.clips.map(r => r.after?.status), ["public"]);
  assert.deepEqual((await changes(paths[2], paths[3])).clips, []);
  await assert.rejects(changes(paths[2], paths[0]), /out of receipt order/);
});

test("disputed duplicate observation stays visible and can suspend another confirmation", async t => {
  const contradiction = { ...available, seen: 28, verdict: "obscured" };
  const independent = { ...available, id: "Second", seat: "Backup" };
  const w = await fixture(checksumSource, answer + close, [available, contradiction, independent]);
  t.after(w.close);
  const a = await preview(w.input, 27);
  const b = await preview(w.input, 28);
  assert.equal(a.clips[0].status, "public");
  assert.equal(b.clips[0].status, "conflicting_evidence");
  assert.deepEqual(b.clips[0].evidence.map(r => [r.seat, r.verdict]), [
    ["Backup", "confirmed"], ["Guest", "confirmed"], ["Guest", "obscured"],
  ]);
  const issued = w.get("with-dispute.json");
  await issue(w.input, 28, issued);
  assert.deepEqual((await publicList(issued)).available, []);
});

test("two interleaved sessions keep separate sequence continuity and ownership", async t => {
  const o = open.replaceAll("Demo", "Separate");
  const s = step.replaceAll("Demo", "Separate");
  const c = clip.replaceAll("Demo", "Separate");
  const a = answer.replaceAll("Demo", "Separate");
  const e = close.replaceAll("Demo", "Separate");
  const afterEnd = frame("answer", 6, {
    topic: "Another", text: "已闭幕以后才送到", minute: 24, received: 26, seat: "Host",
  }, "Separate");
  const first = o + open + s + c + clip;
  const second = step + a + answer + e + close + afterEnd;
  const w = await fixture(first, second, [available, { ...available, id: "Other", session: "Separate" }]);
  t.after(w.close);
  const report = await preview({ ...w.input, width: 4 }, 30);
  assert.deepEqual(report.sessions.map(row => [row.id, row.outcome, row.events.map(e => e.sequence)]), [
    ["Demo", "complete", [1, 2, 3, 4, 5]], ["Separate", "complete", [1, 2, 3, 4, 5]],
  ]);
  assert.deepEqual(report.rejected.map(row => [row.session, row.reason]), [["Separate", "after_close"]]);
  assert.deepEqual(report.clips.map(row => [row.session, row.status]), [["Demo", "public"], ["Separate", "public"]]);
  const path = w.get("separate.json");
  await issue(w.input, 30, path);
  const traced = await evidence(path, w.input.manifest, "Demo");
  assert.deepEqual(traced.frames.map(row => row.wire), [open, step, clip, answer, close]);
  assert.equal((await verify({ ...w.input, width: 1 }, path)).verified, true);
});

test("valid sessions cannot publish outside their own actual time or without a successful operation", async t => {
  const error = step.replace('"done"', '"error"');
  const clipped = frame("clip", 3, { seat: "Presenter", clip: "Main", start: 7, end: 18,
    access: "public", minute: 19, received: 19 });
  const w = await fixture(open + error + clipped, answer + close);
  t.after(w.close);
  assert.equal((await preview(w.input, 30)).clips[0].status, "outside_session");
  await writeFile(w.get("front.txt"), open + error + clip);
  const a = await preview(w.input, 30);
  assert.equal(a.clips[0].status, "no_demonstration");
  assert.equal(a.sessions[0].outcome, "complete");
  const internal = clip.replace('"public"', '"internal"');
  await writeFile(w.get("front.txt"), open + step + internal);
  const sealed = w.get("internal.json");
  await issue(w.input, 30, sealed);
  assert.equal((await archived(sealed)).report.clips[0].status, "internal");
  assert.deepEqual((await publicList(sealed)).available, []);
  const staff = await evidence(sealed, w.input.manifest, "Demo");
  assert.equal(staff.frames[2].wire, internal);
});

test("malformed full-size event recovers at blank record boundary when fed bytewise", async () => {
  const { EventStream } = await import("../src/event-stream.js");
  const raw = Buffer.from("event: answer\nid: Demo\ndata: " + "a".repeat(17 * 1024) + "\n\n" + step);
  const found: { ok: boolean; start: number; end: number }[] = [];
  const stream = new EventStream("Wide", r => found.push({ ok: r.ok, start: r.begin, end: r.end }));
  for (let i = 0; i < raw.length; i++) stream.push(raw.subarray(i, i + 1));
  stream.finish();
  const boundary = raw.length - Buffer.byteLength(step);
  assert.deepEqual(found, [
    { ok: false, start: 0, end: boundary }, { ok: true, start: boundary, end: raw.length },
  ]);
});
