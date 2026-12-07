# Vault Git Sync

Sync an Obsidian vault with a private GitHub repository through the GitHub API, on desktop and mobile, without losing edits.

The vault lives in an ordinary Git repository, so other tools (including AI agents) can read and edit your notes there even when all your devices are off. Their changes arrive in Obsidian a few seconds after you open it.

> **Status: beta.** The sync engine is covered by an extensive test suite (see below), but the plugin has not yet been used for long on real devices. Test it on a copy of your vault first and keep backups.

## How it works

- No Git on your device: the plugin talks to the GitHub REST API, so it works on iPhone and Android too.
- Every sync takes a snapshot of the branch, decides per file what to do, writes local changes, and makes **one commit** that moves the branch **without force**. If someone else pushed in the meantime, the sync starts over: nothing is overwritten silently.
- **Conflicts:** edits to different parts of a note are merged (3-way merge). Overlapping edits keep both versions: yours stays in place, the other one is saved next to it as `Note (conflict 2026-12-07 ab12cd3).md`, and both are committed.
- **An edit always wins over a deletion.** Local deletions go to the Obsidian trash.
- **Checksums everywhere:** every download, write and upload is verified with Git's blob hash.
- **Safety brakes:** many deletions at once (more than 10 and more than 20% of files) wait for your confirmation; files that cannot be read, are too large, or have names that clash only by letter case are skipped, never treated as deleted.
- **Near-live:** remote changes are checked every 10 seconds while Obsidian is open (an unchanged branch costs one request that does not count against GitHub's rate limit). Your edits are pushed a few seconds after you stop typing, at most one commit every 30 seconds to stay within GitHub's write limits, and right away when you leave the app.
- **Empty folders** are kept with a hidden `.gitkeep` file (Git stores only files; Obsidian does not show dotfiles). When a folder is deleted on another device, it disappears here too.
- Settings of other plugins (`data.json`) are synced; their code only if you turn it on. The list of enabled plugins stays per device.

## Requirements and network use

- **A GitHub account is required**, with a repository for the vault (private recommended).
- **Network use:** the plugin connects only to GitHub: `github.com` for signing in and `api.github.com` to download and upload the files of your vault to the repository you choose. It sends nothing anywhere else. There is no telemetry and there are no ads.
- Your GitHub sign-in (access and refresh token) or manual token is stored locally in this plugin's settings on each device. Access tokens expire after 8 hours and are refreshed automatically. The plugin's own folder is always excluded from sync, so the token never reaches the repository.
- The plugin does not access files outside your vault.

## Setup

1. Create a repository on GitHub for your vault (private recommended). It can be empty.
2. Install the plugin (see below), open its settings and choose **Sign in with GitHub**. Enter the code on GitHub and approve. On first use GitHub asks you to install the Vault Git Sync app: choose **Only select repositories** and pick your vault repository. The plugin can reach only the repositories you select there.
3. Pick the repository from the list, and set a **device name** (different on each device, for example `phone` and `laptop`).

   Alternatively, without signing in: a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) with access to only that repository and **Contents: Read and write**, entered under *Manual token*.
4. Turn on **Enabled**.

Do not use this together with another sync for the same vault (iCloud, Obsidian Sync, Git plugins).

### Installing before it is in the community directory

With [BRAT](https://github.com/TfTHacker/obsidian42-brat): *Add beta plugin* → `XNizi/vault-git-sync`.

Manually: download `main.js` and `manifest.json` from the [latest release](https://github.com/XNizi/vault-git-sync/releases) into `<vault>/.obsidian/plugins/vault-git-sync/`.

## Commands

- **Sync now** (also the ribbon icon; on desktop the status bar item)
- **Show sync status**
- **Repair sync**: compares everything without history; nothing is deleted or overwritten, differences become conflict copies
- **Apply held-back deletions**
- **Copy diagnostic log** (never contains the token)

## Editing the repository from elsewhere (AI agents, scripts)

See [`docs/editing-the-repository.md`](docs/editing-the-repository.md) for the rules that keep edits made outside Obsidian safe.

## Development

```bash
npm install
npm test          # unit, scenario and randomized tests
npm run build     # typecheck + main.js
```

The randomized test simulates a phone (case-sensitive file system), a laptop (case-insensitive) and an external editor working on the same files in random order with network failures and concurrent pushes, and checks that all copies converge and that no written content is ever lost. More runs:

```bash
SIM_SEEDS=400 SIM_STEPS=300 npx vitest run test/random.test.ts
```

## License

[MIT](LICENSE)
