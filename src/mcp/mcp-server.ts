#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import { realpathSync, type Dirent } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';

const execFileAsync = promisify(execFile);

const SERVER_NAME = 'agy_swarm_bridge';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const MAX_SNAPSHOT_BYTES = 16384;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const GIT_TIMEOUT_MS = 10000;
const STUCK_THRESHOLD_MS = 10 * 60 * 1000;

export type MemberStatus = 'working' | 'waiting' | 'stopped' | 'killed';
export type WorkspaceMode = 'inherit' | 'share' | 'branch';

export interface MemberFailure {
  kind: 'quota' | 'error';
  message: string;
}

export interface RawMemberRecord {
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
  killed?: boolean;
}

export interface RawMembersFile {
  title?: string;
  members?: Record<string, RawMemberRecord>;
}

export interface BoardPost {
  seq: number;
  agent: string;
  text: string;
  time: string;
  channel: string;
  mentions: string[];
  done: boolean;
  stall: boolean;
}

export interface TranscriptStepSummary {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAt: string;
  model?: string;
  thinking?: string;
  toolCalls?: string[];
  error?: string;
  contentPreview?: string;
}

export interface TranscriptAnalysis {
  exists: boolean;
  status: MemberStatus | null;
  stepsCount: number;
  activity: string;
  failure: MemberFailure | null;
  lastUpdatedAt: string | null;
  mtimeMs: number;
  steps: TranscriptStepSummary[];
}

export interface SwarmMemberSummary {
  name: string;
  conversationId: string;
  role: string;
  addedBy: string | null;
  model: string;
  workspaceMode: WorkspaceMode;
  workspacePath: string | null;
  status: MemberStatus;
  killed: boolean;
  steps: number;
  postsCount: number;
  unreadCount: number;
  activity: string;
  donePosted: boolean;
  failure: MemberFailure | null;
}

export interface AttentionItem {
  kind: 'quota' | 'error' | 'stuck' | 'stall';
  severity: 'high' | 'medium';
  member?: string;
  seq?: number;
  message: string;
}

export interface SwarmListItem {
  swarmId: string;
  title: string;
  backend: string;
  appDir: string;
  workspacePaths: string[];
  active: boolean;
  headSeq: number;
  updatedAt: string | null;
  hasWorktrees: boolean;
  counts: {
    total: number;
    working: number;
    waiting: number;
    stopped: number;
    killed: number;
  };
}

export interface SwarmSnapshotResult {
  swarmId: string;
  title: string;
  backend: string;
  workspacePaths: string[];
  active: boolean;
  headSeq: number;
  updatedAt: string | null;
  channels: string[];
  plan: {
    goalTitle?: string;
    goalLine?: string;
    threadCount?: number;
    taskCount?: number;
  } | null;
  narrator: {
    headline?: string;
    phase?: string;
    attentionCount?: number;
  } | null;
  counts: {
    total: number;
    working: number;
    waiting: number;
    stopped: number;
    killed: number;
  };
  systemAttention: AttentionItem[];
  members: SwarmMemberSummary[];
  messages: BoardPost[];
  truncated: boolean;
}

export interface WorktreeMemberAudit {
  name: string;
  status: MemberStatus;
  killed: boolean;
  donePosted: boolean;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  exists: boolean;
  branch: string | null;
  headSha: string | null;
  fullHeadSha: string | null;
  dirtyCount: number;
  untrackedCount: number;
  aheadCount: number;
  behindCount: number;
  changedFiles: string[];
  unmergedRisk: boolean;
  error?: string;
}

export interface WorktreeCollision {
  filePath: string;
  members: string[];
}

export interface WorktreeAuditOutput {
  swarmId: string;
  title: string;
  baseRepoPath: string | null;
  worktrees: WorktreeMemberAudit[];
  collisions: WorktreeCollision[];
  unmergedMembers: string[];
  errorMembers: string[];
  safeToKillAll: boolean;
  summary: string;
}

export interface BriefBuilderOutput {
  name: string;
  model: string | null;
  workspaceMode: WorkspaceMode;
  agyFastDetected: boolean;
  agyFastCliPath: string | null;
  brief: string;
  swarmAddArgs: {
    action: 'add';
    name: string;
    workspace: WorkspaceMode;
    model?: string;
    brief: string;
  };
}

interface ConversationMetaEntry {
  title: string;
  updatedAt: string | null;
  workspacePaths: string[];
}

interface DiscoveredSwarm {
  swarmId: string;
  appDir: string;
  swarmDir: string;
  membersFile: RawMembersFile;
  backend: string;
  workspacePaths: string[];
  metaTitle: string | null;
  metaUpdatedAt: string | null;
  mtimeMs: number;
}

interface ToolResult {
  text: string;
  isError?: boolean;
  data?: unknown;
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

// ---------------------------------------------------------------------------
// Path & Platform Helpers (cross-platform, zero hardcoded usernames)
// ---------------------------------------------------------------------------

export function fileUriToFsPath(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith('file://')) {
    return trimmed;
  }
  let raw = trimmed.slice('file://'.length);
  if (raw.toLowerCase().startsWith('localhost/')) {
    raw = raw.slice('localhost'.length);
  }
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Keep raw path when percent-encoding is malformed
  }
  if (/^\/[A-Za-z]:[\\/]/.test(raw)) {
    raw = raw.slice(1);
  }
  return raw;
}

export function normalizeFsPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  let p = trimmed.toLowerCase().startsWith('file://') ? fileUriToFsPath(trimmed) : trimmed;
  // AGY members.json writes Windows worktree paths with a leading slash: /C:/Users/...
  if (/^\/[A-Za-z]:[\\/]/.test(p)) {
    p = p.slice(1);
  }
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(p);
  if (process.platform === 'win32' || isWinDrive) {
    const normalized = path.win32.normalize(p.replace(/\//g, '\\'));
    if (normalized.length > 3 && normalized.endsWith('\\')) {
      return normalized.slice(0, -1);
    }
    return normalized;
  }
  const normalized = path.posix.normalize(p.replace(/\\/g, '/'));
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function toForwardSlashPath(rawPath: string): string {
  const norm = normalizeFsPath(rawPath);
  return norm.replace(/\\/g, '/');
}

export function normalizeCompareKey(rawPath: string): string {
  const fwd = toForwardSlashPath(rawPath);
  if (!fwd) return '';
  const stripped = fwd.length > 1 && !/^[A-Za-z]:\/$/.test(fwd) ? fwd.replace(/\/+$/, '') : fwd;
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(stripped)) {
    return stripped.toLowerCase();
  }
  return stripped;
}

export function pathsMatchOrContained(workspacePath: string, candidatePath: string): boolean {
  const a = normalizeCompareKey(workspacePath);
  const b = normalizeCompareKey(candidatePath);
  if (!a || !b) return false;
  if (a === b) return true;
  const aPrefix = a.endsWith('/') ? a : `${a}/`;
  const bPrefix = b.endsWith('/') ? b : `${b}/`;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
}

function getEffectiveHomeDir(homeDir?: string): string {
  if (homeDir && homeDir.trim()) return homeDir.trim();
  return os.homedir();
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export async function discoverGeminiAppDirs(homeDir?: string): Promise<string[]> {
  const results: string[] = [];
  const seen = new Set<string>();

  const addIfValid = async (dir: string): Promise<void> => {
    const norm = normalizeFsPath(dir);
    if (!norm) return;
    const key = normalizeCompareKey(norm);
    if (seen.has(key)) return;
    if (await isDirectory(path.join(norm, 'brain'))) {
      seen.add(key);
      results.push(norm);
    }
  };

  const envAppDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (envAppDir && envAppDir.trim()) {
    await addIfValid(envAppDir.trim());
  }

  const geminiRoot = path.join(getEffectiveHomeDir(homeDir), '.gemini');
  if (await isDirectory(geminiRoot)) {
    try {
      const entries = await fs.readdir(geminiRoot, { withFileTypes: true });
      const names = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => {
          if (a === 'antigravity-cli') return -1;
          if (b === 'antigravity-cli') return 1;
          return a.localeCompare(b);
        });
      for (const name of names) {
        await addIfValid(path.join(geminiRoot, name));
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  return results;
}

export async function detectAgyFastCliPath(homeDir?: string): Promise<string | null> {
  const candidate = path.join(
    getEffectiveHomeDir(homeDir),
    '.gemini',
    'config',
    'plugins',
    'agy-fast',
    'dist',
    'mcp-server.mjs'
  );
  if (await pathExists(candidate)) {
    return toForwardSlashPath(candidate);
  }
  return null;
}

// ---------------------------------------------------------------------------
// JSON & File Readers
// ---------------------------------------------------------------------------

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function readTailUtf8(filePath: string, maxBytes: number): Promise<{ text: string; mtimeMs: number; size: number; truncatedStart: boolean } | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, 'r');
    const st = await fh.stat();
    const size = st.size;
    const start = size > maxBytes ? size - maxBytes : 0;
    const length = size - start;
    if (length <= 0) {
      return { text: '', mtimeMs: st.mtimeMs, size, truncatedStart: false };
    }
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return {
      text: buf.subarray(0, bytesRead).toString('utf8'),
      mtimeMs: st.mtimeMs,
      size,
      truncatedStart: start > 0
    };
  } catch {
    return null;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // ignore
      }
    }
  }
}

async function loadConversationMetaMap(appDir: string): Promise<Map<string, ConversationMetaEntry>> {
  const map = new Map<string, ConversationMetaEntry>();

  const metaJson = await readJsonSafe<{
    conversations?: Record<
      string,
      {
        last_modified_time?: string;
        summary?: {
          Title?: string;
          UpdatedAt?: string;
          WorkspaceURIs?: string[];
        };
      }
    >;
  }>(path.join(appDir, 'cache', 'conversation_metadata.json'));

  if (metaJson && metaJson.conversations && typeof metaJson.conversations === 'object') {
    for (const [convId, entry] of Object.entries(metaJson.conversations)) {
      const summary = entry?.summary;
      const uris = Array.isArray(summary?.WorkspaceURIs) ? summary.WorkspaceURIs : [];
      const paths: string[] = [];
      for (const uri of uris) {
        if (typeof uri === 'string' && uri.trim()) {
          const norm = normalizeFsPath(uri);
          if (norm && !paths.includes(norm)) paths.push(norm);
        }
      }
      map.set(convId, {
        title: typeof summary?.Title === 'string' ? summary.Title : '',
        updatedAt:
          typeof summary?.UpdatedAt === 'string'
            ? summary.UpdatedAt
            : typeof entry?.last_modified_time === 'string'
              ? entry.last_modified_time
              : null,
        workspacePaths: paths
      });
    }
  }

  const lastConv = await readJsonSafe<Record<string, string>>(
    path.join(appDir, 'cache', 'last_conversations.json')
  );
  if (lastConv && typeof lastConv === 'object') {
    for (const [wsPath, convId] of Object.entries(lastConv)) {
      if (typeof convId !== 'string' || !convId.trim() || typeof wsPath !== 'string') continue;
      const norm = normalizeFsPath(wsPath);
      if (!norm) continue;
      const existing = map.get(convId);
      if (existing) {
        if (!existing.workspacePaths.some((p) => normalizeCompareKey(p) === normalizeCompareKey(norm))) {
          existing.workspacePaths.push(norm);
        }
      } else {
        map.set(convId, { title: '', updatedAt: null, workspacePaths: [norm] });
      }
    }
  }

  return map;
}

// ---------------------------------------------------------------------------
// Board & Transcript Parsers
// ---------------------------------------------------------------------------

function extractMentions(text: string): string[] {
  const mentions = new Set<string>();
  const re = /(?:^|[\s(\[{"'`])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    mentions.add(match[1]);
  }
  return Array.from(mentions);
}

function normalizeChannelName(raw: unknown): string {
  if (typeof raw !== 'string') return 'main';
  const trimmed = raw.trim().replace(/^#+/, '');
  return trimmed || 'main';
}

function isDoneMessage(text: string): boolean {
  return /^\s*(?:@[a-zA-Z0-9_.-]+\s+)*\[done\](?:\s|$|:)/i.test(text);
}

function isStallMessage(text: string): boolean {
  return /^\s*(?:@[a-zA-Z0-9_.-]+\s+)*\[stall\](?:\s|$|:)/i.test(text);
}

function isSafePathSegment(segment: string): boolean {
  return Boolean(segment) && segment !== '.' && segment !== '..' && /^[a-zA-Z0-9._-]+$/.test(segment);
}

async function readBoardPosts(boardPath: string): Promise<{
  posts: BoardPost[];
  headSeq: number;
  channels: string[];
  mtimeMs: number;
}> {
  let raw = '';
  let mtimeMs = 0;
  try {
    const st = await fs.stat(boardPath);
    mtimeMs = st.mtimeMs;
    raw = await fs.readFile(boardPath, 'utf8');
  } catch {
    return { posts: [], headSeq: 0, channels: ['main'], mtimeMs: 0 };
  }

  const posts: BoardPost[] = [];
  const channelSet = new Set<string>(['main']);
  let headSeq = 0;

  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? obj.seq : posts.length + 1;
    const agent = typeof obj.agent === 'string' ? obj.agent : 'unknown';
    const text = typeof obj.text === 'string' ? obj.text : '';
    const time = typeof obj.time === 'string' ? obj.time : '';
    const kind = typeof obj.kind === 'string' ? obj.kind : '';
    const channel = normalizeChannelName(obj.channel);
    channelSet.add(channel);
    if (seq > headSeq) headSeq = seq;
    posts.push({
      seq,
      agent,
      text,
      time,
      channel,
      mentions: extractMentions(text),
      done: kind !== 'brief' && isDoneMessage(text),
      stall: kind !== 'brief' && isStallMessage(text)
    });
  }

  return {
    posts,
    headSeq,
    channels: Array.from(channelSet),
    mtimeMs
  };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 3)}...`;
}

function isQuotaErrorText(text: string): boolean {
  return /\b429\b|RESOURCE_EXHAUSTED|quota\s*(exceeded|exhausted|limit)|rate\s*limit/i.test(text);
}

function extractActivityFromPlanner(entry: Record<string, unknown>): string {
  const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
  if (toolCalls.length > 0) {
    const lastCall = toolCalls[toolCalls.length - 1] as Record<string, unknown> | undefined;
    if (lastCall && typeof lastCall === 'object') {
      const args = lastCall.args as Record<string, unknown> | undefined;
      if (args && typeof args === 'object' && typeof args.toolSummary === 'string' && args.toolSummary.trim()) {
        return truncateText(args.toolSummary.trim().replace(/^"|"$/g, ''), 120);
      }
      if (typeof lastCall.name === 'string' && lastCall.name.trim()) {
        return `Calling ${lastCall.name}`;
      }
    }
  }
  if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
    const firstLine = entry.thinking.trim().split(/\r?\n/)[0] || '';
    if (firstLine) return truncateText(firstLine, 120);
  }
  if (typeof entry.content === 'string' && entry.content.trim()) {
    const firstLine = entry.content.trim().split(/\r?\n/)[0] || '';
    if (firstLine) return truncateText(firstLine, 120);
  }
  return '';
}

async function analyzeMemberTranscript(
  appDir: string,
  conversationId: string,
  maxSteps: number
): Promise<TranscriptAnalysis> {
  if (!isSafePathSegment(conversationId)) {
    return {
      exists: false,
      status: null,
      stepsCount: 0,
      activity: '',
      failure: null,
      lastUpdatedAt: null,
      mtimeMs: 0,
      steps: []
    };
  }

  const transcriptPath = path.join(
    appDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const tail = await readTailUtf8(transcriptPath, TRANSCRIPT_TAIL_BYTES);
  if (!tail) {
    return {
      exists: false,
      status: null,
      stepsCount: 0,
      activity: '',
      failure: null,
      lastUpdatedAt: null,
      mtimeMs: 0,
      steps: []
    };
  }

  const rawLines = tail.text.split(/\r?\n/);
  const startIdx = tail.truncatedStart ? 1 : 0;
  const parsedEntries: Record<string, unknown>[] = [];
  for (let i = startIdx; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    try {
      const obj: unknown = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsedEntries.push(obj as Record<string, unknown>);
      }
    } catch {
      // Skip partial/malformed lines
    }
  }

  if (parsedEntries.length === 0) {
    return {
      exists: true,
      status: null,
      stepsCount: 0,
      activity: '',
      failure: null,
      lastUpdatedAt: tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null,
      mtimeMs: tail.mtimeMs,
      steps: []
    };
  }

  let maxStepIndex = parsedEntries.length - 1;
  let lastUpdatedAt: string | null = null;
  for (const entry of parsedEntries) {
    if (typeof entry.step_index === 'number' && entry.step_index > maxStepIndex) {
      maxStepIndex = entry.step_index;
    }
    if (typeof entry.created_at === 'string' && entry.created_at) {
      lastUpdatedAt = entry.created_at;
    }
  }

  // Determine real status from newest turn
  let lastPlannerIdx = -1;
  for (let i = parsedEntries.length - 1; i >= 0; i--) {
    const type = String(parsedEntries[i].type ?? '').toUpperCase();
    if (type === 'PLANNER_RESPONSE') {
      lastPlannerIdx = i;
      break;
    }
  }

  let status: MemberStatus = 'working';
  let activity = '';

  if (lastPlannerIdx >= 0) {
    const planner = parsedEntries[lastPlannerIdx];
    const plannerStatus = String(planner.status ?? '').toUpperCase();
    const toolCalls = Array.isArray(planner.tool_calls) ? planner.tool_calls : [];
    const afterPlanner = parsedEntries.slice(lastPlannerIdx + 1);
    const hasPostPlannerSystemWake = afterPlanner.some(
      (e) => String(e.type ?? '').toUpperCase() === 'SYSTEM_MESSAGE'
    );

    const calledSwarmWait = toolCalls.some(
      (tc) => tc && typeof tc === 'object' && (tc as Record<string, unknown>).name === 'swarm_wait'
    );

    if (hasPostPlannerSystemWake) {
      status = 'working';
    } else if (toolCalls.length === 0 && plannerStatus === 'DONE') {
      status = 'waiting';
    } else if (calledSwarmWait) {
      const waitCompleted = afterPlanner.some(
        (e) => String(e.status ?? '').toUpperCase() === 'DONE'
      );
      status = waitCompleted ? 'waiting' : 'working';
    } else {
      status = 'working';
    }

    activity = status === 'waiting' ? 'Waiting on board' : extractActivityFromPlanner(planner);
  }

  // Detect trailing unrecovered quota or error failures
  let failure: MemberFailure | null = null;
  const checkStart = Math.max(0, lastPlannerIdx);
  for (let i = parsedEntries.length - 1; i >= checkStart; i--) {
    const entry = parsedEntries[i];
    const type = String(entry.type ?? '').toUpperCase();
    const st = String(entry.status ?? '').toUpperCase();
    const errField = typeof entry.error === 'string' ? entry.error : '';
    const contentField = typeof entry.content === 'string' ? entry.content : '';
    const combined = `${errField}\n${contentField}`.trim();

    if (isQuotaErrorText(errField) || ((type === 'ERROR_MESSAGE' || st === 'ERROR') && isQuotaErrorText(combined))) {
      failure = {
        kind: 'quota',
        message: truncateText(errField || contentField || 'Quota exhausted (429 RESOURCE_EXHAUSTED)', 240)
      };
      break;
    }

    if (type === 'ERROR_MESSAGE' || (type === 'PLANNER_RESPONSE' && st === 'ERROR')) {
      failure = {
        kind: 'error',
        message: truncateText(errField || contentField || 'Agent turn failed with error', 240)
      };
      break;
    }

    // If the very last entry is a failed tool step and no subsequent planner step recovered it
    if (i === parsedEntries.length - 1 && st === 'ERROR' && errField) {
      failure = {
        kind: isQuotaErrorText(errField) ? 'quota' : 'error',
        message: truncateText(errField, 240)
      };
      break;
    }
  }

  const sliced = parsedEntries.slice(-Math.max(1, maxSteps));
  const steps: TranscriptStepSummary[] = sliced.map((entry, idx) => {
    const toolCalls = Array.isArray(entry.tool_calls)
      ? (entry.tool_calls as Record<string, unknown>[])
          .map((tc) => (typeof tc?.name === 'string' ? tc.name : ''))
          .filter(Boolean)
      : undefined;
    const summary: TranscriptStepSummary = {
      stepIndex: typeof entry.step_index === 'number' ? entry.step_index : idx,
      source: String(entry.source ?? ''),
      type: String(entry.type ?? ''),
      status: String(entry.status ?? ''),
      createdAt: typeof entry.created_at === 'string' ? entry.created_at : ''
    };
    if (typeof entry.model === 'string' && entry.model) {
      summary.model = entry.model;
    }
    if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
      summary.thinking = truncateText(entry.thinking.trim(), 240);
    }
    if (toolCalls && toolCalls.length > 0) {
      summary.toolCalls = toolCalls;
    }
    if (typeof entry.error === 'string' && entry.error.trim()) {
      summary.error = truncateText(entry.error.trim(), 240);
    }
    if (typeof entry.content === 'string' && entry.content.trim()) {
      summary.contentPreview = truncateText(entry.content.trim(), 280);
    }
    return summary;
  });

  return {
    exists: true,
    status,
    stepsCount: maxStepIndex + 1,
    activity,
    failure,
    lastUpdatedAt: lastUpdatedAt || (tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null),
    mtimeMs: tail.mtimeMs,
    steps
  };
}

function resolveMemberStatus(raw: RawMemberRecord, transcript: TranscriptAnalysis): MemberStatus {
  const phase = String(raw.phase ?? '').toUpperCase();
  const desired = String(raw.desired_state ?? '').toUpperCase();
  if (raw.killed === true || phase === 'KILLED' || desired === 'KILLED') {
    return 'killed';
  }
  if (phase === 'STOPPED' || desired === 'STOPPED') {
    return 'stopped';
  }
  if (transcript.status) {
    return transcript.status;
  }
  const wakeMode = String(raw.wake_mode ?? '').toLowerCase();
  if (wakeMode === 'mentions' || wakeMode === 'all') {
    return 'waiting';
  }
  return 'working';
}

function normalizeWorkspaceMode(raw?: string): WorkspaceMode {
  if (raw === 'share' || raw === 'branch') return raw;
  return 'inherit';
}

// ---------------------------------------------------------------------------
// Swarm Discovery & Snapshot Builder
// ---------------------------------------------------------------------------

async function discoverAllSwarms(homeDir?: string): Promise<DiscoveredSwarm[]> {
  const appDirs = await discoverGeminiAppDirs(homeDir);
  const discovered: DiscoveredSwarm[] = [];

  for (const appDir of appDirs) {
    const metaMap = await loadConversationMetaMap(appDir);
    const brainDir = path.join(appDir, 'brain');
    let entries: Dirent[];
    try {
      entries = await fs.readdir(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const swarmId = entry.name;
      const swarmDir = path.join(brainDir, swarmId, '.system_generated', 'swarm');
      const membersPath = path.join(swarmDir, 'members.json');
      if (!(await pathExists(membersPath))) continue;

      const membersFile = await readJsonSafe<RawMembersFile>(membersPath);
      if (!membersFile || typeof membersFile !== 'object') continue;

      const swarmJson = await readJsonSafe<{ backend?: string }>(path.join(swarmDir, 'swarm.json'));
      const backend = typeof swarmJson?.backend === 'string' && swarmJson.backend ? swarmJson.backend : 'local';

      let mtimeMs = 0;
      try {
        const st = await fs.stat(membersPath);
        mtimeMs = st.mtimeMs;
      } catch {
        // ignore
      }

      const meta = metaMap.get(swarmId);
      const workspacePaths = [...(meta?.workspacePaths ?? [])];

      // Also check coordinator conversation_id if different from directory name
      const coordConvId = membersFile.members?.coordinator?.conversation_id;
      if (coordConvId && coordConvId !== swarmId) {
        const coordMeta = metaMap.get(coordConvId);
        if (coordMeta) {
          for (const wp of coordMeta.workspacePaths) {
            if (!workspacePaths.some((p) => normalizeCompareKey(p) === normalizeCompareKey(wp))) {
              workspacePaths.push(wp);
            }
          }
        }
      }

      discovered.push({
        swarmId,
        appDir,
        swarmDir,
        membersFile,
        backend,
        workspacePaths,
        metaTitle: meta?.title || null,
        metaUpdatedAt: meta?.updatedAt || null,
        mtimeMs
      });
    }
  }

  return discovered;
}

async function buildSwarmSummaryAndMembers(swarm: DiscoveredSwarm): Promise<{
  listItem: SwarmListItem;
  members: SwarmMemberSummary[];
  posts: BoardPost[];
  headSeq: number;
  channels: string[];
  systemAttention: AttentionItem[];
  transcriptMtimes: Map<string, number>;
}> {
  const board = await readBoardPosts(path.join(swarm.swarmDir, 'board.jsonl'));
  const rawMembers = swarm.membersFile.members ?? {};
  const memberEntries = Object.entries(rawMembers).sort(([a], [b]) => {
    if (a === 'coordinator') return -1;
    if (b === 'coordinator') return 1;
    return a.localeCompare(b);
  });

  const postCounts = new Map<string, number>();
  const doneSet = new Set<string>();
  const stallPosts: BoardPost[] = [];

  for (const post of board.posts) {
    postCounts.set(post.agent, (postCounts.get(post.agent) ?? 0) + 1);
    if (post.done) doneSet.add(post.agent);
    if (post.stall) stallPosts.push(post);
  }

  const transcriptMtimes = new Map<string, number>();
  const members: SwarmMemberSummary[] = await Promise.all(
    memberEntries.map(async ([name, raw]) => {
      const convId = typeof raw.conversation_id === 'string' ? raw.conversation_id : '';
      const transcript = await analyzeMemberTranscript(swarm.appDir, convId, 5);
      if (transcript.mtimeMs > 0) {
        transcriptMtimes.set(name, transcript.mtimeMs);
      }
      const status = resolveMemberStatus(raw, transcript);
      const lastRead = typeof raw.last_read_seq === 'number' ? raw.last_read_seq : 0;
      const unreadCount = status === 'killed' ? 0 : Math.max(0, board.headSeq - lastRead);
      const wsMode = normalizeWorkspaceMode(raw.workspace_mode);
      const wsPath =
        typeof raw.workspace === 'string' && raw.workspace.trim()
          ? normalizeFsPath(raw.workspace)
          : null;

      return {
        name,
        conversationId: convId,
        role: typeof raw.role === 'string' ? raw.role : name === 'coordinator' ? 'coordinator' : 'worker',
        addedBy: typeof raw.added_by === 'string' && raw.added_by.trim() ? raw.added_by.trim() : null,
        model: String(raw.applied_model || raw.model || raw.desired_model || ''),
        workspaceMode: wsMode,
        workspacePath: wsPath,
        status,
        killed: status === 'killed',
        steps: transcript.stepsCount,
        postsCount: postCounts.get(name) ?? 0,
        unreadCount,
        activity: status === 'killed' ? 'Killed' : transcript.activity || (status === 'waiting' ? 'Waiting' : 'Working'),
        donePosted: doneSet.has(name),
        failure: status === 'killed' ? null : transcript.failure
      };
    })
  );

  const counts = {
    total: members.length,
    working: members.filter((m) => m.status === 'working').length,
    waiting: members.filter((m) => m.status === 'waiting').length,
    stopped: members.filter((m) => m.status === 'stopped').length,
    killed: members.filter((m) => m.status === 'killed').length
  };

  const nonCoordLiveWorkers = members.filter(
    (m) => m.role !== 'coordinator' && m.name !== 'coordinator' && m.status !== 'killed' && m.status !== 'stopped'
  );
  const coordMember = members.find((m) => m.role === 'coordinator' || m.name === 'coordinator');
  const active = nonCoordLiveWorkers.length > 0 || coordMember?.status === 'working';

  const hasWorktrees = members.some(
    (m) => m.workspaceMode === 'share' || m.workspaceMode === 'branch' || Boolean(m.workspacePath)
  );

  // Latest timestamp across members.json, board.jsonl, transcripts, metadata
  let latestMs = Math.max(swarm.mtimeMs, board.mtimeMs);
  for (const ms of transcriptMtimes.values()) {
    if (ms > latestMs) latestMs = ms;
  }
  const updatedAt = latestMs > 0 ? new Date(latestMs).toISOString() : swarm.metaUpdatedAt;

  const title =
    (typeof swarm.membersFile.title === 'string' && swarm.membersFile.title.trim()) ||
    swarm.metaTitle ||
    swarm.swarmId;

  // Compute system attention items
  const systemAttention: AttentionItem[] = [];
  const nowMs = Date.now();
  for (const m of members) {
    if (m.killed) continue;
    if (m.failure) {
      systemAttention.push({
        kind: m.failure.kind,
        severity: 'high',
        member: m.name,
        message: m.failure.message
      });
    } else if (m.status === 'working') {
      const tMtime = transcriptMtimes.get(m.name) ?? 0;
      if (tMtime > 0 && nowMs - tMtime > STUCK_THRESHOLD_MS) {
        systemAttention.push({
          kind: 'stuck',
          severity: 'medium',
          member: m.name,
          message: `No transcript progress for ${Math.round((nowMs - tMtime) / 60000)}m`
        });
      }
    }
  }

  let activeStallAdded = false;
  if (stallPosts.length > 0) {
    const latestStall = stallPosts[stallPosts.length - 1];
    const hasPostAfterStall = board.posts.some(
      (p) => p.seq > latestStall.seq && p.agent !== latestStall.agent
    );
    if (!hasPostAfterStall) {
      systemAttention.push({
        kind: 'stall',
        severity: 'high',
        member: latestStall.agent,
        seq: latestStall.seq,
        message: truncateText(latestStall.text, 200)
      });
      activeStallAdded = true;
    }
  }
  if (!activeStallAdded) {
    const taskWorkers = nonCoordLiveWorkers.filter(
      (m) => m.name !== 'monitor' && m.name !== 'narrator' && m.role === 'worker'
    );
    if (
      taskWorkers.length > 0 &&
      taskWorkers.every((m) => m.status === 'waiting') &&
      coordMember?.status === 'waiting' &&
      !coordMember.donePosted
    ) {
      systemAttention.push({
        kind: 'stall',
        severity: 'medium',
        message: 'All active workers and coordinator are waiting with no coordinator [done] post'
      });
    }
  }

  return {
    listItem: {
      swarmId: swarm.swarmId,
      title,
      backend: swarm.backend,
      appDir: toForwardSlashPath(swarm.appDir),
      workspacePaths: swarm.workspacePaths.map(toForwardSlashPath),
      active,
      headSeq: board.headSeq,
      updatedAt,
      hasWorktrees,
      counts
    },
    members,
    posts: board.posts,
    headSeq: board.headSeq,
    channels: board.channels,
    systemAttention,
    transcriptMtimes
  };
}

function swarmMatchesWorkspace(swarm: DiscoveredSwarm, workspacePath: string): boolean {
  for (const wp of swarm.workspacePaths) {
    if (pathsMatchOrContained(workspacePath, wp)) return true;
  }
  const rawMembers = swarm.membersFile.members ?? {};
  for (const m of Object.values(rawMembers)) {
    if (typeof m.workspace === 'string' && m.workspace.trim()) {
      if (pathsMatchOrContained(workspacePath, m.workspace)) return true;
    }
  }
  return false;
}

async function resolveTargetSwarm(
  options: { swarmId?: string; workspacePath?: string },
  homeDir?: string
): Promise<DiscoveredSwarm | null> {
  const all = await discoverAllSwarms(homeDir);
  if (all.length === 0) return null;

  if (options.swarmId && options.swarmId.trim()) {
    const targetId = options.swarmId.trim();
    const exact = all.find((s) => s.swarmId === targetId);
    if (exact) return exact;
    const prefix = all.find((s) => s.swarmId.startsWith(targetId));
    if (prefix) return prefix;
    return null;
  }

  const candidates =
    options.workspacePath && options.workspacePath.trim()
      ? all.filter((s) => swarmMatchesWorkspace(s, options.workspacePath!.trim()))
      : all;
  if (candidates.length === 0) return null;

  const evaluated = await Promise.all(
    candidates.map(async (s) => ({ swarm: s, info: await buildSwarmSummaryAndMembers(s) }))
  );
  evaluated.sort((a, b) => {
    if (a.info.listItem.active !== b.info.listItem.active) {
      return a.info.listItem.active ? -1 : 1;
    }
    const ta = a.info.listItem.updatedAt ? Date.parse(a.info.listItem.updatedAt) : 0;
    const tb = b.info.listItem.updatedAt ? Date.parse(b.info.listItem.updatedAt) : 0;
    return tb - ta;
  });

  return evaluated[0].swarm;
}

// ---------------------------------------------------------------------------
// Hard 16KB Snapshot Cap
// ---------------------------------------------------------------------------

export function capSnapshotToBytes(snapshot: SwarmSnapshotResult, maxBytes = MAX_SNAPSHOT_BYTES): {
  json: string;
  snapshot: SwarmSnapshotResult;
} {
  const working: SwarmSnapshotResult = {
    ...snapshot,
    members: snapshot.members.map((m) => ({ ...m })),
    messages: snapshot.messages.map((msg) => ({ ...msg })),
    systemAttention: snapshot.systemAttention.map((a) => ({ ...a }))
  };

  let json = JSON.stringify(working);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { json, snapshot: working };
  }

  working.truncated = true;

  // Stage 1: progressively shrink message text length
  for (const limit of [600, 320, 160, 80]) {
    for (const msg of working.messages) {
      if (msg.text.length > limit) {
        msg.text = truncateText(msg.text, limit);
      }
    }
    json = JSON.stringify(working);
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
      return { json, snapshot: working };
    }
  }

  // Stage 2: drop oldest messages until it fits
  while (working.messages.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) {
    const dropCount = Math.max(1, Math.ceil(working.messages.length / 3));
    working.messages = working.messages.slice(dropCount);
    json = JSON.stringify(working);
  }
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { json, snapshot: working };
  }

  // Stage 3: drop killed members and trim activities/plan
  working.members = working.members
    .filter((m) => !m.killed)
    .map((m) => ({
      ...m,
      activity: truncateText(m.activity, 60),
      failure: m.failure ? { kind: m.failure.kind, message: truncateText(m.failure.message, 80) } : null
    }));
  working.plan = working.plan ? { goalTitle: truncateText(working.plan.goalTitle ?? '', 80) } : null;
  working.narrator = working.narrator ? { headline: truncateText(working.narrator.headline ?? '', 80) } : null;
  json = JSON.stringify(working);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { json, snapshot: working };
  }

  // Stage 4: trim member list and attention list until strictly <= maxBytes
  while (working.members.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) {
    working.members.pop();
    json = JSON.stringify(working);
  }
  while (working.systemAttention.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) {
    working.systemAttention.pop();
    json = JSON.stringify(working);
  }
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { json, snapshot: working };
  }

  // Final guaranteed minimal fallback
  const minimal: SwarmSnapshotResult = {
    swarmId: truncateText(working.swarmId, 64),
    title: truncateText(working.title, 80),
    backend: working.backend,
    workspacePaths: [],
    active: working.active,
    headSeq: working.headSeq,
    updatedAt: working.updatedAt,
    channels: working.channels.slice(0, 4),
    plan: null,
    narrator: null,
    counts: working.counts,
    systemAttention: [],
    members: [],
    messages: [],
    truncated: true
  };
  return { json: JSON.stringify(minimal), snapshot: minimal };
}

// ---------------------------------------------------------------------------
// Git Worktree Inspector (pure execFile, zero shell interpolation)
// ---------------------------------------------------------------------------

async function runGit(
  args: string[],
  cwd: string
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8'
    });
    return { ok: true, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? String(err))
    };
  }
}

function parsePorcelainZ(stdout: string): {
  dirtyCount: number;
  untrackedCount: number;
  files: string[];
} {
  let dirtyCount = 0;
  let untrackedCount = 0;
  const files: string[] = [];
  const entries = stdout.split('\0');

  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2);
    const filePath = rec.slice(3).replace(/\\/g, '/');
    if (status === '??') {
      untrackedCount += 1;
      if (filePath) files.push(filePath);
    } else if (status !== '!!') {
      dirtyCount += 1;
      if (filePath) files.push(filePath);
      // Rename/copy entries carry an extra NUL-terminated original path
      if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
        const orig = entries[i + 1];
        if (orig) {
          files.push(orig.replace(/\\/g, '/'));
          i += 1;
        }
      }
    }
  }

  return { dirtyCount, untrackedCount, files };
}

async function resolveBaseRepoFromWorktree(worktreePath: string): Promise<string | null> {
  const res = await runGit(['rev-parse', '--git-common-dir'], worktreePath);
  if (!res.ok) return null;
  const commonDir = res.stdout.trim();
  if (!commonDir) return null;
  const resolved = path.isAbsolute(commonDir)
    ? normalizeFsPath(commonDir)
    : normalizeFsPath(path.resolve(worktreePath, commonDir));
  if (path.basename(resolved).toLowerCase() === '.git') {
    return normalizeFsPath(path.dirname(resolved));
  }
  return resolved;
}

async function inspectSingleWorktree(
  member: SwarmMemberSummary,
  baseRepoPath: string | null,
  baseHeadSha: string | null
): Promise<WorktreeMemberAudit> {
  const rawWs = member.workspacePath ?? '';
  const normWs = normalizeFsPath(rawWs);
  const displayWs = toForwardSlashPath(normWs);

  if (!normWs || !(await isDirectory(normWs))) {
    return {
      name: member.name,
      status: member.status,
      killed: member.killed,
      donePosted: member.donePosted,
      workspaceMode: member.workspaceMode,
      workspacePath: displayWs,
      exists: false,
      branch: null,
      headSha: null,
      fullHeadSha: null,
      dirtyCount: 0,
      untrackedCount: 0,
      aheadCount: 0,
      behindCount: 0,
      changedFiles: [],
      unmergedRisk: false
    };
  }

  const [branchRes, shortShaRes, fullShaRes, statusRes] = await Promise.all([
    runGit(['symbolic-ref', '--short', '-q', 'HEAD'], normWs),
    runGit(['rev-parse', '--short', 'HEAD'], normWs),
    runGit(['rev-parse', 'HEAD'], normWs),
    runGit(['status', '--porcelain=v1', '-z'], normWs)
  ]);

  if (!fullShaRes.ok) {
    return {
      name: member.name,
      status: member.status,
      killed: member.killed,
      donePosted: member.donePosted,
      workspaceMode: member.workspaceMode,
      workspacePath: displayWs,
      exists: true,
      branch: null,
      headSha: null,
      fullHeadSha: null,
      dirtyCount: 0,
      untrackedCount: 0,
      aheadCount: 0,
      behindCount: 0,
      changedFiles: [],
      unmergedRisk: false,
      error: truncateText(fullShaRes.stderr.trim() || 'Not a git repository', 200)
    };
  }

  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
  const headSha = shortShaRes.ok ? shortShaRes.stdout.trim() : null;
  const fullHeadSha = fullShaRes.stdout.trim();
  const parsedStatus = statusRes.ok
    ? parsePorcelainZ(statusRes.stdout)
    : { dirtyCount: 0, untrackedCount: 0, files: [] };

  const changedSet = new Set<string>(parsedStatus.files);
  let aheadCount = 0;
  let behindCount = 0;

  // Compare against baseRepoPath HEAD if reachable (linked share worktrees),
  // falling back to upstream/origin refs for isolated branch clones whose base moved on.
  let effectiveBaseRef = baseHeadSha;
  if (!effectiveBaseRef && baseRepoPath && (await isDirectory(baseRepoPath))) {
    const baseRes = await runGit(['rev-parse', 'HEAD'], baseRepoPath);
    if (baseRes.ok && baseRes.stdout.trim()) {
      effectiveBaseRef = baseRes.stdout.trim();
    }
  }

  let compareRef: string | null = null;
  if (effectiveBaseRef) {
    const verifyRes = await runGit(['cat-file', '-e', `${effectiveBaseRef}^{commit}`], normWs);
    if (verifyRes.ok) {
      compareRef = effectiveBaseRef;
    }
  }
  if (!compareRef) {
    for (const fallbackRef of ['@{upstream}', 'origin/HEAD', 'origin/main', 'origin/master']) {
      const refRes = await runGit(['rev-parse', '--verify', '-q', fallbackRef], normWs);
      if (refRes.ok && refRes.stdout.trim()) {
        compareRef = refRes.stdout.trim();
        break;
      }
    }
  }

  if (compareRef) {
    const revListRes = await runGit(['rev-list', '--left-right', '--count', `${compareRef}...HEAD`], normWs);
    if (revListRes.ok) {
      const parts = revListRes.stdout.trim().split(/\s+/);
      if (parts.length === 2) {
        behindCount = Number.parseInt(parts[0], 10) || 0;
        aheadCount = Number.parseInt(parts[1], 10) || 0;
      }
    }
    const mbRes = await runGit(['merge-base', compareRef, 'HEAD'], normWs);
    if (mbRes.ok && mbRes.stdout.trim()) {
      const diffRes = await runGit(['diff', '--name-only', '-z', mbRes.stdout.trim(), 'HEAD', '--'], normWs);
      if (diffRes.ok) {
        for (const f of diffRes.stdout.split('\0')) {
          if (f.trim()) changedSet.add(f.trim().replace(/\\/g, '/'));
        }
      }
    }
  }

  const unmergedRisk =
    parsedStatus.dirtyCount > 0 || parsedStatus.untrackedCount > 0 || aheadCount > 0;
  const statusError = !statusRes.ok
    ? truncateText(statusRes.stderr.trim() || 'git status failed', 200)
    : undefined;

  return {
    name: member.name,
    status: member.status,
    killed: member.killed,
    donePosted: member.donePosted,
    workspaceMode: member.workspaceMode,
    workspacePath: displayWs,
    exists: true,
    branch,
    headSha,
    fullHeadSha,
    dirtyCount: parsedStatus.dirtyCount,
    untrackedCount: parsedStatus.untrackedCount,
    aheadCount,
    behindCount,
    changedFiles: Array.from(changedSet).sort(),
    unmergedRisk,
    ...(statusError ? { error: statusError } : {})
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  };
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

// ---------------------------------------------------------------------------
// 5 Tool Implementations
// ---------------------------------------------------------------------------

export async function runSwarmList(
  args: Record<string, unknown>,
  homeDir?: string
): Promise<ToolResult> {
  const workspacePath = typeof args.workspacePath === 'string' && args.workspacePath.trim() ? args.workspacePath.trim() : undefined;
  const includeHistorical = args.includeHistorical === true;
  const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20;
  const limit = Math.max(1, Math.min(100, rawLimit));

  const discovered = await discoverAllSwarms(homeDir);
  const filteredByWs = workspacePath
    ? discovered.filter((s) => swarmMatchesWorkspace(s, workspacePath))
    : discovered;

  const summaries = await Promise.all(
    filteredByWs.map(async (s) => (await buildSwarmSummaryAndMembers(s)).listItem)
  );

  const filtered = includeHistorical ? summaries : summaries.filter((s) => s.active);
  filtered.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    return tb - ta;
  });

  const sliced = filtered.slice(0, limit);
  const payload = {
    totalMatched: filtered.length,
    includeHistorical,
    workspaceFilter: workspacePath ? toForwardSlashPath(workspacePath) : null,
    swarms: sliced
  };

  return {
    text: JSON.stringify(payload, null, 2),
    data: payload
  };
}

export async function runSwarmSnapshot(
  args: Record<string, unknown>,
  homeDir?: string
): Promise<ToolResult> {
  const swarmId = typeof args.swarmId === 'string' && args.swarmId.trim() ? args.swarmId.trim() : undefined;
  const workspacePath = typeof args.workspacePath === 'string' && args.workspacePath.trim() ? args.workspacePath.trim() : undefined;
  const rawTail = typeof args.tailMessages === 'number' && Number.isFinite(args.tailMessages) ? Math.floor(args.tailMessages) : 20;
  const tailMessages = Math.max(1, Math.min(100, rawTail));
  const channel = typeof args.channel === 'string' && args.channel.trim() ? normalizeChannelName(args.channel) : undefined;
  const sinceSeq = typeof args.sinceSeq === 'number' && Number.isFinite(args.sinceSeq) ? Math.floor(args.sinceSeq) : undefined;

  const swarm = await resolveTargetSwarm({ swarmId, workspacePath }, homeDir);
  if (!swarm) {
    return {
      text: JSON.stringify({ error: 'No matching AGY swarm found', swarmId: swarmId ?? null, workspacePath: workspacePath ?? null }),
      isError: true
    };
  }

  const built = await buildSwarmSummaryAndMembers(swarm);

  // Read optional plan.json and view.json (including narrator fallback dir)
  const planJson = await readJsonSafe<{
    goal?: { title?: string; line?: string };
    tasks?: Record<string, unknown>;
    threads?: unknown[];
  }>(path.join(swarm.swarmDir, 'plan.json'));

  let viewJson = await readJsonSafe<{
    headline?: string;
    phase?: string;
    attention?: unknown[];
  }>(path.join(swarm.swarmDir, 'view.json'));

  if (!viewJson) {
    const narratorMember = built.members.find((m) => m.name === 'narrator' || m.role === 'narrator');
    if (narratorMember?.conversationId) {
      viewJson = await readJsonSafe<{
        headline?: string;
        phase?: string;
        attention?: unknown[];
      }>(path.join(swarm.appDir, 'brain', narratorMember.conversationId, 'swarm_view', 'view.json'));
    }
  }

  let msgs = built.posts;
  if (channel) {
    msgs = msgs.filter((p) => p.channel.toLowerCase() === channel.toLowerCase());
  }
  if (sinceSeq !== undefined) {
    msgs = msgs.filter((p) => p.seq > sinceSeq);
  }
  const slicedMsgs = msgs.slice(-tailMessages).map((p) => ({
    ...p,
    text: truncateText(p.text, 1200)
  }));

  const snapshot: SwarmSnapshotResult = {
    swarmId: built.listItem.swarmId,
    title: built.listItem.title,
    backend: built.listItem.backend,
    workspacePaths: built.listItem.workspacePaths,
    active: built.listItem.active,
    headSeq: built.headSeq,
    updatedAt: built.listItem.updatedAt,
    channels: built.channels,
    plan: planJson
      ? {
          goalTitle: typeof planJson.goal?.title === 'string' ? truncateText(planJson.goal.title, 160) : undefined,
          goalLine: typeof planJson.goal?.line === 'string' ? truncateText(planJson.goal.line, 240) : undefined,
          threadCount: Array.isArray(planJson.threads) ? planJson.threads.length : undefined,
          taskCount: planJson.tasks && typeof planJson.tasks === 'object' ? Object.keys(planJson.tasks).length : undefined
        }
      : null,
    narrator: viewJson
      ? {
          headline: typeof viewJson.headline === 'string' ? truncateText(viewJson.headline, 180) : undefined,
          phase: typeof viewJson.phase === 'string' ? truncateText(viewJson.phase, 64) : undefined,
          attentionCount: Array.isArray(viewJson.attention) ? viewJson.attention.length : undefined
        }
      : null,
    counts: built.listItem.counts,
    systemAttention: built.systemAttention,
    members: built.members,
    messages: slicedMsgs,
    truncated: msgs.length > slicedMsgs.length
  };

  const capped = capSnapshotToBytes(snapshot, MAX_SNAPSHOT_BYTES);
  return {
    text: capped.json,
    data: capped.snapshot
  };
}

export async function runSwarmWorkerTranscript(
  args: Record<string, unknown>,
  homeDir?: string
): Promise<ToolResult> {
  const memberName = typeof args.memberName === 'string' ? args.memberName.trim() : '';
  if (!memberName) {
    return {
      text: JSON.stringify({ error: 'Missing required parameter: memberName' }),
      isError: true
    };
  }
  const swarmId = typeof args.swarmId === 'string' && args.swarmId.trim() ? args.swarmId.trim() : undefined;
  const workspacePath = typeof args.workspacePath === 'string' && args.workspacePath.trim() ? args.workspacePath.trim() : undefined;
  const rawMax = typeof args.maxSteps === 'number' && Number.isFinite(args.maxSteps) ? Math.floor(args.maxSteps) : 20;
  const maxSteps = Math.max(1, Math.min(100, rawMax));

  const swarm = await resolveTargetSwarm({ swarmId, workspacePath }, homeDir);
  if (!swarm) {
    return {
      text: JSON.stringify({ error: 'No matching AGY swarm found', swarmId: swarmId ?? null, workspacePath: workspacePath ?? null }),
      isError: true
    };
  }

  const rawMembers = swarm.membersFile.members ?? {};
  let resolvedName = memberName;
  let rawMember = rawMembers[memberName];

  if (!rawMember) {
    // Allow lookup by case-insensitive name or conversation_id
    const lower = memberName.toLowerCase();
    for (const [k, v] of Object.entries(rawMembers)) {
      if (k.toLowerCase() === lower || v.conversation_id === memberName) {
        resolvedName = k;
        rawMember = v;
        break;
      }
    }
  }

  if (!rawMember) {
    return {
      text: JSON.stringify({
        error: `Member "${memberName}" not found in swarm ${swarm.swarmId}`,
        availableMembers: Object.keys(rawMembers)
      }),
      isError: true
    };
  }

  const convId = typeof rawMember.conversation_id === 'string' ? rawMember.conversation_id : '';
  const analysis = await analyzeMemberTranscript(swarm.appDir, convId, maxSteps);
  const status = resolveMemberStatus(rawMember, analysis);

  const payload = {
    swarmId: swarm.swarmId,
    memberName: resolvedName,
    conversationId: convId,
    model: String(rawMember.applied_model || rawMember.model || rawMember.desired_model || ''),
    workspaceMode: normalizeWorkspaceMode(rawMember.workspace_mode),
    workspacePath: rawMember.workspace ? toForwardSlashPath(rawMember.workspace) : null,
    status,
    transcriptExists: analysis.exists,
    totalSteps: analysis.stepsCount,
    returnedSteps: analysis.steps.length,
    activity: status === 'killed' ? 'Killed' : analysis.activity || status,
    failure: status === 'killed' ? null : analysis.failure,
    lastUpdatedAt: analysis.lastUpdatedAt,
    steps: analysis.steps
  };

  return {
    text: JSON.stringify(payload, null, 2),
    data: payload
  };
}

export async function runSwarmWorktreeAudit(
  args: Record<string, unknown>,
  homeDir?: string
): Promise<ToolResult> {
  const swarmId = typeof args.swarmId === 'string' && args.swarmId.trim() ? args.swarmId.trim() : undefined;
  const workspacePath = typeof args.workspacePath === 'string' && args.workspacePath.trim() ? args.workspacePath.trim() : undefined;
  const explicitBaseRepo = typeof args.baseRepoPath === 'string' && args.baseRepoPath.trim() ? args.baseRepoPath.trim() : undefined;

  const swarm = await resolveTargetSwarm({ swarmId, workspacePath }, homeDir);
  if (!swarm) {
    return {
      text: JSON.stringify({ error: 'No matching AGY swarm found', swarmId: swarmId ?? null, workspacePath: workspacePath ?? null }),
      isError: true
    };
  }

  const built = await buildSwarmSummaryAndMembers(swarm);

  let baseRepoPath: string | null = explicitBaseRepo
    ? normalizeFsPath(explicitBaseRepo)
    : workspacePath
      ? normalizeFsPath(workspacePath)
      : swarm.workspacePaths[0]
        ? normalizeFsPath(swarm.workspacePaths[0])
        : null;

  const wtMembers = built.members.filter((m) => {
    if (m.workspaceMode === 'share' || m.workspaceMode === 'branch') return Boolean(m.workspacePath);
    if (m.workspacePath && baseRepoPath) {
      return normalizeCompareKey(m.workspacePath) !== normalizeCompareKey(baseRepoPath);
    }
    return Boolean(m.workspacePath);
  });

  if (!baseRepoPath) {
    for (const m of wtMembers) {
      if (m.workspacePath && (await isDirectory(normalizeFsPath(m.workspacePath)))) {
        baseRepoPath = await resolveBaseRepoFromWorktree(normalizeFsPath(m.workspacePath));
        if (baseRepoPath) break;
      }
    }
  }

  let baseHeadSha: string | null = null;
  if (baseRepoPath && (await isDirectory(baseRepoPath))) {
    const headRes = await runGit(['rev-parse', 'HEAD'], baseRepoPath);
    if (headRes.ok && headRes.stdout.trim()) {
      baseHeadSha = headRes.stdout.trim();
    }
  }

  const worktrees = await mapWithConcurrency(wtMembers, 4, (member) =>
    inspectSingleWorktree(member, baseRepoPath, baseHeadSha)
  );

  // Detect file collisions across existing non-killed worktrees
  const fileOwners = new Map<string, string[]>();
  for (const wt of worktrees) {
    if (!wt.exists || wt.killed) continue;
    for (const f of wt.changedFiles) {
      const list = fileOwners.get(f);
      if (list) {
        if (!list.includes(wt.name)) list.push(wt.name);
      } else {
        fileOwners.set(f, [wt.name]);
      }
    }
  }

  const collisions: WorktreeCollision[] = [];
  for (const [filePath, members] of fileOwners.entries()) {
    if (members.length >= 2) {
      collisions.push({ filePath, members: members.sort() });
    }
  }
  collisions.sort((a, b) => a.filePath.localeCompare(b.filePath));

  const unmergedMembers = worktrees
    .filter((wt) => wt.exists && wt.unmergedRisk)
    .map((wt) => wt.name);

  const errorMembers = worktrees
    .filter((wt) => wt.exists && Boolean(wt.error))
    .map((wt) => wt.name);

  const safeToKillAll =
    unmergedMembers.length === 0 && collisions.length === 0 && errorMembers.length === 0;

  let summary: string;
  if (worktrees.length === 0) {
    summary = 'No share/branch worker worktrees found for this swarm. Safe to kill.';
  } else if (safeToKillAll) {
    summary = `All ${worktrees.length} worker worktree(s) are clean and merged. Safe to run swarm kill.`;
  } else {
    const parts: string[] = [];
    if (unmergedMembers.length > 0) {
      parts.push(`Unmerged/dirty worktrees (${unmergedMembers.length}): ${unmergedMembers.join(', ')}`);
    }
    if (errorMembers.length > 0) {
      parts.push(`Inspection failed (${errorMembers.length}): ${errorMembers.join(', ')}`);
    }
    if (collisions.length > 0) {
      parts.push(`File collisions (${collisions.length}): ${collisions.slice(0, 5).map((c) => `${c.filePath} [${c.members.join(', ')}]`).join('; ')}`);
    }
    summary = `NOT safe to kill all workers before landing work. ${parts.join('. ')}.`;
  }

  const output: WorktreeAuditOutput = {
    swarmId: built.listItem.swarmId,
    title: built.listItem.title,
    baseRepoPath: baseRepoPath ? toForwardSlashPath(baseRepoPath) : null,
    worktrees,
    collisions,
    unmergedMembers,
    errorMembers,
    safeToKillAll,
    summary
  };

  return {
    text: JSON.stringify(output, null, 2),
    data: output
  };
}

export async function runSwarmBriefBuilder(
  args: Record<string, unknown>,
  homeDir?: string
): Promise<ToolResult> {
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
  if (!name || !goal) {
    return {
      text: JSON.stringify({ error: 'Both "name" and "goal" are required non-empty strings.' }),
      isError: true
    };
  }

  const ownedPaths = Array.isArray(args.ownedPaths)
    ? args.ownedPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
    : [];
  const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : null;
  const rawMode = typeof args.workspaceMode === 'string' ? args.workspaceMode.trim() : 'inherit';
  if (rawMode !== 'inherit' && rawMode !== 'share' && rawMode !== 'branch') {
    return {
      text: JSON.stringify({ error: `Invalid workspaceMode "${rawMode}". Expected "inherit", "share", or "branch".` }),
      isError: true
    };
  }
  const workspaceMode: WorkspaceMode = rawMode;
  const reviewer = typeof args.reviewer === 'string' && args.reviewer.trim() ? args.reviewer.trim().replace(/^@/, '') : null;
  const includeAgyFast = args.includeAgyFast !== false;
  const customRules = typeof args.customRules === 'string' && args.customRules.trim() ? args.customRules.trim() : null;

  const agyFastCliPath = includeAgyFast ? await detectAgyFastCliPath(homeDir) : null;

  const lines: string[] = [];
  lines.push(`You are \`${name}\`.`);
  lines.push('');
  lines.push('### Goal');
  lines.push(goal);

  if (ownedPaths.length > 0) {
    lines.push('');
    lines.push('### Owned Files (STRICT — create/edit ONLY these paths)');
    for (const p of ownedPaths) {
      lines.push(`- \`${p}\``);
    }
  }

  lines.push('');
  lines.push('### Workspace & Git Rules');
  if (workspaceMode === 'inherit') {
    lines.push('- Shared workspace (`inherit`): NEVER run `git checkout`, `git reset`, `git clean`, or `git commit`.');
    lines.push('- NEVER modify files outside your owned paths.');
  } else {
    lines.push(`- Isolated worktree (\`${workspaceMode}\`): work only inside your own working copy.`);
    lines.push('- Commit all changes cleanly on your branch before posting `[done]`, and include the branch name and commit SHA.');
    lines.push('- Do NOT push to any remote unless explicitly instructed; coordinator/integrator will land your branch before `swarm kill`.');
  }

  if (includeAgyFast) {
    lines.push('');
    lines.push('### Fast Tooling');
    if (agyFastCliPath) {
      lines.push(`- Use parallel ranged \`read_file\` (<=200 lines) and \`node "${agyFastCliPath}" --cli ...\` for fast batch search/outlines.`);
    } else {
      lines.push('- Use parallel ranged `read_file` (<=200 lines) and batch independent reads/writes in the same turn (`agy-fast` CLI not found in `~/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs`).');
    }
  }

  if (customRules) {
    lines.push('');
    lines.push('### Custom Rules');
    lines.push(customRules);
  }

  lines.push('');
  lines.push('### Delivery');
  if (reviewer) {
    lines.push(`- Run targeted verification tests, then post your result to \`@${reviewer}\` (do NOT tag \`@coordinator\` on review handoffs).`);
    lines.push(`- Address all review feedback from \`@${reviewer}\`, then post \`[done]\` to \`@coordinator\` summarizing verified changes.`);
  } else {
    lines.push('- Run targeted verification tests, then post `[done]` to `@coordinator` summarizing verified changes.');
  }

  const brief = lines.join('\n');
  const swarmAddArgs: BriefBuilderOutput['swarmAddArgs'] = {
    action: 'add',
    name,
    workspace: workspaceMode,
    brief
  };
  if (model) {
    swarmAddArgs.model = model;
  }

  const output: BriefBuilderOutput = {
    name,
    model,
    workspaceMode,
    agyFastDetected: Boolean(agyFastCliPath),
    agyFastCliPath,
    brief,
    swarmAddArgs
  };

  return {
    text: JSON.stringify(output, null, 2),
    data: output
  };
}

// ---------------------------------------------------------------------------
// MCP Tool Registry & Stdio JSON-RPC 2.0 Server
// ---------------------------------------------------------------------------

export const MCP_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'swarm_list',
    description:
      'List Google Antigravity (/swarm) sessions discovered on disk across ~/.gemini/<product>/brain, with active/historical filtering and member status counts.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string', description: 'Optional workspace path filter.' },
        includeHistorical: {
          type: 'boolean',
          description: 'Include completed/historical swarms where all workers are killed (default false).'
        },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max swarms to return (default 20).' }
      }
    }
  },
  {
    name: 'swarm_snapshot',
    description:
      'Get a bounded (<=16KB) live snapshot of an AGY swarm: roster statuses, board channels, tail messages, plan/narrator summary, and system attention alerts (429 quota, stalls, errors).',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Target swarm conversation ID (defaults to latest active swarm).' },
        workspacePath: { type: 'string', description: 'Optional workspace path to resolve the target swarm.' },
        tailMessages: { type: 'integer', minimum: 1, maximum: 100, description: 'Number of tail board messages (default 20).' },
        channel: { type: 'string', description: 'Optional board channel filter (e.g. "main").' },
        sinceSeq: { type: 'integer', minimum: 0, description: 'Only include board messages with seq > sinceSeq.' }
      }
    }
  },
  {
    name: 'swarm_worker_transcript',
    description:
      'Inspect recent transcript steps, current activity, parked/working state, and quota/error failures for a specific AGY swarm member.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Target swarm ID (optional if workspacePath or single active swarm).' },
        workspacePath: { type: 'string', description: 'Optional workspace path to resolve the target swarm.' },
        memberName: { type: 'string', description: 'Roster name (or conversation ID) of the swarm member.' },
        maxSteps: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum recent steps to return (default 20).' }
      },
      required: ['memberName']
    }
  },
  {
    name: 'swarm_worktree_audit',
    description:
      'Audit ephemeral share/branch git worktrees of an AGY swarm for dirty files, ahead commits, cross-worker file collisions, and whether it is safeToKillAll before swarm kill.',
    inputSchema: {
      type: 'object',
      properties: {
        swarmId: { type: 'string', description: 'Target swarm ID (optional).' },
        workspacePath: { type: 'string', description: 'Optional workspace path to resolve the target swarm.' },
        baseRepoPath: { type: 'string', description: 'Optional base git repository path for merge-base / ahead comparison.' }
      }
    }
  },
  {
    name: 'swarm_brief_builder',
    description:
      'Generate a structured AGY swarm worker brief with strict file ownership, workspace/git safety rules, auto-detected agy-fast CLI bootstrap, and reviewer handoff instructions.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Worker roster name.' },
        goal: { type: 'string', description: 'Clear task goal and acceptance criteria.' },
        ownedPaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Strict list of file/directory paths owned by this worker.'
        },
        model: { type: 'string', description: 'Optional model pin (e.g. gemini-4-neon-xhigh or gemini-4-carbon-high).' },
        workspaceMode: {
          type: 'string',
          enum: ['inherit', 'share', 'branch'],
          description: 'Worker workspace mode (default inherit).'
        },
        reviewer: { type: 'string', description: 'Optional peer verifier roster name.' },
        includeAgyFast: { type: 'boolean', description: 'Include auto-detected agy-fast CLI bootstrap (default true).' },
        customRules: { type: 'string', description: 'Optional additional project/task rules.' }
      },
      required: ['name', 'goal']
    }
  }
];

export async function dispatchToolCall(
  name: string,
  args: Record<string, unknown>,
  homeDir?: string
): Promise<ToolResult | null> {
  switch (name) {
    case 'swarm_list':
      return runSwarmList(args, homeDir);
    case 'swarm_snapshot':
      return runSwarmSnapshot(args, homeDir);
    case 'swarm_worker_transcript':
      return runSwarmWorkerTranscript(args, homeDir);
    case 'swarm_worktree_audit':
      return runSwarmWorktreeAudit(args, homeDir);
    case 'swarm_brief_builder':
      return runSwarmBriefBuilder(args, homeDir);
    default:
      return null;
  }
}

export class McpStdioServer {
  private readonly homeDir?: string;
  private inFlight = 0;
  private stdinEnded = false;

  constructor(options?: { homeDir?: string }) {
    this.homeDir = options?.homeDir;
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      };
    }

    const msg = raw as JsonRpcRequest;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? (msg.id as string | number | null) : null;

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
      return {
        jsonrpc: '2.0',
        id: hasId ? id : null,
        error: { code: -32600, message: 'Invalid Request: expected jsonrpc 2.0 and method' }
      };
    }

    const method = msg.method;
    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    // Notifications (no id) produce no JSON-RPC response
    if (!hasId || method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      const requestedVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION
          }
        }
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOL_DEFINITIONS
        }
      };
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: missing tool name' }
        };
      }
      const rawArgs = params.arguments;
      if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: arguments must be an object' }
        };
      }
      const toolArgs = (rawArgs as Record<string, unknown> | undefined) ?? {};
      try {
        const result = await dispatchToolCall(toolName, toolArgs, this.homeDir);
        if (result === null) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${toolName}` }
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: result.text }],
            ...(result.isError ? { isError: true } : {})
          }
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true
          }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }

  listen(input: Readable = process.stdin, output: Writable = process.stdout, onExit?: () => void): void {
    let buffer = Buffer.alloc(0);
    let discardingOversizedLine = false;
    let drainExitCalled = false;

    const triggerExit = (): void => {
      if (drainExitCalled) return;
      drainExitCalled = true;
      onExit?.();
    };

    const writePayload = (payload: unknown, useContentLength: boolean): void => {
      const serialized = JSON.stringify(payload);
      if (useContentLength) {
        const byteLen = Buffer.byteLength(serialized, 'utf8');
        output.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
      } else {
        output.write(`${serialized}\n`);
      }
    };

    const dispatchJsonText = (jsonText: string, useContentLength: boolean): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        writePayload(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          useContentLength
        );
        return;
      }

      this.inFlight += 1;
      const done = (): void => {
        this.inFlight -= 1;
        if (this.stdinEnded && this.inFlight === 0) {
          triggerExit();
        }
      };

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writePayload(
            { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
            useContentLength
          );
          done();
          return;
        }
        void Promise.all(parsed.map((item) => this.handleMessage(item)))
          .then((responses) => {
            const nonNull = responses.filter((r): r is JsonRpcResponse => r !== null);
            if (nonNull.length > 0) {
              writePayload(nonNull, useContentLength);
            }
          })
          .finally(done);
        return;
      }

      void this.handleMessage(parsed)
        .then((response) => {
          if (response !== null) {
            writePayload(response, useContentLength);
          }
        })
        .finally(done);
    };

    const drainBuffer = (): void => {
      while (buffer.length > 0) {
        if (discardingOversizedLine) {
          const nlIdx = buffer.indexOf(10);
          if (nlIdx === -1) {
            buffer = Buffer.alloc(0);
            break;
          }
          discardingOversizedLine = false;
          buffer = nlIdx + 1 >= buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(nlIdx + 1));
          continue;
        }

        let offset = 0;
        while (offset < buffer.length && (buffer[offset] === 10 || buffer[offset] === 13)) {
          offset++;
        }
        if (offset > 0) {
          buffer = buffer.subarray(offset);
          if (buffer.length === 0) break;
        }

        const probe = buffer.subarray(0, 16).toString('latin1').toLowerCase();
        if (probe.startsWith('content-length:') || probe.startsWith('content-type:')) {
          const headerScan = buffer.subarray(0, Math.min(buffer.length, 16384)).toString('latin1');
          const sepMatch = /\r?\n\r?\n/.exec(headerScan);
          if (!sepMatch) {
            if (buffer.length >= 16384) {
              writePayload(
                { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: header too large' } },
                true
              );
              buffer = Buffer.alloc(0);
            }
            break;
          }

          const sepIdx = sepMatch.index;
          const sepLen = sepMatch[0].length;
          const headerText = headerScan.slice(0, sepIdx);
          const clMatches = [...headerText.matchAll(/^content-length:[ \t]*(\d+)[ \t]*\r?$/gim)];
          if (clMatches.length !== 1) {
            writePayload(
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: invalid Content-Length header' } },
              true
            );
            buffer = buffer.subarray(sepIdx + sepLen);
            continue;
          }

          const contentLength = Number(clMatches[0][1]);
          if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > MAX_FRAME_BYTES) {
            writePayload(
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: Content-Length out of bounds' } },
              true
            );
            buffer = Buffer.alloc(0);
            break;
          }

          const bodyStart = sepIdx + sepLen;
          if (buffer.length < bodyStart + contentLength) {
            break;
          }

          const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
          buffer = buffer.subarray(bodyStart + contentLength);
          dispatchJsonText(bodyText, true);
          continue;
        }

        // Line-delimited JSON-RPC (NDJSON)
        const newlineIdx = buffer.indexOf(10);
        if (newlineIdx === -1) {
          const pendingLen = buffer.length > 0 && buffer[buffer.length - 1] === 13 ? buffer.length - 1 : buffer.length;
          if (pendingLen > MAX_FRAME_BYTES) {
            writePayload(
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: message too large' } },
              false
            );
            discardingOversizedLine = true;
            buffer = Buffer.alloc(0);
          }
          break;
        }

        const lineLen = newlineIdx > 0 && buffer[newlineIdx - 1] === 13 ? newlineIdx - 1 : newlineIdx;
        if (lineLen > MAX_FRAME_BYTES) {
          writePayload(
            { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: message too large' } },
            false
          );
          buffer = newlineIdx + 1 >= buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(newlineIdx + 1));
          continue;
        }

        const lineText = buffer.subarray(0, newlineIdx).toString('utf8').trim();
        buffer = buffer.subarray(newlineIdx + 1);
        if (lineText.length > 0) {
          dispatchJsonText(lineText, false);
        }
      }
    };

    input.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]);
      drainBuffer();
    });

    const handleClose = (flushTrailing: boolean): void => {
      if (this.stdinEnded) return;
      const wasDiscarding = discardingOversizedLine;
      discardingOversizedLine = false;
      const remaining = flushTrailing && !wasDiscarding ? buffer.toString('utf8').trim() : '';
      buffer = Buffer.alloc(0);
      this.stdinEnded = true;
      if (flushTrailing && remaining.length > 0) {
        const lower = remaining.toLowerCase();
        if (!lower.startsWith('content-length:') && !lower.startsWith('content-type:')) {
          dispatchJsonText(remaining, false);
        }
      }
      if (this.inFlight === 0) {
        triggerExit();
      }
    };

    input.on('end', () => handleClose(true));
    input.on('close', () => handleClose(false));
    input.on('error', () => handleClose(false));
  }
}

// ---------------------------------------------------------------------------
// --cli Mode
// ---------------------------------------------------------------------------

function formatCliHelp(): string {
  return [
    `${SERVER_NAME} v${SERVER_VERSION} — AGY Swarm Bridge MCP Server & CLI`,
    '',
    'Usage:',
    '  node dist/mcp-server.mjs                       # Start MCP stdio server (NDJSON & Content-Length)',
    '  node dist/mcp-server.mjs --cli <subcommand> [options]',
    '',
    'Subcommands:',
    '  list        List swarms [--workspace <p>] [--include-historical] [--limit <n>] [--json]',
    '  snapshot    Swarm snapshot (<=16KB) [--swarm <id>] [--workspace <p>] [--tail <n>] [--channel <c>] [--since <seq>] [--json]',
    '  transcript  Worker transcript --member <m> [--swarm <id>] [--workspace <p>] [--max-steps <n>] [--json]',
    '  audit       Audit share/branch git worktrees [--swarm <id>] [--workspace <p>] [--base-repo <p>] [--json]',
    '  brief       Build worker brief --name <n> --goal <g> [--owned <p1,p2>] [--model <m>] [--workspace-mode <inherit|share|branch>] [--reviewer <r>] [--no-agy-fast] [--custom-rules <text>] [--json]'
  ].join('\n');
}

function parseCliFlags(args: string[]): { flags: Record<string, string | boolean>; positional: string[]; error?: string } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const booleanFlags = new Set(['json', 'include-historical', 'no-agy-fast', 'help', 'h']);

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
        continue;
      }
      const key = token.slice(2);
      if (booleanFlags.has(key)) {
        flags[key] = true;
      } else {
        const next = args[i + 1];
        if (next === undefined || next.startsWith('--')) {
          return { flags, positional, error: `Flag --${key} requires a value` };
        }
        flags[key] = next;
        i += 1;
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positional.push(token);
    }
  }
  return { flags, positional };
}

function formatHumanCliOutput(subcommand: string, result: ToolResult): string {
  if (result.isError || !result.data || typeof result.data !== 'object') {
    return result.text;
  }
  if (subcommand === 'list') {
    const d = result.data as { swarms: SwarmListItem[]; totalMatched: number };
    if (d.swarms.length === 0) return 'No matching swarms found.';
    return d.swarms
      .map(
        (s) =>
          `[${s.active ? 'ACTIVE' : 'HIST'}] ${s.swarmId} | ${s.title} | working=${s.counts.working} waiting=${s.counts.waiting} killed=${s.counts.killed} | #${s.headSeq}`
      )
      .join('\n');
  }
  if (subcommand === 'snapshot') {
    const s = result.data as SwarmSnapshotResult;
    const lines = [
      `Swarm: ${s.title} (${s.swarmId}) [${s.active ? 'ACTIVE' : 'HISTORICAL'}] #${s.headSeq}`,
      `Members: working=${s.counts.working} waiting=${s.counts.waiting} stopped=${s.counts.stopped} killed=${s.counts.killed}`
    ];
    if (s.systemAttention.length > 0) {
      lines.push('Attention:');
      for (const a of s.systemAttention) {
        lines.push(`  - [${a.kind}] ${a.member ? `${a.member}: ` : ''}${a.message}`);
      }
    }
    if (s.messages.length > 0) {
      lines.push('Recent Board Messages:');
      for (const m of s.messages) {
        lines.push(`  #${m.seq} ${m.agent} (#${m.channel}): ${truncateText(m.text.replace(/\s+/g, ' '), 140)}`);
      }
    }
    return lines.join('\n');
  }
  if (subcommand === 'transcript') {
    const d = result.data as {
      memberName: string;
      status: string;
      totalSteps: number;
      activity: string;
      failure: MemberFailure | null;
      steps: TranscriptStepSummary[];
    };
    const lines = [
      `Member: ${d.memberName} [${d.status}] steps=${d.totalSteps} activity="${d.activity}"`
    ];
    if (d.failure) {
      lines.push(`Failure [${d.failure.kind}]: ${d.failure.message}`);
    }
    for (const st of d.steps) {
      const tools = st.toolCalls?.length ? ` tools=[${st.toolCalls.join(',')}]` : '';
      const err = st.error ? ` ERROR=${st.error}` : '';
      lines.push(`  #${st.stepIndex} ${st.type} (${st.status})${tools}${err}`);
    }
    return lines.join('\n');
  }
  if (subcommand === 'audit') {
    const d = result.data as WorktreeAuditOutput;
    const lines = [
      `Worktree Audit: ${d.title} (${d.swarmId})`,
      `Base Repo: ${d.baseRepoPath ?? 'unknown'} | safeToKillAll=${String(d.safeToKillAll)}`,
      d.summary
    ];
    for (const wt of d.worktrees) {
      lines.push(
        `  - ${wt.name} [${wt.workspaceMode}] exists=${wt.exists} branch=${wt.branch ?? 'detached'} +${wt.aheadCount}/-${wt.behindCount} dirty=${wt.dirtyCount} untracked=${wt.untrackedCount} risk=${wt.unmergedRisk}`
      );
    }
    if (d.collisions.length > 0) {
      lines.push('Collisions:');
      for (const c of d.collisions) {
        lines.push(`  ! ${c.filePath}: ${c.members.join(', ')}`);
      }
    }
    return lines.join('\n');
  }
  if (subcommand === 'brief') {
    const d = result.data as BriefBuilderOutput;
    return d.brief;
  }
  return result.text;
}

export async function runCli(
  argv: string[],
  io?: { stdout?: Writable; stderr?: Writable; homeDir?: string }
): Promise<number> {
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const homeDir = io?.homeDir;

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    stdout.write(`${formatCliHelp()}\n`);
    return 0;
  }

  const subcommand = argv[0];
  const parsed = parseCliFlags(argv.slice(1));
  if (parsed.error) {
    stderr.write(`Error: ${parsed.error}\n`);
    return 1;
  }
  if (parsed.flags.help) {
    stdout.write(`${formatCliHelp()}\n`);
    return 0;
  }

  const flags = parsed.flags;
  const asJson = flags.json === true;
  const strFlag = (k: string): string | undefined =>
    typeof flags[k] === 'string' ? (flags[k] as string) : undefined;
  const numFlag = (k: string): number | undefined => {
    const raw = strFlag(k);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  let result: ToolResult;
  if (subcommand === 'list') {
    result = await runSwarmList(
      {
        workspacePath: strFlag('workspace'),
        includeHistorical: flags['include-historical'] === true,
        limit: numFlag('limit')
      },
      homeDir
    );
  } else if (subcommand === 'snapshot') {
    result = await runSwarmSnapshot(
      {
        swarmId: strFlag('swarm'),
        workspacePath: strFlag('workspace'),
        tailMessages: numFlag('tail'),
        channel: strFlag('channel'),
        sinceSeq: numFlag('since')
      },
      homeDir
    );
  } else if (subcommand === 'transcript') {
    result = await runSwarmWorkerTranscript(
      {
        swarmId: strFlag('swarm'),
        workspacePath: strFlag('workspace'),
        memberName: strFlag('member') ?? parsed.positional[0] ?? '',
        maxSteps: numFlag('max-steps')
      },
      homeDir
    );
  } else if (subcommand === 'audit') {
    result = await runSwarmWorktreeAudit(
      {
        swarmId: strFlag('swarm'),
        workspacePath: strFlag('workspace'),
        baseRepoPath: strFlag('base-repo')
      },
      homeDir
    );
  } else if (subcommand === 'brief') {
    const ownedRaw = strFlag('owned');
    const ownedPaths = ownedRaw
      ? ownedRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    result = await runSwarmBriefBuilder(
      {
        name: strFlag('name') ?? '',
        goal: strFlag('goal') ?? '',
        ownedPaths,
        model: strFlag('model'),
        workspaceMode: strFlag('workspace-mode') ?? 'inherit',
        reviewer: strFlag('reviewer'),
        includeAgyFast: flags['no-agy-fast'] !== true,
        customRules: strFlag('custom-rules')
      },
      homeDir
    );
  } else {
    stderr.write(`Error: Unknown --cli subcommand "${subcommand}". Run with --cli --help for usage.\n`);
    return 1;
  }

  if (result.isError) {
    stderr.write(`${result.text}\n`);
    return 1;
  }

  if (asJson) {
    stdout.write(`${result.text}\n`);
  } else {
    stdout.write(`${formatHumanCliOutput(subcommand, result)}\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    let resolvedEntry = path.resolve(entry);
    let selfPath = fileURLToPath(import.meta.url);
    try {
      resolvedEntry = realpathSync(resolvedEntry);
    } catch {
      // ignore
    }
    try {
      selfPath = realpathSync(selfPath);
    } catch {
      // ignore
    }
    if (process.platform === 'win32') {
      return resolvedEntry.toLowerCase() === selfPath.toLowerCase();
    }
    return resolvedEntry === selfPath;
  } catch {
    return false;
  }
}

function main(): void {
  const args = process.argv.slice(2);
  if (args[0] === '--cli') {
    void runCli(args.slice(1))
      .then((code) => {
        process.exitCode = code;
      })
      .catch((err) => {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
      });
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`${formatCliHelp()}\n`);
    return;
  }

  const server = new McpStdioServer();
  let flushing = false;

  const exitNow = (): void => {
    process.exit(0);
  };

  const flushAndExit = (): void => {
    if (flushing) return;
    flushing = true;
    const timer = setTimeout(exitNow, 150) as unknown as { unref?: () => void };
    timer.unref?.();
    try {
      process.stdout.end(exitNow);
    } catch {
      exitNow();
    }
  };

  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (
      flushing ||
      err.code === 'EPIPE' ||
      err.code === 'EOF' ||
      err.code === 'ECONNRESET' ||
      err.code === 'ERR_STREAM_DESTROYED' ||
      err.code === 'ERR_STREAM_WRITE_AFTER_END'
    ) {
      exitNow();
    }
  });

  process.on('SIGINT', exitNow);
  process.on('SIGTERM', exitNow);
  if (process.platform === 'win32') {
    process.on('SIGBREAK', exitNow);
  }

  server.listen(process.stdin, process.stdout, flushAndExit);
}

if (isDirectExecution()) {
  main();
}
