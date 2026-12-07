import { fromBase64, toBase64 } from "./bytes";
import { ApiError, NonFastForwardError, TruncatedTreeError } from "./errors";
import type { HttpClient, HttpResponse } from "./http";
import { encodePathSegments } from "./paths";

export interface RepoConfig {
  owner: string;
  repo: string;
  branch: string;
  /** A fixed token, or a function returning a fresh one (GitHub App sign-in). */
  token: string | (() => Promise<string>);
  /** Called once after a 401; return true if a retry with a new token makes sense. */
  onUnauthorized?: () => Promise<boolean>;
  baseUrl?: string; // default https://api.github.com
}

export interface TreeEntry {
  path: string; // as stored on GitHub (not normalized)
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
}

export interface NewTreeEntry {
  path: string;
  /** Existing blob sha, or null to delete the path. Omit when `content` is given. */
  sha?: string | null;
  /** Inline UTF-8 text content: saves one write request per file (GitHub write limits). */
  content?: string;
  mode?: string;
}

export type HeadState = { kind: "ok"; sha: string } | { kind: "empty-repo" } | { kind: "missing-branch" };

export type Relation = "identical" | "ahead" | "behind" | "diverged";

/** Thin, typed wrapper over the GitHub REST endpoints we use. No sync logic here. */
export class GitHubApi {
  private readonly base: string;
  private headEtag: string | null = null;
  private headCached: string | null = null;

  constructor(
    private readonly http: HttpClient,
    private readonly cfg: RepoConfig,
  ) {
    this.base = (cfg.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  }

  get repoKey(): string {
    return `${this.cfg.owner}/${this.cfg.repo}@${this.cfg.branch}`;
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.cfg.owner)}/${encodeURIComponent(this.cfg.repo)}${suffix}`;
  }

  private async call(
    method: "GET" | "POST" | "PATCH" | "PUT",
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    binary = false,
    retried = false,
  ): Promise<HttpResponse> {
    const token = typeof this.cfg.token === "function" ? await this.cfg.token() : this.cfg.token;
    const res = await this.http.request({
      binary,
      method,
      url: this.base + path,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !retried && this.cfg.onUnauthorized && (await this.cfg.onUnauthorized())) {
      return this.call(method, path, body, extraHeaders, binary, true);
    }
    return res;
  }

  private fail(res: HttpResponse, method: string, path: string): never {
    const retry = Number(res.headers["retry-after"]);
    let retryAfter = Number.isFinite(retry) && retry > 0 ? retry : undefined;
    if (retryAfter === undefined && res.headers["x-ratelimit-remaining"] === "0") {
      const reset = Number(res.headers["x-ratelimit-reset"]);
      if (Number.isFinite(reset)) retryAfter = Math.max(1, Math.ceil(reset - Date.now() / 1000));
    }
    throw new ApiError(res.status, method, path, retryAfter);
  }

  private json<T>(res: HttpResponse): T {
    return JSON.parse(res.text) as T;
  }

  /**
   * Current branch head. Uses ETag, so an unchanged branch costs a 304 that does
   * not count against the rate limit. "no-cache" stops the device's HTTP cache
   * from answering with a stale head (GitHub sends max-age=60).
   */
  async getHead(): Promise<HeadState> {
    const path = this.repoPath(`/git/ref/heads/${encodePathSegments(this.cfg.branch)}`);
    const headers: Record<string, string> = { "Cache-Control": "no-cache" };
    if (this.headEtag && this.headCached) headers["If-None-Match"] = this.headEtag;
    const res = await this.call("GET", path, undefined, headers);
    if (res.status === 304 && this.headCached) return { kind: "ok", sha: this.headCached };
    if (res.status === 409) return this.resetHead({ kind: "empty-repo" });
    if (res.status === 404) return this.resetHead({ kind: "missing-branch" });
    if (res.status !== 200) this.fail(res, "GET", path);
    const data = this.json<{ object?: { sha?: string } } | Array<unknown>>(res);
    // A missing ref can come back as an array of refs sharing the prefix
    if (Array.isArray(data) || !data.object?.sha) return this.resetHead({ kind: "missing-branch" });
    this.headEtag = res.headers["etag"] ?? null;
    this.headCached = data.object.sha;
    return { kind: "ok", sha: data.object.sha };
  }

  private resetHead(state: HeadState): HeadState {
    this.headEtag = null;
    this.headCached = null;
    return state;
  }

  async getCommit(sha: string): Promise<{ sha: string; treeSha: string; parents: string[] }> {
    const path = this.repoPath(`/git/commits/${sha}`);
    const res = await this.call("GET", path);
    if (res.status !== 200) this.fail(res, "GET", path);
    const data = this.json<{ sha: string; tree: { sha: string }; parents: Array<{ sha: string }> }>(res);
    return { sha: data.sha, treeSha: data.tree.sha, parents: data.parents.map((p) => p.sha) };
  }

  /**
   * Full recursive tree. If GitHub truncates the recursive listing (very large
   * repos), fall back to walking folder by folder instead of guessing.
   */
  async getTree(treeSha: string): Promise<TreeEntry[]> {
    const data = await this.fetchTree(treeSha, true);
    if (!data.truncated) return data.tree;
    return this.walkTree(treeSha, "");
  }

  private async fetchTree(treeSha: string, recursive: boolean): Promise<{ tree: TreeEntry[]; truncated?: boolean }> {
    const path = this.repoPath(`/git/trees/${treeSha}${recursive ? "?recursive=1" : ""}`);
    const res = await this.call("GET", path);
    if (res.status !== 200) this.fail(res, "GET", path);
    return this.json<{ tree: TreeEntry[]; truncated?: boolean }>(res);
  }

  private async walkTree(treeSha: string, prefix: string): Promise<TreeEntry[]> {
    const data = await this.fetchTree(treeSha, false);
    if (data.truncated) throw new TruncatedTreeError();
    const out: TreeEntry[] = [];
    for (const entry of data.tree) {
      const full = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.type === "tree") {
        out.push({ ...entry, path: full });
        out.push(...(await this.walkTree(entry.sha, full)));
      } else {
        out.push({ ...entry, path: full });
      }
    }
    return out;
  }

  /** Raw bytes of a blob (no base64 JSON: half the transfer, matters on iOS). */
  async getBlob(sha: string): Promise<Uint8Array> {
    const path = this.repoPath(`/git/blobs/${sha}`);
    const res = await this.call("GET", path, undefined, { Accept: "application/vnd.github.raw+json" }, true);
    if (res.status !== 200) this.fail(res, "GET", path);
    if (res.bytes) return res.bytes;
    // Fallback if a transport ignored the raw request and sent JSON
    const data = this.json<{ content: string; encoding: string }>(res);
    if (data.encoding !== "base64") throw new Error(`Unexpected blob encoding ${data.encoding}`);
    return fromBase64(data.content);
  }

  async createBlob(content: Uint8Array): Promise<string> {
    const path = this.repoPath(`/git/blobs`);
    const res = await this.call("POST", path, { content: toBase64(content), encoding: "base64" });
    if (res.status !== 201 && res.status !== 200) this.fail(res, "POST", path);
    return this.json<{ sha: string }>(res).sha;
  }

  async createTree(baseTree: string | null, entries: NewTreeEntry[]): Promise<string> {
    const path = this.repoPath(`/git/trees`);
    const body: Record<string, unknown> = {
      tree: entries.map((e) =>
        e.content !== undefined
          ? { path: e.path, mode: e.mode ?? "100644", type: "blob", content: e.content }
          : { path: e.path, mode: e.mode ?? "100644", type: "blob", sha: e.sha ?? null },
      ),
    };
    if (baseTree) body.base_tree = baseTree;
    const res = await this.call("POST", path, body);
    if (res.status !== 201 && res.status !== 200) this.fail(res, "POST", path);
    return this.json<{ sha: string }>(res).sha;
  }

  async createCommit(message: string, treeSha: string, parents: string[]): Promise<string> {
    const path = this.repoPath(`/git/commits`);
    const res = await this.call("POST", path, { message, tree: treeSha, parents });
    if (res.status !== 201 && res.status !== 200) this.fail(res, "POST", path);
    return this.json<{ sha: string }>(res).sha;
  }

  /**
   * Move the branch without force. GitHub answers 422 both for "not a fast-forward"
   * and for abuse limits, so on 422 we re-read the ref: if it moved, someone else
   * pushed (restart the sync); if not, it is a real error (back off).
   */
  async updateRef(commitSha: string, expectedParent: string): Promise<void> {
    const path = this.repoPath(`/git/refs/heads/${encodePathSegments(this.cfg.branch)}`);
    const res = await this.call("PATCH", path, { sha: commitSha, force: false });
    if (res.status === 422 || res.status === 409) {
      this.resetHead({ kind: "empty-repo" });
      const now = await this.getHead();
      if (now.kind === "ok" && now.sha === commitSha) return; // our update did land
      if (now.kind !== "ok" || now.sha !== expectedParent) throw new NonFastForwardError();
      this.fail(res, "PATCH", path);
    }
    if (res.status !== 200) this.fail(res, "PATCH", path);
    this.headCached = commitSha;
    this.headEtag = null;
  }

  /**
   * The Git Data API cannot write into an empty repository, so the first commit is
   * made through the Contents API with a small marker file. Returns the new head.
   */
  async initializeEmptyRepo(markerPath: string, content: Uint8Array): Promise<string> {
    const path = this.repoPath(`/contents/${encodePathSegments(markerPath)}`);
    const res = await this.call("PUT", path, {
      message: "Initialize vault sync",
      content: toBase64(content),
      branch: this.cfg.branch,
    });
    if (res.status === 422 || res.status === 409) throw new NonFastForwardError();
    if (res.status !== 201 && res.status !== 200) this.fail(res, "PUT", path);
    const sha = this.json<{ commit: { sha: string } }>(res).commit.sha;
    this.headCached = sha;
    this.headEtag = null;
    return sha;
  }

  /** How `head` relates to `base`. Null when `base` no longer exists (history rewritten). */
  async compare(base: string, head: string): Promise<Relation | null> {
    if (base === head) return "identical";
    const path = this.repoPath(`/compare/${base}...${head}?per_page=1`);
    const res = await this.call("GET", path);
    if (res.status === 404) return null;
    if (res.status !== 200) this.fail(res, "GET", path);
    return this.json<{ status: Relation }>(res).status;
  }
}
