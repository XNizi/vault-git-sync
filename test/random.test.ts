import { describe, expect, it } from "vitest";
import { FakeGitHub } from "./helpers/fake-github";
import type { FakeVault } from "./helpers/fake-vault";
import { type Client, makeClient, remoteSnapshot, synced } from "./helpers/harness";

/**
 * The most important test: two devices (an iPhone with a case-sensitive disk and
 * a Mac with a case-insensitive one) and the AI edit the same files in random
 * order, syncing at random moments, with network failures and concurrent pushes.
 *
 * Every edit writes a unique token. At the end:
 *  - all devices and GitHub hold exactly the same files (convergence)
 *  - every token ever written still exists somewhere (in its file or in a
 *    conflict copy), unless the actor that removed it had seen it (an informed
 *    deletion or replacement). Nothing disappears silently.
 */

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POOL = ["a.md", "b.md", "Notatki/c.md", "Notatki/Głęboko/d.md", "e.md", "Zażółć.md"];

function tokensIn(text: string): string[] {
  return text.match(/tok\d+/g) ?? [];
}

function runSimulation(seed: number, steps: number) {
  const rng = mulberry32(seed);
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)];
  const gh = new FakeGitHub();
  gh.rng = rng;
  gh.commitDirect({ "a.md": "start\n" }, "init");
  const confirm = { confirmDeletes: async () => true };
  const phone = makeClient(gh, "telefon", confirm);
  const mac = makeClient(gh, "mac", { ...confirm, caseInsensitive: true });
  const clients = [phone, mac];

  let tokenCounter = 0;
  const written = new Set<string>();
  const legitRemoved = new Set<string>();
  const newToken = () => {
    const t = `tok${seed * 100000 + tokenCounter++}`;
    written.add(t);
    return t;
  };

  // Edit a "view" of files (a device vault or the remote tree)
  type View = { get: (p: string) => string | undefined; set: (p: string, c: string) => void; del: (p: string) => void; paths: () => string[] };
  const vaultView = (v: FakeVault): View => ({
    get: (p) => v.text(p),
    set: (p, c) => v.set(p, c),
    del: (p) => v.remove(p),
    paths: () => Object.keys(synced(v)),
  });
  const pendingAi: Record<string, string | null> = {};
  const aiView = (): View => {
    const files = remoteSnapshot(gh);
    return {
      get: (p) => (p in pendingAi ? (pendingAi[p] ?? undefined) : files[p]),
      set: (p, c) => {
        pendingAi[p] = c;
      },
      del: (p) => {
        pendingAi[p] = null;
      },
      paths: () => [...new Set([...Object.keys(files), ...Object.keys(pendingAi)])].filter((p) => (p in pendingAi ? pendingAi[p] !== null : true)),
    };
  };
  const flushAi = () => {
    if (Object.keys(pendingAi).length === 0) return;
    gh.commitDirect({ ...pendingAi }, "claude: edit");
    for (const k of Object.keys(pendingAi)) delete pendingAi[k];
  };

  const edit = (view: View) => {
    const op = rng();
    const existing = view.paths().filter((p) => !p.startsWith(".obsidian"));
    if (op < 0.45) {
      const p = rng() < 0.7 ? pick(POOL) : (existing.length ? pick(existing) : pick(POOL));
      const cur = view.get(p) ?? "";
      view.set(p, `${cur}${newToken()}\n`);
    } else if (op < 0.65 && existing.length) {
      const p = pick(existing);
      const lines = (view.get(p) ?? "").split(/(?<=\n)/).filter(Boolean);
      if (lines.length) {
        const i = Math.floor(rng() * lines.length);
        tokensIn(lines[i]).forEach((t) => legitRemoved.add(t));
        lines[i] = `${newToken()}\n`;
        view.set(p, lines.join(""));
      }
    } else if (op < 0.8 && existing.length) {
      const p = pick(existing);
      tokensIn(view.get(p) ?? "").forEach((t) => legitRemoved.add(t));
      view.del(p);
    } else if (existing.length) {
      const from = pick(existing);
      const to = pick(POOL.filter((x) => view.get(x) === undefined));
      if (to) {
        view.set(to, view.get(from)!);
        view.del(from);
      }
    }
  };

  const syncClient = async (c: Client, flaky: boolean) => {
    gh.failRate = flaky ? 0.08 : 0;
    // Sometimes the AI pushes in the middle of this device's sync
    let injected = false;
    gh.beforeRequest = (method) => {
      if (!injected && method === "POST" && rng() < 0.15) {
        injected = true;
        edit(aiView());
        flushAi();
      }
    };
    try {
      await c.sync();
    } catch {
      /* network failures are expected */
    } finally {
      gh.beforeRequest = undefined;
      gh.failRate = 0;
    }
  };

  return (async () => {
    for (let step = 0; step < steps; step++) {
      const r = rng();
      if (r < 0.25) edit(vaultView(phone.vault));
      else if (r < 0.45) edit(vaultView(mac.vault));
      else if (r < 0.6) {
        edit(aiView());
        flushAi();
      } else await syncClient(pick(clients), true);
    }
    // Quiet period: no failures, everyone syncs until stable
    for (let round = 0; round < 4; round++) for (const c of clients) await syncClient(c, false);

    const remote = remoteSnapshot(gh);
    const finalTokens = new Set(Object.values(remote).flatMap(tokensIn));
    const lost = [...written].filter((t) => !legitRemoved.has(t) && !finalTokens.has(t));
    return { phone: synced(phone.vault), mac: synced(mac.vault), remote, lost, writes: gh.writeCount };
  })();
}

describe("randomized three-way sync", () => {
  const count = Number(process.env.SIM_SEEDS ?? 150);
  const offset = Number(process.env.SIM_OFFSET ?? 0);
  const steps = Number(process.env.SIM_STEPS ?? 160);
  const seeds = Array.from({ length: count }, (_, i) => offset + i + 1);
  it.each(seeds)("seed %i converges and loses nothing", async (seed) => {
    const result = await runSimulation(seed, steps);
    expect(result.lost).toEqual([]);
    expect(result.phone).toEqual(result.remote);
    expect(result.mac).toEqual(result.remote);
  });
});
