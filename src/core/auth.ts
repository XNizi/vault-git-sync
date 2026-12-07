import { ApiError } from "./errors";
import type { HttpClient } from "./http";

/**
 * Sign-in with a GitHub App through the OAuth device flow, plus token refresh.
 * Device-flow tokens can be refreshed without a client secret, so nothing secret
 * ships in the plugin: the client ID is public.
 */

export interface StoredAuth {
  accessToken: string;
  /** Epoch ms; null when the token does not expire. */
  expiresAt: number | null;
  refreshToken: string | null;
  refreshExpiresAt: number | null;
  login?: string;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalSec: number;
  expiresAt: number;
}

export class AuthError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "AuthError";
  }
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

export class GitHubDeviceAuth {
  constructor(
    private readonly http: HttpClient,
    private readonly clientId: string,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly base = "https://github.com",
  ) {}

  private async post(path: string, body: Record<string, string>): Promise<TokenResponse> {
    const res = await this.http.request({
      method: "POST",
      url: `${this.base}${path}`,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status >= 500) throw new ApiError(res.status, "POST", path);
    try {
      return JSON.parse(res.text) as TokenResponse;
    } catch {
      throw new AuthError("bad_response", `Unexpected response from GitHub (${res.status})`);
    }
  }

  async start(): Promise<DeviceCode> {
    const data = (await this.post("/login/device/code", { client_id: this.clientId })) as TokenResponse & {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      expires_in?: number;
    };
    if (!data.device_code || !data.user_code) throw new AuthError(data.error ?? "device_code_failed", data.error_description);
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: data.verification_uri ?? "https://github.com/login/device",
      intervalSec: data.interval ?? 5,
      expiresAt: this.now() + (data.expires_in ?? 900) * 1000,
    };
  }

  /** Wait until the user approves the code in the browser. `isCancelled` stops waiting. */
  async waitForApproval(code: DeviceCode, isCancelled: () => boolean = () => false): Promise<StoredAuth> {
    let interval = code.intervalSec;
    while (this.now() < code.expiresAt) {
      await this.sleep(interval * 1000);
      if (isCancelled()) throw new AuthError("cancelled");
      const data = await this.post("/login/oauth/access_token", {
        client_id: this.clientId,
        device_code: code.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
      if (data.access_token) return this.toStored(data);
      switch (data.error) {
        case "authorization_pending":
          continue;
        case "slow_down":
          interval = data.interval ?? interval + 5;
          continue;
        default:
          throw new AuthError(data.error ?? "unknown", data.error_description);
      }
    }
    throw new AuthError("expired_token", "The code expired");
  }

  async refresh(refreshToken: string): Promise<StoredAuth> {
    const data = await this.post("/login/oauth/access_token", {
      client_id: this.clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (!data.access_token) throw new AuthError(data.error ?? "refresh_failed", data.error_description);
    return this.toStored(data);
  }

  private toStored(data: TokenResponse): StoredAuth {
    const t = this.now();
    return {
      accessToken: data.access_token as string,
      expiresAt: data.expires_in ? t + data.expires_in * 1000 : null,
      refreshToken: data.refresh_token ?? null,
      refreshExpiresAt: data.refresh_token_expires_in ? t + data.refresh_token_expires_in * 1000 : null,
    };
  }
}

/**
 * Hands out a valid access token, refreshing it shortly before it expires.
 * Only one refresh runs at a time; the new refresh token (it rotates) is saved.
 */
export class TokenProvider {
  private inflight: Promise<StoredAuth> | null = null;

  constructor(
    private readonly auth: GitHubDeviceAuth,
    private readonly load: () => StoredAuth | null,
    private readonly save: (a: StoredAuth | null) => Promise<void>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async token(): Promise<string> {
    const a = this.load();
    if (!a) throw new AuthError("not_signed_in");
    if (a.expiresAt === null || a.expiresAt - 5 * 60_000 > this.now()) return a.accessToken;
    return (await this.refreshNow()).accessToken;
  }

  /** Force a refresh (after a 401). Returns false when signing in again is needed. */
  async forceRefresh(): Promise<boolean> {
    try {
      await this.refreshNow();
      return true;
    } catch {
      return false;
    }
  }

  private refreshNow(): Promise<StoredAuth> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const a = this.load();
      if (!a?.refreshToken) throw new AuthError("sign_in_again");
      if (a.refreshExpiresAt !== null && a.refreshExpiresAt <= this.now()) throw new AuthError("sign_in_again");
      try {
        const next = { ...(await this.auth.refresh(a.refreshToken)), login: a.login };
        await this.save(next);
        return next;
      } catch (e) {
        if (e instanceof AuthError && (e.code === "bad_refresh_token" || e.code === "invalid_grant")) {
          throw new AuthError("sign_in_again");
        }
        throw e;
      }
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
}

export interface AccessibleRepo {
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

async function getJson<T>(http: HttpClient, token: string, path: string): Promise<T> {
  const res = await http.request({
    method: "GET",
    url: `https://api.github.com${path}`,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (res.status !== 200) throw new ApiError(res.status, "GET", path);
  return JSON.parse(res.text) as T;
}

/** Signed-in user's login. */
export async function fetchLogin(http: HttpClient, token: string): Promise<string> {
  return (await getJson<{ login: string }>(http, token, "/user")).login;
}

/** Repositories this GitHub App can reach for the signed-in user (where it is installed). */
export async function listAccessibleRepos(http: HttpClient, token: string): Promise<AccessibleRepo[]> {
  const out: AccessibleRepo[] = [];
  const installs = await getJson<{ installations: Array<{ id: number }> }>(http, token, "/user/installations?per_page=100");
  for (const inst of installs.installations) {
    for (let page = 1; page <= 10; page++) {
      const data = await getJson<{
        repositories: Array<{ name: string; full_name: string; private: boolean; default_branch: string; owner: { login: string } }>;
      }>(http, token, `/user/installations/${inst.id}/repositories?per_page=100&page=${page}`);
      for (const r of data.repositories) {
        out.push({ owner: r.owner.login, name: r.name, fullName: r.full_name, private: r.private, defaultBranch: r.default_branch });
      }
      if (data.repositories.length < 100) break;
    }
  }
  return out.sort((a, b) => a.fullName.localeCompare(b.fullName));
}
