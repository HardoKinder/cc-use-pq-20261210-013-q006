import { archived, digest } from "./dispatch.js";
import { inventory, originals } from "./ingest.js";

type Report = Awaited<ReturnType<typeof archived>>["report"];
type Finding = {
  kind: "parser" | "session";
  begin: number;
  end: number;
  reason: string;
  session?: string;
  sequence?: number;
};

function matching(report: Report, source: string, left: number, right: number): Finding[] {
  const intersects = (start: number, end: number) => start < right && left < end;
  const parser = report.issues.filter(row => row.source === source && intersects(row.begin, row.end))
    .map(row => ({ kind: "parser" as const, begin: row.begin, end: row.end, reason: row.reason }));
  const sessions = report.rejected.filter(row => row.span.source === source && intersects(row.span.begin, row.span.end))
    .map(row => ({ kind: "session" as const, begin: row.span.begin, end: row.span.end,
      reason: row.reason, session: row.session, sequence: row.sequence }));
  return [...parser, ...sessions].sort((a, b) => a.begin - b.begin || a.end - b.end);
}

export async function auditIntake(report: string, manifest: string, source: string, start: number, end: number) {
  const { checksum, report: sealed } = await archived(report);
  const expected = sealed.inputs.sources.find(row => row.id === source);
  if (!expected) throw new Error("source absent from handoff");
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > expected.length) {
    throw new Error("invalid intake inspection interval");
  }
  const sourcePath = new Map(await inventory(manifest)).get(source);
  if (!sourcePath) throw new Error("source absent from local manifest");
  const target = matching(sealed, source, start, end);
  if (target.length > 2000) throw new Error("select a smaller inspection interval");
  const records = await originals(sourcePath, expected, target, "base64");
  const findings = target.map((row, n) => ({ ...row,
    original: { encoding: "base64", data: records[n] } }));
  const document = {
    show: sealed.show,
    report: checksum,
    inventory: expected,
    inspection: { start, end },
    totals: { parser: findings.filter(row => row.kind === "parser").length,
      session: findings.filter(row => row.kind === "session").length },
    findings,
  };
  return { ...document, checksum: digest(document) };
}
