import { describe, expect, it } from "vitest";
import { fromBase64, toBase64, tryDecodeUtf8, utf8 } from "../src/core/bytes";
import { gitBlobSha } from "../src/core/hash";
import { buildIgnoreMatcher } from "../src/core/ignore";
import { runLimited } from "../src/core/limit";
import { merge3, splitLinesKeepEnds } from "../src/core/merge";
import { encodePathSegments, normalizePath } from "../src/core/paths";
import { emptyState, parseState, serializeState } from "../src/core/state";

describe("hash", () => {
  it("matches git's blob id", async () => {
    expect(await gitBlobSha(utf8("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(await gitBlobSha(new Uint8Array())).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });
});

describe("bytes", () => {
  it("round-trips base64 and keeps a BOM", () => {
    const b = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0, 255]);
    expect([...fromBase64(toBase64(b))]).toEqual([...b]);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    expect([...utf8(tryDecodeUtf8(bom)!)]).toEqual([...bom]);
  });
  it("rejects invalid UTF-8 such as cp1250", () => {
    expect(tryDecodeUtf8(new Uint8Array([0xb9, 0xea]))).toBeNull();
  });
});

describe("paths", () => {
  it("normalizes to NFC and encodes every segment", () => {
    expect(normalizePath("Zażółć.md")).toBe("Zażółć.md");
    expect(encodePathSegments("Rabat 50%/a?b#c.md")).toBe("Rabat%2050%25/a%3Fb%23c.md");
  });
});

describe("merge3", () => {
  const t = (s: string) => utf8(s);
  it("merges changes in different places", () => {
    const r = merge3(t("a\nb\nc\nd\ne\n"), t("A\nb\nc\nd\ne\n"), t("a\nb\nc\nd\nE\n"));
    expect(r.clean && new TextDecoder().decode(r.bytes)).toBe("A\nb\nc\nd\nE\n");
  });
  it("reports overlapping changes as not clean", () => {
    expect(merge3(t("a\nb\n"), t("x\nb\n"), t("y\nb\n")).clean).toBe(false);
  });
  it("keeps CRLF and missing final newline", () => {
    const r = merge3(t("a\r\nb\r\nc"), t("a\r\nB\r\nc"), t("a\r\nb\r\nc"));
    expect(r.clean && new TextDecoder().decode(r.bytes)).toBe("a\r\nB\r\nc");
    expect(splitLinesKeepEnds("x\ny")).toEqual(["x\n", "y"]);
  });
  it("never merges binary", () => {
    expect(merge3(new Uint8Array([0, 1]), new Uint8Array([0, 2]), new Uint8Array([0, 1])).clean).toBe(false);
  });
});

describe("ignore", () => {
  const m = buildIgnoreMatcher({ configDir: ".obsidian", gitignore: "secret/\n*.tmp\n/root-only.md\n" });
  it("always excludes our plugin folder and device files", () => {
    expect(m(".obsidian/plugins/vault-git-sync/data.json")).toBe(true);
    expect(m(".obsidian/workspace.json")).toBe(true);
    expect(m(".obsidian/community-plugins.json")).toBe(true);
    expect(m(".trash/x.md")).toBe(true);
  });
  it("syncs other plugins' settings and icons", () => {
    expect(m(".obsidian/plugins/obsidian-icon-folder/data.json")).toBe(false);
    expect(m(".obsidian/icons/lucide/a.svg")).toBe(false);
    expect(m(".obsidian/app.json")).toBe(false);
  });
  it("always syncs folder placeholders, unless their folder is ignored", () => {
    const dot = buildIgnoreMatcher({ configDir: ".obsidian", gitignore: ".*\nsecret/\n" });
    expect(dot("Projekty/.gitkeep")).toBe(false);
    expect(dot("Projekty/.hidden")).toBe(true);
    expect(dot("secret/.gitkeep")).toBe(true);
    expect(dot(".obsidian/plugins/vault-git-sync/.gitkeep")).toBe(true);
  });
  it("applies .gitignore like git", () => {
    expect(m("secret/a.md")).toBe(true);
    expect(m("x.tmp")).toBe(true);
    expect(m("root-only.md")).toBe(true);
    expect(m("sub/root-only.md")).toBe(false);
    expect(m("Notatka.md")).toBe(false);
  });
});

describe("runLimited", () => {
  it("never runs more than the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const tasks = Array.from({ length: 20 }, () => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 2));
      running--;
      return 1;
    });
    const res = await runLimited(tasks, 4);
    expect(peak).toBe(4);
    expect(res.every((r) => r.ok)).toBe(true);
  });
});

describe("state", () => {
  it("detects corruption via checksum", async () => {
    const s = emptyState("me/notes@main");
    s.files["a.md"] = "abc";
    const text = await serializeState(s);
    expect((await parseState(text, "me/notes@main")).state.files["a.md"]).toBe("abc");
    const tampered = text.replace("abc", "abd");
    expect((await parseState(tampered, "me/notes@main")).corrupt).toBe(true);
    expect((await parseState("{oops", "me/notes@main")).corrupt).toBe(true);
    expect((await parseState(null, "me/notes@main")).corrupt).toBe(false);
  });
});
