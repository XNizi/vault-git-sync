import { type App, type DataAdapter, MarkdownView, TFile, normalizePath as obsidianNormalize, requestUrl } from "obsidian";
import { bytesEqual, toArrayBuffer } from "../core/bytes";
import { FOLDER_PLACEHOLDER } from "../core/ignore";
import { decodeText } from "../core/merge";
import { NetworkError } from "../core/errors";
import type { HttpClient, HttpRequest, HttpResponse } from "../core/http";
import type { StateStore, VaultIO } from "../core/vault";

/** HttpClient over Obsidian's requestUrl (no CORS issues on mobile). */
export class ObsidianHttp implements HttpClient {
  async request(req: HttpRequest): Promise<HttpResponse> {
    try {
      const res = await requestUrl({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body,
        throw: false,
      });
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = String(v);
      if (req.binary && res.status === 200) {
        return { status: res.status, headers, text: "", bytes: new Uint8Array(res.arrayBuffer) };
      }
      let text = "";
      try {
        text = res.text;
      } catch {
        text = "";
      }
      return { status: res.status, headers, text };
    } catch (e) {
      throw new NetworkError(e instanceof Error ? e.message : String(e));
    }
  }
}

/**
 * VaultIO over Obsidian. Files Obsidian indexes are written through the Vault API
 * (so open editors and the metadata cache update properly); config files and
 * dot-folders go through the adapter.
 */
export class ObsidianVaultIO implements VaultIO {
  constructor(private readonly app: App) {}

  private get adapter(): DataAdapter {
    return this.app.vault.adapter;
  }

  async listFiles(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      const listing = await this.adapter.list(dir);
      out.push(...listing.files);
      for (const folder of listing.folders) await walk(folder);
    };
    await walk(""); // vault root, as other mobile-compatible plugins do
    return out.map((p) => p.replace(/^\/+/, ""));
  }

  async stat(path: string) {
    const st = await this.adapter.stat(path);
    if (!st || st.type !== "file") return null;
    return { size: st.size, mtime: st.mtime };
  }

  async read(path: string): Promise<Uint8Array> {
    // Vault API for indexed files (cached, serialized); the adapter only for
    // config and hidden files, which the Vault API cannot see.
    const file = this.app.vault.getFileByPath(obsidianNormalize(path));
    if (file) return new Uint8Array(await this.app.vault.readBinary(file));
    return new Uint8Array(await this.adapter.readBinary(path));
  }

  async write(path: string, bytes: Uint8Array, expectedCurrent: Uint8Array | null): Promise<void> {
    const changed = () => new Error("changed during write, not overwritten");
    const file = this.app.vault.getFileByPath(obsidianNormalize(path));
    const newText = decodeText(bytes);
    const expectedText = expectedCurrent ? decodeText(expectedCurrent) : null;

    if (file) {
      if (expectedCurrent === null) throw changed();
      // The note is open in an editor: compare with the editor buffer (it may hold
      // keystrokes not yet saved) and change it through the Editor API, keeping the cursor.
      const view = this.openEditorFor(file);
      // The editor works with LF line endings; CRLF files go through Vault.process
      // so their bytes are kept exactly.
      const plainLf = newText !== null && expectedText !== null && !newText.includes("\r") && !expectedText.includes("\r");
      if (view && plainLf) {
        const editor = view.editor;
        if (editor.getValue() !== expectedText) throw changed();
        const cursor = editor.getCursor();
        editor.setValue(newText as string);
        const line = Math.min(cursor.line, editor.lineCount() - 1);
        editor.setCursor({ line, ch: Math.min(cursor.ch, editor.getLine(line).length) });
        // The editor saves to disk with a delay; save now so the engine's
        // read-back check sees the new content.
        await view.save();
        return;
      }
      if (newText !== null && expectedText !== null) {
        // Background note: Vault.process is atomic, the check and the write cannot interleave
        await this.app.vault.process(file, (data) => {
          if (data !== expectedText) throw changed();
          return newText;
        });
        return;
      }
      const now = new Uint8Array(await this.app.vault.readBinary(file));
      if (!bytesEqual(now, expectedCurrent)) throw changed();
      await this.app.vault.modifyBinary(file, toArrayBuffer(bytes));
      return;
    }

    const exists = await this.adapter.exists(path);
    if (exists) {
      if (expectedCurrent === null) throw changed();
      const now = new Uint8Array(await this.adapter.readBinary(path));
      if (!bytesEqual(now, expectedCurrent)) throw changed();
      await this.adapter.writeBinary(path, toArrayBuffer(bytes));
      return;
    }
    if (expectedCurrent !== null) throw changed();
    await this.ensureParent(path);
    // New regular files go through the Vault API so Obsidian indexes them right away
    // (on mobile there is no file watcher). Config and dot-folders use the adapter.
    const hidden = path.split("/").some((seg) => seg.startsWith("."));
    if (hidden) await this.adapter.writeBinary(path, toArrayBuffer(bytes));
    else await this.app.vault.createBinary(obsidianNormalize(path), toArrayBuffer(bytes));
  }

  private openEditorFor(file: TFile): MarkdownView | null {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === file.path) return view;
    }
    return null;
  }

  async trash(path: string): Promise<void> {
    const name = path.split("/").pop();
    if (name === FOLDER_PLACEHOLDER) {
      await this.adapter.remove(path); // empty marker, nothing to keep in the trash
    } else {
      const existing = this.app.vault.getFileByPath(obsidianNormalize(path));
      if (existing) await this.app.vault.trash(existing, false);
      else await this.adapter.trashLocal(path);
    }
    await this.pruneEmptyParents(path);
  }

  /**
   * After a deletion that came from another device, remove folders it left empty,
   * so a folder deleted elsewhere disappears here too. Only parents of the deleted
   * file are touched, never folders the user created empty.
   */
  private async pruneEmptyParents(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    while (parts.length > 0) {
      const dir = parts.join("/");
      if (dir.split("/").some((seg) => seg.startsWith("."))) return;
      if (!(await this.adapter.exists(dir))) {
        parts.pop();
        continue;
      }
      const listing = await this.adapter.list(dir);
      if (listing.files.length > 0 || listing.folders.length > 0) return;
      const folder = this.app.vault.getFolderByPath(obsidianNormalize(dir));
      if (folder) await this.app.vault.delete(folder, false);
      else await this.adapter.rmdir(dir, false);
      parts.pop();
    }
  }

  /** Add a placeholder to every empty, visible folder so Git keeps it. Returns how many were added. */
  async ensureFolderPlaceholders(isIgnored: (path: string) => boolean): Promise<number> {
    let added = 0;
    const walk = async (dir: string) => {
      const listing = await this.adapter.list(dir);
      for (const folder of listing.folders) {
        const clean = folder.replace(/^\/+/, "");
        if (clean.split("/").some((seg) => seg.startsWith("."))) continue;
        if (isIgnored(`${clean}/${FOLDER_PLACEHOLDER}`)) continue;
        const inner = await this.adapter.list(clean);
        if (inner.files.length === 0 && inner.folders.length === 0) {
          await this.adapter.write(`${clean}/${FOLDER_PLACEHOLDER}`, "");
          added++;
        } else {
          await walk(clean);
        }
      }
    };
    await walk("");
    return added;
  }

  private async ensureParent(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (await this.adapter.exists(current)) continue;
      const hidden = current.split("/").some((seg) => seg.startsWith("."));
      if (hidden) await this.adapter.mkdir(current);
      else await this.app.vault.createFolder(obsidianNormalize(current));
    }
  }
}

/** Sync state files inside our plugin folder (hard-excluded from sync). */
export class PluginFolderStore implements StateStore {
  constructor(
    private readonly adapter: DataAdapter,
    private readonly dir: string,
  ) {}

  private path(key: string) {
    return `${this.dir}/state/${key}.json`;
  }

  async load(key: string): Promise<string | null> {
    const p = this.path(key);
    return (await this.adapter.exists(p)) ? this.adapter.read(p) : null;
  }

  async save(key: string, text: string): Promise<void> {
    const folder = `${this.dir}/state`;
    if (!(await this.adapter.exists(folder))) await this.adapter.mkdir(folder);
    await this.adapter.write(this.path(key), text);
  }
}
