/**
 * Shared panel <-> worker protocol contract for AGY Swarm Bridge (`agy-swarm`).
 *
 * Declares all serializable domain view models and augments `declare module 'orca'`
 * (`PluginRequests` and `PluginPanelEvents`) so both the trusted worker (`src/worker/*`)
 * and the sandboxed HTML panel (`src/panel/*`) share a single end-to-end typed contract.
 *
 * Keep this file type-only with zero runtime imports of virtual `orca*` modules.
 */

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export type Locale = 'en' | 'ru'

export type PresetId = 'mixed-large-swarm' | 'architecture-review' | 'bug-hunt'

export type SwarmScope = 'workspace' | 'global'

export type SwarmMemberStatus = 'working' | 'waiting' | 'stopped' | 'killed' | 'error'

export type WorkspaceMode = 'inherit' | 'share' | 'branch'

export type NotificationsLevel = 'critical' | 'all' | 'off'

export type CodexReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh'

export type ToastTone = 'info' | 'success' | 'warning' | 'danger'

export interface SwarmMemberCounts {
  total: number
  working: number
  waiting: number
  stopped: number
  killed: number
}

export interface SwarmSummary {
  id: string
  coordinatorConversationId?: string | null
  title: string
  appDir?: string
  workspacePaths: string[]
  primaryWorkspacePath: string | null
  active: boolean
  headSeq: number
  updatedAt: number
  memberCounts: SwarmMemberCounts
  hasAttention: boolean
  hasWorktrees: boolean
}

export interface WorktreeStatusView {
  memberName: string
  workspaceMode: WorkspaceMode
  worktreePath: string
  exists: boolean
  branch: string | null
  headSha: string | null
  fullHeadSha?: string | null
  dirtyCount: number
  untrackedCount: number
  aheadCount: number
  behindCount: number
  changedFiles: string[]
  unmergedRisk: boolean
  statusVerified?: boolean
  ancestryVerified?: boolean
  collisions: string[]
  error?: string | null
}

export interface WorktreeCollisionView {
  filePath: string
  members: string[]
}

export interface WorktreeAuditView {
  auditedAt: number
  baseRepoPath: string | null
  worktrees: WorktreeStatusView[]
  collisions: WorktreeCollisionView[]
  unmergedMembers: string[]
  safeToKillAll: boolean
}

export interface SwarmMemberView {
  name: string
  conversationId: string
  role: string
  addedBy: string | null
  model: string | null
  desiredModel?: string | null
  appliedModel?: string | null
  workspaceMode: WorkspaceMode
  workspacePath: string | null
  status: SwarmMemberStatus
  statusConfidence?: 'confirmed' | 'inferred' | 'unknown'
  canResumeSafely?: boolean
  phase?: string | null
  desiredState?: string | null
  wakeMode?: string | null
  waitSince?: number | null
  lastReadSeq: number
  lastNudgedSeq?: number
  unreadCount: number
  postCount: number
  stepCount: number
  killed: boolean
  donePosted: boolean
  activity?: string | null
  lastError?: string | null
  quotaExhausted?: boolean
  updatedAt?: number | null
  worktree?: WorktreeStatusView | null
}

export interface BoardPostView {
  seq: number
  agent: string
  text: string
  time: string
  timestamp?: number | null
  channel: string
  kind?: string | null
  mentions: string[]
  mentionsAll: boolean
  channelRefs: string[]
  seqRefs: number[]
  isDone: boolean
  isStall: boolean
}

export interface MentionEdge {
  from: string
  to: string
  count: number
  direct: number
  viaAll: number
  lastSeq: number
}

export type SystemAttentionKind =
  | 'quota_exhausted'
  | 'stall'
  | 'file_collision'
  | 'unmerged_worktree'
  | 'narrator_alert'
  | 'worker_error'

export type SystemAttentionSeverity = 'info' | 'warning' | 'danger'

export type SystemAttentionAction =
  | 'switch_model'
  | 'nudge_resume'
  | 'open_diff'
  | 'merge_worktree'
  | 'inspect_member'
  | 'jump_seq'

export interface SystemAttentionItem {
  id: string
  kind: SystemAttentionKind
  severity: SystemAttentionSeverity
  title: string
  detail: string
  memberName?: string | null
  filePath?: string | null
  seq?: number | null
  suggestedAction?: SystemAttentionAction | null
  suggestedPrompt?: string | null
}

export interface SwarmPlanTaskView {
  id: string
  title: string
  status: string
  owner?: string | null
  thread?: string | null
}

export interface SwarmPlanThreadView {
  id: string
  title: string
  status?: string | null
  summary?: string | null
  members?: string[]
}

export interface NarratorActionRef {
  type: string
  target: string
  label?: string
}

export interface NarratorAttentionItem {
  id?: string
  severity: 'high' | 'medium' | 'low' | 'info' | 'warning' | 'danger'
  kind?: string
  title: string
  summary?: string
  member?: string | null
  seq?: number | null
  action?: NarratorActionRef | null
}

export interface NarratorWorkstreamItem {
  id?: string
  name: string
  status: string
  owner?: string | null
  summary?: string
  progress?: number | null
  seq?: number | null
}

export interface NarratorMilestoneItem {
  id?: string
  title: string
  status: string
  seq?: number | null
  owner?: string | null
}

export interface NarratorRiskItem {
  id?: string
  severity?: string
  title: string
  mitigation?: string
  member?: string | null
  seq?: number | null
}

export interface NarratorFeedbackAck {
  seq?: number | null
  summary: string
  time?: string | null
}

export interface NarratorOverviewData {
  goal: string | null
  tasks: SwarmPlanTaskView[]
  threads: SwarmPlanThreadView[]
  headline: string | null
  phase: string | null
  updatedSeq: number | null
  attention: NarratorAttentionItem[]
  workstreams: NarratorWorkstreamItem[]
  milestones: NarratorMilestoneItem[]
  risks: NarratorRiskItem[]
  feedbackAck: NarratorFeedbackAck[]
  viewHtml: string | null
  rawViewJson?: JsonObject | null
}

export interface SwarmSnapshotView {
  id: string
  coordinatorConversationId?: string | null
  title: string
  appDir?: string
  workspacePaths: string[]
  primaryWorkspacePath: string | null
  active: boolean
  headSeq: number
  updatedAt: number
  channels: string[]
  members: SwarmMemberView[]
  posts: BoardPostView[]
  totalMessages?: number
  hasOlderMessages?: boolean
  edges: MentionEdge[]
  attention: SystemAttentionItem[]
  overview: NarratorOverviewData | null
  worktreeAudit: WorktreeAuditView | null
}

export interface PluginSettingsView {
  autoSendCoordinatorPrompts: boolean
  notificationsLevel: NotificationsLevel
  includeAgyFastBootstrap: boolean
  codexReviewModel: string
  codexReviewEffort: CodexReasoningEffort
  customWorkerBootstrap?: string
}

export interface PanelViewState {
  scope: SwarmScope
  workspaceId: string | null
  workspacePath: string | null
  workspaceName: string | null
  selectedSwarmId: string | null
  swarms: SwarmSummary[]
  snapshot: SwarmSnapshotView | null
  coordinatorTerminalId: string | null
  settings: PluginSettingsView
  refreshedAt: number
  loading?: boolean
  loadError?: string | null
}

export interface TranscriptStepView {
  index: number
  role: string
  kind: string
  summary: string
  toolName?: string | null
  isError?: boolean
  errorCode?: string | null
  timestamp?: string | null
}

export interface MemberInspectionResult {
  swarmId: string
  memberName: string
  conversationId: string
  status: SwarmMemberStatus
  statusConfidence?: 'confirmed' | 'inferred' | 'unknown'
  canResumeSafely?: boolean
  model: string | null
  workspaceMode: WorkspaceMode
  workspacePath: string | null
  activity: string | null
  lastError: string | null
  quotaExhausted: boolean
  totalSteps: number
  steps: TranscriptStepView[]
  recentPosts: BoardPostView[]
  worktree: WorktreeStatusView | null
}

export interface WorktreeDiffResult {
  memberName?: string
  worktreePath: string
  exists: boolean
  branch: string | null
  headSha: string | null
  stat: string
  diff: string
  truncated: boolean
  changedFiles: string[]
  error?: string | null
}

export interface SwarmToastEvent {
  tone: ToastTone
  title: string
  body?: string
  durationMs?: number
}

export interface OpenWorkerTerminalOutput {
  ok: boolean
  terminalId?: string
  started?: boolean
  refusedReason?: string
  message: string
}

export type TerminalSendStatus = 'sent' | 'inserted' | 'launched' | 'partial_refused'

export interface SendCoordinatorPromptOutput {
  ok: boolean
  terminalId?: string
  sent: boolean
  focused: boolean
  status?: TerminalSendStatus
  error?: string
  message: string
}

export interface WorktreeTerminalOutput {
  ok: boolean
  terminalId?: string
  error?: string
  message: string
}

export interface WorktreeLandOutput {
  ok: boolean
  summary: string
  commitsLanded: number
  error?: string
}

export interface WorktreePromoteOutput {
  ok: boolean
  workspaceId?: string
  branch?: string | null
  message: string
  error?: string
}

export interface OpenFileOutput {
  ok: boolean
  message?: string
  error?: string
}

export interface LaunchPresetOutput {
  ok: boolean
  presetId: PresetId
  terminalId?: string
  prompt: string
  sent: boolean
  status?: TerminalSendStatus
  error?: string
  message: string
}

export interface LaunchCodexReviewOutput {
  ok: boolean
  terminalId?: string
  command: string
  model: string
  effort: string
  error?: string
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Fetch current workspace/global swarm state, snapshot, worktree audit, and settings. */
    'swarm.getState': {
      input:
        | {
            force?: boolean
            scope?: SwarmScope
            swarmId?: string | null
            locale?: Locale
            beforeSeq?: number
            sinceSeq?: number
          }
        | undefined
      output: PanelViewState
    }
    /** Switch between focused-workspace swarms and all active swarms across workspaces. */
    'swarm.setScope': {
      input: { scope: SwarmScope; locale?: Locale }
      output: PanelViewState
    }
    /** Select a specific swarm conversation by ID (or null for automatic latest). */
    'swarm.selectSwarm': {
      input: { swarmId: string | null; locale?: Locale }
      output: PanelViewState
    }
    /** Inspect a swarm member's recent transcript steps, errors, board posts, and worktree status. */
    'swarm.inspectMember': {
      input: { swarmId?: string; memberName: string; maxSteps?: number; locale?: Locale }
      output: MemberInspectionResult
    }
    /** Resume an idle/stopped/waiting swarm member in an Orca terminal (`agy -r`); refuses while `working`. */
    'swarm.openWorkerTerminal': {
      input: { swarmId?: string; memberName: string; force?: boolean; locale?: Locale }
      output: OpenWorkerTerminalOutput
    }
    /** Send or paste a prompt into the coordinator's Orca terminal. */
    'swarm.sendCoordinatorPrompt': {
      input: { swarmId?: string; prompt: string; autoSend?: boolean; locale?: Locale }
      output: SendCoordinatorPromptOutput
    }
    /** Compute combined committed + working-tree diff for a member's `share`/`branch` worktree. */
    'swarm.worktreeDiff': {
      input: { swarmId?: string; memberName: string; maxChars?: number; locale?: Locale }
      output: WorktreeDiffResult
    }
    /** Open a shell terminal located inside a member's `share`/`branch` worktree directory. */
    'swarm.worktreeTerminal': {
      input: { swarmId?: string; memberName: string; locale?: Locale }
      output: WorktreeTerminalOutput
    }
    /** Safely merge or cherry-pick a member's clean `share`/`branch` commits into the base workspace. */
    'swarm.worktreeLand': {
      input: {
        swarmId?: string
        memberName: string
        mode: 'merge' | 'cherry-pick'
        locale?: Locale
      }
      output: WorktreeLandOutput
    }
    /** Promote a member's ephemeral `share`/`branch` worktree branch into a managed Orca workspace. */
    'swarm.worktreePromote': {
      input: {
        swarmId?: string
        memberName: string
        name?: string
        open?: boolean
        locale?: Locale
      }
      output: WorktreePromoteOutput
    }
    /** Open a workspace or worktree file in Orca's editor tab. */
    'swarm.openFile': {
      input: {
        path: string
        workspaceId?: string
        swarmId?: string
        memberName?: string
        locale?: Locale
      }
      output: OpenFileOutput
    }
    /** Launch one of the curated multi-model AGY `/swarm` presets in the active workspace. */
    'swarm.launchPreset': {
      input: { presetId: PresetId; task?: string; autoSend?: boolean; locale?: Locale }
      output: LaunchPresetOutput
    }
    /** Launch an external Orca Codex review worker (`gpt-6.2-astra` `xhigh` by default). */
    'swarm.launchCodexReview': {
      input:
        | {
            swarmId?: string
            branch?: string
            changedFiles?: string[]
            extraInstructions?: string
            model?: string
            effort?: CodexReasoningEffort
            locale?: Locale
          }
        | undefined
      output: LaunchCodexReviewOutput
    }
  }

  interface PluginPanelEvents {
    /** Pushed whenever swarm state, board posts, members, or worktree audit change. */
    'swarm.stateChanged': PanelViewState
    /** Ephemeral feedback banner displayed inside the AGY Swarm panel. */
    'swarm.toast': SwarmToastEvent
  }
}
