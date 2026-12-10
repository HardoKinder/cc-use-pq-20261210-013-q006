import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcile, saveReconciliation, verifyReconciliation } from "../src/acceptance-receipts.js";
import { issue } from "../src/dispatch.js";
import { fixture } from "./fixture.js";

test("the distribution ledger binds eligible windows to one exact handoff", async t => {
  const w = await fixture();
  t.after(w.close);
  const report = w.get("issued.json");
  const issued = await issue(w.input, 25, report);
  const checked = w.get("finished.json");
  const original = { session: "Demo", clip: "Main", begin: 12, end: 18, received: 26, disposition: "ready" };
  const receipts = { schema: "show-receipts/1", show: "SchoolShow", report: issued.checksum, distributor: "Publisher",
    copies: [original, original, { ...original, received: 24 }, { ...original, clip: "Unlisted", received: 27 }] };
  const path = w.get("receipts.json");
  await w.json("receipts.json", receipts);
  assert.equal((await reconcile(report, path, 25)).pending[0].reason, "missing");
  const audit = await saveReconciliation(report, path, 28, checked);
  assert.deepEqual(audit.audit.ready.map(row => row.id), ["Demo/Main"]);
  assert.deepEqual(audit.audit.unauthorized.map(row => row.id), ["Demo/Unlisted"]);
  assert.equal(audit.audit.early.length, 1);
  assert.equal((await verifyReconciliation(report, path, checked)).verified, true);
  await assert.rejects(saveReconciliation(report, path, 28, checked), /EEXIST/);
  await w.json("receipts.json", { ...receipts, copies: [{ ...original, end: 19 }] });
  assert.equal((await reconcile(report, path, 28)).pending[0].reason, "window_mismatch");
  await assert.rejects(verifyReconciliation(report, path, checked), /changed/);
  await w.json("receipts.json", { ...receipts, copies: [original, { ...original, disposition: "declined" }] });
  assert.equal((await reconcile(report, path, 28)).pending[0].reason, "contradictory");
  await w.json("receipts.json", { ...receipts, report: "a".repeat(64) });
  await assert.rejects(reconcile(report, path, 28), /another report/);
});
