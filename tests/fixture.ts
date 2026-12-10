import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function frame(type: string, sequence: number, data: Record<string, unknown>, id = "Demo") {
  return "event: " + type + "\r\nid: " + id + "\r\ndata: " + JSON.stringify({ sequence, ...data }) + "\r\n\r\n";
}
export const open = frame("open", 1, { seat: "Host", room: "Stage", team: "Math", minute: 10, received: 10 });
export const step = frame("step", 2, { seat: "Presenter", tool: "Graph", result: "done", note: "分数曲线示例", minute: 15, received: 15 });
export const clip = frame("clip", 3, { seat: "Presenter", clip: "Main", start: 12, end: 18,
  access: "public", minute: 19, received: 19 });
export const answer = frame("answer", 4, { seat: "Host", topic: "Limits", text: "答辩内容", minute: 20, received: 20 });
export const close = frame("close", 5, { seat: "Host", outcome: "complete", minute: 21, received: 24 });
export const checksumSource = open + step + clip;
export const room = {
  show: "SchoolShow",
  rooms: ["Stage", "Spare"],
  seats: [
    { id: "Host", role: "moderator", room: "Stage" },
    { id: "Presenter", role: "operator", room: "Stage" },
    { id: "Guest", role: "observer", room: "Stage" },
    { id: "Visiting", role: "observer", room: "Spare" },
    { id: "Backup", role: "observer", room: "Stage" },
    { id: "OtherHost", role: "moderator", room: "Spare" },
  ],
};
export const available = {
  id: "Check", clip: "Main", session: "Demo", seat: "Guest", seen: 25, start: 11, end: 19, verdict: "confirmed",
};
export async function fixture(first = checksumSource, second = answer + close, checks = [available]) {
  const root = await mkdtemp(join(tmpdir(), "roadshow-"));
  const get = (name: string) => join(root, name);
  const json = (name: string, value: unknown) => writeFile(get(name), JSON.stringify(value));
  const write = (name: string, value: string) => writeFile(get(name), value);
  await Promise.all([
    writeFile(get("front.txt"), first), writeFile(get("back.txt"), second),
    json("directory.json", room), json("observations.json", { checks }),
    json("sources.json", { sources: [{ id: "Back", path: "back.txt" }, { id: "Front", path: "front.txt" }] }),
  ]);
  return { get, json, write, input: { manifest: get("sources.json"), directory: get("directory.json"),
    observations: get("observations.json"), width: 4096 }, close: () => rm(root, { recursive: true, force: true }) };
}
