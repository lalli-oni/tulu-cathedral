import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 3;

/** Appends lines to <dir>/<name>.log and rotates at 5 MB, keeping 3 old files. */
export class LogFile {
  readonly path: string;
  private size = 0;
  /** The last lines, kept in memory for the API. */
  readonly tail: string[] = [];
  private toDisk: boolean;

  constructor(dir: string, name: string, toDisk = true) {
    this.toDisk = toDisk;
    this.path = join(dir, `${name}.log`);
    if (toDisk) {
      mkdirSync(dir, { recursive: true });
      try { this.size = statSync(this.path).size; } catch { this.size = 0; }
    }
  }

  write(line: string) {
    const stamped = `${new Date().toISOString()} ${line}`;
    this.tail.push(stamped);
    if (this.tail.length > 200) this.tail.shift();
    if (!this.toDisk) return;
    const data = stamped + "\n";
    if (this.size + data.length > MAX_BYTES) this.rotate();
    appendFileSync(this.path, data);
    this.size += Buffer.byteLength(data);
  }

  private rotate() {
    rmSync(`${this.path}.${KEEP}`, { force: true });
    for (let i = KEEP - 1; i >= 1; i--) {
      try { renameSync(`${this.path}.${i}`, `${this.path}.${i + 1}`); } catch { /* missing */ }
    }
    try { renameSync(this.path, `${this.path}.1`); } catch { /* missing */ }
    this.size = 0;
  }
}
