/**
 * Trusted Orca Plugin Worker entry point for AGY Swarm Bridge (`agy-swarm`).
 *
 * Strictly uses `import type` for `'orca/worker'`, exports default `activate(orca)`
 * and named `deactivate()`, registers all 6 manifest commands, 2 events, 2 hooks,
 * and 13 typed panel RPC handlers synchronously (non-blocking `<100ms` activation),
 * and enforces Orca 1.4.280 capability, host-schema, locality, and isolation invariants.
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposable, HostErrorCode, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { resolveLocale, t } from '../i18n.ts'
import type {
  CodexReasoningEffort,
  LaunchCodexReviewOutput,
  LaunchPresetOutput,
  Locale,
  MemberInspectionResult,
  NotificationsLevel,
  OpenFileOutput,
  OpenWorkerTerminalOutput,
  PanelViewState,
  PluginSettingsView,
  PresetId,
  SendCoordinatorPromptOutput,
  SwarmMemberView,
  SwarmScope,
  SwarmSnapshotView,
  SwarmSummary,
  SwarmToastEvent,
  TerminalSendStatus,
  WorktreeDiffResult,
  WorktreeLandOutput,
  WorktreePromoteOutput,
  WorktreeTerminalOutput,
} from '../protocol.ts'
import {
  buildCdShellCommand,
  buildCrossShellExecCommand,
  getWorkerBackend,
  isPositivelyLocalWorkspace,
  isRemoteOrWslWorkspace,
  isUsingOverrideBackend,
  normalizeLocalPath,
  type CodexReviewDispatch,
  type WorkerBackend,
} from './adapters.ts'

const STATUS_BAR_ID = 'agy-swarm-status'
const STORAGE_KEY_SEEN_ALERTS = 'agySwarm.seenAlertKeys'
const STORAGE_KEY_TRACKED_LAUNCHES = 'agySwarm.trackedLaunches'
const DEBOUNCE_REFRESH_MS = 150
const BACKGROUND_POLL_MS = 15_000
const MAX_TRACKED_LAUNCHES = 50
const HOOK_STORAGE_TIMEOUT_MS = 400
const HOOK_WORKSPACE_LOOKUP_TIMEOUT_MS = 250
const DEACTIVATE_FLUSH_TIMEOUT_MS = 2000

// Exact Orca 1.4.280 host argument schema & bridge transport limits
const MAX_SEND_TEXT_CHARS = 4096
const MAX_TERMINAL_COMMAND_CHARS = 4096
const MAX_TERMINAL_TITLE_CHARS = 512
const MAX_STATUS_BAR_TEXT_CHARS = 64
const MAX_STATUS_BAR_TOOLTIP_CHARS = 256
const MAX_NOTIFICATION_TITLE_CHARS = 120
const MAX_NOTIFICATION_BODY_CHARS = 1000
const MAX_EDITOR_PATH_CHARS = 1024
const MAX_SESSION_ID_CHARS = 512
const MAX_WORKSPACE_NAME_CHARS = 200
const MAX_BRANCH_NAME_CHARS = 255
const MAX_PANEL_POST_BYTES = 240_000
const MAX_PANEL_RPC_BYTES = 950_000

const UNICODE_CONTROL_OR_FORMAT_RE = /\p{C}/u
const UNICODE_CONTROL_OR_FORMAT_GLOBAL_RE = /\p{C}/gu
const INVALID_GIT_BRANCH_RE = /(?:\.\.|@\{|[~^:?*[\]\\]|\/\/|\/$|\.$|\.lock$)/

const SWARM_TOOL_NAMES = new Set(['swarm', 'post_message', 'swarm_wait', 'read_board'])
const VALID_PRESETS = new Set<PresetId>(['mixed-large-swarm', 'architecture-review', 'bug-hunt'])
const VALID_EFFORTS = new Set<CodexReasoningEffort>(['low', 'medium', 'high', 'xhigh'])
const VALID_NOTIFICATION_LEVELS = new Set<NotificationsLevel>(['critical', 'all', 'off'])

const DEFAULT_SETTINGS: PluginSettingsView = {
  autoSendCoordinatorPrompts: false,
  notificationsLevel: 'critical',
  includeAgyFastBootstrap: true,
  codexReviewModel: 'gpt-6.2-astra',
  codexReviewEffort: 'xhigh',
  customWorkerBootstrap: '',
}

interface FocusedWorkspaceContext {
  workspaceId?: string
  branch: string
  displayName: string
  terminals: { id: string; title?: string }[]
}

interface CachedWorkspace {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

interface TrackedLaunch {
  terminalId: string | null
  workspaceId: string
  launchedAt: number
}

interface StorageWriteChannel {
  inFlight: Promise<void> | null
  dirty: boolean
  getLatest: (() => JsonValue) | null
}

interface PendingRefreshQueue {
  force: boolean
  pushToPanels: boolean
  beforeSeq?: number
  sinceSeq?: number
  resolvers: Array<{
    resolve: (state: PanelViewState) => void
    reject: (err: unknown) => void
  }>
}

interface WorkerRuntime {
  active: boolean
  disposed: boolean
  orca: OrcaWorkerApi
  backend: WorkerBackend
  isTestBackend: boolean
  disposables: Disposable[]
  debounceTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setInterval> | null
  focusedContext: FocusedWorkspaceContext | null
  focusedContextUpdatedByEvent: boolean
  workspaceCache: Map<string, CachedWorkspace>
  settings: PluginSettingsView
  locale: Locale
  scope: SwarmScope
  selectedSwarmId: string | null
  loading: boolean
  loadError: string | null
  hydrated: boolean
  hydrationPromise: Promise<void> | null
  initPromise: Promise<void> | null
  trackedLaunches: TrackedLaunch[]
  deliveredAlertKeys: Set<string>
  sessionToTerminal: Map<string, string>
  workspaceToAgyTerminal: Map<string, string>
  lastState: PanelViewState | null
  refreshGeneration: number
  inFlightRefresh: {
    generation: number
    promise: Promise<PanelViewState>
  } | null
  pendingRefresh: PendingRefreshQueue | null
  sendQueues: Map<string, Promise<void>>
  resumeLocks: Map<string, Promise<void>>
  storageChannels: Map<string, StorageWriteChannel>
}

interface CoordinatorResolutionResult {
  ok: boolean
  terminalId?: string
  exact?: boolean
  reason?:
    | 'workspace_not_open_in_orca'
    | 'workspace_not_focused'
    | 'ambiguous_coordinator_terminal'
    | 'no_coordinator_terminal'
}

interface ChunkedSendResult {
  ok: boolean
  sent: boolean
  chunksSent: number
  totalChunks: number
  status: TerminalSendStatus
  error?: string
}

let runtime: WorkerRuntime | null = null

function createWorkerError(code: HostErrorCode, message: string): Error & { code: HostErrorCode } {
  const err = new Error(message) as Error & { code: HostErrorCode }
  err.code = code
  return err
}

function extractHostErrorCode(err: unknown): string | null {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return null
}

function clampUtf16(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str
  if (maxUnits <= 0) return ''
  let end = maxUnits
  const code = str.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1
  }
  return str.slice(0, end)
}

function stripControlChars(raw: string): string {
  return raw.replace(UNICODE_CONTROL_OR_FORMAT_GLOBAL_RE, ' ')
}

function sanitizeTerminalTitle(raw: string, fallback: string): string {
  const cleaned = stripControlChars(raw).replace(/\s+/g, ' ').trim()
  const chosen = cleaned || fallback
  return clampUtf16(chosen, MAX_TERMINAL_TITLE_CHARS) || fallback
}

function sanitizeStatusBarText(raw: string, fallback: string): string {
  const cleaned = stripControlChars(raw).replace(/\s+/g, ' ').trim()
  return clampUtf16(cleaned || fallback, MAX_STATUS_BAR_TEXT_CHARS) || fallback
}

function sanitizeStatusBarTooltip(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = stripControlChars(raw).replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return clampUtf16(cleaned, MAX_STATUS_BAR_TOOLTIP_CHARS)
}

function normalizeSettings(raw: Record<string, JsonValue> | null | undefined): PluginSettingsView {
  const src = raw ?? {}
  const autoSendCoordinatorPrompts =
    typeof src.autoSendCoordinatorPrompts === 'boolean'
      ? src.autoSendCoordinatorPrompts
      : DEFAULT_SETTINGS.autoSendCoordinatorPrompts

  const rawLevel = typeof src.notificationsLevel === 'string' ? src.notificationsLevel : ''
  const notificationsLevel: NotificationsLevel = VALID_NOTIFICATION_LEVELS.has(
    rawLevel as NotificationsLevel,
  )
    ? (rawLevel as NotificationsLevel)
    : DEFAULT_SETTINGS.notificationsLevel

  const includeAgyFastBootstrap =
    typeof src.includeAgyFastBootstrap === 'boolean'
      ? src.includeAgyFastBootstrap
      : DEFAULT_SETTINGS.includeAgyFastBootstrap

  const codexReviewModel =
    typeof src.codexReviewModel === 'string' && src.codexReviewModel.trim().length > 0
      ? src.codexReviewModel.trim()
      : DEFAULT_SETTINGS.codexReviewModel

  const rawEffort = typeof src.codexReviewEffort === 'string' ? src.codexReviewEffort.trim() : ''
  const codexReviewEffort: CodexReasoningEffort = VALID_EFFORTS.has(
    rawEffort as CodexReasoningEffort,
  )
    ? (rawEffort as CodexReasoningEffort)
    : DEFAULT_SETTINGS.codexReviewEffort

  const customWorkerBootstrap =
    typeof src.customWorkerBootstrap === 'string'
      ? src.customWorkerBootstrap
      : DEFAULT_SETTINGS.customWorkerBootstrap

  return {
    autoSendCoordinatorPrompts,
    notificationsLevel,
    includeAgyFastBootstrap,
    codexReviewModel,
    codexReviewEffort,
    customWorkerBootstrap,
  }
}

function parseTrackedLaunches(raw: JsonValue | null | undefined): TrackedLaunch[] {
  if (!Array.isArray(raw)) return []
  const out: TrackedLaunch[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const workspaceId = typeof item.workspaceId === 'string' ? item.workspaceId : ''
    const launchedAt = typeof item.launchedAt === 'number' ? item.launchedAt : 0
    const terminalId = typeof item.terminalId === 'string' ? item.terminalId : null
    if (workspaceId && launchedAt > 0) {
      out.push({ terminalId, workspaceId, launchedAt })
    }
  }
  return out.slice(-MAX_TRACKED_LAUNCHES)
}

function mergeTrackedLaunches(
  hydrated: readonly TrackedLaunch[],
  live: readonly TrackedLaunch[],
): TrackedLaunch[] {
  const combined = [...hydrated, ...live]
  combined.sort((a, b) => a.launchedAt - b.launchedAt)
  const deduped: TrackedLaunch[] = []
  const seen = new Set<string>()
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const item = combined[i]
    const key = item.terminalId ? `t:${item.terminalId}` : `w:${item.workspaceId}:${item.launchedAt}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(item)
  }
  deduped.reverse()
  return deduped.slice(-MAX_TRACKED_LAUNCHES)
}

function parseSeenKeys(raw: JsonValue | null | undefined): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
}

function serializeTrackedLaunches(launches: readonly TrackedLaunch[]): JsonValue {
  return launches.map((item) => ({
    terminalId: item.terminalId,
    workspaceId: item.workspaceId,
    launchedAt: item.launchedAt,
  }))
}

function unrefTimer(timer: unknown): void {
  if (
    timer &&
    typeof timer === 'object' &&
    'unref' in timer &&
    typeof (timer as { unref?: unknown }).unref === 'function'
  ) {
    ;(timer as { unref: () => void }).unref()
  }
}

async function withFastTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        unrefTimer(timer)
      }),
    ])
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

function resolveRequestLocale(rt: WorkerRuntime, inputLocale?: Locale | string | null): Locale {
  if (inputLocale === 'en' || inputLocale === 'ru') {
    rt.locale = inputLocale
    return inputLocale
  }
  if (typeof inputLocale === 'string' && inputLocale.trim().length > 0) {
    rt.locale = resolveLocale(inputLocale)
    return rt.locale
  }
  return rt.locale
}

/**
 * Resolves `<pluginRoot>/dist/mcp-server.mjs` relative to `import.meta.url` (never `process.cwd()`)
 * and atomically copies (`tmp` + `rename`) it to `<homeDir>/.gemini/agy-swarm-bridge/mcp-server.mjs`
 * if missing or content differs.
 */
export async function provisionMcpBundle(options?: {
  sourcePath?: string
  homeDir?: string
  log?: (msg: string) => void
}): Promise<{ provisioned: boolean; updated: boolean; targetPath: string | null }> {
  let sourcePath: string | null = options?.sourcePath ?? null

  if (!sourcePath) {
    try {
      const workerFile = fileURLToPath(import.meta.url)
      const workerDir = path.dirname(workerFile)
      const candidates = [
        path.resolve(workerDir, '..', '..', 'dist', 'mcp-server.mjs'),
        path.resolve(workerDir, 'mcp-server.mjs'),
        path.resolve(workerDir, '..', 'dist', 'mcp-server.mjs'),
      ]
      for (const candidate of candidates) {
        try {
          const st = await fs.stat(candidate)
          if (st.isFile()) {
            sourcePath = candidate
            break
          }
        } catch {
          // Try next candidate.
        }
      }
    } catch {
      sourcePath = null
    }
  }

  if (!sourcePath) {
    return { provisioned: false, updated: false, targetPath: null }
  }

  let sourceBytes: Buffer
  try {
    const st = await fs.stat(sourcePath)
    if (!st.isFile()) {
      return { provisioned: false, updated: false, targetPath: null }
    }
    sourceBytes = await fs.readFile(sourcePath)
  } catch (err) {
    options?.log?.(
      `provisionMcpBundle read failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { provisioned: false, updated: false, targetPath: null }
  }

  const baseHome = (options?.homeDir ?? os.homedir()).trim()
  if (!baseHome) {
    return { provisioned: false, updated: false, targetPath: null }
  }

  const targetDir = path.join(baseHome, '.gemini', 'agy-swarm-bridge')
  const targetPath = path.join(targetDir, 'mcp-server.mjs')

  try {
    const st = await fs.lstat(targetPath)
    if (st.isFile()) {
      const existingBytes = await fs.readFile(targetPath)
      if (existingBytes.equals(sourceBytes)) {
        return { provisioned: true, updated: false, targetPath }
      }
    }
  } catch {
    // Missing or unreadable target — proceed to write.
  }

  const tmpPath = path.join(
    targetDir,
    `.mcp-server.mjs.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  )

  try {
    await fs.mkdir(targetDir, { recursive: true })
    await fs.writeFile(tmpPath, sourceBytes, { mode: 0o600 })
    await fs.rename(tmpPath, targetPath)
    return { provisioned: true, updated: true, targetPath }
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined)
    options?.log?.(
      `provisionMcpBundle write failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { provisioned: false, updated: false, targetPath: null }
  }
}

/**
 * Serialized, coalesced per-key `orca.storage.set` writer so rapid updates never
 * reorder on disk and pending writes can be cleanly flushed in `deactivate()`.
 */
function writeStorageCoalesced(
  rt: WorkerRuntime,
  key: string,
  getLatest: () => JsonValue,
): Promise<void> {
  let channel = rt.storageChannels.get(key)
  if (!channel) {
    channel = { inFlight: null, dirty: false, getLatest: null }
    rt.storageChannels.set(key, channel)
  }
  channel.dirty = true
  channel.getLatest = getLatest

  if (channel.inFlight) {
    return channel.inFlight
  }

  const drain = (async () => {
    while (channel.dirty && channel.getLatest) {
      channel.dirty = false
      const value = channel.getLatest()
      try {
        await rt.orca.storage.set(key, value)
      } catch (err) {
        rt.orca.log(
          `storage.set(${key}) failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  })()

  channel.inFlight = drain
  void drain.finally(() => {
    if (channel && channel.inFlight === drain) {
      channel.inFlight = null
    }
  })

  return drain
}

async function flushAllStorageWrites(rt: WorkerRuntime): Promise<void> {
  const pending: Promise<void>[] = []
  for (const channel of rt.storageChannels.values()) {
    if (channel.inFlight) {
      pending.push(channel.inFlight)
    }
  }
  if (pending.length === 0) return
  await withFastTimeout(Promise.allSettled(pending), DEACTIVATE_FLUSH_TIMEOUT_MS)
}

function fitStateWithinByteBudget(state: PanelViewState, maxBytes: number): PanelViewState {
  const measure = (candidate: PanelViewState): number =>
    Buffer.byteLength(JSON.stringify(candidate), 'utf8')

  if (measure(state) <= maxBytes) {
    return state
  }

  if (!state.snapshot) {
    return state
  }

  let snapshot: SwarmSnapshotView = { ...state.snapshot }
  let candidate: PanelViewState = { ...state, snapshot }

  // 1. Drop bulky rawViewJson first if present
  if (snapshot.overview?.rawViewJson) {
    snapshot = {
      ...snapshot,
      overview: { ...snapshot.overview, rawViewJson: null },
    }
    candidate = { ...state, snapshot }
    if (measure(candidate) <= maxBytes) return candidate
  }

  // 2. Trim oldest board posts progressively while updating hasOlderMessages
  let posts = [...snapshot.posts]
  while (posts.length > 10 && measure(candidate) > maxBytes) {
    const nextLen = Math.max(10, Math.floor(posts.length / 2))
    posts = posts.slice(posts.length - nextLen)
    snapshot = {
      ...snapshot,
      posts,
      hasOlderMessages: true,
    }
    candidate = { ...state, snapshot }
  }
  if (measure(candidate) <= maxBytes) return candidate

  // 3. Drop custom viewHtml if still over budget (panel falls back cleanly to Plain View)
  if (snapshot.overview?.viewHtml) {
    snapshot = {
      ...snapshot,
      overview: { ...snapshot.overview, viewHtml: null },
    }
    candidate = { ...state, snapshot }
    if (measure(candidate) <= maxBytes) return candidate
  }

  // 4. Trim remaining posts down to minimum tail if needed
  while (posts.length > 0 && measure(candidate) > maxBytes) {
    posts = posts.slice(Math.ceil(posts.length / 2))
    snapshot = {
      ...snapshot,
      posts,
      hasOlderMessages: true,
    }
    candidate = { ...state, snapshot }
  }

  return candidate
}

function postToast(rt: WorkerRuntime, toast: SwarmToastEvent): void {
  if (!rt.active || rt.disposed) return
  try {
    rt.orca.panels.post('swarm.toast', toast)
  } catch {
    // Ignore panel broadcast errors when no panel is open.
  }
}

function postState(rt: WorkerRuntime, state: PanelViewState): void {
  if (!rt.active || rt.disposed) return
  try {
    const bounded = fitStateWithinByteBudget(state, MAX_PANEL_POST_BYTES)
    rt.orca.panels.post('swarm.stateChanged', bounded)
  } catch (err) {
    rt.orca.log(`panels.post(swarm.stateChanged) failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function canonicalPathKey(rawPath: string): string {
  const norm = normalizeLocalPath(rawPath)
  if (!norm) return ''
  const trimmed = norm.length > 3 ? norm.replace(/\/+$/, '') : norm
  return /^[a-z]:/i.test(trimmed) ? trimmed.toLowerCase() : trimmed
}

function pathMatchesOrContains(candidatePath: string, rootPath: string): boolean {
  const cand = canonicalPathKey(candidatePath)
  const root = canonicalPathKey(rootPath)
  if (!cand || !root) return false
  if (cand === root) return true
  const prefix = root.endsWith('/') ? root : `${root}/`
  return cand.startsWith(prefix)
}

async function refreshWorkspaceList(rt: WorkerRuntime): Promise<void> {
  if (!rt.active || rt.disposed || !rt.orca.host.has('workspace.list')) return
  try {
    const res = await rt.orca.host.call('workspace.list')
    if (!rt.active || rt.disposed) return
    const list = Array.isArray(res?.workspaces) ? res.workspaces : []
    rt.workspaceCache.clear()
    for (const ws of list) {
      if (ws && typeof ws.id === 'string') {
        rt.workspaceCache.set(ws.id, {
          id: ws.id,
          kind: ws.kind,
          name: ws.name,
          project: ws.project ?? null,
          projectId: ws.projectId ?? null,
          path: ws.path,
          branch: ws.branch ?? null,
          hostId: ws.hostId ?? null,
        })
      }
    }
  } catch (err) {
    rt.orca.log(`workspace.list failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function refreshFocusedContext(rt: WorkerRuntime, fromInit = false): Promise<void> {
  if (!rt.active || rt.disposed || !rt.orca.host.has('workspace.readContext')) return
  try {
    const ctx = await rt.orca.host.call('workspace.readContext')
    if (!rt.active || rt.disposed) return
    if (fromInit && rt.focusedContextUpdatedByEvent) return
    rt.focusedContext = ctx
      ? {
          workspaceId: ctx.workspaceId,
          branch: ctx.branch,
          displayName: ctx.displayName,
          terminals: Array.isArray(ctx.terminals) ? ctx.terminals : [],
        }
      : null
  } catch {
    // Keep last known context if unavailable.
  }
}

async function loadSettings(rt: WorkerRuntime): Promise<void> {
  if (!rt.active || rt.disposed) return
  try {
    const raw = await rt.orca.settings.get()
    if (!rt.active || rt.disposed) return
    rt.settings = normalizeSettings(raw)
  } catch {
    if (!rt.disposed) {
      rt.settings = { ...DEFAULT_SETTINGS }
    }
  }
}

function getFocusedWorkspace(rt: WorkerRuntime): CachedWorkspace | null {
  const id = rt.focusedContext?.workspaceId
  if (id && rt.workspaceCache.has(id)) {
    return rt.workspaceCache.get(id) ?? null
  }
  if (rt.focusedContext?.displayName) {
    for (const ws of rt.workspaceCache.values()) {
      if (ws.name === rt.focusedContext.displayName) {
        return ws
      }
    }
  }
  return null
}

/**
 * Strictly resolves the local Orca workspace owning a swarm by matching the swarm's
 * own `workspacePaths` against positively local entries in `workspace.list`.
 * NEVER falls back to an unrelated focused workspace (Project A) or arbitrary first workspace.
 */
function resolveSwarmOwningWorkspace(
  rt: WorkerRuntime,
  swarmLike?: { primaryWorkspacePath?: string | null; workspacePaths?: readonly string[] } | null,
): CachedWorkspace | null {
  if (!swarmLike) return null

  const candidatePaths = Array.from(
    new Set(
      [swarmLike.primaryWorkspacePath, ...(swarmLike.workspacePaths ?? [])]
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .map((p) => normalizeLocalPath(p))
        .filter((p) => p.length > 0),
    ),
  )

  if (candidatePaths.length === 0) {
    return null
  }

  const localWorkspaces = Array.from(rt.workspaceCache.values()).filter((ws) =>
    isPositivelyLocalWorkspace(ws),
  )
  const focusedId = rt.focusedContext?.workspaceId ?? null

  // 1. Exact canonical path match (prefer focused workspace only on exact path tie)
  let exactMatch: CachedWorkspace | null = null
  for (const ws of localWorkspaces) {
    const wsKey = canonicalPathKey(ws.path)
    if (!wsKey) continue
    if (candidatePaths.some((c) => canonicalPathKey(c) === wsKey)) {
      if (!exactMatch || ws.id === focusedId) {
        exactMatch = ws
      }
    }
  }
  if (exactMatch) {
    return exactMatch
  }

  // 2. Most specific (longest) local workspace root containing a swarm path
  let bestContained: CachedWorkspace | null = null
  let bestLen = -1
  for (const ws of localWorkspaces) {
    const wsKey = canonicalPathKey(ws.path)
    if (!wsKey) continue
    if (candidatePaths.some((c) => pathMatchesOrContains(c, ws.path))) {
      if (wsKey.length > bestLen || (wsKey.length === bestLen && ws.id === focusedId)) {
        bestContained = ws
        bestLen = wsKey.length
      }
    }
  }
  return bestContained
}

async function ensureSwarmOwningWorkspace(
  rt: WorkerRuntime,
  swarmLike?: { primaryWorkspacePath?: string | null; workspacePaths?: readonly string[] } | null,
): Promise<CachedWorkspace | null> {
  const existing = resolveSwarmOwningWorkspace(rt, swarmLike)
  if (existing) return existing
  if (!swarmLike) return null
  await refreshWorkspaceList(rt)
  if (!rt.active || rt.disposed) return null
  return resolveSwarmOwningWorkspace(rt, swarmLike)
}

/**
 * Resolves the canonical local repo path for a swarm's Git operations strictly
 * from the swarm's own owning workspace or `workspacePaths` — NEVER from an
 * unrelated focused Orca project.
 */
function resolveSwarmBaseRepoPath(
  swarmLike?: { primaryWorkspacePath?: string | null; workspacePaths?: readonly string[] } | null,
  owningWs?: CachedWorkspace | null,
): string | null {
  if (owningWs?.path) {
    return normalizeLocalPath(owningWs.path)
  }
  const direct = swarmLike?.primaryWorkspacePath ?? swarmLike?.workspacePaths?.[0] ?? null
  return direct ? normalizeLocalPath(direct) : null
}

function findLocalWorkspaceForExactPath(
  rt: WorkerRuntime,
  targetPath: string,
): CachedWorkspace | null {
  const targetKey = canonicalPathKey(targetPath)
  if (!targetKey) return null
  for (const ws of rt.workspaceCache.values()) {
    if (!isPositivelyLocalWorkspace(ws)) continue
    if (canonicalPathKey(ws.path) === targetKey) {
      return ws
    }
  }
  return null
}

function extractCoordinatorSessionIds(
  snapshot?: SwarmSnapshotView | null,
  swarmId?: string | null,
): string[] {
  const ids = new Set<string>()
  const coordMember = snapshot?.members.find(
    (m) => m.role === 'coordinator' || m.name === 'coordinator',
  )
  if (coordMember?.conversationId?.trim()) {
    ids.add(coordMember.conversationId.trim())
  }
  if (snapshot?.coordinatorConversationId?.trim()) {
    ids.add(snapshot.coordinatorConversationId.trim())
  }
  const rawSwarmId = (snapshot?.id ?? swarmId ?? '').trim()
  if (rawSwarmId) {
    ids.add(rawSwarmId)
    const colonIdx = rawSwarmId.lastIndexOf(':')
    if (colonIdx > 0 && colonIdx < rawSwarmId.length - 1) {
      ids.add(rawSwarmId.slice(colonIdx + 1))
    }
  }
  return Array.from(ids)
}

async function listLiveAgentsInWorkspace(
  rt: WorkerRuntime,
  workspaceId: string,
): Promise<
  | {
      ok: true
      agents: Array<{
        terminalId: string | null
        title: string | null
        agent: string | null
        state: 'working' | 'blocked' | 'waiting' | 'done'
        stateStartedAt: number
        sessionId?: string | null
      }>
    }
  | { ok: false; reason: 'workspace_not_focused' | 'unavailable' }
> {
  if (!rt.orca.host.has('agents.list')) {
    return { ok: false, reason: 'unavailable' }
  }

  const supportsWorkspaceParam = rt.orca.api.major > 1 || rt.orca.api.minor >= 10
  if (!supportsWorkspaceParam && rt.focusedContext?.workspaceId !== workspaceId) {
    return { ok: false, reason: 'workspace_not_focused' }
  }

  try {
    const res = await rt.orca.host.call(
      'agents.list',
      supportsWorkspaceParam ? { workspaceId } : undefined,
    )
    const agents = Array.isArray(res?.agents) ? res.agents : []
    return { ok: true, agents }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

/**
 * Strictly resolves the live Antigravity coordinator terminal for a swarm inside
 * its own Orca workspace using `agents.list`:
 * - Exact `sessionId` match against coordinator conversation ID, OR
 * - Single unambiguous live `antigravity` agent in that workspace when `sessionId`
 *   is unreported (or when no swarm session ID is targeted, e.g. `launchPreset`).
 * NEVER guesses when >=2 `antigravity` agents exist, NEVER matches by terminal title,
 * and NEVER falls back to stale caches.
 */
async function resolveCoordinatorSession(
  rt: WorkerRuntime,
  workspaceId: string | null,
  snapshot?: SwarmSnapshotView | null,
  swarmId?: string | null,
): Promise<CoordinatorResolutionResult> {
  if (!workspaceId) {
    return { ok: false, reason: 'workspace_not_open_in_orca' }
  }

  const ws = rt.workspaceCache.get(workspaceId)
  if (!isPositivelyLocalWorkspace(ws)) {
    return { ok: false, reason: 'workspace_not_open_in_orca' }
  }

  const listed = await listLiveAgentsInWorkspace(rt, workspaceId)
  if (!listed.ok) {
    return {
      ok: false,
      reason:
        listed.reason === 'workspace_not_focused'
          ? 'workspace_not_focused'
          : 'no_coordinator_terminal',
    }
  }

  const agyAgents = listed.agents.filter(
    (a): a is typeof a & { terminalId: string } =>
      a !== null &&
      a.agent === 'antigravity' &&
      typeof a.terminalId === 'string' &&
      a.terminalId.trim().length > 0,
  )

  if (agyAgents.length === 0) {
    return { ok: false, reason: 'no_coordinator_terminal' }
  }

  const coordIds = extractCoordinatorSessionIds(snapshot, swarmId)

  if (coordIds.length > 0) {
    const exactMatches = agyAgents.filter(
      (a) => typeof a.sessionId === 'string' && coordIds.includes(a.sessionId.trim()),
    )
    if (exactMatches.length === 1) {
      const termId = exactMatches[0].terminalId
      for (const cid of coordIds) {
        rt.sessionToTerminal.set(cid, termId)
      }
      rt.workspaceToAgyTerminal.set(workspaceId, termId)
      return { ok: true, terminalId: termId, exact: true }
    }
    if (exactMatches.length > 1) {
      return { ok: false, reason: 'ambiguous_coordinator_terminal' }
    }
  }

  if (agyAgents.length === 1) {
    const sole = agyAgents[0]
    const soleSessionId = typeof sole.sessionId === 'string' ? sole.sessionId.trim() : ''
    if (!soleSessionId || coordIds.length === 0) {
      rt.workspaceToAgyTerminal.set(workspaceId, sole.terminalId)
      return { ok: true, terminalId: sole.terminalId, exact: false }
    }
    // Single live Antigravity agent positively belongs to a different session!
    return { ok: false, reason: 'no_coordinator_terminal' }
  }

  // >= 2 live Antigravity agents in workspace and none matched uniquely by sessionId.
  return { ok: false, reason: 'ambiguous_coordinator_terminal' }
}

async function ensureWorkspaceFocusedForTerminalInput(
  rt: WorkerRuntime,
  workspaceId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (rt.focusedContext?.workspaceId === workspaceId) {
    return { ok: true }
  }

  await refreshFocusedContext(rt)
  if (rt.disposed || !rt.active) {
    return { ok: false, error: 'workspace_not_focused' }
  }
  if (rt.focusedContext?.workspaceId === workspaceId) {
    return { ok: true }
  }

  if (!rt.orca.host.has('workspace.open')) {
    return { ok: false, error: 'workspace_not_focused' }
  }

  try {
    await rt.orca.host.call('workspace.open', { workspaceId })
    if (rt.disposed || !rt.active) {
      return { ok: false, error: 'workspace_not_focused' }
    }
    const ws = rt.workspaceCache.get(workspaceId)
    if (rt.focusedContext?.workspaceId !== workspaceId && ws) {
      rt.focusedContext = {
        workspaceId: ws.id,
        branch: ws.branch ?? '',
        displayName: ws.name,
        terminals: [],
      }
    }
    return { ok: true }
  } catch (err) {
    rt.orca.log(
      `workspace.open(${workspaceId}) failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { ok: false, error: 'workspace_not_focused' }
  }
}

function splitTextChunks(text: string, maxChars = MAX_SEND_TEXT_CHARS): string[] {
  if (text.length <= maxChars) return [text]
  const chunks: string[] = []
  let offset = 0
  while (offset < text.length) {
    let end = Math.min(offset + maxChars, text.length)
    // Avoid splitting UTF-16 surrogate pairs across chunks.
    if (end < text.length) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff && end - offset > 1) {
        end -= 1
      }
    }
    chunks.push(text.slice(offset, end))
    offset = end
  }
  return chunks
}

function enqueuePerKey<T>(
  map: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = map.get(key) ?? Promise.resolve()
  const resultPromise = prev.catch(() => undefined).then(task)
  const settled = resultPromise.then(
    () => undefined,
    () => undefined,
  )
  map.set(key, settled)
  void settled.finally(() => {
    if (map.get(key) === settled) {
      map.delete(key)
    }
  })
  return resultPromise
}

/**
 * Serializes terminal text transmission per `terminalId` and halts immediately
 * on the first `{ accepted: false }` or host error — never sending remaining chunks
 * or `enter: true` after a rejection.
 */
async function sendTextChunked(
  rt: WorkerRuntime,
  terminalId: string,
  text: string,
  enter: boolean,
): Promise<ChunkedSendResult> {
  return enqueuePerKey(rt.sendQueues, terminalId, async () => {
    const chunks = splitTextChunks(text, MAX_SEND_TEXT_CHARS)
    let chunksSent = 0
    for (let i = 0; i < chunks.length; i += 1) {
      if (!rt.active || rt.disposed) {
        return {
          ok: false,
          sent: false,
          chunksSent,
          totalChunks: chunks.length,
          status: 'partial_refused',
          error: 'worker_deactivated',
        }
      }
      const isLast = i === chunks.length - 1
      try {
        const res = await rt.orca.host.call('terminal.sendText', {
          terminalId,
          text: chunks[i],
          enter: isLast ? enter : false,
        })
        if (!res || res.accepted === false) {
          return {
            ok: false,
            sent: false,
            chunksSent,
            totalChunks: chunks.length,
            status: 'partial_refused',
            error: 'terminal_send_refused',
          }
        }
        chunksSent += 1
      } catch (err) {
        return {
          ok: false,
          sent: false,
          chunksSent,
          totalChunks: chunks.length,
          status: 'partial_refused',
          error: extractHostErrorCode(err) ?? 'action_failed',
        }
      }
    }
    return {
      ok: true,
      sent: enter,
      chunksSent,
      totalChunks: chunks.length,
      status: enter ? 'sent' : 'inserted',
    }
  })
}

function isValidSessionId(raw: string): boolean {
  return (
    raw.length >= 1 &&
    raw.length <= MAX_SESSION_ID_CHARS &&
    !raw.startsWith('-') &&
    !/\s/.test(raw) &&
    !UNICODE_CONTROL_OR_FORMAT_RE.test(raw)
  )
}

function isValidBranchName(raw: string): boolean {
  return (
    raw.length >= 1 &&
    raw.length <= MAX_BRANCH_NAME_CHARS &&
    !raw.startsWith('-') &&
    !raw.startsWith('/') &&
    !/\s/.test(raw) &&
    !UNICODE_CONTROL_OR_FORMAT_RE.test(raw) &&
    !INVALID_GIT_BRANCH_RE.test(raw)
  )
}

function sanitizeWorkspaceName(raw: string, fallback: string): string {
  const cleaned = stripControlChars(raw).replace(/\s+/g, ' ').trim()
  const chosen =
    cleaned ||
    stripControlChars(fallback).replace(/\s+/g, ' ').trim() ||
    'swarm-worktree'
  return clampUtf16(chosen, MAX_WORKSPACE_NAME_CHARS)
}

function resolveWorkspaceRelativePath(
  rawPath: string,
  candidateRoots: ReadonlyArray<string>,
): { ok: true; path: string } | { ok: false; error: 'outside_workspace' | 'path_too_long' } {
  const trimmed = rawPath.trim()
  if (!trimmed || UNICODE_CONTROL_OR_FORMAT_RE.test(trimmed)) {
    return { ok: false, error: 'outside_workspace' }
  }

  let normalized = normalizeLocalPath(trimmed)
  if (!normalized) return { ok: false, error: 'outside_workspace' }

  for (const root of candidateRoots) {
    const normRoot = normalizeLocalPath(root).replace(/\/+$/, '')
    if (!normRoot) continue
    const isWinRoot = /^[a-z]:/i.test(normRoot)
    const lhs = isWinRoot ? normalized.toLowerCase() : normalized
    const rhs = isWinRoot ? normRoot.toLowerCase() : normRoot
    if (lhs.startsWith(`${rhs}/`)) {
      normalized = normalized.slice(normRoot.length + 1)
      break
    }
  }

  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2)
  }

  if (!normalized || /^[a-z]:/i.test(normalized) || normalized.startsWith('/')) {
    return { ok: false, error: 'outside_workspace' }
  }

  const segs = normalized.split('/')
  if (
    segs[0] === '' ||
    segs.some((s) => s === '..') ||
    !segs.some((s) => s !== '' && s !== '.')
  ) {
    return { ok: false, error: 'outside_workspace' }
  }

  if (normalized.length > MAX_EDITOR_PATH_CHARS) {
    return { ok: false, error: 'path_too_long' }
  }

  return { ok: true, path: normalized }
}

async function applyWatchdogEffects(
  rt: WorkerRuntime,
  snapshot: SwarmSnapshotView | null,
  generation?: number,
): Promise<void> {
  if (!rt.active || rt.disposed) return
  if (generation !== undefined && rt.refreshGeneration !== generation) return

  // Capture baseline keys (including any __wm:seq: / __wm:ts: watermarks) BEFORE evaluation.
  const baselineExportedKeys = rt.backend.exportWatchdogSeenKeys()

  const evalResult = rt.backend.evaluateWatchdog(snapshot, snapshot?.worktreeAudit ?? null, {
    notificationsLevel: rt.settings.notificationsLevel,
    visibleWhenIdle: true,
    locale: rt.locale,
    autoCommitSeen: false,
  })

  if (!rt.active || rt.disposed) return
  if (generation !== undefined && rt.refreshGeneration !== generation) return

  if (rt.orca.host.has('statusBar.update')) {
    try {
      const safeText = sanitizeStatusBarText(
        evalResult.statusBar.text,
        t(rt.locale, 'status.idle'),
      )
      const safeTooltip = sanitizeStatusBarTooltip(evalResult.statusBar.tooltip)
      await rt.orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: safeText,
        icon: evalResult.statusBar.icon,
        tone: evalResult.statusBar.tone,
        ...(safeTooltip !== undefined ? { tooltip: safeTooltip } : {}),
        visible: true,
      })
    } catch (err) {
      rt.orca.log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (evalResult.notifications.length > 0 && rt.settings.notificationsLevel !== 'off') {
    const newlyDelivered: Array<{ key: string; swarmId: string; seq?: number }> = []
    let anyFailedDelivery = false

    for (const note of evalResult.notifications) {
      if (!rt.active || rt.disposed) break
      if (generation !== undefined && rt.refreshGeneration !== generation) break
      if (rt.deliveredAlertKeys.has(note.key)) continue

      const clampedTitle = clampUtf16(stripControlChars(note.title).trim(), MAX_NOTIFICATION_TITLE_CHARS)
      const clampedBody =
        note.body !== undefined
          ? clampUtf16(stripControlChars(note.body), MAX_NOTIFICATION_BODY_CHARS)
          : undefined

      if (!clampedTitle) continue

      let delivered = false
      if (rt.orca.host.has('notifications.show')) {
        try {
          const res = await rt.orca.host.call(
            'notifications.show',
            clampedBody !== undefined
              ? { title: clampedTitle, body: clampedBody }
              : { title: clampedTitle },
          )
          delivered = res?.delivered === true
        } catch (err) {
          delivered = false
          rt.orca.log(
            `notifications.show failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      if (delivered) {
        newlyDelivered.push({ key: note.key, swarmId: note.swarmId, seq: note.seq })
        postToast(rt, {
          tone: note.severity === 'critical' ? 'warning' : 'info',
          title: clampedTitle,
          body: clampedBody,
        })
      } else {
        anyFailedDelivery = true
      }
    }

    // If any delivery failed (`delivered: false` or error), restore baseline exported keys
    // (preserving all `__wm:seq:` / `__wm:ts:` watermarks!) in case a backend auto-committed
    // during `evaluateWatchdog`, then commit ONLY confirmed `newlyDelivered` items.
    if (anyFailedDelivery) {
      rt.backend.loadWatchdogSeenKeys(baselineExportedKeys)
    }

    if (newlyDelivered.length > 0) {
      if (rt.backend.markWatchdogDelivered) {
        rt.backend.markWatchdogDelivered(newlyDelivered)
      } else {
        const merged = new Set(rt.backend.exportWatchdogSeenKeys())
        for (const item of newlyDelivered) merged.add(item.key)
        rt.backend.loadWatchdogSeenKeys(Array.from(merged))
      }
      const exported = rt.backend.exportWatchdogSeenKeys()
      rt.deliveredAlertKeys = new Set(exported)
      await writeStorageCoalesced(rt, STORAGE_KEY_SEEN_ALERTS, () =>
        rt.backend.exportWatchdogSeenKeys(),
      )
    } else if (anyFailedDelivery) {
      rt.deliveredAlertKeys = new Set(rt.backend.exportWatchdogSeenKeys())
    }
  }
}

function buildLoadingState(rt: WorkerRuntime): PanelViewState {
  const focusedWs = getFocusedWorkspace(rt)
  const workspaceId = rt.focusedContext?.workspaceId ?? focusedWs?.id ?? null
  const workspacePath = focusedWs?.path ? normalizeLocalPath(focusedWs.path) : null
  const workspaceName = rt.focusedContext?.displayName ?? focusedWs?.name ?? null
  return {
    scope: rt.scope,
    workspaceId,
    workspacePath,
    workspaceName,
    selectedSwarmId: rt.selectedSwarmId,
    swarms: [],
    snapshot: null,
    coordinatorTerminalId: null,
    settings: { ...rt.settings },
    refreshedAt: Date.now(),
    loading: rt.loading,
    loadError: rt.loadError,
  }
}

async function ensureHydrated(rt: WorkerRuntime): Promise<void> {
  if (rt.hydrated || rt.disposed) return
  if (rt.hydrationPromise) {
    await rt.hydrationPromise
  }
}

async function runHydration(rt: WorkerRuntime): Promise<void> {
  if (!rt.active || rt.disposed) return

  const loadStoragePromise = (async () => {
    try {
      const [seenRaw, launchesRaw] = await Promise.all([
        rt.orca.storage.get(STORAGE_KEY_SEEN_ALERTS),
        rt.orca.storage.get(STORAGE_KEY_TRACKED_LAUNCHES),
      ])
      if (!rt.active || rt.disposed) return
      const hydratedKeys = parseSeenKeys(seenRaw)
      const preHydrationLive = Array.from(rt.deliveredAlertKeys)
      rt.backend.loadWatchdogSeenKeys(hydratedKeys)
      if (preHydrationLive.length > 0) {
        if (rt.backend.markWatchdogDelivered) {
          rt.backend.markWatchdogDelivered(preHydrationLive)
        } else {
          const merged = new Set([...rt.backend.exportWatchdogSeenKeys(), ...preHydrationLive])
          rt.backend.loadWatchdogSeenKeys(Array.from(merged))
        }
      }
      rt.deliveredAlertKeys = new Set(rt.backend.exportWatchdogSeenKeys())
      const hydratedLaunches = parseTrackedLaunches(launchesRaw)
      rt.trackedLaunches = mergeTrackedLaunches(hydratedLaunches, rt.trackedLaunches)
    } catch {
      // Start fresh if storage cannot be read yet.
    }
  })()

  await Promise.all([
    loadSettings(rt),
    loadStoragePromise,
    refreshFocusedContext(rt, true),
    refreshWorkspaceList(rt),
  ])

  if (!rt.active || rt.disposed) return
  rt.hydrated = true
}

async function runBackgroundInit(rt: WorkerRuntime): Promise<void> {
  try {
    // P1 #6: Provision foreign-cwd-safe MCP bundle in background (outside mock tests)
    if (!rt.isTestBackend && !isUsingOverrideBackend()) {
      void provisionMcpBundle({ log: (msg) => rt.orca.log(msg) }).catch(() => undefined)
    }

    await ensureHydrated(rt)
    if (!rt.active || rt.disposed) return

    await refreshState(rt, { pushToPanels: true })
  } catch (err) {
    if (!rt.active || rt.disposed) return
    const msg = err instanceof Error ? err.message : String(err)
    rt.loading = false
    rt.loadError = msg
    rt.orca.log(`initial background init failed: ${msg}`)
    postState(rt, buildLoadingState(rt))
  }
}

async function refreshState(
  rt: WorkerRuntime,
  options?: {
    force?: boolean
    pushToPanels?: boolean
    beforeSeq?: number
    sinceSeq?: number
  },
): Promise<PanelViewState> {
  if (!rt.active || rt.disposed) {
    return rt.lastState ?? buildLoadingState(rt)
  }

  const force = Boolean(options?.force)
  const pushToPanels = Boolean(options?.pushToPanels)

  if (force) {
    rt.refreshGeneration += 1
  }

  // Singleflight with generation fencing & queued follow-up when context changed mid-scan
  if (rt.inFlightRefresh) {
    const joinedGen = rt.inFlightRefresh.generation
    if (
      !force &&
      options?.beforeSeq === undefined &&
      options?.sinceSeq === undefined &&
      joinedGen === rt.refreshGeneration
    ) {
      const existing = await rt.inFlightRefresh.promise
      if (pushToPanels && rt.active && !rt.disposed && rt.refreshGeneration === joinedGen) {
        postState(rt, existing)
      }
      return existing
    }

    return new Promise<PanelViewState>((resolve, reject) => {
      if (!rt.pendingRefresh) {
        rt.pendingRefresh = {
          force,
          pushToPanels,
          beforeSeq: options?.beforeSeq,
          sinceSeq: options?.sinceSeq,
          resolvers: [{ resolve, reject }],
        }
      } else {
        rt.pendingRefresh.force = rt.pendingRefresh.force || force
        rt.pendingRefresh.pushToPanels = rt.pendingRefresh.pushToPanels || pushToPanels
        if (options?.beforeSeq !== undefined) rt.pendingRefresh.beforeSeq = options.beforeSeq
        if (options?.sinceSeq !== undefined) rt.pendingRefresh.sinceSeq = options.sinceSeq
        rt.pendingRefresh.resolvers.push({ resolve, reject })
      }
    })
  }

  const myGen = rt.refreshGeneration
  const isStale = (): boolean => rt.disposed || !rt.active || rt.refreshGeneration !== myGen

  const run = async (): Promise<PanelViewState> => {
    await ensureHydrated(rt)
    if (isStale()) return rt.lastState ?? buildLoadingState(rt)

    if (force) {
      rt.backend.clearCaches?.()
      await Promise.all([refreshFocusedContext(rt), refreshWorkspaceList(rt), loadSettings(rt)])
    } else if (rt.focusedContext?.workspaceId && !rt.workspaceCache.has(rt.focusedContext.workspaceId)) {
      await refreshWorkspaceList(rt)
    }

    if (isStale()) return rt.lastState ?? buildLoadingState(rt)

    const capturedScope = rt.scope
    const capturedRequestedSwarmId = rt.selectedSwarmId
    const capturedLocale = rt.locale

    const focusedWs = getFocusedWorkspace(rt)
    const workspaceId = rt.focusedContext?.workspaceId ?? focusedWs?.id ?? null
    const workspacePath = focusedWs?.path ? normalizeLocalPath(focusedWs.path) : null
    const workspaceName = rt.focusedContext?.displayName ?? focusedWs?.name ?? null

    const swarms: SwarmSummary[] = await rt.backend.scanSwarms({
      workspacePath: capturedScope === 'workspace' ? workspacePath : null,
      includeHistorical: true,
      limit: 50,
    })

    if (isStale()) return rt.lastState ?? buildLoadingState(rt)

    let selectedId = capturedRequestedSwarmId
    if (selectedId && !swarms.some((s) => s.id === selectedId)) {
      selectedId = null
    }
    if (!selectedId && swarms.length > 0) {
      const preferred = swarms.find((s) => s.active) ?? swarms[0]
      selectedId = preferred?.id ?? null
    }

    const selectedSummary = selectedId ? (swarms.find((s) => s.id === selectedId) ?? null) : null
    const summaryOwningWs = selectedSummary
      ? resolveSwarmOwningWorkspace(rt, selectedSummary)
      : null
    // P1 #1: NEVER pass focused Project A's path as baseRepoPath for Swarm B!
    const swarmBaseRepoPath = resolveSwarmBaseRepoPath(selectedSummary, summaryOwningWs)

    const snapshot = selectedId
      ? await rt.backend.getSnapshot(selectedId, {
          baseRepoPath: swarmBaseRepoPath,
          auditWorktrees: true,
          tailMessages: 200,
          beforeSeq: options?.beforeSeq,
          sinceSeq: options?.sinceSeq,
          locale: capturedLocale,
        })
      : null

    if (isStale()) return rt.lastState ?? buildLoadingState(rt)

    const owningWs = snapshot ? resolveSwarmOwningWorkspace(rt, snapshot) : summaryOwningWs
    const coordRes = owningWs
      ? await resolveCoordinatorSession(rt, owningWs.id, snapshot, snapshot?.id ?? selectedId)
      : { ok: false as const }

    if (isStale()) return rt.lastState ?? buildLoadingState(rt)

    const coordinatorTerminalId = coordRes.ok ? (coordRes.terminalId ?? null) : null

    const enrichedSwarms = swarms.map((s) =>
      snapshot && s.id === snapshot.id
        ? {
            ...s,
            hasWorktrees: Boolean(
              snapshot.worktreeAudit && snapshot.worktreeAudit.worktrees.length > 0,
            ),
            hasAttention: s.hasAttention || snapshot.attention.length > 0,
          }
        : s,
    )

    const state: PanelViewState = fitStateWithinByteBudget(
      {
        scope: capturedScope,
        workspaceId,
        workspacePath,
        workspaceName,
        selectedSwarmId: selectedId,
        swarms: enrichedSwarms,
        snapshot,
        coordinatorTerminalId,
        settings: { ...rt.settings },
        refreshedAt: Date.now(),
        loading: false,
        loadError: null,
      },
      MAX_PANEL_RPC_BYTES,
    )

    if (isStale()) return rt.lastState ?? state

    rt.selectedSwarmId = selectedId
    rt.loading = false
    rt.loadError = null
    rt.lastState = state

    await applyWatchdogEffects(rt, snapshot, myGen)

    if (!isStale() && pushToPanels) {
      postState(rt, state)
    }

    return state
  }

  const promise = run()
  rt.inFlightRefresh = { generation: myGen, promise }

  try {
    return await promise
  } finally {
    if (rt.inFlightRefresh?.promise === promise) {
      rt.inFlightRefresh = null
    }
    const queued = rt.pendingRefresh
    if (queued) {
      rt.pendingRefresh = null
      if (rt.disposed || !rt.active) {
        const fallback = rt.lastState ?? buildLoadingState(rt)
        for (const waiter of queued.resolvers) {
          waiter.resolve(fallback)
        }
      } else {
        void refreshState(rt, {
          force: queued.force,
          pushToPanels: queued.pushToPanels,
          beforeSeq: queued.beforeSeq,
          sinceSeq: queued.sinceSeq,
        }).then(
          (nextState) => {
            for (const waiter of queued.resolvers) {
              waiter.resolve(nextState)
            }
          },
          (err) => {
            for (const waiter of queued.resolvers) {
              waiter.reject(err)
            }
          },
        )
      }
    }
  }
}

function scheduleDebouncedRefresh(rt: WorkerRuntime, delayMs = DEBOUNCE_REFRESH_MS): void {
  if (!rt.active || rt.disposed) return
  if (rt.debounceTimer !== null) {
    clearTimeout(rt.debounceTimer)
  }
  rt.debounceTimer = setTimeout(() => {
    rt.debounceTimer = null
    if (!rt.active || rt.disposed) return
    void refreshState(rt, { pushToPanels: true }).catch((err) => {
      rt.orca.log(`debounced refresh failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }, delayMs)
  unrefTimer(rt.debounceTimer)
}

async function resolveTargetSnapshotAndMember(
  rt: WorkerRuntime,
  swarmIdInput: string | undefined,
  memberName: string,
  options?: { auditWorktrees?: boolean; fresh?: boolean },
): Promise<{
  snapshot: SwarmSnapshotView | null
  member: SwarmMemberView | null
  owningWorkspace: CachedWorkspace | null
  workspaceId: string | null
  baseRepoPath: string | null
}> {
  await ensureHydrated(rt)
  const state =
    options?.fresh || !rt.lastState
      ? await refreshState(rt)
      : rt.lastState

  const targetSwarmId = swarmIdInput?.trim() || state.selectedSwarmId
  let snapshot: SwarmSnapshotView | null = null

  if (targetSwarmId) {
    const matchedSummary = state.swarms.find((s) => s.id === targetSwarmId) ?? null
    const summaryWs = matchedSummary ? resolveSwarmOwningWorkspace(rt, matchedSummary) : null
    // P1 #1: NEVER supply focused Project A's path as baseRepoPath for Swarm B!
    const summaryBaseRepo = resolveSwarmBaseRepoPath(matchedSummary, summaryWs)
    snapshot = await rt.backend.getSnapshot(targetSwarmId, {
      baseRepoPath: summaryBaseRepo,
      auditWorktrees: options?.auditWorktrees !== false,
      locale: rt.locale,
    })
  }

  const member = snapshot?.members.find((m) => m.name === memberName) ?? null
  const owningWorkspace = snapshot ? await ensureSwarmOwningWorkspace(rt, snapshot) : null
  const workspaceId = owningWorkspace?.id ?? null
  const baseRepoPath = resolveSwarmBaseRepoPath(snapshot, owningWorkspace)

  return { snapshot, member, owningWorkspace, workspaceId, baseRepoPath }
}

function fitCrossShellCodexCommand(
  dispatch: CodexReviewDispatch,
  rebuildWithReducedFiles: (maxFiles: number) => CodexReviewDispatch,
): string | null {
  const isAlreadyCrossShell =
    dispatch.shellCommand.startsWith('node -e "') &&
    !/Set-Location/i.test(dispatch.shellCommand)

  if (isAlreadyCrossShell && dispatch.shellCommand.length <= MAX_TERMINAL_COMMAND_CHARS) {
    return dispatch.shellCommand
  }

  let candidate = buildCrossShellExecCommand('orca', dispatch.orcaCliArgs)
  if (candidate.length <= MAX_TERMINAL_COMMAND_CHARS) {
    return candidate
  }

  // Progressively trim file list so final encoded command stays <= 4096 chars.
  for (const limit of [20, 10, 5, 0]) {
    const smaller = rebuildWithReducedFiles(limit)
    candidate = buildCrossShellExecCommand('orca', smaller.orcaCliArgs)
    if (candidate.length <= MAX_TERMINAL_COMMAND_CHARS) {
      return candidate
    }
    dispatch = smaller
  }

  // Binary search --spec length as final guarantee <= 4096 chars.
  const specIdx = dispatch.orcaCliArgs.indexOf('--spec')
  if (specIdx >= 0 && specIdx + 1 < dispatch.orcaCliArgs.length) {
    const fullSpec = dispatch.orcaCliArgs[specIdx + 1]
    let lo = 0
    let hi = fullSpec.length
    let best: string | null = null
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      const trimmedSpec = mid < fullSpec.length ? `${clampUtf16(fullSpec, mid)}…` : fullSpec
      const args = [...dispatch.orcaCliArgs]
      args[specIdx + 1] = trimmedSpec
      const cmd = buildCrossShellExecCommand('orca', args)
      if (cmd.length <= MAX_TERMINAL_COMMAND_CHARS) {
        best = cmd
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (best) return best
  }

  return null
}

async function launchPreset(
  rt: WorkerRuntime,
  params: {
    presetId: PresetId
    task?: string
    autoSend?: boolean
    locale?: Locale
  },
): Promise<LaunchPresetOutput> {
  const locale = resolveRequestLocale(rt, params.locale)
  if (!VALID_PRESETS.has(params.presetId)) {
    throw createWorkerError('invalid_params', `Unknown presetId: ${String(params.presetId)}`)
  }

  await ensureHydrated(rt)
  const focusedWs = getFocusedWorkspace(rt)
  const isLocalFocused = isPositivelyLocalWorkspace(focusedWs)
  const workspaceId = isLocalFocused && focusedWs ? focusedWs.id : null
  const workspacePath = isLocalFocused && focusedWs ? normalizeLocalPath(focusedWs.path) : undefined

  const agyFastCliPath = rt.settings.includeAgyFastBootstrap
    ? await rt.backend.detectAgyFastCliPath()
    : null

  const prompt = rt.backend.buildPresetPrompt(params.presetId, {
    task: params.task,
    workspacePath,
    includeAgyFast: rt.settings.includeAgyFastBootstrap,
    agyFastCliPath,
    customRules: rt.settings.customWorkerBootstrap || undefined,
    codexModel: rt.settings.codexReviewModel,
    codexEffort: rt.settings.codexReviewEffort,
    locale,
  })

  if (!workspaceId) {
    return {
      ok: false,
      presetId: params.presetId,
      prompt,
      sent: false,
      error: 'missing_workspace',
      message: t(locale, 'worker.presetNoWorkspace'),
    }
  }

  const presetTitle = t(locale, `preset.${params.presetId}.title`)
  const shouldSend = Boolean(params.autoSend ?? rt.settings.autoSendCoordinatorPrompts)

  // Only reuse an existing Antigravity terminal if positively and unambiguously identified
  // in the focused workspace via live `agents.list`.
  const existingCoord = await resolveCoordinatorSession(rt, workspaceId, null, null)
  const existingTerminalId = existingCoord.ok ? existingCoord.terminalId : undefined

  let terminalId: string | undefined
  let finalStatus: TerminalSendStatus = 'launched'
  let finalSent = false

  if (existingTerminalId && rt.orca.host.has('terminal.sendText')) {
    const focusCheck = await ensureWorkspaceFocusedForTerminalInput(rt, workspaceId)
    if (!focusCheck.ok) {
      return {
        ok: false,
        presetId: params.presetId,
        terminalId: existingTerminalId,
        prompt,
        sent: false,
        status: 'partial_refused',
        error: 'workspace_not_focused',
        message: t(locale, 'worker.workspaceNotFocused'),
      }
    }

    const sendRes = await sendTextChunked(rt, existingTerminalId, prompt, shouldSend)
    terminalId = existingTerminalId
    if (!sendRes.ok) {
      const errMsg = t(locale, 'worker.presetSendRefused', { preset: presetTitle })
      postToast(rt, {
        tone: 'warning',
        title: t(locale, 'worker.toast.presetTitle'),
        body: errMsg,
      })
      return {
        ok: false,
        presetId: params.presetId,
        terminalId,
        prompt,
        sent: false,
        status: 'partial_refused',
        error: sendRes.error ?? 'terminal_send_refused',
        message: errMsg,
      }
    }

    finalStatus = sendRes.status
    finalSent = sendRes.sent
    if (!shouldSend && rt.orca.host.has('terminal.focus')) {
      await rt.orca.host.call('terminal.focus', { terminalId }).catch(() => undefined)
    }
  } else if (rt.orca.host.has('agent.launch')) {
    const inlineLaunchPrompt = shouldSend && prompt.length <= MAX_SEND_TEXT_CHARS
    const launched = await rt.orca.host.call(
      'agent.launch',
      inlineLaunchPrompt
        ? { workspaceId, agent: 'antigravity', prompt }
        : { workspaceId, agent: 'antigravity' },
    )
    terminalId = launched.terminalId
    rt.workspaceToAgyTerminal.set(workspaceId, terminalId)

    if (inlineLaunchPrompt) {
      finalStatus = 'launched'
      finalSent = true
    } else if (rt.orca.host.has('terminal.sendText')) {
      const sendRes = await sendTextChunked(rt, terminalId, prompt, shouldSend)
      if (!sendRes.ok) {
        const errMsg = t(locale, 'worker.presetLaunchedPromptRefused', { preset: presetTitle })
        postToast(rt, {
          tone: 'warning',
          title: t(locale, 'worker.toast.presetTitle'),
          body: errMsg,
        })
        return {
          ok: false,
          presetId: params.presetId,
          terminalId,
          prompt,
          sent: false,
          status: 'partial_refused',
          error: sendRes.error ?? 'terminal_send_refused',
          message: errMsg,
        }
      }
      finalStatus = sendRes.status
      finalSent = sendRes.sent
    } else {
      finalStatus = 'launched'
      finalSent = false
    }

    if (rt.orca.host.has('terminal.focus')) {
      await rt.orca.host.call('terminal.focus', { terminalId }).catch(() => undefined)
    }
  } else {
    return {
      ok: false,
      presetId: params.presetId,
      prompt,
      sent: false,
      error: 'unavailable',
      message: t(locale, 'worker.presetNoHostApi'),
    }
  }

  const message = finalSent
    ? t(locale, 'worker.presetLaunched', { preset: presetTitle })
    : t(locale, 'worker.presetPrepared', { preset: presetTitle })

  postToast(rt, {
    tone: 'success',
    title: t(locale, 'worker.toast.presetTitle'),
    body: message,
  })

  return {
    ok: true,
    presetId: params.presetId,
    terminalId,
    prompt,
    sent: finalSent,
    status: finalStatus,
    message,
  }
}

async function launchCodexReview(
  rt: WorkerRuntime,
  params?: {
    swarmId?: string
    branch?: string
    changedFiles?: string[]
    extraInstructions?: string
    model?: string
    effort?: CodexReasoningEffort
    locale?: Locale
  },
): Promise<LaunchCodexReviewOutput> {
  const locale = resolveRequestLocale(rt, params?.locale)
  await ensureHydrated(rt)
  const state = rt.lastState ?? (await refreshState(rt))

  let snapshot = state.snapshot
  const explicitSwarmId = params?.swarmId?.trim()
  if (explicitSwarmId && snapshot?.id !== explicitSwarmId) {
    const matchedSummary = state.swarms.find((s) => s.id === explicitSwarmId) ?? null
    const summaryWs = matchedSummary ? resolveSwarmOwningWorkspace(rt, matchedSummary) : null
    snapshot = await rt.backend.getSnapshot(explicitSwarmId, {
      baseRepoPath: resolveSwarmBaseRepoPath(matchedSummary, summaryWs),
      auditWorktrees: true,
      locale,
    })
  }

  // P1 #1: When targeting a swarm, strictly resolve that swarm's owning Orca workspace.
  // Only fall back to the focused local workspace when NO swarm is targeted at all.
  let owningWs: CachedWorkspace | null = null
  if (snapshot || explicitSwarmId) {
    owningWs = snapshot ? await ensureSwarmOwningWorkspace(rt, snapshot) : null
  } else {
    const focused = getFocusedWorkspace(rt)
    owningWs = isPositivelyLocalWorkspace(focused) ? focused : null
  }

  const workspaceId = owningWs?.id ?? null
  const model = params?.model?.trim() || rt.settings.codexReviewModel || 'gpt-6.2-astra'
  const rawEffort = params?.effort || rt.settings.codexReviewEffort || 'xhigh'
  const effort: CodexReasoningEffort = VALID_EFFORTS.has(rawEffort) ? rawEffort : 'xhigh'

  const auditedFiles =
    params?.changedFiles ??
    Array.from(
      new Set(
        (snapshot?.worktreeAudit?.worktrees ?? []).flatMap((wt) => wt.changedFiles ?? []),
      ),
    )

  const branch =
    params?.branch?.trim() ||
    owningWs?.branch ||
    (!snapshot && !explicitSwarmId ? rt.focusedContext?.branch : undefined) ||
    undefined

  const buildDispatch = (maxFiles: number): CodexReviewDispatch =>
    rt.backend.buildCodexReviewDispatch({
      swarmTitle: snapshot?.title,
      branch,
      changedFiles: auditedFiles.slice(0, maxFiles),
      extraInstructions: params?.extraInstructions,
      model,
      effort,
      locale,
    })

  const dispatch = buildDispatch(40)
  const safeCommand = fitCrossShellCodexCommand(dispatch, buildDispatch)

  if (!workspaceId) {
    const errorCode = snapshot || explicitSwarmId ? 'workspace_not_open_in_orca' : 'missing_workspace'
    return {
      ok: false,
      command: safeCommand ?? '',
      model: dispatch.model,
      effort: dispatch.effort,
      error: errorCode,
      message:
        errorCode === 'workspace_not_open_in_orca'
          ? t(locale, 'worker.workspaceNotOpenInOrca')
          : t(locale, 'worker.codexNoWorkspace'),
    }
  }

  if (!safeCommand || safeCommand.length > MAX_TERMINAL_COMMAND_CHARS) {
    return {
      ok: false,
      command: '',
      model: dispatch.model,
      effort: dispatch.effort,
      error: 'command_too_long',
      message: t(locale, 'worker.commandTooLong'),
    }
  }

  const title = sanitizeTerminalTitle(
    `Codex Review (${dispatch.model} ${dispatch.effort})`,
    'Codex Review',
  )

  let created: { terminalId: string }
  try {
    created = await rt.orca.host.call('terminal.create', {
      workspaceId,
      title,
      command: safeCommand,
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      command: safeCommand,
      model: dispatch.model,
      effort: dispatch.effort,
      error: extractHostErrorCode(err) ?? 'action_failed',
      message: t(locale, 'worker.codexLaunchFailed', { reason }),
    }
  }

  if (!created?.terminalId) {
    return {
      ok: false,
      command: safeCommand,
      model: dispatch.model,
      effort: dispatch.effort,
      error: 'action_failed',
      message: t(locale, 'worker.codexLaunchFailed', { reason: 'missing terminalId' }),
    }
  }

  if (rt.orca.host.has('terminal.focus')) {
    await rt.orca.host
      .call('terminal.focus', { terminalId: created.terminalId })
      .catch(() => undefined)
  }

  const message = t(locale, 'worker.codexLaunched', {
    model: dispatch.model,
    effort: dispatch.effort,
  })
  postToast(rt, {
    tone: 'info',
    title: t(locale, 'worker.toast.codexTitle'),
    body: message,
  })

  return {
    ok: true,
    terminalId: created.terminalId,
    command: safeCommand,
    model: dispatch.model,
    effort: dispatch.effort,
    message,
  }
}

function registerEvents(rt: WorkerRuntime): void {
  rt.disposables.push(
    rt.orca.events.on('workspace.changed', async (payload) => {
      if (!rt.active || rt.disposed) return
      rt.focusedContextUpdatedByEvent = true
      rt.focusedContext = payload.context
        ? {
            workspaceId: payload.context.workspaceId,
            branch: payload.context.branch,
            displayName: payload.context.displayName,
            terminals: Array.isArray(payload.context.terminals) ? payload.context.terminals : [],
          }
        : null

      rt.refreshGeneration += 1

      if (rt.focusedContext?.workspaceId && !rt.workspaceCache.has(rt.focusedContext.workspaceId)) {
        await refreshWorkspaceList(rt)
      }

      if (!rt.active || rt.disposed) return
      await refreshState(rt, { pushToPanels: true })
    }),
  )

  rt.disposables.push(
    rt.orca.events.on('agent.status.changed', (payload) => {
      if (!rt.active || rt.disposed) return
      const wsId = payload.workspaceListId ?? payload.workspaceId ?? null
      const cachedWs = wsId ? (rt.workspaceCache.get(wsId) ?? null) : null
      if (wsId && isPositivelyLocalWorkspace(cachedWs)) {
        if (payload.terminalId && payload.sessionId) {
          rt.sessionToTerminal.set(payload.sessionId, payload.terminalId)
        }
        if (payload.terminalId && payload.title && /agy|antigravity/i.test(payload.title)) {
          rt.workspaceToAgyTerminal.set(wsId, payload.terminalId)
        }
      }
      scheduleDebouncedRefresh(rt, DEBOUNCE_REFRESH_MS)
    }),
  )
}

function registerHooks(rt: WorkerRuntime): void {
  rt.disposables.push(
    rt.orca.hooks.on('agent.launch.before', async (event, next) => {
      try {
        if (!rt.active || rt.disposed) return next(event)
        const workspaceId = event.workspaceId
        if (!workspaceId) {
          return next(event)
        }

        // Fast-reject obvious remote commands before any host call
        if (isRemoteOrWslWorkspace(null, event.command)) {
          return next(event)
        }

        let cachedWs = rt.workspaceCache.get(workspaceId) ?? null
        if (!cachedWs) {
          // P2 #12: Cache miss must positively look up workspace.list (bounded) and fail closed!
          await withFastTimeout(refreshWorkspaceList(rt), HOOK_WORKSPACE_LOOKUP_TIMEOUT_MS)
          if (!rt.active || rt.disposed) return next(event)
          cachedWs = rt.workspaceCache.get(workspaceId) ?? null
        }

        // Fail closed: ONLY record when workspaceId is positively found in workspace.list
        // with local hostId ('local' or null) and non-WSL/non-SSH/non-runtime path.
        if (!isPositivelyLocalWorkspace(cachedWs, event.command)) {
          return next(event)
        }

        if (event.agent === 'antigravity') {
          const record: TrackedLaunch = {
            terminalId: event.terminalId ?? null,
            workspaceId,
            launchedAt: Date.now(),
          }

          if (record.terminalId) {
            rt.workspaceToAgyTerminal.set(workspaceId, record.terminalId)
            const existingIdx = rt.trackedLaunches.findIndex(
              (item) => item.terminalId === record.terminalId,
            )
            if (existingIdx >= 0) {
              rt.trackedLaunches.splice(existingIdx, 1)
            }
          }

          rt.trackedLaunches.push(record)
          if (rt.trackedLaunches.length > MAX_TRACKED_LAUNCHES) {
            rt.trackedLaunches = rt.trackedLaunches.slice(-MAX_TRACKED_LAUNCHES)
          }

          // Coalesced per-key storage write bounded well below the 2s hook deadline;
          // pending flush is awaited cleanly in deactivate().
          await withFastTimeout(
            writeStorageCoalesced(rt, STORAGE_KEY_TRACKED_LAUNCHES, () =>
              serializeTrackedLaunches(rt.trackedLaunches),
            ),
            HOOK_STORAGE_TIMEOUT_MS,
          )
        }
      } catch (err) {
        rt.orca.log(
          `agent.launch.before error: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      return next(event)
    }),
  )

  rt.disposables.push(
    rt.orca.hooks.on('agent.tool.after', (event) => {
      try {
        if (!rt.active || rt.disposed) return
        if (event.agent === 'antigravity' && event.workspaceId && event.terminalId) {
          const wsId = event.workspaceId
          const termId = event.terminalId
          const cachedWs = rt.workspaceCache.get(wsId) ?? null
          if (isPositivelyLocalWorkspace(cachedWs)) {
            rt.workspaceToAgyTerminal.set(wsId, termId)
          } else if (!cachedWs) {
            // Positive verification on cache miss before recording terminal mapping
            void refreshWorkspaceList(rt)
              .then(() => {
                if (!rt.active || rt.disposed) return
                const refreshedWs = rt.workspaceCache.get(wsId) ?? null
                if (isPositivelyLocalWorkspace(refreshedWs)) {
                  rt.workspaceToAgyTerminal.set(wsId, termId)
                }
              })
              .catch(() => undefined)
          }
        }
        if (SWARM_TOOL_NAMES.has(event.tool)) {
          scheduleDebouncedRefresh(rt, DEBOUNCE_REFRESH_MS)
        }
      } catch (err) {
        rt.orca.log(`agent.tool.after error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }),
  )
}

function registerCommands(rt: WorkerRuntime): void {
  rt.disposables.push(
    rt.orca.commands.register('agy-swarm.openPanel', async () => {
      const state = await refreshState(rt, { force: true, pushToPanels: true })
      const title = state.snapshot?.title ?? t(rt.locale, 'worker.noActiveSwarmTitle')
      const count = state.swarms.length
      return t(rt.locale, 'worker.refreshed', { count, title })
    }),
  )

  rt.disposables.push(
    rt.orca.commands.register('agy-swarm.preset.mixedSwarm', async (args) => {
      const task = typeof args === 'string' ? args : undefined
      const result = await launchPreset(rt, { presetId: 'mixed-large-swarm', task })
      return result.message
    }),
  )

  rt.disposables.push(
    rt.orca.commands.register('agy-swarm.preset.codeReview', async (args) => {
      const task = typeof args === 'string' ? args : undefined
      const result = await launchPreset(rt, { presetId: 'architecture-review', task })
      return result.message
    }),
  )

  rt.disposables.push(
    rt.orca.commands.register('agy-swarm.preset.bugHunt', async (args) => {
      const task = typeof args === 'string' ? args : undefined
      const result = await launchPreset(rt, { presetId: 'bug-hunt', task })
      return result.message
    }),
  )

  rt.disposables.push(
    rt.orca.commands.register('agy-swarm.codexReview', async (args) => {
      const extraInstructions = typeof args === 'string' ? args : undefined
      const result = await launchCodexReview(rt, { extraInstructions })
      return result.message
    }),
  )

  rt.disposables.push(
    rt.orca.commands.register('agy-swarm.auditWorktrees', async () => {
      const state = await refreshState(rt, { force: true, pushToPanels: true })
      const audit = state.snapshot?.worktreeAudit
      const title = t(rt.locale, 'worker.toast.auditTitle')
      if (!audit || audit.worktrees.length === 0) {
        const msg = t(rt.locale, 'worker.auditNoWorktrees')
        postToast(rt, { tone: 'info', title, body: msg })
        return msg
      }
      const msg = audit.safeToKillAll
        ? t(rt.locale, 'worker.auditClean', { count: audit.worktrees.length })
        : t(rt.locale, 'worker.auditWarnings', {
            count: audit.worktrees.length,
            unmerged: audit.unmergedMembers.length,
            collisions: audit.collisions.length,
          })
      postToast(rt, {
        tone: audit.safeToKillAll ? 'success' : 'warning',
        title,
        body: msg,
      })
      return msg
    }),
  )
}

function registerPanelHandlers(rt: WorkerRuntime): void {
  rt.disposables.push(
    rt.orca.panels.handle('swarm.getState', async (input) => {
      resolveRequestLocale(rt, input?.locale)
      let contextMutated = false
      if (input?.scope === 'workspace' || input?.scope === 'global') {
        if (rt.scope !== input.scope) {
          rt.scope = input.scope
          contextMutated = true
        }
      }
      if (input && 'swarmId' in input && input.swarmId !== undefined) {
        if (rt.selectedSwarmId !== input.swarmId) {
          rt.selectedSwarmId = input.swarmId
          contextMutated = true
        }
      }
      if (contextMutated) {
        rt.refreshGeneration += 1
      }

      // P1 #9: If background cold init is still running and caller didn't request a forced
      // synchronous scan or change context, return immediate `loading: true` state!
      if (
        !input?.force &&
        !contextMutated &&
        rt.loading &&
        !rt.lastState &&
        input?.beforeSeq === undefined &&
        input?.sinceSeq === undefined
      ) {
        return buildLoadingState(rt)
      }

      return refreshState(rt, {
        force: Boolean(input?.force),
        beforeSeq: input?.beforeSeq,
        sinceSeq: input?.sinceSeq,
      })
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.setScope', async (input) => {
      if (!input || (input.scope !== 'workspace' && input.scope !== 'global')) {
        throw createWorkerError('invalid_params', 'scope must be "workspace" or "global"')
      }
      resolveRequestLocale(rt, input.locale)
      rt.scope = input.scope
      rt.refreshGeneration += 1
      return refreshState(rt, { pushToPanels: true })
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.selectSwarm', async (input) => {
      if (!input || (input.swarmId !== null && typeof input.swarmId !== 'string')) {
        throw createWorkerError('invalid_params', 'swarmId must be a string or null')
      }
      resolveRequestLocale(rt, input.locale)
      rt.selectedSwarmId = input.swarmId
      rt.refreshGeneration += 1
      return refreshState(rt, { pushToPanels: true })
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.inspectMember', async (input): Promise<MemberInspectionResult> => {
      if (!input || typeof input.memberName !== 'string' || !input.memberName.trim()) {
        throw createWorkerError('invalid_params', 'memberName is required')
      }
      const locale = resolveRequestLocale(rt, input.locale)
      await ensureHydrated(rt)
      const state = rt.lastState ?? (await refreshState(rt))
      const swarmId = input.swarmId?.trim() || state.selectedSwarmId
      if (!swarmId) {
        throw createWorkerError('invalid_params', t(locale, 'worker.noSwarm'))
      }

      // P1 #1: Resolve baseRepoPath strictly from the target swarm, never Project A.
      const matchedSummary = state.swarms.find((s) => s.id === swarmId) ?? null
      const summaryWs = matchedSummary ? resolveSwarmOwningWorkspace(rt, matchedSummary) : null
      const swarmBaseRepoPath = resolveSwarmBaseRepoPath(matchedSummary, summaryWs)

      const result = await rt.backend.inspectMember({
        swarmId,
        memberName: input.memberName.trim(),
        maxSteps: input.maxSteps,
        baseRepoPath: swarmBaseRepoPath,
        locale,
      })
      if (!result) {
        throw createWorkerError(
          'invalid_params',
          t(locale, 'worker.memberNotFound', { member: input.memberName.trim() }),
        )
      }
      return result
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle(
      'swarm.openWorkerTerminal',
      async (input): Promise<OpenWorkerTerminalOutput> => {
        if (!input || typeof input.memberName !== 'string' || !input.memberName.trim()) {
          throw createWorkerError('invalid_params', 'memberName is required')
        }
        const locale = resolveRequestLocale(rt, input.locale)
        const memberName = input.memberName.trim()

        const initial = await resolveTargetSnapshotAndMember(rt, input.swarmId, memberName, {
          auditWorktrees: false,
        })

        if (!initial.snapshot || !initial.member) {
          return {
            ok: false,
            refusedReason: 'member_not_found',
            message: t(locale, 'worker.memberNotFound', { member: memberName }),
          }
        }

        const initialSessionId = (initial.member.conversationId ?? '').trim()
        if (!initialSessionId) {
          return {
            ok: false,
            refusedReason: 'missing_session_id',
            message: t(locale, 'worker.missingSessionId', { member: initial.member.name }),
          }
        }
        if (!isValidSessionId(initialSessionId)) {
          return {
            ok: false,
            refusedReason: 'invalid_session_id',
            message: t(locale, 'worker.invalidSessionId', { member: initial.member.name }),
          }
        }

        const targetSwarmId = initial.snapshot.id
        const toastRefusedTitle = t(locale, 'worker.toast.terminalRefusedTitle')

        // P1 #4: Serialize per sessionId AND re-fetch fresh member state under the lock!
        return enqueuePerKey(rt.resumeLocks, initialSessionId, async () => {
          if (!rt.active || rt.disposed) {
            return {
              ok: false,
              refusedReason: 'worker_deactivated',
              message: t(locale, 'error.member_not_resumable'),
            }
          }

          const freshSnap = await rt.backend.getSnapshot(targetSwarmId, {
            baseRepoPath: initial.baseRepoPath,
            auditWorktrees: false,
            locale,
          })
          const freshMember = freshSnap?.members.find((m) => m.name === memberName) ?? null
          if (!freshSnap || !freshMember) {
            return {
              ok: false,
              refusedReason: 'member_not_found',
              message: t(locale, 'worker.memberNotFound', { member: memberName }),
            }
          }

          const sessionId = (freshMember.conversationId ?? '').trim()
          if (!sessionId) {
            return {
              ok: false,
              refusedReason: 'missing_session_id',
              message: t(locale, 'worker.missingSessionId', { member: freshMember.name }),
            }
          }
          if (!isValidSessionId(sessionId)) {
            return {
              ok: false,
              refusedReason: 'invalid_session_id',
              message: t(locale, 'worker.invalidSessionId', { member: freshMember.name }),
            }
          }

          const phaseUpper = (freshMember.phase ?? '').trim().toUpperCase()
          if (freshMember.killed || freshMember.status === 'killed') {
            const message = t(locale, 'worker.refuseKilledResume', { member: freshMember.name })
            postToast(rt, { tone: 'warning', title: toastRefusedTitle, body: message })
            return { ok: false, refusedReason: 'member_killed', message }
          }

          const owningWs = await ensureSwarmOwningWorkspace(rt, freshSnap)
          if (!owningWs) {
            return {
              ok: false,
              refusedReason: 'workspace_not_open_in_orca',
              message: t(locale, 'worker.workspaceNotOpenInOrca'),
            }
          }

          // P1 #4: For non-killed members, check `agents.list` FIRST — if an existing
          // live Orca terminal already runs this exact `sessionId`, focus it without
          // calling `agent.resume` (safe even while `phase === 'RUNNING'` or `unknown`).
          const listed = await listLiveAgentsInWorkspace(rt, owningWs.id)
          if (listed.ok) {
            const existing = listed.agents.find(
              (a) =>
                a &&
                typeof a.terminalId === 'string' &&
                a.terminalId.trim().length > 0 &&
                typeof a.sessionId === 'string' &&
                a.sessionId.trim() === sessionId,
            )
            if (existing?.terminalId) {
              rt.sessionToTerminal.set(sessionId, existing.terminalId)
              if (rt.orca.host.has('terminal.focus')) {
                await rt.orca.host
                  .call('terminal.focus', { terminalId: existing.terminalId })
                  .catch(() => undefined)
              }
              return {
                ok: true,
                terminalId: existing.terminalId,
                started: false,
                message: t(locale, 'worker.terminalFocusedExisting', {
                  member: freshMember.name,
                }),
              }
            }
          }

          // No existing Orca terminal runs this session: enforce strict resume-eligibility
          // guards before calling `agent.resume` (NEVER resume while RUNNING/working or
          // when transcript confidence is unknown / canResumeSafely === false).
          if (phaseUpper === 'RUNNING' || freshMember.status === 'working') {
            const message = t(locale, 'worker.refuseWorkingResume', { member: freshMember.name })
            postToast(rt, { tone: 'warning', title: toastRefusedTitle, body: message })
            return { ok: false, refusedReason: 'member_working', message }
          }

          if (freshMember.status !== 'waiting' && freshMember.status !== 'stopped') {
            const message = t(locale, 'worker.refuseNotResumable', { member: freshMember.name })
            postToast(rt, { tone: 'warning', title: toastRefusedTitle, body: message })
            return { ok: false, refusedReason: 'member_not_resumable', message }
          }

          if (
            freshMember.canResumeSafely === false ||
            freshMember.statusConfidence === 'unknown'
          ) {
            const message = t(locale, 'worker.refuseUnconfirmedResume', {
              member: freshMember.name,
            })
            postToast(rt, { tone: 'warning', title: toastRefusedTitle, body: message })
            return { ok: false, refusedReason: 'status_unconfirmed', message }
          }

          const resumed = await rt.orca.host.call('agent.resume', {
            workspaceId: owningWs.id,
            agent: 'antigravity',
            sessionId,
          })

          rt.sessionToTerminal.set(sessionId, resumed.terminalId)

          if (rt.orca.host.has('terminal.focus')) {
            await rt.orca.host
              .call('terminal.focus', { terminalId: resumed.terminalId })
              .catch(() => undefined)
          }

          return {
            ok: true,
            terminalId: resumed.terminalId,
            started: resumed.started,
            message: t(locale, 'worker.terminalOpened', { member: freshMember.name }),
          }
        })
      },
    ),
  )

  rt.disposables.push(
    rt.orca.panels.handle(
      'swarm.sendCoordinatorPrompt',
      async (input): Promise<SendCoordinatorPromptOutput> => {
        if (!input || typeof input.prompt !== 'string' || !input.prompt.trim()) {
          throw createWorkerError('invalid_params', 'prompt must be a non-empty string')
        }
        const locale = resolveRequestLocale(rt, input.locale)
        await ensureHydrated(rt)
        const state = rt.lastState ?? (await refreshState(rt))

        const swarmId = input.swarmId?.trim() || state.selectedSwarmId
        let snapshot = state.snapshot
        if (swarmId && (!snapshot || snapshot.id !== swarmId)) {
          const matchedSummary = state.swarms.find((s) => s.id === swarmId) ?? null
          const summaryWs = matchedSummary ? resolveSwarmOwningWorkspace(rt, matchedSummary) : null
          snapshot = await rt.backend.getSnapshot(swarmId, {
            baseRepoPath: resolveSwarmBaseRepoPath(matchedSummary, summaryWs),
            auditWorktrees: false,
            locale,
          })
        }

        // P1 #1: Resolve target workspace strictly from the swarm (never Project A!)
        const owningWs = snapshot
          ? await ensureSwarmOwningWorkspace(rt, snapshot)
          : !swarmId
            ? (() => {
                const f = getFocusedWorkspace(rt)
                return isPositivelyLocalWorkspace(f) ? f : null
              })()
            : null

        const toastTitle = t(locale, 'worker.toast.coordinatorTitle')
        if (!owningWs) {
          const message = t(locale, 'worker.workspaceNotOpenInOrca')
          postToast(rt, { tone: 'warning', title: toastTitle, body: message })
          return {
            ok: false,
            sent: false,
            focused: false,
            error: 'workspace_not_open_in_orca',
            message,
          }
        }

        const coordRes = await resolveCoordinatorSession(rt, owningWs.id, snapshot, swarmId)
        if (!coordRes.ok || !coordRes.terminalId) {
          const errCode = coordRes.reason ?? 'no_coordinator_terminal'
          const message =
            errCode === 'ambiguous_coordinator_terminal'
              ? t(locale, 'worker.ambiguousCoordinatorTerminal')
              : errCode === 'workspace_not_focused'
                ? t(locale, 'worker.workspaceNotFocused')
                : t(locale, 'worker.noCoordinatorTerminal')
          postToast(rt, { tone: 'warning', title: toastTitle, body: message })
          return {
            ok: false,
            sent: false,
            focused: false,
            error: errCode,
            message,
          }
        }

        // Orca restricts terminal.sendText to the active (focused) workspace —
        // open/focus Swarm B's workspace before calling terminal.sendText!
        const focusResult = await ensureWorkspaceFocusedForTerminalInput(rt, owningWs.id)
        if (!focusResult.ok) {
          const message = t(locale, 'worker.workspaceNotFocused')
          postToast(rt, { tone: 'warning', title: toastTitle, body: message })
          return {
            ok: false,
            terminalId: coordRes.terminalId,
            sent: false,
            focused: false,
            error: 'workspace_not_focused',
            message,
          }
        }

        const enter = Boolean(input.autoSend ?? rt.settings.autoSendCoordinatorPrompts)
        const sendRes = await sendTextChunked(rt, coordRes.terminalId, input.prompt, enter)

        if (!sendRes.ok) {
          const message = t(locale, 'worker.promptRefused')
          postToast(rt, { tone: 'warning', title: toastTitle, body: message })
          return {
            ok: false,
            terminalId: coordRes.terminalId,
            sent: false,
            focused: false,
            status: 'partial_refused',
            error: sendRes.error ?? 'terminal_send_refused',
            message,
          }
        }

        let focused = false
        if (!enter && rt.orca.host.has('terminal.focus')) {
          try {
            const focusRes = await rt.orca.host.call('terminal.focus', {
              terminalId: coordRes.terminalId,
            })
            focused = Boolean(focusRes?.focused)
          } catch {
            focused = false
          }
        }

        return {
          ok: true,
          terminalId: coordRes.terminalId,
          sent: sendRes.sent,
          focused,
          status: sendRes.status,
          message: enter ? t(locale, 'worker.promptSent') : t(locale, 'worker.promptPasted'),
        }
      },
    ),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.worktreeDiff', async (input): Promise<WorktreeDiffResult> => {
      if (!input || typeof input.memberName !== 'string' || !input.memberName.trim()) {
        throw createWorkerError('invalid_params', 'memberName is required')
      }
      const locale = resolveRequestLocale(rt, input.locale)
      const memberName = input.memberName.trim()

      const { member, baseRepoPath } = await resolveTargetSnapshotAndMember(
        rt,
        input.swarmId,
        memberName,
      )

      if (!member || !member.workspacePath) {
        return {
          memberName,
          worktreePath: '',
          exists: false,
          branch: null,
          headSha: null,
          stat: '',
          diff: '',
          truncated: false,
          changedFiles: [],
          error: t(locale, 'worker.noWorktreePath', { member: memberName }),
        }
      }

      const diff = await rt.backend.getWorktreeDiff(
        member.workspacePath,
        baseRepoPath,
        input.maxChars,
      )
      return {
        ...diff,
        memberName: member.name,
      }
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle(
      'swarm.worktreeTerminal',
      async (input): Promise<WorktreeTerminalOutput> => {
        if (!input || typeof input.memberName !== 'string' || !input.memberName.trim()) {
          throw createWorkerError('invalid_params', 'memberName is required')
        }
        const locale = resolveRequestLocale(rt, input.locale)
        const memberName = input.memberName.trim()

        const { member, workspaceId } = await resolveTargetSnapshotAndMember(
          rt,
          input.swarmId,
          memberName,
          { auditWorktrees: false },
        )

        if (!member || !member.workspacePath) {
          return {
            ok: false,
            error: 'missing_worktree',
            message: t(locale, 'worker.noWorktreePath', { member: memberName }),
          }
        }

        if (!workspaceId) {
          return {
            ok: false,
            error: 'workspace_not_open_in_orca',
            message: t(locale, 'worker.workspaceNotOpenInOrca'),
          }
        }

        const command = buildCdShellCommand(member.workspacePath)
        if (command.length > MAX_TERMINAL_COMMAND_CHARS) {
          return {
            ok: false,
            error: 'command_too_long',
            message: t(locale, 'worker.commandTooLong'),
          }
        }

        const created = await rt.orca.host.call('terminal.create', {
          workspaceId,
          title: sanitizeTerminalTitle(`WT: ${member.name}`, 'WT'),
          command,
        })

        if (rt.orca.host.has('terminal.focus')) {
          await rt.orca.host
            .call('terminal.focus', { terminalId: created.terminalId })
            .catch(() => undefined)
        }

        return {
          ok: true,
          terminalId: created.terminalId,
          message: t(locale, 'worker.wtTerminalOpened', { member: member.name }),
        }
      },
    ),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.worktreeLand', async (input): Promise<WorktreeLandOutput> => {
      if (
        !input ||
        typeof input.memberName !== 'string' ||
        !input.memberName.trim() ||
        (input.mode !== 'merge' && input.mode !== 'cherry-pick')
      ) {
        throw createWorkerError(
          'invalid_params',
          'memberName and mode ("merge" | "cherry-pick") are required',
        )
      }
      const locale = resolveRequestLocale(rt, input.locale)
      const memberName = input.memberName.trim()

      const { member, baseRepoPath } = await resolveTargetSnapshotAndMember(
        rt,
        input.swarmId,
        memberName,
      )

      if (!member || !member.workspacePath) {
        return {
          ok: false,
          summary: t(locale, 'worker.noWorktreeToLand', { member: memberName }),
          commitsLanded: 0,
          error: 'missing_worktree',
        }
      }

      if (!baseRepoPath) {
        return {
          ok: false,
          summary: t(locale, 'worker.noTargetRepo'),
          commitsLanded: 0,
          error: 'missing_target_repo',
        }
      }

      const result = await rt.backend.landWorkerWorktree({
        worktreePath: member.workspacePath,
        targetRepoPath: baseRepoPath,
        mode: input.mode,
        memberName: member.name,
      })

      postToast(rt, {
        tone: result.ok ? 'success' : 'danger',
        title: result.ok
          ? t(locale, 'worker.toast.landSuccessTitle', { member: member.name })
          : t(locale, 'worker.toast.landFailedTitle', { member: member.name }),
        body: result.summary,
      })

      await refreshState(rt, { force: true, pushToPanels: true })
      return result
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle(
      'swarm.worktreePromote',
      async (input): Promise<WorktreePromoteOutput> => {
        if (!input || typeof input.memberName !== 'string' || !input.memberName.trim()) {
          throw createWorkerError('invalid_params', 'memberName is required')
        }
        const locale = resolveRequestLocale(rt, input.locale)
        const memberName = input.memberName.trim()

        const { member, owningWorkspace, baseRepoPath } = await resolveTargetSnapshotAndMember(
          rt,
          input.swarmId,
          memberName,
        )

        if (!member) {
          return {
            ok: false,
            message: t(locale, 'worker.memberNotFound', { member: memberName }),
            error: 'member_not_found',
          }
        }

        if (!member.workspacePath || member.worktree?.exists === false) {
          return {
            ok: false,
            branch: null,
            message: t(locale, 'worker.worktreeMissing', { member: member.name }),
            error: 'worktree_missing',
          }
        }

        const rawBranch = member.worktree?.branch ?? null
        if (!rawBranch) {
          return {
            ok: false,
            branch: null,
            message: t(locale, 'worker.missingBranch', { member: member.name }),
            error: 'missing_branch',
          }
        }

        const branch = rawBranch.trim()
        if (!isValidBranchName(branch)) {
          return {
            ok: false,
            branch: rawBranch,
            message: t(locale, 'worker.invalidBranch', { member: member.name, branch: rawBranch }),
            error: 'invalid_branch',
          }
        }

        if (!owningWorkspace) {
          return {
            ok: false,
            branch,
            message: t(locale, 'worker.workspaceNotOpenInOrca'),
            error: 'workspace_not_open_in_orca',
          }
        }

        // P2 #13: Strictly match exact owning Git projectId — NEVER fall back to an unrelated Git project!
        let projectId = owningWorkspace.projectId ?? null
        let hostId = owningWorkspace.hostId ?? null
        const targetRepoKey = baseRepoPath ? canonicalPathKey(baseRepoPath) : ''

        if (!projectId && targetRepoKey && rt.orca.host.has('project.list')) {
          try {
            const projRes = await rt.orca.host.call('project.list')
            const projects = Array.isArray(projRes?.projects) ? projRes.projects : []
            const matched = projects.find(
              (p) =>
                p.kind === 'git' &&
                isPositivelyLocalWorkspace({ path: p.path, hostId: p.hostId }) &&
                canonicalPathKey(p.path) === targetRepoKey,
            )
            if (matched) {
              projectId = matched.id
              hostId = matched.hostId ?? hostId
            }
          } catch {
            // Fall through to missing_project error.
          }
        }

        if (!projectId) {
          return {
            ok: false,
            branch,
            message: t(locale, 'worker.missingProject'),
            error: 'missing_project',
          }
        }

        // P2 #13: Verify & import worker's fullHeadSha into base repo so isolated clones
        // and same-named branches promote the exact verified tip!
        let baseBranchToPromote = branch
        if (rt.backend.prepareWorktreeForPromotion && baseRepoPath) {
          const prep = await rt.backend.prepareWorktreeForPromotion({
            worktreePath: member.workspacePath,
            baseRepoPath,
            branch,
            expectedHeadSha: member.worktree?.fullHeadSha ?? null,
            memberName: member.name,
          })
          if (!prep.ok) {
            const errCode = prep.error ?? 'promote_import_failed'
            const errMsg =
              errCode === 'head_changed'
                ? t(locale, 'worker.headChanged')
                : (prep.message || t(locale, 'worker.promoteImportFailed'))
            return {
              ok: false,
              branch,
              message: errMsg,
              error: errCode,
            }
          }
          baseBranchToPromote = prep.baseBranch.trim()
          if (!isValidBranchName(baseBranchToPromote)) {
            return {
              ok: false,
              branch: baseBranchToPromote,
              message: t(locale, 'worker.invalidBranch', {
                member: member.name,
                branch: baseBranchToPromote,
              }),
              error: 'invalid_branch',
            }
          }
        }

        const createParams: {
          projectId: string
          hostId?: string
          name?: string
          baseBranch?: string
          open?: boolean
        } = {
          projectId,
          name: sanitizeWorkspaceName(input.name ?? '', `swarm-${member.name}`),
          baseBranch: baseBranchToPromote,
          open: input.open ?? true,
        }
        if (hostId) {
          createParams.hostId = hostId
        }

        const created = await rt.orca.host.call('workspace.create', createParams)
        await refreshWorkspaceList(rt)

        const message = t(locale, 'worker.worktreePromotedNamed', {
          branch: baseBranchToPromote,
          name: createParams.name ?? baseBranchToPromote,
        })
        postToast(rt, {
          tone: 'success',
          title: t(locale, 'worker.toast.promoteTitle'),
          body: message,
        })

        return {
          ok: true,
          workspaceId: created.workspaceId,
          branch: baseBranchToPromote,
          message,
        }
      },
    ),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.openFile', async (input): Promise<OpenFileOutput> => {
      if (!input || typeof input.path !== 'string' || !input.path.trim()) {
        throw createWorkerError('invalid_params', 'path is required')
      }
      const locale = resolveRequestLocale(rt, input.locale)
      await ensureHydrated(rt)
      const state = rt.lastState ?? (await refreshState(rt))

      let targetWs: CachedWorkspace | null = null
      let candidateRoots: string[] = []

      const requestedMemberName = input.memberName?.trim()
      const requestedSwarmId = input.swarmId?.trim()

      if (requestedMemberName || requestedSwarmId) {
        const swarmId = requestedSwarmId || state.selectedSwarmId
        let targetSnap = state.snapshot
        if (swarmId && (!targetSnap || targetSnap.id !== swarmId)) {
          const matchedSummary = state.swarms.find((s) => s.id === swarmId) ?? null
          const summaryWs = matchedSummary ? resolveSwarmOwningWorkspace(rt, matchedSummary) : null
          targetSnap = await rt.backend.getSnapshot(swarmId, {
            baseRepoPath: resolveSwarmBaseRepoPath(matchedSummary, summaryWs),
            auditWorktrees: false,
            locale,
          })
        }

        if (requestedMemberName) {
          const member = targetSnap?.members.find((m) => m.name === requestedMemberName) ?? null
          if (!member) {
            return {
              ok: false,
              error: 'member_not_found',
              message: t(locale, 'worker.memberNotFound', { member: requestedMemberName }),
            }
          }

          if (member.workspaceMode === 'share' || member.workspaceMode === 'branch') {
            if (!member.workspacePath) {
              return {
                ok: false,
                error: 'missing_worktree',
                message: t(locale, 'worker.noWorktreePath', { member: member.name }),
              }
            }
            // P2 #13: Only open a share/branch member file in Orca's editor if a matching
            // local Orca workspace exists for that exact member worktree path!
            let memberWs = findLocalWorkspaceForExactPath(rt, member.workspacePath)
            if (!memberWs) {
              await refreshWorkspaceList(rt)
              memberWs = findLocalWorkspaceForExactPath(rt, member.workspacePath)
            }
            if (!memberWs) {
              return {
                ok: false,
                error: 'member_worktree_not_promoted',
                message: t(locale, 'worker.memberWorktreeNotPromoted', { member: member.name }),
              }
            }
            targetWs = memberWs
            candidateRoots = [memberWs.path, member.workspacePath]
          } else {
            // `inherit` member edits inside the swarm's own owning workspace
            targetWs = targetSnap ? await ensureSwarmOwningWorkspace(rt, targetSnap) : null
            if (!targetWs) {
              return {
                ok: false,
                error: 'workspace_not_open_in_orca',
                message: t(locale, 'worker.workspaceNotOpenInOrca'),
              }
            }
            candidateRoots = [targetWs.path]
          }
        } else {
          // `swarmId` given without `memberName` -> strictly use that swarm's owning Orca workspace
          targetWs = targetSnap ? await ensureSwarmOwningWorkspace(rt, targetSnap) : null
          if (!targetWs) {
            return {
              ok: false,
              error: 'workspace_not_open_in_orca',
              message: t(locale, 'worker.workspaceNotOpenInOrca'),
            }
          }
          candidateRoots = [targetWs.path]
        }
      } else {
        // Direct workspace file open (no swarmId / memberName)
        const requestedWsId = input.workspaceId?.trim() || state.workspaceId
        if (requestedWsId) {
          let ws = rt.workspaceCache.get(requestedWsId) ?? null
          if (!ws) {
            await refreshWorkspaceList(rt)
            ws = rt.workspaceCache.get(requestedWsId) ?? null
          }
          if (ws) {
            targetWs = ws
            candidateRoots = [ws.path]
          }
        }
        if (!targetWs) {
          return {
            ok: false,
            error: 'missing_workspace',
            message: t(locale, 'worker.noWorkspace'),
          }
        }
      }

      const relRes = resolveWorkspaceRelativePath(input.path, candidateRoots)
      if (!relRes.ok) {
        return {
          ok: false,
          error: relRes.error,
          message:
            relRes.error === 'path_too_long'
              ? t(locale, 'worker.pathTooLong', { path: input.path })
              : t(locale, 'worker.outsideWorkspace', { path: input.path }),
        }
      }

      await rt.orca.host.call('editor.open', {
        workspaceId: targetWs.id,
        path: relRes.path,
      })

      return {
        ok: true,
        message: t(locale, 'worker.fileOpened', { path: relRes.path }),
      }
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.launchPreset', async (input): Promise<LaunchPresetOutput> => {
      if (!input || typeof input.presetId !== 'string') {
        throw createWorkerError('invalid_params', 'presetId is required')
      }
      return launchPreset(rt, {
        presetId: input.presetId,
        task: input.task,
        autoSend: input.autoSend,
        locale: input.locale,
      })
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle(
      'swarm.launchCodexReview',
      async (input): Promise<LaunchCodexReviewOutput> => {
        return launchCodexReview(rt, input ?? undefined)
      },
    ),
  )
}

function stopRuntimeResources(rt: WorkerRuntime | null): void {
  if (!rt) return
  rt.active = false
  rt.disposed = true
  rt.refreshGeneration += 1

  if (rt.debounceTimer !== null) {
    clearTimeout(rt.debounceTimer)
    rt.debounceTimer = null
  }
  if (rt.pollTimer !== null) {
    clearInterval(rt.pollTimer)
    rt.pollTimer = null
  }
  while (rt.disposables.length > 0) {
    const d = rt.disposables.pop()
    try {
      d?.dispose()
    } catch {
      // Ignore cleanup errors.
    }
  }
  if (rt.pendingRefresh) {
    const fallback = rt.lastState ?? buildLoadingState(rt)
    const waiters = rt.pendingRefresh.resolvers
    rt.pendingRefresh = null
    for (const waiter of waiters) {
      waiter.resolve(fallback)
    }
  }
}

/**
 * Orca trusted worker entry point (default export required by Orca 1.4.280).
 * Registers all handlers synchronously and returns promptly (`<100ms`), running
 * initial storage hydration, MCP bundle provisioning, and swarm discovery asynchronously.
 * Accepts an optional `customBackend` for deterministic testing.
 */
export default function activate(
  orca: OrcaWorkerApi,
  customBackend?: WorkerBackend,
): void {
  if (runtime) {
    stopRuntimeResources(runtime)
    runtime = null
  }

  const backend = customBackend ?? getWorkerBackend()
  const rt: WorkerRuntime = {
    active: true,
    disposed: false,
    orca,
    backend,
    isTestBackend: Boolean(customBackend) || isUsingOverrideBackend(),
    disposables: [],
    debounceTimer: null,
    pollTimer: null,
    focusedContext: null,
    focusedContextUpdatedByEvent: false,
    workspaceCache: new Map(),
    settings: { ...DEFAULT_SETTINGS },
    locale: 'en',
    scope: 'workspace',
    selectedSwarmId: null,
    loading: true,
    loadError: null,
    hydrated: false,
    hydrationPromise: null,
    initPromise: null,
    trackedLaunches: [],
    deliveredAlertKeys: new Set(),
    sessionToTerminal: new Map(),
    workspaceToAgyTerminal: new Map(),
    lastState: null,
    refreshGeneration: 0,
    inFlightRefresh: null,
    pendingRefresh: null,
    sendQueues: new Map(),
    resumeLocks: new Map(),
    storageChannels: new Map(),
  }
  runtime = rt

  // Register live settings subscription, events, hooks, commands, and panel RPCs synchronously
  rt.disposables.push(
    orca.settings.onDidChange(() => {
      if (!rt.active || rt.disposed) return
      rt.refreshGeneration += 1
      void loadSettings(rt).then(() => {
        if (!rt.active || rt.disposed) return
        scheduleDebouncedRefresh(rt, 50)
      })
    }),
  )

  registerEvents(rt)
  registerHooks(rt)
  registerCommands(rt)
  registerPanelHandlers(rt)

  // Gentle periodic background poll for status bar freshness
  rt.pollTimer = setInterval(() => {
    if (!rt.active || rt.disposed) return
    void refreshState(rt, { pushToPanels: true }).catch(() => undefined)
  }, BACKGROUND_POLL_MS)
  unrefTimer(rt.pollTimer)

  // Kick off hydration, MCP bundle provisioning, and initial scan asynchronously
  rt.hydrationPromise = runHydration(rt)
  rt.initPromise = runBackgroundInit(rt)
}

/**
 * Cleans up timers, disposables, pending refreshes, and awaits coalesced storage writes
 * when Orca stops the worker.
 */
export async function deactivate(): Promise<void> {
  const current = runtime
  runtime = null
  if (!current) return
  stopRuntimeResources(current)
  await flushAllStorageWrites(current)
}
