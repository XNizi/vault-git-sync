import { type App, Modal, Notice, Platform, Plugin, Setting, TAbstractFile } from "obsidian";
import { MAX_FILE_BYTES, MOBILE_MAX_FILE_BYTES, type SyncReport, SyncEngine } from "../core/engine";
import { type AccessibleRepo, AuthError, GitHubDeviceAuth, type StoredAuth, TokenProvider, fetchLogin, listAccessibleRepos } from "../core/auth";
import { ApiError, NetworkError, errorMessage } from "../core/errors";
import { GitHubApi } from "../core/github";
import { buildIgnoreMatcher } from "../core/ignore";
import { DEFAULT_SCHEDULER, SyncPolicy } from "../core/scheduler";
import { ObsidianHttp, ObsidianVaultIO, PluginFolderStore } from "./obsidian-io";
import { GITHUB_APP_CLIENT_ID } from "./app-config";
import { t } from "./i18n";
import { DEFAULT_SETTINGS, type VaultGitSyncSettings, VaultGitSyncSettingTab } from "./settings";

type Status = "idle" | "syncing" | "pending" | "offline" | "error" | "paused" | "off";

class ConfirmModal extends Modal {
  private resolved = false;
  private closing = false;
  constructor(
    app: App,
    private readonly title: string,
    private readonly body: string,
    private readonly yes: string,
    private readonly no: string,
    private readonly resolve: (ok: boolean) => void,
  ) {
    super(app);
  }
  onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("p", { text: this.body });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(this.no).onClick(() => this.finish(false)))
      .addButton((b) =>
        b
          .setButtonText(this.yes)
          .setWarning()
          .onClick(() => this.finish(true)),
      );
  }
  finish(ok: boolean) {
    if (!this.resolved) {
      this.resolved = true;
      this.resolve(ok);
    }
    if (!this.closing) {
      this.closing = true;
      this.close();
    }
  }
  onClose() {
    // Closed by the user (X / Esc): answer "no", never close twice
    this.closing = true;
    this.finish(false);
  }
}

function confirm(app: App, title: string, body: string, yes: string, no: string, timeoutMs = 60_000): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = new ConfirmModal(app, title, body, yes, no, resolve);
    modal.open();
    window.setTimeout(() => modal.finish(false), timeoutMs);
  });
}

export default class VaultGitSyncPlugin extends Plugin {
  settings: VaultGitSyncSettings = { ...DEFAULT_SETTINGS };
  private policy = new SyncPolicy(DEFAULT_SCHEDULER);
  private statusEl: HTMLElement | null = null; // desktop only: mobile has no status bar
  private ribbonEl: HTMLElement | null = null;
  private lastStatus: Status | null = null;
  private lastStatusText = "";
  private running = false;
  private queued: { push: boolean; leaving: boolean; repair: boolean } | null = null;
  private pollHandle: number | null = null;
  private editHandle: number | null = null;
  private api: GitHubApi | null = null;
  private apiKey = "";
  private logLines: string[] = [];
  private lastReport: SyncReport | null = null;
  private readonly http = new ObsidianHttp();
  private auth: GitHubDeviceAuth | null = null;
  private tokens: TokenProvider | null = null;
  /** Mass deletion the user declined: not asked again (polling would show the dialog every few seconds). */
  private declinedDeletes: string | null = null;
  private approveHeldDeletes = false;
  private lastHeldNotice = "";
  private lastNotice = "";

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new VaultGitSyncSettingTab(this.app, this));
    // Custom status bar items are not supported on Obsidian mobile, so the ribbon
    // icon (tap = sync now, label = current state) works everywhere.
    this.ribbonEl = this.addRibbonIcon("refresh-cw", t().ribbonSync, () => this.requestSync({ push: true }));
    if (!Platform.isMobile) {
      this.statusEl = this.addStatusBarItem();
      this.statusEl.addClass("mod-clickable");
      this.registerDomEvent(this.statusEl, "click", () => this.requestSync({ push: true }));
    }
    this.setStatus(this.settings.enabled ? "idle" : "off");

    this.addCommand({ id: "sync-now", name: t().cmdSyncNow, callback: () => this.requestSync({ push: true }) });
    this.addCommand({ id: "show-status", name: t().cmdShowStatus, callback: () => new Notice(this.lastStatusText || t().noData) });
    this.addCommand({
      id: "repair",
      name: t().cmdRepair,
      callback: async () => {
        const ok = await confirm(
          this.app,
          t().repairTitle,
          t().repairBody,
          t().repairYes,
          t().cancel,
        );
        if (ok) this.requestSync({ push: true, repair: true });
      },
    });
    this.addCommand({
      id: "approve-held-deletes",
      name: t().cmdApproveDeletes,
      callback: () => {
        this.approveHeldDeletes = true;
        this.declinedDeletes = null;
        this.requestSync({ push: true });
      },
    });
    this.addCommand({
      id: "copy-log",
      name: t().cmdCopyLog,
      callback: async () => {
        const text = [`Vault Git Sync ${this.manifest.version}`, `last report: ${JSON.stringify(this.lastReport)}`, ...this.logLines].join("\n");
        await navigator.clipboard.writeText(text);
        new Notice(t().logCopied);
      },
    });

    const ownDir = this.manifest.dir ? `${this.manifest.dir}/` : null;
    const onEdit = (file: TAbstractFile) => {
      if (ownDir && file.path.startsWith(ownDir)) return;
      this.onLocalEdit();
    };
    this.registerEvent(this.app.vault.on("modify", onEdit));
    this.registerEvent(this.app.vault.on("create", onEdit));
    this.registerEvent(this.app.vault.on("delete", onEdit));
    this.registerEvent(this.app.vault.on("rename", onEdit));

    // Leaving the app: push now (iOS may suspend us). Coming back: pull now.
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!this.settings.enabled) return;
      if (document.visibilityState === "hidden") this.requestSync({ push: true, leaving: true });
      else this.requestSync({ push: this.policy.mayPush() });
    });

    this.app.workspace.onLayoutReady(() => {
      this.restartScheduler();
      if (this.settings.enabled) this.requestSync({ push: true });
    });
  }

  onunload() {
    if (this.pollHandle !== null) window.clearInterval(this.pollHandle);
    if (this.editHandle !== null) window.clearTimeout(this.editHandle);
  }

  async loadSettings() {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<VaultGitSyncSettings> | null) };
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  restartScheduler() {
    if (this.pollHandle !== null) window.clearInterval(this.pollHandle);
    this.pollHandle = null;
    if (!this.settings.enabled) {
      this.setStatus("off");
      return;
    }
    this.pollHandle = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      this.requestSync({ push: this.policy.mayPush() });
    }, Math.max(5, this.settings.pollSeconds) * 1000);
    this.registerInterval(this.pollHandle);
  }

  private onLocalEdit() {
    if (!this.settings.enabled) return;
    this.policy.noteLocalEdit();
    if (!this.running) this.setStatus("pending");
    if (this.editHandle !== null) window.clearTimeout(this.editHandle);
    const delay = Math.max(DEFAULT_SCHEDULER.editDebounceMs, this.policy.msUntilPushAllowed());
    this.editHandle = window.setTimeout(() => this.requestSync({ push: this.policy.mayPush() }), delay);
  }

  private log(message: string) {
    const line = `${new Date().toISOString()} ${message}`;
    this.logLines.push(line);
    if (this.logLines.length > 500) this.logLines.splice(0, this.logLines.length - 500);
  }

  private configured(): string | null {
    const s = this.settings;
    if (!s.owner || !s.repo || (!s.auth && !s.token)) return t().needRepo;
    if (!s.deviceName) return t().needDevice;
    return null;
  }

  requestSync(opts: { push: boolean; leaving?: boolean; repair?: boolean }) {
    const req = { push: opts.push, leaving: !!opts.leaving, repair: !!opts.repair };
    if (this.running) {
      this.queued = this.queued
        ? { push: this.queued.push || req.push, leaving: this.queued.leaving || req.leaving, repair: this.queued.repair || req.repair }
        : req;
      return;
    }
    void this.run(req);
  }

  private async run(req: { push: boolean; leaving: boolean; repair: boolean }): Promise<void> {
    const problem = this.configured();
    if (problem) {
      if (req.repair || req.push) new Notice(`Vault Git Sync: ${problem}`);
      return;
    }
    if (!this.policy.canSync()) {
      this.setStatus("paused");
      return;
    }
    this.running = true;
    this.setStatus("syncing");
    try {
      const { engine, io, matcher } = await this.buildEngine(req.repair);
      // Keep empty folders in Git with a hidden placeholder (invisible in Obsidian)
      await io.ensureFolderPlaceholders(matcher);
      const push = req.push && this.policy.mayPush(req.leaving);
      const report = await engine.sync({ pushLocalChanges: push });
      this.lastReport = report;
      this.policy.recordSync(report.writeRequests, report.pushed.length + report.deletedRemote.length > 0, report.deferred.length > 0);
      this.reportToUser(report);
      await this.reloadPluginsWithNewSettings([...report.pulled, ...report.merged]);
      this.setStatus(report.deferred.length > 0 ? "pending" : report.errors.length > 0 ? "error" : "idle");
    } catch (e) {
      this.log(`sync failed: ${errorMessage(e)}`);
      if (e instanceof ApiError && (e.status === 403 || e.status === 429)) {
        this.policy.recordRateLimit(e.retryAfterSec);
        this.setStatus("paused");
      } else if (e instanceof AuthError) {
        this.setStatus("error", t().signInAgain);
      } else if (e instanceof ApiError && e.status === 401) {
        this.setStatus("error", this.settings.auth ? t().signInAgain : t().tokenInvalid);
      } else if (e instanceof NetworkError) {
        this.setStatus("offline");
      } else {
        this.setStatus("error", errorMessage(e));
      }
    } finally {
      this.running = false;
      const next = this.queued;
      this.queued = null;
      if (next) window.setTimeout(() => this.requestSync(next), 250);
    }
  }

  private async buildEngine(repair: boolean): Promise<{ engine: SyncEngine; io: ObsidianVaultIO; matcher: (p: string) => boolean }> {
    const s = this.settings;
    const key = `${s.owner}/${s.repo}@${s.branch}#${s.auth ? "app" : s.token.slice(-6)}`;
    if (!this.api || this.apiKey !== key) {
      this.api = s.auth
        ? new GitHubApi(this.http, {
            owner: s.owner,
            repo: s.repo,
            branch: s.branch,
            token: () => this.tokenProvider().token(),
            onUnauthorized: () => this.tokenProvider().forceRefresh(),
          })
        : new GitHubApi(this.http, { owner: s.owner, repo: s.repo, branch: s.branch, token: s.token });
      this.apiKey = key;
    }
    const adapter = this.app.vault.adapter;
    const configDir = this.app.vault.configDir;
    const pluginDir = this.manifest.dir ?? `${configDir}/plugins/${this.manifest.id}`;
    const gitignore = (await adapter.exists(".gitignore")) ? await adapter.read(".gitignore") : undefined;
    const extra = s.deviceExcludes
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!s.syncPluginCode) extra.push(`${configDir}/plugins/*/main.js`, `${configDir}/plugins/*/styles.css`, `${configDir}/plugins/*/manifest.json`);
    const io = new ObsidianVaultIO(this.app);
    const matcher = buildIgnoreMatcher({ configDir, pluginDir, gitignore, extraPatterns: extra });
    const engine = new SyncEngine({
      api: this.api,
      vault: io,
      store: new PluginFolderStore(adapter, pluginDir),
      matcher,
      device: s.deviceName,
      conflictLabel: t().conflictLabel,
      configDir,
      backupDir: `${pluginDir}/backup`,
      repair,
      maxFileBytes: Platform.isMobile ? MOBILE_MAX_FILE_BYTES : MAX_FILE_BYTES,
      maxWriteRequests: this.policy.writeCapForSync(),
      log: (m) => this.log(m),
      confirmDeletes: (paths) => this.confirmMassDelete(paths),
    });
    return { engine, io, matcher };
  }

  /**
   * Plugins read their settings only when they load. When another device's
   * settings for a plugin arrive, let that plugin pick them up right away:
   * via onExternalSettingsChange (Obsidian API, 1.5.7+) when it implements it,
   * otherwise by reloading the plugin. Reloading uses app.plugins, which is not
   * part of the public API, so every step is guarded.
   */
  private async reloadPluginsWithNewSettings(pulled: string[]): Promise<void> {
    const prefix = `${this.app.vault.configDir}/plugins/`;
    const ids = new Set<string>();
    for (const path of pulled) {
      if (!path.startsWith(prefix) || !path.endsWith("/data.json")) continue;
      const id = path.slice(prefix.length, -"/data.json".length);
      if (id && !id.includes("/") && id !== this.manifest.id) ids.add(id);
    }
    if (ids.size === 0) return;
    const registry = (this.app as unknown as {
      plugins?: {
        plugins?: Record<string, { onExternalSettingsChange?: () => unknown }>;
        enabledPlugins?: Set<string>;
        disablePlugin?: (id: string) => Promise<unknown>;
        enablePlugin?: (id: string) => Promise<unknown>;
      };
    }).plugins;
    for (const id of ids) {
      try {
        const instance = registry?.plugins?.[id];
        if (!instance) continue; // not installed or not enabled here
        if (typeof instance.onExternalSettingsChange === "function") {
          await instance.onExternalSettingsChange();
        } else if (registry?.disablePlugin && registry.enablePlugin && registry.enabledPlugins?.has(id)) {
          await registry.disablePlugin(id);
          await registry.enablePlugin(id);
        }
        this.log(`reloaded settings of plugin ${id}`);
      } catch (e) {
        this.log(`could not reload plugin ${id}: ${errorMessage(e)}`);
      }
    }
  }

  // ---------- GitHub App sign-in ----------

  deviceAuth(): GitHubDeviceAuth {
    this.auth ??= new GitHubDeviceAuth(this.http, GITHUB_APP_CLIENT_ID);
    return this.auth;
  }

  private tokenProvider(): TokenProvider {
    this.tokens ??= new TokenProvider(
      this.deviceAuth(),
      () => this.settings.auth,
      async (a: StoredAuth | null) => {
        this.settings.auth = a;
        await this.saveSettings();
      },
    );
    return this.tokens;
  }

  async completeSignIn(auth: StoredAuth): Promise<void> {
    let login = "?";
    try {
      login = await fetchLogin(this.http, auth.accessToken);
    } catch {
      /* the login name is only shown in the settings */
    }
    this.settings.auth = { ...auth, login };
    await this.saveSettings();
    this.api = null;
    new Notice(`Vault Git Sync: ${t().signedInNotice(login)}`);
    this.restartScheduler();
  }

  async signOut(): Promise<void> {
    this.settings.auth = null;
    await this.saveSettings();
    this.api = null;
    this.restartScheduler();
  }

  async accessibleRepos(): Promise<AccessibleRepo[]> {
    return listAccessibleRepos(this.http, await this.tokenProvider().token());
  }

  private async confirmMassDelete({ local, remote }: { local: string[]; remote: string[] }): Promise<boolean> {
    if (this.approveHeldDeletes) {
      this.approveHeldDeletes = false;
      return true;
    }
    const signature = JSON.stringify([[...local].sort(), [...remote].sort()]);
    if (this.declinedDeletes === signature) return false;
    const ok = await confirm(
      this.app,
      t().massDeleteTitle,
      t().massDeleteBody(local.length, remote.length),
      t().delete,
      t().hold,
    );
    if (!ok) {
      this.declinedDeletes = signature;
      new Notice(`Vault Git Sync: ${t().deletesHeld}`, 10_000);
    }
    return ok;
  }

  private reportToUser(r: SyncReport) {
    const parts: string[] = [];
    if (r.conflictCopies.length) parts.push(t().noticeConflict(r.conflictCopies.length, r.conflictCopies.join(", ")));
    if ((r.heldDeletes.local.length || r.heldDeletes.remote.length) && this.lastHeldNotice !== JSON.stringify(r.heldDeletes)) {
      this.lastHeldNotice = JSON.stringify(r.heldDeletes);
      parts.push(t().noticeHeld);
    }
    if (r.errors.length) parts.push(t().noticeErrors(r.errors.map((e) => `${e.path}: ${e.error}`).join("; ")));
    if (r.warnings.length) parts.push(r.warnings.join("; "));
    if (r.repairMode) parts.push(t().noticeRepair);
    this.log(`sync: pulled ${r.pulled.length}, pushed ${r.pushed.length}, merged ${r.merged.length}, deferred ${r.deferred.length}, writes ${r.writeRequests}`);
    // Polling runs every few seconds: show a message only when it changes
    const message = parts.join(" · ");
    if (message && message !== this.lastNotice) new Notice(`Vault Git Sync: ${message}`, 10_000);
    this.lastNotice = message;
  }

  private setStatus(status: Status, detail?: string) {
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const text: Record<Status, string> = {
      idle: t().statusIdle(time),
      syncing: t().statusSyncing,
      pending: t().statusPending,
      offline: t().statusOffline,
      error: `${t().statusError} ${detail ?? ""}`.trim(),
      paused: t().statusPaused(Math.ceil(this.policy.pausedForMs() / 60000)),
      off: t().statusOff,
    };
    this.statusEl?.setText(text[status]);
    if (detail) this.statusEl?.setAttr("aria-label", detail);
    this.ribbonEl?.setAttr("aria-label", `${t().ribbonSync} (${text[status]})`);
    this.lastStatusText = detail ? `${text[status]}: ${detail}` : text[status];
    // On mobile there is no status bar: announce only changes into a problem state
    const problem = status === "error" || status === "offline" || status === "paused";
    if (Platform.isMobile && problem && this.lastStatus !== status) new Notice(`Vault Git Sync: ${this.lastStatusText}`);
    this.lastStatus = status;
  }
}
