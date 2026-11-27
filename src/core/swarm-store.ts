import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ConversationMetadataCache,
  discoverGeminiAppDirs,
  isPathContainedInRoot,
  isSafeConversationId,
  normalizeFsPath,
  pathCompareKey,
  pathsMatchOrContained,
  resolveContainedRealPath,
  resolveSafeConversationChildPath,
} from './paths.ts';
import type {
  BoardPost,
  GetSnapshotOptions,
  MemberFailure,
  MemberStatus,
  MemberTranscriptResult,
  MentionEdge,
  NarratorAttentionItem,
  NarratorAttentionKind,
  NarratorData,
  NarratorFeedbackAck,
  NarratorMilestone,
  NarratorMilestoneStatus,
  NarratorRisk,
  NarratorSeverity,
  NarratorView,
  NarratorWorkstream,
  NarratorWorkstreamStatus,
  PlanThread,
  RawMemberEntry,
  RawMembersFile,
  RemoteSwarmAnchor,
  ScanSwarmsOptions,
  StatusConfidence,
  SwarmCounts,
  SwarmMember,
  SwarmPlan,
  SwarmSnapshot,
  SwarmStoreOptions,
  SwarmSummary,
  SystemAttentionItem,
  SystemAttentionSeverity,
  TranscriptAnalysis,
  TranscriptStepSummary,
  WorkspaceMode,
} from './types.ts';

const DEFAULT_STUCK_THRESHOLD_MS = 10 * 60 * 1000;
const DEFAULT_MAX_VIEW_BYTES = 64 * 1024;
const DEFAULT_TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const DEFAULT_SCAN_CONCURRENCY = 8;
const DEFAULT_SNAPSHOT_TAIL_MESSAGES = 200;
const DEFAULT_SNAPSHOT_MAX_BYTES = 180_000;
const BOARD_TAIL_FINGERPRINT_BYTES = 64;

const QUOTA_ERROR_RE =
  /(?:\b429\b|RESOURCE_EXHAUSTED|quota\s*(?:exceeded|exhausted|limit|reached)|rate[\s-]*limit(?:ed|s)?|insufficient\s+quota)/i;
const MENTION_RE = /(?:^|[^\w./-])@(#?[A-Za-z0-9][A-Za-z0-9_-]*)/g;
const CITED_SEQ_RE = /(?:^|[^\w&#])#(\d+)\b/g;
const LEADING_DONE_RE = /^\s*(?:@#?[A-Za-z0-9_-]+\s+)*\[done\](?=\s|$|[:.,!—–-])/i;
const LEADING_STALL_RE = /^\s*(?:@#?[A-Za-z0-9_-]+\s+)*\[stall\](?=\s|$|[:.,!—–-])/i;
const ANY_STALL_TAG_RE = /(?:^|\s)\[stall\](?=\s|$|[:.,!—–-])/i;

const VALID_NARRATOR_SEVERITIES: ReadonlySet<string> = new Set(['high', 'medium', 'low']);
const VALID_NARRATOR_ATTENTION_KINDS: ReadonlySet<string> = new Set([
  'decision',
  'failure',
  'blocker',
  'risk',
  'info',
]);
const VALID_WORKSTREAM_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'waiting',
  'blocked',
  'done',
  'failed',
]);
const VALID_MILESTONE_STATUSES: ReadonlySet<string> = new Set([
  'done',
  'in_progress',
  'pending',
  'blocked',
]);

interface CachedJson<T> {
  mtimeMs: number;
  size: number;
  data: T;
  parseError: string | null;
}

interface CachedHtml {
  mtimeMs: number;
  size: number;
  html: string;
  truncated: boolean;
}

interface BoardCacheEntry {
  offset: number;
  tailFingerprint: Buffer;
  mtimeMs: number;
  size: number;
  ino: number;
  posts: BoardPost[];
  pendingTrailingPost: BoardPost | null;
  channels: Set<string>;
  lastSeq: number;
}

interface TranscriptCacheEntry {
  mtimeMs: number;
  size: number;
  analysis: TranscriptAnalysis;
}

interface DiscoveredSwarmLocation {
  id: string;
  appDir: string;
  brainDir: string;
  realBrainDir: string;
  swarmDir: string;
  realSwarmDir: string;
  coordinatorConversationId: string;
}

interface CachedSwarmSummary {
  membersSig: string;
  boardSig: string;
  anchorSig: string;
  planSig: string;
  convMetaSig: string;
  transcriptPaths: string[];
  transcriptSig: string;
  stuckBucket: number;
  summary: SwarmSummary;
}

interface MemberStatusDetails {
  status: MemberStatus;
  statusConfidence: StatusConfidence;
  canResumeSafely: boolean;
}

interface FileStatSig {
  exists: boolean;
  mtimeMs: number;
  size: number;
  sig: string;
}

interface RawTranscriptToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface RawTranscriptLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  content?: string;
  thinking?: string;
  error?: string;
  error_message?: string;
  tool_name?: string;
  tool_calls?: RawTranscriptToolCall[];
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
}

function shortDeterministicHash(input: string): string {
  // Deterministic 32-bit FNV-1a hex hash (no external crypto dependency required)
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function normalizedBasename(normPath: string): string {
  const parts = normPath.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : 'agy';
}

function truncateCodePointSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen === 1) return '…';
  let cut = maxLen - 1;
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
    cut -= 1;
  }
  return `${text.slice(0, cut).trimEnd()}…`;
}

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  // Strip C0/C1 control characters except \n and \t
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '').trim();
  return truncateCodePointSafe(cleaned, maxLen);
}

function unwrapJsonQuotedString(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') {
        return parsed.trim();
      }
    } catch {
      // Keep original trimmed string if not valid JSON string literal.
    }
  }
  return trimmed;
}

function parsePositiveInt(raw: unknown, max?: number): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return undefined;
  if (max !== undefined && max > 0 && raw > max) return undefined;
  return raw;
}

function parseWorkspaceMode(raw: unknown): WorkspaceMode {
  if (raw === 'share' || raw === 'branch' || raw === 'inherit') return raw;
  return 'inherit';
}

function parseTimeMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const trimmed = raw.trim();
  const direct = Date.parse(trimmed);
  if (Number.isFinite(direct)) return direct;
  // Handle AGY board format "YYYY-MM-DD HH:mm:ss"
  const isoLike = trimmed.replace(' ', 'T');
  const parsed = Date.parse(isoLike);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isNonTaskRoleMember(member: SwarmMember): boolean {
  const nameLower = member.name.toLowerCase();
  const roleLower = member.role.toLowerCase();
  return (
    roleLower === 'coordinator' ||
    roleLower === 'monitor' ||
    roleLower === 'narrator' ||
    nameLower === 'coordinator' ||
    nameLower === 'monitor' ||
    nameLower === 'narrator'
  );
}

/**
 * Extracts `@mentions`, `@all`, `@#channel`, `#seq` citations, `[done]`, and `[stall]`
 * markers from a single `board.jsonl` record.
 */
export function parseBoardPostRecord(raw: unknown): BoardPost | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const seq = typeof rec.seq === 'number' && Number.isFinite(rec.seq) ? Math.floor(rec.seq) : -1;
  if (seq < 0) return null;

  const agent = typeof rec.agent === 'string' && rec.agent.trim() ? rec.agent.trim() : 'unknown';
  const text = typeof rec.text === 'string' ? rec.text : '';
  const time = typeof rec.time === 'string' ? rec.time : '';
  const kind = typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim() : undefined;
  const requestId =
    typeof rec.request_id === 'string' && rec.request_id.trim() ? rec.request_id.trim() : undefined;

  const rawChannel = typeof rec.channel === 'string' ? rec.channel.trim().replace(/^#/, '') : '';
  const channel = rawChannel || 'main';

  const mentions: string[] = [];
  const seenMentions = new Set<string>();
  const mentionedChannels: string[] = [];
  const seenChannels = new Set<string>();
  let mentionsAll = false;

  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(text)) !== null) {
    const token = match[1];
    if (!token) continue;
    if (token.startsWith('#')) {
      const ch = token.slice(1);
      if (ch && !seenChannels.has(ch)) {
        seenChannels.add(ch);
        mentionedChannels.push(ch);
      }
    } else if (token.toLowerCase() === 'all') {
      mentionsAll = true;
    } else if (!seenMentions.has(token)) {
      seenMentions.add(token);
      mentions.push(token);
    }
  }

  const citedSeqs: number[] = [];
  const seenSeqs = new Set<number>();
  CITED_SEQ_RE.lastIndex = 0;
  while ((match = CITED_SEQ_RE.exec(text)) !== null) {
    const num = Number.parseInt(match[1], 10);
    if (Number.isInteger(num) && num > 0 && !seenSeqs.has(num)) {
      seenSeqs.add(num);
      citedSeqs.push(num);
    }
  }

  const isBrief = kind === 'brief';
  const hasDoneMarker = !isBrief && LEADING_DONE_RE.test(text);
  const hasStallMarker =
    !isBrief &&
    (LEADING_STALL_RE.test(text) ||
      (agent.toLowerCase() === 'monitor' && ANY_STALL_TAG_RE.test(text)));

  return {
    seq,
    agent,
    text,
    time,
    channel,
    kind,
    requestId,
    mentions,
    mentionsAll,
    mentionedChannels,
    hasDoneMarker,
    hasStallMarker,
    citedSeqs,
  };
}

/**
 * Sanitizes an untrusted Narrator `view.json` payload (strict enum allow-lists,
 * bounded string/array lengths, valid seq numbers and roster member references).
 */
export function sanitizeNarratorViewData(
  raw: unknown,
  rosterNames?: ReadonlySet<string>,
  headSeq?: number,
): NarratorView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const sanitizeMemberRef = (val: unknown): string | undefined => {
    const name = sanitizeText(val, 64);
    if (!name) return undefined;
    if (rosterNames && rosterNames.size > 0 && !rosterNames.has(name)) {
      return undefined;
    }
    return name;
  };

  const headline = sanitizeText(obj.headline ?? obj.title, 240);
  const phase = sanitizeText(obj.phase ?? obj.stage, 80);
  const summary = sanitizeText(obj.summary, 1000) || undefined;
  const updatedAt = sanitizeText(obj.updated_at ?? obj.updatedAt, 64) || undefined;
  const viewHeadSeq = parsePositiveInt(obj.head_seq ?? obj.headSeq, headSeq);
  const version =
    typeof obj.version === 'number' && Number.isInteger(obj.version) && obj.version > 0
      ? obj.version
      : undefined;

  const attention: NarratorAttentionItem[] = [];
  if (Array.isArray(obj.attention)) {
    for (let i = 0; i < Math.min(obj.attention.length, 20); i += 1) {
      const item = obj.attention[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = sanitizeText(rec.title ?? rec.headline, 200);
      const detail = sanitizeText(rec.detail ?? rec.body ?? rec.text, 600);
      if (!title && !detail) continue;

      const rawSeverity = typeof rec.severity === 'string' ? rec.severity.toLowerCase() : '';
      const severity: NarratorSeverity = VALID_NARRATOR_SEVERITIES.has(rawSeverity)
        ? (rawSeverity as NarratorSeverity)
        : 'medium';

      const rawKind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : '';
      const kind: NarratorAttentionKind = VALID_NARRATOR_ATTENTION_KINDS.has(rawKind)
        ? (rawKind as NarratorAttentionKind)
        : 'info';

      attention.push({
        id: sanitizeText(rec.id, 64) || `att-${i + 1}`,
        severity,
        kind,
        title: title || detail.slice(0, 80),
        detail,
        member: sanitizeMemberRef(rec.member ?? rec.agent),
        seq: parsePositiveInt(rec.seq, headSeq),
      });
    }
  }

  const workstreams: NarratorWorkstream[] = [];
  if (Array.isArray(obj.workstreams)) {
    for (let i = 0; i < Math.min(obj.workstreams.length, 30); i += 1) {
      const item = obj.workstreams[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = sanitizeText(rec.title ?? rec.name, 160);
      if (!title) continue;

      const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
      const status: NarratorWorkstreamStatus = VALID_WORKSTREAM_STATUSES.has(rawStatus)
        ? (rawStatus as NarratorWorkstreamStatus)
        : 'active';

      const members: string[] = [];
      const rawMembers = rec.members ?? rec.owners;
      if (Array.isArray(rawMembers)) {
        for (const m of rawMembers.slice(0, 20)) {
          const safeName = sanitizeMemberRef(m);
          if (safeName && !members.includes(safeName)) {
            members.push(safeName);
          }
        }
      }

      let progress: number | undefined;
      if (typeof rec.progress === 'number' && Number.isFinite(rec.progress)) {
        progress = Math.max(0, Math.min(100, Math.round(rec.progress)));
      }

      workstreams.push({
        id: sanitizeText(rec.id, 64) || `ws-${i + 1}`,
        title,
        status,
        summary: sanitizeText(rec.summary ?? rec.detail, 500),
        members,
        progress,
        seq: parsePositiveInt(rec.seq, headSeq),
      });
    }
  }

  const milestones: NarratorMilestone[] = [];
  if (Array.isArray(obj.milestones)) {
    for (const item of obj.milestones.slice(0, 30)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = sanitizeText(rec.title ?? rec.label, 200);
      if (!title) continue;

      const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
      const status: NarratorMilestoneStatus = VALID_MILESTONE_STATUSES.has(rawStatus)
        ? (rawStatus as NarratorMilestoneStatus)
        : 'pending';

      milestones.push({
        title,
        status,
        seq: parsePositiveInt(rec.seq, headSeq),
        owner: sanitizeMemberRef(rec.owner ?? rec.member),
      });
    }
  }

  const risks: NarratorRisk[] = [];
  if (Array.isArray(obj.risks)) {
    for (const item of obj.risks.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = sanitizeText(rec.title, 200);
      const detail = sanitizeText(rec.detail ?? rec.description, 500);
      if (!title && !detail) continue;

      const rawSeverity = typeof rec.severity === 'string' ? rec.severity.toLowerCase() : '';
      const severity: NarratorSeverity = VALID_NARRATOR_SEVERITIES.has(rawSeverity)
        ? (rawSeverity as NarratorSeverity)
        : 'medium';

      risks.push({
        severity,
        title: title || detail.slice(0, 80),
        detail,
        member: sanitizeMemberRef(rec.member ?? rec.owner),
        seq: parsePositiveInt(rec.seq, headSeq),
      });
    }
  }

  let feedbackAck: NarratorFeedbackAck | null = null;
  const rawAck = obj.feedback_ack ?? obj.feedbackAck;
  if (typeof rawAck === 'string') {
    const ackText = sanitizeText(rawAck, 400);
    if (ackText) feedbackAck = { text: ackText };
  } else if (rawAck && typeof rawAck === 'object') {
    const rec = rawAck as Record<string, unknown>;
    const ackText = sanitizeText(rec.text ?? rec.summary ?? rec.message, 400);
    if (ackText) {
      feedbackAck = {
        text: ackText,
        seq: parsePositiveInt(rec.seq, headSeq),
        updatedAt: sanitizeText(rec.updated_at ?? rec.updatedAt, 64) || undefined,
      };
    }
  }

  return {
    version,
    headline,
    phase,
    summary,
    updatedAt,
    headSeq: viewHeadSeq,
    attention,
    workstreams,
    milestones,
    risks,
    feedbackAck,
  };
}

function sanitizePlan(raw: unknown): SwarmPlan | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  let goalTitle = '';
  let goalLine = '';
  if (typeof obj.goal === 'string') {
    goalTitle = sanitizeText(obj.goal, 240);
  } else if (obj.goal && typeof obj.goal === 'object') {
    const g = obj.goal as Record<string, unknown>;
    goalTitle = sanitizeText(g.title, 240);
    goalLine = sanitizeText(g.line ?? g.summary, 400);
  }

  const tasks: Record<string, string> = {};
  if (obj.tasks && typeof obj.tasks === 'object' && !Array.isArray(obj.tasks)) {
    for (const [k, v] of Object.entries(obj.tasks as Record<string, unknown>)) {
      const key = sanitizeText(k, 80);
      const val = sanitizeText(v, 400);
      if (key && val) tasks[key] = val;
    }
  }

  const threads: PlanThread[] = [];
  if (Array.isArray(obj.threads)) {
    for (let i = 0; i < Math.min(obj.threads.length, 40); i += 1) {
      const item = obj.threads[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = sanitizeText(rec.title, 180);
      if (!title) continue;
      const threadTasks = Array.isArray(rec.tasks)
        ? rec.tasks.map((t) => sanitizeText(t, 80)).filter(Boolean)
        : [];
      threads.push({
        id: sanitizeText(rec.id, 64) || `thread-${i + 1}`,
        title,
        goal: sanitizeText(rec.goal, 400),
        tasks: threadTasks,
      });
    }
  }

  return {
    goal: { title: goalTitle, line: goalLine },
    tasks,
    threads,
  };
}

function parseRemoteAnchor(raw: unknown, fallbackId: string): RemoteSwarmAnchor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const backend = sanitizeText(obj.backend, 64);
  if (!backend) return null;
  const swarmId = sanitizeText(obj.swarm_id ?? obj.swarmId, 128) || fallbackId;
  const db = sanitizeText(obj.db, 256) || undefined;
  const createdAt = sanitizeText(obj.created_at ?? obj.createdAt, 64) || undefined;
  const version =
    typeof obj.version === 'number' && Number.isInteger(obj.version) ? obj.version : undefined;

  return {
    version,
    backend,
    swarmId,
    db,
    createdAt,
    isRemote: backend.toLowerCase() !== 'local',
  };
}

function extractThinkingHeading(thinking: string): string | null {
  if (!thinking) return null;
  const lines = thinking.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const mdHeading = /^#{1,6}\s+(.+)$/.exec(line);
    if (mdHeading) return sanitizeText(mdHeading[1], 120);
    const boldHeading = /^\*\*(.+?)\*\*/.exec(line);
    if (boldHeading) return sanitizeText(boldHeading[1], 120);
    // Fallback to first sentence of thinking
    const firstSentence = line.split(/(?<=[.!?])\s+/)[0] ?? line;
    return sanitizeText(firstSentence, 120);
  }
  return null;
}

function extractToolActivity(toolCall: RawTranscriptToolCall): string | null {
  if (toolCall.args && typeof toolCall.args === 'object') {
    const summaryCandidate =
      toolCall.args.toolSummary ?? toolCall.args.Description ?? toolCall.args.description;
    const unwrapped = unwrapJsonQuotedString(summaryCandidate);
    if (unwrapped) return sanitizeText(unwrapped, 140);
  }
  if (typeof toolCall.name === 'string' && toolCall.name.trim()) {
    return sanitizeText(toolCall.name, 80);
  }
  return null;
}

function classifyFailureText(
  text: string,
  stepIndex?: number,
  timestamp?: string,
): MemberFailure {
  const cleaned = sanitizeText(text, 600);
  const firstLine = cleaned.split(/\r?\n/)[0] ?? cleaned;
  const isQuota = QUOTA_ERROR_RE.test(cleaned);
  return {
    kind: isQuota ? 'quota' : 'error',
    summary: sanitizeText(firstLine || (isQuota ? 'Quota exceeded (429)' : 'Agent turn error'), 160),
    detail: cleaned || undefined,
    stepIndex,
    timestamp,
  };
}

/**
 * Pure transcript tail analyzer (also usable directly on JSONL lines).
 */
export function analyzeTranscriptLines(
  records: RawTranscriptLine[],
  mtimeMs: number,
  size: number,
  options?: { fromWindowStart?: boolean; unparseableTail?: boolean },
): TranscriptAnalysis {
  const fromWindowStart = Boolean(options?.fromWindowStart);
  const unparseableTail = Boolean(options?.unparseableTail);

  if (records.length === 0) {
    return {
      exists: true,
      mtimeMs,
      size,
      steps: 0,
      statusFromTranscript: null,
      conclusive: false,
      unparseableTail,
      activity: null,
      lastStepAt: null,
      lastModel: null,
      failure: null,
      recentSteps: [],
    };
  }

  let maxStepIndex = -1;
  let lastPlannerIdx = -1;
  let lastModel: string | null = null;
  let lastStepAt: string | null = null;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheReadTokens: number | undefined;

  const recentSteps: TranscriptStepSummary[] = [];

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const stepIndex =
      typeof rec.step_index === 'number' && Number.isInteger(rec.step_index)
        ? rec.step_index
        : i;
    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
    if (typeof rec.created_at === 'string' && rec.created_at) {
      lastStepAt = rec.created_at;
    }
    if (typeof rec.model === 'string' && rec.model) {
      lastModel = rec.model;
    }
    if (typeof rec.input_tokens === 'number') inputTokens = rec.input_tokens;
    if (typeof rec.output_tokens === 'number') outputTokens = rec.output_tokens;
    if (typeof rec.cache_read_tokens === 'number') cacheReadTokens = rec.cache_read_tokens;

    const type = typeof rec.type === 'string' ? rec.type : 'UNKNOWN';
    const status = typeof rec.status === 'string' ? rec.status : 'UNKNOWN';
    const source = typeof rec.source === 'string' ? rec.source : 'UNKNOWN';

    if (type === 'PLANNER_RESPONSE') {
      lastPlannerIdx = i;
    }

    const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
    const toolNames = toolCalls
      .map((tc) => (typeof tc?.name === 'string' ? tc.name : ''))
      .filter(Boolean);

    let toolSummary: string | undefined;
    for (let t = toolCalls.length - 1; t >= 0; t -= 1) {
      const extracted = extractToolActivity(toolCalls[t]);
      if (extracted) {
        toolSummary = extracted;
        break;
      }
    }

    const thinkingHeading =
      typeof rec.thinking === 'string' ? (extractThinkingHeading(rec.thinking) ?? undefined) : undefined;
    const rawErrorText = rec.error_message ?? rec.error;
    const errorText =
      type === 'ERROR_MESSAGE' || status === 'ERROR' || status === 'FAILED'
        ? sanitizeText(
            typeof rawErrorText === 'string' && rawErrorText
              ? rawErrorText
              : typeof rec.content === 'string'
                ? rec.content
                : 'Step failed',
            300,
          )
        : undefined;

    const textPreview =
      type !== 'ERROR_MESSAGE' && typeof rec.content === 'string' && rec.content.trim()
        ? sanitizeText(rec.content.split(/\r?\n/).find((l) => l.trim()) ?? '', 200)
        : undefined;

    recentSteps.push({
      stepIndex,
      source,
      type,
      status,
      createdAt: typeof rec.created_at === 'string' ? rec.created_at : undefined,
      model: typeof rec.model === 'string' ? rec.model : undefined,
      toolNames,
      toolSummary,
      thinkingHeading,
      textPreview,
      errorText,
    });
  }

  const steps = Math.max(maxStepIndex + 1, records.length);

  // Inspect newest turn from lastPlannerIdx onward
  let statusFromTranscript: 'working' | 'waiting' | null = null;
  let conclusive = false;
  let activity: string | null = null;
  let failure: MemberFailure | null = null;

  const lastRec = records[records.length - 1];
  const lastRecType = typeof lastRec.type === 'string' ? lastRec.type : '';

  // Check for unrecovered failure at/after the newest planner step
  const checkStart = lastPlannerIdx >= 0 ? lastPlannerIdx : 0;
  for (let i = records.length - 1; i >= checkStart; i -= 1) {
    const rec = records[i];
    const rType = typeof rec.type === 'string' ? rec.type : '';
    const rStatus = typeof rec.status === 'string' ? rec.status : '';
    const stepIdx = typeof rec.step_index === 'number' ? rec.step_index : i;
    const ts = typeof rec.created_at === 'string' ? rec.created_at : undefined;

    if (rType === 'ERROR_MESSAGE') {
      const msg =
        (typeof rec.error_message === 'string' && rec.error_message) ||
        (typeof rec.error === 'string' && rec.error) ||
        (typeof rec.content === 'string' && rec.content) ||
        'ERROR_MESSAGE';
      failure = classifyFailureText(msg, stepIdx, ts);
      break;
    }

    if (rStatus === 'ERROR' || rStatus === 'FAILED') {
      // Any failed tool or planner step at/after the newest planner step has not yet been recovered
      const msg =
        (typeof rec.error_message === 'string' && rec.error_message) ||
        (typeof rec.error === 'string' && rec.error) ||
        (typeof rec.content === 'string' && rec.content) ||
        `${rType} ${rStatus}`;
      failure = classifyFailureText(msg, stepIdx, ts);
      break;
    }
  }

  if (unparseableTail) {
    // Terminal record at EOF was oversized/truncated/corrupt: never trust older lines as idle/waiting!
    statusFromTranscript = null;
    conclusive = false;
  } else if (lastPlannerIdx < 0) {
    if (lastRecType === 'ERROR_MESSAGE') {
      statusFromTranscript = 'waiting';
      conclusive = true;
    } else if (fromWindowStart) {
      // Tail window started mid-file and contains no PLANNER_RESPONSE: status is inconclusive
      statusFromTranscript = null;
      conclusive = false;
    } else {
      // Only SYSTEM_MESSAGE / USER_INPUT from start of file -> turn in progress
      statusFromTranscript = 'working';
      conclusive = true;
    }
  } else {
    const plannerRec = records[lastPlannerIdx];
    const plannerStatus = typeof plannerRec.status === 'string' ? plannerRec.status : '';
    const afterSteps = records.slice(lastPlannerIdx + 1);
    const hasNewWakeAfterPlanner = afterSteps.some(
      (s) => s.type === 'USER_INPUT' || s.type === 'SYSTEM_MESSAGE',
    );
    const toolCalls = Array.isArray(plannerRec.tool_calls) ? plannerRec.tool_calls : [];

    // Derive activity from newest planner turn
    if (toolCalls.length > 0) {
      const nonWaitCalls = toolCalls.filter((tc) => tc?.name !== 'swarm_wait');
      const targetCall =
        nonWaitCalls.length > 0
          ? nonWaitCalls[nonWaitCalls.length - 1]
          : toolCalls[toolCalls.length - 1];
      activity = extractToolActivity(targetCall);
    }
    if (!activity && typeof plannerRec.thinking === 'string') {
      activity = extractThinkingHeading(plannerRec.thinking);
    }
    if (!activity && typeof plannerRec.content === 'string' && plannerRec.content.trim()) {
      const firstLine = plannerRec.content.split(/\r?\n/).find((l) => l.trim()) ?? '';
      activity = sanitizeText(firstLine, 120) || null;
    }

    if (hasNewWakeAfterPlanner) {
      statusFromTranscript = lastRecType === 'ERROR_MESSAGE' ? 'waiting' : 'working';
      conclusive = true;
    } else if (lastRecType === 'ERROR_MESSAGE') {
      statusFromTranscript = 'waiting';
      conclusive = true;
    } else if (plannerStatus !== 'DONE') {
      statusFromTranscript = 'working';
      conclusive = true;
    } else if (toolCalls.length === 0) {
      // Final reply with no tool calls -> turn ended -> waiting
      statusFromTranscript = 'waiting';
      conclusive = true;
    } else {
      // Tool batch: parked if batch contains swarm_wait AND its result step is DONE
      const waitCallIndex = toolCalls.findIndex((tc) => tc?.name === 'swarm_wait');
      if (waitCallIndex >= 0) {
        const toolResults = afterSteps.filter(
          (s) =>
            s.type !== 'USER_INPUT' &&
            s.type !== 'SYSTEM_MESSAGE' &&
            s.type !== 'ERROR_MESSAGE' &&
            s.type !== 'PLANNER_RESPONSE',
        );
        const indexedWaitResult = toolResults[waitCallIndex];
        const explicitWaitDone = toolResults.some(
          (s) =>
            s.status === 'DONE' &&
            (s.tool_name === 'swarm_wait' ||
              (typeof s.content === 'string' &&
                /waiting for a message|waiting for messages/i.test(s.content))),
        );
        const waitIsDone =
          (indexedWaitResult !== undefined && indexedWaitResult.status === 'DONE') ||
          explicitWaitDone;

        statusFromTranscript = waitIsDone ? 'waiting' : 'working';
        conclusive = true;
        if (waitIsDone && toolCalls.every((tc) => tc?.name === 'swarm_wait' || tc?.name === 'post_message')) {
          activity = 'swarm_wait';
        }
      } else {
        // Non-wait tool batch: agent is working (tools running or model preparing next turn)
        statusFromTranscript = 'working';
        conclusive = true;
      }
    }
  }

  return {
    exists: true,
    mtimeMs,
    size,
    steps,
    statusFromTranscript,
    conclusive,
    unparseableTail,
    activity,
    lastStepAt,
    lastModel,
    failure,
    recentSteps,
    inputTokens,
    outputTokens,
    cacheReadTokens,
  };
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await fn(items[idx]);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function highestSeverity(items: readonly SystemAttentionItem[]): SystemAttentionSeverity | null {
  let highest: SystemAttentionSeverity | null = null;
  for (const item of items) {
    if (item.severity === 'critical') return 'critical';
    if (item.severity === 'warning') highest = 'warning';
    else if (highest === null) highest = 'info';
  }
  return highest;
}

/**
 * AGY Native Swarm Store:
 * - Discovers local `~/.gemini/<product>/brain/<coordConv>/.system_generated/swarm/`
 * - Incrementally tails `board.jsonl` via byte offsets
 * - Tails `transcript.jsonl` from EOF with `(mtimeMs, size)` caching
 * - Parses `members.json`, `plan.json`, `swarm.json`, and sanitized `view.json`/`view.html`
 * - Computes `added_by` hierarchy, `@mention` graph edges, and `systemAttention`
 */
export class SwarmStore {
  private readonly homeDir: string | undefined;
  private readonly explicitAppDirs: string[] | undefined;
  private readonly now: () => number;
  private readonly stuckThresholdMs: number;
  private readonly maxViewBytes: number;
  private readonly transcriptTailBytes: number;
  private readonly defaultTailMessages: number;
  private readonly defaultMaxSnapshotBytes: number;

  private readonly metadataCache: ConversationMetadataCache = new ConversationMetadataCache();
  private readonly membersCache: Map<string, CachedJson<RawMembersFile>> = new Map();
  private readonly planCache: Map<string, CachedJson<SwarmPlan | null>> = new Map();
  private readonly anchorCache: Map<string, CachedJson<RemoteSwarmAnchor | null>> = new Map();
  private readonly viewJsonCache: Map<string, CachedJson<unknown>> = new Map();
  private readonly viewHtmlCache: Map<string, CachedHtml> = new Map();
  private readonly boardCache: Map<string, BoardCacheEntry> = new Map();
  private readonly transcriptCache: Map<string, TranscriptCacheEntry> = new Map();
  private readonly summaryCache: Map<string, CachedSwarmSummary> = new Map();
  private readonly locationById: Map<string, DiscoveredSwarmLocation> = new Map();
  private readonly locationsByConvId: Map<string, DiscoveredSwarmLocation[]> = new Map();
  private readonly fileLocks: Map<string, Promise<void>> = new Map();
  private hasDiscovered = false;
  private cacheGeneration = 0;

  constructor(options?: SwarmStoreOptions) {
    this.homeDir = options?.homeDir;
    this.explicitAppDirs = options?.appDirs;
    this.now = options?.now ?? (() => Date.now());
    this.stuckThresholdMs = options?.stuckThresholdMs ?? DEFAULT_STUCK_THRESHOLD_MS;
    this.maxViewBytes = options?.maxViewBytes ?? DEFAULT_MAX_VIEW_BYTES;
    this.transcriptTailBytes = options?.transcriptTailBytes ?? DEFAULT_TRANSCRIPT_TAIL_BYTES;
    this.defaultTailMessages = options?.defaultTailMessages ?? DEFAULT_SNAPSHOT_TAIL_MESSAGES;
    this.defaultMaxSnapshotBytes = options?.defaultMaxSnapshotBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;
  }

  clearCaches(): void {
    this.cacheGeneration += 1;
    this.metadataCache.clear();
    this.membersCache.clear();
    this.planCache.clear();
    this.anchorCache.clear();
    this.viewJsonCache.clear();
    this.viewHtmlCache.clear();
    this.boardCache.clear();
    this.transcriptCache.clear();
    this.summaryCache.clear();
    this.locationById.clear();
    this.locationsByConvId.clear();
    this.hasDiscovered = false;
  }

  private async withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const key = pathCompareKey(normalizeFsPath(filePath));
    const prev = this.fileLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this.fileLocks.set(key, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.fileLocks.get(key) === tail) {
        this.fileLocks.delete(key);
      }
    }
  }

  async scanSwarms(options?: ScanSwarmsOptions): Promise<SwarmSummary[]> {
    const locations = await this.discoverSwarmLocations();
    const rawSummaries = await mapConcurrent(locations, DEFAULT_SCAN_CONCURRENCY, async (loc) => {
      try {
        return await this.getOrBuildSummaryForLocation(loc);
      } catch {
        return null;
      }
    });

    const summaries: SwarmSummary[] = [];
    const workspaceFilter = options?.workspacePath?.trim() || null;
    const includeHistorical = options?.includeHistorical !== false;

    for (const summary of rawSummaries) {
      if (!summary) continue;
      if (!includeHistorical && !summary.active) continue;
      if (workspaceFilter) {
        const matchesWorkspace = summary.workspacePaths.some((wp) =>
          pathsMatchOrContained(workspaceFilter, wp),
        );
        if (!matchesWorkspace) continue;
      }
      summaries.push(summary);
    }

    summaries.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      return a.id.localeCompare(b.id);
    });

    if (options?.limit && options.limit > 0) {
      return summaries.slice(0, options.limit);
    }
    return summaries;
  }

  async getSnapshot(
    swarmId: string,
    options?: GetSnapshotOptions,
  ): Promise<SwarmSnapshot | null> {
    const location = await this.resolveSwarmLocation(swarmId);
    if (!location) return null;
    return this.buildSnapshotForLocation(location, options);
  }

  /**
   * Explicit internal helper for trusted callers that already hold a local
   * `.system_generated/swarm` directory path. Never exposed via opaque `swarmId`.
   */
  async getSnapshotFromDir(
    swarmDir: string,
    options?: GetSnapshotOptions,
  ): Promise<SwarmSnapshot | null> {
    const location = await this.resolveDirectSwarmDir(swarmDir);
    if (!location) return null;
    return this.buildSnapshotForLocation(location, options);
  }

  async getMemberTranscript(
    swarmId: string,
    memberName: string,
    maxSteps = 30,
  ): Promise<MemberTranscriptResult | null> {
    const location = await this.resolveSwarmLocation(swarmId);
    if (!location) return null;
    return this.buildMemberTranscriptForLocation(location, memberName, maxSteps);
  }

  /**
   * Explicit internal helper for trusted callers reading a member transcript from
   * a direct `.system_generated/swarm` directory path.
   */
  async getMemberTranscriptFromDir(
    swarmDir: string,
    memberName: string,
    maxSteps = 30,
  ): Promise<MemberTranscriptResult | null> {
    const location = await this.resolveDirectSwarmDir(swarmDir);
    if (!location) return null;
    return this.buildMemberTranscriptForLocation(location, memberName, maxSteps);
  }

  private async buildMemberTranscriptForLocation(
    location: DiscoveredSwarmLocation,
    memberName: string,
    maxSteps = 30,
  ): Promise<MemberTranscriptResult | null> {
    const membersPath = await resolveContainedRealPath(
      location.realSwarmDir,
      path.join(location.realSwarmDir, 'members.json'),
    );
    const membersCached = membersPath
      ? await this.readCachedJsonFile<RawMembersFile>(
          membersPath,
          this.membersCache,
          (raw) => (raw && typeof raw === 'object' ? (raw as RawMembersFile) : {}),
        )
      : null;
    const rawMembers = membersCached?.data.members ?? {};

    let resolvedName = memberName;
    let rawMember = rawMembers[memberName];
    if (!rawMember) {
      for (const [name, entry] of Object.entries(rawMembers)) {
        if (entry?.conversation_id === memberName) {
          resolvedName = name;
          rawMember = entry;
          break;
        }
      }
    }
    if (!rawMember) return null;

    const convId = typeof rawMember.conversation_id === 'string' ? rawMember.conversation_id : '';
    const transcriptPath = isSafeConversationId(convId)
      ? await resolveSafeConversationChildPath(
          location.brainDir,
          convId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        )
      : null;

    const analysis = transcriptPath
      ? await this.readTranscriptTail(transcriptPath)
      : this.emptyTranscriptAnalysis();

    const statusDetails = this.computeMemberStatusDetails(rawMember, analysis);
    const clampedMax = Math.max(1, Math.min(200, Math.floor(maxSteps)));
    const recentSteps = analysis.recentSteps.slice(-clampedMax);

    return {
      swarmId: location.id,
      memberName: resolvedName,
      conversationId: convId,
      transcriptPath: transcriptPath ?? '',
      exists: analysis.exists,
      status: statusDetails.status,
      statusConfidence: statusDetails.statusConfidence,
      canResumeSafely: statusDetails.canResumeSafely,
      steps: analysis.steps,
      activity: analysis.activity,
      failure: analysis.failure,
      recentSteps,
      mtimeMs: analysis.exists ? analysis.mtimeMs : null,
      size: analysis.size,
    };
  }

  private async getAppDirs(): Promise<string[]> {
    if (this.explicitAppDirs) return [...this.explicitAppDirs];
    return discoverGeminiAppDirs(this.homeDir);
  }

  private computeAppDirSlugs(appDirs: readonly string[]): Map<string, string> {
    const baseCounts = new Map<string, number>();
    const rawBases = new Map<string, string>();
    for (const appDir of appDirs) {
      const norm = normalizeFsPath(appDir);
      const base = normalizedBasename(norm).replace(/[:/\\\0\s]+/g, '_');
      rawBases.set(appDir, base);
      const key = base.toLowerCase();
      baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
    }

    const slugs = new Map<string, string>();
    for (const appDir of appDirs) {
      const base = rawBases.get(appDir) ?? 'agy';
      if ((baseCounts.get(base.toLowerCase()) ?? 0) > 1) {
        const hash = shortDeterministicHash(pathCompareKey(normalizeFsPath(appDir)));
        slugs.set(appDir, `${base}-${hash}`);
      } else {
        slugs.set(appDir, base);
      }
    }
    return slugs;
  }

  private async discoverSwarmLocations(): Promise<DiscoveredSwarmLocation[]> {
    const appDirs = await this.getAppDirs();
    const slugs = this.computeAppDirSlugs(appDirs);
    const locations: DiscoveredSwarmLocation[] = [];

    for (const appDir of appDirs) {
      const brainDir = path.join(appDir, 'brain');
      let realBrainDir: string;
      let convDirs: string[];
      try {
        realBrainDir = await fs.realpath(brainDir);
        const entries = await fs.readdir(brainDir, { withFileTypes: true });
        convDirs = entries
          .filter(
            (e: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }) =>
              (e.isDirectory() || e.isSymbolicLink()) && isSafeConversationId(e.name),
          )
          .map((e: { name: string }) => e.name);
      } catch {
        continue;
      }

      const appSlug = slugs.get(appDir) ?? 'agy';
      const found = await mapConcurrent(convDirs, DEFAULT_SCAN_CONCURRENCY, async (convName) => {
        const realSwarmDir = await resolveSafeConversationChildPath(
          brainDir,
          convName,
          '.system_generated',
          'swarm',
        );
        if (!realSwarmDir) return null;

        const hasSwarm =
          (await this.containedFileExists(realSwarmDir, 'members.json')) ||
          (await this.containedFileExists(realSwarmDir, 'board.jsonl')) ||
          (await this.containedFileExists(realSwarmDir, 'swarm.json'));
        if (!hasSwarm) return null;

        return {
          id: `${appSlug}:${convName}`,
          appDir,
          brainDir,
          realBrainDir,
          swarmDir: realSwarmDir,
          realSwarmDir,
          coordinatorConversationId: convName,
        } satisfies DiscoveredSwarmLocation;
      });

      for (const loc of found) {
        if (!loc) continue;
        locations.push(loc);
      }
    }

    // Rebuild discovery indices cleanly so deleted swarms do not linger and multi-root collisions never overwrite.
    this.locationById.clear();
    this.locationsByConvId.clear();
    for (const loc of locations) {
      this.locationById.set(loc.id, loc);
      const list = this.locationsByConvId.get(loc.coordinatorConversationId) ?? [];
      list.push(loc);
      this.locationsByConvId.set(loc.coordinatorConversationId, list);
    }
    this.hasDiscovered = true;

    return locations;
  }

  private async resolveDirectSwarmDir(swarmDir: string): Promise<DiscoveredSwarmLocation | null> {
    const trimmed = swarmDir.trim();
    if (!trimmed || trimmed.includes('\0')) return null;

    const candidateDir = path.resolve(trimmed);
    if (!(await this.dirExists(candidateDir))) return null;

    let realSwarmDir: string;
    try {
      realSwarmDir = await fs.realpath(candidateDir);
    } catch {
      return null;
    }

    const sysGenDir = path.dirname(realSwarmDir);
    const convDir = path.dirname(sysGenDir);
    const brainDir = path.dirname(convDir);
    const appDir = path.dirname(brainDir);
    const coordId = path.basename(convDir);
    if (!isSafeConversationId(coordId)) return null;

    let realBrainDir: string;
    try {
      realBrainDir = await fs.realpath(brainDir);
    } catch {
      return null;
    }
    if (!isPathContainedInRoot(realBrainDir, realSwarmDir)) return null;

    const appSlug = normalizedBasename(normalizeFsPath(appDir)).replace(/[:/\\\0\s]+/g, '_');
    return {
      id: `${appSlug}:${coordId}`,
      appDir,
      brainDir,
      realBrainDir,
      swarmDir: realSwarmDir,
      realSwarmDir,
      coordinatorConversationId: coordId,
    };
  }

  private async resolveSwarmLocation(swarmId: string): Promise<DiscoveredSwarmLocation | null> {
    const trimmed = typeof swarmId === 'string' ? swarmId.trim() : '';
    if (!trimmed) return null;

    // Never accept raw filesystem paths or traversal strings as opaque swarmId!
    if (
      trimmed === '.' ||
      trimmed === '..' ||
      trimmed.includes('/') ||
      trimmed.includes('\\') ||
      trimmed.includes('\0') ||
      /[\u0000-\u001F\u007F-\u009F]/.test(trimmed)
    ) {
      return null;
    }

    const verifyLocationStillContained = async (
      loc: DiscoveredSwarmLocation,
    ): Promise<DiscoveredSwarmLocation | null> => {
      const realSwarmDir = await resolveSafeConversationChildPath(
        loc.brainDir,
        loc.coordinatorConversationId,
        '.system_generated',
        'swarm',
      );
      if (!realSwarmDir) return null;
      return realSwarmDir === loc.realSwarmDir ? loc : { ...loc, swarmDir: realSwarmDir, realSwarmDir };
    };

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      // Composite opaque ID: `<appDirSlug>:<coordConvId>`
      const slugPart = trimmed.slice(0, colonIdx);
      const convPart = trimmed.slice(colonIdx + 1);
      if (!slugPart || !isSafeConversationId(convPart) || convPart.includes(':')) {
        return null;
      }

      const cached = this.locationById.get(trimmed);
      if (cached) {
        const verified = await verifyLocationStillContained(cached);
        if (verified) return verified;
      }

      await this.discoverSwarmLocations();
      const discovered = this.locationById.get(trimmed);
      return discovered ? verifyLocationStillContained(discovered) : null;
    }

    // Bare `<coordConvId>`: accept ONLY if safe AND unambiguous across ALL discovered AGY roots!
    if (!isSafeConversationId(trimmed)) {
      return null;
    }

    if (!this.hasDiscovered || !this.locationsByConvId.has(trimmed)) {
      await this.discoverSwarmLocations();
    }

    let matches = this.locationsByConvId.get(trimmed) ?? [];
    if (matches.length === 1) {
      const verified = await verifyLocationStillContained(matches[0]);
      if (verified) return verified;
      // Directory vanished or changed -> refresh once
      await this.discoverSwarmLocations();
      matches = this.locationsByConvId.get(trimmed) ?? [];
    }

    // Ambiguous duplicate across multiple roots -> reject explicitly
    if (matches.length !== 1) {
      return null;
    }

    return verifyLocationStillContained(matches[0]);
  }

  private async statFileSig(dir: string, filename: string): Promise<FileStatSig> {
    const resolved = await resolveContainedRealPath(dir, path.join(dir, filename));
    if (!resolved) {
      return { exists: false, mtimeMs: 0, size: 0, sig: 'missing' };
    }
    try {
      const st = await fs.stat(resolved);
      if (!st.isFile()) {
        return { exists: false, mtimeMs: 0, size: 0, sig: 'missing' };
      }
      return {
        exists: true,
        mtimeMs: st.mtimeMs,
        size: st.size,
        sig: `${st.mtimeMs}:${st.size}:${st.ino}`,
      };
    } catch {
      return { exists: false, mtimeMs: 0, size: 0, sig: 'missing' };
    }
  }

  private async statPathListSig(paths: readonly string[]): Promise<string> {
    if (paths.length === 0) return '';
    const parts = await Promise.all(
      paths.map(async (p) => {
        try {
          const st = await fs.stat(p);
          return `${st.mtimeMs}:${st.size}`;
        } catch {
          return 'missing';
        }
      }),
    );
    return parts.join('|');
  }

  private async getOrBuildSummaryForLocation(loc: DiscoveredSwarmLocation): Promise<SwarmSummary> {
    const cacheKey = pathCompareKey(normalizeFsPath(loc.realSwarmDir));
    const gen = this.cacheGeneration;

    const [membersStat, boardStat, anchorStat, planStat, convMeta] = await Promise.all([
      this.statFileSig(loc.realSwarmDir, 'members.json'),
      this.statFileSig(loc.realSwarmDir, 'board.jsonl'),
      this.statFileSig(loc.realSwarmDir, 'swarm.json'),
      this.statFileSig(loc.realSwarmDir, 'plan.json'),
      this.metadataCache.getConversation(loc.appDir, loc.coordinatorConversationId),
    ]);

    const convMetaSig = convMeta
      ? `${convMeta.updatedAtMs ?? 0}:${convMeta.title}:${convMeta.workspacePaths.join('\u0000')}`
      : 'none';

    const cached = this.summaryCache.get(cacheKey);
    if (
      cached &&
      cached.membersSig === membersStat.sig &&
      cached.boardSig === boardStat.sig &&
      cached.anchorSig === anchorStat.sig &&
      cached.planSig === planStat.sig &&
      cached.convMetaSig === convMetaSig
    ) {
      if (!cached.summary.active) {
        return cached.summary;
      }
      const currentStuckBucket =
        cached.summary.counts.working > 0 ? Math.floor(this.now() / 60_000) : 0;
      if (currentStuckBucket === cached.stuckBucket) {
        const transcriptSig = await this.statPathListSig(cached.transcriptPaths);
        if (transcriptSig === cached.transcriptSig) {
          return cached.summary;
        }
      }
    }

    const built = await this.buildSummaryForLocation(loc, convMeta);
    if (gen === this.cacheGeneration) {
      this.summaryCache.set(cacheKey, {
        membersSig: membersStat.sig,
        boardSig: boardStat.sig,
        anchorSig: anchorStat.sig,
        planSig: planStat.sig,
        convMetaSig,
        transcriptPaths: built.transcriptPaths,
        transcriptSig: built.transcriptSig,
        stuckBucket: built.summary.counts.working > 0 ? Math.floor(this.now() / 60_000) : 0,
        summary: built.summary,
      });
    }
    return built.summary;
  }

  private async buildSummaryForLocation(
    loc: DiscoveredSwarmLocation,
    convMeta: Awaited<ReturnType<ConversationMetadataCache['getConversation']>>,
  ): Promise<{ summary: SwarmSummary; transcriptPaths: string[]; transcriptSig: string }> {
    const [membersPath, boardPath, anchorPath] = await Promise.all([
      resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, 'members.json')),
      resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, 'board.jsonl')),
      resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, 'swarm.json')),
    ]);

    const [membersCached, boardData, anchorCached] = await Promise.all([
      membersPath
        ? this.readCachedJsonFile<RawMembersFile>(membersPath, this.membersCache, (raw) =>
            raw && typeof raw === 'object' ? (raw as RawMembersFile) : {},
          )
        : Promise.resolve(null),
      boardPath
        ? this.readBoardIncremental(boardPath)
        : Promise.resolve({ posts: [], headSeq: 0, channels: new Set(['main']), mtimeMs: 0 }),
      anchorPath
        ? this.readCachedJsonFile<RemoteSwarmAnchor | null>(anchorPath, this.anchorCache, (raw) =>
            parseRemoteAnchor(raw, loc.id),
          )
        : Promise.resolve(null),
    ]);

    const rawMembersMap = membersCached?.data.members ?? {};
    const allPosts = boardData.posts;
    const boardHeadSeq = boardData.headSeq;

    const donePostedByAgent = new Set<string>();
    for (const post of allPosts) {
      if (post.hasDoneMarker) {
        donePostedByAgent.add(post.agent);
      }
    }

    const memberEntries = Object.entries(rawMembersMap);
    const activeTranscriptPaths: string[] = [];
    const transcriptResults = await mapConcurrent(
      memberEntries,
      DEFAULT_SCAN_CONCURRENCY,
      async ([name, raw]) => {
        const convId = typeof raw?.conversation_id === 'string' ? raw.conversation_id : '';
        const tPath = isSafeConversationId(convId)
          ? await resolveSafeConversationChildPath(
              loc.brainDir,
              convId,
              '.system_generated',
              'logs',
              'transcript.jsonl',
            )
          : null;
        if (!tPath) {
          return { name, tPath: null as string | null, analysis: this.emptyTranscriptAnalysis() };
        }
        const analysis = await this.readTranscriptTail(tPath);
        return { name, tPath, analysis };
      },
    );

    const transcriptByMember = new Map<string, TranscriptAnalysis>();
    for (const item of transcriptResults) {
      transcriptByMember.set(item.name, item.analysis);
    }

    const members: SwarmMember[] = [];
    let latestMemberMtimeMs = 0;

    for (const [name, rawEntry] of memberEntries) {
      const raw = rawEntry ?? {};
      const analysis = transcriptByMember.get(name) ?? this.emptyTranscriptAnalysis();
      if (analysis.exists && analysis.mtimeMs > latestMemberMtimeMs) {
        latestMemberMtimeMs = analysis.mtimeMs;
      }
      const statusDetails = this.computeMemberStatusDetails(raw, analysis);
      const convId = typeof raw.conversation_id === 'string' ? raw.conversation_id : '';
      if (statusDetails.status !== 'killed' && isSafeConversationId(convId)) {
        // Track candidate transcript path even if not created yet so initial transcript write invalidates cache
        activeTranscriptPaths.push(
          path.join(loc.realBrainDir, convId, '.system_generated', 'logs', 'transcript.jsonl'),
        );
      }
      const role = typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : 'worker';
      const workspaceMode = parseWorkspaceMode(raw.workspace_mode);
      const rawWorkspacePath =
        typeof raw.workspace === 'string' && raw.workspace.trim() ? raw.workspace.trim() : null;
      const workspacePath = rawWorkspacePath ? normalizeFsPath(rawWorkspacePath) : null;
      const phase = typeof raw.phase === 'string' && raw.phase.trim() ? raw.phase.trim() : 'RUNNING';
      const killed = Boolean(raw.killed) || phase.toUpperCase() === 'KILLED';

      members.push({
        name,
        conversationId: convId,
        role,
        addedBy: null,
        parent: null,
        children: [],
        model: 'unknown',
        desiredModel: null,
        appliedModel: null,
        workspaceMode,
        workspacePath,
        rawWorkspacePath,
        phase,
        desiredState:
          typeof raw.desired_state === 'string' && raw.desired_state.trim()
            ? raw.desired_state.trim()
            : null,
        wakeMode:
          typeof raw.wake_mode === 'string' && raw.wake_mode.trim() ? raw.wake_mode.trim() : null,
        waitSince: 0,
        lastReadSeq: 0,
        lastNudgedSeq: 0,
        killed,
        channels: ['main'],
        status: statusDetails.status,
        statusConfidence: statusDetails.statusConfidence,
        canResumeSafely: statusDetails.canResumeSafely,
        steps: analysis.steps,
        postCount: 0,
        unreadCount: 0,
        lastPostSeq: null,
        lastPostTime: null,
        activity:
          statusDetails.status === 'killed' || statusDetails.status === 'stopped'
            ? null
            : analysis.activity,
        donePosted: donePostedByAgent.has(name),
        failure: statusDetails.status === 'killed' ? null : analysis.failure,
        transcriptMtimeMs: analysis.exists ? analysis.mtimeMs : null,
        lastStepAt: analysis.lastStepAt,
      });
    }

    const counts: SwarmCounts = {
      total: members.length,
      alive: 0,
      working: 0,
      waiting: 0,
      stopped: 0,
      killed: 0,
      done: 0,
      failed: 0,
    };
    for (const m of members) {
      if (m.status === 'working') {
        counts.working += 1;
        counts.alive += 1;
      } else if (m.status === 'waiting') {
        counts.waiting += 1;
        counts.alive += 1;
      } else if (m.status === 'stopped') {
        counts.stopped += 1;
      } else {
        counts.killed += 1;
      }
      if (m.donePosted) counts.done += 1;
      if (m.failure) counts.failed += 1;
    }

    const systemAttention = this.computeSystemAttention(members, allPosts);
    const coordinator =
      members.find((m) => m.role === 'coordinator' || m.name === 'coordinator') ?? null;
    const coordinatorDone = coordinator?.donePosted ?? false;
    const active = counts.working > 0 || (counts.waiting > 0 && !coordinatorDone);

    const workspacePaths: string[] = [];
    const seenWp = new Set<string>();
    const addWp = (wp: string): void => {
      const norm = normalizeFsPath(wp);
      if (!norm) return;
      const key = pathCompareKey(norm);
      if (!seenWp.has(key)) {
        seenWp.add(key);
        workspacePaths.push(norm);
      }
    };
    if (convMeta) {
      for (const wp of convMeta.workspacePaths) addWp(wp);
    }
    if (workspacePaths.length === 0) {
      for (const m of members) {
        if (m.workspaceMode === 'inherit' && m.workspacePath) {
          addWp(m.workspacePath);
        }
      }
    }

    let title = sanitizeText(membersCached?.data.title, 200);
    if (!title) {
      // Only read plan.json if members.json has no title
      const planPath = await resolveContainedRealPath(
        loc.realSwarmDir,
        path.join(loc.realSwarmDir, 'plan.json'),
      );
      const planCached = planPath
        ? await this.readCachedJsonFile<SwarmPlan | null>(planPath, this.planCache, sanitizePlan)
        : null;
      title =
        planCached?.data?.goal.title ||
        sanitizeText(convMeta?.title, 200) ||
        loc.coordinatorConversationId.slice(0, 8);
    }

    const lastPostTimeMs =
      allPosts.length > 0 ? parseTimeMs(allPosts[allPosts.length - 1].time) : 0;
    const updatedAtMs = Math.max(
      membersCached?.mtimeMs ?? 0,
      boardData.mtimeMs,
      latestMemberMtimeMs,
      convMeta?.updatedAtMs ?? 0,
      lastPostTimeMs,
    );
    const updatedAt =
      updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : new Date(0).toISOString();

    activeTranscriptPaths.sort((a, b) => a.localeCompare(b));
    const transcriptSig = active ? await this.statPathListSig(activeTranscriptPaths) : '';

    return {
      summary: {
        id: loc.id,
        swarmDir: loc.swarmDir,
        appDir: loc.appDir,
        coordinatorConversationId: loc.coordinatorConversationId,
        title,
        workspacePaths,
        updatedAt,
        updatedAtMs,
        headSeq: boardHeadSeq,
        active,
        counts,
        hasAttention: systemAttention.length > 0,
        highestAttentionSeverity: highestSeverity(systemAttention),
        remote: anchorCached?.data ?? null,
      },
      transcriptPaths: activeTranscriptPaths,
      transcriptSig,
    };
  }

  private async buildSnapshotForLocation(
    loc: DiscoveredSwarmLocation,
    options?: GetSnapshotOptions,
  ): Promise<SwarmSnapshot> {
    const [membersPath, boardPath, planPath, anchorPath] = await Promise.all([
      resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, 'members.json')),
      resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, 'board.jsonl')),
      resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, 'plan.json')),
      resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, 'swarm.json')),
    ]);

    const [membersCached, boardData, planCached, anchorCached, convMeta] = await Promise.all([
      membersPath
        ? this.readCachedJsonFile<RawMembersFile>(membersPath, this.membersCache, (raw) =>
            raw && typeof raw === 'object' ? (raw as RawMembersFile) : {},
          )
        : Promise.resolve(null),
      boardPath
        ? this.readBoardIncremental(boardPath)
        : Promise.resolve({ posts: [], headSeq: 0, channels: new Set(['main']), mtimeMs: 0 }),
      planPath
        ? this.readCachedJsonFile<SwarmPlan | null>(planPath, this.planCache, sanitizePlan)
        : Promise.resolve(null),
      anchorPath
        ? this.readCachedJsonFile<RemoteSwarmAnchor | null>(anchorPath, this.anchorCache, (raw) =>
            parseRemoteAnchor(raw, loc.id),
          )
        : Promise.resolve(null),
      this.metadataCache.getConversation(loc.appDir, loc.coordinatorConversationId),
    ]);

    const rawMembersMap = membersCached?.data.members ?? {};
    const allPosts = boardData.posts;
    const boardHeadSeq = boardData.headSeq;

    // Aggregate per-member board statistics
    const postCountByAgent = new Map<string, number>();
    const lastPostByAgent = new Map<string, BoardPost>();
    const donePostedByAgent = new Set<string>();

    for (const post of allPosts) {
      postCountByAgent.set(post.agent, (postCountByAgent.get(post.agent) ?? 0) + 1);
      lastPostByAgent.set(post.agent, post);
      if (post.hasDoneMarker) {
        donePostedByAgent.add(post.agent);
      }
    }

    // Read transcripts for all roster members concurrently (with realpath containment)
    const memberEntries = Object.entries(rawMembersMap);
    const transcriptResults = await mapConcurrent(
      memberEntries,
      DEFAULT_SCAN_CONCURRENCY,
      async ([name, raw]) => {
        const convId = typeof raw?.conversation_id === 'string' ? raw.conversation_id : '';
        if (!isSafeConversationId(convId)) {
          return { name, analysis: this.emptyTranscriptAnalysis() };
        }
        const tPath = await resolveSafeConversationChildPath(
          loc.brainDir,
          convId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        if (!tPath) {
          return { name, analysis: this.emptyTranscriptAnalysis() };
        }
        const analysis = await this.readTranscriptTail(tPath);
        return { name, analysis };
      },
    );

    const transcriptByMember = new Map<string, TranscriptAnalysis>();
    for (const item of transcriptResults) {
      transcriptByMember.set(item.name, item.analysis);
    }

    const rosterSet = new Set<string>(memberEntries.map(([name]) => name));
    const channelsSet = new Set<string>(boardData.channels);
    channelsSet.add('main');

    const membersByName = new Map<string, SwarmMember>();
    let latestMemberMtimeMs = 0;

    for (const [name, rawEntry] of memberEntries) {
      const raw = rawEntry ?? {};
      const analysis = transcriptByMember.get(name) ?? this.emptyTranscriptAnalysis();
      if (analysis.exists && analysis.mtimeMs > latestMemberMtimeMs) {
        latestMemberMtimeMs = analysis.mtimeMs;
      }

      const convId = typeof raw.conversation_id === 'string' ? raw.conversation_id : '';
      const role = typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : 'worker';
      const addedBy =
        typeof raw.added_by === 'string' && raw.added_by.trim() ? raw.added_by.trim() : null;
      const model =
        (typeof raw.applied_model === 'string' && raw.applied_model.trim()) ||
        (typeof raw.model === 'string' && raw.model.trim()) ||
        (typeof raw.desired_model === 'string' && raw.desired_model.trim()) ||
        'unknown';
      const desiredModel =
        typeof raw.desired_model === 'string' && raw.desired_model.trim()
          ? raw.desired_model.trim()
          : null;
      const appliedModel =
        typeof raw.applied_model === 'string' && raw.applied_model.trim()
          ? raw.applied_model.trim()
          : null;
      const workspaceMode = parseWorkspaceMode(raw.workspace_mode);
      const rawWorkspacePath =
        typeof raw.workspace === 'string' && raw.workspace.trim() ? raw.workspace.trim() : null;
      const workspacePath = rawWorkspacePath ? normalizeFsPath(rawWorkspacePath) : null;

      const phase = typeof raw.phase === 'string' && raw.phase.trim() ? raw.phase.trim() : 'RUNNING';
      const desiredState =
        typeof raw.desired_state === 'string' && raw.desired_state.trim()
          ? raw.desired_state.trim()
          : null;
      const wakeMode =
        typeof raw.wake_mode === 'string' && raw.wake_mode.trim() ? raw.wake_mode.trim() : null;
      const waitSince =
        typeof raw.wait_since === 'number' && Number.isFinite(raw.wait_since) ? raw.wait_since : 0;
      const lastReadSeq =
        typeof raw.last_read_seq === 'number' && Number.isFinite(raw.last_read_seq)
          ? raw.last_read_seq
          : 0;
      const lastNudgedSeq =
        typeof raw.last_nudged_seq === 'number' && Number.isFinite(raw.last_nudged_seq)
          ? raw.last_nudged_seq
          : 0;
      const killed = Boolean(raw.killed) || phase.toUpperCase() === 'KILLED';

      const memberChannels: string[] = [];
      if (Array.isArray(raw.channels)) {
        for (const ch of raw.channels) {
          if (typeof ch === 'string' && ch.trim()) {
            const clean = ch.trim().replace(/^#/, '');
            if (!memberChannels.includes(clean)) memberChannels.push(clean);
            channelsSet.add(clean);
          }
        }
      }
      if (memberChannels.length === 0) {
        memberChannels.push('main');
      }

      const statusDetails = this.computeMemberStatusDetails(raw, analysis);
      const status = statusDetails.status;
      const lastPost = lastPostByAgent.get(name) ?? null;
      const unreadCount =
        status === 'killed' ? 0 : Math.max(0, boardHeadSeq - Math.max(lastReadSeq, lastPost?.seq ?? 0));

      membersByName.set(name, {
        name,
        conversationId: convId,
        role,
        addedBy,
        parent: null,
        children: [],
        model,
        desiredModel,
        appliedModel,
        workspaceMode,
        workspacePath,
        rawWorkspacePath,
        phase,
        desiredState,
        wakeMode,
        waitSince,
        lastReadSeq,
        lastNudgedSeq,
        killed,
        channels: memberChannels,
        status,
        statusConfidence: statusDetails.statusConfidence,
        canResumeSafely: statusDetails.canResumeSafely,
        steps: analysis.steps,
        postCount: postCountByAgent.get(name) ?? 0,
        unreadCount,
        lastPostSeq: lastPost?.seq ?? null,
        lastPostTime: lastPost?.time ?? null,
        activity: status === 'killed' || status === 'stopped' ? null : analysis.activity,
        donePosted: donePostedByAgent.has(name),
        failure: status === 'killed' ? null : analysis.failure,
        transcriptMtimeMs: analysis.exists ? analysis.mtimeMs : null,
        lastStepAt: analysis.lastStepAt,
      });
    }

    // Build cycle-safe added_by hierarchy
    const hierarchyRoots = this.wireMemberHierarchy(membersByName);

    // Deterministic member order: coordinator first, then alphabetical
    const memberOrder = Array.from(membersByName.keys()).sort((a, b) => {
      const ma = membersByName.get(a)!;
      const mb = membersByName.get(b)!;
      if (ma.role === 'coordinator' && mb.role !== 'coordinator') return -1;
      if (mb.role === 'coordinator' && ma.role !== 'coordinator') return 1;
      return a.localeCompare(b);
    });
    const members = memberOrder.map((name) => membersByName.get(name)!);

    // Compute @mention directed edges
    const mentionEdges = this.computeMentionEdges(allPosts, rosterSet);

    // Load Narrator view.json & view.html (primary swarm dir + narratorConv fallback)
    const narratorMember =
      members.find((m) => m.name.toLowerCase() === 'narrator' || m.role.toLowerCase() === 'narrator') ??
      null;
    const narrator = await this.readNarratorData(
      loc,
      narratorMember,
      rosterSet,
      boardHeadSeq,
    );

    // Compute counts
    const counts: SwarmCounts = {
      total: members.length,
      alive: 0,
      working: 0,
      waiting: 0,
      stopped: 0,
      killed: 0,
      done: 0,
      failed: 0,
    };
    for (const m of members) {
      if (m.status === 'working') {
        counts.working += 1;
        counts.alive += 1;
      } else if (m.status === 'waiting') {
        counts.waiting += 1;
        counts.alive += 1;
      } else if (m.status === 'stopped') {
        counts.stopped += 1;
      } else {
        counts.killed += 1;
      }
      if (m.donePosted) counts.done += 1;
      if (m.failure) counts.failed += 1;
    }

    // Compute systemAttention
    const systemAttention = this.computeSystemAttention(members, allPosts);

    const coordinator =
      members.find((m) => m.role === 'coordinator' || m.name === 'coordinator') ?? null;
    const coordinatorDone = coordinator?.donePosted ?? false;
    const active =
      counts.working > 0 || (counts.waiting > 0 && !coordinatorDone);

    // Resolve workspace paths
    const workspacePaths: string[] = [];
    const seenWp = new Set<string>();
    const addWp = (wp: string): void => {
      const norm = normalizeFsPath(wp);
      if (!norm) return;
      const key = pathCompareKey(norm);
      if (!seenWp.has(key)) {
        seenWp.add(key);
        workspacePaths.push(norm);
      }
    };
    if (convMeta) {
      for (const wp of convMeta.workspacePaths) addWp(wp);
    }
    if (workspacePaths.length === 0) {
      for (const m of members) {
        if (m.workspaceMode === 'inherit' && m.workspacePath) {
          addWp(m.workspacePath);
        }
      }
    }

    const plan = planCached?.data ?? null;
    const title =
      sanitizeText(membersCached?.data.title, 200) ||
      plan?.goal.title ||
      sanitizeText(convMeta?.title, 200) ||
      loc.coordinatorConversationId.slice(0, 8);

    const lastPostTimeMs =
      allPosts.length > 0 ? parseTimeMs(allPosts[allPosts.length - 1].time) : 0;
    const updatedAtMs = Math.max(
      membersCached?.mtimeMs ?? 0,
      boardData.mtimeMs,
      latestMemberMtimeMs,
      convMeta?.updatedAtMs ?? 0,
      lastPostTimeMs,
    );
    const updatedAt = updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : new Date(0).toISOString();

    const summary: SwarmSummary = {
      id: loc.id,
      swarmDir: loc.swarmDir,
      appDir: loc.appDir,
      coordinatorConversationId: loc.coordinatorConversationId,
      title,
      workspacePaths,
      updatedAt,
      updatedAtMs,
      headSeq: boardHeadSeq,
      active,
      counts,
      hasAttention: systemAttention.length > 0,
      highestAttentionSeverity: highestSeverity(systemAttention),
      remote: anchorCached?.data ?? null,
    };

    // Filter & paginate board posts (default tailMessages=200, maxBytes=180_000 UTF-8)
    let channelFiltered = allPosts;
    if (options?.channel && options.channel.trim() && options.channel !== 'all') {
      const targetChannel = options.channel.trim().replace(/^#/, '');
      channelFiltered = allPosts.filter((p) => p.channel === targetChannel);
    }
    const totalMessages = channelFiltered.length;

    let seqFiltered = channelFiltered;
    if (typeof options?.sinceSeq === 'number' && Number.isFinite(options.sinceSeq)) {
      const since = options.sinceSeq;
      seqFiltered = seqFiltered.filter((p) => p.seq > since);
    }
    if (typeof options?.beforeSeq === 'number' && Number.isFinite(options.beforeSeq)) {
      const before = options.beforeSeq;
      seqFiltered = seqFiltered.filter((p) => p.seq < before);
    }

    const effectiveTail =
      options?.tailMessages !== undefined ? options.tailMessages : this.defaultTailMessages;
    let selectedPosts: BoardPost[];
    if (typeof effectiveTail === 'number' && Number.isFinite(effectiveTail)) {
      if (effectiveTail <= 0) {
        selectedPosts = [];
      } else if (seqFiltered.length > effectiveTail) {
        selectedPosts = seqFiltered.slice(-Math.floor(effectiveTail));
      } else {
        selectedPosts = seqFiltered;
      }
    } else {
      selectedPosts = seqFiltered;
    }

    const channels = Array.from(channelsSet).sort((a, b) => {
      if (a === 'main') return -1;
      if (b === 'main') return 1;
      return a.localeCompare(b);
    });

    const effectiveMaxBytes =
      options?.maxBytes !== undefined ? options.maxBytes : this.defaultMaxSnapshotBytes;

    const snapshot: SwarmSnapshot = {
      summary,
      members,
      memberOrder,
      hierarchyRoots,
      boardHeadSeq,
      posts: [],
      totalPosts: allPosts.length,
      totalMessages,
      hasOlderMessages: false,
      channels,
      mentionEdges,
      plan,
      narrator: { ...narrator },
      systemAttention,
      scannedAt: new Date(this.now()).toISOString(),
    };

    const computeHasOlder = (posts: readonly BoardPost[]): boolean => {
      if (posts.length > 0) {
        const oldestSeq = posts[0].seq;
        return channelFiltered.some((p) => p.seq < oldestSeq);
      }
      if (typeof options?.beforeSeq === 'number' && Number.isFinite(options.beforeSeq)) {
        return channelFiltered.some((p) => p.seq < options.beforeSeq!);
      }
      if (typeof options?.sinceSeq === 'number' && Number.isFinite(options.sinceSeq)) {
        return channelFiltered.some((p) => p.seq <= options.sinceSeq!);
      }
      return channelFiltered.length > 0;
    };

    if (
      typeof effectiveMaxBytes === 'number' &&
      Number.isFinite(effectiveMaxBytes) &&
      effectiveMaxBytes > 0
    ) {
      // Measure baseline snapshot without posts (assume `hasOlderMessages: true` for conservative byte reserve)
      snapshot.hasOlderMessages = true;
      let baseBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');

      // If narrator HTML alone pushes snapshot over maxBytes, drop HTML before dropping all posts
      if (baseBytes > effectiveMaxBytes && snapshot.narrator.html !== null) {
        snapshot.narrator = {
          ...snapshot.narrator,
          html: null,
          htmlTruncated: true,
        };
        baseBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
      }

      const remainingForPosts = effectiveMaxBytes - baseBytes;
      const keptReversed: BoardPost[] = [];
      let usedBytes = 0;

      if (remainingForPosts > 0 && selectedPosts.length > 0) {
        for (let i = selectedPosts.length - 1; i >= 0; i -= 1) {
          const post = selectedPosts[i];
          const sepBytes = keptReversed.length > 0 ? 1 : 0;
          const postBytes = Buffer.byteLength(JSON.stringify(post), 'utf8') + sepBytes;
          if (usedBytes + postBytes <= remainingForPosts) {
            keptReversed.push(post);
            usedBytes += postBytes;
          } else {
            // If even the single newest post overflows the budget, trim its text on code-point boundaries
            if (keptReversed.length === 0 && remainingForPosts >= 256) {
              const shellPost: BoardPost = { ...post, text: '' };
              const shellBytes = Buffer.byteLength(JSON.stringify(shellPost), 'utf8');
              const textBudget = remainingForPosts - shellBytes - 16;
              if (textBudget > 32) {
                let lo = 0;
                let hi = post.text.length;
                let bestText = '';
                while (lo <= hi) {
                  const mid = (lo + hi) >> 1;
                  const candidate = mid === 0 ? '' : truncateCodePointSafe(post.text, mid);
                  const candidateBytes = Buffer.byteLength(
                    JSON.stringify({ ...post, text: candidate }),
                    'utf8',
                  );
                  if (candidateBytes <= remainingForPosts) {
                    bestText = candidate;
                    lo = mid + 1;
                  } else {
                    hi = mid - 1;
                  }
                }
                if (bestText) {
                  keptReversed.push({ ...post, text: bestText });
                }
              }
            }
            break;
          }
        }
      }

      keptReversed.reverse();
      snapshot.posts = keptReversed;
      snapshot.hasOlderMessages = computeHasOlder(snapshot.posts);

      // Final exact byte verification
      while (
        snapshot.posts.length > 0 &&
        Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > effectiveMaxBytes
      ) {
        snapshot.posts.shift();
        snapshot.hasOlderMessages = computeHasOlder(snapshot.posts);
      }
    } else {
      snapshot.posts = selectedPosts;
      snapshot.hasOlderMessages = computeHasOlder(snapshot.posts);
    }

    return snapshot;
  }

  private computeMemberStatusDetails(
    raw: RawMemberEntry,
    analysis: TranscriptAnalysis,
  ): MemberStatusDetails {
    const phaseRaw = typeof raw.phase === 'string' && raw.phase.trim() ? raw.phase.trim() : 'RUNNING';
    const phaseUpper = phaseRaw.toUpperCase();
    const desiredUpper =
      typeof raw.desired_state === 'string' ? raw.desired_state.trim().toUpperCase() : '';
    const wakeLower = typeof raw.wake_mode === 'string' ? raw.wake_mode.trim().toLowerCase() : '';

    if (raw.killed || phaseUpper === 'KILLED') {
      return { status: 'killed', statusConfidence: 'confirmed', canResumeSafely: false };
    }

    // LS-confirmed STOPPED phase (separate from requested `desired_state === 'STOPPED'`)
    if (phaseUpper === 'STOPPED') {
      if (desiredUpper === 'RUNNING') {
        return { status: 'stopped', statusConfidence: 'inferred', canResumeSafely: false };
      }
      return { status: 'stopped', statusConfidence: 'confirmed', canResumeSafely: true };
    }

    // NEVER let requested `desired_state === 'STOPPED'` override live `phase === 'RUNNING'`!
    if (phaseUpper === 'RUNNING' && desiredUpper === 'STOPPED') {
      const confidence: StatusConfidence =
        analysis.exists && analysis.conclusive && analysis.statusFromTranscript === 'working'
          ? 'confirmed'
          : 'inferred';
      return { status: 'working', statusConfidence: confidence, canResumeSafely: false };
    }

    // Conclusive transcript analysis (exists, no unparseable/oversized final line, definite state)
    if (analysis.exists && analysis.conclusive && analysis.statusFromTranscript) {
      const status = analysis.statusFromTranscript;
      const canResumeSafely =
        phaseUpper !== 'RUNNING' && status === 'waiting' && desiredUpper !== 'RUNNING';
      return { status, statusConfidence: 'confirmed', canResumeSafely };
    }

    // Missing, unreadable, oversized, or inconclusive transcript -> statusConfidence: 'unknown', NEVER safe to resume!
    if (analysis.unparseableTail) {
      return { status: 'working', statusConfidence: 'unknown', canResumeSafely: false };
    }

    if (wakeLower === 'mentions' || wakeLower === 'all' || wakeLower === 'waiting') {
      return { status: 'waiting', statusConfidence: 'unknown', canResumeSafely: false };
    }

    return { status: 'working', statusConfidence: 'unknown', canResumeSafely: false };
  }

  private wireMemberHierarchy(membersByName: Map<string, SwarmMember>): string[] {
    const coordinatorName =
      Array.from(membersByName.values()).find(
        (m) => m.role === 'coordinator' || m.name === 'coordinator',
      )?.name ?? null;

    // Assign tentative parent
    for (const member of membersByName.values()) {
      if (member.addedBy && membersByName.has(member.addedBy) && member.addedBy !== member.name) {
        member.parent = member.addedBy;
      } else if (coordinatorName && member.name !== coordinatorName) {
        member.parent = coordinatorName;
      } else {
        member.parent = null;
      }
    }

    // Break any cycle in parent pointers
    for (const member of membersByName.values()) {
      const visited = new Set<string>([member.name]);
      let cur = member.parent;
      while (cur) {
        if (visited.has(cur)) {
          member.parent = coordinatorName && member.name !== coordinatorName ? coordinatorName : null;
          if (member.parent === member.name) member.parent = null;
          break;
        }
        visited.add(cur);
        cur = membersByName.get(cur)?.parent ?? null;
      }
    }

    const roots: string[] = [];
    for (const member of membersByName.values()) {
      if (member.parent && membersByName.has(member.parent)) {
        membersByName.get(member.parent)!.children.push(member.name);
      } else {
        roots.push(member.name);
      }
    }

    for (const member of membersByName.values()) {
      member.children.sort((a, b) => a.localeCompare(b));
    }
    roots.sort((a, b) => {
      if (a === coordinatorName) return -1;
      if (b === coordinatorName) return 1;
      return a.localeCompare(b);
    });

    return roots;
  }

  private computeMentionEdges(
    posts: readonly BoardPost[],
    rosterSet: ReadonlySet<string>,
  ): MentionEdge[] {
    const edgeMap = new Map<string, MentionEdge>();

    const bump = (from: string, to: string, isAll: boolean): void => {
      if (!from || !to || from === to) return;
      const key = `${from}\u0000${to}`;
      let edge = edgeMap.get(key);
      if (!edge) {
        edge = { from, to, count: 0, direct: 0, viaAll: 0 };
        edgeMap.set(key, edge);
      }
      edge.count += 1;
      if (isAll) edge.viaAll += 1;
      else edge.direct += 1;
    };

    const rosterList = Array.from(rosterSet);

    for (const post of posts) {
      const directSet = new Set<string>();
      for (const target of post.mentions) {
        if (rosterSet.has(target) && target !== post.agent) {
          directSet.add(target);
          bump(post.agent, target, false);
        }
      }
      if (post.mentionsAll) {
        for (const target of rosterList) {
          if (target !== post.agent && !directSet.has(target)) {
            bump(post.agent, target, true);
          }
        }
      }
    }

    return Array.from(edgeMap.values()).sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      const fromCmp = a.from.localeCompare(b.from);
      if (fromCmp !== 0) return fromCmp;
      return a.to.localeCompare(b.to);
    });
  }

  private computeSystemAttention(
    members: readonly SwarmMember[],
    posts: readonly BoardPost[],
  ): SystemAttentionItem[] {
    const items: SystemAttentionItem[] = [];
    const nowMs = this.now();

    for (const m of members) {
      if (m.status === 'killed' || m.status === 'stopped') continue;

      if (m.failure?.kind === 'quota') {
        items.push({
          id: `quota:${m.name}:${m.failure.stepIndex ?? 0}`,
          kind: 'quota',
          severity: 'critical',
          title: `Quota exhausted (429) on ${m.name}`,
          detail: m.failure.summary,
          memberName: m.name,
          suggestedAction: 'switch-model',
        });
      } else if (m.failure?.kind === 'error') {
        items.push({
          id: `error:${m.name}:${m.failure.stepIndex ?? 0}`,
          kind: 'error',
          severity: 'critical',
          title: `Error on ${m.name}`,
          detail: m.failure.summary,
          memberName: m.name,
          suggestedAction: 'inspect',
        });
      }

      if (m.status === 'working' && m.transcriptMtimeMs !== null) {
        const idleMs = nowMs - m.transcriptMtimeMs;
        if (idleMs > this.stuckThresholdMs) {
          const mins = Math.floor(idleMs / 60000);
          items.push({
            id: `stuck:${m.name}`,
            kind: 'stuck',
            severity: 'warning',
            title: `${m.name} appears stuck (${mins}m without transcript progress)`,
            detail: m.activity
              ? `Last activity: ${m.activity}`
              : 'Member is marked working with no recent transcript updates.',
            memberName: m.name,
            sinceMs: m.transcriptMtimeMs,
            suggestedAction: 'inspect',
          });
        }
      }
    }

    // Check explicit [stall] post on board
    let latestStallPost: BoardPost | null = null;
    for (let i = posts.length - 1; i >= 0; i -= 1) {
      if (posts[i].hasStallMarker) {
        latestStallPost = posts[i];
        break;
      }
    }

    const coordinator =
      members.find((m) => m.role === 'coordinator' || m.name === 'coordinator') ?? null;
    const coordinatorDone = coordinator?.donePosted ?? false;

    let stallEmitted = false;
    if (latestStallPost && !coordinatorDone) {
      const hasProgressAfterStall = posts.some(
        (p) =>
          p.seq > latestStallPost!.seq &&
          !p.hasStallMarker &&
          p.agent.toLowerCase() !== 'monitor',
      );
      if (!hasProgressAfterStall) {
        items.push({
          id: `stall:board:${latestStallPost.seq}`,
          kind: 'stall',
          severity: 'warning',
          title: `Swarm stall reported by ${latestStallPost.agent} (#${latestStallPost.seq})`,
          detail: sanitizeText(latestStallPost.text, 240),
          memberName: latestStallPost.mentions[0] ?? latestStallPost.agent,
          seq: latestStallPost.seq,
          suggestedAction: 'nudge',
        });
        stallEmitted = true;
      }
    }

    // Implicit deadlock stall: all alive non-role task workers waiting while coordinator idle and no coordinator [done]
    if (!stallEmitted && coordinator && coordinator.status === 'waiting' && !coordinatorDone) {
      const aliveTaskWorkers = members.filter(
        (m) => !isNonTaskRoleMember(m) && (m.status === 'working' || m.status === 'waiting'),
      );
      if (aliveTaskWorkers.length > 0 && aliveTaskWorkers.every((m) => m.status === 'waiting')) {
        items.push({
          id: `stall:idle:${posts.length > 0 ? posts[posts.length - 1].seq : 0}`,
          kind: 'stall',
          severity: 'warning',
          title: 'Swarm stalled: coordinator and all task workers are waiting',
          detail: `${aliveTaskWorkers.length} task worker(s) waiting while coordinator is idle without [done].`,
          memberName: coordinator.name,
          seq: posts.length > 0 ? posts[posts.length - 1].seq : undefined,
          suggestedAction: 'nudge',
        });
      }
    }

    return items;
  }

  private async readBoardIncremental(
    boardPath: string,
  ): Promise<{ posts: BoardPost[]; headSeq: number; channels: Set<string>; mtimeMs: number }> {
    return this.withFileLock(boardPath, async () => {
      const gen = this.cacheGeneration;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(boardPath);
      } catch {
        this.boardCache.delete(boardPath);
        return { posts: [], headSeq: 0, channels: new Set(['main']), mtimeMs: 0 };
      }

      let entry = this.boardCache.get(boardPath);

      // Exact cache hit: unchanged mtime, size, and inode
      const sameInode = !entry || stat.ino === 0 || entry.ino === 0 || entry.ino === stat.ino;
      if (entry && sameInode && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) {
        return this.materializeBoardResult(entry);
      }

      const freshEntry = (): BoardCacheEntry => ({
        offset: 0,
        tailFingerprint: Buffer.alloc(0),
        mtimeMs: 0,
        size: 0,
        ino: stat.ino,
        posts: [],
        pendingTrailingPost: null,
        channels: new Set(['main']),
        lastSeq: 0,
      });

      // Detect inode replacement, truncation/shrink (including pending trailing line),
      // or in-place rewrite to the same size with a newer mtime -> reset to byte 0
      let isFullRead = false;
      if (
        !entry ||
        !sameInode ||
        stat.size < entry.size ||
        (stat.size === entry.size && stat.mtimeMs !== entry.mtimeMs)
      ) {
        entry = freshEntry();
        isFullRead = true;
      }

      const bytesToRead = stat.size - entry.offset;
      if (bytesToRead <= 0) {
        entry.mtimeMs = stat.mtimeMs;
        entry.size = stat.size;
        entry.ino = stat.ino;
        if (gen === this.cacheGeneration) {
          this.boardCache.set(boardPath, entry);
        }
        return this.materializeBoardResult(entry);
      }

      let needsFullReload = false;
      let observedEndSize = entry.offset;
      if (!isFullRead && entry.offset > 0 && entry.tailFingerprint.length > 0) {
        const fpLen = Math.min(entry.tailFingerprint.length, entry.offset);
        const readStart = entry.offset - fpLen;
        const expectedLen = stat.size - readStart;
        const combined = await this.readByteRange(boardPath, readStart, expectedLen);
        const expectedFp = entry.tailFingerprint.subarray(entry.tailFingerprint.length - fpLen);
        const prefixMatches =
          combined.length >= fpLen && combined.subarray(0, fpLen).equals(expectedFp);
        if (!prefixMatches) {
          needsFullReload = true;
        } else {
          const appended = combined.subarray(fpLen);
          observedEndSize = entry.offset + appended.length;
          needsFullReload = this.ingestBoardBuffer(entry, appended, false);
        }
      } else {
        const chunk = await this.readByteRange(boardPath, entry.offset, bytesToRead);
        observedEndSize = entry.offset + chunk.length;
        needsFullReload = this.ingestBoardBuffer(entry, chunk, isFullRead || entry.offset === 0);
      }

      if (needsFullReload) {
        // File was rewritten or had a seq regression during incremental append -> full re-read from byte 0
        entry = freshEntry();
        const fullBuf = await this.readByteRange(boardPath, 0, stat.size);
        observedEndSize = fullBuf.length;
        this.ingestBoardBuffer(entry, fullBuf, true);
      }

      // Commit only actually observed bytes (if file shrank concurrently during read, invalidate mtime so next poll re-stats)
      if (observedEndSize < stat.size) {
        entry.mtimeMs = 0;
        entry.size = observedEndSize;
      } else {
        entry.mtimeMs = stat.mtimeMs;
        entry.size = observedEndSize;
      }
      entry.ino = stat.ino;
      if (gen === this.cacheGeneration) {
        this.boardCache.set(boardPath, entry);
      }
      return this.materializeBoardResult(entry);
    });
  }

  private upsertBoardPost(entry: BoardCacheEntry, post: BoardPost): void {
    // Fast-path check for adjacent duplicate seq (e.g. 1, 1, 2)
    let dupIdx = -1;
    for (let i = entry.posts.length - 1; i >= 0; i -= 1) {
      if (entry.posts[i].seq === post.seq) {
        dupIdx = i;
        break;
      }
    }
    if (dupIdx >= 0) {
      entry.posts[dupIdx] = post;
    } else {
      entry.posts.push(post);
    }
    if (post.seq > entry.lastSeq) {
      entry.lastSeq = post.seq;
    }
    entry.channels.add(post.channel);
    for (const ch of post.mentionedChannels) entry.channels.add(ch);
  }

  private ingestBoardBuffer(entry: BoardCacheEntry, chunk: Buffer, isFullRead: boolean): boolean {
    let pos = 0;
    let newlineIdx = chunk.indexOf(0x0a, pos);

    while (newlineIdx !== -1) {
      const lineStr = chunk.subarray(pos, newlineIdx).toString('utf8').trim();
      const lineBytes = newlineIdx - pos + 1;

      if (lineStr) {
        try {
          const parsed = JSON.parse(lineStr) as unknown;
          const post = parseBoardPostRecord(parsed);
          if (post) {
            if (!isFullRead && post.seq < entry.lastSeq && entry.posts.length > 0) {
              // True seq regression on incremental append: trigger full reload before advancing offset
              return true;
            }
            this.upsertBoardPost(entry, post);
          }
        } catch {
          // Skip malformed complete line safely
        }
      }

      entry.offset += lineBytes;
      pos = newlineIdx + 1;
      newlineIdx = chunk.indexOf(0x0a, pos);
    }

    if (pos > 0) {
      const consumed = chunk.subarray(0, pos);
      if (consumed.length >= BOARD_TAIL_FINGERPRINT_BYTES) {
        entry.tailFingerprint = Buffer.from(
          consumed.subarray(consumed.length - BOARD_TAIL_FINGERPRINT_BYTES),
        );
      } else {
        const merged = Buffer.concat([entry.tailFingerprint, consumed]);
        const start = Math.max(0, merged.length - BOARD_TAIL_FINGERPRINT_BYTES);
        entry.tailFingerprint = Buffer.from(merged.subarray(start));
      }
    }

    // Handle trailing bytes without '\n' (either final non-newline JSON line or mid-write partial line).
    // Note: entry.offset intentionally remains at the last '\n' so subsequent appends re-read & commit cleanly!
    entry.pendingTrailingPost = null;
    if (pos < chunk.length) {
      const trailingStr = chunk.subarray(pos).toString('utf8').trim();
      if (trailingStr) {
        try {
          const parsed = JSON.parse(trailingStr) as unknown;
          const post = parseBoardPostRecord(parsed);
          if (post) {
            if (!isFullRead && post.seq < entry.lastSeq && entry.posts.length > 0) {
              return true;
            }
            entry.pendingTrailingPost = post;
          }
        } catch {
          // Incomplete mid-write JSON line; leave offset at last newline for next poll
        }
      }
    }

    return false;
  }

  private materializeBoardResult(entry: BoardCacheEntry): {
    posts: BoardPost[];
    headSeq: number;
    channels: Set<string>;
    mtimeMs: number;
  } {
    const posts = [...entry.posts];
    const channels = new Set(entry.channels);
    let headSeq = entry.lastSeq;

    if (entry.pendingTrailingPost) {
      const pending = entry.pendingTrailingPost;
      let dupIdx = -1;
      for (let i = posts.length - 1; i >= 0; i -= 1) {
        if (posts[i].seq === pending.seq) {
          dupIdx = i;
          break;
        }
      }
      if (dupIdx >= 0) {
        posts[dupIdx] = pending;
      } else {
        posts.push(pending);
      }
      channels.add(pending.channel);
      for (const ch of pending.mentionedChannels) channels.add(ch);
      headSeq = Math.max(headSeq, pending.seq);
    }

    return {
      posts,
      headSeq,
      channels,
      mtimeMs: entry.mtimeMs,
    };
  }

  private async readTranscriptTail(transcriptPath: string): Promise<TranscriptAnalysis> {
    return this.withFileLock(transcriptPath, async () => {
      const gen = this.cacheGeneration;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(transcriptPath);
      } catch {
        this.transcriptCache.delete(transcriptPath);
        return this.emptyTranscriptAnalysis();
      }

      const cached = this.transcriptCache.get(transcriptPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.analysis;
      }

      if (stat.size === 0) {
        const emptyExisting = analyzeTranscriptLines([], stat.mtimeMs, 0, {
          fromWindowStart: false,
          unparseableTail: false,
        });
        if (gen === this.cacheGeneration) {
          this.transcriptCache.set(transcriptPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            analysis: emptyExisting,
          });
        }
        return emptyExisting;
      }

      const readLen = Math.min(stat.size, this.transcriptTailBytes);
      const startOffset = stat.size - readLen;
      let buf: Buffer;
      let prevByte = -1;
      try {
        if (startOffset > 0) {
          // Read 1 preceding byte so an exact LF-aligned window never drops a valid first record!
          const rawBuf = await this.readByteRange(transcriptPath, startOffset - 1, readLen + 1);
          if (rawBuf.length === 0) {
            return cached?.analysis ?? this.emptyTranscriptAnalysis();
          }
          prevByte = rawBuf[0];
          buf = rawBuf.subarray(1);
        } else {
          buf = await this.readByteRange(transcriptPath, 0, readLen);
        }
      } catch {
        return cached?.analysis ?? this.emptyTranscriptAnalysis();
      }

      // Drop the first line ONLY if startOffset > 0 AND the byte right before startOffset was NOT LF (0x0A)
      let sliceStart = 0;
      let unparseableTail = false;
      if (startOffset > 0 && prevByte !== 0x0a) {
        const firstNl = buf.indexOf(0x0a);
        if (firstNl === -1) {
          // Entire EOF window lies inside a single giant line > transcriptTailBytes -> unreadable terminal record!
          sliceStart = buf.length;
          unparseableTail = true;
        } else {
          sliceStart = firstNl + 1;
        }
      }

      const text = buf.subarray(sliceStart).toString('utf8');
      const lines = text.split(/\r?\n/);

      // Identify the last non-empty line so an oversized/truncated/corrupt final record is never silently ignored
      let lastNonEmptyIdx = -1;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (lines[i].trim().length > 0) {
          lastNonEmptyIdx = i;
          break;
        }
      }

      const records: RawTranscriptLine[] = [];
      for (let i = 0; i <= lastNonEmptyIdx; i += 1) {
        const trimmed = lines[i].trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            records.push(parsed as RawTranscriptLine);
          } else if (i === lastNonEmptyIdx) {
            unparseableTail = true;
          }
        } catch {
          if (i === lastNonEmptyIdx) {
            unparseableTail = true;
          }
        }
      }

      const analysis = analyzeTranscriptLines(records, stat.mtimeMs, stat.size, {
        fromWindowStart: startOffset > 0,
        unparseableTail,
      });
      if (gen === this.cacheGeneration) {
        this.transcriptCache.set(transcriptPath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          analysis,
        });
      }
      return analysis;
    });
  }

  private async readNarratorData(
    loc: DiscoveredSwarmLocation,
    narratorMember: SwarmMember | null,
    rosterNames: ReadonlySet<string>,
    headSeq: number,
  ): Promise<NarratorData> {
    interface NarratorCandidate {
      dir: string;
      resolveFile: (filename: string) => Promise<string | null>;
    }

    const candidates: NarratorCandidate[] = [
      {
        dir: loc.realSwarmDir,
        resolveFile: (filename) =>
          resolveContainedRealPath(loc.realSwarmDir, path.join(loc.realSwarmDir, filename)),
      },
    ];

    if (narratorMember && isSafeConversationId(narratorMember.conversationId)) {
      const fallbackDir = await resolveSafeConversationChildPath(
        loc.brainDir,
        narratorMember.conversationId,
        'swarm_view',
      );
      if (fallbackDir) {
        const convId = narratorMember.conversationId;
        candidates.push({
          dir: fallbackDir,
          resolveFile: (filename) =>
            resolveSafeConversationChildPath(loc.brainDir, convId, 'swarm_view', filename),
        });
      }
    }

    let sourceDir: string | null = null;
    let view: NarratorView | null = null;
    let html: string | null = null;
    let htmlTruncated = false;
    let parseError: string | null = null;

    for (const candidate of candidates) {
      if (view === null && parseError === null) {
        const jsonPath = await candidate.resolveFile('view.json');
        if (jsonPath && (await this.fileExists(jsonPath))) {
          const jsonEntry = await this.readCappedJsonFile(jsonPath, this.viewJsonCache);
          if (jsonEntry) {
            sourceDir ??= candidate.dir;
            parseError = jsonEntry.parseError;
            view = sanitizeNarratorViewData(jsonEntry.data, rosterNames, headSeq);
          }
        }
      }

      if (html === null) {
        const htmlPath = await candidate.resolveFile('view.html');
        if (htmlPath && (await this.fileExists(htmlPath))) {
          const htmlEntry = await this.readCappedHtmlFile(htmlPath);
          if (htmlEntry) {
            sourceDir ??= candidate.dir;
            html = htmlEntry.html;
            htmlTruncated = htmlEntry.truncated;
          }
        }
      }

      if ((view !== null || parseError !== null) && html !== null) {
        break;
      }
    }

    return {
      view,
      html,
      htmlTruncated,
      sourceDir,
      narratorMember: narratorMember?.name ?? null,
      parseError,
    };
  }

  private async readCappedJsonFile(
    filePath: string,
    cache: Map<string, CachedJson<unknown>>,
  ): Promise<CachedJson<unknown> | null> {
    return this.withFileLock(filePath, async () => {
      const gen = this.cacheGeneration;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(filePath);
      } catch {
        cache.delete(filePath);
        return null;
      }

      const existing = cache.get(filePath);
      if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
        return existing;
      }

      if (stat.size > this.maxViewBytes) {
        const errMsg = `File exceeds ${this.maxViewBytes} byte cap`;
        if (existing) {
          return { ...existing, parseError: errMsg };
        }
        return { mtimeMs: stat.mtimeMs, size: stat.size, data: null, parseError: errMsg };
      }

      try {
        const content = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(content) as unknown;
        const entry: CachedJson<unknown> = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          data: parsed,
          parseError: null,
        };
        if (gen === this.cacheGeneration) {
          cache.set(filePath, entry);
        }
        return entry;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Invalid JSON';
        if (existing) {
          // Keep last good parse on mid-write JSON error
          return { ...existing, parseError: errMsg };
        }
        return { mtimeMs: stat.mtimeMs, size: stat.size, data: null, parseError: errMsg };
      }
    });
  }

  private async readCappedHtmlFile(filePath: string): Promise<CachedHtml | null> {
    return this.withFileLock(filePath, async () => {
      const gen = this.cacheGeneration;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(filePath);
      } catch {
        this.viewHtmlCache.delete(filePath);
        return null;
      }

      const existing = this.viewHtmlCache.get(filePath);
      if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
        return existing;
      }

      const truncated = stat.size > this.maxViewBytes;
      const toRead = Math.min(stat.size, this.maxViewBytes);
      try {
        const buf = await this.readByteRange(filePath, 0, toRead);
        const html = buf.toString('utf8');
        const entry: CachedHtml = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          html,
          truncated,
        };
        if (gen === this.cacheGeneration) {
          this.viewHtmlCache.set(filePath, entry);
        }
        return entry;
      } catch {
        return existing ?? null;
      }
    });
  }

  private async readCachedJsonFile<T>(
    filePath: string,
    cache: Map<string, CachedJson<T>>,
    parser: (raw: unknown) => T,
  ): Promise<CachedJson<T> | null> {
    return this.withFileLock(filePath, async () => {
      const gen = this.cacheGeneration;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(filePath);
      } catch {
        cache.delete(filePath);
        return null;
      }

      const existing = cache.get(filePath);
      if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
        return existing;
      }

      try {
        const content = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(content) as unknown;
        const entry: CachedJson<T> = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          data: parser(parsed),
          parseError: null,
        };
        if (gen === this.cacheGeneration) {
          cache.set(filePath, entry);
        }
        return entry;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Invalid JSON';
        if (existing) {
          return { ...existing, parseError: errMsg };
        }
        return null;
      }
    });
  }

  private async readByteRange(filePath: string, offset: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    const fh = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      let totalRead = 0;
      while (totalRead < length) {
        const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, offset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      return totalRead === length ? buf : buf.subarray(0, totalRead);
    } finally {
      await fh.close();
    }
  }

  private async containedFileExists(realRootDir: string, filename: string): Promise<boolean> {
    const resolved = await resolveContainedRealPath(realRootDir, path.join(realRootDir, filename));
    if (!resolved) return false;
    return this.fileExists(resolved);
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(filePath);
      return stat.isFile();
    } catch {
      return false;
    }
  }

  private async dirExists(dirPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(dirPath);
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  private emptyTranscriptAnalysis(): TranscriptAnalysis {
    return {
      exists: false,
      mtimeMs: 0,
      size: 0,
      steps: 0,
      statusFromTranscript: null,
      conclusive: false,
      unparseableTail: false,
      activity: null,
      lastStepAt: null,
      lastModel: null,
      failure: null,
      recentSteps: [],
    };
  }
}
