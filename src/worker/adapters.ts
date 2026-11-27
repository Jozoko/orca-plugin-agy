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

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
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
import { t } from '../i18n.ts'
import type {
  BoardPostView,
  JsonObject,
  Locale,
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

const execFileAsync = promisify(execFile)
const FULL_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

export type {
  CodexReviewDispatch,
  CodexReviewDispatchOptions,
  SwarmPresetPromptOptions,
  WatchdogEvaluateOptions,
  WatchdogEvaluation,
}

export interface WorkerWatchdogEvaluateOptions extends WatchdogEvaluateOptions {
  autoCommitSeen?: boolean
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
  maxBytes?: number
  beforeSeq?: number
  sinceSeq?: number
  locale?: Locale
}

export interface InspectMemberParams {
  swarmId: string
  memberName: string
  maxSteps?: number
  baseRepoPath?: string | null
  locale?: Locale
}

export interface LandWorktreeParams {
  worktreePath: string
  targetRepoPath: string
  mode: 'merge' | 'cherry-pick'
  memberName?: string
}

export interface PrepareWorktreePromoteParams {
  worktreePath: string
  baseRepoPath: string
  branch: string
  expectedHeadSha?: string | null
  memberName: string
}

export interface PrepareWorktreePromoteResult {
  ok: boolean
  baseBranch: string
  verifiedHeadSha?: string | null
  imported?: boolean
  error?: string
  message?: string
}

export type WatchdogDeliveredItem = string | { key: string; swarmId: string; seq?: number }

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
  prepareWorktreeForPromotion?(
    options: PrepareWorktreePromoteParams,
  ): Promise<PrepareWorktreePromoteResult>
  detectAgyFastCliPath(): Promise<string | null>
  buildPresetPrompt(presetId: PresetId, options?: SwarmPresetPromptOptions): string
  buildCodexReviewDispatch(options?: CodexReviewDispatchOptions): CodexReviewDispatch
  evaluateWatchdog(
    snapshot: SwarmSnapshotView | null,
    worktreeAudit: WorktreeAuditView | null,
    options?: WorkerWatchdogEvaluateOptions,
  ): WatchdogEvaluation
  loadWatchdogSeenKeys(keys: readonly string[]): void
  exportWatchdogSeenKeys(): string[]
  markWatchdogDelivered?(items: readonly WatchdogDeliveredItem[]): void
  clearCaches?(): void
}

const WSL_PATH_PATTERN = /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)(?:\\|\/)/i
const REMOTE_PATH_PREFIX_PATTERN = /^(?:ssh|runtime):/i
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
  if (wsPath.length > 0 && (WSL_PATH_PATTERN.test(wsPath) || REMOTE_PATH_PREFIX_PATTERN.test(wsPath))) {
    return true
  }

  const cmd = command?.trim() ?? ''
  if (cmd.length > 0 && REMOTE_CMD_PREFIX_PATTERN.test(cmd)) {
    return true
  }

  return false
}

/**
 * Fail-closed positive locality check: returns `true` ONLY when `workspace` was
 * positively resolved from `workspace.list`, has a non-empty local filesystem path,
 * has a local `hostId` (`'local'` or `null`/empty), and is not WSL/SSH/remote.
 */
export function isPositivelyLocalWorkspace(
  workspace: { path?: string | null; hostId?: string | null } | null | undefined,
  command?: string | null,
): boolean {
  if (!workspace) return false
  const wsPath = workspace.path?.trim() ?? ''
  if (!wsPath) return false
  return !isRemoteOrWslWorkspace(workspace, command)
}

/**
 * Encodes a JSON payload as pure ASCII Base64 (`[A-Za-z0-9+/=]`) for safe
 * shell-agnostic transport into `node -e "..."` across cmd.exe, PowerShell, and Bash.
 */
export function encodeCrossShellBase64(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

/**
 * Extracts and decodes the Base64 JSON payload from a cross-shell `node -e` command.
 */
export function decodeCrossShellBase64Payload<T = unknown>(command: string): T | null {
  const match = /Buffer\.from\('([A-Za-z0-9+/=]+)','base64'\)/.exec(command)
  if (!match?.[1]) return null
  try {
    return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as T
  } catch {
    return null
  }
}

/**
 * Builds a shell-agnostic `node -e` command that runs `cmd` with exact `args` via
 * `child_process.spawnSync(..., { stdio: 'inherit' })` without shell quoting hazards.
 * Contains zero spaces, `$`, `%`, `!`, backticks, backslashes, or nested double quotes
 * inside the double-quoted `-e` script so it runs identically in cmd.exe, PowerShell,
 * Git Bash, and zsh.
 */
export function buildCrossShellExecCommand(cmd: string, args: readonly string[]): string {
  const b64 = encodeCrossShellBase64({ cmd, args: [...args] })
  return `node -e "((d,p,c)=>{((r)=>{if(r.error){console.error(r.error.message);p.exit(1)}p.exit(r.status===null?1:r.status)})(c.spawnSync(d.cmd,d.args,{stdio:'inherit'}))})(JSON.parse(Buffer.from('${b64}','base64').toString('utf8')),process,require('node:child_process'))"`
}

/**
 * Builds a shell-agnostic directory-change + interactive-shell command for opening
 * a terminal inside a worktree. Works identically in cmd.exe, PowerShell, Git Bash,
 * and zsh even for paths containing spaces, ASCII `'`, or Unicode typographic quotes.
 */
export function buildCdShellCommand(
  targetDir: string,
  platform: string = getHostPlatform(),
): string {
  const cleaned = normalizeLocalPath(targetDir)
  const cwd = platform === 'win32' ? cleaned.replace(/\//g, '\\') : cleaned
  const b64 = encodeCrossShellBase64({ cwd })
  return `node -e "((d,p,c,f)=>{p.chdir(d.cwd);((s)=>{((r)=>{p.exit(r.status===null?1:r.status)})(c.spawnSync(s,[],{stdio:'inherit'}))})(p.env.SHELL?(p.platform==='win32'?(f.existsSync(p.env.SHELL)?p.env.SHELL:(p.env.COMSPEC?p.env.COMSPEC:'cmd.exe')):p.env.SHELL):(p.platform==='win32'?(p.env.COMSPEC?p.env.COMSPEC:'cmd.exe'):'/bin/sh'))})(JSON.parse(Buffer.from('${b64}','base64').toString('utf8')),process,require('node:child_process'),require('node:fs'))"`
}

function toWorkspaceMode(raw?: string | null): WorkspaceMode {
  if (raw === 'share' || raw === 'branch') return raw
  return 'inherit'
}

function mapCoreSummary(summary: CoreSwarmSummary): SwarmSummary {
  const paths = Array.isArray(summary.workspacePaths) ? [...summary.workspacePaths] : []
  return {
    id: summary.id,
    coordinatorConversationId: summary.coordinatorConversationId ?? null,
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
  const ext = member as CoreSwarmMember & {
    statusConfidence?: 'confirmed' | 'inferred' | 'unknown'
    canResumeSafely?: boolean
  }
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
    statusConfidence: ext.statusConfidence,
    canResumeSafely: typeof ext.canResumeSafely === 'boolean' ? ext.canResumeSafely : undefined,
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
  locale: Locale = 'en',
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
        title: t(locale, 'attention.collisionTitle', { file: collision.filePath }),
        detail: t(locale, 'attention.collisionDetail', {
          members: collision.members.map((m) => `@${m}`).join(', '),
        }),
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
        title: t(locale, 'attention.unmergedTitle', { member: memberName }),
        detail: wt
          ? t(locale, 'attention.unmergedDetail', {
              branch: wt.branch ?? t(locale, 'members.worktree.detached'),
              ahead: wt.aheadCount,
              dirty: wt.dirtyCount,
            })
          : t(locale, 'attention.unmergedDetailFallback', { member: memberName }),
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
    const ext = item as typeof item & {
      statusVerified?: boolean
      ancestryVerified?: boolean
    }
    const memberName = item.memberName || 'unknown'
    const memberInfo = memberByName.get(memberName)
    const dirtyCount = item.dirtyCount ?? 0
    const untrackedCount = item.untrackedCount ?? 0
    const aheadCount = item.aheadCount ?? 0
    const behindCount = item.behindCount ?? 0
    const unverified = ext.statusVerified === false || ext.ancestryVerified === false
    const unmergedRisk =
      unverified ||
      (typeof item.unmergedRisk === 'boolean'
        ? item.unmergedRisk
        : dirtyCount > 0 || untrackedCount > 0 || aheadCount > 0)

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
      statusVerified: typeof ext.statusVerified === 'boolean' ? ext.statusVerified : undefined,
      ancestryVerified:
        typeof ext.ancestryVerified === 'boolean' ? ext.ancestryVerified : undefined,
      collisions: item.collisions ? [...item.collisions] : (collisionsByMember.get(memberName) ?? []),
      error: item.error ?? null,
    }
  })

  const unmergedMembers =
    raw?.unmergedMembers && Array.isArray(raw.unmergedMembers)
      ? [...raw.unmergedMembers]
      : worktrees.filter((w) => w.exists && w.unmergedRisk).map((w) => w.memberName)

  const hasUnverifiedOrError = worktrees.some(
    (w) =>
      w.exists &&
      (Boolean(w.error) || w.statusVerified === false || w.ancestryVerified === false),
  )

  const safeToKillAll =
    !hasUnverifiedOrError &&
    (typeof raw?.safeToKillAll === 'boolean'
      ? raw.safeToKillAll
      : unmergedMembers.length === 0 && collisions.length === 0)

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
    quotaExhausted: Boolean(m.quotaExhausted),
    steps: m.stepCount,
    stepCount: m.stepCount,
    updatedAt: m.updatedAt ?? null,
    transcriptMtimeMs: m.updatedAt ?? null,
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

async function runGitInDir(
  cwd: string,
  args: readonly string[],
  readOnly = true,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...(readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
    }
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd,
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env,
    })
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout.trim() : '',
      stderr: typeof e.stderr === 'string' ? e.stderr.trim() : (e.message ?? String(err)),
    }
  }
}

function sanitizePromotedRefSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[-./]+|[-./]+$/g, '')
  return cleaned.slice(0, 64) || 'worker'
}

/**
 * Verifies the worker worktree's exact `HEAD` OID (40- or 64-hex) and ensures
 * the base repository has a local branch ref pointing to that exact commit before
 * `workspace.create` promotes it into an Orca workspace.
 *
 * - If `refs/heads/<branch>` in `baseRepoPath` already points to `actualHeadSha`, reuses it.
 * - If `refs/heads/<branch>` does not exist in `baseRepoPath` (e.g. isolated `branch` clone),
 *   imports `<actualHeadSha>` into `refs/heads/<branch>` via `git fetch --no-tags`.
 * - If `refs/heads/<branch>` exists in `baseRepoPath` with a DIFFERENT OID, imports
 *   `<actualHeadSha>` into a non-colliding `swarm-promote/<member>-<shortSha>` ref so
 *   the base repository's existing branch is never overwritten and Orca promotes the exact tip.
 */
export async function prepareWorktreeForPromotion(
  params: PrepareWorktreePromoteParams,
): Promise<PrepareWorktreePromoteResult> {
  const worktreePath = normalizeLocalPath(params.worktreePath)
  const baseRepoPath = normalizeLocalPath(params.baseRepoPath)
  const branch = params.branch.trim()

  if (!worktreePath || !baseRepoPath || !branch) {
    return {
      ok: false,
      baseBranch: branch,
      error: 'promote_import_failed',
      message: 'Missing worktree path, base repo path, or branch name.',
    }
  }

  const headRes = await runGitInDir(worktreePath, ['rev-parse', '--verify', 'HEAD'], true)
  const actualHeadSha = headRes.stdout.trim()
  if (!headRes.ok || !FULL_OID_RE.test(actualHeadSha)) {
    return {
      ok: false,
      baseBranch: branch,
      error: 'promote_import_failed',
      message: headRes.stderr || 'Failed to verify worker worktree HEAD OID.',
    }
  }

  const expected = params.expectedHeadSha?.trim() ?? ''
  if (expected && FULL_OID_RE.test(expected) && expected.toLowerCase() !== actualHeadSha.toLowerCase()) {
    return {
      ok: false,
      baseBranch: branch,
      verifiedHeadSha: actualHeadSha,
      error: 'head_changed',
      message: `Worktree HEAD moved from ${expected.slice(0, 12)} to ${actualHeadSha.slice(0, 12)}.`,
    }
  }

  const baseRef = `refs/heads/${branch}`
  const existingBase = await runGitInDir(baseRepoPath, ['rev-parse', '--verify', '--quiet', baseRef], true)
  if (existingBase.ok && existingBase.stdout.trim().toLowerCase() === actualHeadSha.toLowerCase()) {
    return {
      ok: true,
      baseBranch: branch,
      verifiedHeadSha: actualHeadSha,
      imported: false,
    }
  }

  let targetBranch = branch
  if (existingBase.ok && existingBase.stdout.trim().length > 0) {
    // Existing base repo branch points to a different commit; avoid overwriting it.
    const slug = sanitizePromotedRefSegment(params.memberName)
    targetBranch = `swarm-promote/${slug}-${actualHeadSha.slice(0, 8)}`
  }

  const targetRef = `refs/heads/${targetBranch}`
  const existingTarget = await runGitInDir(
    baseRepoPath,
    ['rev-parse', '--verify', '--quiet', targetRef],
    true,
  )
  if (existingTarget.ok && existingTarget.stdout.trim().toLowerCase() === actualHeadSha.toLowerCase()) {
    return {
      ok: true,
      baseBranch: targetBranch,
      verifiedHeadSha: actualHeadSha,
      imported: false,
    }
  }

  const fetchRes = await runGitInDir(
    baseRepoPath,
    ['fetch', '--no-tags', '--', worktreePath, `${actualHeadSha}:${targetRef}`],
    false,
  )
  if (!fetchRes.ok) {
    return {
      ok: false,
      baseBranch: targetBranch,
      verifiedHeadSha: actualHeadSha,
      error: 'promote_import_failed',
      message: fetchRes.stderr || `Failed to import ${actualHeadSha.slice(0, 12)} into ${targetRef}.`,
    }
  }

  const verifyImported = await runGitInDir(
    baseRepoPath,
    ['rev-parse', '--verify', '--quiet', targetRef],
    true,
  )
  if (!verifyImported.ok || verifyImported.stdout.trim().toLowerCase() !== actualHeadSha.toLowerCase()) {
    return {
      ok: false,
      baseBranch: targetBranch,
      verifiedHeadSha: actualHeadSha,
      error: 'promote_import_failed',
      message: `Imported ref ${targetRef} did not match verified OID ${actualHeadSha.slice(0, 12)}.`,
    }
  }

  return {
    ok: true,
    baseBranch: targetBranch,
    verifiedHeadSha: actualHeadSha,
    imported: true,
  }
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
      const storeOpts: Record<string, unknown> = {
        tailMessages: snapOptions?.tailMessages ?? 200,
        maxBytes: snapOptions?.maxBytes ?? 180_000,
      }
      if (typeof snapOptions?.beforeSeq === 'number') {
        storeOpts.beforeSeq = snapOptions.beforeSeq
      }
      if (typeof snapOptions?.sinceSeq === 'number') {
        storeOpts.sinceSeq = snapOptions.sinceSeq
      }

      const coreSnap = await store.getSnapshot(swarmId, storeOpts)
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
      const attention = mapCoreAttention(coreSnap, worktreeAudit, snapOptions?.locale ?? 'en')
      const extSnap = coreSnap as CoreSwarmSnapshot & {
        totalMessages?: number
        hasOlderMessages?: boolean
      }
      const totalMessages = extSnap.totalMessages ?? coreSnap.totalPosts ?? posts.length
      const hasOlderMessages =
        typeof extSnap.hasOlderMessages === 'boolean'
          ? extSnap.hasOlderMessages
          : totalMessages > posts.length

      return {
        id: coreSnap.summary.id,
        coordinatorConversationId: coreSnap.summary.coordinatorConversationId ?? null,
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
        totalMessages,
        hasOlderMessages,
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
          locale: params.locale,
        }),
      ])

      const member = snapshot?.members.find((m) => m.name === params.memberName) ?? null
      if (!transcript && !member) {
        return null
      }

      const recentPosts = (snapshot?.posts ?? [])
        .filter((p) => p.agent === params.memberName)
        .slice(-20)

      const extTranscript = transcript as
        | (MemberTranscriptResult & {
            statusConfidence?: 'confirmed' | 'inferred' | 'unknown'
            canResumeSafely?: boolean
          })
        | null

      return {
        swarmId: transcript?.swarmId ?? params.swarmId,
        memberName: transcript?.memberName ?? member?.name ?? params.memberName,
        conversationId: transcript?.conversationId ?? member?.conversationId ?? '',
        status: transcript?.status ?? member?.status ?? 'stopped',
        statusConfidence: extTranscript?.statusConfidence ?? member?.statusConfidence,
        canResumeSafely:
          typeof extTranscript?.canResumeSafely === 'boolean'
            ? extTranscript.canResumeSafely
            : member?.canResumeSafely,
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

    async prepareWorktreeForPromotion(
      params: PrepareWorktreePromoteParams,
    ): Promise<PrepareWorktreePromoteResult> {
      return prepareWorktreeForPromotion(params)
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
      evalOptions?: WorkerWatchdogEvaluateOptions,
    ): WatchdogEvaluation {
      return watchdog.evaluate(
        adaptSnapshotForWatchdog(snapshot),
        adaptAuditForWatchdog(worktreeAudit),
        evalOptions as WatchdogEvaluateOptions,
      )
    },

    loadWatchdogSeenKeys(keys: readonly string[]): void {
      watchdog.loadSeenKeys(keys)
    },

    exportWatchdogSeenKeys(): string[] {
      return watchdog.exportSeenKeys()
    },

    markWatchdogDelivered(items: readonly WatchdogDeliveredItem[]): void {
      watchdog.markDelivered(items)
    },

    clearCaches(): void {
      store.clearCaches()
    },
  }
}

let activeOverrideBackend: WorkerBackend | null = null
let defaultBackendInstance: WorkerBackend | null = null

/**
 * Returns true when tests have installed a custom override backend via `setWorkerBackend`.
 */
export function isUsingOverrideBackend(): boolean {
  return activeOverrideBackend !== null
}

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
