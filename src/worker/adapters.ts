/**
 * Worker backend adapter layer for AGY Swarm Bridge (`agy-swarm`).
 *
 * Bridges the trusted Orca plugin worker (`src/worker/index.ts`) to:
 * - `SwarmStore` (`src/core/swarm-store.ts`)
 * - `worktree-bridge` (`src/core/worktree-bridge.ts`, lazy-loaded so isolated tests
 *   and incremental builds remain decoupled)
 * - `presets` (`src/core/presets.ts`)
 * - `SwarmWatchdog` (`src/core/watchdog.ts`)
 *
 * Also exposes `setWorkerBackend` / `resetWorkerBackend` for deterministic `mountWorker`
 * unit tests without touching the host filesystem or real git worktrees.
 */

import { SwarmStore } from '../core/swarm-store.ts'
import {
  auditSwarmWorktrees as bridgeAuditSwarmWorktrees,
  getWorktreeDiff as bridgeGetWorktreeDiff,
  landWorkerWorktree as bridgeLandWorkerWorktree,
  type WorktreeAuditReport as BridgeWorktreeAuditReport,
} from '../core/worktree-bridge.ts'
import type {
  BoardPost as CoreBoardPost,
  MemberTranscriptResult,
  SwarmMember as CoreSwarmMember,
  SwarmSnapshot as CoreSwarmSnapshot,
  SwarmSummary as CoreSwarmSummary,
} from '../core/types.ts'
import {
  buildCodexReviewDispatch,
  buildSwarmPresetPrompt,
  detectAgyFastCliPath,
  normalizeForwardSlashes,
  shellQuoteArg,
  type CodexReviewDispatch,
  type CodexReviewDispatchOptions,
  type SwarmPresetPromptOptions,
} from '../core/presets.ts'
import {
  SwarmWatchdog,
  type WatchdogEvaluateOptions,
  type WatchdogEvaluation,
  type WatchdogSnapshotInput,
  type WatchdogWorktreeAuditInput,
} from '../core/watchdog.ts'
import type {
  BoardPostView,
  JsonObject,
  MemberInspectionResult,
  MentionEdge,
  NarratorOverviewData,
  PresetId,
  SwarmMemberView,
  SwarmSnapshotView,
  SwarmSummary,
  SystemAttentionItem,
  TranscriptStepView,
  WorktreeAuditView,
  WorktreeCollisionView,
  WorktreeDiffResult,
  WorktreeLandOutput,
  WorktreeStatusView,
  WorkspaceMode,
} from '../protocol.ts'

export type {
  CodexReviewDispatch,
  CodexReviewDispatchOptions,
  SwarmPresetPromptOptions,
  WatchdogEvaluateOptions,
  WatchdogEvaluation,
}

export interface ScanSwarmsParams {
  workspacePath?: string | null
  includeHistorical?: boolean
  limit?: number
}

export interface GetSnapshotParams {
  baseRepoPath?: string | null
  auditWorktrees?: boolean
  tailMessages?: number
}

export interface InspectMemberParams {
  swarmId: string
  memberName: string
  maxSteps?: number
  baseRepoPath?: string | null
}

export interface LandWorktreeParams {
  worktreePath: string
  targetRepoPath: string
  mode: 'merge' | 'cherry-pick'
  memberName?: string
}

export interface WorkerBackend {
  scanSwarms(options?: ScanSwarmsParams): Promise<SwarmSummary[]>
  getSnapshot(swarmId: string, options?: GetSnapshotParams): Promise<SwarmSnapshotView | null>
  inspectMember(options: InspectMemberParams): Promise<MemberInspectionResult | null>
  auditWorktrees(
    members: ReadonlyArray<SwarmMemberView>,
    baseRepoPath?: string | null,
  ): Promise<WorktreeAuditView>
  getWorktreeDiff(
    worktreePath: string,
    baseRepoPath?: string | null,
    maxChars?: number,
  ): Promise<WorktreeDiffResult>
  landWorkerWorktree(options: LandWorktreeParams): Promise<WorktreeLandOutput>
  detectAgyFastCliPath(): Promise<string | null>
  buildPresetPrompt(presetId: PresetId, options?: SwarmPresetPromptOptions): string
  buildCodexReviewDispatch(options?: CodexReviewDispatchOptions): CodexReviewDispatch
  evaluateWatchdog(
    snapshot: SwarmSnapshotView | null,
    worktreeAudit: WorktreeAuditView | null,
    options?: WatchdogEvaluateOptions,
  ): WatchdogEvaluation
  loadWatchdogSeenKeys(keys: readonly string[]): void
  exportWatchdogSeenKeys(): string[]
  clearCaches?(): void
}

const WSL_PATH_PATTERN = /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)(?:\\|\/)/i
const REMOTE_CMD_PREFIX_PATTERN = /^\s*(?:wsl(?:\.exe)?|ssh(?:\.exe)?)\b/i

/**
 * Reads `process.platform` safely without requiring `@types/node` in plugin tsconfig.
 */
export function getHostPlatform(): string {
  const proc = (globalThis as { process?: { platform?: string } }).process
  return typeof proc?.platform === 'string' && proc.platform.length > 0 ? proc.platform : 'linux'
}

/**
 * Normalizes AGY/Windows/POSIX filesystem paths without breaking UNC paths.
 * Strips AGY's leading slash before Windows drive letters (`/C:/...` -> `C:/...`).
 */
export function normalizeLocalPath(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (!trimmed) return ''
  if (WSL_PATH_PATTERN.test(trimmed)) {
    return trimmed
  }
  const strippedDrive = trimmed.replace(/^\/([A-Za-z]:[\\/])/, '$1')
  return normalizeForwardSlashes(strippedDrive)
}

/**
 * Returns true if the workspace or command targets WSL (`\\wsl.localhost\`, `\\wsl$\`,
 * `//wsl.localhost/`), SSH (`ssh:...`), or a remote container/runtime (`runtime:...`).
 * Hooks MUST NEVER rewrite or treat these as local Antigravity launches.
 */
export function isRemoteOrWslWorkspace(
  workspace?: { path?: string | null; hostId?: string | null } | null,
  command?: string | null,
): boolean {
  const hostId = workspace?.hostId?.trim() ?? ''
  if (hostId.length > 0 && hostId.toLowerCase() !== 'local') {
    return true
  }

  const wsPath = workspace?.path?.trim() ?? ''
  if (wsPath.length > 0 && WSL_PATH_PATTERN.test(wsPath)) {
    return true
  }

  const cmd = command?.trim() ?? ''
  if (cmd.length > 0 && REMOTE_CMD_PREFIX_PATTERN.test(cmd)) {
    return true
  }

  return false
}

/**
 * Builds a shell-safe directory-change command for opening a terminal inside a worktree.
 */
export function buildCdShellCommand(
  targetDir: string,
  platform: string = getHostPlatform(),
): string {
  const cleaned = normalizeLocalPath(targetDir)
  if (platform === 'win32') {
    const winPath = cleaned.replace(/\//g, '\\')
    return `Set-Location -LiteralPath ${shellQuoteArg(winPath, 'powershell')}`
  }
  return `cd ${shellQuoteArg(cleaned, 'posix')}`
}

function toWorkspaceMode(raw?: string | null): WorkspaceMode {
  if (raw === 'share' || raw === 'branch') return raw
  return 'inherit'
}

function mapCoreSummary(summary: CoreSwarmSummary): SwarmSummary {
  const paths = Array.isArray(summary.workspacePaths) ? [...summary.workspacePaths] : []
  return {
    id: summary.id,
    title: summary.title || 'AGY Swarm',
    appDir: summary.appDir,
    workspacePaths: paths,
    primaryWorkspacePath: paths[0] ?? null,
    active: Boolean(summary.active),
    headSeq: summary.headSeq ?? 0,
    updatedAt: summary.updatedAtMs ?? 0,
    memberCounts: {
      total: summary.counts?.total ?? 0,
      working: summary.counts?.working ?? 0,
      waiting: summary.counts?.waiting ?? 0,
      stopped: summary.counts?.stopped ?? 0,
      killed: summary.counts?.killed ?? 0,
    },
    hasAttention: Boolean(summary.hasAttention),
    hasWorktrees: false,
  }
}

function mapCorePost(post: CoreBoardPost): BoardPostView {
  const parsedTime = Date.parse(post.time)
  return {
    seq: post.seq,
    agent: post.agent,
    text: post.text,
    time: post.time,
    timestamp: Number.isFinite(parsedTime) ? parsedTime : null,
    channel: post.channel || 'main',
    kind: post.kind ?? null,
    mentions: [...(post.mentions ?? [])],
    mentionsAll: Boolean(post.mentionsAll),
    channelRefs: [...(post.mentionedChannels ?? [])],
    seqRefs: [...(post.citedSeqs ?? [])],
    isDone: Boolean(post.hasDoneMarker),
    isStall: Boolean(post.hasStallMarker),
  }
}

function mapCoreMember(
  member: CoreSwarmMember,
  worktreeByMember: ReadonlyMap<string, WorktreeStatusView>,
): SwarmMemberView {
  const worktree = worktreeByMember.get(member.name) ?? null
  return {
    name: member.name,
    conversationId: member.conversationId,
    role: member.role,
    addedBy: member.addedBy ?? null,
    model: member.model || null,
    desiredModel: member.desiredModel ?? null,
    appliedModel: member.appliedModel ?? null,
    workspaceMode: toWorkspaceMode(member.workspaceMode),
    workspacePath: member.workspacePath ? normalizeLocalPath(member.workspacePath) : null,
    status: member.status,
    phase: member.phase ?? null,
    desiredState: member.desiredState ?? null,
    wakeMode: member.wakeMode ?? null,
    waitSince: member.waitSince ?? null,
    lastReadSeq: member.lastReadSeq ?? 0,
    lastNudgedSeq: member.lastNudgedSeq ?? 0,
    unreadCount: member.unreadCount ?? 0,
    postCount: member.postCount ?? 0,
    stepCount: member.steps ?? 0,
    killed: Boolean(member.killed),
    donePosted: Boolean(member.donePosted),
    activity: member.activity ?? null,
    lastError: member.failure?.summary ?? null,
    quotaExhausted: member.failure?.kind === 'quota',
    updatedAt: member.transcriptMtimeMs ?? null,
    worktree,
  }
}

function mapCoreEdges(snapshot: CoreSwarmSnapshot): MentionEdge[] {
  const lastSeqByPair = new Map<string, number>()
  const memberNames = snapshot.members.map((m) => m.name)

  for (const post of snapshot.posts) {
    for (const target of post.mentions) {
      const key = `${post.agent}\u0000${target}`
      const prev = lastSeqByPair.get(key) ?? 0
      if (post.seq > prev) lastSeqByPair.set(key, post.seq)
    }
    if (post.mentionsAll) {
      for (const target of memberNames) {
        if (target === post.agent) continue
        const key = `${post.agent}\u0000${target}`
        const prev = lastSeqByPair.get(key) ?? 0
        if (post.seq > prev) lastSeqByPair.set(key, post.seq)
      }
    }
  }

  return snapshot.mentionEdges.map((edge) => ({
    from: edge.from,
    to: edge.to,
    count: edge.count,
    direct: edge.direct,
    viaAll: edge.viaAll,
    lastSeq: lastSeqByPair.get(`${edge.from}\u0000${edge.to}`) ?? 0,
  }))
}

function mapCoreOverview(snapshot: CoreSwarmSnapshot): NarratorOverviewData | null {
  const plan = snapshot.plan
  const view = snapshot.narrator?.view ?? null
  const viewHtml = snapshot.narrator?.html ?? null

  if (!plan && !view && !viewHtml) {
    return null
  }

  const tasks = plan
    ? Object.entries(plan.tasks ?? {}).map(([id, title]) => ({
        id,
        title: String(title),
        status: 'active',
        owner: null,
        thread: null,
      }))
    : []

  const threads = plan
    ? (plan.threads ?? []).map((thread) => ({
        id: thread.id,
        title: thread.title,
        status: null,
        summary: thread.goal || null,
        members: [...(thread.tasks ?? [])],
      }))
    : []

  const attention = (view?.attention ?? []).map((item) => ({
    id: item.id,
    severity: item.severity,
    kind: item.kind,
    title: item.title,
    summary: item.detail,
    member: item.member ?? null,
    seq: item.seq ?? null,
    action: null,
  }))

  const workstreams = (view?.workstreams ?? []).map((ws) => ({
    id: ws.id,
    name: ws.title,
    status: ws.status,
    owner: ws.members[0] ?? null,
    summary: ws.summary,
    progress: ws.progress ?? null,
    seq: ws.seq ?? null,
  }))

  const milestones = (view?.milestones ?? []).map((m) => ({
    title: m.title,
    status: m.status,
    seq: m.seq ?? null,
    owner: m.owner ?? null,
  }))

  const risks = (view?.risks ?? []).map((r) => ({
    severity: r.severity,
    title: r.title,
    mitigation: r.detail,
    member: r.member ?? null,
    seq: r.seq ?? null,
  }))

  const feedbackAck = view?.feedbackAck
    ? [
        {
          seq: view.feedbackAck.seq ?? null,
          summary: view.feedbackAck.text,
          time: view.feedbackAck.updatedAt ?? null,
        },
      ]
    : []

  return {
    goal: plan?.goal?.line || plan?.goal?.title || null,
    tasks,
    threads,
    headline: view?.headline ?? null,
    phase: view?.phase ?? null,
    updatedSeq: view?.headSeq ?? null,
    attention,
    workstreams,
    milestones,
    risks,
    feedbackAck,
    viewHtml,
    rawViewJson: view ? (JSON.parse(JSON.stringify(view)) as JsonObject) : null,
  }
}

function mapCoreAttention(
  snapshot: CoreSwarmSnapshot,
  worktreeAudit: WorktreeAuditView | null,
): SystemAttentionItem[] {
  const items: SystemAttentionItem[] = []

  for (const att of snapshot.systemAttention ?? []) {
    const kind =
      att.kind === 'quota'
        ? 'quota_exhausted'
        : att.kind === 'stall'
          ? 'stall'
          : att.kind === 'stuck'
            ? 'stall'
            : 'worker_error'
    const severity =
      att.severity === 'critical' ? 'danger' : att.severity === 'warning' ? 'warning' : 'info'
    const suggestedAction =
      att.suggestedAction === 'switch-model'
        ? 'switch_model'
        : att.suggestedAction === 'nudge'
          ? 'nudge_resume'
          : att.suggestedAction === 'inspect'
            ? 'inspect_member'
            : null
    const suggestedPrompt =
      kind === 'quota_exhausted' && att.memberName
        ? `Switch @${att.memberName} model via swarm{action:"model", name:"${att.memberName}"} due to 429 quota exhaustion.`
        : kind === 'stall' && att.memberName
          ? `@${att.memberName} please report progress or resume pending work.`
          : null

    items.push({
      id: att.id,
      kind,
      severity,
      title: att.title,
      detail: att.detail,
      memberName: att.memberName ?? null,
      filePath: null,
      seq: att.seq ?? null,
      suggestedAction,
      suggestedPrompt,
    })
  }

  if (worktreeAudit) {
    for (const collision of worktreeAudit.collisions) {
      items.push({
        id: `collision:${collision.filePath}`,
        kind: 'file_collision',
        severity: 'warning',
        title: `File collision: ${collision.filePath}`,
        detail: `Modified concurrently by ${collision.members.map((m) => `@${m}`).join(', ')}`,
        memberName: collision.members[0] ?? null,
        filePath: collision.filePath,
        seq: null,
        suggestedAction: 'open_diff',
        suggestedPrompt: null,
      })
    }

    for (const memberName of worktreeAudit.unmergedMembers) {
      const wt = worktreeAudit.worktrees.find((w) => w.memberName === memberName)
      items.push({
        id: `unmerged:${memberName}`,
        kind: 'unmerged_worktree',
        severity: 'warning',
        title: `Unmerged worktree on @${memberName}`,
        detail: wt
          ? `Branch ${wt.branch ?? 'detached'} (+${wt.aheadCount} ahead, ${wt.dirtyCount} dirty)`
          : `Worker @${memberName} has unmerged share/branch changes.`,
        memberName,
        filePath: null,
        seq: null,
        suggestedAction: 'merge_worktree',
        suggestedPrompt: null,
      })
    }
  }

  return items
}

function normalizeWorktreeAuditReport(
  raw: BridgeWorktreeAuditReport | null | undefined,
  members: ReadonlyArray<{ name: string; workspaceMode: WorkspaceMode; workspacePath: string | null }>,
  baseRepoPath: string | null,
): WorktreeAuditView {
  const collisions: WorktreeCollisionView[] = (raw?.collisions ?? []).map((c) => ({
    filePath: c.filePath,
    members: [...(c.members ?? [])],
  }))

  const collisionsByMember = new Map<string, string[]>()
  for (const col of collisions) {
    for (const memberName of col.members) {
      const list = collisionsByMember.get(memberName) ?? []
      list.push(col.filePath)
      collisionsByMember.set(memberName, list)
    }
  }

  const memberByName = new Map(members.map((m) => [m.name, m]))
  const rawList = raw?.worktrees ?? []

  const worktrees: WorktreeStatusView[] = rawList.map((item) => {
    const memberName = item.memberName || 'unknown'
    const memberInfo = memberByName.get(memberName)
    const dirtyCount = item.dirtyCount ?? 0
    const untrackedCount = item.untrackedCount ?? 0
    const aheadCount = item.aheadCount ?? 0
    const behindCount = item.behindCount ?? 0
    const unmergedRisk =
      typeof item.unmergedRisk === 'boolean'
        ? item.unmergedRisk
        : dirtyCount > 0 || untrackedCount > 0 || aheadCount > 0

    return {
      memberName,
      workspaceMode: toWorkspaceMode(item.workspaceMode ?? memberInfo?.workspaceMode),
      worktreePath: normalizeLocalPath(item.worktreePath ?? memberInfo?.workspacePath ?? ''),
      exists: Boolean(item.exists),
      branch: item.branch ?? null,
      headSha: item.headSha ?? null,
      fullHeadSha: item.fullHeadSha ?? null,
      dirtyCount,
      untrackedCount,
      aheadCount,
      behindCount,
      changedFiles: [...(item.changedFiles ?? [])],
      unmergedRisk,
      collisions: item.collisions ? [...item.collisions] : (collisionsByMember.get(memberName) ?? []),
      error: item.error ?? null,
    }
  })

  const unmergedMembers =
    raw?.unmergedMembers && Array.isArray(raw.unmergedMembers)
      ? [...raw.unmergedMembers]
      : worktrees.filter((w) => w.exists && w.unmergedRisk).map((w) => w.memberName)

  const safeToKillAll =
    typeof raw?.safeToKillAll === 'boolean'
      ? raw.safeToKillAll
      : unmergedMembers.length === 0 &&
        collisions.length === 0 &&
        !worktrees.some((w) => w.exists && Boolean(w.error))

  return {
    auditedAt: raw?.auditedAt ?? Date.now(),
    baseRepoPath: raw?.baseRepoPath ?? baseRepoPath,
    worktrees,
    collisions,
    unmergedMembers,
    safeToKillAll,
  }
}

/**
 * Adapts a protocol `SwarmSnapshotView` into the `WatchdogSnapshotInput` shape expected by
 * `SwarmWatchdog.evaluate(...)` so both live `SwarmStore` snapshots and unit test fixtures
 * trigger identical statusBar & notification transitions.
 */
export function adaptSnapshotForWatchdog(
  snapshot: SwarmSnapshotView | null,
): WatchdogSnapshotInput | null {
  if (!snapshot) return null

  const members = snapshot.members.map((m) => ({
    name: m.name,
    role: m.role,
    status: m.status,
    killed: m.killed,
    donePosted: m.donePosted,
    workspaceMode: m.workspaceMode,
    workspacePath: m.workspacePath,
    model: m.model,
    appliedModel: m.appliedModel,
    failure: m.quotaExhausted
      ? {
          kind: 'quota',
          code: 429,
          message: m.lastError ?? '429 RESOURCE_EXHAUSTED',
        }
      : m.lastError
        ? {
            kind: 'error',
            message: m.lastError,
          }
        : null,
    error: m.quotaExhausted ? null : (m.lastError ?? null),
    worktree: m.worktree
      ? {
          exists: m.worktree.exists,
          branch: m.worktree.branch,
          headSha: m.worktree.headSha,
          dirtyCount: m.worktree.dirtyCount,
          untrackedCount: m.worktree.untrackedCount,
          aheadCount: m.worktree.aheadCount,
          unmergedRisk: m.worktree.unmergedRisk,
          memberName: m.name,
        }
      : null,
  }))

  const posts = snapshot.posts.map((p) => ({
    seq: p.seq,
    agent: p.agent,
    text: p.text,
    kind: p.kind ?? undefined,
    channel: p.channel,
    isDone: p.isDone,
    isStall: p.isStall,
  }))

  const systemAttention = snapshot.attention.map((a) => ({
    id: a.id,
    kind:
      a.kind === 'quota_exhausted'
        ? 'quota'
        : a.kind === 'worker_error'
          ? 'error'
          : a.kind === 'stall'
            ? 'stall'
            : a.kind,
    severity: a.severity === 'danger' ? 'high' : a.severity,
    memberName: a.memberName ?? undefined,
    seq: a.seq ?? undefined,
    title: a.title,
    summary: a.detail,
  }))

  const overview = snapshot.overview
    ? {
        phase: snapshot.overview.phase ?? undefined,
        attention: snapshot.overview.attention.map((a) => ({
          id: a.id,
          kind: a.kind,
          severity: a.severity,
          member: a.member ?? undefined,
          seq: a.seq ?? undefined,
          title: a.title,
          summary: a.summary,
        })),
      }
    : null

  return {
    id: snapshot.id,
    swarmId: snapshot.id,
    title: snapshot.title,
    members,
    posts,
    systemAttention,
    overview,
  }
}

export function adaptAuditForWatchdog(
  audit: WorktreeAuditView | null,
): WatchdogWorktreeAuditInput | null {
  if (!audit) return null
  return {
    unmergedMembers: audit.unmergedMembers,
    safeToKillAll: audit.safeToKillAll,
    collisions: audit.collisions,
    worktrees: audit.worktrees.map((w) => ({
      memberName: w.memberName,
      exists: w.exists,
      branch: w.branch,
      headSha: w.headSha,
      dirtyCount: w.dirtyCount,
      untrackedCount: w.untrackedCount,
      aheadCount: w.aheadCount,
      unmergedRisk: w.unmergedRisk,
    })),
  }
}

function mapTranscriptSteps(transcript: MemberTranscriptResult): TranscriptStepView[] {
  return transcript.recentSteps.map((step) => ({
    index: step.stepIndex,
    role: step.source,
    kind: step.type,
    summary:
      step.toolSummary ||
      step.thinkingHeading ||
      step.textPreview ||
      step.errorText ||
      step.toolNames.join(', ') ||
      step.type,
    toolName: step.toolNames[0] ?? null,
    isError: Boolean(step.errorText) || step.status === 'ERROR' || step.type === 'ERROR_MESSAGE',
    errorCode: step.errorText && /\b429\b|RESOURCE_EXHAUSTED/i.test(step.errorText) ? '429' : null,
    timestamp: step.createdAt ?? null,
  }))
}

export interface LiveBackendOptions {
  homeDir?: string
  appDirs?: string[]
  statusBarId?: string
}

/**
 * Creates the production `WorkerBackend` wired to `SwarmStore`, `worktree-bridge`,
 * `presets`, and `SwarmWatchdog`.
 */
export function createLiveWorkerBackend(options?: LiveBackendOptions): WorkerBackend {
  const store = new SwarmStore({
    homeDir: options?.homeDir,
    appDirs: options?.appDirs,
  })
  const watchdog = new SwarmWatchdog({
    statusBarId: options?.statusBarId ?? 'agy-swarm-status',
    visibleWhenIdle: true,
  })

  const auditWorktrees = async (
    members: ReadonlyArray<{
      name: string
      status: string
      killed?: boolean
      donePosted?: boolean
      workspaceMode: WorkspaceMode
      workspacePath: string | null
    }>,
    baseRepoPath?: string | null,
  ): Promise<WorktreeAuditView> => {
    const shareMembers = members.filter(
      (m) => (m.workspaceMode === 'share' || m.workspaceMode === 'branch') && Boolean(m.workspacePath),
    )
    if (shareMembers.length === 0) {
      return {
        auditedAt: Date.now(),
        baseRepoPath: baseRepoPath ?? null,
        worktrees: [],
        collisions: [],
        unmergedMembers: [],
        safeToKillAll: true,
      }
    }

    const raw = await bridgeAuditSwarmWorktrees(
      shareMembers.map((m) => ({
        name: m.name,
        status: m.status,
        killed: m.killed,
        donePosted: m.donePosted,
        workspaceMode: m.workspaceMode,
        workspacePath: m.workspacePath,
      })),
      baseRepoPath ?? null,
    )

    return normalizeWorktreeAuditReport(raw, shareMembers, baseRepoPath ?? null)
  }

  return {
    async scanSwarms(scanOptions?: ScanSwarmsParams): Promise<SwarmSummary[]> {
      const coreSummaries = await store.scanSwarms({
        workspacePath: scanOptions?.workspacePath ?? undefined,
        includeHistorical: scanOptions?.includeHistorical,
        limit: scanOptions?.limit,
      })
      return coreSummaries.map(mapCoreSummary)
    },

    async getSnapshot(
      swarmId: string,
      snapOptions?: GetSnapshotParams,
    ): Promise<SwarmSnapshotView | null> {
      const coreSnap = await store.getSnapshot(swarmId, {
        tailMessages: snapOptions?.tailMessages,
      })
      if (!coreSnap) return null

      const primaryWorkspacePath = coreSnap.summary.workspacePaths[0] ?? null
      const effectiveBaseRepo = snapOptions?.baseRepoPath ?? primaryWorkspacePath

      const shouldAudit = snapOptions?.auditWorktrees !== false
      const worktreeAudit = shouldAudit
        ? await auditWorktrees(
            coreSnap.members.map((m) => ({
              name: m.name,
              status: m.status,
              killed: m.killed,
              donePosted: m.donePosted,
              workspaceMode: toWorkspaceMode(m.workspaceMode),
              workspacePath: m.workspacePath ? normalizeLocalPath(m.workspacePath) : null,
            })),
            effectiveBaseRepo,
          )
        : null

      const worktreeByMember = new Map<string, WorktreeStatusView>()
      for (const wt of worktreeAudit?.worktrees ?? []) {
        worktreeByMember.set(wt.memberName, wt)
      }

      const members = coreSnap.members.map((m) => mapCoreMember(m, worktreeByMember))
      const posts = coreSnap.posts.map(mapCorePost)
      const edges = mapCoreEdges(coreSnap)
      const overview = mapCoreOverview(coreSnap)
      const attention = mapCoreAttention(coreSnap, worktreeAudit)

      return {
        id: coreSnap.summary.id,
        title: coreSnap.summary.title || 'AGY Swarm',
        appDir: coreSnap.summary.appDir,
        workspacePaths: [...coreSnap.summary.workspacePaths],
        primaryWorkspacePath,
        active: coreSnap.summary.active,
        headSeq: coreSnap.boardHeadSeq,
        updatedAt: coreSnap.summary.updatedAtMs,
        channels: [...coreSnap.channels],
        members,
        posts,
        edges,
        attention,
        overview,
        worktreeAudit,
      }
    },

    async inspectMember(params: InspectMemberParams): Promise<MemberInspectionResult | null> {
      const [transcript, snapshot] = await Promise.all([
        store.getMemberTranscript(params.swarmId, params.memberName, params.maxSteps ?? 40),
        this.getSnapshot(params.swarmId, {
          baseRepoPath: params.baseRepoPath,
          auditWorktrees: true,
        }),
      ])

      const member = snapshot?.members.find((m) => m.name === params.memberName) ?? null
      if (!transcript && !member) {
        return null
      }

      const recentPosts = (snapshot?.posts ?? [])
        .filter((p) => p.agent === params.memberName)
        .slice(-20)

      return {
        swarmId: transcript?.swarmId ?? params.swarmId,
        memberName: transcript?.memberName ?? member?.name ?? params.memberName,
        conversationId: transcript?.conversationId ?? member?.conversationId ?? '',
        status: transcript?.status ?? member?.status ?? 'stopped',
        model: member?.appliedModel ?? member?.model ?? null,
        workspaceMode: member?.workspaceMode ?? 'inherit',
        workspacePath: member?.workspacePath ?? null,
        activity: transcript?.activity ?? member?.activity ?? null,
        lastError: transcript?.failure?.summary ?? member?.lastError ?? null,
        quotaExhausted:
          transcript?.failure?.kind === 'quota' || Boolean(member?.quotaExhausted),
        totalSteps: transcript?.steps ?? member?.stepCount ?? 0,
        steps: transcript ? mapTranscriptSteps(transcript) : [],
        recentPosts,
        worktree: member?.worktree ?? null,
      }
    },

    async auditWorktrees(
      members: ReadonlyArray<SwarmMemberView>,
      baseRepoPath?: string | null,
    ): Promise<WorktreeAuditView> {
      return auditWorktrees(members, baseRepoPath)
    },

    async getWorktreeDiff(
      worktreePath: string,
      baseRepoPath?: string | null,
      maxChars = 32_000,
    ): Promise<WorktreeDiffResult> {
      const normalizedPath = normalizeLocalPath(worktreePath)
      const res = await bridgeGetWorktreeDiff(normalizedPath, baseRepoPath ?? null, maxChars)
      return {
        worktreePath: normalizedPath,
        exists: res.exists,
        branch: res.branch,
        headSha: res.headSha,
        stat: res.stat,
        diff: res.diff,
        truncated: res.truncated,
        changedFiles: [...(res.changedFiles ?? [])],
        error: res.error ?? null,
      }
    },

    async landWorkerWorktree(params: LandWorktreeParams): Promise<WorktreeLandOutput> {
      return bridgeLandWorkerWorktree({
        ...params,
        worktreePath: normalizeLocalPath(params.worktreePath),
        targetRepoPath: normalizeLocalPath(params.targetRepoPath),
      })
    },

    async detectAgyFastCliPath(): Promise<string | null> {
      return detectAgyFastCliPath()
    },

    buildPresetPrompt(presetId: PresetId, promptOptions?: SwarmPresetPromptOptions): string {
      return buildSwarmPresetPrompt(presetId, promptOptions)
    },

    buildCodexReviewDispatch(dispatchOptions?: CodexReviewDispatchOptions): CodexReviewDispatch {
      return buildCodexReviewDispatch(dispatchOptions)
    },

    evaluateWatchdog(
      snapshot: SwarmSnapshotView | null,
      worktreeAudit: WorktreeAuditView | null,
      evalOptions?: WatchdogEvaluateOptions,
    ): WatchdogEvaluation {
      return watchdog.evaluate(
        adaptSnapshotForWatchdog(snapshot),
        adaptAuditForWatchdog(worktreeAudit),
        evalOptions,
      )
    },

    loadWatchdogSeenKeys(keys: readonly string[]): void {
      watchdog.loadSeenKeys(keys)
    },

    exportWatchdogSeenKeys(): string[] {
      return watchdog.exportSeenKeys()
    },

    clearCaches(): void {
      store.clearCaches()
    },
  }
}

let activeOverrideBackend: WorkerBackend | null = null
let defaultBackendInstance: WorkerBackend | null = null

/**
 * Sets a custom `WorkerBackend` (used by unit tests with `mountWorker`).
 * Pass `null` to restore the default live backend.
 */
export function setWorkerBackend(backend: WorkerBackend | null): void {
  activeOverrideBackend = backend
}

/**
 * Restores the default live `WorkerBackend`.
 */
export function resetWorkerBackend(): void {
  activeOverrideBackend = null
  defaultBackendInstance = null
}

/**
 * Returns the active `WorkerBackend` (test override if configured, else live singleton).
 */
export function getWorkerBackend(): WorkerBackend {
  if (activeOverrideBackend) {
    return activeOverrideBackend
  }
  if (!defaultBackendInstance) {
    defaultBackendInstance = createLiveWorkerBackend()
  }
  return defaultBackendInstance
}
