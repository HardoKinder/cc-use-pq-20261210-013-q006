import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { issue } from "../src/dispatch.js";
import { schedule } from "../src/programme.js";
import { compareSchedules, issueSchedule, verifySchedule } from "../src/programme-archive.js";
import { issueVenue, venueReview, verifyVenue } from "../src/screen-log.js";
import { answer, available, checksumSource, close, fixture } from "./fixture.js";

async function ready() {
  const w = await fixture(checksumSource + checksumSource.replaceAll("Demo", "Other"),
    answer + close + (answer + close).replaceAll("Demo", "Other"),
    [available, { ...available, id: "Other", session: "Other" }]);
  const archive = w.get("ready.json");
  const { checksum } = await issue(w.input, 25, archive);
  const plan = {
    schema: "show-programme/1", show: "SchoolShow", report: checksum, edition: "Friday",
    slots: [
      { id: "First", room: "Room", begin: 30, end: 40, capacity: 12 },
      { id: "Conflict", room: "Room", begin: 39, end: 50, capacity: 30 },
      { id: "Short", room: "Room", begin: 40, end: 44, capacity: 60 },
      { id: "Adjacent", room: "Room", begin: 40, end: 50, capacity: 30 },
    ],
    requests: [
      { id: "Lead", session: "Demo", clip: "Main", audience: 6, priority: 5, submitted: 27, preference: ["First"] },
      { id: "After", session: "Other", clip: "Main", audience: 17, priority: 3, submitted: 28,
        preference: ["Absent", "First", "Short", "Conflict", "Adjacent"] },
      { id: "Duplicate", session: "Demo", clip: "Main", audience: 2, priority: 2, submitted: 29,
        preference: ["Adjacent"] },
      { id: "Unknown", session: "Demo", clip: "Unknown", audience: 2, priority: 2, submitted: 29,
        preference: ["Adjacent"] },
    ],
  };
  await w.json("programme.json", plan);
  return { ...w, archive, plan, proposed: w.get("programme.json") };
}

test("only approved clips book audience, duration and non-overlapping occupied rooms", async t => {
  const w = await ready();
  t.after(w.close);
  const early = await schedule(w.archive, w.proposed, 26);
  assert.deepEqual(early.booked, []);
  assert.deepEqual(early.decisions.map(row => row.state), Array(4).fill("not_received"));
  const middle = await schedule(w.archive, w.proposed, 28);
  assert.deepEqual(middle.booked.map(row => [row.request, row.slot.id]), [["Lead", "First"], ["After", "Adjacent"]]);
  assert.deepEqual(middle.decisions[1].attempts.map(row => row.situation),
    ["missing_slot", "audience_too_large", "time_too_short", "room_booked", "slot_ok"]);
  assert.deepEqual(middle.decisions[1].attempts[3].conflicts, ["Lead"]);
  const late = await schedule(w.archive, w.proposed, 30);
  assert.equal(late.decisions[2].attempts[0].situation, "already_scheduled");
  assert.equal(late.decisions[3].state, "not_publishable");
  assert.deepEqual(late.booked, middle.booked);
});

test("programme source order is stable and route preferences stay meaningful", async t => {
  const w = await ready();
  t.after(w.close);
  const a = await schedule(w.archive, w.proposed, 30);
  await w.json("programme.json", { ...w.plan, slots: w.plan.slots.slice().reverse(),
    requests: w.plan.requests.slice().reverse() });
  assert.deepEqual(await schedule(w.archive, w.proposed, 30), a);
  const adjusted = [...w.plan.requests];
  adjusted[0] = { ...adjusted[0], preference: ["Adjacent", "First"] };
  await w.json("programme.json", { ...w.plan, requests: adjusted });
  const b = await schedule(w.archive, w.proposed, 30);
  assert.equal(b.decisions[0].picked?.id, "Adjacent");
  assert.equal(b.decisions[1].state, "no_fit");
  assert.equal(b.decisions[1].attempts.at(-1)?.situation, "room_booked");
  await w.json("programme.json", { ...w.plan, requests: [...adjusted, adjusted[0]] });
  await assert.rejects(schedule(w.archive, w.proposed, 30), /duplicate request/);
  await w.json("programme.json", { ...w.plan, report: "e".repeat(64) });
  await assert.rejects(schedule(w.archive, w.proposed, 30), /different handoff/);
});

test("signed programmes can be compared and cannot be overwritten", async t => {
  const w = await ready();
  t.after(w.close);
  const first = w.get("first.json");
  const next = w.get("next.json");
  const issued = await issueSchedule(w.archive, w.proposed, 27, first);
  await issueSchedule(w.archive, w.proposed, 30, next);
  const changed = await compareSchedules(first, next);
  assert.equal(changed.reportsChanged, false);
  assert.deepEqual(changed.differences.map(row => [row.id, row.before?.state, row.after?.state]), [
    ["After", "not_received", "scheduled"], ["Duplicate", "not_received", "no_fit"],
    ["Unknown", "not_received", "not_publishable"],
  ]);
  assert.equal((await verifySchedule(w.archive, w.proposed, first)).checksum, issued.checksum);
  assert.equal((await verifySchedule(w.archive, w.proposed, next)).verified, true);
  const old = await readFile(first);
  await assert.rejects(issueSchedule(w.archive, w.proposed, 30, first), /EEXIST/);
  assert.deepEqual(await readFile(first), old);
  await assert.rejects(compareSchedules(next, first), /receipt order/);
  await w.json("programme.json", { ...w.plan, edition: "Another" });
  await assert.rejects(verifySchedule(w.archive, w.proposed, next), /changed/);
});

test("venue signoff matches independently approved seating and report receipt windows", async t => {
  const w = await ready();
  t.after(w.close);
  const programme = w.get("schedule.json");
  const result = await issueSchedule(w.archive, w.proposed, 30, programme);
  const main = { id: "Seen", seat: "Watcher", request: "Lead", room: "Room", from: 30, to: 37,
    recorded: 38, audience: 8, result: "played" };
  const after = { ...main, id: "Late", request: "After", from: 42, to: 47, recorded: 49, audience: 33 };
  const wrong = { ...main, id: "Wrong", seat: "Other", room: "Side" };
  const input = { schema: "show-venue/1", programme: result.checksum, show: "SchoolShow",
    seats: [{ id: "Watcher", room: "Room" }, { id: "Other", room: "Side" }],
    observations: [main, main, after, { ...main, id: "Illegal", seat: "Unregistered" },
      { ...main, id: "Unknown", request: "Unplanned" }] };
  const log = w.get("venue.json");
  await w.json("venue.json", input);
  const partial = await venueReview(programme, log, 48);
  assert.deepEqual(partial.findings.map(row => [row.request, row.status]), [["After", "missing"], ["Lead", "verified"]]);
  assert.deepEqual(partial.ignored.map(row => row.reason), ["unqualified_seat", "unexpected_request"]);
  const out = w.get("actual.json");
  const final = await issueVenue(programme, log, 50, out);
  assert.deepEqual(final.audit.findings.map(row => row.status), ["over_capacity", "verified"]);
  assert.equal(final.audit.findings[1].observations.length, 1);
  assert.equal((await verifyVenue(programme, log, out)).verified, true);
  await w.json("venue.json", { ...input, observations: [wrong] });
  const swapped = await venueReview(programme, log, 50);
  assert.equal(swapped.findings[1].status, "venue_mismatch");
  await assert.rejects(verifyVenue(programme, log, out), /changed/);
  await w.json("venue.json", { ...input, observations: [main, { ...main, result: "cancelled" }] });
  assert.equal((await venueReview(programme, log, 50)).findings[1].status, "disputed");
});
