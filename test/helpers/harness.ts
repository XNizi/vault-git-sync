import { SyncEngine, type EngineOptions } from "../../src/core/engine";
import { GitHubApi } from "../../src/core/github";
import { buildIgnoreMatcher } from "../../src/core/ignore";
import { FakeGitHub } from "./fake-github";
import { FakeVault, MemoryStore } from "./fake-vault";

export interface Client {
  name: string;
  vault: FakeVault;
  store: MemoryStore;
  api: GitHubApi;
  engine: SyncEngine;
  sync: () => ReturnType<SyncEngine["sync"]>;
}

export function makeClient(
  gh: FakeGitHub,
  name: string,
  opts: Partial<EngineOptions> & { caseInsensitive?: boolean; vault?: FakeVault; store?: MemoryStore } = {},
): Client {
  const vault = opts.vault ?? new FakeVault(opts.caseInsensitive ?? false);
  const store = opts.store ?? new MemoryStore();
  const api = new GitHubApi(gh.client(), { owner: gh.owner, repo: gh.repo, branch: gh.branch, token: "t" });
  const engine = new SyncEngine({
    api,
    vault,
    store,
    matcher: buildIgnoreMatcher({ configDir: ".obsidian" }),
    device: name,
    configDir: ".obsidian",
    backupDir: ".obsidian/plugins/vault-git-sync/backup",
    now: () => new Date("2026-12-06T12:00:00Z"),
    conflictLabel: "konflikt",
    ...opts,
  });
  return { name, vault, store, api, engine, sync: () => engine.sync() };
}

/** Files that are actually synced (excludes local trash and our plugin folder). */
export function synced(v: FakeVault): Record<string, string> {
  return v.snapshot((p) => !p.startsWith(".trash/") && !p.startsWith(".obsidian/plugins/vault-git-sync/"));
}

export function remoteSnapshot(gh: FakeGitHub): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [p, b] of [...gh.files()].sort(([a], [b2]) => (a < b2 ? -1 : 1))) {
    if (p === ".vault-git-sync") continue;
    out[p] = new TextDecoder().decode(b);
  }
  return out;
}

export function withoutMarker(s: Record<string, string>): Record<string, string> {
  const { [".vault-git-sync"]: _ignored, ...rest } = s;
  return rest;
}
