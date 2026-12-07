# Editing the vault repository outside Obsidian

Vault Git Sync is designed for other tools, such as AI agents or scripts, to edit the vault repository directly. Follow these rules so their edits and the devices stay in sync without conflicts or surprises. You can copy this file into the vault repository as `CLAUDE.md`, `AGENTS.md` or similar.

1. Run `git pull` before every change. Push to the branch configured in the plugin (usually `main`). **Never use `--force`.** If a push is rejected, `git pull --rebase` and push again.
2. One commit per task, with a short prefix naming the tool, for example `agent: add deadline to Meeting notes.md`.
3. Do not edit the `.obsidian/` folder or the `.vault-git-sync` file.
4. Do not change line endings or encodings: `git config core.autocrlf false`, and do not add a `.gitattributes` with `text=auto`.
5. Do not create files whose names differ from existing ones only by letter case or Unicode normalization (NFC/NFD).
6. Files named `Note (conflict YYYY-MM-DD abc1234).md` are conflict copies. Merge their content into the note before deleting them.
7. Use Obsidian link syntax between notes: `[[Note name]]`.
8. `.gitkeep` files keep otherwise empty folders in the repository. Leave them in place; delete one only together with its folder.
