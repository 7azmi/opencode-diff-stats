import { Plugin } from "@opencode/plugin/tui"
import { watch } from "node:fs"
import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js"

type ChangeScope = "working" | "branch" | "turn"

// "working" = uncommitted changes vs HEAD, "branch" = all branch changes,
// "turn" = only the latest session turn.
const SCOPE: ChangeScope = "working"
const SHOW_TOASTS = true
const NOT_GIT = "not a git repo · run git init"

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

function countCurrentLines(file: RawFile): number | null {
  if (file.status === "deleted") return 0
  const patch = file.patch ?? ""
  if (!patch.includes("@@")) {
    return file.status === "added" && typeof file.additions === "number" ? file.additions : null
  }
  let count = 0
  let inHunk = false
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true
    else if (!inHunk) continue
    else if (line.startsWith("diff --git") || line.startsWith("Index: ")) break
    else if (!line.startsWith("\\") && (line.startsWith("+") || line.startsWith(" "))) count++
  }
  return count
}

function normalize(list: RawFile[]): FileStat[] {
  return list
    .map((f) => ({
      file: f.file,
      additions: f.additions ?? 0,
      deletions: f.deletions ?? 0,
      current: countCurrentLines(f),
      status: f.status ?? "modified",
    }))
    .sort((a, b) => a.file.localeCompare(b.file))
}

function totals(files: FileStat[]) {
  const total = { files: files.length, additions: 0, deletions: 0, current: 0, unknown: false }
  for (const f of files) {
    total.additions += f.additions
    total.deletions += f.deletions
    total.current += f.current ?? 0
    if (f.current === null) total.unknown = true
  }
  return total
}

const statusLetter = (status: string) => (status === "added" ? "A" : status === "deleted" ? "D" : "M")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ignoredPath = (name: string) =>
  name === ".git" ||
  name.startsWith(".git/") ||
  name === "node_modules" ||
  name.startsWith("node_modules/")

export default Plugin.define({
  id: "local.diff-stats",
  setup(context) {
    const { text, diff } = context.theme
    const addedColor = diff.text.added
    const removedColor = diff.text.removed
    const mutedColor = text.muted
    const baseColor = text.base

    const [activeSession, setActiveSession] = createSignal<string>()
    const [files, setFiles] = createSignal<FileStat[]>([])
    const [notice, setNotice] = createSignal("")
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

    // OpenCode boots location/VCS services lazily; retry once if a fresh
    // location returns an empty branch before boot finishes.
    async function isGit(location: any): Promise<boolean> {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response: any = await context.client.vcs.get({ location })
          if ((response?.data ?? response)?.provider) return true
        } catch {}
        if (attempt === 0) await sleep(150)
      }
      return false
    }

    async function fetchFiles(location: any, sessionID: string | undefined) {
      if (!location) return { files: [] as FileStat[], notice: "" }
      if (!(await isGit(location))) return { files: [] as FileStat[], notice: NOT_GIT }
      try {
        const response: any =
          SCOPE === "turn"
            ? sessionID
              ? await context.client.session.diff({ sessionID })
              : null
            : await context.client.vcs.diff({
                location,
                mode: SCOPE,
                ...(SCOPE === "working" ? { untracked: "files" } : {}),
              })
        const list: RawFile[] = !response ? [] : Array.isArray(response) ? response : (response?.data ?? [])
        return { files: normalize(list), notice: "" }
      } catch {
        return { files: [] as FileStat[], notice: "" }
      }
    }

    async function refresh(): Promise<FileStat[]> {
      const seq = ++requestSeq
      let next: { files: FileStat[]; notice: string } = { files: [], notice: "" }
      try {
        next = await fetchFiles(activeLocation(), activeSession())
      } catch {}
      if (seq === requestSeq) {
        setFiles(next.files)
        setNotice(next.notice)
      }
      return next.files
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
      try {
        watcher?.close()
      } catch {}
      watcher = undefined
      if (!directory) return
      try {
        watcher = watch(directory, { recursive: true }, (_event, filename) => {
          if (!ignoredPath(String(filename ?? ""))) scheduleRefresh(120)
        })
        watcher.on("error", () => {})
      } catch {}
    }

    createEffect(
      on([activeSession, activeDirectory], () => {
        setWatcher(activeDirectory())
        void refresh()
      }),
    )

    subscribe("session.tool.success", async (event) => {
      if (!sessionMatches(event)) return
      const previous = new Map(files().map((f) => [f.file, f]))
      const latest = await refresh()
      if (!SHOW_TOASTS) return
      const fresh = new Map(latest.map((f) => [f.file, f]))
      const eventFiles: RawFile[] = Array.isArray(event?.data?.metadata?.files)
        ? event.data.metadata.files
        : []
      const names = eventFiles.length
        ? [...new Set(eventFiles.map((f) => f.file))]
        : [...new Set([...previous.keys(), ...fresh.keys()])]
      const items: Array<{ file: string; additions: number; deletions: number; current: number | null }> = []
      for (const name of names) {
        const meta = eventFiles.find((f) => f.file === name)
        const prev = previous.get(name)
        const next = fresh.get(name)
        if (
          !meta &&
          prev &&
          next &&
          prev.additions === next.additions &&
          prev.deletions === next.deletions &&
          prev.current === next.current &&
          prev.status === next.status
        ) {
          continue
        }
        let additions = meta?.additions ?? next?.additions ?? 0
        let deletions = meta?.deletions ?? next?.deletions ?? 0
        if (!meta) {
          additions -= prev?.additions ?? 0
          deletions -= prev?.deletions ?? 0
          if (additions < 0 || deletions < 0) {
            additions = next?.additions ?? 0
            deletions = next?.deletions ?? 0
          }
        }
        items.push({
          file: name,
          additions,
          deletions,
          current: next?.current ?? prev?.current ?? (meta ? countCurrentLines(meta) : null),
        })
      }
      if (items.length === 0) return
      const sum = (pick: (item: (typeof items)[number]) => number) => items.reduce((n, i) => n + pick(i), 0)
      const known = items.filter((i) => i.current !== null)
      const suffix = known.length
        ? ` · current ${sum((i) => i.current ?? 0).toLocaleString()}${known.length < items.length ? "+" : ""} lines`
        : ""
      const single = items.length === 1 ? items[0]! : undefined
      context.ui.toast.show({
        title: single ? single.file : `${items.length} files changed`,
        message: `+${single ? single.additions : sum((i) => i.additions)} -${single ? single.deletions : sum((i) => i.deletions)}${suffix}`,
        variant: "success",
        duration: 5000,
      })
    })

    ;[
      "session.step.ended",
      "session.idle",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.revert.staged",
      "session.revert.cleared",
      "session.revert.committed",
    ].forEach((type) =>
      subscribe(type, (event) => {
        if (sessionMatches(event)) scheduleRefresh()
      }),
    )

    subscribe("filesystem.changed", (event) => {
      const eventDir = event?.location?.directory
      const currentDir = activeDirectory()
      if (!eventDir || !currentDir || eventDir === currentDir) scheduleRefresh(250)
    })

    const trackSession = (sessionID: () => string | undefined) => {
      createEffect(() => {
        const id = sessionID()
        if (id) setActiveSession(id)
      })
    }

    function DiffFooter(props: { sessionID: () => string | undefined }) {
      trackSession(props.sessionID)
      const total = createMemo(() => totals(files()))
      return (
        <box flexDirection="row" flexShrink={0} gap={1}>
          <text fg={addedColor}>+{total().additions}</text>
          <text fg={removedColor}>-{total().deletions}</text>
          <text fg={mutedColor}>
            {notice() ||
              (files().length
                ? `${total().current.toLocaleString()}${total().unknown ? "+" : ""} lines`
                : "no changes")}
          </text>
        </box>
      )
    }

    function DiffSidebar(props: { sessionID: () => string | undefined }) {
      trackSession(props.sessionID)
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
            fallback={<text fg={mutedColor}>{notice() || "No changes yet"}</text>}
          >
            <box flexDirection="row" gap={1}>
              <text fg={addedColor}>+{total().additions}</text>
              <text fg={removedColor}>-{total().deletions}</text>
              <text fg={mutedColor}>
                · {total().current.toLocaleString()}
                {total().unknown ? "+" : ""} lines
              </text>
            </box>
            <For each={files()}>
              {(f) => (
                <box flexDirection="row" gap={1} minWidth={0}>
                  <text
                    fg={f.status === "added" ? addedColor : f.status === "deleted" ? removedColor : mutedColor}
                    flexShrink={0}
                  >
                    {statusLetter(f.status)}
                  </text>
                  <text fg={baseColor} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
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
      try {
        watcher?.close()
      } catch {}
      for (const off of unsubscribers) {
        try {
          off()
        } catch {}
      }
    }
  },
})
