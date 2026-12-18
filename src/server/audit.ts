import fs from "node:fs";
import { paths } from "../config.js";

/**
 * Append-only JSONL audit log of security-relevant events and of every input sent
 * from a remote device. Terminal *output* is never written to disk.
 */
export function audit(event: string, details: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...details }) + "\n";
  fs.appendFileSync(paths.audit, line, { mode: 0o600 });
}

/** Coalesces keystrokes into one audit line per burst instead of one per key. */
export class InputAuditor {
  private buf = "";
  private timer: NodeJS.Timeout | null = null;

  constructor(private session: string, private device: string) {}

  add(data: string) {
    this.buf += data;
    if (this.buf.length > 4096) return this.flush();
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 2000);
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.buf) return;
    audit("input", { session: this.session, device: this.device, data: this.buf });
    this.buf = "";
  }
}
