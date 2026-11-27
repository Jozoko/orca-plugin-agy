/**
 * Core domain types for AGY native swarm discovery, incremental board parsing,
 * transcript tail analysis, Narrator views, and system attention signals.
 */

export type MemberStatus = 'working' | 'waiting' | 'stopped' | 'killed';

export type StatusConfidence = 'confirmed' | 'inferred' | 'unknown';

export type WorkspaceMode = 'inherit' | 'share' | 'branch';

export type MemberFailureKind = 'quota' | 'error';

export interface MemberFailure {
  kind: MemberFailureKind;
  summary: string;
  detail?: string;
  stepIndex?: number;
  timestamp?: string;
}

export interface RawMemberEntry {
  conversation_id?: string;
  role?: string;
  added_by?: string;
  model?: string;
  desired_model?: string;
  applied_model?: string;
  workspace_mode?: string;
  workspace?: string;
  phase?: string;
  desired_state?: string;
  wake_mode?: string;
  wait_since?: number;
  last_read_seq?: number;
  last_nudged_seq?: number;
  last_park_blocked_seq?: number;
  killed?: boolean;
  channels?: string[];
}

export interface RawMembersFile {
  title?: string;
  members?: Record<string, RawMemberEntry>;
}

export interface PlanGoal {
  title: string;
  line: string;
}

export interface PlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmPlan {
  goal: PlanGoal;
  tasks: Record<string, string>;
  threads: PlanThread[];
}

export interface RemoteSwarmAnchor {
  version?: number;
  backend: string;
  swarmId: string;
  db?: string;
  createdAt?: string;
  isRemote: boolean;
}

export interface BoardPost {
  seq: number;
  agent: string;
  text: string;
  time: string;
  channel: string;
  kind?: string;
  requestId?: string;
  mentions: string[];
  mentionsAll: boolean;
  mentionedChannels: string[];
  hasDoneMarker: boolean;
  hasStallMarker: boolean;
  citedSeqs: number[];
}

export interface MentionEdge {
  from: string;
  to: string;
  count: number;
  direct: number;
  viaAll: number;
}

export interface ConversationMeta {
  id: string;
  title: string;
  workspacePaths: string[];
  updatedAt?: string;
  updatedAtMs?: number;
  appDataDir?: string;
}

export interface TranscriptStepSummary {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAt?: string;
  model?: string;
  toolNames: string[];
  toolSummary?: string;
  thinkingHeading?: string;
  textPreview?: string;
  errorText?: string;
}

export interface TranscriptAnalysis {
  exists: boolean;
  mtimeMs: number;
  size: number;
  steps: number;
  statusFromTranscript: 'working' | 'waiting' | null;
  conclusive: boolean;
  unparseableTail: boolean;
  activity: string | null;
  lastStepAt: string | null;
  lastModel: string | null;
  failure: MemberFailure | null;
  recentSteps: TranscriptStepSummary[];
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
}

export interface SwarmMember {
  name: string;
  conversationId: string;
  role: string;
  addedBy: string | null;
  parent: string | null;
  children: string[];
  model: string;
  desiredModel: string | null;
  appliedModel: string | null;
  workspaceMode: WorkspaceMode;
  workspacePath: string | null;
  rawWorkspacePath: string | null;
  phase: string;
  desiredState: string | null;
  wakeMode: string | null;
  waitSince: number;
  lastReadSeq: number;
  lastNudgedSeq: number;
  killed: boolean;
  channels: string[];
  status: MemberStatus;
  statusConfidence: StatusConfidence;
  canResumeSafely: boolean;
  steps: number;
  postCount: number;
  unreadCount: number;
  lastPostSeq: number | null;
  lastPostTime: string | null;
  activity: string | null;
  donePosted: boolean;
  failure: MemberFailure | null;
  transcriptMtimeMs: number | null;
  lastStepAt: string | null;
}

export type SystemAttentionKind = 'quota' | 'error' | 'stuck' | 'stall';

export type SystemAttentionSeverity = 'critical' | 'warning' | 'info';

export interface SystemAttentionItem {
  id: string;
  kind: SystemAttentionKind;
  severity: SystemAttentionSeverity;
  title: string;
  detail: string;
  memberName?: string;
  seq?: number;
  sinceMs?: number;
  suggestedAction?: 'switch-model' | 'nudge' | 'inspect';
}

export type NarratorSeverity = 'high' | 'medium' | 'low';

export type NarratorAttentionKind = 'decision' | 'failure' | 'blocker' | 'risk' | 'info';

export interface NarratorAttentionItem {
  id: string;
  severity: NarratorSeverity;
  kind: NarratorAttentionKind;
  title: string;
  detail: string;
  member?: string;
  seq?: number;
}

export type NarratorWorkstreamStatus = 'active' | 'waiting' | 'blocked' | 'done' | 'failed';

export interface NarratorWorkstream {
  id: string;
  title: string;
  status: NarratorWorkstreamStatus;
  summary: string;
  members: string[];
  progress?: number;
  seq?: number;
}

export type NarratorMilestoneStatus = 'done' | 'in_progress' | 'pending' | 'blocked';

export interface NarratorMilestone {
  title: string;
  status: NarratorMilestoneStatus;
  seq?: number;
  owner?: string;
}

export interface NarratorRisk {
  severity: NarratorSeverity;
  title: string;
  detail: string;
  member?: string;
  seq?: number;
}

export interface NarratorFeedbackAck {
  seq?: number;
  text: string;
  updatedAt?: string;
}

export interface NarratorView {
  version?: number;
  headline: string;
  phase: string;
  summary?: string;
  updatedAt?: string;
  headSeq?: number;
  attention: NarratorAttentionItem[];
  workstreams: NarratorWorkstream[];
  milestones: NarratorMilestone[];
  risks: NarratorRisk[];
  feedbackAck: NarratorFeedbackAck | null;
}

export interface NarratorData {
  view: NarratorView | null;
  html: string | null;
  htmlTruncated: boolean;
  sourceDir: string | null;
  narratorMember: string | null;
  parseError: string | null;
}

export interface SwarmCounts {
  total: number;
  alive: number;
  working: number;
  waiting: number;
  stopped: number;
  killed: number;
  done: number;
  failed: number;
}

export interface SwarmSummary {
  id: string;
  swarmDir: string;
  appDir: string;
  coordinatorConversationId: string;
  title: string;
  workspacePaths: string[];
  updatedAt: string;
  updatedAtMs: number;
  headSeq: number;
  active: boolean;
  counts: SwarmCounts;
  hasAttention: boolean;
  highestAttentionSeverity: SystemAttentionSeverity | null;
  remote: RemoteSwarmAnchor | null;
}

export interface SwarmSnapshot {
  summary: SwarmSummary;
  members: SwarmMember[];
  memberOrder: string[];
  hierarchyRoots: string[];
  boardHeadSeq: number;
  posts: BoardPost[];
  totalPosts: number;
  totalMessages: number;
  hasOlderMessages: boolean;
  channels: string[];
  mentionEdges: MentionEdge[];
  plan: SwarmPlan | null;
  narrator: NarratorData;
  systemAttention: SystemAttentionItem[];
  scannedAt: string;
}

export interface MemberTranscriptResult {
  swarmId: string;
  memberName: string;
  conversationId: string;
  transcriptPath: string;
  exists: boolean;
  status: MemberStatus;
  statusConfidence: StatusConfidence;
  canResumeSafely: boolean;
  steps: number;
  activity: string | null;
  failure: MemberFailure | null;
  recentSteps: TranscriptStepSummary[];
  mtimeMs: number | null;
  size: number;
}

export interface SwarmStoreOptions {
  homeDir?: string;
  appDirs?: string[];
  now?: () => number;
  stuckThresholdMs?: number;
  maxViewBytes?: number;
  transcriptTailBytes?: number;
  defaultTailMessages?: number;
  defaultMaxSnapshotBytes?: number;
}

export interface ScanSwarmsOptions {
  workspacePath?: string | null;
  includeHistorical?: boolean;
  limit?: number;
}

export interface GetSnapshotOptions {
  tailMessages?: number;
  sinceSeq?: number;
  beforeSeq?: number;
  maxBytes?: number;
  channel?: string | null;
}
