import { utf8 } from "../../src/core/bytes";
import type { StateStore, VaultIO } from "../../src/core/vault";

/** In-memory vault with an optional case-insensitive mode (like a default macOS disk). */
export class FakeVault implements VaultIO {
  files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  private clock = 1;
  /** Hooks for injecting edits or failures. */
  beforeWrite?: (path: string) => void | Promise<void>;
  beforeRead?: (path: string) => void | Promise<void>;
  failRead = new Set<string>();

  constructor(readonly caseInsensitive = false) {}

  private find(path: string): string | undefined {
    if (this.files.has(path)) return path;
    if (!this.caseInsensitive) return undefined;
    const lower = path.toLowerCase();
    for (const k of this.files.keys()) if (k.toLowerCase() === lower) return k;
    return undefined;
  }

  set(path: string, content: string | Uint8Array): void {
    const existing = this.find(path);
    this.files.set(existing ?? path, { bytes: typeof content === "string" ? utf8(content) : content, mtime: this.clock++ });
  }

  remove(path: string): void {
    const existing = this.find(path);
    if (existing) this.files.delete(existing);
  }

  text(path: string): string | undefined {
    const k = this.find(path);
    return k ? new TextDecoder().decode(this.files.get(k)!.bytes) : undefined;
  }

  snapshot(filter: (p: string) => boolean = () => true): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [p, f] of [...this.files].sort(([a], [b]) => (a < b ? -1 : 1))) if (filter(p)) out[p] = new TextDecoder().decode(f.bytes);
    return out;
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()];
  }

  async stat(path: string) {
    const k = this.find(path);
    if (!k) return null;
    const f = this.files.get(k)!;
    return { size: f.bytes.length, mtime: f.mtime };
  }

  async read(path: string): Promise<Uint8Array> {
    if (this.beforeRead) await this.beforeRead(path);
    const k = this.find(path);
    if (!k || this.failRead.has(path)) throw new Error(`ENOENT or unreadable: ${path}`);
    return new Uint8Array(this.files.get(k)!.bytes);
  }

  async write(path: string, bytes: Uint8Array, expectedCurrent: Uint8Array | null): Promise<void> {
    if (this.beforeWrite) await this.beforeWrite(path);
    // Atomic check like Vault.process: refuse if the file changed since the engine looked
    const k = this.find(path);
    const now = k ? this.files.get(k)!.bytes : null;
    const same = now === null || expectedCurrent === null ? now === expectedCurrent : Buffer.from(now).equals(Buffer.from(expectedCurrent));
    if (!same) throw new Error("changed during write");
    this.set(path, new Uint8Array(bytes));
  }

  async trash(path: string): Promise<void> {
    const k = this.find(path);
    if (!k) return;
    const f = this.files.get(k)!;
    this.files.delete(k);
    this.files.set(`.trash/${k}`, f);
  }
}

export class MemoryStore implements StateStore {
  data = new Map<string, string>();
  async load(key: string) {
    return this.data.get(key) ?? null;
  }
  async save(key: string, text: string) {
    this.data.set(key, text);
  }
}
