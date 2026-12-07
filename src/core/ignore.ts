import ignore from "ignore";
import { normalizePath } from "./paths";

export const PLUGIN_ID = "vault-git-sync";

export interface IgnoreOptions {
  configDir: string; // usually ".obsidian"
  pluginDir?: string; // our own folder (manifest.dir); defaults to <configDir>/plugins/vault-git-sync
  gitignore?: string; // contents of the vault's .gitignore, if any
  extraPatterns?: string[]; // per-device exclusions from settings
}

/**
 * Paths that are never synced, whatever .gitignore says. Our own plugin folder
 * holds the token and the sync state, so it can never reach the repository.
 */
export function hardExcludes(configDir: string, pluginDir?: string): string[] {
  return [
    `${normalizePath(pluginDir ?? `${configDir}/plugins/${PLUGIN_ID}`).replace(/\/+$/, "")}/`,
    // Enabled-plugin list stays per device: pulling it could disable this plugin
    // or enable desktop-only plugins on the phone
    `${configDir}/community-plugins.json`,
    `${configDir}/workspace.json`,
    `${configDir}/workspace-mobile.json`,
    `${configDir}/workspaces.json`,
    `${configDir}/cache/`,
    ".git/",
    ".trash/",
    ".DS_Store",
  ];
}

export type IgnoreMatcher = (path: string) => boolean;

export function buildIgnoreMatcher(options: IgnoreOptions): IgnoreMatcher {
  const hard = ignore().add(hardExcludes(options.configDir, options.pluginDir));
  const soft = ignore();
  if (options.gitignore) soft.add(options.gitignore);
  if (options.extraPatterns?.length) soft.add(options.extraPatterns);
  return (path: string) => {
    const p = normalizePath(path);
    if (!p) return true;
    if (hard.ignores(p)) return true;
    try {
      return soft.ignores(p);
    } catch {
      return false;
    }
  };
}
