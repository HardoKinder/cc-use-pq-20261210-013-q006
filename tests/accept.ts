import assert from "node:assert/strict";
import { archived, evidence, issue, publicList, verify } from "../src/dispatch.js";
import { fixture, step } from "./fixture.js";
const w = await fixture();
try {
  const older = w.get("first.json");
  const newer = w.get("second.json");
  await issue({ ...w.input, width: 1 }, 24, older);
  await issue({ ...w.input, width: 13 }, 25, newer);
  assert.equal((await archived(older)).report.clips[0].status, "missing_coverage");
  assert.deepEqual((await publicList(older)).available, []);
  assert.deepEqual((await publicList(newer)).available.map(row => row.clip), ["Main"]);
  assert.equal((await evidence(newer, w.input.manifest, "Demo")).frames[1].wire, step);
  assert.equal((await verify(w.input, older)).verified, true);
  assert.equal((await verify(w.input, newer)).verified, true);
  console.log(JSON.stringify({ show: "SchoolShow", public: 1, twoReportsVerified: true }));
} finally {
  await w.close();
}
