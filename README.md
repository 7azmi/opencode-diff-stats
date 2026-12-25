# opencode-diff-stats

An OpenCode TUI plugin that keeps code-change metrics visible in every session.

## What it shows

- **Prompt footer:** total added/removed lines and current lines in changed files.
- **Sidebar "Changes" panel:** per-file status, added/removed lines, and current line count.
- **Toast after each edit:** the changed file and its added/removed/current lines.

```
Changes 2 files
+14 -3 · 238 lines
M server.mjs     +12 -2  230L
A bot/src/db.js  +2 -1   8L
```

In git repositories it reads the working tree diff (or branch/turn diff, see
configuration). In folders that are not git repositories, it tracks files
created or edited by OpenCode tools in the current session.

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

- `current lines` counts all lines in the changed files (for non-git sessions,
  files touched by tools in the current session).
- Line counts use full-file patches for git diffs and actual files on disk for
  non-git sessions.
- The plugin listens to OpenCode events and local file changes, so metrics
  update live as files change.
