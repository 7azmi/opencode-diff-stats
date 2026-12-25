import { Plugin } from "@opencode/plugin/tui"
import { existsSync, readFileSync, statSync, watch } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js"

type ChangeScope = "working" | "branch" | "turn"

// SCOPE: "working" = uncommitted changes vs HEAD, "branch" = all branch changes,
//        "turn" = only the latest session turn.
// In folders that are not a git repository, changes made by tools in the session are tracked instead.
// SHOW_TOASTS: show a toast with added/removed/current lines after each edit.
const SCOPE: ChangeScope = "working"
const SHOW_TOASTS = true

type RawFile = {
  file: string
  patch?: string
  additions?: number
  deletions?: number
  status?: string
}

type FileStat = {
  file: string
  additions: number
  deletions: number
  current: number | null
  status: string
}

type Totals = {
  files: number
  additions: number
  deletions: number
  current: number
  hasUnknownCurrent: boolean
}

function countCurrentLines(file: RawFile): number | null {
  if (file.status === "deleted") return 0
  const patch = file.patch ?? ""
  if (!patch.includes("@@")) {
    if (file.status === "added" && typeof file.additions === "number") return file.additions
    return null
  }
  let count = 0
  let inHunk = false
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith("diff --git") || line.startsWith("Index: ")) break
    if (line.startsWith("\\")) continue
    if (line.startsWith("+") || line.startsWith(" ")) count++
  }
  return count
}

function countTextLines(text: string): number {
  if (!text) return 0
  const lines = text.split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  return lines.length
}

function normalize(list: RawFile[]): FileStat[] {
  return list
    .map((f) => ({
      file: f.file,
      additions: typeof f.additions === "number" ? f.additions : 0,
      deletions: typeof f.deletions === "number" ? f.deletions : 0,
      current: countCurrentLines(f),
      status: f.status ?? "modified",
    }))
    .sort((a, b) => a.file.localeCompare(b.file))
}

function totals(files: FileStat[]): Totals {
  return files.reduce<Totals>(
    (acc, f) => ({
      files: acc.files + 1,
      additions: acc.additions + f.additions,
      deletions: acc.deletions + f.deletions,
      current: acc.current + (f.current ?? 0),
      hasUnknownCurrent: acc.hasUnknownCurrent || f.current === null,
    }),
    { files: 0, additions: 0, deletions: 0, current: 0, hasUnknownCurrent: false },
  )
}

function statusLetter(status: string) {
  if (status === "added") return "A"
  if (status === "deleted") return "D"
  return "M"
}

function fileKey(directory: string, file: string) {
  const full = isAbsolute(file) ? file : join(directory, file)
  const rel = relative(directory, full)
  return rel && !rel.startsWith("..") ? rel : full
}

function readCurrentLines(directory: string | undefined, file: string): number | null {
  if (!directory) return null
  try {
    const full = isAbsolute(file) ? file : join(directory, file)
    if (!existsSync(full)) return null
    const info = statSync(full)
    if (!info.isFile() || info.size > 2_000_000) return null
    return countTextLines(readFileSync(full, "utf8"))
  } catch {
    return null
  }
}

export default Plugin.define({
  id: "local.diff-stats",
  setup(context) {
    const theme = context.theme
    const addedColor = theme.diff.text.added
    const removedColor = theme.diff.text.removed
    const mutedColor = theme.text.muted
    const baseColor = theme.text.base

    const [activeSession, setActiveSession] = createSignal<string | undefined>()
    const [files, setFiles] = createSignal<FileStat[]>([])
    let timer: ReturnType<typeof setTimeout> | undefined
    let requestSeq = 0
    let watcher: ReturnType<typeof watch> | undefined
    const unsubscribers: Array<() => void> = []

    const activeLocation = createMemo(() => {
      const id = activeSession()
      const session = id ? context.data.session.get(id) : undefined
      return session?.location ?? context.location ?? context.data.location.default()
    })

    const activeDirectory = createMemo(() => activeLocation()?.directory)

    async function isGitLocation(location: any): Promise<boolean> {
      try {
        const response: any = await context.client.vcs.get({ location })
        const info = response?.data ?? response
        return Boolean(info?.provider)
      } catch {
        return false
      }
    }

    async function sessionTrackedFiles(location: any, sessionID: string): Promise<FileStat[]> {
      const directory: string | undefined = location?.directory
      let messages: any[] = []
      try {
        await context.data.session.message.sync(sessionID)
        messages = context.data.session.message.list(sessionID) ?? []
      } catch {}
      if (!Array.isArray(messages) || messages.length === 0) return []

      const parts: Array<{ time: number; name: string; state: any }> = []
      for (const message of messages) {
        if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
        for (const part of message.content) {
          if (part?.type !== "tool") continue
          const state = part.state
          if (!state || state.status !== "completed") continue
          parts.push({
            time: part.time?.created ?? message.time?.created ?? 0,
            name: part.name,
            state,
          })
        }
      }
      parts.sort((a, b) => a.time - b.time)

      const acc = new Map<string, { additions: number; deletions: number; status: string; lines?: number }>()
      const ensure = (file: string) => {
        let entry = acc.get(file)
        if (!entry) {
          entry = { additions: 0, deletions: 0, status: "modified" }
          acc.set(file, entry)
        }
        return entry
      }

      const addMeta = (f: any) => {
        const file = f?.file ?? f?.relativePath ?? f?.filePath
        if (typeof file !== "string" || !file) return
        const key = directory ? fileKey(directory, file) : file
        const entry = ensure(key)
        entry.additions += typeof f.additions === "number" ? f.additions : 0
        entry.deletions += typeof f.deletions === "number" ? f.deletions : 0
        if (entry.status !== "added") entry.status = f.status ?? entry.status
      }

      for (const part of parts) {
        const state = part.state
        const metaFiles = state.metadata?.files
        if (Array.isArray(metaFiles) && metaFiles.length > 0) {
          for (const f of metaFiles) addMeta(f)
          continue
        }
        const input = state.input ?? {}
        if (part.name === "write") {
          const rawPath = input.path ?? input.filePath
          if (typeof rawPath !== "string" || !rawPath) continue
          const key = directory ? fileKey(directory, rawPath) : rawPath
          const content = typeof input.content === "string" ? input.content : ""
          const newLines = countTextLines(content)
          const existing = acc.get(key)
          const oldLines = existing?.lines ?? 0
          const text = Array.isArray(state.content)
            ? state.content
                .filter((c: any) => c?.type === "text")
                .map((c: any) => c.text ?? "")
                .join(" ")
            : ""
          const entry = existing ?? ensure(key)
          entry.additions += newLines
          entry.deletions += oldLines
          entry.lines = newLines
          if (!existing) entry.status = /created file/i.test(text) ? "added" : "modified"
          continue
        }
        if (part.name === "edit") {
          const rawPath = input.path ?? input.filePath
          if (typeof rawPath !== "string" || !rawPath) continue
          const key = directory ? fileKey(directory, rawPath) : rawPath
          const oldLines = typeof input.oldString === "string" ? countTextLines(input.oldString) : 0
          const newLines = typeof input.newString === "string" ? countTextLines(input.newString) : 0
          const entry = ensure(key)
          entry.additions += newLines
          entry.deletions += oldLines
          if (entry.lines !== undefined) entry.lines = Math.max(0, entry.lines - oldLines + newLines)
        }
      }

      const result: FileStat[] = []
      for (const [file, entry] of acc) {
        const current = readCurrentLines(directory, file) ?? entry.lines ?? null
        result.push({
          file,
          additions: entry.additions,
          deletions: entry.deletions,
          current,
          status: entry.status,
        })
      }
      return result.sort((a, b) => a.file.localeCompare(b.file))
    }

    async function fetchFiles(location: any, sessionID: string | undefined): Promise<FileStat[]> {
      if (!location) return []
      const git = await isGitLocation(location)
      if (SCOPE === "turn" && sessionID) {
        try {
          const response: any = await context.client.session.diff({ sessionID })
          const list = Array.isArray(response) ? response : (response?.data ?? [])
          if (list.length > 0) return normalize(list)
        } catch {}
        return git ? [] : sessionTrackedFiles(location, sessionID)
      }
      if (git) {
        try {
          const response: any = await context.client.vcs.diff({
            location,
            mode: SCOPE,
            ...(SCOPE === "working" ? { untracked: "files" } : {}),
          })
          const list = Array.isArray(response) ? response : (response?.data ?? [])
          return normalize(list)
        } catch {
          return []
        }
      }
      return sessionID ? sessionTrackedFiles(location, sessionID) : []
    }

    async function refresh(): Promise<FileStat[]> {
      const seq = ++requestSeq
      const location = activeLocation()
      const sessionID = activeSession()
      try {
        const next = await fetchFiles(location, sessionID)
        if (seq === requestSeq) setFiles(next)
        return next
      } catch {
        if (seq === requestSeq) setFiles([])
        return []
      }
    }

    function scheduleRefresh(delay = 150) {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        void refresh()
      }, delay)
    }

    function subscribe(type: string, handler: (event: any) => void) {
      const off = (context.data as any).on(type, handler)
      if (typeof off === "function") unsubscribers.push(off)
    }

    const sessionMatches = (event: any) => {
      const eventSession = event?.data?.sessionID
      const current = activeSession()
      return !eventSession || !current || eventSession === current
    }

    function setWatcher(directory: string | undefined) {
      if (watcher) {
        try {
          watcher.close()
        } catch {}
        watcher = undefined
      }
      if (!directory) return
      try {
        watcher = watch(directory, { recursive: true }, (_event, filename) => {
          const name = filename ? String(filename) : ""
          if (
            name === ".git" ||
            name.startsWith(".git/") ||
            name === "node_modules" ||
            name.startsWith("node_modules/")
          ) {
            return
          }
          scheduleRefresh(120)
        })
        watcher.on("error", () => {})
      } catch {}
    }

    // Re-fetch whenever the active session (and therefore location) changes.
    createEffect(
      on([activeSession, activeDirectory], () => {
        setWatcher(activeDirectory())
        void refresh()
      }),
    )

    // Show a summary for each edit/write/patch tool result.
    subscribe("session.tool.success", async (event) => {
      if (!sessionMatches(event)) return
      const previous = new Map(files().map((f) => [f.file, f]))
      const latest = await refresh()
      if (!SHOW_TOASTS) return
      const fresh = new Map(latest.map((f) => [f.file, f]))
      const eventFiles: RawFile[] = Array.isArray(event?.data?.metadata?.files)
        ? event.data.metadata.files
        : []

      type Item = { file: string; additions: number; deletions: number; current: number | null }
      const items: Item[] = []
      const seen = new Set<string>()
      const push = (item: Item) => {
        if (!item.file || seen.has(item.file)) return
        seen.add(item.file)
        items.push(item)
      }

      if (eventFiles.length > 0) {
        for (const f of eventFiles) {
          const name = f.file
          const prev = previous.get(name)
          const next = fresh.get(name)
          const current =
            next?.current ?? prev?.current ?? readCurrentLines(activeDirectory(), name) ?? countCurrentLines(f)
          push({
            file: name,
            additions:
              typeof f.additions === "number"
                ? f.additions
                : Math.max(0, (next?.additions ?? 0) - (prev?.additions ?? 0)),
            deletions:
              typeof f.deletions === "number"
                ? f.deletions
                : Math.max(0, (next?.deletions ?? 0) - (prev?.deletions ?? 0)),
            current,
          })
        }
      } else {
        const names = new Set<string>([...previous.keys(), ...fresh.keys()])
        for (const name of names) {
          const prev = previous.get(name)
          const next = fresh.get(name)
          const changed =
            !prev ||
            !next ||
            prev.additions !== next.additions ||
            prev.deletions !== next.deletions ||
            prev.current !== next.current ||
            prev.status !== next.status
          if (!changed) continue
          let additions = next ? next.additions - (prev?.additions ?? 0) : 0
          let deletions = next ? next.deletions - (prev?.deletions ?? 0) : 0
          if (additions < 0 || deletions < 0) {
            additions = next?.additions ?? 0
            deletions = next?.deletions ?? 0
          }
          const current = next?.current ?? prev?.current ?? readCurrentLines(activeDirectory(), name)
          push({ file: name, additions, deletions, current })
        }
      }

      if (items.length === 0) return

      const sumAdditions = items.reduce((n, f) => n + f.additions, 0)
      const sumDeletions = items.reduce((n, f) => n + f.deletions, 0)
      const knownCurrent = items.filter((f) => f.current !== null)
      const sumCurrent = knownCurrent.reduce((n, f) => n + (f.current ?? 0), 0)
      const currentText =
        knownCurrent.length === 0
          ? ""
          : knownCurrent.length === items.length
            ? ` · current ${sumCurrent.toLocaleString()} lines`
            : ` · current ${sumCurrent.toLocaleString()}+ lines`

      if (items.length === 1) {
        const item = items[0]!
        context.ui.toast.show({
          title: item.file,
          message: `+${item.additions} -${item.deletions}${currentText}`,
          variant: "success",
          duration: 5000,
        })
      } else {
        context.ui.toast.show({
          title: `${items.length} files changed`,
          message: `+${sumAdditions} -${sumDeletions}${currentText}`,
          variant: "success",
          duration: 5000,
        })
      }
    })

    for (const type of [
      "session.step.ended",
      "session.idle",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.revert.staged",
      "session.revert.cleared",
      "session.revert.committed",
    ]) {
      subscribe(type, (event) => {
        if (!sessionMatches(event)) return
        scheduleRefresh()
      })
    }

    subscribe("filesystem.changed", (event) => {
      const eventDir = event?.location?.directory
      const currentDir = activeDirectory()
      if (eventDir && currentDir && eventDir !== currentDir) return
      scheduleRefresh(250)
    })

    function DiffFooter(props: { sessionID: () => string | undefined }) {
      createEffect(() => {
        const id = props.sessionID()
        if (id) setActiveSession(id)
      })
      const total = createMemo(() => totals(files()))
      return (
        <box flexDirection="row" flexShrink={0} gap={1}>
          <text fg={addedColor}>+{total().additions}</text>
          <text fg={removedColor}>-{total().deletions}</text>
          <text fg={mutedColor}>
            {total().current.toLocaleString()}
            {total().hasUnknownCurrent ? "+" : ""} lines
          </text>
        </box>
      )
    }

    function DiffSidebar(props: { sessionID: () => string | undefined }) {
      createEffect(() => {
        const id = props.sessionID()
        if (id) setActiveSession(id)
      })
      const total = createMemo(() => totals(files()))
      return (
        <box flexDirection="column" flexShrink={0} gap={0}>
          <box flexDirection="row" gap={1}>
            <text fg={baseColor}>Changes</text>
            <Show when={files().length > 0}>
              <text fg={mutedColor}>
                {total().files} {total().files === 1 ? "file" : "files"}
              </text>
            </Show>
          </box>
          <Show
            when={files().length > 0}
            fallback={<text fg={mutedColor}>No changes yet</text>}
          >
            <box flexDirection="row" gap={1}>
              <text fg={addedColor}>+{total().additions}</text>
              <text fg={removedColor}>-{total().deletions}</text>
              <text fg={mutedColor}>
                · {total().current.toLocaleString()}
                {total().hasUnknownCurrent ? "+" : ""} lines
              </text>
            </box>
            <For each={files()}>
              {(f) => (
                <box flexDirection="row" gap={1} minWidth={0}>
                  <text
                    fg={
                      f.status === "added"
                        ? addedColor
                        : f.status === "deleted"
                          ? removedColor
                          : mutedColor
                    }
                    flexShrink={0}
                  >
                    {statusLetter(f.status)}
                  </text>
                  <text
                    fg={baseColor}
                    wrapMode="none"
                    truncate
                    flexGrow={1}
                    flexShrink={1}
                    minWidth={0}
                  >
                    {f.file}
                  </text>
                  <text fg={addedColor} flexShrink={0}>
                    +{f.additions}
                  </text>
                  <text fg={removedColor} flexShrink={0}>
                    -{f.deletions}
                  </text>
                  <text fg={mutedColor} flexShrink={0}>
                    {f.current === null ? "?" : `${f.current}L`}
                  </text>
                </box>
              )}
            </For>
          </Show>
        </box>
      )
    }

    context.ui.slot({
      append: "prompt.footer.status",
      render: (input: any) => <DiffFooter sessionID={() => input.sessionID} />,
    })

    context.ui.slot({
      append: "sidebar.content",
      render: (input: any) => <DiffSidebar sessionID={() => input.sessionID} />,
    })

    return () => {
      if (timer) clearTimeout(timer)
      if (watcher) {
        try {
          watcher.close()
        } catch {}
      }
      for (const off of unsubscribers) {
        try {
          off()
        } catch {}
      }
    }
  },
})
