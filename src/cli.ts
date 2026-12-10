import { parseArgs } from "node:util";
import { evidence, issue, preview, publicList, verify, writeOnce } from "./dispatch.js";
import { intake, ledgerDigest, observerLedger, verifyObserverLedger } from "./observer-receipts.js";
import { reconcile, saveReconciliation, verifyReconciliation } from "./acceptance-receipts.js";
import { schedule } from "./programme.js";
import { compareSchedules, issueSchedule, verifySchedule } from "./programme-archive.js";
import { followup, triage } from "./triage.js";
import { issueVenue, venueReview, verifyVenue } from "./screen-log.js";
import { issueRecovery, recovery, verifyRecovery } from "./recovery-cases.js";
import { auditIntake } from "./intake-audit.js";
import { changes } from "./reconciliation.js";
import { key, time } from "./activity.js";

const core = ["manifest", "directory", "observations", "width"];
const commands: Record<string, string[]> = {
  "audit-intake": ["report", "manifest", "source", "start", "end"],
  venue: ["schedule", "log", "cutoff", "output"],
  "verify-venue": ["schedule", "log", "audit"],
  recover: ["report", "tickets", "cutoff", "output"],
  "verify-recovery": ["report", "tickets", "audit"],
  changes: ["before", "after"], triage: ["report", "room"], followup: ["before", "after"],
  schedule: ["report", "plan", "cutoff", "output"], "verify-schedule": ["report", "plan", "schedule"],
  "compare-schedules": ["before", "after"],
  reconcile: ["report", "receipts", "cutoff", "output"],
  "verify-reconciliation": ["report", "receipts", "audit"],
  "observer-intake": ["report", "directory", "receipts", "cutoff"],
  "observer-ledger": ["report", "directory", "receipts", "cutoff", "output"],
  "verify-observer-ledger": ["report", "directory", "receipts", "ledger"],
  preview: [...core, "cutoff"], issue: [...core, "cutoff", "output"],
  verify: [...core, "report"], evidence: ["report", "manifest", "session"], public: ["report"],
};

function number(value: string | undefined, label: string, minimum = 0) {
  if (value === undefined || !/^(0|[1-9][0-9]{0,9})$/.test(value)) throw new Error("invalid --" + label);
  return time(Number(value), label, minimum);
}

async function main([name, ...args]: string[]) {
  if (name === "--help" && !args.length) return Object.keys(commands).join("\n");
  if (!Object.hasOwn(commands, name)) throw new Error("unknown command");
  const options = Object.fromEntries(commands[name].map(k => [k, { type: "string" as const }]));
  const parsed = parseArgs({ args, options, tokens: true, strict: true, allowPositionals: false });
  const once = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (once.has(token.name)) throw new Error("duplicate --" + token.name);
    once.add(token.name);
  }
  const get = (k: string) => {
    const value = parsed.values[k];
    if (!value) throw new Error("required --" + k);
    return value;
  };
  if (name === "audit-intake") {
    const offset = (label: string) => {
      const raw = get(label);
      if (!/^(0|[1-9][0-9]{0,8})$/.test(raw)) throw new Error("invalid " + label + " byte");
      return Number(raw);
    };
    return auditIntake(get("report"), get("manifest"), key(get("source"), "source"), offset("start"), offset("end"));
  }
  if (name === "venue") {
    const schedule = get("schedule");
    const log = get("log");
    const cutoff = number(get("cutoff"), "venue cutoff");
    return parsed.values.output ? issueVenue(schedule, log, cutoff, parsed.values.output) : venueReview(schedule, log, cutoff);
  }
  if (name === "verify-venue") return verifyVenue(get("schedule"), get("log"), get("audit"));
  if (name === "recover") {
    const report = get("report");
    const tickets = get("tickets");
    const cutoff = number(get("cutoff"), "repair cutoff");
    return parsed.values.output ? issueRecovery(report, tickets, cutoff, parsed.values.output) : recovery(report, tickets, cutoff);
  }
  if (name === "verify-recovery") return verifyRecovery(get("report"), get("tickets"), get("audit"));
  if (name === "schedule") {
    const cutoff = number(get("cutoff"), "programme cutoff");
    const report = get("report");
    const plan = get("plan");
    if (parsed.values.output) return issueSchedule(report, plan, cutoff, parsed.values.output);
    return schedule(report, plan, cutoff);
  }
  if (name === "verify-schedule") return verifySchedule(get("report"), get("plan"), get("schedule"));
  if (name === "compare-schedules") return compareSchedules(get("before"), get("after"));
  if (name === "triage") return triage(get("report"), parsed.values.room);
  if (name === "followup") return followup(get("before"), get("after"));
  if (name === "reconcile") {
    const at = number(get("cutoff"), "receipt cutoff");
    return parsed.values.output
      ? saveReconciliation(get("report"), get("receipts"), at, parsed.values.output)
      : reconcile(get("report"), get("receipts"), at);
  }
  if (name === "verify-reconciliation") return verifyReconciliation(get("report"), get("receipts"), get("audit"));
  if (name === "observer-intake") {
    const cutoff = parsed.values.cutoff === undefined ? undefined : number(parsed.values.cutoff, "observer cutoff");
    return intake(get("directory"), get("receipts"), get("report"), cutoff);
  }
  if (name === "observer-ledger") {
    const cutoff = parsed.values.cutoff === undefined ? undefined : number(parsed.values.cutoff, "observer cutoff");
    const ledger = await observerLedger(get("directory"), get("receipts"), get("report"), cutoff);
    const envelope = { checksum: ledgerDigest(ledger), ledger };
    await writeOnce(get("output"), envelope);
    return envelope;
  }
  if (name === "verify-observer-ledger") {
    return verifyObserverLedger(get("directory"), get("receipts"), get("report"), get("ledger"));
  }
  if (name === "changes") return changes(get("before"), get("after"));
  if (name === "evidence") return evidence(get("report"), get("manifest"), key(get("session"), "session"));
  if (name === "public") return publicList(get("report"));
  const inputs = { manifest: get("manifest"), directory: get("directory"), observations: get("observations"),
    width: number(parsed.values.width ?? "8192", "width", 1) };
  if (name === "verify") return verify(inputs, get("report"));
  const cutoff = number(get("cutoff"), "cutoff");
  if (name === "preview") return preview(inputs, cutoff);
  return issue(inputs, cutoff, get("output"));
}

main(process.argv.slice(2)).then(value => {
  process.stdout.write(typeof value === "string" ? value + "\n" : JSON.stringify(value) + "\n");
}).catch((error: Error) => {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
});
