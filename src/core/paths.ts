import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConversationMeta } from './types.ts';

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

/**
 * Converts a `file://` URI (Windows `file:///H:/...`, `file:///C%3A/...`,
 * `file://server/share/...`, or POSIX `file:///home/...`) into a filesystem path.
 * Non-file strings are returned trimmed without throwing.
 */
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
    const stripped = decodedPath.replace(LEADING_SLASH_DRIVE, '$1');
    return stripped;
  } catch {
    const withoutScheme = trimmed.replace(/^file:\/\//i, '');
    const decoded = safeDecodeURIComponent(withoutScheme);
    if (decoded.startsWith('/')) {
      return decoded.replace(LEADING_SLASH_DRIVE, '$1');
    }
    return decoded;
  }
}

/**
 * Normalizes a filesystem path or `file://` URI into a canonical cross-platform
 * forward-slash form:
 * - Converts `file://` URIs via `fileUriToFsPath`
 * - Strips AGY's Windows leading slash (`/C:/Users/...` -> `C:/Users/...`)
 * - Normalizes Windows drive letters to uppercase (`c:\foo` -> `C:/foo`)
 * - Preserves UNC prefixes (`\\server\share\dir` -> `//server/share/dir`)
 * - Resolves `.` and `..` segments and trims trailing slashes (except roots)
 */
export function normalizeFsPath(input: string): string {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return '';

  const unwrapped = /^file:/i.test(raw) ? fileUriToFsPath(raw) : raw;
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
      return `//${uncBody.replace(/\/+$/, '')}`;
    }
    const normalizedRest = rest ? path.posix.normalize(`/${rest}`) : '';
    const cleanRest = normalizedRest === '/' ? '' : normalizedRest.replace(/\/+$/, '');
    return `//${host}/${share}${cleanRest}`;
  }

  // Strip leading slash(es) before Windows drive letters (e.g. /C:/Users/... from AGY members.json)
  slashPath = slashPath.replace(LEADING_SLASH_DRIVE, '$1');

  const driveMatch = WINDOWS_DRIVE_PREFIX.exec(slashPath);
  if (driveMatch) {
    const driveLetter = driveMatch[1].toUpperCase();
    const rest = slashPath.slice(2);
    const normalizedRest = path.posix.normalize(rest.startsWith('/') ? rest : `/${rest}`);
    if (normalizedRest === '/' || normalizedRest === '.') {
      return `${driveLetter}:/`;
    }
    return `${driveLetter}:${normalizedRest.replace(/\/+$/, '')}`;
  }

  const normalized = path.posix.normalize(slashPath);
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '');
}

/**
 * Converts a normalized path into native OS separators (useful when invoking
 * platform APIs or displaying native Windows paths).
 */
export function toPlatformFsPath(p: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = normalizeFsPath(p);
  if (!normalized) return '';
  if (platform === 'win32') {
    return normalized.replace(/\//g, '\\');
  }
  return normalized;
}

function isWindowsStylePath(normalizedPath: string): boolean {
  return WINDOWS_DRIVE_PREFIX.test(normalizedPath) || WINDOWS_UNC_PREFIX.test(normalizedPath);
}

function isFilesystemRoot(normalizedPath: string): boolean {
  return normalizedPath === '/' || /^[A-Za-z]:\/$/.test(normalizedPath);
}

export function pathCompareKey(normalizedPath: string): string {
  return isWindowsStylePath(normalizedPath) ? normalizedPath.toLowerCase() : normalizedPath;
}

function toCompareKey(normalizedPath: string): string {
  return pathCompareKey(normalizedPath);
}

function isStrictSubpath(parentKey: string, childKey: string): boolean {
  if (isFilesystemRoot(parentKey)) {
    return false;
  }
  const prefix = parentKey.endsWith('/') ? parentKey : `${parentKey}/`;
  return childKey.startsWith(prefix);
}

/**
 * Returns true if `workspacePath` and `candidatePath` refer to the same path,
 * or if one is cleanly contained inside the other along a directory boundary
 * (excluding bare filesystem roots such as `/` or `C:/`).
 * Handles Windows case-insensitivity, `/C:/...`, `file:///H:/...`, and POSIX paths.
 */
export function pathsMatchOrContained(workspacePath: string, candidatePath: string): boolean {
  const normA = normalizeFsPath(workspacePath);
  const normB = normalizeFsPath(candidatePath);
  if (!normA || !normB) return false;

  const winA = isWindowsStylePath(normA);
  const winB = isWindowsStylePath(normB);
  if (winA !== winB) return false;

  const keyA = toCompareKey(normA);
  const keyB = toCompareKey(normB);

  if (keyA === keyB) return true;
  return isStrictSubpath(keyA, keyB) || isStrictSubpath(keyB, keyA);
}

/**
 * Validates that a conversation ID is a safe single path segment (prevents path traversal,
 * Windows drive/ADS colons, and control characters).
 */
export function isSafeConversationId(id: string): boolean {
  if (!id || typeof id !== 'string') return false;
  if (id.trim() !== id) return false;
  if (id === '.' || id === '..') return false;
  if (id.includes('/') || id.includes('\\') || id.includes('\0') || id.includes(':')) return false;
  if (/[\u0000-\u001F\u007F-\u009F]/.test(id)) return false;
  return true;
}

/**
 * Returns true if `candidatePath` is equal to `rootDir` or strictly inside `rootDir`
 * along a directory boundary (case-insensitive on Windows-style paths).
 */
export function isPathContainedInRoot(rootDir: string, candidatePath: string): boolean {
  const normRoot = normalizeFsPath(rootDir);
  const normCandidate = normalizeFsPath(candidatePath);
  if (!normRoot || !normCandidate) return false;

  const winRoot = isWindowsStylePath(normRoot);
  const winCandidate = isWindowsStylePath(normCandidate);
  if (winRoot !== winCandidate) return false;

  const rootKey = toCompareKey(normRoot);
  const candidateKey = toCompareKey(normCandidate);
  if (candidateKey === rootKey) return true;

  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  return candidateKey.startsWith(prefix);
}

/**
 * Resolves `fs.realpath` for both `rootDir` and `targetPath` and returns the canonical
 * `realTarget` ONLY if it stays contained within `realRoot` (blocking symlink/junction escapes).
 */
export async function resolveContainedRealPath(
  rootDir: string,
  targetPath: string,
): Promise<string | null> {
  try {
    const [realRoot, realTarget] = await Promise.all([
      fs.realpath(rootDir),
      fs.realpath(targetPath),
    ]);
    return isPathContainedInRoot(realRoot, realTarget) ? realTarget : null;
  } catch {
    return null;
  }
}

/**
 * Validates `convId` and relative `subSegments`, resolves symlinks/junctions via `fs.realpath`,
 * and guarantees both `<brainDir>/<convId>` and the target child remain strictly contained
 * inside `realpath(brainDir)` (and the child stays inside `realpath(convDir)`).
 */
export async function resolveSafeConversationChildPath(
  brainDir: string,
  convId: string,
  ...subSegments: string[]
): Promise<string | null> {
  if (!isSafeConversationId(convId)) return null;
  for (const seg of subSegments) {
    if (!isSafeConversationId(seg)) return null;
  }

  let realBrain: string;
  let realConvDir: string;
  try {
    realBrain = await fs.realpath(brainDir);
    realConvDir = await fs.realpath(path.join(brainDir, convId));
  } catch {
    return null;
  }

  if (!isPathContainedInRoot(realBrain, realConvDir)) {
    return null;
  }

  if (subSegments.length === 0) {
    return realConvDir;
  }

  try {
    const realTarget = await fs.realpath(path.join(realConvDir, ...subSegments));
    if (
      !isPathContainedInRoot(realConvDir, realTarget) ||
      !isPathContainedInRoot(realBrain, realTarget)
    ) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Discovers every `~/.gemini/<product>` directory containing a `brain/` subdirectory
 * (e.g. `antigravity-cli`, `antigravity`, etc.), plus `ANTIGRAVITY_APP_DATA_DIR` if set.
 * Cross-platform (`os.homedir()`), zero hardcoded usernames or drive letters.
 */
export async function discoverGeminiAppDirs(
  homeDir?: string,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const resolvedHome = homeDir ?? os.homedir();
  const candidates: string[] = [];

  const effectiveEnv = env ?? (homeDir === undefined ? process.env : undefined);
  const envAppDir = effectiveEnv?.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (envAppDir) {
    candidates.push(envAppDir);
  }

  const geminiRoot = path.join(resolvedHome, '.gemini');
  try {
    const entries = await fs.readdir(geminiRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        candidates.push(path.join(geminiRoot, entry.name));
      }
    }
  } catch {
    // ~/.gemini does not exist or is unreadable; ignore gracefully.
  }

  const verified: string[] = [];
  const seenKeys = new Set<string>();

  await Promise.all(
    candidates.map(async (candidate) => {
      const brainDir = path.join(candidate, 'brain');
      if (!(await isDirectory(brainDir))) {
        return;
      }
      const key = toCompareKey(normalizeFsPath(candidate));
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        verified.push(candidate);
      }
    }),
  );

  // Deterministic ordering: antigravity-cli first, antigravity second, then alphabetical.
  const priority = (dir: string): number => {
    const base = path.basename(dir).toLowerCase();
    if (base === 'antigravity-cli') return 0;
    if (base === 'antigravity') return 1;
    return 2;
  };

  verified.sort((a, b) => {
    const diff = priority(a) - priority(b);
    if (diff !== 0) return diff;
    return a.localeCompare(b);
  });

  return verified;
}

interface JsonFileCache<T> {
  mtimeMs: number;
  size: number;
  data: T;
}

interface AppMetadataState {
  convMetaCache: JsonFileCache<Map<string, ConversationMeta>> | null;
  lastConvCache: JsonFileCache<Map<string, string[]>> | null;
  mergedVersion: string;
  merged: Map<string, ConversationMeta>;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function parseConversationMetadataJson(raw: unknown): Map<string, ConversationMeta> {
  const result = new Map<string, ConversationMeta>();
  if (!raw || typeof raw !== 'object') return result;

  const root = raw as Record<string, unknown>;
  const conversations =
    root.conversations && typeof root.conversations === 'object'
      ? (root.conversations as Record<string, unknown>)
      : root;

  for (const [id, entry] of Object.entries(conversations)) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const summary =
      obj.summary && typeof obj.summary === 'object'
        ? (obj.summary as Record<string, unknown>)
        : obj;

    const rawUris =
      summary.WorkspaceURIs ?? summary.workspaceUris ?? summary.workspace_uris ?? [];
    const workspacePaths: string[] = [];
    const seen = new Set<string>();

    if (Array.isArray(rawUris)) {
      for (const uri of rawUris) {
        if (typeof uri !== 'string') continue;
        const norm = normalizeFsPath(fileUriToFsPath(uri));
        if (!norm) continue;
        const key = toCompareKey(norm);
        if (!seen.has(key)) {
          seen.add(key);
          workspacePaths.push(norm);
        }
      }
    }

    const titleRaw = summary.Title ?? summary.title;
    const title = typeof titleRaw === 'string' ? titleRaw.trim() : '';

    const updatedRaw =
      summary.UpdatedAt ?? summary.updatedAt ?? obj.last_modified_time ?? obj.updatedAt;
    const updatedAt = typeof updatedRaw === 'string' ? updatedRaw : undefined;
    const updatedAtMs = parseTimestampMs(updatedAt);

    const appDataDirRaw = summary.AppDataDir ?? summary.appDataDir;
    const appDataDir = typeof appDataDirRaw === 'string' ? appDataDirRaw : undefined;

    result.set(id, {
      id,
      title,
      workspacePaths,
      updatedAt,
      updatedAtMs,
      appDataDir,
    });
  }

  return result;
}

function parseLastConversationsJson(raw: unknown): Map<string, string[]> {
  // Maps conversationId -> normalized workspace paths[]
  const convToPaths = new Map<string, string[]>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return convToPaths;

  for (const [rawPath, rawConvId] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawConvId !== 'string' || !rawConvId.trim()) continue;
    const convId = rawConvId.trim();
    const normPath = normalizeFsPath(rawPath);
    if (!normPath) continue;

    let list = convToPaths.get(convId);
    if (!list) {
      list = [];
      convToPaths.set(convId, list);
    }
    const key = toCompareKey(normPath);
    if (!list.some((p) => toCompareKey(p) === key)) {
      list.push(normPath);
    }
  }

  return convToPaths;
}

/**
 * Mtime-cached reader for `<appDir>/cache/conversation_metadata.json` and
 * `<appDir>/cache/last_conversations.json`, mapping `conversationId <-> workspacePaths[]`
 * and conversation titles safely (keeping last good parse on mid-write JSON errors).
 */
export class ConversationMetadataCache {
  private readonly states: Map<string, AppMetadataState> = new Map();

  clear(): void {
    this.states.clear();
  }

  async getAllConversations(appDir: string): Promise<Map<string, ConversationMeta>> {
    const cacheKey = toCompareKey(normalizeFsPath(appDir));
    let state = this.states.get(cacheKey);
    if (!state) {
      state = {
        convMetaCache: null,
        lastConvCache: null,
        mergedVersion: '',
        merged: new Map(),
      };
      this.states.set(cacheKey, state);
    }

    const metaPath = path.join(appDir, 'cache', 'conversation_metadata.json');
    const lastPath = path.join(appDir, 'cache', 'last_conversations.json');

    const [metaResult, lastResult] = await Promise.all([
      this.readCachedJson(metaPath, state.convMetaCache, parseConversationMetadataJson),
      this.readCachedJson(lastPath, state.lastConvCache, parseLastConversationsJson),
    ]);

    state.convMetaCache = metaResult;
    state.lastConvCache = lastResult;

    const version = `${metaResult ? `${metaResult.mtimeMs}:${metaResult.size}` : 'none'}|${
      lastResult ? `${lastResult.mtimeMs}:${lastResult.size}` : 'none'
    }`;

    if (state.mergedVersion === version) {
      return state.merged;
    }

    const merged = new Map<string, ConversationMeta>();
    if (metaResult) {
      for (const [id, meta] of metaResult.data.entries()) {
        merged.set(id, {
          ...meta,
          workspacePaths: [...meta.workspacePaths],
        });
      }
    }

    if (lastResult) {
      for (const [convId, paths] of lastResult.data.entries()) {
        const existing = merged.get(convId);
        if (existing) {
          const seen = new Set(existing.workspacePaths.map(toCompareKey));
          for (const wp of paths) {
            const key = toCompareKey(wp);
            if (!seen.has(key)) {
              seen.add(key);
              existing.workspacePaths.push(wp);
            }
          }
        } else {
          merged.set(convId, {
            id: convId,
            title: '',
            workspacePaths: [...paths],
          });
        }
      }
    }

    state.merged = merged;
    state.mergedVersion = version;
    return merged;
  }

  async getConversation(appDir: string, conversationId: string): Promise<ConversationMeta | null> {
    const all = await this.getAllConversations(appDir);
    return all.get(conversationId) ?? null;
  }

  async findConversationsForWorkspace(
    appDir: string,
    workspacePath: string,
  ): Promise<ConversationMeta[]> {
    const all = await this.getAllConversations(appDir);
    const matches: ConversationMeta[] = [];
    for (const meta of all.values()) {
      if (meta.workspacePaths.some((wp) => pathsMatchOrContained(workspacePath, wp))) {
        matches.push(meta);
      }
    }
    return matches;
  }

  private async readCachedJson<T>(
    filePath: string,
    existing: JsonFileCache<T> | null,
    parser: (raw: unknown) => T,
  ): Promise<JsonFileCache<T> | null> {
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return null;
    }

    if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
      return existing;
    }

    try {
      const content = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(content) as unknown;
      return {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        data: parser(parsed),
      };
    } catch {
      // Mid-write partial JSON or read error: retain last good parse if available.
      return existing;
    }
  }
}
