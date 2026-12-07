/** File access the sync engine needs. The plugin implements it over Obsidian's DataAdapter. */
export interface VaultIO {
  /** All files in the vault, recursively, including dot-folders. Paths as the file system reports them. */
  listFiles(): Promise<string[]>;
  stat(path: string): Promise<{ size: number; mtime: number } | null>;
  read(path: string): Promise<Uint8Array>;
  /**
   * Write bytes, creating parent folders as needed. `expectedCurrent` is what the
   * engine verified is in the file right now (null = file must not exist). The
   * implementation must refuse (throw) if the file, or an open editor showing it,
   * holds something else at write time, so a write never overwrites fresh typing.
   */
  write(path: string, bytes: Uint8Array, expectedCurrent: Uint8Array | null): Promise<void>;
  /** Move to the vault's local trash (recoverable), never a hard delete. */
  trash(path: string): Promise<void>;
}

/** Persistent storage for the sync state (inside our plugin folder, never synced). */
export interface StateStore {
  load(key: string): Promise<string | null>;
  save(key: string, text: string): Promise<void>;
}
