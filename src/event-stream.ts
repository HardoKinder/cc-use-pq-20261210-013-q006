const maxLine = 16 * 1024;
const maxPayload = 64 * 1024;
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const activityKinds = ["open", "step", "answer", "clip", "close"] as const;
const defaultKinds: readonly string[] = activityKinds;

export type Frame = { source: string; begin: number; end: number } & (
  | { ok: true; type: string; id: string; data: unknown }
  | { ok: false; reason: string }
);

export class EventStream {
  private readonly line = Buffer.allocUnsafe(maxLine);
  private readonly data: string[] = [];
  private readonly kinds: readonly string[];
  private size = 0;
  private dataBytes = 0;
  private offset = 0;
  private begin = 0;
  private overlong = false;
  private type?: string;
  private id?: string;
  private error?: string;
  private closed = false;

  constructor(private readonly source: string, private readonly emit: (frame: Frame) => void,
      kinds: readonly string[] = defaultKinds) {
    if (!kinds.length || new Set(kinds).size !== kinds.length) throw new Error("invalid event kinds");
    this.kinds = kinds;
  }

  private reset() {
    this.data.length = 0;
    this.dataBytes = 0;
    this.type = undefined;
    this.id = undefined;
    this.error = undefined;
    this.begin = this.offset;
  }

  private fail(reason: string) {
    this.error ??= reason;
  }

  private boundary() {
    const base = { source: this.source, begin: this.begin, end: this.offset };
    if (this.error) {
      this.emit({ ...base, ok: false, reason: this.error });
    } else if (this.type || this.id || this.data.length) {
      if (!this.type || !this.id || !this.data.length) {
        this.emit({ ...base, ok: false, reason: "incomplete event" });
      } else {
        let payload: unknown;
        try {
          payload = JSON.parse(this.data.join("\n"));
        } catch {
          this.emit({ ...base, ok: false, reason: "invalid event JSON" });
          this.reset();
          return;
        }
        this.emit({ ...base, ok: true, type: this.type, id: this.id, data: payload });
      }
    }
    this.reset();
  }

  private field(value: string, amount: number) {
    if (value.startsWith(":")) return;
    const at = value.indexOf(":");
    const name = at >= 0 ? value.slice(0, at) : value;
    const field = at >= 0 ? value.slice(at + 1).replace(/^ /, "") : "";
    if (name === "event") {
      const kind = this.kinds.find(item => item === field);
      if (!kind || this.type) this.fail("invalid event type");
      else this.type = kind;
    } else if (name === "id") {
      if (this.id || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(field)) this.fail("invalid event id");
      else this.id = field;
    } else if (name === "data") {
      this.dataBytes += amount + 1;
      if (this.data.length >= 1024 || this.dataBytes > maxPayload) this.fail("event payload too large");
      else this.data.push(field);
    } else {
      this.fail("unknown field");
    }
  }

  private newline() {
    if (this.overlong) {
      this.fail("event line too large");
      this.overlong = false;
      this.size = 0;
      return;
    }
    const length = this.size && this.line[this.size - 1] === 13 ? this.size - 1 : this.size;
    const part = this.line.subarray(0, length);
    this.size = 0;
    if (!length) {
      this.boundary();
      return;
    }
    if (this.error) return;
    let value: string;
    try {
      value = decode.decode(part);
    } catch {
      this.fail("invalid UTF-8");
      return;
    }
    if (value.includes("\r")) this.fail("unexpected CR");
    else this.field(value, length);
  }

  push(bytes: Uint8Array) {
    if (this.closed) throw new Error("event decoder is closed");
    for (const byte of bytes) {
      this.offset++;
      if (byte === 10) this.newline();
      else if (this.size === maxLine) this.overlong = true;
      else this.line[this.size++] = byte;
    }
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    if (this.size || this.data.length || this.type || this.id || this.error || this.overlong) {
      this.emit({ source: this.source, ok: false, begin: this.begin, end: this.offset,
        reason: this.error ?? "event missing blank terminator" });
    }
  }
}
