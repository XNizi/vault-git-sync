import { describe, expect, it } from "vitest";
import { AuthError, GitHubDeviceAuth, type StoredAuth, TokenProvider } from "../src/core/auth";
import { GitHubApi } from "../src/core/github";
import type { HttpClient, HttpRequest, HttpResponse } from "../src/core/http";

function fakeGitHubAuth(script: Array<Record<string, unknown>>) {
  const calls: Array<{ url: string; body: Record<string, string> }> = [];
  const http: HttpClient = {
    async request(req: HttpRequest): Promise<HttpResponse> {
      const body = JSON.parse(req.body ?? "{}");
      calls.push({ url: req.url, body });
      if (req.url.endsWith("/login/device/code")) {
        return { status: 200, headers: {}, text: JSON.stringify({ device_code: "dev", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900 }) };
      }
      const next = script.shift() ?? { error: "authorization_pending" };
      return { status: 200, headers: {}, text: JSON.stringify(next) };
    },
  };
  return { http, calls };
}

describe("GitHub App device flow", () => {
  it("waits for approval, honours slow_down, and needs no client secret", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const { http, calls } = fakeGitHubAuth([
      { error: "authorization_pending" },
      { error: "slow_down", interval: 10 },
      { access_token: "ghu_x", expires_in: 28800, refresh_token: "ghr_y", refresh_token_expires_in: 15897600 },
    ]);
    const auth = new GitHubDeviceAuth(http, "Iv-test", () => now, async (ms) => {
      sleeps.push(ms);
      now += ms;
    });
    const code = await auth.start();
    expect(code.userCode).toBe("ABCD-1234");
    const stored = await auth.waitForApproval(code);
    expect(stored.accessToken).toBe("ghu_x");
    expect(stored.refreshToken).toBe("ghr_y");
    expect(sleeps).toEqual([5000, 5000, 10000]);
    for (const c of calls) expect(c.body).not.toHaveProperty("client_secret");
  });

  it("reports a denied or expired code", async () => {
    const { http } = fakeGitHubAuth([{ error: "access_denied" }]);
    const auth = new GitHubDeviceAuth(http, "Iv-test", () => 0, async () => {});
    await expect(auth.waitForApproval(await auth.start())).rejects.toMatchObject({ code: "access_denied" });
  });
});

describe("TokenProvider", () => {
  it("refreshes shortly before expiry, once, and saves the rotated refresh token", async () => {
    let now = 1_000_000;
    let stored: StoredAuth | null = { accessToken: "old", expiresAt: now + 60_000, refreshToken: "r1", refreshExpiresAt: now + 1e9, login: "me" };
    let refreshCalls = 0;
    const http: HttpClient = {
      async request(req) {
        refreshCalls++;
        const body = JSON.parse(req.body ?? "{}");
        expect(body.grant_type).toBe("refresh_token");
        expect(body.refresh_token).toBe("r1");
        expect(body).not.toHaveProperty("client_secret");
        await new Promise((r) => setTimeout(r, 5));
        return { status: 200, headers: {}, text: JSON.stringify({ access_token: "new", expires_in: 28800, refresh_token: "r2", refresh_token_expires_in: 15897600 }) };
      },
    };
    const provider = new TokenProvider(
      new GitHubDeviceAuth(http, "Iv-test", () => now),
      () => stored,
      async (a) => {
        stored = a;
      },
      () => now,
    );
    const [a, b] = await Promise.all([provider.token(), provider.token()]);
    expect([a, b]).toEqual(["new", "new"]);
    expect(refreshCalls).toBe(1);
    expect(stored?.refreshToken).toBe("r2");
    expect(stored?.login).toBe("me");
  });

  it("asks to sign in again when the refresh token expired", async () => {
    const now = 5_000;
    const stored: StoredAuth = { accessToken: "a", expiresAt: 0, refreshToken: "r", refreshExpiresAt: 1_000 };
    const provider = new TokenProvider(new GitHubDeviceAuth({ request: async () => ({ status: 500, headers: {}, text: "" }) }, "x"), () => stored, async () => {}, () => now);
    await expect(provider.token()).rejects.toBeInstanceOf(AuthError);
  });
});

describe("GitHubApi with a refreshing token", () => {
  it("retries once with a new token after 401", async () => {
    let token = "expired";
    const seen: string[] = [];
    const http: HttpClient = {
      async request(req) {
        seen.push(req.headers.Authorization);
        if (req.headers.Authorization === "Bearer expired") return { status: 401, headers: {}, text: "{}" };
        return { status: 200, headers: {}, text: JSON.stringify({ object: { sha: "a".repeat(40) } }) };
      },
    };
    const api = new GitHubApi(http, {
      owner: "o",
      repo: "r",
      branch: "main",
      token: async () => token,
      onUnauthorized: async () => {
        token = "fresh";
        return true;
      },
    });
    const head = await api.getHead();
    expect(head).toEqual({ kind: "ok", sha: "a".repeat(40) });
    expect(seen).toEqual(["Bearer expired", "Bearer fresh"]);
  });
});
