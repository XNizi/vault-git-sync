import { createHash } from "node:crypto";
import { fromBase64, toBase64, utf8 } from "../../src/core/bytes";
import { NetworkError } from "../../src/core/errors";
import type { HttpClient, HttpRequest, HttpResponse } from "../../src/core/http";

type Tree = Map<string, { sha: string; mode: string }>; // full path -> blob

interface Commit {
  tree: string;
  parents: string[];
  message: string;
}

function sha1(data: Uint8Array | string): string {
  return createHash("sha1").update(data).digest("hex");
}

export function blobSha(content: Uint8Array): string {
  return sha1(Buffer.concat([Buffer.from(`blob ${content.length}\0`), Buffer.from(content)]));
}

/**
 * In-memory GitHub: real blob shas, deterministic tree/commit shas, refs with
 * fast-forward checks, ETags, 409 for empty repos, and failure injection.
 */
export class FakeGitHub {
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Tree>();
  commits = new Map<string, Commit>();
  head: string | null = null;
  requests: Array<{ method: string; path: string }> = [];
  writeCount = 0;
  /** Probability (0..1) that a request fails with a network error, decided by `rng`. */
  failRate = 0;
  rng: () => number = Math.random;
  /** Called before every request is handled; may mutate the repo (simulating concurrent pushes). */
  beforeRequest?: (method: string, path: string) => void | Promise<void>;
  /** Simulate GitHub's truncated recursive listing. */
  truncateRecursive = false;
  private counter = 0;

  constructor(
    readonly owner = "me",
    readonly repo = "notes",
    readonly branch = "main",
  ) {}

  // ---------- direct manipulation (the "AI" side) ----------

  putBlob(content: Uint8Array): string {
    const sha = blobSha(content);
    this.blobs.set(sha, content);
    return sha;
  }

  private putTree(tree: Tree): string {
    const entries = [...tree.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    const sha = sha1(`tree:${JSON.stringify(entries)}`);
    this.trees.set(sha, new Map(tree));
    return sha;
  }

  private putCommit(c: Commit): string {
    const sha = sha1(`commit:${c.tree}:${c.parents.join(",")}:${c.message}:${this.counter++}`);
    this.commits.set(sha, c);
    return sha;
  }

  /** Files at the current head (path -> content). */
  files(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    if (!this.head) return out;
    for (const [path, e] of this.trees.get(this.commits.get(this.head)!.tree)!) out.set(path, this.blobs.get(e.sha)!);
    return out;
  }

  /** Commit directly to the branch, like the AI pushing from its clone. null content deletes. */
  commitDirect(changes: Record<string, string | Uint8Array | null>, message = "claude: edit"): string {
    const tree: Tree = this.head ? new Map(this.trees.get(this.commits.get(this.head)!.tree)!) : new Map();
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) tree.delete(path);
      else tree.set(path, { sha: this.putBlob(typeof content === "string" ? utf8(content) : content), mode: "100644" });
    }
    const commit = this.putCommit({ tree: this.putTree(tree), parents: this.head ? [this.head] : [], message });
    this.head = commit;
    return commit;
  }

  /** Rewrite history: point the branch at a new root commit with the given files. */
  forcePush(files: Record<string, string>): void {
    const tree: Tree = new Map();
    for (const [p, c] of Object.entries(files)) tree.set(p, { sha: this.putBlob(utf8(c)), mode: "100644" });
    this.head = this.putCommit({ tree: this.putTree(tree), parents: [], message: "force" });
  }

  textAt(path: string): string | undefined {
    const b = this.files().get(path);
    return b ? new TextDecoder().decode(b) : undefined;
  }

  // ---------- HTTP ----------

  client(): HttpClient {
    return { request: (req) => this.handle(req) };
  }

  private res(status: number, body?: unknown, headers: Record<string, string> = {}): HttpResponse {
    return { status, headers, text: body === undefined ? "" : JSON.stringify(body) };
  }

  private isAncestor(ancestor: string, of: string): boolean {
    const seen = new Set<string>();
    const stack = [of];
    while (stack.length) {
      const c = stack.pop()!;
      if (c === ancestor) return true;
      if (seen.has(c)) continue;
      seen.add(c);
      stack.push(...(this.commits.get(c)?.parents ?? []));
    }
    return false;
  }

  async handle(req: HttpRequest): Promise<HttpResponse> {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    this.requests.push({ method: req.method, path: url.pathname + url.search });
    if (this.beforeRequest) await this.beforeRequest(req.method, path);
    if (this.failRate > 0 && this.rng() < this.failRate) throw new NetworkError("simulated network failure");
    if (req.method !== "GET") this.writeCount++;

    const prefix = `/repos/${this.owner}/${this.repo}`;
    if (!path.startsWith(prefix)) return this.res(404, { message: "Not Found" });
    const rest = path.slice(prefix.length);
    const body = req.body ? JSON.parse(req.body) : undefined;
    const empty = this.head === null;

    let m: RegExpMatchArray | null;
    if (req.method === "GET" && (m = rest.match(/^\/git\/ref\/heads\/(.+)$/))) {
      if (empty) return this.res(409, { message: "Git Repository is empty." });
      if (m[1] !== this.branch) return this.res(404, { message: "Not Found" });
      const etag = `"${this.head}"`;
      if (req.headers["If-None-Match"] === etag) return { status: 304, headers: { etag }, text: "" };
      return this.res(200, { ref: `refs/heads/${this.branch}`, object: { sha: this.head, type: "commit" } }, { etag });
    }
    if (req.method === "GET" && (m = rest.match(/^\/git\/commits\/([0-9a-f]+)$/))) {
      const c = this.commits.get(m[1]);
      if (!c) return this.res(404, {});
      return this.res(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) });
    }
    if (req.method === "GET" && (m = rest.match(/^\/git\/trees\/([0-9a-f]+)$/))) {
      const t = this.trees.get(m[1]);
      if (!t) return this.res(404, {});
      const recursive = url.searchParams.get("recursive") === "1";
      if (recursive && this.truncateRecursive) return this.res(200, { sha: m[1], tree: [], truncated: true });
      return this.res(200, { sha: m[1], tree: this.listTree(t, recursive), truncated: false });
    }
    if (req.method === "GET" && (m = rest.match(/^\/git\/blobs\/([0-9a-f]+)$/))) {
      const b = this.blobs.get(m[1]);
      if (!b) return this.res(404, {});
      if (req.binary) return { status: 200, headers: {}, text: "", bytes: b };
      return this.res(200, { sha: m[1], content: toBase64(b), encoding: "base64", size: b.length });
    }
    if (req.method === "POST" && rest === "/git/blobs") {
      if (empty) return this.res(409, { message: "Git Repository is empty." });
      const sha = this.putBlob(fromBase64(body.content));
      return this.res(201, { sha });
    }
    if (req.method === "POST" && rest === "/git/trees") {
      if (empty) return this.res(409, { message: "Git Repository is empty." });
      const tree: Tree = body.base_tree ? new Map(this.trees.get(body.base_tree) ?? []) : new Map();
      if (body.base_tree && !this.trees.has(body.base_tree)) return this.res(422, { message: "base_tree not found" });
      for (const e of body.tree as Array<{ path: string; mode: string; sha?: string | null; content?: string }>) {
        if (e.content !== undefined && e.sha !== undefined) return this.res(422, { message: "sha and content" });
        if (e.content !== undefined) tree.set(e.path, { sha: this.putBlob(utf8(e.content)), mode: e.mode });
        else if (e.sha === null) {
          if (!tree.has(e.path)) return this.res(422, { message: `cannot delete missing ${e.path}` });
          tree.delete(e.path);
        } else {
          if (!this.blobs.has(e.sha!)) return this.res(422, { message: "blob not found" });
          tree.set(e.path, { sha: e.sha!, mode: e.mode });
        }
      }
      return this.res(201, { sha: this.putTree(tree) });
    }
    if (req.method === "POST" && rest === "/git/commits") {
      if (!this.trees.has(body.tree)) return this.res(422, {});
      return this.res(201, { sha: this.putCommit({ tree: body.tree, parents: body.parents, message: body.message }) });
    }
    if (req.method === "PATCH" && (m = rest.match(/^\/git\/refs\/heads\/(.+)$/))) {
      if (m[1] !== this.branch || empty) return this.res(422, {});
      if (!this.commits.has(body.sha)) return this.res(422, {});
      if (!body.force && !this.isAncestor(this.head!, body.sha)) return this.res(422, { message: "Update is not a fast forward" });
      this.head = body.sha;
      return this.res(200, { object: { sha: body.sha } });
    }
    if (req.method === "PUT" && (m = rest.match(/^\/contents\/(.+)$/))) {
      if (!empty) return this.res(422, { message: "only used for init in tests" });
      this.commitDirect({ [m[1]]: fromBase64(body.content) }, body.message);
      return this.res(201, { commit: { sha: this.head } });
    }
    if (req.method === "GET" && (m = rest.match(/^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/))) {
      const [base, head] = [m[1], m[2]];
      if (!this.commits.has(base) || !this.commits.has(head)) return this.res(404, {});
      let status: string;
      if (base === head) status = "identical";
      else if (this.isAncestor(base, head)) status = "ahead";
      else if (this.isAncestor(head, base)) status = "behind";
      else status = "diverged";
      return this.res(200, { status });
    }
    return this.res(404, { message: `unhandled ${req.method} ${rest}` });
  }

  private listTree(t: Tree, recursive: boolean) {
    const out: Array<{ path: string; mode: string; type: string; sha: string; size?: number }> = [];
    const dirs = new Set<string>();
    for (const [path, e] of t) {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
      if (recursive || parts.length === 1) out.push({ path, mode: e.mode, type: "blob", sha: e.sha, size: this.blobs.get(e.sha)?.length ?? 0 });
    }
    for (const d of dirs) {
      if (!recursive && d.includes("/")) continue;
      // Non-recursive listing returns subtrees with their own sha
      const sub: Tree = new Map();
      for (const [path, e] of t) if (path.startsWith(`${d}/`)) sub.set(path.slice(d.length + 1), e);
      out.push({ path: d, mode: "040000", type: "tree", sha: this.putTree(sub) });
    }
    return out;
  }
}
