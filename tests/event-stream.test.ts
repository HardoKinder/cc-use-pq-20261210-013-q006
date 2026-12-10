import assert from "node:assert/strict";
import { test } from "node:test";
import { EventStream, type Frame } from "../src/event-stream.js";

function scan(...chunks: Uint8Array[]) {
  const out: Frame[] = [];
  const input = new EventStream("stage", row => out.push(row));
  for (const chunk of chunks) input.push(chunk);
  input.finish();
  return out;
}

const frame = Buffer.from('event: step\r\nid: SessionD\r\ndata: {"caption":"答辩",\r\ndata: "minute":4}\r\n\r\n');

test("all cuts preserve the result, byte span and CRLF boundary", () => {
  const whole = scan(frame);
  assert.deepEqual(whole, [{ ok: true, source: "stage", begin: 0, end: frame.length,
    type: "step", id: "SessionD", data: { caption: "答辩", minute: 4 } }]);
  for (let i = 0; i <= frame.length; i++) {
    assert.deepEqual(scan(frame.subarray(0, i), frame.subarray(i)), whole);
  }
  assert.deepEqual(scan(...Array.from(frame, byte => Uint8Array.of(byte))), whole);
});

test("invalid frames do not carry type or data to the next event", () => {
  const first = Buffer.from("event: answer\nid: SessionD\nid: SessionE\ndata: {}\n\n");
  const malformed = Buffer.from("event: close\nid: SessionD\ndata: {\n\n");
  const result = scan(first, malformed, frame);
  assert.equal(result.length, 3);
  assert.ok(!result[0].ok && result[0].reason === "invalid event id");
  assert.ok(!result[1].ok && result[1].reason === "invalid event JSON");
  assert.ok(result[2].ok && result[2].begin === first.length + malformed.length);
  const truncated = scan(frame.subarray(0, -2));
  assert.ok(!truncated[0].ok && /terminator/.test(truncated[0].reason));
});
