import { type App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import { AuthError, type StoredAuth } from "../core/auth";
import { errorMessage } from "../core/errors";
import { GITHUB_APP_INSTALL_URL } from "./app-config";
import { t } from "./i18n";
import type VaultGitSyncPlugin from "./main";

export interface VaultGitSyncSettings {
  owner: string;
  repo: string;
  branch: string;
  /** Manual fine-grained token, used only when not signed in with the GitHub App. */
  token: string;
  /** GitHub App sign-in (device flow). Stays on this device only. */
  auth: StoredAuth | null;
  /** Required, unique per device: used in commit messages. */
  deviceName: string;
  enabled: boolean;
  /** Extra exclusions for this device only (gitignore syntax, one per line). */
  deviceExcludes: string;
  /** Sync other plugins' code (main.js, styles.css, manifest.json). Settings always sync. */
  syncPluginCode: boolean;
  pollSeconds: number;
}

export const DEFAULT_SETTINGS: VaultGitSyncSettings = {
  owner: "",
  repo: "",
  branch: "main",
  token: "",
  auth: null,
  deviceName: "",
  enabled: false,
  deviceExcludes: "",
  syncPluginCode: false,
  pollSeconds: 10,
};

/** Shows the device code and waits for approval on GitHub. */
export class SignInModal extends Modal {
  private cancelled = false;
  constructor(
    app: App,
    private readonly plugin: VaultGitSyncPlugin,
    private readonly onDone: () => void,
  ) {
    super(app);
  }

  async onOpen() {
    const tr = t();
    this.titleEl.setText(tr.signInTitle);
    const status = this.contentEl.createEl("p", { text: tr.repoLoading });
    try {
      const code = await this.plugin.deviceAuth().start();
      status.remove();
      this.contentEl.createEl("p", { text: tr.signInStep1 });
      this.contentEl.createEl("div", { text: code.userCode, cls: "vault-git-sync-code" });
      this.contentEl.createEl("p", { text: tr.signInStep2 });
      new Setting(this.contentEl).addButton((b) =>
        b
          .setButtonText(tr.copyAndOpen)
          .setCta()
          .onClick(async () => {
            try {
              await navigator.clipboard.writeText(code.userCode);
            } catch {
              /* copying is a convenience */
            }
            window.open(code.verificationUri);
          }),
      );
      this.contentEl.createEl("p", { text: tr.waiting });
      const auth = await this.plugin.deviceAuth().waitForApproval(code, () => this.cancelled);
      await this.plugin.completeSignIn(auth);
      this.close();
      this.onDone();
    } catch (e) {
      if (e instanceof AuthError && e.code === "cancelled") return;
      new Notice(`Vault Git Sync: ${tr.signInFailed(errorMessage(e))}`, 10_000);
      this.close();
    }
  }

  onClose() {
    this.cancelled = true;
    this.contentEl.empty();
  }
}

export class VaultGitSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: VaultGitSyncPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const tr = t();
    const save = async () => {
      await this.plugin.saveSettings();
    };

    containerEl.createEl("p", { text: tr.settingsIntro });

    new Setting(containerEl)
      .setName(tr.enabledName)
      .setDesc(tr.enabledDesc)
      .addToggle((tg) =>
        tg.setValue(s.enabled).onChange(async (v) => {
          s.enabled = v;
          await save();
          this.plugin.restartScheduler();
        }),
      );

    // Account
    const account = new Setting(containerEl).setName(tr.accountName);
    if (s.auth) {
      account.setDesc(tr.signedInAs(s.auth.login ?? "?")).addButton((b) =>
        b.setButtonText(tr.signOut).onClick(async () => {
          await this.plugin.signOut();
          this.display();
        }),
      );
    } else {
      account.setDesc(tr.signedOutDesc).addButton((b) =>
        b
          .setButtonText(tr.signIn)
          .setCta()
          .onClick(() => new SignInModal(this.app, this.plugin, () => this.display()).open()),
      );
    }

    // Repository
    if (s.auth) {
      const repoSetting = new Setting(containerEl).setName(tr.repoPickName).setDesc(tr.repoPickDesc);
      repoSetting.addDropdown((dd) => {
        const current = s.owner && s.repo ? `${s.owner}/${s.repo}` : "";
        dd.addOption("", tr.repoLoading);
        dd.setValue("");
        dd.setDisabled(true);
        void this.plugin
          .accessibleRepos()
          .then((repos) => {
            dd.selectEl.empty();
            dd.addOption("", tr.repoPickNone);
            for (const r of repos) dd.addOption(r.fullName, `${r.fullName}${r.private ? "" : " (public)"}`);
            if (current && !repos.some((r) => r.fullName === current)) dd.addOption(current, current);
            dd.setValue(current);
            dd.setDisabled(false);
          })
          .catch((e) => {
            dd.selectEl.empty();
            dd.addOption(current, current || errorMessage(e));
            dd.setValue(current);
          });
        dd.onChange(async (v) => {
          const [owner, repo] = v.split("/");
          s.owner = owner ?? "";
          s.repo = repo ?? "";
          await save();
          this.plugin.restartScheduler();
        });
      });
      repoSetting.addButton((b) => b.setButtonText(tr.refresh).onClick(() => this.display()));
      repoSetting.addButton((b) => b.setButtonText(tr.addRepo).onClick(() => window.open(GITHUB_APP_INSTALL_URL)));
    } else {
      new Setting(containerEl).setName(tr.ownerName).setDesc(tr.ownerDesc).addText((tx) =>
        tx.setValue(s.owner).onChange(async (v) => {
          s.owner = v.trim();
          await save();
        }),
      );
      new Setting(containerEl).setName(tr.repoName).addText((tx) =>
        tx.setValue(s.repo).onChange(async (v) => {
          s.repo = v.trim();
          await save();
        }),
      );
    }

    new Setting(containerEl).setName(tr.branchName).addText((tx) =>
      tx.setValue(s.branch).onChange(async (v) => {
        s.branch = v.trim() || "main";
        await save();
      }),
    );
    new Setting(containerEl)
      .setName(tr.deviceName)
      .setDesc(tr.deviceDesc)
      .addText((tx) =>
        tx.setValue(s.deviceName).onChange(async (v) => {
          s.deviceName = v.trim();
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(tr.pollName)
      .setDesc(tr.pollDesc)
      .addText((tx) =>
        tx.setValue(String(s.pollSeconds)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 5) {
            s.pollSeconds = n;
            await save();
            this.plugin.restartScheduler();
          }
        }),
      );
    new Setting(containerEl)
      .setName(tr.pluginCodeName)
      .setDesc(tr.pluginCodeDesc)
      .addToggle((tg) =>
        tg.setValue(s.syncPluginCode).onChange(async (v) => {
          s.syncPluginCode = v;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(tr.excludesName)
      .setDesc(tr.excludesDesc)
      .addTextArea((ta) =>
        ta.setValue(s.deviceExcludes).onChange(async (v) => {
          s.deviceExcludes = v;
          await save();
        }),
      );
    if (!s.auth) {
      new Setting(containerEl)
        .setName(tr.manualTokenName)
        .setDesc(tr.manualTokenDesc)
        .addText((tx) => {
          tx.inputEl.type = "password";
          tx.setValue(s.token).onChange(async (v) => {
            s.token = v.trim();
            await save();
          });
        });
    }
  }
}
