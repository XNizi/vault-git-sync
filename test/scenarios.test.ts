import { describe, expect, it } from "vitest";
import { utf8 } from "../src/core/bytes";
import { FakeGitHub } from "./helpers/fake-github";
import { FakeVault, MemoryStore } from "./helpers/fake-vault";
import { makeClient, remoteSnapshot, synced } from "./helpers/harness";

function setup() {
  const gh = new FakeGitHub();
  gh.commitDirect({ "README.md": "hello\n" }, "init");
  const phone = makeClient(gh, "telefon");
  const mac = makeClient(gh, "mac");
  return { gh, phone, mac };
}

describe("basic sync", () => {
  it("1. phone edit reaches GitHub, 2. AI edit reaches the phone", async () => {
    const { gh, phone } = setup();
    await phone.sync();
    expect(phone.vault.text("README.md")).toBe("hello\n");
    phone.vault.set("Notes/Spotkanie.md", "agenda\n");
    const r = await phone.sync();
    expect(r.pushed).toEqual(["Notes/Spotkanie.md"]);
    expect(gh.textAt("Notes/Spotkanie.md")).toBe("agenda\n");
    expect(gh.commits.get(gh.head!)!.message).toBe("telefon: Spotkanie.md");

    gh.commitDirect({ "Notes/Spotkanie.md": "agenda\ntermin: styczeń\n" });
    await phone.sync();
    expect(phone.vault.text("Notes/Spotkanie.md")).toBe("agenda\ntermin: styczeń\n");
  });

  it("is a single cheap request when nothing changed", async () => {
    const { gh, phone } = setup();
    await phone.sync();
    const before = gh.requests.length;
    const r = await phone.sync();
    expect(r.upToDate).toBe(true);
    expect(gh.requests.length - before).toBe(1);
  });

  it("3. deletes and renames propagate both ways, including subfolders", async () => {
    const { gh, phone, mac } = setup();
    phone.vault.set("A/B/deep.md", "x\n");
    phone.vault.set("A/old.md", "content\n");
    await phone.sync();
    await mac.sync();
    expect(mac.vault.text("A/B/deep.md")).toBe("x\n");

    phone.vault.remove("A/B/deep.md");
    phone.vault.remove("A/old.md");
    phone.vault.set("A/new.md", "content\n");
    await phone.sync();
    expect(gh.textAt("A/B/deep.md")).toBeUndefined();
    expect(gh.textAt("A/old.md")).toBeUndefined();
    expect(gh.textAt("A/new.md")).toBe("content\n");

    await mac.sync();
    expect(synced(mac.vault)).toEqual(synced(phone.vault));
    expect(mac.vault.text(".trash/A/old.md")).toBe("content\n"); // recoverable

    gh.commitDirect({ "A/new.md": null, "A/renamed.md": "content\n" });
    await phone.sync();
    expect(phone.vault.text("A/new.md")).toBeUndefined();
    expect(phone.vault.text("A/renamed.md")).toBe("content\n");
  });
});

describe("conflicts", () => {
  it("4a. disjoint edits are merged and pushed", async () => {
    const { gh, phone } = setup();
    phone.vault.set("n.md", "a\nb\nc\nd\ne\n");
    await phone.sync();
    gh.commitDirect({ "n.md": "a\nb\nc\nd\nE (AI)\n" });
    phone.vault.set("n.md", "A (phone)\nb\nc\nd\ne\n");
    const r = await phone.sync();
    expect(r.merged).toEqual(["n.md"]);
    expect(phone.vault.text("n.md")).toBe("A (phone)\nb\nc\nd\nE (AI)\n");
    expect(gh.textAt("n.md")).toBe("A (phone)\nb\nc\nd\nE (AI)\n");
  });

  it("4b. overlapping edits keep both versions, both on GitHub", async () => {
    const { gh, phone, mac } = setup();
    phone.vault.set("n.md", "line\n");
    await phone.sync();
    gh.commitDirect({ "n.md": "AI version\n" });
    phone.vault.set("n.md", "phone version\n");
    const r = await phone.sync();
    expect(r.conflictCopies).toHaveLength(1);
    const copy = r.conflictCopies[0];
    expect(copy).toMatch(/^n \(konflikt 2026-12-06 [0-9a-f]{7}\)\.md$/);
    expect(phone.vault.text("n.md")).toBe("phone version\n");
    expect(phone.vault.text(copy)).toBe("AI version\n");
    expect(gh.textAt("n.md")).toBe("phone version\n");
    expect(gh.textAt(copy)).toBe("AI version\n");
    await mac.sync();
    expect(synced(mac.vault)).toEqual(synced(phone.vault));
    // Stable afterwards: no new copies
    const again = await phone.sync();
    expect(again.conflictCopies).toHaveLength(0);
  });

  it("4c. a conflict copy is not duplicated when the sync is retried", async () => {
    const { gh, phone } = setup();
    phone.vault.set("n.md", "line\n");
    await phone.sync();
    gh.commitDirect({ "n.md": "AI version\n" });
    phone.vault.set("n.md", "phone version\n");
    let pushedOnce = false;
    gh.beforeRequest = (method, path) => {
      if (!pushedOnce && method === "PATCH" && path.includes("/git/refs/")) {
        pushedOnce = true;
        gh.commitDirect({ "other.md": "concurrent\n" }); // AI pushes during our sync
      }
    };
    const r = await phone.sync();
    expect(r.attempts).toBe(2);
    const copies = Object.keys(synced(phone.vault)).filter((p) => p.includes("konflikt"));
    expect(copies).toHaveLength(1);
    expect(gh.textAt("other.md")).toBe("concurrent\n");
  });

  it("5. edit beats deletion, in both directions", async () => {
    const { gh, phone } = setup();
    phone.vault.set("a.md", "1\n");
    phone.vault.set("b.md", "1\n");
    await phone.sync();
    // remote deletes a.md, phone edits it
    gh.commitDirect({ "a.md": null });
    phone.vault.set("a.md", "1\nedited\n");
    // remote edits b.md, phone deletes it
    gh.commitDirect({ "b.md": "1\nAI edit\n" });
    phone.vault.remove("b.md");
    await phone.sync();
    expect(gh.textAt("a.md")).toBe("1\nedited\n");
    expect(phone.vault.text("b.md")).toBe("1\nAI edit\n");
    expect(gh.textAt("b.md")).toBe("1\nAI edit\n");
  });

  it("first sync with different content on both sides never overwrites", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ "n.md": "remote\n", "only-remote.md": "r\n" });
    const phone = makeClient(gh, "telefon");
    phone.vault.set("n.md", "local\n");
    phone.vault.set("only-local.md", "l\n");
    const r = await phone.sync();
    expect(phone.vault.text("n.md")).toBe("local\n");
    expect(r.conflictCopies).toHaveLength(1);
    expect(phone.vault.text(r.conflictCopies[0])).toBe("remote\n");
    expect(phone.vault.text("only-remote.md")).toBe("r\n");
    expect(gh.textAt("only-local.md")).toBe("l\n");
  });

  it("an empty new file on one side takes the other side's content", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ "Daily/2026-12-06.md": "from mac\n" });
    const phone = makeClient(gh, "telefon");
    phone.vault.set("Daily/2026-12-06.md", "");
    const r = await phone.sync();
    expect(r.conflictCopies).toHaveLength(0);
    expect(phone.vault.text("Daily/2026-12-06.md")).toBe("from mac\n");
  });
});

describe("concurrency and failures", () => {
  it("6. AI push during our sync: retry, nothing lost", async () => {
    const { gh, phone } = setup();
    await phone.sync();
    phone.vault.set("mine.md", "phone\n");
    let done = false;
    gh.beforeRequest = (method) => {
      if (!done && method === "POST") {
        done = true;
        gh.commitDirect({ "ai.md": "ai\n" });
      }
    };
    const r = await phone.sync();
    expect(r.attempts).toBe(2);
    expect(gh.textAt("ai.md")).toBe("ai\n");
    expect(gh.textAt("mine.md")).toBe("phone\n");
    expect(phone.vault.text("ai.md")).toBe("ai\n");
  });

  it("7. typing during a sync is not overwritten", async () => {
    const { gh, phone } = setup();
    phone.vault.set("n.md", "v1\n");
    await phone.sync();
    gh.commitDirect({ "n.md": "v1\nAI\n" });
    // The user types after the sync made its plan but before the file is written
    const typing = makeClient(gh, "telefon", {
      vault: phone.vault,
      store: phone.store,
      onPhase: (phase) => {
        if (phase === "planned") phone.vault.set("n.md", "v1\ntyped\n");
      },
    });
    // The write is refused because the file changed after the scan
    const r1 = await typing.sync();
    expect(r1.errors.map((e) => e.path)).toContain("n.md");
    expect(phone.vault.text("n.md")).toBe("v1\ntyped\n");
    const r2 = await phone.sync();
    // Now resolved as a normal conflict: both texts survive
    const all = Object.values(synced(phone.vault)).join("|");
    expect(all).toContain("typed");
    expect(all).toContain("AI");
    expect(r2.errors).toHaveLength(0);
  });

  it("8. a network failure at any step leaves a consistent state and the next sync finishes", async () => {
    for (let failAt = 1; failAt <= 12; failAt++) {
      const { gh, phone } = setup();
      phone.vault.set("a.md", "a\n");
      await phone.sync();
      gh.commitDirect({ "remote.md": "r\n", "a.md": "a\nAI\n" });
      phone.vault.set("local.md", "l\n");
      let n = 0;
      gh.beforeRequest = () => {
        if (++n === failAt) throw new Error("network down");
      };
      await phone.sync().catch(() => {});
      gh.beforeRequest = undefined;
      await phone.sync();
      expect(remoteSnapshot(gh)).toEqual({ "README.md": "hello\n", "a.md": "a\nAI\n", "local.md": "l\n", "remote.md": "r\n" });
      expect(synced(phone.vault)).toEqual(remoteSnapshot(gh));
    }
  });

  it("9. a failed pull is retried later, not recorded as done", async () => {
    const { gh, phone } = setup();
    phone.vault.set("n.md", "v1\n");
    await phone.sync();
    gh.commitDirect({ "n.md": "v2\n" });
    gh.beforeRequest = (_m, path) => {
      if (path.includes("/git/blobs/")) throw new Error("timeout");
    };
    await phone.sync().catch(() => {});
    gh.beforeRequest = undefined;
    await phone.sync();
    expect(phone.vault.text("n.md")).toBe("v2\n");
    // and a later local edit is a normal change on top of v2, not an overwrite
    phone.vault.set("n.md", "v2\nmore\n");
    await phone.sync();
    expect(gh.textAt("n.md")).toBe("v2\nmore\n");
  });
});

describe("paths, encodings, binaries", () => {
  it("10. Polish characters, spaces, %, #, ? and NFD", async () => {
    const { gh, phone, mac } = setup();
    const names = ["Zażółć gęślą jaźń.md", "Rabat 50%.md", "#tag i pytanie?.md", "Notatki/Spotkanie 1.md"];
    for (const n of names) phone.vault.set(n, `${n}\n`);
    phone.vault.set("Zo\u0301\u0142w.md", "nfd\n"); // stored decomposed (NFD) on disk
    await phone.sync();
    for (const n of names) expect(gh.textAt(n)).toBe(`${n}\n`);
    expect(gh.textAt("Z\u00f3\u0142w.md")).toBe("nfd\n"); // stored on GitHub in NFC
    await mac.sync();
    for (const n of names) expect(mac.vault.text(n)).toBe(`${n}\n`);
    // Re-syncing the NFD-on-disk phone does not create duplicates
    const again = await phone.sync();
    expect(again.pushed).toHaveLength(0);
  });

  it("11. binaries, HEIC, empty files, BOM and cp1250 survive byte for byte", async () => {
    const { gh, phone, mac } = setup();
    const heic = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 104, 101, 105, 99, 255, 254, 0, 1]);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]);
    const cp1250 = new Uint8Array([0x5a, 0xb9, 0xea]);
    phone.vault.set("img/IMG_0001.heic", heic);
    phone.vault.set("bom.txt", bom);
    phone.vault.set("old.txt", cp1250);
    phone.vault.set("empty.md", new Uint8Array());
    await phone.sync();
    await mac.sync();
    for (const p of ["img/IMG_0001.heic", "bom.txt", "old.txt", "empty.md"]) {
      expect([...(await mac.vault.read(p))]).toEqual([...(await phone.vault.read(p))]);
      expect([...gh.files().get(p)!]).toEqual([...(await phone.vault.read(p))]);
    }
  });

  it("case-only collisions are skipped on every device, never deleted", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ "note.md": "lower\n", "Note.md": "upper\n" });
    const mac = makeClient(gh, "mac", { caseInsensitive: true });
    const r = await mac.sync();
    expect(r.skipped.map((s) => s.path).sort()).toEqual(["Note.md", "note.md"]);
    expect(gh.textAt("note.md")).toBe("lower\n");
    expect(gh.textAt("Note.md")).toBe("upper\n");
  });
});

describe("safety brakes", () => {
  it("13. mass deletion is held back unless confirmed; other changes still sync", async () => {
    const { gh, phone } = setup();
    for (let i = 0; i < 30; i++) phone.vault.set(`n${i}.md`, `${i}\n`);
    await phone.sync();
    const del: Record<string, null> = {};
    for (let i = 0; i < 20; i++) del[`n${i}.md`] = null;
    gh.commitDirect(del);
    phone.vault.set("new.md", "still syncs\n");
    const r = await phone.sync();
    expect(r.heldDeletes.local).toHaveLength(20);
    expect(phone.vault.text("n0.md")).toBe("0\n");
    expect(gh.textAt("new.md")).toBe("still syncs\n");

    const confirming = makeClient(gh, "telefon", { vault: phone.vault, store: phone.store, confirmDeletes: async () => true });
    const r2 = await confirming.sync();
    expect(r2.deletedLocal).toHaveLength(20);
    expect(phone.vault.text("n0.md")).toBeUndefined();
  });

  it("renaming a big folder is not a mass deletion", async () => {
    const { gh, phone } = setup();
    for (let i = 0; i < 30; i++) phone.vault.set(`Old/n${i}.md`, `note ${i}\n`);
    await phone.sync();
    for (let i = 0; i < 30; i++) {
      phone.vault.remove(`Old/n${i}.md`);
      phone.vault.set(`New/n${i}.md`, `note ${i}\n`);
    }
    const r = await phone.sync();
    expect(r.heldDeletes.remote).toHaveLength(0);
    expect(gh.textAt("Old/n0.md")).toBeUndefined();
    expect(gh.textAt("New/n0.md")).toBe("note 0\n");
  });

  it("files that become ignored are not deleted remotely", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ "keep.md": "k\n", ".obsidian/appearance.json": "{}" });
    const store = new MemoryStore();
    const vault = new FakeVault();
    const mac = makeClient(gh, "mac", { vault, store });
    await mac.sync();
    const { buildIgnoreMatcher } = await import("../src/core/ignore");
    const mac2 = makeClient(gh, "mac", {
      vault,
      store,
      matcher: buildIgnoreMatcher({ configDir: ".obsidian", extraPatterns: [".obsidian/appearance.json"] }),
    });
    vault.remove(".obsidian/appearance.json");
    await mac2.sync();
    expect(gh.textAt(".obsidian/appearance.json")).toBe("{}");
  });

  it("unreadable files are skipped, never treated as deleted", async () => {
    const { gh, phone } = setup();
    phone.vault.set("n.md", "x\n");
    await phone.sync();
    phone.vault.failRead.add("n.md");
    phone.vault.set("n.md", "x\nchanged\n"); // force re-hash
    const r = await phone.sync();
    expect(r.skipped.map((s) => s.path)).toContain("n.md");
    expect(gh.textAt("n.md")).toBe("x\n");
  });
});

describe("state and history safety", () => {
  it("16. corrupt state falls back to the previous copy, then to repair mode without deletions", async () => {
    const { gh, phone } = setup();
    phone.vault.set("a.md", "a\n");
    await phone.sync();
    phone.vault.set("b.md", "b\n");
    await phone.sync();
    for (const k of phone.store.data.keys()) if (!k.endsWith(".prev")) phone.store.data.set(k, "garbage");
    gh.commitDirect({ "a.md": null });
    await phone.sync();
    // previous copy still knew a.md, so the remote deletion is applied normally
    expect(phone.vault.text("a.md")).toBeUndefined();

    for (const k of phone.store.data.keys()) phone.store.data.set(k, "garbage");
    gh.commitDirect({ "b.md": null });
    const r = await phone.sync();
    expect(r.repairMode).toBe(true);
    expect(phone.vault.text("b.md")).toBe("b\n"); // repair never deletes
    expect(gh.textAt("b.md")).toBe("b\n");
  });

  it("history rewritten on GitHub: repair mode, local work kept", async () => {
    const { gh, phone } = setup();
    phone.vault.set("a.md", "important\n");
    await phone.sync();
    gh.forcePush({ "other.md": "o\n" });
    const r = await phone.sync();
    expect(r.repairMode).toBe(true);
    expect(gh.textAt("a.md")).toBe("important\n");
    expect(phone.vault.text("other.md")).toBe("o\n");
  });

  it("empty repository is initialized", async () => {
    const gh = new FakeGitHub();
    const phone = makeClient(gh, "telefon");
    phone.vault.set("first.md", "hi\n");
    await phone.sync();
    expect(gh.textAt("first.md")).toBe("hi\n");
  });

  it("truncated tree falls back to walking folders", async () => {
    const { gh, phone } = setup();
    gh.commitDirect({ "a/b/c.md": "deep\n" });
    gh.truncateRecursive = true;
    await phone.sync();
    expect(phone.vault.text("a/b/c.md")).toBe("deep\n");
  });

  it("first sync of a new phone: settings come from the repo, local defaults backed up", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ ".obsidian/app.json": '{"theme":"dark"}' });
    const phone = makeClient(gh, "telefon");
    phone.vault.set(".obsidian/app.json", "{}");
    const r = await phone.sync();
    expect(r.conflictCopies).toHaveLength(0);
    expect(phone.vault.text(".obsidian/app.json")).toBe('{"theme":"dark"}');
    const backups = Object.keys(phone.vault.snapshot()).filter((p) => p.startsWith(".obsidian/plugins/vault-git-sync/backup/"));
    expect(backups).toHaveLength(1);
  });

  it("17. other plugins' settings (Iconize) sync, our own folder never does", async () => {
    const { gh, phone, mac } = setup();
    phone.vault.set(".obsidian/plugins/obsidian-icon-folder/data.json", '{"Notes":"LiStar"}');
    phone.vault.set(".obsidian/plugins/vault-git-sync/data.json", '{"token":"secret"}');
    await phone.sync();
    expect(gh.textAt(".obsidian/plugins/obsidian-icon-folder/data.json")).toBe('{"Notes":"LiStar"}');
    expect(gh.textAt(".obsidian/plugins/vault-git-sync/data.json")).toBeUndefined();
    await mac.sync();
    expect(mac.vault.text(".obsidian/plugins/obsidian-icon-folder/data.json")).toBe('{"Notes":"LiStar"}');
  });

  it("write budget defers uploads instead of hitting GitHub's limits", async () => {
    const { gh, phone } = setup();
    for (let i = 0; i < 12; i++) phone.vault.set(`img${i}.bin`, new Uint8Array([0, i, 1, 2]));
    const limited = makeClient(gh, "telefon", { vault: phone.vault, store: phone.store, maxWriteRequests: 8 });
    const r = await limited.sync();
    expect(r.writeRequests).toBeLessThanOrEqual(8);
    expect(r.deferred.length).toBeGreaterThan(0);
    for (let i = 0; i < 5 && (await limited.sync()).deferred.length > 0; i++);
    for (let i = 0; i < 12; i++) expect(gh.files().has(`img${i}.bin`)).toBe(true);
  });

  it("text is uploaded inline: one tree request instead of a blob per file", async () => {
    const { gh, phone } = setup();
    await phone.sync();
    for (let i = 0; i < 50; i++) phone.vault.set(`n${i}.md`, utf8(`note ${i}\n`));
    const w = gh.writeCount;
    const r = await phone.sync();
    expect(r.pushed).toHaveLength(50);
    expect(gh.writeCount - w).toBe(3); // tree + commit + ref
  });

  it("pull-only mode brings in remote changes and keeps local edits for later", async () => {
    const { gh, phone } = setup();
    phone.vault.set("mine.md", "1\n");
    await phone.sync();
    phone.vault.set("mine.md", "1\n2\n");
    phone.vault.set("new.md", "n\n");
    gh.commitDirect({ "ai.md": "ai\n" });
    const w = gh.writeCount;
    const r = await phone.engine.sync({ pushLocalChanges: false });
    expect(gh.writeCount).toBe(w);
    expect(phone.vault.text("ai.md")).toBe("ai\n");
    expect(r.deferred.sort()).toEqual(["mine.md", "new.md"]);
    await phone.sync();
    expect(gh.textAt("mine.md")).toBe("1\n2\n");
    expect(gh.textAt("new.md")).toBe("n\n");
  });

  it("typing at the exact moment of the write is never overwritten (atomic check)", async () => {
    const { gh, phone } = setup();
    phone.vault.set("n.md", "v1\n");
    await phone.sync();
    gh.commitDirect({ "n.md": "v1\nAI\n" });
    let typed = false;
    phone.vault.beforeWrite = (path) => {
      if (!typed && path === "n.md") {
        typed = true;
        phone.vault.set("n.md", "v1\ntyped\n");
      }
    };
    await phone.sync();
    expect(phone.vault.text("n.md")).toBe("v1\ntyped\n");
    phone.vault.beforeWrite = undefined;
    await phone.sync();
    const all = Object.values(synced(phone.vault)).join("|");
    expect(all).toContain("typed");
    expect(all).toContain("AI");
  });

  it("files over the size limit are never read or downloaded, on either side", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ "big-remote.bin": new Uint8Array(3000), "small.md": "s\n" });
    const phone = makeClient(gh, "telefon", { maxFileBytes: 1000 });
    phone.vault.set("big-local.mov", new Uint8Array(5000));
    phone.vault.failRead.add("big-local.mov"); // would throw if the engine tried to read it
    const r = await phone.sync();
    expect(phone.vault.text("small.md")).toBe("s\n");
    expect(phone.vault.text("big-remote.bin")).toBeUndefined();
    expect(gh.files().has("big-local.mov")).toBe(false);
    expect(r.skipped.map((x) => x.path).sort()).toEqual(["big-local.mov", "big-remote.bin"]);
    expect(r.errors).toHaveLength(0);
  });

  it("an empty remote file with no history takes the local content", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ "Daily/d.md": "" });
    const phone = makeClient(gh, "telefon");
    phone.vault.set("Daily/d.md", "from phone\n");
    const r = await phone.sync();
    expect(r.conflictCopies).toHaveLength(0);
    expect(gh.textAt("Daily/d.md")).toBe("from phone\n");
  });

  it("refuses SHA-256 repositories with a clear error and touches nothing", async () => {
    const gh = new FakeGitHub();
    gh.commitDirect({ "a.md": "a\n" });
    gh.head = "f".repeat(64);
    const phone = makeClient(gh, "telefon");
    phone.vault.set("mine.md", "x\n");
    await expect(phone.sync()).rejects.toThrow(/SHA-256/);
    expect(phone.vault.text("mine.md")).toBe("x\n");
  });

  it("folder placeholders keep empty folders in the repo and their deletion propagates", async () => {
    const { gh, phone, mac } = setup();
    phone.vault.set("Projekty/.gitkeep", "");
    await phone.sync();
    expect(gh.files().has("Projekty/.gitkeep")).toBe(true);
    await mac.sync();
    expect(mac.vault.text("Projekty/.gitkeep")).toBe("");
    // folder deleted on the phone (placeholder goes with it)
    phone.vault.remove("Projekty/.gitkeep");
    await phone.sync();
    expect(gh.files().has("Projekty/.gitkeep")).toBe(false);
    await mac.sync();
    expect(mac.vault.text("Projekty/.gitkeep")).toBeUndefined();
  });
});

