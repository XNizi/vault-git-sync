import { type App, PluginSettingTab, Setting } from "obsidian";
import { t } from "./i18n";
import type VaultGitSyncPlugin from "./main";

export interface VaultGitSyncSettings {
  owner: string;
  repo: string;
  branch: string;
  /** Fine-grained token for now; GitHub App device flow comes in stage 5. */
  token: string;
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
  deviceName: "",
  enabled: false,
  deviceExcludes: "",
  syncPluginCode: false,
  pollSeconds: 10,
};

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
    const save = async () => {
      await this.plugin.saveSettings();
    };

    const tr = t();
    containerEl.createEl("p", { text: tr.settingsIntro });

    new Setting(containerEl)
      .setName(tr.enabledName)
      .setDesc(tr.enabledDesc)
      .addToggle((t) =>
        t.setValue(s.enabled).onChange(async (v) => {
          s.enabled = v;
          await save();
          this.plugin.restartScheduler();
        }),
      );

    new Setting(containerEl).setName(tr.ownerName).setDesc(tr.ownerDesc).addText((t) =>
      t.setValue(s.owner).onChange(async (v) => {
        s.owner = v.trim();
        await save();
      }),
    );
    new Setting(containerEl).setName(tr.repoName).addText((t) =>
      t.setValue(s.repo).onChange(async (v) => {
        s.repo = v.trim();
        await save();
      }),
    );
    new Setting(containerEl).setName(tr.branchName).addText((t) =>
      t.setValue(s.branch).onChange(async (v) => {
        s.branch = v.trim() || "main";
        await save();
      }),
    );
    new Setting(containerEl)
      .setName(tr.tokenName)
      .setDesc(tr.tokenDesc)
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.token).onChange(async (v) => {
          s.token = v.trim();
          await save();
        });
      });
    new Setting(containerEl)
      .setName(tr.deviceName)
      .setDesc(tr.deviceDesc)
      .addText((t) =>
        t.setValue(s.deviceName).onChange(async (v) => {
          s.deviceName = v.trim();
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(tr.pollName)
      .setDesc(tr.pollDesc)
      .addText((t) =>
        t.setValue(String(s.pollSeconds)).onChange(async (v) => {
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
      .addToggle((t) =>
        t.setValue(s.syncPluginCode).onChange(async (v) => {
          s.syncPluginCode = v;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(tr.excludesName)
      .setDesc(tr.excludesDesc)
      .addTextArea((t) =>
        t.setValue(s.deviceExcludes).onChange(async (v) => {
          s.deviceExcludes = v;
          await save();
        }),
      );
  }
}
