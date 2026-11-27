/**
 * Trusted Orca Plugin Worker entry point for AGY Swarm Bridge (`agy-swarm`).
 *
 * Strictly uses `import type` for `'orca/worker'`, exports default `activate(orca)`
 * and named `deactivate()`, registers all 6 manifest commands, 2 events, 2 hooks,
 * and 13 typed panel RPC handlers, and enforces Orca capability & safety invariants.
 */

import type { Disposable, HostErrorCode, JsonValue, OrcaWorkerApi } from 'orca/worker'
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
  WorktreeDiffResult,
  WorktreeLandOutput,
  WorktreePromoteOutput,
  WorktreeTerminalOutput,
} from '../protocol.ts'
import {
  buildCdShellCommand,
  getHostPlatform,
  getWorkerBackend,
  isRemoteOrWslWorkspace,
  normalizeLocalPath,
  type WorkerBackend,
} from './adapters.ts'

const STATUS_BAR_ID = 'agy-swarm-status'
const STORAGE_KEY_SEEN_ALERTS = 'agySwarm.seenAlertKeys'
const STORAGE_KEY_TRACKED_LAUNCHES = 'agySwarm.trackedLaunches'
const DEBOUNCE_REFRESH_MS = 150
const BACKGROUND_POLL_MS = 15_000
const MAX_TRACKED_LAUNCHES = 50
const HOOK_STORAGE_TIMEOUT_MS = 400
const MAX_SEND_TEXT_CHARS = 4096
const MAX_NOTIFICATION_TITLE_CHARS = 120
const MAX_NOTIFICATION_BODY_CHARS = 1000
const MAX_EDITOR_PATH_CHARS = 4096
const MAX_SESSION_ID_CHARS = 512
const MAX_WORKSPACE_NAME_CHARS = 200
const MAX_BRANCH_NAME_CHARS = 255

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

interface WorkerRuntime {
  active: boolean
  orca: OrcaWorkerApi
  backend: WorkerBackend
  disposables: Disposable[]
  debounceTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setInterval> | null
  focusedContext: FocusedWorkspaceContext | null
  workspaceCache: Map<string, CachedWorkspace>
  settings: PluginSettingsView
  scope: SwarmScope
  selectedSwarmId: string | null
  trackedLaunches: TrackedLaunch[]
  sessionToTerminal: Map<string, string>
  workspaceToAgyTerminal: Map<string, string>
  lastState: PanelViewState | null
  refreshPromise: Promise<PanelViewState> | null
}

let runtime: WorkerRuntime | null = null

function createWorkerError(code: HostErrorCode, message: string): Error & { code: HostErrorCode } {
  const err = new Error(message) as Error & { code: HostErrorCode }
  err.code = code
  return err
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

function postToast(rt: WorkerRuntime, toast: SwarmToastEvent): void {
  if (!rt.active) return
  try {
    rt.orca.panels.post('swarm.toast', toast)
  } catch {
    // Ignore panel broadcast errors when no panel is open.
  }
}

function postState(rt: WorkerRuntime, state: PanelViewState): void {
  if (!rt.active) return
  try {
    rt.orca.panels.post('swarm.stateChanged', state)
  } catch {
    // Ignore panel broadcast errors when no panel is open.
  }
}

async function refreshWorkspaceList(rt: WorkerRuntime): Promise<void> {
  if (!rt.active || !rt.orca.host.has('workspace.list')) return
  try {
    const res = await rt.orca.host.call('workspace.list')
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

async function refreshFocusedContext(rt: WorkerRuntime): Promise<void> {
  if (!rt.active || !rt.orca.host.has('workspace.readContext')) return
  try {
    const ctx = await rt.orca.host.call('workspace.readContext')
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
  if (!rt.active) return
  try {
    const raw = await rt.orca.settings.get()
    rt.settings = normalizeSettings(raw)
  } catch {
    rt.settings = { ...DEFAULT_SETTINGS }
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

function resolveWorkspaceIdForSwarm(
  rt: WorkerRuntime,
  snapshot?: SwarmSnapshotView | null,
): string | null {
  if (rt.focusedContext?.workspaceId) {
    return rt.focusedContext.workspaceId
  }

  const candidatePaths = [
    snapshot?.primaryWorkspacePath,
    ...(snapshot?.workspacePaths ?? []),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0)

  if (candidatePaths.length > 0) {
    const normalizedCandidates = candidatePaths.map((p) => normalizeLocalPath(p).toLowerCase())
    for (const ws of rt.workspaceCache.values()) {
      const wsNorm = normalizeLocalPath(ws.path).toLowerCase()
      if (normalizedCandidates.some((c) => c === wsNorm || c.startsWith(`${wsNorm}/`))) {
        return ws.id
      }
    }
  }

  const firstLocal = Array.from(rt.workspaceCache.values()).find(
    (ws) => !isRemoteOrWslWorkspace(ws),
  )
  return firstLocal?.id ?? null
}

async function findCoordinatorTerminalId(
  rt: WorkerRuntime,
  workspaceId: string | null,
  swarmId?: string | null,
): Promise<string | null> {
  // 1. Check live agents.list for matching sessionId or antigravity agent
  if (rt.orca.host.has('agents.list')) {
    try {
      const useWorkspaceParam =
        Boolean(workspaceId) && (rt.orca.api.major > 1 || rt.orca.api.minor >= 10)
      const res = await rt.orca.host.call(
        'agents.list',
        useWorkspaceParam && workspaceId ? { workspaceId } : undefined,
      )
      const agents = Array.isArray(res?.agents) ? res.agents : []

      if (swarmId) {
        const exact = agents.find(
          (a) => a.terminalId && a.sessionId === swarmId && a.agent === 'antigravity',
        )
        if (exact?.terminalId) {
          rt.sessionToTerminal.set(swarmId, exact.terminalId)
          if (workspaceId) rt.workspaceToAgyTerminal.set(workspaceId, exact.terminalId)
          return exact.terminalId
        }
      }

      const anyAgy = agents.find((a) => a.terminalId && a.agent === 'antigravity')
      if (anyAgy?.terminalId) {
        if (workspaceId) rt.workspaceToAgyTerminal.set(workspaceId, anyAgy.terminalId)
        return anyAgy.terminalId
      }
    } catch {
      // Fall through to cached terminal mappings.
    }
  }

  // 2. Check cached sessionId -> terminalId
  if (swarmId) {
    const cachedBySession = rt.sessionToTerminal.get(swarmId)
    if (cachedBySession) return cachedBySession
  }

  // 3. Check cached workspace -> antigravity terminal mapping
  if (workspaceId) {
    const cachedByWs = rt.workspaceToAgyTerminal.get(workspaceId)
    if (cachedByWs) return cachedByWs
  }

  // 4. Check persisted tracked launches from `agent.launch.before`
  if (workspaceId) {
    for (let i = rt.trackedLaunches.length - 1; i >= 0; i -= 1) {
      const entry = rt.trackedLaunches[i]
      if (entry.workspaceId === workspaceId && entry.terminalId) {
        return entry.terminalId
      }
    }
  }

  // 5. Inspect focused workspace terminals for antigravity/agy/swarm hints
  const terminals = rt.focusedContext?.terminals ?? []
  const matched = terminals.find(
    (t) => typeof t.title === 'string' && /\b(?:agy|antigravity|swarm)\b/i.test(t.title),
  )
  if (matched?.id) return matched.id

  return null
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

async function sendTextChunked(
  rt: WorkerRuntime,
  terminalId: string,
  text: string,
  enter: boolean,
): Promise<boolean> {
  const chunks = splitTextChunks(text, MAX_SEND_TEXT_CHARS)
  let allAccepted = true
  for (let i = 0; i < chunks.length; i += 1) {
    const isLast = i === chunks.length - 1
    const res = await rt.orca.host.call('terminal.sendText', {
      terminalId,
      text: chunks[i],
      enter: isLast ? enter : false,
    })
    if (res && res.accepted === false) {
      allAccepted = false
    }
  }
  return allAccepted
}

function isValidSessionId(raw: string): boolean {
  return (
    raw.length >= 1 &&
    raw.length <= MAX_SESSION_ID_CHARS &&
    !raw.startsWith('-') &&
    !/[\s\x00-\x1f\x7f]/.test(raw)
  )
}

function isValidBranchName(raw: string): boolean {
  return (
    raw.length >= 1 &&
    raw.length <= MAX_BRANCH_NAME_CHARS &&
    !raw.startsWith('-') &&
    !/[\s\x00-\x1f\x7f]/.test(raw)
  )
}

function sanitizeWorkspaceName(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  const chosen = cleaned || fallback.replace(/[\x00-\x1f\x7f]+/g, ' ').trim() || 'swarm-worktree'
  return chosen.slice(0, MAX_WORKSPACE_NAME_CHARS)
}

function resolveWorkspaceRelativePath(
  rawPath: string,
  candidateRoots: ReadonlyArray<string>,
): string | null {
  const trimmed = rawPath.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null

  let normalized = normalizeLocalPath(trimmed)
  if (!normalized) return null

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

  if (
    !normalized ||
    normalized.length > MAX_EDITOR_PATH_CHARS ||
    /^[a-z]:/i.test(normalized) ||
    normalized.startsWith('/')
  ) {
    return null
  }

  const segs = normalized.split('/')
  if (
    segs[0] === '' ||
    segs.some((s) => s === '..') ||
    !segs.some((s) => s !== '' && s !== '.')
  ) {
    return null
  }

  return normalized
}

async function applyWatchdogEffects(
  rt: WorkerRuntime,
  snapshot: SwarmSnapshotView | null,
): Promise<void> {
  if (!rt.active) return

  const evalResult = rt.backend.evaluateWatchdog(snapshot, snapshot?.worktreeAudit ?? null, {
    notificationsLevel: rt.settings.notificationsLevel,
    visibleWhenIdle: true,
  })

  if (rt.orca.host.has('statusBar.update')) {
    try {
      await rt.orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: evalResult.statusBar.text,
        icon: evalResult.statusBar.icon,
        tone: evalResult.statusBar.tone,
        tooltip: evalResult.statusBar.tooltip,
        visible: true,
      })
    } catch (err) {
      rt.orca.log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (evalResult.notifications.length > 0 && rt.settings.notificationsLevel !== 'off') {
    const seenKeys = rt.backend.exportWatchdogSeenKeys()
    try {
      await rt.orca.storage.set(STORAGE_KEY_SEEN_ALERTS, seenKeys)
    } catch {
      // Non-fatal if storage write fails.
    }

    for (const note of evalResult.notifications) {
      if (!rt.active) break
      const clampedTitle = note.title.trim().slice(0, MAX_NOTIFICATION_TITLE_CHARS)
      const clampedBody = note.body ? note.body.slice(0, MAX_NOTIFICATION_BODY_CHARS) : undefined

      if (clampedTitle.length > 0 && rt.orca.host.has('notifications.show')) {
        try {
          await rt.orca.host.call(
            'notifications.show',
            clampedBody !== undefined
              ? { title: clampedTitle, body: clampedBody }
              : { title: clampedTitle },
          )
        } catch (err) {
          rt.orca.log(
            `notifications.show failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      if (clampedTitle.length > 0) {
        postToast(rt, {
          tone: note.severity === 'critical' ? 'warning' : 'info',
          title: clampedTitle,
          body: clampedBody,
        })
      }
    }
  }
}

async function refreshState(
  rt: WorkerRuntime,
  options?: { force?: boolean; pushToPanels?: boolean },
): Promise<PanelViewState> {
  if (rt.refreshPromise && !options?.force) {
    const existing = await rt.refreshPromise
    if (options?.pushToPanels) {
      postState(rt, existing)
    }
    return existing
  }

  const run = async (): Promise<PanelViewState> => {
    if (options?.force) {
      rt.backend.clearCaches?.()
      await Promise.all([refreshFocusedContext(rt), refreshWorkspaceList(rt), loadSettings(rt)])
    } else if (rt.focusedContext?.workspaceId && !rt.workspaceCache.has(rt.focusedContext.workspaceId)) {
      await refreshWorkspaceList(rt)
    }

    const focusedWs = getFocusedWorkspace(rt)
    const workspaceId = rt.focusedContext?.workspaceId ?? focusedWs?.id ?? null
    const workspacePath = focusedWs?.path ? normalizeLocalPath(focusedWs.path) : null
    const workspaceName = rt.focusedContext?.displayName ?? focusedWs?.name ?? null

    const swarms: SwarmSummary[] = await rt.backend.scanSwarms({
      workspacePath: rt.scope === 'workspace' ? workspacePath : null,
      includeHistorical: true,
      limit: 50,
    })

    let selectedId = rt.selectedSwarmId
    if (selectedId && !swarms.some((s) => s.id === selectedId)) {
      selectedId = null
    }
    if (!selectedId && swarms.length > 0) {
      const preferred = swarms.find((s) => s.active) ?? swarms[0]
      selectedId = preferred?.id ?? null
    }
    rt.selectedSwarmId = selectedId

    const snapshot = selectedId
      ? await rt.backend.getSnapshot(selectedId, {
          baseRepoPath: workspacePath,
          auditWorktrees: true,
        })
      : null

    // Reflect worktree presence in matching summary entry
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

    const coordinatorTerminalId = await findCoordinatorTerminalId(
      rt,
      workspaceId ?? resolveWorkspaceIdForSwarm(rt, snapshot),
      snapshot?.id ?? selectedId,
    )

    const state: PanelViewState = {
      scope: rt.scope,
      workspaceId,
      workspacePath,
      workspaceName,
      selectedSwarmId: selectedId,
      swarms: enrichedSwarms,
      snapshot,
      coordinatorTerminalId,
      settings: { ...rt.settings },
      refreshedAt: Date.now(),
    }

    rt.lastState = state
    await applyWatchdogEffects(rt, snapshot)

    if (options?.pushToPanels) {
      postState(rt, state)
    }

    return state
  }

  const promise = run()
  rt.refreshPromise = promise
  try {
    return await promise
  } finally {
    if (rt.refreshPromise === promise) {
      rt.refreshPromise = null
    }
  }
}

function scheduleDebouncedRefresh(rt: WorkerRuntime, delayMs = DEBOUNCE_REFRESH_MS): void {
  if (!rt.active) return
  if (rt.debounceTimer !== null) {
    clearTimeout(rt.debounceTimer)
  }
  rt.debounceTimer = setTimeout(() => {
    rt.debounceTimer = null
    if (!rt.active) return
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
): Promise<{
  snapshot: SwarmSnapshotView | null
  member: SwarmMemberView | null
  workspaceId: string | null
  baseRepoPath: string | null
}> {
  const state = await refreshState(rt)
  const targetSwarmId = swarmIdInput?.trim() || state.selectedSwarmId
  let snapshot = state.snapshot
  if (targetSwarmId && (!snapshot || snapshot.id !== targetSwarmId)) {
    snapshot = await rt.backend.getSnapshot(targetSwarmId, {
      baseRepoPath: state.workspacePath,
      auditWorktrees: true,
    })
  }
  const member = snapshot?.members.find((m) => m.name === memberName) ?? null
  const workspaceId = resolveWorkspaceIdForSwarm(rt, snapshot)
  const baseRepoPath = state.workspacePath ?? snapshot?.primaryWorkspacePath ?? null
  return { snapshot, member, workspaceId, baseRepoPath }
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
  if (!VALID_PRESETS.has(params.presetId)) {
    throw createWorkerError('invalid_params', `Unknown presetId: ${String(params.presetId)}`)
  }

  const focusedWs = getFocusedWorkspace(rt)
  const workspaceId = rt.focusedContext?.workspaceId ?? focusedWs?.id ?? null
  const workspacePath = focusedWs?.path ? normalizeLocalPath(focusedWs.path) : undefined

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
    locale: params.locale ?? 'en',
  })

  if (!workspaceId) {
    return {
      ok: false,
      presetId: params.presetId,
      prompt,
      sent: false,
      message: 'No focused Orca workspace found to launch the swarm preset.',
    }
  }

  const shouldSend = Boolean(params.autoSend ?? rt.settings.autoSendCoordinatorPrompts)
  const existingTerminalId = await findCoordinatorTerminalId(rt, workspaceId, rt.selectedSwarmId)

  let terminalId: string | undefined
  if (existingTerminalId && rt.orca.host.has('terminal.sendText')) {
    await sendTextChunked(rt, existingTerminalId, prompt, shouldSend)
    terminalId = existingTerminalId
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

    if (!inlineLaunchPrompt && rt.orca.host.has('terminal.sendText')) {
      await sendTextChunked(rt, terminalId, prompt, shouldSend).catch(() => undefined)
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
      message: 'Host does not expose agent.launch or terminal.sendText.',
    }
  }

  const message = shouldSend
    ? `Launched preset "${params.presetId}" in Antigravity.`
    : `Prepared preset "${params.presetId}" in terminal (press Enter to start).`

  postToast(rt, { tone: 'success', title: 'AGY Swarm Preset', body: message })

  return {
    ok: true,
    presetId: params.presetId,
    terminalId,
    prompt,
    sent: shouldSend,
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
  const state = rt.lastState ?? (await refreshState(rt))
  const snapshot =
    params?.swarmId && state.snapshot?.id !== params.swarmId
      ? await rt.backend.getSnapshot(params.swarmId, {
          baseRepoPath: state.workspacePath,
          auditWorktrees: true,
        })
      : state.snapshot

  const workspaceId = resolveWorkspaceIdForSwarm(rt, snapshot)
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

  const branch = params?.branch?.trim() || rt.focusedContext?.branch || undefined
  const shell = getHostPlatform() === 'win32' ? 'powershell' : 'posix'

  const dispatch = rt.backend.buildCodexReviewDispatch({
    swarmTitle: snapshot?.title,
    branch,
    changedFiles: auditedFiles,
    extraInstructions: params?.extraInstructions,
    model,
    effort,
    locale: params?.locale ?? 'en',
    shell,
  })

  if (!workspaceId) {
    return {
      ok: false,
      command: dispatch.shellCommand,
      model: dispatch.model,
      effort: dispatch.effort,
      message: 'No focused Orca workspace found to launch Codex review.',
    }
  }

  const created = await rt.orca.host.call('terminal.create', {
    workspaceId,
    title: `Codex Review (${dispatch.model} ${dispatch.effort})`,
    command: dispatch.shellCommand,
  })

  if (rt.orca.host.has('terminal.focus')) {
    await rt.orca.host.call('terminal.focus', { terminalId: created.terminalId }).catch(() => undefined)
  }

  const message = `Started external Codex review (${dispatch.model} / ${dispatch.effort}).`
  postToast(rt, { tone: 'info', title: 'Codex Review', body: message })

  return {
    ok: true,
    terminalId: created.terminalId,
    command: dispatch.shellCommand,
    model: dispatch.model,
    effort: dispatch.effort,
    message,
  }
}

function registerEvents(rt: WorkerRuntime): void {
  rt.disposables.push(
    rt.orca.events.on('workspace.changed', async (payload) => {
      if (!rt.active) return
      rt.focusedContext = payload.context
        ? {
            workspaceId: payload.context.workspaceId,
            branch: payload.context.branch,
            displayName: payload.context.displayName,
            terminals: Array.isArray(payload.context.terminals) ? payload.context.terminals : [],
          }
        : null

      if (rt.focusedContext?.workspaceId && !rt.workspaceCache.has(rt.focusedContext.workspaceId)) {
        await refreshWorkspaceList(rt)
      }

      await refreshState(rt, { pushToPanels: true })
    }),
  )

  rt.disposables.push(
    rt.orca.events.on('agent.status.changed', (payload) => {
      if (!rt.active) return
      const wsId = payload.workspaceListId ?? payload.workspaceId ?? null
      if (payload.terminalId && payload.sessionId) {
        rt.sessionToTerminal.set(payload.sessionId, payload.terminalId)
      }
      if (wsId && payload.terminalId && payload.title && /agy|antigravity/i.test(payload.title)) {
        rt.workspaceToAgyTerminal.set(wsId, payload.terminalId)
      }
      scheduleDebouncedRefresh(rt, DEBOUNCE_REFRESH_MS)
    }),
  )
}

function registerHooks(rt: WorkerRuntime): void {
  rt.disposables.push(
    rt.orca.hooks.on('agent.launch.before', async (event, next) => {
      try {
        if (!rt.active) return next(event)
        const workspaceId = event.workspaceId
        const cachedWs = workspaceId ? rt.workspaceCache.get(workspaceId) ?? null : null

        // NEVER rewrite or record WSL, SSH, or remote runtime launches!
        if (isRemoteOrWslWorkspace(cachedWs, event.command)) {
          return next(event)
        }

        if (event.agent === 'antigravity' && workspaceId) {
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

          // Bounded write well below the 2s hook deadline; never throws.
          await withFastTimeout(
            rt.orca.storage.set(
              STORAGE_KEY_TRACKED_LAUNCHES,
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
        if (!rt.active) return
        if (event.agent === 'antigravity' && event.workspaceId && event.terminalId) {
          rt.workspaceToAgyTerminal.set(event.workspaceId, event.terminalId)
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
      const title = state.snapshot?.title ?? 'no active swarm'
      const count = state.swarms.length
      return `AGY Swarm refreshed (${count} swarm${count === 1 ? '' : 's'}, active: ${title}).`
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
      if (!audit || audit.worktrees.length === 0) {
        const msg = 'No share/branch worker worktrees found in the selected swarm.'
        postToast(rt, { tone: 'info', title: 'Worktree Audit', body: msg })
        return msg
      }
      const msg = audit.safeToKillAll
        ? `Audited ${audit.worktrees.length} worktree(s): clean and safe to kill.`
        : `Audited ${audit.worktrees.length} worktree(s): ${audit.unmergedMembers.length} unmerged, ${audit.collisions.length} collision(s).`
      postToast(rt, {
        tone: audit.safeToKillAll ? 'success' : 'warning',
        title: 'Worktree Audit',
        body: msg,
      })
      return msg
    }),
  )
}

function registerPanelHandlers(rt: WorkerRuntime): void {
  rt.disposables.push(
    rt.orca.panels.handle('swarm.getState', async (input) => {
      if (input?.scope === 'workspace' || input?.scope === 'global') {
        rt.scope = input.scope
      }
      if (input && 'swarmId' in input && input.swarmId !== undefined) {
        rt.selectedSwarmId = input.swarmId
      }
      return refreshState(rt, { force: Boolean(input?.force) })
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.setScope', async (input) => {
      if (!input || (input.scope !== 'workspace' && input.scope !== 'global')) {
        throw createWorkerError('invalid_params', 'scope must be "workspace" or "global"')
      }
      rt.scope = input.scope
      return refreshState(rt, { pushToPanels: true })
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.selectSwarm', async (input) => {
      if (!input || (input.swarmId !== null && typeof input.swarmId !== 'string')) {
        throw createWorkerError('invalid_params', 'swarmId must be a string or null')
      }
      rt.selectedSwarmId = input.swarmId
      return refreshState(rt, { pushToPanels: true })
    }),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.inspectMember', async (input): Promise<MemberInspectionResult> => {
      if (!input || typeof input.memberName !== 'string' || !input.memberName.trim()) {
        throw createWorkerError('invalid_params', 'memberName is required')
      }
      const state = rt.lastState ?? (await refreshState(rt))
      const swarmId = input.swarmId?.trim() || state.selectedSwarmId
      if (!swarmId) {
        throw createWorkerError('invalid_params', 'No active swarm selected')
      }
      const result = await rt.backend.inspectMember({
        swarmId,
        memberName: input.memberName.trim(),
        maxSteps: input.maxSteps,
        baseRepoPath: state.workspacePath,
      })
      if (!result) {
        throw createWorkerError(
          'invalid_params',
          `Swarm member "${input.memberName}" not found in swarm "${swarmId}"`,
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

        const { member, workspaceId } = await resolveTargetSnapshotAndMember(
          rt,
          input.swarmId,
          input.memberName.trim(),
        )

        if (!member) {
          return {
            ok: false,
            refusedReason: 'member_not_found',
            message: `Member "${input.memberName}" was not found.`,
          }
        }

        // Strict safety guard: NEVER call agent.resume while a member is actively working.
        if (member.status === 'working') {
          const message = `Refused to resume @${member.name}: member is currently working.`
          postToast(rt, { tone: 'warning', title: 'Terminal Refused', body: message })
          return {
            ok: false,
            refusedReason: 'member_working',
            message,
          }
        }

        const sessionId = (member.conversationId ?? '').trim()
        if (!sessionId) {
          return {
            ok: false,
            refusedReason: 'missing_session_id',
            message: `Member @${member.name} has no conversation session ID.`,
          }
        }

        if (!isValidSessionId(sessionId)) {
          return {
            ok: false,
            refusedReason: 'invalid_session_id',
            message: `Member @${member.name} has an invalid conversation session ID.`,
          }
        }

        if (!workspaceId) {
          return {
            ok: false,
            refusedReason: 'missing_workspace',
            message: `No Orca workspace available to resume @${member.name}.`,
          }
        }

        const resumed = await rt.orca.host.call('agent.resume', {
          workspaceId,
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
          message: `Opened terminal for @${member.name}.`,
        }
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

        const state = rt.lastState ?? (await refreshState(rt))
        const swarmId = input.swarmId?.trim() || state.selectedSwarmId
        const workspaceId = state.workspaceId ?? resolveWorkspaceIdForSwarm(rt, state.snapshot)
        const terminalId = await findCoordinatorTerminalId(rt, workspaceId, swarmId)

        if (!terminalId) {
          const message = 'No active Antigravity coordinator terminal found in this workspace.'
          postToast(rt, { tone: 'warning', title: 'Coordinator Terminal', body: message })
          return {
            ok: false,
            sent: false,
            focused: false,
            message,
          }
        }

        const enter = Boolean(input.autoSend ?? rt.settings.autoSendCoordinatorPrompts)
        const accepted = await sendTextChunked(rt, terminalId, input.prompt, enter)

        let focused = false
        if (!enter && rt.orca.host.has('terminal.focus')) {
          try {
            const focusRes = await rt.orca.host.call('terminal.focus', { terminalId })
            focused = Boolean(focusRes?.focused)
          } catch {
            focused = false
          }
        }

        return {
          ok: accepted,
          terminalId,
          sent: enter,
          focused,
          message: enter
            ? 'Sent prompt to coordinator terminal.'
            : 'Pasted prompt into coordinator terminal and focused it for review.',
        }
      },
    ),
  )

  rt.disposables.push(
    rt.orca.panels.handle('swarm.worktreeDiff', async (input): Promise<WorktreeDiffResult> => {
      if (!input || typeof input.memberName !== 'string' || !input.memberName.trim()) {
        throw createWorkerError('invalid_params', 'memberName is required')
      }

      const { member, baseRepoPath } = await resolveTargetSnapshotAndMember(
        rt,
        input.swarmId,
        input.memberName.trim(),
      )

      if (!member || !member.workspacePath) {
        return {
          memberName: input.memberName.trim(),
          worktreePath: '',
          exists: false,
          branch: null,
          headSha: null,
          stat: '',
          diff: '',
          truncated: false,
          changedFiles: [],
          error: `Member "${input.memberName}" does not have a worktree path.`,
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

        const { member, workspaceId } = await resolveTargetSnapshotAndMember(
          rt,
          input.swarmId,
          input.memberName.trim(),
        )

        if (!member || !member.workspacePath) {
          return {
            ok: false,
            message: `Member "${input.memberName}" has no worktree path.`,
          }
        }

        if (!workspaceId) {
          return {
            ok: false,
            message: 'No Orca workspace available to open a worktree terminal.',
          }
        }

        const command = buildCdShellCommand(member.workspacePath)
        const created = await rt.orca.host.call('terminal.create', {
          workspaceId,
          title: `WT: ${member.name}`,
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
          message: `Opened shell terminal in @${member.name}'s worktree.`,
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

      const { member, baseRepoPath } = await resolveTargetSnapshotAndMember(
        rt,
        input.swarmId,
        input.memberName.trim(),
      )

      if (!member || !member.workspacePath) {
        return {
          ok: false,
          summary: `Member "${input.memberName}" has no worktree to land.`,
          commitsLanded: 0,
          error: 'missing_worktree',
        }
      }

      if (!baseRepoPath) {
        return {
          ok: false,
          summary: 'No target repository path resolved for landing commits.',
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
        title: result.ok ? `Landed @${member.name}` : `Land Failed (@${member.name})`,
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

        const { member, workspaceId, baseRepoPath } = await resolveTargetSnapshotAndMember(
          rt,
          input.swarmId,
          input.memberName.trim(),
        )

        if (!member) {
          return {
            ok: false,
            message: `Member "${input.memberName}" not found.`,
            error: 'member_not_found',
          }
        }

        const rawBranch = member.worktree?.branch ?? null
        if (!rawBranch) {
          return {
            ok: false,
            branch: null,
            message: `Cannot promote @${member.name}: worktree has no named branch (detached HEAD or missing).`,
            error: 'missing_branch',
          }
        }

        const branch = rawBranch.trim()
        if (!isValidBranchName(branch)) {
          return {
            ok: false,
            branch: rawBranch,
            message: `Cannot promote @${member.name}: branch name "${rawBranch}" is invalid.`,
            error: 'invalid_branch',
          }
        }

        const ws = workspaceId ? rt.workspaceCache.get(workspaceId) ?? null : null
        let projectId = ws?.projectId ?? null
        let hostId = ws?.hostId ?? null

        if (!projectId && rt.orca.host.has('project.list')) {
          try {
            const projRes = await rt.orca.host.call('project.list')
            const projects = Array.isArray(projRes?.projects) ? projRes.projects : []
            const normBase = baseRepoPath ? normalizeLocalPath(baseRepoPath).toLowerCase() : ''
            const matched =
              projects.find(
                (p) =>
                  p.kind === 'git' &&
                  normBase.length > 0 &&
                  normalizeLocalPath(p.path).toLowerCase() === normBase,
              ) ?? projects.find((p) => p.kind === 'git')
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
            message: 'Unable to determine Orca Git project ID for worktree promotion.',
            error: 'missing_project',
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
          baseBranch: branch,
          open: input.open ?? true,
        }
        if (hostId) {
          createParams.hostId = hostId
        }

        const created = await rt.orca.host.call('workspace.create', createParams)
        await refreshWorkspaceList(rt)

        const message = `Promoted branch "${branch}" to Orca workspace "${createParams.name}".`
        postToast(rt, { tone: 'success', title: 'Worktree Promoted', body: message })

        return {
          ok: true,
          workspaceId: created.workspaceId,
          branch,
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

      const state = rt.lastState ?? (await refreshState(rt))
      const workspaceId =
        input.workspaceId?.trim() ||
        state.workspaceId ||
        resolveWorkspaceIdForSwarm(rt, state.snapshot)

      if (!workspaceId) {
        return {
          ok: false,
          error: 'missing_workspace',
          message: 'No Orca workspace available to open file.',
        }
      }

      const candidateRoots: string[] = []
      const ws = rt.workspaceCache.get(workspaceId)
      if (ws?.path) candidateRoots.push(ws.path)
      if (state.workspacePath) candidateRoots.push(state.workspacePath)

      if (input.memberName?.trim()) {
        const targetSnap =
          input.swarmId && state.snapshot?.id !== input.swarmId
            ? await rt.backend.getSnapshot(input.swarmId, {
                baseRepoPath: state.workspacePath,
                auditWorktrees: true,
              })
            : state.snapshot
        const member = targetSnap?.members.find((m) => m.name === input.memberName?.trim())
        if (member?.workspacePath) {
          candidateRoots.push(member.workspacePath)
        }
      }

      const relativePath = resolveWorkspaceRelativePath(input.path, candidateRoots)
      if (!relativePath) {
        return {
          ok: false,
          error: 'outside_workspace',
          message: `Cannot open "${input.path}": path must be relative to the active workspace.`,
        }
      }

      await rt.orca.host.call('editor.open', {
        workspaceId,
        path: relativePath,
      })

      return {
        ok: true,
        message: `Opened ${relativePath}.`,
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

function cleanupRuntime(rt: WorkerRuntime | null): void {
  if (!rt) return
  rt.active = false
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
}

/**
 * Orca trusted worker entry point (default export required by Orca 1.4.280).
 * Accepts an optional `customBackend` for deterministic testing.
 */
export default async function activate(
  orca: OrcaWorkerApi,
  customBackend?: WorkerBackend,
): Promise<void> {
  if (runtime) {
    cleanupRuntime(runtime)
    runtime = null
  }

  const backend = customBackend ?? getWorkerBackend()
  const rt: WorkerRuntime = {
    active: true,
    orca,
    backend,
    disposables: [],
    debounceTimer: null,
    pollTimer: null,
    focusedContext: null,
    workspaceCache: new Map(),
    settings: { ...DEFAULT_SETTINGS },
    scope: 'workspace',
    selectedSwarmId: null,
    trackedLaunches: [],
    sessionToTerminal: new Map(),
    workspaceToAgyTerminal: new Map(),
    lastState: null,
    refreshPromise: null,
  }
  runtime = rt

  // Hydrate persisted state and settings
  await loadSettings(rt)

  try {
    const [seenRaw, launchesRaw] = await Promise.all([
      orca.storage.get(STORAGE_KEY_SEEN_ALERTS),
      orca.storage.get(STORAGE_KEY_TRACKED_LAUNCHES),
    ])
    backend.loadWatchdogSeenKeys(parseSeenKeys(seenRaw))
    rt.trackedLaunches = parseTrackedLaunches(launchesRaw)
  } catch {
    // Start fresh if storage cannot be read yet.
  }

  await Promise.all([refreshFocusedContext(rt), refreshWorkspaceList(rt)])

  // Live settings subscription
  rt.disposables.push(
    orca.settings.onDidChange(() => {
      if (!rt.active) return
      void loadSettings(rt).then(() => scheduleDebouncedRefresh(rt, 50))
    }),
  )

  // Wire events, hooks, commands, and panel RPCs
  registerEvents(rt)
  registerHooks(rt)
  registerCommands(rt)
  registerPanelHandlers(rt)

  // Initial status bar sync
  try {
    await refreshState(rt, { pushToPanels: false })
  } catch (err) {
    orca.log(`initial refresh failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Gentle periodic background poll for status bar freshness
  rt.pollTimer = setInterval(() => {
    if (!rt.active) return
    void refreshState(rt, { pushToPanels: true }).catch(() => undefined)
  }, BACKGROUND_POLL_MS)
  unrefTimer(rt.pollTimer)
}

/**
 * Cleans up timers, disposables, and runtime state when Orca stops the worker.
 */
export async function deactivate(): Promise<void> {
  cleanupRuntime(runtime)
  runtime = null
}
