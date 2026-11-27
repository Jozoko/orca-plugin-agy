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
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const MAX_SNAPSHOT_BYTES = 16384;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_DISCARD_BYTES = 64 * 1024 * 1024;
const BOARD_TAIL_BYTES = 512 * 1024;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 8;
const DEFAULT_MAX_PENDING_REQUESTS = 64;
const GIT_TIMEOUT_MS = 10000;
const GIT_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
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
  oversizedTerminalRecord?: boolean;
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
  statusVerified: boolean;
  ancestryVerified: boolean;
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

const WINDOWS_DRIVE_PREFIX = /^([A-Za-z]):(\/|$)/;
const LEADING_SLASH_DRIVE = /^\/+([A-Za-z]:(?:\/|$))/;
const WINDOWS_UNC_PREFIX = /^\/\/[^/]+\/[^/]+/;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/%([0-9A-Fa-f]{2})/g, (match, hex: string) => {
      try {
        return decodeURIComponent(`%${hex}`);
      } catch {
        return match;
      }
    });
  }
}

export function fileUriToFsPath(uri: string): string {
  const trimmed = typeof uri === 'string' ? uri.trim() : '';
  if (!trimmed) return '';
  if (!/^file:/i.test(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const decodedPath = safeDecodeURIComponent(parsed.pathname);
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return `//${parsed.hostname}${decodedPath}`;
    }
    return decodedPath.replace(LEADING_SLASH_DRIVE, '$1');
  } catch {
    let raw = trimmed.replace(/^file:\/\//i, '');
    if (raw.toLowerCase().startsWith('localhost/')) {
      raw = raw.slice('localhost'.length);
    }
    const decoded = safeDecodeURIComponent(raw);
    if (decoded.startsWith('/')) {
      return decoded.replace(LEADING_SLASH_DRIVE, '$1');
    }
    if (/^[A-Za-z]:[\\/]/.test(decoded)) {
      return decoded;
    }
    return `//${decoded}`;
  }
}

export function normalizeFsPath(rawPath: string): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return '';
  const unwrapped = /^file:/i.test(trimmed) ? fileUriToFsPath(trimmed) : trimmed;
  const isUnc =
    (unwrapped.startsWith('\\\\') && !unwrapped.startsWith('\\\\\\')) ||
    (unwrapped.startsWith('//') && !unwrapped.startsWith('///'));

  let slashPath = unwrapped.replace(/\\/g, '/');

  if (isUnc) {
    const uncBody = slashPath.replace(/^\/+/, '');
    const parts = uncBody.split('/');
    const host = parts[0] ?? '';
    const share = parts[1] ?? '';
    const rest = parts.slice(2).join('/');
    if (!host || !share) {
      const clean = uncBody.replace(/\/+$/, '');
      return process.platform === 'win32' ? `\\\\${clean.replace(/\//g, '\\')}` : `//${clean}`;
    }
    const normalizedRest = rest ? path.posix.normalize(`/${rest}`) : '';
    const cleanRest = normalizedRest === '/' ? '' : normalizedRest.replace(/\/+$/, '');
    const uncFwd = `//${host}/${share}${cleanRest}`;
    return process.platform === 'win32' ? uncFwd.replace(/\//g, '\\') : uncFwd;
  }

  // AGY members.json writes Windows worktree paths with a leading slash: /C:/Users/...
  slashPath = slashPath.replace(LEADING_SLASH_DRIVE, '$1');

  const driveMatch = WINDOWS_DRIVE_PREFIX.exec(slashPath);
  if (driveMatch) {
    const driveLetter = driveMatch[1].toUpperCase();
    const rest = slashPath.slice(2);
    const normalizedRest = path.posix.normalize(rest.startsWith('/') ? rest : `/${rest}`);
    const driveFwd =
      normalizedRest === '/' || normalizedRest === '.'
        ? `${driveLetter}:/`
        : `${driveLetter}:${normalizedRest.replace(/\/+$/, '')}`;
    return process.platform === 'win32' ? driveFwd.replace(/\//g, '\\') : driveFwd;
  }

  const normalized = path.posix.normalize(slashPath);
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '');
}

export function toForwardSlashPath(rawPath: string): string {
  const norm = normalizeFsPath(rawPath);
  return norm.replace(/\\/g, '/');
}

function isWindowsStyleFwdPath(fwdPath: string): boolean {
  return WINDOWS_DRIVE_PREFIX.test(fwdPath) || WINDOWS_UNC_PREFIX.test(fwdPath);
}

function isFilesystemRootFwd(fwdPath: string): boolean {
  return fwdPath === '/' || /^[A-Za-z]:\/$/.test(fwdPath);
}

export function normalizeCompareKey(rawPath: string): string {
  const fwd = toForwardSlashPath(rawPath);
  if (!fwd) return '';
  const stripped = fwd.length > 1 && !/^[A-Za-z]:\/$/.test(fwd) ? fwd.replace(/\/+$/, '') : fwd;
  if (isWindowsStyleFwdPath(stripped) || process.platform === 'win32') {
    return stripped.toLowerCase();
  }
  return stripped;
}

export function pathsMatchOrContained(workspacePath: string, candidatePath: string): boolean {
  const fwdA = toForwardSlashPath(workspacePath);
  const fwdB = toForwardSlashPath(candidatePath);
  if (!fwdA || !fwdB) return false;
  const winA = isWindowsStyleFwdPath(fwdA);
  const winB = isWindowsStyleFwdPath(fwdB);
  if (winA !== winB) return false;

  const a = normalizeCompareKey(fwdA);
  const b = normalizeCompareKey(fwdB);
  if (!a || !b) return false;
  if (a === b) return true;
  const isStrictSub = (parent: string, child: string): boolean => {
    if (isFilesystemRootFwd(parent)) return false;
    const prefix = parent.endsWith('/') ? parent : `${parent}/`;
    return child.startsWith(prefix);
  };
  return isStrictSub(a, b) || isStrictSub(b, a);
}

async function isPathWithinRealDir(baseDir: string, candidatePath: string): Promise<string | null> {
  try {
    const realBase = await fs.realpath(baseDir);
    const realTarget = await fs.realpath(candidatePath);
    const baseKey = normalizeCompareKey(realBase);
    const targetKey = normalizeCompareKey(realTarget);
    if (!baseKey || !targetKey) return null;
    if (targetKey === baseKey) return realTarget;
    const prefix = baseKey.endsWith('/') ? baseKey : `${baseKey}/`;
    return targetKey.startsWith(prefix) ? realTarget : null;
  } catch {
    return null;
  }
}

async function pathsReferToSameDirectory(a: string, b: string): Promise<boolean> {
  const keyA = normalizeCompareKey(a);
  const keyB = normalizeCompareKey(b);
  if (keyA && keyB && keyA === keyB) return true;
  try {
    const [realA, realB] = await Promise.all([fs.realpath(a), fs.realpath(b)]);
    return normalizeCompareKey(realA) === normalizeCompareKey(realB);
  } catch {
    return false;
  }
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

interface TailReadResult {
  text: string;
  mtimeMs: number;
  size: number;
  truncatedStart: boolean;
  startsAtLineBoundary: boolean;
  noNewlineInTruncatedWindow: boolean;
}

async function readTailUtf8(filePath: string, maxBytes: number): Promise<TailReadResult | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, 'r');
    const st = await fh.stat();
    const size = st.size;
    const start = size > maxBytes ? size - maxBytes : 0;
    const length = size - start;
    if (length <= 0) {
      return {
        text: '',
        mtimeMs: st.mtimeMs,
        size,
        truncatedStart: false,
        startsAtLineBoundary: true,
        noNewlineInTruncatedWindow: false
      };
    }

    const hasPrev = start > 0;
    const readOffset = hasPrev ? start - 1 : 0;
    const readLength = length + (hasPrev ? 1 : 0);
    const buf = Buffer.allocUnsafe(readLength);
    let totalRead = 0;
    while (totalRead < readLength) {
      const { bytesRead } = await fh.read(buf, totalRead, readLength - totalRead, readOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }

    const prevByte = hasPrev && totalRead > 0 ? buf[0] : null;
    const dataBuf = hasPrev ? buf.subarray(1, totalRead) : buf.subarray(0, totalRead);
    const startsAtLineBoundary = !hasPrev || prevByte === 0x0a;

    if (startsAtLineBoundary) {
      return {
        text: dataBuf.toString('utf8'),
        mtimeMs: st.mtimeMs,
        size,
        truncatedStart: hasPrev,
        startsAtLineBoundary: true,
        noNewlineInTruncatedWindow: false
      };
    }

    // Window started mid-line: discard bytes up to and including the first LF cleanly
    const firstNl = dataBuf.indexOf(0x0a);
    if (firstNl === -1) {
      return {
        text: '',
        mtimeMs: st.mtimeMs,
        size,
        truncatedStart: true,
        startsAtLineBoundary: false,
        noNewlineInTruncatedWindow: true
      };
    }

    return {
      text: dataBuf.subarray(firstNl + 1).toString('utf8'),
      mtimeMs: st.mtimeMs,
      size,
      truncatedStart: true,
      startsAtLineBoundary: false,
      noNewlineInTruncatedWindow: false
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

export function isSafePathSegment(segment: string): boolean {
  return Boolean(segment) && segment !== '.' && segment !== '..' && /^[a-zA-Z0-9._-]+$/.test(segment);
}

function validateSwarmIdInput(raw: string):
  | { ok: true; appDirFilter?: string; idPart: string }
  | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Invalid swarmId: empty identifier' };
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0') || trimmed.includes('..')) {
    return { ok: false, error: `Invalid swarmId "${trimmed}": path-like identifiers are not allowed` };
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1) {
    // Reject multiple colons or Windows drive-letter style like "C:"
    if (trimmed.indexOf(':', colonIdx + 1) !== -1) {
      return { ok: false, error: `Invalid swarmId "${trimmed}": unsafe identifier format` };
    }
    const appPart = trimmed.slice(0, colonIdx);
    const idPart = trimmed.slice(colonIdx + 1);
    if (appPart.length <= 1 || !isSafePathSegment(appPart) || !isSafePathSegment(idPart)) {
      return { ok: false, error: `Invalid swarmId "${trimmed}": unsafe composite identifier` };
    }
    return { ok: true, appDirFilter: appPart, idPart };
  }
  if (!isSafePathSegment(trimmed)) {
    return { ok: false, error: `Invalid swarmId "${trimmed}": unsafe characters in identifier` };
  }
  return { ok: true, idPart: trimmed };
}

function parseBoardLines(
  lines: readonly string[],
  state: {
    posts: BoardPost[];
    seqToIndex: Map<number, number>;
    channelSet: Set<string>;
    headSeq: number;
    minSeq: number;
  },
  sinceSeq?: number
): void {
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
    const hasExplicitSeq = typeof obj.seq === 'number' && Number.isFinite(obj.seq);
    const seq = hasExplicitSeq ? obj.seq as number : state.headSeq + 1;
    const agent = typeof obj.agent === 'string' ? obj.agent : 'unknown';
    const text = typeof obj.text === 'string' ? obj.text : '';
    const time = typeof obj.time === 'string' ? obj.time : '';
    const kind = typeof obj.kind === 'string' ? obj.kind : '';
    const channel = normalizeChannelName(obj.channel);
    state.channelSet.add(channel);
    if (seq > state.headSeq) state.headSeq = seq;
    if (seq < state.minSeq) state.minSeq = seq;

    const post: BoardPost = {
      seq,
      agent,
      text,
      time,
      channel,
      mentions: extractMentions(text),
      done: kind !== 'brief' && isDoneMessage(text),
      stall: kind !== 'brief' && isStallMessage(text)
    };

    if (hasExplicitSeq) {
      const existingIdx = state.seqToIndex.get(seq);
      if (existingIdx !== undefined) {
        // Duplicate seq: replace in place and continue reading subsequent rows
        state.posts[existingIdx] = post;
        continue;
      }
      state.seqToIndex.set(seq, state.posts.length);
    }
    state.posts.push(post);
  }
}

async function readBoardPostsStreaming(
  boardPath: string,
  mtimeMs: number,
  sinceSeq: number
): Promise<{
  posts: BoardPost[];
  headSeq: number;
  channels: string[];
  mtimeMs: number;
  truncatedRead: boolean;
}> {
  const MAX_KEPT_POSTS = 2000;
  const posts: BoardPost[] = [];
  const seqToIndex = new Map<number, number>();
  const channelSet = new Set<string>(['main']);
  let headSeq = 0;

  const processLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      obj = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const hasExplicitSeq = typeof obj.seq === 'number' && Number.isFinite(obj.seq);
    const seq = hasExplicitSeq ? (obj.seq as number) : headSeq + 1;
    const agent = typeof obj.agent === 'string' ? obj.agent : 'unknown';
    const text = typeof obj.text === 'string' ? obj.text : '';
    const time = typeof obj.time === 'string' ? obj.time : '';
    const kind = typeof obj.kind === 'string' ? obj.kind : '';
    const channel = normalizeChannelName(obj.channel);
    channelSet.add(channel);
    if (seq > headSeq) headSeq = seq;

    if (seq <= sinceSeq && !(kind !== 'brief' && (isDoneMessage(text) || isStallMessage(text)))) {
      return;
    }
    const post: BoardPost = {
      seq,
      agent,
      text: seq > sinceSeq ? text : truncateText(text, 200),
      time,
      channel,
      mentions: seq > sinceSeq ? extractMentions(text) : [],
      done: kind !== 'brief' && isDoneMessage(text),
      stall: kind !== 'brief' && isStallMessage(text)
    };
    if (hasExplicitSeq) {
      const existingIdx = seqToIndex.get(seq);
      if (existingIdx !== undefined) {
        posts[existingIdx] = post;
        return;
      }
      seqToIndex.set(seq, posts.length);
    }
    posts.push(post);
    if (posts.length > MAX_KEPT_POSTS * 2) {
      const dropped = posts.splice(0, posts.length - MAX_KEPT_POSTS);
      if (dropped.length > 0) {
        seqToIndex.clear();
        for (let i = 0; i < posts.length; i++) {
          seqToIndex.set(posts[i].seq, i);
        }
      }
    }
  };

  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(boardPath, 'r');
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    const decoder = new TextDecoder('utf-8');
    let leftover = '';
    let position = 0;
    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const decoded = decoder.decode(chunkBuf.subarray(0, bytesRead), { stream: true });
      const combined = leftover + decoded;
      const parts = combined.split(/\r?\n/);
      leftover = parts.pop() ?? '';
      for (const p of parts) {
        processLine(p);
      }
    }
    const tail = leftover + decoder.decode();
    if (tail) {
      for (const p of tail.split(/\r?\n/)) {
        processLine(p);
      }
    }
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // ignore
      }
    }
  }

  return {
    posts,
    headSeq,
    channels: Array.from(channelSet),
    mtimeMs,
    truncatedRead: false
  };
}

async function readBoardPosts(
  boardPath: string,
  options?: { sinceSeq?: number; maxTailBytes?: number }
): Promise<{
  posts: BoardPost[];
  headSeq: number;
  channels: string[];
  mtimeMs: number;
  truncatedRead: boolean;
}> {
  const maxBytes = options?.maxTailBytes ?? BOARD_TAIL_BYTES;
  const tail = await readTailUtf8(boardPath, maxBytes);
  if (!tail) {
    return { posts: [], headSeq: 0, channels: ['main'], mtimeMs: 0, truncatedRead: false };
  }

  const state = {
    posts: [] as BoardPost[],
    seqToIndex: new Map<number, number>(),
    channelSet: new Set<string>(['main']),
    headSeq: 0,
    minSeq: Number.POSITIVE_INFINITY
  };

  parseBoardLines(tail.text.split(/\r?\n/), state, options?.sinceSeq);

  // If sinceSeq was explicitly requested and the bounded tail started after sinceSeq,
  // stream the file line-by-line without loading the entire file into memory.
  if (
    options?.sinceSeq !== undefined &&
    tail.truncatedStart &&
    (state.posts.length === 0 || state.minSeq > options.sinceSeq)
  ) {
    try {
      return await readBoardPostsStreaming(boardPath, tail.mtimeMs, options.sinceSeq);
    } catch {
      // Fall back to bounded tail result
    }
  }

  return {
    posts: state.posts,
    headSeq: state.headSeq,
    channels: Array.from(state.channelSet),
    mtimeMs: tail.mtimeMs,
    truncatedRead: tail.truncatedStart
  };
}

function sliceUtf16Safe(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return '';
  if (text.length <= maxCodeUnits) return text;
  let end = maxCodeUnits;
  // Never end on a lone high surrogate (UTF-16 surrogate pair boundary)
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return sliceUtf16Safe(text, maxChars);
  return `${sliceUtf16Safe(text, maxChars - 3)}...`;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = maxBytes > 3 ? '...' : '';
  const budget = maxBytes - Buffer.byteLength(suffix, 'utf8');
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out}${suffix}`;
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

  const brainDir = path.join(appDir, 'brain');
  const transcriptPath = path.join(
    brainDir,
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const safeTranscriptPath = await isPathWithinRealDir(brainDir, transcriptPath);
  if (!safeTranscriptPath) {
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

  const tail = await readTailUtf8(safeTranscriptPath, TRANSCRIPT_TAIL_BYTES);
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

  // readTailUtf8 already checked prevByte === 0x0a and trimmed any mid-line prefix cleanly
  const rawLines = tail.text.split(/\r?\n/);
  const parsedEntries: Record<string, unknown>[] = [];
  let lastNonEmptyUnparseable = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    try {
      const obj: unknown = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsedEntries.push(obj as Record<string, unknown>);
        lastNonEmptyUnparseable = false;
      } else {
        lastNonEmptyUnparseable = true;
      }
    } catch {
      lastNonEmptyUnparseable = true;
    }
  }

  if (tail.noNewlineInTruncatedWindow || parsedEntries.length === 0) {
    return {
      exists: true,
      status: null,
      stepsCount: 0,
      activity: '',
      failure: null,
      lastUpdatedAt: tail.mtimeMs ? new Date(tail.mtimeMs).toISOString() : null,
      mtimeMs: tail.mtimeMs,
      steps: [],
      oversizedTerminalRecord: tail.noNewlineInTruncatedWindow || (tail.size > 0 && lastNonEmptyUnparseable)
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

  let status: MemberStatus | null = lastNonEmptyUnparseable ? null : 'working';
  let activity = '';

  if (lastPlannerIdx >= 0 && !lastNonEmptyUnparseable) {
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
    steps,
    ...(lastNonEmptyUnparseable ? { oversizedTerminalRecord: true } : {})
  };
}

function resolveMemberStatus(raw: RawMemberRecord, transcript: TranscriptAnalysis): MemberStatus {
  const phase = String(raw.phase ?? '').toUpperCase();
  const desired = String(raw.desired_state ?? '').toUpperCase();
  if (raw.killed === true || phase === 'KILLED' || desired === 'KILLED') {
    return 'killed';
  }
  if (phase === 'STOPPED' || (desired === 'STOPPED' && phase !== 'RUNNING')) {
    return 'stopped';
  }
  if (transcript.status) {
    return transcript.status;
  }
  if (transcript.oversizedTerminalRecord) {
    return 'working';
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
    let realBrainDir: string;
    let entries: Dirent[];
    try {
      realBrainDir = await fs.realpath(brainDir);
      entries = await fs.readdir(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const swarmId = entry.name;
      if (!isSafePathSegment(swarmId)) continue;

      const convDir = path.join(brainDir, swarmId);
      if (!(await isPathWithinRealDir(realBrainDir, convDir))) continue;

      const swarmDir = path.join(convDir, '.system_generated', 'swarm');
      const membersPath = path.join(swarmDir, 'members.json');
      const safeMembersPath = await isPathWithinRealDir(realBrainDir, membersPath);
      if (!safeMembersPath) continue;

      const membersFile = await readJsonSafe<RawMembersFile>(safeMembersPath);
      if (!membersFile || typeof membersFile !== 'object') continue;

      const swarmJsonPath = path.join(swarmDir, 'swarm.json');
      const safeSwarmJsonPath = await isPathWithinRealDir(realBrainDir, swarmJsonPath);
      const swarmJson = safeSwarmJsonPath
        ? await readJsonSafe<{ backend?: string }>(safeSwarmJsonPath)
        : null;
      const backend = typeof swarmJson?.backend === 'string' && swarmJson.backend ? swarmJson.backend : 'local';

      let mtimeMs = 0;
      try {
        const st = await fs.stat(safeMembersPath);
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

async function buildSwarmSummaryAndMembers(
  swarm: DiscoveredSwarm,
  options?: { sinceSeq?: number }
): Promise<{
  listItem: SwarmListItem;
  members: SwarmMemberSummary[];
  posts: BoardPost[];
  headSeq: number;
  channels: string[];
  systemAttention: AttentionItem[];
  transcriptMtimes: Map<string, number>;
  boardTruncatedRead: boolean;
}> {
  const brainDir = path.join(swarm.appDir, 'brain');
  const rawBoardPath = path.join(swarm.swarmDir, 'board.jsonl');
  const safeBoardPath = await isPathWithinRealDir(brainDir, rawBoardPath);
  const board = safeBoardPath
    ? await readBoardPosts(safeBoardPath, { sinceSeq: options?.sinceSeq })
    : { posts: [], headSeq: 0, channels: ['main'], mtimeMs: 0, truncatedRead: false };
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
    transcriptMtimes,
    boardTruncatedRead: board.truncatedRead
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

function formatSwarmQualifiedId(swarm: DiscoveredSwarm): string {
  return `${path.basename(swarm.appDir)}:${swarm.swarmId}`;
}

async function resolveTargetSwarm(
  options: { swarmId?: string; workspacePath?: string },
  homeDir?: string
): Promise<{ swarm: DiscoveredSwarm | null; error?: string; matches?: string[] }> {
  let parsedId: { appDirFilter?: string; idPart: string } | null = null;
  if (options.swarmId !== undefined && options.swarmId.trim()) {
    const validated = validateSwarmIdInput(options.swarmId);
    if (!validated.ok) {
      return { swarm: null, error: validated.error };
    }
    parsedId = { appDirFilter: validated.appDirFilter, idPart: validated.idPart };
  }

  const all = await discoverAllSwarms(homeDir);
  if (all.length === 0) return { swarm: null };

  // Always apply workspacePath filter together with swarmId when both are provided
  const wsFilter = options.workspacePath?.trim();
  const pool = wsFilter ? all.filter((s) => swarmMatchesWorkspace(s, wsFilter)) : all;
  if (pool.length === 0) return { swarm: null };

  if (parsedId) {
    const rootFiltered = parsedId.appDirFilter
      ? pool.filter((s) => path.basename(s.appDir).toLowerCase() === parsedId!.appDirFilter!.toLowerCase())
      : pool;
    const exactMatches = rootFiltered.filter((s) => s.swarmId === parsedId!.idPart);
    if (exactMatches.length === 1) {
      return { swarm: exactMatches[0] };
    }
    if (exactMatches.length > 1) {
      const qualified = exactMatches.map(formatSwarmQualifiedId).sort();
      return {
        swarm: null,
        error: `Ambiguous swarmId "${options.swarmId!.trim()}" matches multiple AGY roots (${qualified.join(', ')}); qualify as "<root>:<swarmId>" or pass workspacePath`,
        matches: qualified
      };
    }

    const prefixMatches = rootFiltered.filter((s) => s.swarmId.startsWith(parsedId!.idPart));
    if (prefixMatches.length === 1) {
      return { swarm: prefixMatches[0] };
    }
    if (prefixMatches.length > 1) {
      const qualified = prefixMatches.map(formatSwarmQualifiedId).sort();
      return {
        swarm: null,
        error: `Ambiguous swarmId prefix "${options.swarmId!.trim()}" matches ${prefixMatches.length} swarms: ${qualified.join(', ')}`,
        matches: qualified
      };
    }
    return { swarm: null };
  }

  const evaluated = await Promise.all(
    pool.map(async (s) => ({ swarm: s, info: await buildSwarmSummaryAndMembers(s) }))
  );
  evaluated.sort((a, b) => {
    if (a.info.listItem.active !== b.info.listItem.active) {
      return a.info.listItem.active ? -1 : 1;
    }
    const ta = a.info.listItem.updatedAt ? Date.parse(a.info.listItem.updatedAt) : 0;
    const tb = b.info.listItem.updatedAt ? Date.parse(b.info.listItem.updatedAt) : 0;
    return tb - ta;
  });

  return { swarm: evaluated[0].swarm };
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
    workspacePaths: [...snapshot.workspacePaths],
    channels: [...snapshot.channels],
    members: snapshot.members.map((m) => ({ ...m })),
    messages: snapshot.messages.map((msg) => ({ ...msg, mentions: [...msg.mentions] })),
    systemAttention: snapshot.systemAttention.map((a) => ({ ...a }))
  };

  let json = JSON.stringify(working);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { json, snapshot: working };
  }

  working.truncated = true;

  // Stage 1: clamp oversized metadata strings/arrays and progressively shrink message text
  working.title = truncateText(working.title, 160);
  working.backend = truncateText(working.backend, 64);
  working.updatedAt = working.updatedAt ? truncateText(working.updatedAt, 64) : null;
  working.workspacePaths = working.workspacePaths.slice(0, 4).map((p) => truncateText(p, 240));
  working.channels = working.channels.slice(0, 16).map((c) => truncateText(c, 64));

  for (const limit of [600, 320, 160, 80]) {
    for (const msg of working.messages) {
      if (msg.text.length > limit) {
        msg.text = truncateText(msg.text, limit);
      }
      if (msg.channel.length > 48) {
        msg.channel = truncateText(msg.channel, 48);
      }
      if (msg.agent.length > 48) {
        msg.agent = truncateText(msg.agent, 48);
      }
      if (msg.mentions.length > 8) {
        msg.mentions = msg.mentions.slice(0, 8).map((m) => truncateText(m, 32));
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

  // Stage 3: drop killed members and clamp member/plan/narrator/attention/channel metadata
  working.workspacePaths = [];
  working.channels = working.channels.slice(0, 4).map((c) => truncateText(c, 32));
  working.members = working.members
    .filter((m) => !m.killed)
    .map((m) => ({
      ...m,
      name: truncateText(m.name, 48),
      conversationId: truncateText(m.conversationId, 64),
      role: truncateText(m.role, 32),
      addedBy: m.addedBy ? truncateText(m.addedBy, 48) : null,
      model: truncateText(m.model, 64),
      workspacePath: m.workspacePath ? truncateText(m.workspacePath, 160) : null,
      activity: truncateText(m.activity, 60),
      failure: m.failure ? { kind: m.failure.kind, message: truncateText(m.failure.message, 80) } : null
    }));
  working.plan = working.plan ? { goalTitle: truncateText(working.plan.goalTitle ?? '', 80) } : null;
  working.narrator = working.narrator ? { headline: truncateText(working.narrator.headline ?? '', 80) } : null;
  working.systemAttention = working.systemAttention.map((a) => ({
    ...a,
    member: a.member ? truncateText(a.member, 48) : undefined,
    message: truncateText(a.message, 120)
  }));
  json = JSON.stringify(working);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { json, snapshot: working };
  }

  // Stage 4: trim member list, attention list, and channels until strictly <= maxBytes
  while (working.members.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) {
    working.members.pop();
    json = JSON.stringify(working);
  }
  while (working.systemAttention.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) {
    working.systemAttention.pop();
    json = JSON.stringify(working);
  }
  while (working.channels.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) {
    working.channels.pop();
    json = JSON.stringify(working);
  }
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { json, snapshot: working };
  }

  // Stage 5: Final guaranteed minimal fallback with measured UTF-8 byte verification
  const minimal: SwarmSnapshotResult = {
    swarmId: truncateUtf8Bytes(working.swarmId, 64),
    title: truncateUtf8Bytes(working.title, 80),
    backend: truncateUtf8Bytes(working.backend, 32),
    workspacePaths: [],
    active: working.active,
    headSeq: working.headSeq,
    updatedAt: working.updatedAt ? truncateUtf8Bytes(working.updatedAt, 40) : null,
    channels: working.channels.slice(0, 4).map((c) => truncateUtf8Bytes(c, 32)),
    plan: null,
    narrator: null,
    counts: working.counts,
    systemAttention: [],
    members: [],
    messages: [],
    truncated: true
  };

  let minimalJson = JSON.stringify(minimal);
  if (Buffer.byteLength(minimalJson, 'utf8') > maxBytes) {
    minimal.channels = [];
    minimalJson = JSON.stringify(minimal);
  }
  if (Buffer.byteLength(minimalJson, 'utf8') > maxBytes) {
    minimal.updatedAt = null;
    minimalJson = JSON.stringify(minimal);
  }
  if (Buffer.byteLength(minimalJson, 'utf8') > maxBytes) {
    minimal.title = '';
    minimal.backend = '';
    minimalJson = JSON.stringify(minimal);
  }
  if (Buffer.byteLength(minimalJson, 'utf8') > maxBytes) {
    const overhead = Buffer.byteLength(JSON.stringify({ ...minimal, swarmId: '' }), 'utf8');
    minimal.swarmId = truncateUtf8Bytes(minimal.swarmId, Math.max(0, maxBytes - overhead));
    minimalJson = JSON.stringify(minimal);
  }

  return { json: minimalJson, snapshot: minimal };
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
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_EDITOR: 'true',
        GIT_OPTIONAL_LOCKS: '0'
      }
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

function parseRevListCounts(stdout: string): { behind: number; ahead: number } | null {
  const parts = stdout.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const behind = Number.parseInt(parts[0], 10);
  const ahead = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(behind) || !Number.isFinite(ahead) || behind < 0 || ahead < 0) {
    return null;
  }
  return { behind, ahead };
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
      statusVerified: false,
      ancestryVerified: false,
      unmergedRisk: false
    };
  }

  const insideRes = await runGit(['rev-parse', '--is-inside-work-tree'], normWs);
  if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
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
      statusVerified: false,
      ancestryVerified: false,
      unmergedRisk: true,
      error: truncateText(insideRes.stderr.trim() || 'Not a git repository', 200)
    };
  }

  const [branchRes, shortShaRes, fullShaRes, statusRes] = await Promise.all([
    runGit(['symbolic-ref', '--short', '-q', 'HEAD'], normWs),
    runGit(['rev-parse', '--short', 'HEAD'], normWs),
    runGit(['rev-parse', '--verify', 'HEAD'], normWs),
    runGit(['status', '--porcelain=v1', '-z', '-uall'], normWs)
  ]);

  const fullHeadCandidate = fullShaRes.ok ? fullShaRes.stdout.trim() : '';
  if (!fullShaRes.ok || !GIT_OID_RE.test(fullHeadCandidate)) {
    return {
      name: member.name,
      status: member.status,
      killed: member.killed,
      donePosted: member.donePosted,
      workspaceMode: member.workspaceMode,
      workspacePath: displayWs,
      exists: true,
      branch: branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : null,
      headSha: null,
      fullHeadSha: null,
      dirtyCount: statusRes.ok ? parsePorcelainZ(statusRes.stdout).dirtyCount : 0,
      untrackedCount: statusRes.ok ? parsePorcelainZ(statusRes.stdout).untrackedCount : 0,
      aheadCount: 0,
      behindCount: 0,
      changedFiles: statusRes.ok ? parsePorcelainZ(statusRes.stdout).files.sort() : [],
      statusVerified: statusRes.ok,
      ancestryVerified: false,
      unmergedRisk: true,
      error: truncateText(fullShaRes.stderr.trim() || 'Unable to resolve valid HEAD commit OID', 200)
    };
  }

  const branch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
  const fullHeadSha = fullHeadCandidate;
  const headSha =
    shortShaRes.ok && shortShaRes.stdout.trim()
      ? shortShaRes.stdout.trim()
      : fullHeadSha.slice(0, 7);

  const statusVerified = statusRes.ok;
  const parsedStatus = statusVerified
    ? parsePorcelainZ(statusRes.stdout)
    : { dirtyCount: 0, untrackedCount: 0, files: [] };

  const changedSet = new Set<string>(parsedStatus.files);
  const errors: string[] = [];
  if (!statusVerified) {
    errors.push(truncateText(statusRes.stderr.trim() || 'git status failed', 200));
  }

  let aheadCount = 0;
  let behindCount = 0;
  let ancestryVerified = false;

  const sameAsBase =
    Boolean(baseRepoPath) && (await pathsReferToSameDirectory(normWs, baseRepoPath!));

  if (sameAsBase) {
    ancestryVerified = true;
  } else if (baseRepoPath && (await isDirectory(baseRepoPath))) {
    let effectiveBaseHead = baseHeadSha && GIT_OID_RE.test(baseHeadSha) ? baseHeadSha : null;
    if (!effectiveBaseHead) {
      const baseRes = await runGit(['rev-parse', '--verify', 'HEAD'], baseRepoPath);
      const baseCandidate = baseRes.ok ? baseRes.stdout.trim() : '';
      if (GIT_OID_RE.test(baseCandidate)) {
        effectiveBaseHead = baseCandidate;
      }
    }

    if (!effectiveBaseHead) {
      errors.push('Unable to resolve base repository HEAD');
    } else {
      const hasBaseInWorktree = await runGit(['cat-file', '-e', `${effectiveBaseHead}^{commit}`], normWs);
      if (hasBaseInWorktree.ok) {
        const [revListRes, mbRes] = await Promise.all([
          runGit(['rev-list', '--left-right', '--count', `${effectiveBaseHead}...HEAD`], normWs),
          runGit(['merge-base', effectiveBaseHead, 'HEAD'], normWs)
        ]);
        const counts = revListRes.ok ? parseRevListCounts(revListRes.stdout) : null;
        const mbSha = mbRes.ok ? mbRes.stdout.trim() : '';
        if (counts && GIT_OID_RE.test(mbSha)) {
          behindCount = counts.behind;
          aheadCount = counts.ahead;
          const diffRes = await runGit(['diff', '--name-only', '-z', mbSha, 'HEAD', '--'], normWs);
          if (diffRes.ok) {
            for (const f of diffRes.stdout.split('\0')) {
              if (f) changedSet.add(f.replace(/\\/g, '/'));
            }
            ancestryVerified = true;
          } else {
            errors.push(truncateText(diffRes.stderr.trim() || 'git diff failed', 200));
          }
        } else {
          errors.push(
            truncateText(
              revListRes.stderr.trim() || mbRes.stderr.trim() || 'Unable to verify ancestry against base HEAD',
              200
            )
          );
        }
      } else {
        // Isolated clone whose object store does not contain baseRepoPath HEAD.
        // Prove reachability directly in baseRepoPath before ever considering HEAD merged.
        const isAncestorInBase = await runGit(
          ['merge-base', '--is-ancestor', fullHeadSha, effectiveBaseHead],
          baseRepoPath
        );
        if (isAncestorInBase.ok) {
          aheadCount = 0;
          ancestryVerified = true;
          const behindRes = await runGit(
            ['rev-list', '--count', `${fullHeadSha}..${effectiveBaseHead}`],
            baseRepoPath
          );
          if (behindRes.ok) {
            const b = Number.parseInt(behindRes.stdout.trim(), 10);
            if (Number.isFinite(b) && b >= 0) behindCount = b;
          }
        } else {
          // Check if worker HEAD commit exists in baseRepoPath on an unmerged branch
          const hasWorkerInBase = await runGit(
            ['cat-file', '-e', `${fullHeadSha}^{commit}`],
            baseRepoPath
          );
          if (hasWorkerInBase.ok) {
            const [revListRes, mbRes] = await Promise.all([
              runGit(['rev-list', '--left-right', '--count', `${effectiveBaseHead}...${fullHeadSha}`], baseRepoPath),
              runGit(['merge-base', effectiveBaseHead, fullHeadSha], baseRepoPath)
            ]);
            const counts = revListRes.ok ? parseRevListCounts(revListRes.stdout) : null;
            const mbSha = mbRes.ok ? mbRes.stdout.trim() : '';
            if (counts && GIT_OID_RE.test(mbSha)) {
              behindCount = counts.behind;
              aheadCount = counts.ahead;
              const diffRes = await runGit(
                ['diff', '--name-only', '-z', mbSha, fullHeadSha, '--'],
                baseRepoPath
              );
              if (diffRes.ok) {
                for (const f of diffRes.stdout.split('\0')) {
                  if (f) changedSet.add(f.replace(/\\/g, '/'));
                }
                ancestryVerified = true;
              } else {
                errors.push(truncateText(diffRes.stderr.trim() || 'git diff failed in base repo', 200));
              }
            } else {
              errors.push('Unable to verify isolated worktree ancestry in base repository');
            }
          } else {
            // Worker HEAD is NOT present in baseRepoPath at all -> NOT proven reachable!
            // Inspect clone-local upstream/origin refs ONLY for diagnostic aheadCount & changedFiles.
            let fallbackRefSha: string | null = null;
            for (const fallbackRef of ['@{upstream}', 'origin/HEAD', 'origin/main', 'origin/master']) {
              const refRes = await runGit(['rev-parse', '--verify', '-q', fallbackRef], normWs);
              const candidate = refRes.ok ? refRes.stdout.trim() : '';
              if (GIT_OID_RE.test(candidate)) {
                fallbackRefSha = candidate;
                break;
              }
            }
            if (fallbackRefSha) {
              const [revListRes, mbRes] = await Promise.all([
                runGit(['rev-list', '--left-right', '--count', `${fallbackRefSha}...HEAD`], normWs),
                runGit(['merge-base', fallbackRefSha, 'HEAD'], normWs)
              ]);
              const counts = revListRes.ok ? parseRevListCounts(revListRes.stdout) : null;
              if (counts) {
                behindCount = counts.behind;
                aheadCount = counts.ahead;
              }
              const mbSha = mbRes.ok ? mbRes.stdout.trim() : '';
              if (GIT_OID_RE.test(mbSha)) {
                const diffRes = await runGit(['diff', '--name-only', '-z', mbSha, 'HEAD', '--'], normWs);
                if (diffRes.ok) {
                  for (const f of diffRes.stdout.split('\0')) {
                    if (f) changedSet.add(f.replace(/\\/g, '/'));
                  }
                }
              }
            }
            ancestryVerified = false;
            errors.push(`HEAD ${headSha} is not proven reachable from base repository`);
          }
        }
      }
    }
  } else {
    errors.push('Base repository path could not be resolved; ancestry unverified');
  }

  const unmergedRisk =
    parsedStatus.dirtyCount > 0 ||
    parsedStatus.untrackedCount > 0 ||
    aheadCount > 0 ||
    !statusVerified ||
    !ancestryVerified ||
    errors.length > 0;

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
    statusVerified,
    ancestryVerified,
    unmergedRisk,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {})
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

  const resolved = await resolveTargetSwarm({ swarmId, workspacePath }, homeDir);
  if (resolved.error) {
    return {
      text: JSON.stringify({
        error: resolved.error,
        swarmId: swarmId ?? null,
        workspacePath: workspacePath ?? null,
        ...(resolved.matches ? { matches: resolved.matches } : {})
      }),
      isError: true
    };
  }
  const swarm = resolved.swarm;
  if (!swarm) {
    return {
      text: JSON.stringify({ error: 'No matching AGY swarm found', swarmId: swarmId ?? null, workspacePath: workspacePath ?? null }),
      isError: true
    };
  }

  const built = await buildSwarmSummaryAndMembers(swarm, { sinceSeq });
  const brainDir = path.join(swarm.appDir, 'brain');

  // Read optional plan.json and view.json (including narrator fallback dir with strict containment)
  const safePlanPath = await isPathWithinRealDir(brainDir, path.join(swarm.swarmDir, 'plan.json'));
  const planJson = safePlanPath
    ? await readJsonSafe<{
        goal?: { title?: string; line?: string };
        tasks?: Record<string, unknown>;
        threads?: unknown[];
      }>(safePlanPath)
    : null;

  const safeSwarmViewPath = await isPathWithinRealDir(brainDir, path.join(swarm.swarmDir, 'view.json'));
  let viewJson = safeSwarmViewPath
    ? await readJsonSafe<{
        headline?: string;
        phase?: string;
        attention?: unknown[];
      }>(safeSwarmViewPath)
    : null;

  if (!viewJson) {
    const narratorMember = built.members.find((m) => m.name === 'narrator' || m.role === 'narrator');
    const narratorConvId = narratorMember?.conversationId;
    if (narratorConvId && isSafePathSegment(narratorConvId)) {
      const candidateViewPath = path.join(brainDir, narratorConvId, 'swarm_view', 'view.json');
      const safeNarratorViewPath = await isPathWithinRealDir(brainDir, candidateViewPath);
      if (safeNarratorViewPath) {
        viewJson = await readJsonSafe<{
          headline?: string;
          phase?: string;
          attention?: unknown[];
        }>(safeNarratorViewPath);
      }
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
    truncated: built.boardTruncatedRead || msgs.length > slicedMsgs.length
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

  const resolved = await resolveTargetSwarm({ swarmId, workspacePath }, homeDir);
  if (resolved.error) {
    return {
      text: JSON.stringify({
        error: resolved.error,
        swarmId: swarmId ?? null,
        workspacePath: workspacePath ?? null,
        ...(resolved.matches ? { matches: resolved.matches } : {})
      }),
      isError: true
    };
  }
  const swarm = resolved.swarm;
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

  const resolved = await resolveTargetSwarm({ swarmId, workspacePath }, homeDir);
  if (resolved.error) {
    return {
      text: JSON.stringify({
        error: resolved.error,
        swarmId: swarmId ?? null,
        workspacePath: workspacePath ?? null,
        ...(resolved.matches ? { matches: resolved.matches } : {})
      }),
      isError: true
    };
  }
  const swarm = resolved.swarm;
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
    const headRes = await runGit(['rev-parse', '--verify', 'HEAD'], baseRepoPath);
    const candidate = headRes.ok ? headRes.stdout.trim() : '';
    if (GIT_OID_RE.test(candidate)) {
      baseHeadSha = candidate;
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
    .filter((wt) => wt.exists && (Boolean(wt.error) || !wt.statusVerified || !wt.ancestryVerified))
    .map((wt) => wt.name);

  const safeToKillAll =
    unmergedMembers.length === 0 &&
    collisions.length === 0 &&
    errorMembers.length === 0 &&
    worktrees.every((wt) => !wt.exists || (wt.statusVerified && wt.ancestryVerified));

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

class ByteQueue {
  private chunks: Buffer[] = [];
  private headIdx = 0;
  private headOffset = 0;
  private totalLen = 0;

  get length(): number {
    return this.totalLen;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalLen += chunk.length;
  }

  clear(): void {
    this.chunks = [];
    this.headIdx = 0;
    this.headOffset = 0;
    this.totalLen = 0;
  }

  private maybeCompact(): void {
    if (this.headIdx > 64 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  peekByte(index: number): number {
    if (index < 0 || index >= this.totalLen) return -1;
    let remaining = index;
    for (let i = this.headIdx; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      const start = i === this.headIdx ? this.headOffset : 0;
      const avail = chunk.length - start;
      if (remaining < avail) {
        return chunk[start + remaining];
      }
      remaining -= avail;
    }
    return -1;
  }

  peekBytes(maxBytes: number): Buffer {
    const count = Math.min(maxBytes, this.totalLen);
    if (count <= 0) return Buffer.alloc(0);
    const first = this.chunks[this.headIdx];
    const firstAvail = first.length - this.headOffset;
    if (count <= firstAvail) {
      return first.subarray(this.headOffset, this.headOffset + count);
    }
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    for (let i = this.headIdx; i < this.chunks.length && copied < count; i++) {
      const chunk = this.chunks[i];
      const start = i === this.headIdx ? this.headOffset : 0;
      const take = Math.min(chunk.length - start, count - copied);
      chunk.copy(out, copied, start, start + take);
      copied += take;
    }
    return out;
  }

  indexOfByte(targetByte: number): number {
    let offset = 0;
    for (let i = this.headIdx; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      const start = i === this.headIdx ? this.headOffset : 0;
      const idx = chunk.indexOf(targetByte, start);
      if (idx !== -1) {
        return offset + (idx - start);
      }
      offset += chunk.length - start;
    }
    return -1;
  }

  consume(count: number): Buffer {
    const n = Math.min(count, this.totalLen);
    if (n <= 0) return Buffer.alloc(0);
    const first = this.chunks[this.headIdx];
    const firstAvail = first.length - this.headOffset;
    if (n <= firstAvail) {
      const slice = first.subarray(this.headOffset, this.headOffset + n);
      this.headOffset += n;
      this.totalLen -= n;
      if (this.headOffset >= first.length) {
        this.headIdx += 1;
        this.headOffset = 0;
        this.maybeCompact();
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n && this.headIdx < this.chunks.length) {
      const chunk = this.chunks[this.headIdx];
      const avail = chunk.length - this.headOffset;
      const take = Math.min(avail, n - copied);
      chunk.copy(out, copied, this.headOffset, this.headOffset + take);
      copied += take;
      this.headOffset += take;
      this.totalLen -= take;
      if (this.headOffset >= chunk.length) {
        this.headIdx += 1;
        this.headOffset = 0;
      }
    }
    this.maybeCompact();
    return out;
  }

  discard(count: number): number {
    const n = Math.min(count, this.totalLen);
    let left = n;
    while (left > 0 && this.headIdx < this.chunks.length) {
      const chunk = this.chunks[this.headIdx];
      const avail = chunk.length - this.headOffset;
      if (left < avail) {
        this.headOffset += left;
        this.totalLen -= left;
        left = 0;
        break;
      }
      left -= avail;
      this.totalLen -= avail;
      this.headIdx += 1;
      this.headOffset = 0;
    }
    this.maybeCompact();
    return n;
  }
}

export interface McpStdioServerOptions {
  homeDir?: string;
  maxFrameBytes?: number;
  maxDiscardBytes?: number;
  maxConcurrentRequests?: number;
  maxPendingRequests?: number;
}

export class McpStdioServer {
  private readonly homeDir?: string;
  private readonly maxFrameBytes: number;
  private readonly maxDiscardBytes: number;
  private readonly maxConcurrentRequests: number;
  private readonly maxPendingRequests: number;

  constructor(options?: McpStdioServerOptions) {
    this.homeDir = options?.homeDir;
    this.maxFrameBytes = options?.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.maxDiscardBytes = options?.maxDiscardBytes ?? MAX_DISCARD_BYTES;
    this.maxConcurrentRequests = Math.max(1, options?.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS);
    this.maxPendingRequests = Math.max(
      this.maxConcurrentRequests,
      options?.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS
    );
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
    if (hasId) {
      const validId =
        msg.id === null ||
        typeof msg.id === 'string' ||
        (typeof msg.id === 'number' && Number.isFinite(msg.id));
      if (!validId) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: id must be a string, finite number, or null' }
        };
      }
    }
    const id = hasId ? (msg.id as string | number | null) : null;

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
      return {
        jsonrpc: '2.0',
        id: hasId ? id : null,
        error: { code: -32600, message: 'Invalid Request: expected jsonrpc 2.0 and method' }
      };
    }

    const method = msg.method;

    // Notifications (strictly those with NO id) produce no JSON-RPC response.
    // A message WITH an id whose method starts with notifications/ is an invalid request
    // for a non-existent RPC method and must return -32601 instead of hanging.
    if (!hasId) {
      return null;
    }

    if (
      msg.params !== undefined &&
      (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params))
    ) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: expected an object' }
      };
    }
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};

    if (method === 'initialize') {
      const requestedVersion =
        typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const negotiatedVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
        ? requestedVersion
        : LATEST_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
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
    const queue = new ByteQueue();
    let mode: 'idle' | 'discard-cl-body' | 'discard-ndjson-line' | 'closed-framing-error' = 'idle';
    let discardRemaining = 0;
    let stdinEnded = false;
    let activeRequests = 0;
    const pendingTasks: Array<() => void> = [];
    let pendingWrites = 0;
    let outputNeedsDrain = false;
    let outputErrored = false;
    let inputPaused = false;
    let drainExitCalled = false;

    const triggerExit = (): void => {
      if (drainExitCalled) return;
      drainExitCalled = true;
      onExit?.();
    };

    const maybeFinish = (): void => {
      const doneReading = stdinEnded || mode === 'closed-framing-error';
      if (!doneReading) return;
      if (activeRequests === 0 && pendingTasks.length === 0 && (outputErrored || (pendingWrites === 0 && !outputNeedsDrain))) {
        triggerExit();
      }
    };

    const pauseInput = (): void => {
      if (!inputPaused) {
        inputPaused = true;
        input.pause();
      }
    };

    const maybeResumeInput = (): void => {
      if (!inputPaused) return;
      if (stdinEnded || mode === 'closed-framing-error') return;
      if (outputNeedsDrain) return;
      if (activeRequests + pendingTasks.length >= this.maxPendingRequests) return;
      inputPaused = false;
      input.resume();
    };

    const outStream = output as Writable & {
      write(chunk: string | Uint8Array, cb?: (err?: Error | null) => void): boolean;
      once?(event: string, listener: (...args: unknown[]) => void): void;
      on(event: string, listener: (...args: unknown[]) => void): void;
      off?(event: string, listener: (...args: unknown[]) => void): void;
    };

    const writePayload = (payload: unknown, useContentLength: boolean): void => {
      if (outputErrored) return;
      const serialized = JSON.stringify(payload);
      const frame = useContentLength
        ? `Content-Length: ${Buffer.byteLength(serialized, 'utf8')}\r\n\r\n${serialized}`
        : `${serialized}\n`;

      pendingWrites += 1;
      let ok = true;
      try {
        ok = outStream.write(frame, () => {
          pendingWrites = Math.max(0, pendingWrites - 1);
          maybeFinish();
        });
      } catch {
        pendingWrites = Math.max(0, pendingWrites - 1);
        outputErrored = true;
        maybeFinish();
        return;
      }

      if (!ok && !outputNeedsDrain) {
        outputNeedsDrain = true;
        pauseInput();
        const onDrain = (): void => {
          outputNeedsDrain = false;
          maybeResumeInput();
          maybeFinish();
        };
        if (typeof outStream.once === 'function') {
          outStream.once('drain', onDrain);
        } else {
          outStream.on('drain', onDrain);
        }
      }
    };

    output.on('error', () => {
      outputErrored = true;
      outputNeedsDrain = false;
      pendingWrites = 0;
      pauseInput();
      maybeFinish();
    });

    const pumpTasks = (): void => {
      while (activeRequests < this.maxConcurrentRequests && pendingTasks.length > 0) {
        const next = pendingTasks.shift()!;
        next();
      }
      maybeResumeInput();
      maybeFinish();
    };

    const enqueueRequest = (runner: () => Promise<void>): void => {
      const start = (): void => {
        activeRequests += 1;
        void runner().finally(() => {
          activeRequests -= 1;
          pumpTasks();
        });
      };
      if (activeRequests < this.maxConcurrentRequests) {
        start();
      } else {
        pendingTasks.push(start);
      }
      if (activeRequests + pendingTasks.length >= this.maxPendingRequests) {
        pauseInput();
      }
    };

    const failUnrecoverableFraming = (message: string, useContentLength: boolean): void => {
      writePayload({ jsonrpc: '2.0', id: null, error: { code: -32600, message } }, useContentLength);
      mode = 'closed-framing-error';
      discardRemaining = 0;
      queue.clear();
      pauseInput();
      maybeFinish();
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

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          writePayload(
            { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } },
            useContentLength
          );
          return;
        }
        const batch = parsed;
        enqueueRequest(async () => {
          const responses = await mapWithConcurrency(
            batch,
            this.maxConcurrentRequests,
            (item) => this.handleMessage(item)
          );
          const nonNull = responses.filter((r): r is JsonRpcResponse => r !== null);
          if (nonNull.length > 0) {
            writePayload(nonNull, useContentLength);
          }
        });
        return;
      }

      enqueueRequest(async () => {
        const response = await this.handleMessage(parsed);
        if (response !== null) {
          writePayload(response, useContentLength);
        }
      });
    };

    const drainBuffer = (): void => {
      while (queue.length > 0 && mode !== 'closed-framing-error') {
        if (mode === 'discard-cl-body') {
          const skipped = queue.discard(discardRemaining);
          discardRemaining -= skipped;
          if (discardRemaining > 0) break;
          mode = 'idle';
          continue;
        }

        if (mode === 'discard-ndjson-line') {
          const nlIdx = queue.indexOfByte(10);
          if (nlIdx === -1) {
            queue.clear();
            break;
          }
          queue.discard(nlIdx + 1);
          mode = 'idle';
          continue;
        }

        // Skip leading CR/LF between frames
        let skipCount = 0;
        while (skipCount < queue.length) {
          const b = queue.peekByte(skipCount);
          if (b === 10 || b === 13) {
            skipCount += 1;
          } else {
            break;
          }
        }
        if (skipCount > 0) {
          queue.discard(skipCount);
          if (queue.length === 0) break;
        }

        const probe = queue.peekBytes(16).toString('latin1').toLowerCase();
        if (probe.startsWith('content-length:') || probe.startsWith('content-type:')) {
          const headerScan = queue.peekBytes(16384).toString('latin1');
          const sepMatch = /\r?\n\r?\n/.exec(headerScan);
          if (!sepMatch) {
            if (queue.length >= 16384) {
              failUnrecoverableFraming('Invalid Request: header too large', true);
            }
            break;
          }

          const sepIdx = sepMatch.index;
          const sepLen = sepMatch[0].length;
          const headerText = headerScan.slice(0, sepIdx);
          const clMatches = [...headerText.matchAll(/^content-length:[ \t]*(\d+)[ \t]*\r?$/gim)];
          if (clMatches.length !== 1) {
            // Cannot determine body byte length without a single valid Content-Length header
            failUnrecoverableFraming('Invalid Request: invalid Content-Length header', true);
            break;
          }

          const contentLength = Number(clMatches[0][1]);
          if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > this.maxDiscardBytes) {
            failUnrecoverableFraming('Invalid Request: Content-Length out of bounds', true);
            break;
          }

          const bodyStart = sepIdx + sepLen;
          if (contentLength > this.maxFrameBytes) {
            // Discard exact declared byte count without corrupting subsequent frames
            writePayload(
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: Content-Length out of bounds' } },
              true
            );
            queue.discard(bodyStart);
            mode = 'discard-cl-body';
            discardRemaining = contentLength;
            continue;
          }

          if (queue.length < bodyStart + contentLength) {
            break;
          }

          queue.discard(bodyStart);
          const bodyText = queue.consume(contentLength).toString('utf8');
          dispatchJsonText(bodyText, true);
          continue;
        }

        // Line-delimited JSON-RPC (NDJSON)
        const newlineIdx = queue.indexOfByte(10);
        if (newlineIdx === -1) {
          const lastByte = queue.peekByte(queue.length - 1);
          const pendingLen = lastByte === 13 ? queue.length - 1 : queue.length;
          if (pendingLen > this.maxFrameBytes) {
            writePayload(
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: message too large' } },
              false
            );
            mode = 'discard-ndjson-line';
            queue.clear();
          }
          break;
        }

        const prevByte = newlineIdx > 0 ? queue.peekByte(newlineIdx - 1) : -1;
        const lineLen = prevByte === 13 ? newlineIdx - 1 : newlineIdx;
        if (lineLen > this.maxFrameBytes) {
          writePayload(
            { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: message too large' } },
            false
          );
          queue.discard(newlineIdx + 1);
          continue;
        }

        const lineText = queue.consume(newlineIdx + 1).toString('utf8').trim();
        if (lineText.length > 0) {
          dispatchJsonText(lineText, false);
        }
      }
    };

    input.on('data', (chunk: Buffer | string) => {
      if (mode === 'closed-framing-error' || stdinEnded) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      queue.push(buf);
      drainBuffer();
    });

    const handleClose = (flushTrailing: boolean): void => {
      if (stdinEnded) return;
      stdinEnded = true;
      if (flushTrailing && mode === 'idle' && queue.length > 0) {
        const probe = queue.peekBytes(16).toString('latin1').toLowerCase();
        if (probe.startsWith('content-length:') || probe.startsWith('content-type:')) {
          queue.clear();
          writePayload(
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error: incomplete Content-Length frame at EOF' }
            },
            true
          );
        } else {
          const remainingLen = queue.length;
          if (remainingLen > this.maxFrameBytes) {
            queue.clear();
            writePayload(
              { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: message too large' } },
              false
            );
          } else {
            const remaining = queue.consume(remainingLen).toString('utf8').trim();
            if (remaining.length > 0) {
              dispatchJsonText(remaining, false);
            }
          }
        }
      } else {
        queue.clear();
      }
      maybeFinish();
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

interface CliFlagSpec {
  type: 'string' | 'boolean' | 'integer';
  min?: number;
  max?: number;
}

interface SubcommandSpec {
  flags: Record<string, CliFlagSpec>;
  maxPositionals: number;
}

const SUBCOMMAND_SPECS: Record<string, SubcommandSpec> = {
  list: {
    flags: {
      workspace: { type: 'string' },
      'include-historical': { type: 'boolean' },
      limit: { type: 'integer', min: 1, max: 100 },
      json: { type: 'boolean' },
      help: { type: 'boolean' }
    },
    maxPositionals: 0
  },
  snapshot: {
    flags: {
      swarm: { type: 'string' },
      workspace: { type: 'string' },
      tail: { type: 'integer', min: 1, max: 100 },
      channel: { type: 'string' },
      since: { type: 'integer', min: 0 },
      json: { type: 'boolean' },
      help: { type: 'boolean' }
    },
    maxPositionals: 0
  },
  transcript: {
    flags: {
      swarm: { type: 'string' },
      workspace: { type: 'string' },
      member: { type: 'string' },
      'max-steps': { type: 'integer', min: 1, max: 100 },
      json: { type: 'boolean' },
      help: { type: 'boolean' }
    },
    maxPositionals: 1
  },
  audit: {
    flags: {
      swarm: { type: 'string' },
      workspace: { type: 'string' },
      'base-repo': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' }
    },
    maxPositionals: 0
  },
  brief: {
    flags: {
      name: { type: 'string' },
      goal: { type: 'string' },
      owned: { type: 'string' },
      model: { type: 'string' },
      'workspace-mode': { type: 'string' },
      reviewer: { type: 'string' },
      'no-agy-fast': { type: 'boolean' },
      'custom-rules': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' }
    },
    maxPositionals: 0
  }
};

function parseBooleanValue(flagName: string, raw: string): { ok: true; value: boolean } | { ok: false; error: string } {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true') return { ok: true, value: true };
  if (lower === 'false') return { ok: true, value: false };
  return { ok: false, error: `Invalid boolean value "${raw}" for --${flagName}; expected true or false` };
}

function parseIntegerValue(
  flagName: string,
  raw: string,
  spec: CliFlagSpec
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false, error: `Invalid integer value "${raw}" for --${flagName}` };
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    return { ok: false, error: `Integer out of range "${raw}" for --${flagName}` };
  }
  if (spec.min !== undefined && n < spec.min) {
    return { ok: false, error: `Flag --${flagName} must be >= ${spec.min} (got ${n})` };
  }
  if (spec.max !== undefined && n > spec.max) {
    return { ok: false, error: `Flag --${flagName} must be <= ${spec.max} (got ${n})` };
  }
  return { ok: true, value: n };
}

function parseCliFlags(
  subcommand: string,
  args: string[]
): { flags: Record<string, string | number | boolean>; positional: string[]; error?: string } {
  const spec = SUBCOMMAND_SPECS[subcommand];
  const flags: Record<string, string | number | boolean> = {};
  const positional: string[] = [];
  let onlyPositionals = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (onlyPositionals) {
      positional.push(token);
      continue;
    }
    if (token === '--') {
      onlyPositionals = true;
      continue;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const hasEq = eqIdx > 2;
      const key = hasEq ? token.slice(2, eqIdx) : token.slice(2);
      const inlineVal = hasEq ? token.slice(eqIdx + 1) : undefined;
      const flagSpec = spec.flags[key];
      if (!flagSpec) {
        return { flags, positional, error: `Unknown flag "--${key}" for subcommand "${subcommand}"` };
      }

      if (flagSpec.type === 'boolean') {
        if (hasEq) {
          const parsedBool = parseBooleanValue(key, inlineVal!);
          if (!parsedBool.ok) return { flags, positional, error: parsedBool.error };
          flags[key] = parsedBool.value;
        } else {
          flags[key] = true;
        }
        continue;
      }

      let rawVal: string;
      if (hasEq) {
        rawVal = inlineVal!;
      } else {
        const next = args[i + 1];
        if (next === undefined || next.startsWith('--')) {
          return { flags, positional, error: `Flag --${key} requires a value` };
        }
        rawVal = next;
        i += 1;
      }

      if (flagSpec.type === 'integer') {
        const parsedInt = parseIntegerValue(key, rawVal, flagSpec);
        if (!parsedInt.ok) return { flags, positional, error: parsedInt.error };
        flags[key] = parsedInt.value;
      } else {
        flags[key] = rawVal;
      }
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      return { flags, positional, error: `Unknown flag "${token}" for subcommand "${subcommand}"` };
    }

    positional.push(token);
  }

  if (!flags.help && positional.length > spec.maxPositionals) {
    return {
      flags,
      positional,
      error: `Unexpected positional argument "${positional[spec.maxPositionals]}" for subcommand "${subcommand}"`
    };
  }

  return { flags, positional };
}

function resolveCliPath(raw: string | undefined, cwd: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    /^file:/i.test(trimmed) ||
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    /^\/[A-Za-z]:[\\/]/.test(trimmed) ||
    path.isAbsolute(trimmed)
  ) {
    return trimmed;
  }
  return path.resolve(cwd, trimmed);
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
  io?: { stdout?: Writable; stderr?: Writable; homeDir?: string; cwd?: string }
): Promise<number> {
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const homeDir = io?.homeDir;
  const cwd = io?.cwd ?? process.cwd();

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    stdout.write(`${formatCliHelp()}\n`);
    return 0;
  }

  const subcommand = argv[0];
  if (!Object.prototype.hasOwnProperty.call(SUBCOMMAND_SPECS, subcommand)) {
    stderr.write(`Error: Unknown --cli subcommand "${subcommand}". Run with --cli --help for usage.\n`);
    return 1;
  }

  const parsed = parseCliFlags(subcommand, argv.slice(1));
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
  const numFlag = (k: string): number | undefined =>
    typeof flags[k] === 'number' && Number.isFinite(flags[k] as number) ? (flags[k] as number) : undefined;

  const resolvedWorkspace = resolveCliPath(strFlag('workspace'), cwd);
  const resolvedBaseRepo = resolveCliPath(strFlag('base-repo'), cwd);

  let result: ToolResult;
  if (subcommand === 'list') {
    result = await runSwarmList(
      {
        workspacePath: resolvedWorkspace,
        includeHistorical: flags['include-historical'] === true,
        limit: numFlag('limit')
      },
      homeDir
    );
  } else if (subcommand === 'snapshot') {
    result = await runSwarmSnapshot(
      {
        swarmId: strFlag('swarm'),
        workspacePath: resolvedWorkspace,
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
        workspacePath: resolvedWorkspace,
        memberName: strFlag('member') ?? parsed.positional[0] ?? '',
        maxSteps: numFlag('max-steps')
      },
      homeDir
    );
  } else if (subcommand === 'audit') {
    result = await runSwarmWorktreeAudit(
      {
        swarmId: strFlag('swarm'),
        workspacePath: resolvedWorkspace,
        baseRepoPath: resolvedBaseRepo
      },
      homeDir
    );
  } else {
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

export function main(cliArgs?: string[]): void {
  const args = cliArgs ?? process.argv.slice(2);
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
    const stdoutState = process.stdout as Writable & { writableEnded?: boolean; destroyed?: boolean };
    try {
      if (stdoutState.writableEnded || stdoutState.destroyed) {
        exitNow();
        return;
      }
      process.stdout.end(() => {
        exitNow();
      });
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
