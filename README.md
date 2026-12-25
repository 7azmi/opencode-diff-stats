# opencode-diff-stats

An OpenCode TUI plugin that keeps git code-change metrics visible in every session.

## What it shows

- **Prompt footer:** total added/removed lines and current lines in changed files.
- **Sidebar "Changes" panel:** per-file status, added/removed lines, and current line count.
- **Toast after each edit:** the changed file and its added/removed/current lines.

```
Changes 2 files
+14 -3 · 238 lines
M server.mjs      +12 -2  230L
A bot/src/db.js   +2 -1   8L
```

The plugin reads git diffs only. If the current folder is not a git repository,
it shows `not a git repo · run git init` instead of tracking non-git edits.

## Install

Clone this repository directly into your global OpenCode plugins directory:

```sh
git clone https://github.com/7azmi/opencode-diff-stats \
  ~/.config/opencode/plugins/diff-stats
```

Reload OpenCode (`/reload` in the TUI, or reopen it). The plugin is global, so
it is available in every project and session.

## Configuration

Edit the constants at the top of `tui.tsx`:

```ts
// "working" = uncommitted changes vs HEAD
// "branch"  = all branch changes
// "turn"    = only the latest session turn
const SCOPE: ChangeScope = "working"

// Set to false to disable per-change toasts.
const SHOW_TOASTS = true
```

Notes:

- `current lines` counts all lines in the changed files.
- A clean git repository shows `+0 -0 no changes`. Committing or stashing resets
  the working-tree metric; use `branch` or `turn` scope for committed changes.
- The plugin listens to OpenCode events and local file changes, so metrics
  update live as files change.
