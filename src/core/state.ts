import { sha256Hex } from "./hash";

export interface HashCacheEntry {
  size: number;
  mtime: number;
  sha: string;
}

/**
 * What we know from the last successful agreement with the remote.
 * files[key] is the base version of each file (git blob sha, same locally and on GitHub).
 */
export interface SyncState {
  version: 1;
  repoKey: string;
  /** Set only when a sync reconciled everything; enables the cheap "nothing changed" path. */
  syncedCommit: string | null;
  files: Record<string, string>;
  /** Local hash cache keyed by actual local path; an optimization only. */
  hashCache: Record<string, HashCacheEntry>;
}

export function emptyState(repoKey: string): SyncState {
  return { version: 1, repoKey, syncedCommit: null, files: {}, hashCache: {} };
}

export function stateStorageKey(repoKey: string): string {
  return repoKey.replace(/[^A-Za-z0-9._-]+/g, "__");
}

export async function serializeState(state: SyncState): Promise<string> {
  const body = JSON.stringify(state);
  const checksum = await sha256Hex(body);
  return JSON.stringify({ checksum, body });
}

/**
 * Parse stored state. A missing file is a normal first sync. A damaged file is
 * reported as corrupt, and the engine then runs in repair mode (nothing is
 * overwritten or deleted); it never silently starts from zero.
 */
export async function parseState(
  text: string | null,
  repoKey: string,
): Promise<{ state: SyncState; corrupt: boolean }> {
  if (text === null) return { state: emptyState(repoKey), corrupt: false };
  try {
    const outer = JSON.parse(text) as { checksum?: string; body?: string };
    if (typeof outer.body !== "string" || typeof outer.checksum !== "string") throw new Error("shape");
    if ((await sha256Hex(outer.body)) !== outer.checksum) throw new Error("checksum");
    const state = JSON.parse(outer.body) as SyncState;
    if (state.version !== 1 || state.repoKey !== repoKey || typeof state.files !== "object") throw new Error("content");
    state.hashCache ??= {};
    return { state, corrupt: false };
  } catch {
    return { state: emptyState(repoKey), corrupt: true };
  }
}
