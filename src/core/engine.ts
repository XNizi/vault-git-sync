import { bytesEqual, utf8 } from "./bytes";
import { ApiError, IntegrityError, NonFastForwardError, errorMessage, isFatalError } from "./errors";
import type { GitHubApi, NewTreeEntry, TreeEntry } from "./github";
import { gitBlobSha } from "./hash";
import type { IgnoreMatcher } from "./ignore";
import { runLimited } from "./limit";
import { decodeText, merge3 } from "./merge";
import { foldKey, normalizePath, splitExt } from "./paths";
import { type SyncState, parseState, serializeState, stateStorageKey } from "./state";
import type { StateStore, VaultIO } from "./vault";

export const MAX_FILE_BYTES = 100 * 1024 * 1024; // GitHub rejects larger blobs
export const MOBILE_MAX_FILE_BYTES = 20 * 1024 * 1024; // requestUrl on iOS struggles above this
export const INLINE_TEXT_MAX_BYTES = 1024 * 1024; // text up to this size goes inline in the tree request
const TREE_CHUNK_BYTES = 4 * 1024 * 1024;
export const REPO_MARKER = ".vault-git-sync";

export interface EngineOptions {
  api: GitHubApi;
  vault: VaultIO;
  store: StateStore;
  matcher: IgnoreMatcher;
  /** Device label for commit messages, e.g. "phone" or "laptop". */
  device: string;
  /** Word used in conflict copy names, e.g. "conflict" (default) or a translation. */
  conflictLabel?: string;
  /** Obsidian config folder, usually ".obsidian". */
  configDir: string;
  /** Where local backups go (inside our excluded plugin folder). */
  backupDir: string;
  now?: () => Date;
  concurrency?: number;
  /** Mass-delete brake: hold deletions when count > maxCount AND share > maxRatio. */
  deleteBrake?: { maxCount: number; maxRatio: number };
  /** Asked when the brake triggers. Without it (or on false) deletions are held back. */
  confirmDeletes?: (paths: { local: string[]; remote: string[] }) => Promise<boolean>;
  /** Treat everything as unknown history: no deletions, differences become conflict copies. */
  repair?: boolean;
  maxAttempts?: number;
  /** Largest file we sync (default 100 MB; use MOBILE_MAX_FILE_BYTES on phones). */
  maxFileBytes?: number;
  /**
   * GitHub allows ~80 write requests per minute and 500 per hour per user. A sync
   * stops uploading after this many writes and continues next time.
   */
  maxWriteRequests?: number;
  log?: (message: string) => void;
  /** Test hook: called between phases. */
  onPhase?: (phase: "planned" | "local-written" | "committed") => Promise<void> | void;
}

export interface SyncReport {
  upToDate: boolean;
  pulled: string[];
  pushed: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  merged: string[];
  conflictCopies: string[];
  heldDeletes: { local: string[]; remote: string[] };
  skipped: Array<{ path: string; reason: string }>;
  errors: Array<{ path: string; error: string }>;
  warnings: string[];
  commit: string | null;
  repairMode: boolean;
  attempts: number;
  /** Write (content-creating) requests made, for the caller's rate budget. */
  writeRequests: number;
  /** Uploads postponed to the next sync because of the write budget. */
  deferred: string[];
}

interface LocalFile {
  key: string;
  path: string; // actual local path
  sha: string;
  size: number;
}

interface RemoteFile {
  key: string;
  path: string; // actual remote path
  sha: string;
  mode: string;
  size: number | null;
}

type Action =
  | { kind: "pull"; key: string; remoteSha: string; expectLocal: string | null }
  | { kind: "push"; key: string }
  | { kind: "deleteLocal"; key: string; expectLocal: string }
  | { kind: "deleteRemote"; key: string }
  | { kind: "record"; key: string; sha: string }
  | { kind: "forget"; key: string }
  | { kind: "merge"; key: string; base: string; local: string; remote: string }
  | { kind: "conflict"; key: string; local: string; remote: string }
  | { kind: "takeRemoteConfig"; key: string; local: string; remote: string };

/**
 * Checksums are Git's SHA-1 blob ids. A repository created with SHA-256 object
 * ids would never match, so we stop with a clear message instead.
 */
export class UnsupportedRepoError extends Error {
  constructor() {
    super("This repository uses SHA-256 object IDs. Vault Git Sync needs a repository created with SHA-1 (GitHub's default).");
    this.name = "UnsupportedRepoError";
  }
}

function assertSha1Repo(commitSha: string): void {
  if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new UnsupportedRepoError();
}

function newReport(): SyncReport {
  return {
    upToDate: false,
    pulled: [],
    pushed: [],
    deletedLocal: [],
    deletedRemote: [],
    merged: [],
    conflictCopies: [],
    heldDeletes: { local: [], remote: [] },
    skipped: [],
    errors: [],
    warnings: [],
    commit: null,
    repairMode: false,
    attempts: 0,
    writeRequests: 0,
    deferred: [],
  };
}

/**
 * One sync = snapshot → decide → local writes → one commit → local deletes → state.
 * Rules (see design doc section 5): never overwrite or delete without a base,
 * edits beat deletions, every transfer verified by git blob sha, the branch is
 * moved without force, and a concurrent push restarts the whole sync.
 */
export class SyncEngine {
  private readonly now: () => Date;
  private readonly concurrency: number;
  private readonly brake: { maxCount: number; maxRatio: number };
  private readonly stateKey: string;
  private lastSavedText: string | null = null;
  private readonly log: (m: string) => void;

  constructor(private readonly o: EngineOptions) {
    this.now = o.now ?? (() => new Date());
    this.concurrency = o.concurrency ?? 4;
    this.brake = o.deleteBrake ?? { maxCount: 10, maxRatio: 0.2 };
    this.stateKey = stateStorageKey(o.api.repoKey);
    this.log = o.log ?? (() => {});
  }

  /**
   * @param opts.pushLocalChanges false = pull remote changes but keep plain local
   *   edits and deletions for a later sync (used to space out commits because of
   *   GitHub's write limits). Merges and conflicts are still resolved.
   */
  async sync(opts: { pushLocalChanges?: boolean } = {}): Promise<SyncReport> {
    const max = this.o.maxAttempts ?? 3;
    for (let attempt = 1; ; attempt++) {
      try {
        const report = await this.syncOnce(opts.pushLocalChanges ?? true);
        report.attempts = attempt;
        return report;
      } catch (e) {
        if (e instanceof NonFastForwardError && attempt < max) {
          this.log(`Branch moved during sync, retrying (${attempt}/${max})`);
          // Small jitter so two devices retrying together do not collide again
          await new Promise((r) => setTimeout(r, 50 + Math.floor(Math.random() * 200 * attempt)));
          continue;
        }
        throw e;
      }
    }
  }

  // ---------- state ----------

  private async loadState(): Promise<{ state: SyncState; corrupt: boolean }> {
    const text = await this.o.store.load(this.stateKey);
    const parsed = await parseState(text, this.o.api.repoKey);
    if (!parsed.corrupt) {
      this.lastSavedText = text;
      return parsed;
    }
    // Damaged current copy: fall back to the previous copy before repair mode
    const prevText = await this.o.store.load(`${this.stateKey}.prev`);
    const prev = await parseState(prevText, this.o.api.repoKey);
    if (prevText !== null && !prev.corrupt) {
      this.log("State file damaged, using previous copy");
      this.lastSavedText = prevText;
      return prev;
    }
    return parsed;
  }

  private async saveState(state: SyncState): Promise<void> {
    const text = await serializeState(state);
    if (text === this.lastSavedText) return;
    if (this.lastSavedText !== null) await this.o.store.save(`${this.stateKey}.prev`, this.lastSavedText);
    await this.o.store.save(this.stateKey, text);
    this.lastSavedText = text;
  }

  // ---------- scanning ----------

  private async hashLocal(path: string, state: SyncState, useCache: boolean): Promise<LocalFile | null> {
    const st = await this.o.vault.stat(path);
    if (!st) return null;
    // Never read a file we will not sync anyway (a big video would exhaust phone memory)
    if (st.size > (this.o.maxFileBytes ?? MAX_FILE_BYTES)) return { key: normalizePath(path), path, sha: "", size: st.size };
    const cached = state.hashCache[path];
    if (useCache && cached && cached.size === st.size && cached.mtime === st.mtime) {
      return { key: normalizePath(path), path, sha: cached.sha, size: st.size };
    }
    const bytes = await this.o.vault.read(path);
    const sha = await gitBlobSha(bytes);
    state.hashCache[path] = { size: st.size, mtime: st.mtime, sha };
    return { key: normalizePath(path), path, sha, size: bytes.length };
  }

  /** Fresh hash of a local path right now (no cache). Null when missing. */
  private async currentLocalSha(path: string): Promise<string | null> {
    const st = await this.o.vault.stat(path);
    if (!st) return null;
    return gitBlobSha(await this.o.vault.read(path));
  }

  // ---------- main ----------

  private async syncOnce(pushLocalChanges: boolean): Promise<SyncReport> {
    const report = newReport();
    const { state, corrupt } = await this.loadState();
    let repair = !!this.o.repair || corrupt;
    const matcher = this.o.matcher;

    // 1. Local scan (full listing + hash cache keyed by size/mtime)
    const local = new Map<string, LocalFile>();
    const unreadable = new Set<string>();
    const seenPaths = new Set<string>();
    for (const path of await this.o.vault.listFiles()) {
      const key = normalizePath(path);
      if (matcher(key)) continue;
      seenPaths.add(path);
      try {
        const lf = await this.hashLocal(path, state, true);
        if (!lf) {
          // Listed but cannot be stat'ed right now (being written, permissions):
          // skip this round. Treating it as missing would delete it remotely.
          unreadable.add(key);
          report.skipped.push({ path: key, reason: "listed but not readable right now" });
          continue;
        }
        if (local.has(key)) {
          unreadable.add(key);
          report.skipped.push({ path: key, reason: "two local files with the same normalized name" });
          continue;
        }
        const maxBytes = this.o.maxFileBytes ?? MAX_FILE_BYTES;
        if (lf.size > maxBytes) {
          unreadable.add(key);
          report.skipped.push({ path: key, reason: `file larger than ${Math.round(maxBytes / 1048576)} MB` });
          continue;
        }
        if (lf.size > maxBytes / 2) report.warnings.push(`Large file (${Math.round(lf.size / 1048576)} MB): ${key}`);
        local.set(key, lf);
      } catch (e) {
        // Unreadable is "skip this round", never "missing"
        unreadable.add(key);
        report.skipped.push({ path: key, reason: `unreadable: ${errorMessage(e)}` });
      }
    }
    for (const p of Object.keys(state.hashCache)) if (!seenPaths.has(p)) delete state.hashCache[p];

    // 2. Remote snapshot (head; tree only when something may have changed)
    const headState = await this.o.api.getHead();
    if (headState.kind === "missing-branch") throw new Error("The configured branch does not exist in the repository");
    const head = headState.kind === "ok" ? headState.sha : null;
    if (head !== null) assertSha1Repo(head);
    const localUnchanged =
      local.size === Object.keys(state.files).filter((k) => !matcher(k)).length &&
      [...local.values()].every((l) => state.files[l.key] === l.sha);
    if (!repair && head !== null && head === state.syncedCommit && localUnchanged && unreadable.size === 0) {
      await this.saveState(state);
      report.upToDate = true;
      return report;
    }

    let treeSha: string | null = null;
    const remote = new Map<string, RemoteFile>();
    if (head !== null) {
      const commit = await this.o.api.getCommit(head);
      treeSha = commit.treeSha;
      if (state.syncedCommit && state.syncedCommit !== head && !repair) {
        const rel = await this.o.api.compare(state.syncedCommit, head);
        if (rel === "behind") {
          // The head we read is older than what we already synced: a stale cached
          // read, not a reset. Do nothing this round.
          report.warnings.push("Remote looked older than the last sync (stale read); skipped this round");
          await this.saveState(state);
          return report;
        }
        if (rel !== "ahead" && rel !== "identical") {
          this.log(`Remote history was rewritten (${rel ?? "base missing"}), using repair mode`);
          repair = true;
        }
      }
      for (const entry of await this.o.api.getTree(treeSha)) {
        if (entry.type !== "blob" || entry.mode === "120000") continue; // folders, submodules, symlinks
        const key = normalizePath(entry.path);
        if (matcher(key)) continue;
        if (remote.has(key)) {
          unreadable.add(key);
          report.skipped.push({ path: key, reason: "two remote files with the same normalized name" });
          continue;
        }
        const maxBytes = this.o.maxFileBytes ?? MAX_FILE_BYTES;
        if (typeof entry.size === "number" && entry.size > maxBytes) {
          unreadable.add(key);
          report.skipped.push({ path: key, reason: `remote file larger than ${Math.round(maxBytes / 1048576)} MB` });
          continue;
        }
        remote.set(key, { key, path: entry.path, sha: entry.sha, mode: entry.mode, size: typeof entry.size === "number" ? entry.size : null });
      }
    }
    report.repairMode = repair;

    // Case-insensitive collisions among existing files: skipped on every device alike
    const folds = new Map<string, Set<string>>();
    for (const k of [...local.keys(), ...remote.keys()]) {
      const f = foldKey(k);
      if (!folds.has(f)) folds.set(f, new Set());
      folds.get(f)!.add(k);
    }
    for (const group of folds.values()) {
      if (group.size > 1) {
        for (const k of group) {
          unreadable.add(k);
          report.skipped.push({ path: k, reason: `name differs only by letter case from ${[...group].filter((g) => g !== k).join(", ")}` });
        }
      }
    }

    // 3. Decide
    const actions = this.plan(state, local, remote, unreadable, repair);
    for (const a of actions) {
      if (a.kind === "record" || a.kind === "forget") continue;
      this.log(`plan ${a.kind} ${a.key} B=${state.files[a.key]?.slice(0, 7)} L=${local.get(a.key)?.sha.slice(0, 7)} R=${remote.get(a.key)?.sha.slice(0, 7)} head=${head?.slice(0, 7)}`);
    }
    await this.o.onPhase?.("planned");

    // Mass-delete brake (renames, i.e. a deleted sha reappearing elsewhere, do not count)
    const deleteLocal = actions.filter((a) => a.kind === "deleteLocal").map((a) => a.key);
    const deleteRemote = actions.filter((a) => a.kind === "deleteRemote").map((a) => a.key);
    const appearing = new Set<string>();
    for (const a of actions) {
      if (a.kind === "pull") appearing.add(a.remoteSha);
      if (a.kind === "push") appearing.add(local.get(a.key)!.sha);
    }
    const realDeletes = [
      ...deleteLocal.filter((k) => !appearing.has(state.files[k])),
      ...deleteRemote.filter((k) => !appearing.has(state.files[k])),
    ].length;
    const total = Math.max(local.size, remote.size, 1);
    let allowDeletes = true;
    if (realDeletes > this.brake.maxCount && realDeletes / total > this.brake.maxRatio) {
      allowDeletes = this.o.confirmDeletes ? await this.o.confirmDeletes({ local: deleteLocal, remote: deleteRemote }) : false;
      if (!allowDeletes) report.heldDeletes = { local: deleteLocal, remote: deleteRemote };
    }

    // 4. Local writes (pulls, merges, conflict copies) with checks
    const newFiles: Record<string, string> = { ...state.files };
    let clean = true;
    const uploads = new Map<string, { bytes?: Uint8Array; sha: string; mode?: string }>(); // key -> content
    const taken = new Set<string>([...local.keys(), ...remote.keys()]);
    // Content that will still exist on GitHub after this sync, by name. Files this
    // sync deletes do not count: a copy that is being deleted (or was renamed away)
    // cannot stand in for a new conflict copy.
    const deletedNow = new Set(actions.filter((a) => a.kind === "deleteLocal" || a.kind === "deleteRemote").map((a) => a.key));
    const contentIndex = new Map<string, string[]>();
    const addIndex = (key: string, sha: string) => {
      if (deletedNow.has(key)) return;
      if (!contentIndex.has(key)) contentIndex.set(key, []);
      contentIndex.get(key)!.push(sha);
    };
    for (const r of remote.values()) addIndex(r.key, r.sha);
    for (const a of actions) if (a.kind === "push") addIndex(a.key, local.get(a.key)!.sha);
    const fail = (key: string, e: unknown) => {
      clean = false;
      report.errors.push({ path: key, error: errorMessage(e) });
    };

    const tasks: Array<() => Promise<void>> = [];
    for (const a of actions) {
      switch (a.kind) {
        case "record":
          newFiles[a.key] = a.sha;
          break;
        case "forget":
          delete newFiles[a.key];
          break;
        case "push": {
          const lf = local.get(a.key)!;
          if (!pushLocalChanges) {
            report.deferred.push(a.key);
            clean = false;
            break;
          }
          uploads.set(a.key, { sha: lf.sha });
          break;
        }
        case "pull":
          tasks.push(async () => {
            await this.writeVerified(a.key, local.get(a.key)?.path ?? a.key, a.remoteSha, a.expectLocal);
            newFiles[a.key] = a.remoteSha;
            report.pulled.push(a.key);
          });
          break;
        case "takeRemoteConfig":
          // First sync of a settings file: keep remote, back up local (never synced)
          tasks.push(async () => {
            const lf = local.get(a.key)!;
            const bytes = await this.o.vault.read(lf.path);
            if ((await gitBlobSha(bytes)) !== a.local) throw new Error("changed during sync");
            await this.o.vault.write(`${this.o.backupDir}/${this.stamp()}/${a.key}`, bytes, null);
            await this.writeVerified(a.key, lf.path, a.remote, a.local);
            newFiles[a.key] = a.remote;
            report.pulled.push(a.key);
          });
          break;
        case "merge":
        case "conflict": {
          const copyKey = this.conflictCopyKey(a.key, a.remote, contentIndex, taken);
          if (copyKey) taken.add(copyKey);
          tasks.push(async () => {
            const lf = local.get(a.key)!;
            if (a.kind === "merge") {
              const merged = await this.tryMerge(a.key, lf.path, a.base, a.local, a.remote);
              if (merged) {
                const msha = await gitBlobSha(merged);
                await this.writeBytesVerified(lf.path, merged, msha, a.local);
                if (msha === a.remote) {
                  newFiles[a.key] = a.remote; // remote already contained our changes
                } else {
                  uploads.set(a.key, { bytes: merged, sha: msha });
                }
                report.merged.push(a.key);
                return;
              }
            }
            // Keep both: local stays in place, remote version goes next to it.
            // Idempotent: an existing copy with the same content is reused.
            if (copyKey === null) {
              uploads.set(a.key, { sha: a.local });
              return;
            }
            await this.writeVerified(copyKey, copyKey, a.remote, null);
            uploads.set(a.key, { sha: a.local });
            uploads.set(copyKey, { sha: a.remote });
            report.conflictCopies.push(copyKey);
          });
          break;
        }
        default:
          break;
      }
    }
    const results = await runLimited(tasks, this.concurrency);
    const fatal = results.find((r) => !r.ok && isFatalError(r.error));
    results.forEach((r, i) => {
      if (!r.ok) fail(this.taskKey(actions, tasks, i), r.error);
    });
    state.files = newFiles;
    await this.saveState(state);
    if (fatal && !fatal.ok) throw fatal.error;
    await this.o.onPhase?.("local-written");

    // 5. One commit with all uploads and remote deletions
    const remoteDeletes =
      allowDeletes && pushLocalChanges ? actions.filter((a) => a.kind === "deleteRemote").map((a) => a.key) : [];
    if (!pushLocalChanges) {
      for (const a of actions) {
        if (a.kind !== "deleteRemote") continue;
        report.deferred.push(a.key);
        clean = false;
      }
    }
    let commitSha: string | null = null;
    let baseHead = head;
    let baseTree = treeSha;
    const budget = this.o.maxWriteRequests ?? 40;
    const pending = [...uploads].filter(([key, up]) => remote.get(key)?.sha !== up.sha);
    // Uploads already identical on the remote just record their base
    for (const [key, up] of uploads) if (remote.get(key)?.sha === up.sha) state.files[key] = up.sha;

    if (pending.length > 0 || remoteDeletes.length > 0) {
      if (baseHead === null) {
        baseHead = await this.o.api.initializeEmptyRepo(REPO_MARKER, utf8("This repository is synced by Vault Git Sync.\n"));
        assertSha1Repo(baseHead);
        report.writeRequests++;
        baseTree = (await this.o.api.getCommit(baseHead)).treeSha;
      }
      const entries: Array<NewTreeEntry & { key: string; expect: string | null; size: number }> = [];
      // Reserve writes for tree chunks + commit + ref
      let writesLeft = budget - report.writeRequests - 3;
      for (const [key, up] of pending) {
        const r = remote.get(key);
        const path = r?.path ?? key;
        const mode = r?.mode === "100755" ? "100755" : "100644";
        try {
          let bytes = up.bytes ?? null;
          if (!bytes && local.has(key) && local.get(key)!.sha === up.sha) bytes = await this.readExpected(local.get(key)!.path, up.sha);
          if (!bytes && up.bytes === undefined && !local.has(key)) {
            // Conflict copy of the remote version: the blob already exists on GitHub
            entries.push({ key, path, sha: up.sha, mode, expect: up.sha, size: 0 });
            continue;
          }
          if (!bytes) throw new Error("file disappeared during sync");
          const text = bytes.length <= INLINE_TEXT_MAX_BYTES ? decodeText(bytes) : null;
          if (text !== null) {
            entries.push({ key, path, content: text, mode, expect: up.sha, size: bytes.length });
          } else {
            if (writesLeft <= 0) {
              report.deferred.push(key);
              clean = false;
              continue;
            }
            const created = await this.o.api.createBlob(bytes);
            report.writeRequests++;
            writesLeft--;
            if (created !== up.sha) throw new IntegrityError(`Uploaded blob checksum mismatch for ${key}`);
            entries.push({ key, path, sha: created, mode, expect: up.sha, size: 0 });
          }
        } catch (e) {
          if (isFatalError(e)) throw e;
          fail(key, e);
        }
      }
      for (const key of remoteDeletes) entries.push({ key, path: remote.get(key)!.path, sha: null, expect: null, size: 0 });

      if (entries.length > 0) {
        // Inline text is sent in chunks so one request never gets too large
        let tree = baseTree;
        let chunk: typeof entries = [];
        let chunkBytes = 0;
        const flush = async () => {
          if (chunk.length === 0) return;
          tree = await this.o.api.createTree(tree, chunk.map(({ path, sha, content, mode }) => ({ path, sha, content, mode })));
          report.writeRequests++;
          chunk = [];
          chunkBytes = 0;
        };
        for (const e of entries) {
          if (chunk.length > 0 && chunkBytes + e.size > TREE_CHUNK_BYTES) await flush();
          chunk.push(e);
          chunkBytes += e.size;
        }
        await flush();

        if (tree !== baseTree && tree !== null) {
          commitSha = await this.o.api.createCommit(
            this.commitMessage(entries.filter((e) => e.expect !== null).map((e) => e.key), remoteDeletes),
            tree,
            [baseHead],
          );
          report.writeRequests++;
          await this.o.api.updateRef(commitSha, baseHead); // NonFastForwardError -> whole sync restarts
          report.writeRequests++;
          report.commit = commitSha;
        }
        // Verify: the resulting tree must hold exactly the expected checksums.
        // This is also the upload check for inline text.
        const after = new Map(
          (await this.o.api.getTree(tree as string)).filter((t) => t.type === "blob").map((t) => [t.path, t.sha] as const),
        );
        for (const e of entries) {
          const got = after.get(e.path);
          const ok = e.expect === null ? got === undefined : got === e.expect;
          if (!ok) {
            fail(e.key, new IntegrityError("remote content after commit does not match the local checksum"));
            continue;
          }
          if (e.expect === null) {
            delete state.files[e.key];
            report.deletedRemote.push(e.key);
          } else {
            state.files[e.key] = e.expect;
            report.pushed.push(e.key);
          }
        }
      }
      await this.saveState(state);
      await this.o.onPhase?.("committed");
    }

    // 6. Local deletions (after the commit; re-checked right before)
    if (allowDeletes) {
      for (const a of actions) {
        if (a.kind !== "deleteLocal") continue;
        const lf = local.get(a.key)!;
        try {
          const now = await this.currentLocalSha(lf.path);
          if (now === null) {
            delete state.files[a.key];
            continue;
          }
          if (now !== a.expectLocal) {
            clean = false;
            report.skipped.push({ path: a.key, reason: "changed during sync, not deleted" });
            continue;
          }
          await this.o.vault.trash(lf.path);
          delete state.hashCache[lf.path];
          delete state.files[a.key];
          report.deletedLocal.push(a.key);
        } catch (e) {
          if (isFatalError(e)) throw e;
          fail(a.key, e);
        }
      }
    } else if (report.heldDeletes.local.length || report.heldDeletes.remote.length) {
      clean = false;
    }

    // 7. Mark fully reconciled only when nothing was skipped or failed
    if (unreadable.size > 0 || report.skipped.length > 0) clean = false;
    state.syncedCommit = clean ? (commitSha ?? baseHead) : null;
    await this.saveState(state);
    return report;
  }

  // ---------- decisions (design doc 5.3) ----------

  private plan(
    state: SyncState,
    local: Map<string, LocalFile>,
    remote: Map<string, RemoteFile>,
    skip: Set<string>,
    repair: boolean,
  ): Action[] {
    const keys = new Set<string>([...Object.keys(state.files), ...local.keys(), ...remote.keys()]);
    const actions: Action[] = [];
    for (const key of [...keys].sort()) {
      // Out of scope (ignored, unreadable, too large, colliding): no action, base kept
      if (skip.has(key) || this.o.matcher(key)) continue;
      const B = repair ? undefined : state.files[key];
      const L = local.get(key)?.sha;
      const R = remote.get(key)?.sha;

      if (B === undefined) {
        if (L && !R) actions.push({ kind: "push", key });
        else if (!L && R) actions.push({ kind: "pull", key, remoteSha: R, expectLocal: null });
        else if (L && R) {
          if (L === R) actions.push({ kind: "record", key, sha: L });
          else if (local.get(key)!.size === 0) actions.push({ kind: "pull", key, remoteSha: R, expectLocal: L });
          else if (remote.get(key)!.size === 0) actions.push({ kind: "push", key });
          else if (this.isConfigPath(key)) actions.push({ kind: "takeRemoteConfig", key, local: L, remote: R });
          else actions.push({ kind: "conflict", key, local: L, remote: R });
        } else if (!repair) actions.push({ kind: "forget", key });
        continue;
      }

      if (L && R) {
        if (L === B && R === B) continue;
        if (L !== B && R === B) actions.push({ kind: "push", key });
        else if (L === B && R !== B) actions.push({ kind: "pull", key, remoteSha: R, expectLocal: L });
        else if (L === R) actions.push({ kind: "record", key, sha: L });
        else actions.push({ kind: "merge", key, base: B, local: L, remote: R });
      } else if (!L && R) {
        if (R === B) actions.push({ kind: "deleteRemote", key });
        else actions.push({ kind: "pull", key, remoteSha: R, expectLocal: null }); // edit beats deletion
      } else if (L && !R) {
        if (L === B) actions.push({ kind: "deleteLocal", key, expectLocal: L });
        else actions.push({ kind: "push", key }); // edit beats deletion
      } else {
        actions.push({ kind: "forget", key });
      }
    }
    return actions;
  }

  private isConfigPath(key: string): boolean {
    return key.startsWith(`${this.o.configDir}/`);
  }

  // ---------- helpers ----------

  private taskKey(actions: Action[], _tasks: unknown[], index: number): string {
    const withTasks = actions.filter((a) => a.kind === "pull" || a.kind === "merge" || a.kind === "conflict" || a.kind === "takeRemoteConfig");
    return withTasks[index]?.key ?? "?";
  }

  /** Download a blob, verify its checksum, re-check the local file, write and verify again. */
  private async writeVerified(key: string, path: string, remoteSha: string, expectLocal: string | null): Promise<void> {
    const bytes = await this.o.api.getBlob(remoteSha);
    if ((await gitBlobSha(bytes)) !== remoteSha) throw new IntegrityError(`Downloaded content checksum mismatch for ${key}`);
    await this.writeBytesVerified(path, bytes, remoteSha, expectLocal);
  }

  private async writeBytesVerified(path: string, bytes: Uint8Array, sha: string, expectLocal: string | null): Promise<void> {
    const st = await this.o.vault.stat(path);
    const current = st ? await this.o.vault.read(path) : null;
    const before = current ? await gitBlobSha(current) : null;
    if (before === sha) return;
    if (before !== expectLocal) throw new Error("changed during sync, not overwritten");
    await this.o.vault.write(path, bytes, current);
    const written = await this.o.vault.read(path);
    if (!bytesEqual(written, bytes)) throw new IntegrityError(`Written file does not match for ${path}`);
  }

  private async readExpected(path: string, sha: string): Promise<Uint8Array | null> {
    const st = await this.o.vault.stat(path);
    if (!st) return null;
    const bytes = await this.o.vault.read(path);
    if ((await gitBlobSha(bytes)) !== sha) throw new Error("changed during sync, will upload next time");
    return bytes;
  }

  private async tryMerge(key: string, path: string, base: string, localSha: string, remoteSha: string): Promise<Uint8Array | null> {
    let baseBytes: Uint8Array;
    try {
      baseBytes = await this.o.api.getBlob(base);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null; // base gone: keep both instead
      throw e;
    }
    const localBytes = await this.o.vault.read(path);
    if ((await gitBlobSha(localBytes)) !== localSha) throw new Error("changed during sync, will retry");
    const remoteBytes = await this.o.api.getBlob(remoteSha);
    if ((await gitBlobSha(remoteBytes)) !== remoteSha) throw new IntegrityError(`Downloaded content checksum mismatch for ${key}`);
    if (decodeText(localBytes) === null || decodeText(remoteBytes) === null) return null;
    const outcome = merge3(baseBytes, localBytes, remoteBytes);
    if (!outcome.clean) return null;
    if (key.toLowerCase().endsWith(".json")) {
      try {
        JSON.parse(decodeText(outcome.bytes) ?? "");
      } catch {
        return null; // a merge that breaks JSON is not a clean merge
      }
    }
    return outcome.bytes;
  }

  /**
   * Conflict copy name: "Note (conflict 2026-12-06 ab12cd3).md" (short sha of the
   * remote content). Returns null only when a conflict copy holding exactly this
   * content already exists (local or remote), so a retried or interrupted sync
   * does not create duplicates. The check is by content, never by name alone.
   */
  private conflictCopyKey(key: string, remoteSha: string, contentIndex: Map<string, string[]>, taken: Set<string>): string | null {
    const { stem, ext } = splitExt(key);
    const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const label = this.o.conflictLabel ?? "conflict";
    const pattern = new RegExp(`^${escaped(stem)} \\(${escaped(label)} [^)]*\\)${escaped(ext)}$`);
    for (const [k, shas] of contentIndex) if (pattern.test(k) && shas.includes(remoteSha)) return null;
    const short = remoteSha.slice(0, 7);
    const day = this.now().toISOString().slice(0, 10);
    let candidate = `${stem} (${label} ${day} ${short})${ext}`;
    for (let n = 2; taken.has(candidate); n++) candidate = `${stem} (${label} ${day} ${short} ${n})${ext}`;
    return candidate;
  }

  private stamp(): string {
    return this.now().toISOString().replace(/[:.]/g, "-");
  }

  private commitMessage(pushed: string[], deleted: string[]): string {
    const names = [...pushed, ...deleted.map((d) => `-${d}`)].map((p) => p.split("/").pop() ?? p);
    const shown = names.slice(0, 3).join(", ");
    const more = names.length > 3 ? ` (+${names.length - 3})` : "";
    return `${this.o.device}: ${shown}${more}`;
  }
}

export type { TreeEntry };
