/**
 * Ephemeral `share` / `branch` Git Worktree Inspector, Collision Detector,
 * Diff Engine, and Safe Merge / Cherry-Pick Lander for AGY Swarm Bridge.
 *
 * Security invariants:
 * - Pure `node:child_process` `execFile('git', args, { cwd, windowsHide: true, timeout })`.
 * - Zero shell string interpolation (`shell` is never enabled).
 * - Cross-platform path normalization for AGY `/C:/Users/...` and `file:///...` paths.
 * - Serialized per-target landings, pre-existing Git sequencer preservation, verified OIDs,
 *   and fail-closed status & target ancestry verification.
 */

import { execFile } from 'node:child_process'
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

export type WorkspaceMode = 'inherit' | 'share' | 'branch'

export interface WorktreeStatus {
  worktreePath: string
  exists: boolean
  statusVerified: boolean
  ancestryVerified: boolean
  branch: string | null
  headSha: string | null
  fullHeadSha: string | null
  mergeBaseSha: string | null
  dirtyCount: number
  untrackedCount: number
  changedFiles: string[]
  aheadCount: number
  behindCount: number
  unmergedRisk: boolean
  error?: string | null
}

export interface AuditMemberInput {
  name: string
  status: string
  killed?: boolean
  donePosted?: boolean
  workspaceMode?: string
  workspace_mode?: string
  workspacePath?: string | null
  workspace?: string | null
}

export interface WorktreeCollision {
  filePath: string
  members: string[]
}

export interface WorktreeMemberAudit extends WorktreeStatus {
  memberName: string
  status: string
  killed: boolean
  donePosted: boolean
  workspaceMode: WorkspaceMode
  collisions: string[]
}

export interface WorktreeAuditReport {
  auditedAt: number
  baseRepoPath: string | null
  worktrees: WorktreeMemberAudit[]
  members: WorktreeMemberAudit[]
  byMember: Record<string, WorktreeMemberAudit>
  collisions: Array<{ filePath: string; members: string[] }>
  unmergedMembers: string[]
  unmergedDoneMembers: string[]
  errorMembers: string[]
  safeToKillAll: boolean
}

export interface WorktreeDiffResult {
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

export interface LandWorkerWorktreeOptions {
  worktreePath: string
  targetRepoPath: string
  mode: 'merge' | 'cherry-pick'
  memberName?: string
  allowDetachedTarget?: boolean
  /** @internal Test hook invoked after inspection under the target lock, before landing. */
  onAfterInspect?: (inspected: {
    workerHeadSha: string
    targetHeadSha: string
    workerBranch: string | null
  }) => Promise<void> | void
  /** @internal Test hook invoked before `--abort` on merge/cherry-pick failure. */
  onBeforeAbort?: () => Promise<void> | void
}

export interface LandWorkerWorktreeResult {
  ok: boolean
  summary: string
  commitsLanded: number
  error?: string
  rollbackFailed?: boolean
}

interface GitExecResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
}

const DEFAULT_GIT_TIMEOUT_MS = 10_000
const MAX_GIT_BUFFER_BYTES = 16 * 1024 * 1024
const DEFAULT_DIFF_MAX_CHARS = 32_000
const AUDIT_CONCURRENCY_LIMIT = 4
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

const GIT_IN_PROGRESS_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REBASE_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
] as const

const targetLandingLocks = new Map<string, Promise<void>>()

async function withTargetRepoLock<T>(
  canonicalTargetKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = targetLandingLocks.get(canonicalTargetKey) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = prev.then(() => current)
  targetLandingLocks.set(canonicalTargetKey, queued)

  await prev
  try {
    return await fn()
  } finally {
    release()
    if (targetLandingLocks.get(canonicalTargetKey) === queued) {
      targetLandingLocks.delete(canonicalTargetKey)
    }
  }
}

/**
 * Normalizes workspace paths emitted by AGY `members.json` and `conversation_metadata.json`.
 *
 * Specifically handles:
 * - `file:///C:/Users/...` and `file:///home/...` URIs
 * - AGY Windows paths with a leading slash (`/C:/Users/.../worktrees/<conv>/swarm-<name>-<hash>`)
 *   by stripping `/^\/([A-Za-z]:\/)/` on `win32`
 * - UNC paths (`\\wsl.localhost\...` or `file://wsl.localhost/...`)
 */
export function normalizeWorktreePath(
  rawPath: string,
  platform: string = process.platform,
): string {
  if (typeof rawPath !== 'string') {
    return ''
  }
  let p = rawPath.trim()
  if (!p) {
    return ''
  }

  if (/^file:\/\//i.test(p)) {
    const withoutScheme = p.slice('file://'.length)
    let decoded = withoutScheme
    try {
      decoded = decodeURIComponent(withoutScheme)
    } catch {
      decoded = withoutScheme
    }
    if (decoded.startsWith('/')) {
      p = decoded
    } else if (platform === 'win32') {
      // UNC file URI: file://server/share/path -> \\server\share\path
      p = `\\\\${decoded.replace(/\//g, '\\')}`
    } else {
      p = `/${decoded}`
    }
  }

  if (platform === 'win32') {
    // Strip leading slash before drive letter: /C:/Users/... -> C:/Users/...
    const slashNormalized = p.replace(/\\/g, '/')
    const stripped = slashNormalized
      .replace(/^\/([A-Za-z]:\/)/, '$1')
      .replace(/^\/+([A-Za-z]:\/)/, '$1')
    let winPath = path.win32.normalize(stripped)
    if (/^[a-z]:\\/.test(winPath)) {
      winPath = winPath[0].toUpperCase() + winPath.slice(1)
    }
    if (winPath.length > 3 && winPath.endsWith('\\') && !/^[A-Za-z]:\\$/.test(winPath)) {
      winPath = winPath.replace(/\\+$/, '')
    }
    return winPath
  }

  let posixPath = path.posix.normalize(p)
  if (posixPath.length > 1 && posixPath.endsWith('/')) {
    posixPath = posixPath.replace(/\/+$/, '')
  }
  return posixPath
}

function toPosixRepoPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

function runGit(
  cwd: string,
  args: readonly string[],
  options?: {
    readOnly?: boolean
    timeoutMs?: number
    extraEnv?: Record<string, string | undefined>
  },
): Promise<GitExecResult> {
  const readOnly = options?.readOnly ?? true
  const timeout = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    ...options?.extraEnv,
  }
  if (readOnly) {
    env.GIT_OPTIONAL_LOCKS = '0'
  }

  return new Promise((resolve) => {
    const child = execFile(
      'git',
      [...args],
      {
        cwd,
        windowsHide: true,
        timeout,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
        encoding: 'utf8',
        env,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            ok: true,
            code: 0,
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          })
          return
        }
        const rawCode = (error as { code?: unknown }).code
        resolve({
          ok: false,
          code: typeof rawCode === 'number' ? rawCode : null,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr:
            typeof stderr === 'string' && stderr.length > 0
              ? stderr
              : error.message,
        })
      },
    )
    child.stdin?.end()
  })
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  if (!dirPath) {
    return false
  }
  try {
    const info = await stat(dirPath)
    return info.isDirectory()
  } catch {
    return false
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  if (!targetPath) {
    return false
  }
  try {
    await lstat(targetPath)
    return true
  } catch {
    return false
  }
}

async function pathsReferToSameDirectory(a: string, b: string): Promise<boolean> {
  if (!a || !b) {
    return false
  }
  const normA = normalizeWorktreePath(a)
  const normB = normalizeWorktreePath(b)
  if (process.platform === 'win32') {
    if (normA.toLowerCase() === normB.toLowerCase()) {
      return true
    }
  } else if (normA === normB) {
    return true
  }

  try {
    const [realA, realB] = await Promise.all([realpath(normA), realpath(normB)])
    return process.platform === 'win32'
      ? realA.toLowerCase() === realB.toLowerCase()
      : realA === realB
  } catch {
    return false
  }
}

async function resolveGitDir(repoPath: string): Promise<string | null> {
  const res = await runGit(repoPath, ['rev-parse', '--git-dir'])
  const raw = res.ok ? res.stdout.trim() : ''
  if (!raw) {
    return null
  }
  return path.resolve(repoPath, raw)
}

async function resolveGitCommonObjectsDir(repoPath: string): Promise<string | null> {
  const res = await runGit(repoPath, ['rev-parse', '--git-common-dir'])
  const raw = res.ok ? res.stdout.trim() : ''
  if (!raw) {
    return null
  }
  const commonDir = path.resolve(repoPath, raw)
  const objectsDir = path.join(commonDir, 'objects')
  return (await isExistingDirectory(objectsDir)) ? objectsDir : null
}

function buildAlternateObjectsEnv(
  objectsDir: string | null,
): Record<string, string | undefined> | undefined {
  if (!objectsDir) {
    return undefined
  }
  const existing = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  const combined = existing ? `${existing}${path.delimiter}${objectsDir}` : objectsDir
  return { GIT_ALTERNATE_OBJECT_DIRECTORIES: combined }
}

async function detectInProgressGitOperations(gitDir: string): Promise<string[]> {
  const checks = await Promise.all(
    GIT_IN_PROGRESS_MARKERS.map(async (marker) => ({
      marker,
      present: await pathExists(path.join(gitDir, marker)),
    })),
  )
  return checks.filter((item) => item.present).map((item) => item.marker)
}

async function resolveEmptyTreeOid(
  repoPath: string,
  hintOid?: string | null,
): Promise<string> {
  const res = await runGit(repoPath, ['hash-object', '-t', 'tree', '--stdin'])
  const candidate = res.ok ? res.stdout.trim() : ''
  if (HEX_OID_RE.test(candidate)) {
    return candidate
  }
  if (hintOid && hintOid.length === 64) {
    return EMPTY_TREE_SHA256
  }
  const fmtRes = await runGit(repoPath, ['rev-parse', '--show-object-format'])
  if (fmtRes.ok && fmtRes.stdout.trim().toLowerCase() === 'sha256') {
    return EMPTY_TREE_SHA256
  }
  return EMPTY_TREE_SHA1
}

interface ParsedStatus {
  dirtyCount: number
  untrackedCount: number
  workingTreeFiles: string[]
  untrackedFiles: string[]
}

/**
 * Parses `git status --porcelain=v1 -z -uall` output without trimming leading spaces
 * so unstaged status codes like `' M path'` retain their exact fixed 3-character prefix.
 */
function parsePorcelainStatusZ(rawStdout: string): ParsedStatus {
  if (!rawStdout) {
    return {
      dirtyCount: 0,
      untrackedCount: 0,
      workingTreeFiles: [],
      untrackedFiles: [],
    }
  }

  const tokens = rawStdout.split('\0')
  let dirtyCount = 0
  let untrackedCount = 0
  const fileSet = new Set<string>()
  const untrackedSet = new Set<string>()

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) {
      continue
    }

    const x = entry[0]
    const y = entry[1]
    const primaryPath = toPosixRepoPath(entry.slice(3))

    if (x === '?' && y === '?') {
      untrackedCount += 1
      if (primaryPath) {
        fileSet.add(primaryPath)
        untrackedSet.add(primaryPath)
      }
      continue
    }

    if (x === '!' && y === '!') {
      continue
    }

    dirtyCount += 1
    if (primaryPath) {
      fileSet.add(primaryPath)
    }

    // Renames (R) and copies (C) emit a second NUL-terminated source path in `-z` mode.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPathRaw = tokens[i + 1]
      if (origPathRaw !== undefined) {
        i += 1
        const origPath = toPosixRepoPath(origPathRaw)
        if (origPath) {
          fileSet.add(origPath)
        }
      }
    }
  }

  return {
    dirtyCount,
    untrackedCount,
    workingTreeFiles: [...fileSet].sort(),
    untrackedFiles: [...untrackedSet].sort(),
  }
}

function parseNullDelimitedPaths(rawStdout: string): string[] {
  if (!rawStdout) {
    return []
  }
  const result = new Set<string>()
  for (const item of rawStdout.split('\0')) {
    if (!item) {
      continue
    }
    const normalized = toPosixRepoPath(item)
    if (normalized) {
      result.add(normalized)
    }
  }
  return [...result].sort()
}

async function discoverMainWorktreePath(worktreePath: string): Promise<string | null> {
  const res = await runGit(worktreePath, ['worktree', 'list', '--porcelain'])
  if (!res.ok || !res.stdout) {
    return null
  }
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      const mainPath = normalizeWorktreePath(line.slice('worktree '.length))
      if (mainPath && !(await pathsReferToSameDirectory(mainPath, worktreePath))) {
        return mainPath
      }
      return null
    }
  }
  return null
}

async function resolveRepoHeadSha(repoPath: string): Promise<string | null> {
  if (!(await isExistingDirectory(repoPath))) {
    return null
  }
  const res = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (!res.ok) {
    return null
  }
  const sha = res.stdout.trim()
  return HEX_OID_RE.test(sha) ? sha : null
}

async function readGitStateLines(filePath: string): Promise<string[] | null> {
  try {
    const content = await readFile(filePath, 'utf8')
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch {
    return null
  }
}

/**
 * Inspects a single member worktree (`share` linked git worktree or `branch` clone).
 */
export async function inspectMemberWorktree(
  worktreePath: string,
  baseRepoPath?: string | null,
): Promise<WorktreeStatus> {
  const normalizedPath = normalizeWorktreePath(worktreePath)
  const emptyStatus: WorktreeStatus = {
    worktreePath: normalizedPath,
    exists: false,
    statusVerified: false,
    ancestryVerified: false,
    branch: null,
    headSha: null,
    fullHeadSha: null,
    mergeBaseSha: null,
    dirtyCount: 0,
    untrackedCount: 0,
    changedFiles: [],
    aheadCount: 0,
    behindCount: 0,
    unmergedRisk: false,
  }

  if (!normalizedPath || !(await isExistingDirectory(normalizedPath))) {
    return emptyStatus
  }

  const insideRes = await runGit(normalizedPath, ['rev-parse', '--is-inside-work-tree'])
  if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
    return {
      ...emptyStatus,
      unmergedRisk: true,
      error: (insideRes.stderr || 'Directory is not a valid git worktree').trim(),
    }
  }

  const [gitDir, branchRes, fullHeadRes, shortHeadRes, statusRes] = await Promise.all([
    resolveGitDir(normalizedPath),
    runGit(normalizedPath, ['symbolic-ref', '--short', '-q', 'HEAD']),
    runGit(normalizedPath, ['rev-parse', '--verify', 'HEAD^{commit}']),
    runGit(normalizedPath, ['rev-parse', '--short', 'HEAD']),
    runGit(normalizedPath, ['status', '--porcelain=v1', '-z', '-uall']),
  ])

  const inProgressOps = gitDir ? await detectInProgressGitOperations(gitDir) : []
  const branch = branchRes.ok && branchRes.stdout.trim().length > 0 ? branchRes.stdout.trim() : null
  const fullHeadCandidate = fullHeadRes.ok ? fullHeadRes.stdout.trim() : ''
  const fullHeadSha = HEX_OID_RE.test(fullHeadCandidate) ? fullHeadCandidate : null
  const headSha =
    shortHeadRes.ok && shortHeadRes.stdout.trim().length > 0
      ? shortHeadRes.stdout.trim()
      : fullHeadSha
        ? fullHeadSha.slice(0, 7)
        : null

  const statusVerified = statusRes.ok && Boolean(gitDir)
  const errors: string[] = []
  if (!statusRes.ok) {
    errors.push((statusRes.stderr || 'Failed to read git status').trim())
  } else if (!gitDir) {
    errors.push('Failed to resolve git directory for worktree')
  }

  const parsedStatus = statusRes.ok
    ? parsePorcelainStatusZ(statusRes.stdout)
    : { dirtyCount: 0, untrackedCount: 0, workingTreeFiles: [], untrackedFiles: [] }

  const changedFileSet = new Set<string>(parsedStatus.workingTreeFiles)
  let mergeBaseSha: string | null = null
  let aheadCount = 0
  let behindCount = 0
  let ancestryVerified = false

  const explicitBaseProvided = typeof baseRepoPath === 'string' && baseRepoPath.trim().length > 0
  const effectiveBasePath = explicitBaseProvided
    ? normalizeWorktreePath(baseRepoPath!)
    : await discoverMainWorktreePath(normalizedPath)

  if (!fullHeadSha) {
    ancestryVerified = false
    errors.push((fullHeadRes.stderr || 'Worktree has no valid HEAD commit').trim())
  } else if (
    effectiveBasePath &&
    !(await pathsReferToSameDirectory(normalizedPath, effectiveBasePath))
  ) {
    const baseHeadSha = await resolveRepoHeadSha(effectiveBasePath)
    if (!baseHeadSha) {
      ancestryVerified = false
      errors.push(`Failed to resolve HEAD commit in base repository (${effectiveBasePath})`)
    } else if (baseHeadSha.length !== fullHeadSha.length) {
      ancestryVerified = false
      errors.push('Git object format mismatch between worktree and base repository')
    } else {
      // 1. Direct reachability check inside baseRepoPath's own object store (no alternates):
      //    exit code 0 proves `baseRepoPath`'s HEAD already contains `fullHeadSha`.
      const [isAncInBaseRes, baseObjectsDir] = await Promise.all([
        runGit(effectiveBasePath, ['merge-base', '--is-ancestor', fullHeadSha, baseHeadSha]),
        resolveGitCommonObjectsDir(effectiveBasePath),
      ])
      const reachableInBase = isAncInBaseRes.ok
      const altEnv = buildAlternateObjectsEnv(baseObjectsDir)

      // 2. Compute exact merge-base and ahead/behind counts directly against `baseHeadSha`
      //    (never against the clone's own `@{upstream}` or `origin/HEAD`).
      const [mergeBaseRes, countsRes] = await Promise.all([
        runGit(normalizedPath, ['merge-base', fullHeadSha, baseHeadSha], { extraEnv: altEnv }),
        runGit(
          normalizedPath,
          ['rev-list', '--left-right', '--count', `${baseHeadSha}...${fullHeadSha}`, '--'],
          { extraEnv: altEnv },
        ),
      ])

      let countsParsed = false
      if (countsRes.ok) {
        const parts = countsRes.stdout.trim().split(/\s+/)
        if (parts.length >= 2) {
          const parsedBehind = Number.parseInt(parts[0], 10)
          const parsedAhead = Number.parseInt(parts[1], 10)
          if (
            Number.isFinite(parsedBehind) &&
            parsedBehind >= 0 &&
            Number.isFinite(parsedAhead) &&
            parsedAhead >= 0
          ) {
            behindCount = parsedBehind
            aheadCount = parsedAhead
            countsParsed = true
          }
        }
      }

      if (!countsParsed) {
        ancestryVerified = false
        errors.push(
          (countsRes.stderr || 'Failed to verify commit ancestry against base repository').trim(),
        )
      } else if (!reachableInBase && aheadCount === 0) {
        // Fail-closed: never report 0 ahead / safe to discard if baseRepoPath itself lacks fullHeadSha.
        ancestryVerified = false
        errors.push('Worker HEAD commit is not reachable from base repository HEAD')
      } else {
        ancestryVerified = true
      }

      if (mergeBaseRes.ok) {
        const mbCandidate = mergeBaseRes.stdout.trim()
        if (HEX_OID_RE.test(mbCandidate)) {
          mergeBaseSha = mbCandidate
        }
      }

      if (mergeBaseSha) {
        if (mergeBaseSha !== fullHeadSha) {
          const committedDiffRes = await runGit(
            normalizedPath,
            ['diff', '--name-only', '-z', mergeBaseSha, fullHeadSha, '--'],
            { extraEnv: altEnv },
          )
          if (committedDiffRes.ok) {
            for (const f of parseNullDelimitedPaths(committedDiffRes.stdout)) {
              changedFileSet.add(f)
            }
          } else {
            ancestryVerified = false
            errors.push(
              (committedDiffRes.stderr || 'Failed to list committed worktree changes').trim(),
            )
          }
        }
      } else if (ancestryVerified && aheadCount > 0) {
        // Disjoint/orphan history: collect all files in worker HEAD tree so collisions are still caught.
        const rootFilesRes = await runGit(normalizedPath, [
          'diff-tree',
          '--root',
          '--no-commit-id',
          '--name-only',
          '-r',
          '-z',
          fullHeadSha,
          '--',
        ])
        if (rootFilesRes.ok) {
          for (const f of parseNullDelimitedPaths(rootFilesRes.stdout)) {
            changedFileSet.add(f)
          }
        }
      }
    }
  } else if (!effectiveBasePath) {
    ancestryVerified = false
    errors.push('Cannot verify target reachability without baseRepoPath')
  } else {
    // `effectiveBasePath` resolved and refers to the same directory as `normalizedPath`.
    mergeBaseSha = fullHeadSha
    ancestryVerified = true
  }

  const changedFiles = [...changedFileSet].sort()
  const combinedError = errors.length > 0 ? errors.join('; ') : null
  const unmergedRisk =
    !statusVerified ||
    !ancestryVerified ||
    parsedStatus.dirtyCount > 0 ||
    parsedStatus.untrackedCount > 0 ||
    aheadCount > 0 ||
    inProgressOps.length > 0 ||
    Boolean(combinedError)

  return {
    worktreePath: normalizedPath,
    exists: true,
    statusVerified,
    ancestryVerified,
    branch,
    headSha,
    fullHeadSha,
    mergeBaseSha,
    dirtyCount: parsedStatus.dirtyCount,
    untrackedCount: parsedStatus.untrackedCount,
    changedFiles,
    aheadCount,
    behindCount,
    unmergedRisk,
    error: combinedError,
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return []
  }
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runnerCount = Math.max(1, Math.min(limit, items.length))

  const runners = Array.from({ length: runnerCount }, async () => {
    while (true) {
      const current = nextIndex
      nextIndex += 1
      if (current >= items.length) {
        return
      }
      results[current] = await worker(items[current], current)
    }
  })

  await Promise.all(runners)
  return results
}

function normalizeWorkspaceMode(rawMode?: string): WorkspaceMode {
  if (rawMode === 'share' || rawMode === 'branch' || rawMode === 'inherit') {
    return rawMode
  }
  return 'share'
}

/**
 * Concurrently inspects swarm member worktrees (limit 4), detecting cross-worker
 * file collisions and kill-loss risks (`unmergedMembers`, `safeToKillAll`).
 */
export async function auditSwarmWorktrees(
  members: ReadonlyArray<AuditMemberInput>,
  baseRepoPath?: string | null,
): Promise<WorktreeAuditReport> {
  const normalizedBase =
    baseRepoPath && baseRepoPath.trim().length > 0 ? normalizeWorktreePath(baseRepoPath) : null

  const candidates: Array<{
    member: AuditMemberInput
    mode: WorkspaceMode
    rawPath: string
  }> = []

  for (const member of members) {
    const rawMode = member.workspaceMode ?? member.workspace_mode
    if (rawMode === 'inherit') {
      continue
    }
    const rawPath = (member.workspacePath ?? member.workspace ?? '').trim()
    if (!rawPath) {
      continue
    }
    const normalizedMemberPath = normalizeWorktreePath(rawPath)
    if (!normalizedMemberPath) {
      continue
    }
    if (normalizedBase && (await pathsReferToSameDirectory(normalizedMemberPath, normalizedBase))) {
      continue
    }
    candidates.push({
      member,
      mode: normalizeWorkspaceMode(rawMode),
      rawPath,
    })
  }

  const inspected = await mapWithConcurrency(
    candidates,
    AUDIT_CONCURRENCY_LIMIT,
    async ({ member, mode, rawPath }): Promise<WorktreeMemberAudit> => {
      const status = await inspectMemberWorktree(rawPath, normalizedBase)
      const killed = Boolean(member.killed) || member.status === 'killed'
      const donePosted = Boolean(member.donePosted)
      return {
        ...status,
        memberName: member.name,
        status: member.status,
        killed,
        donePosted,
        workspaceMode: mode,
        collisions: [],
      }
    },
  )

  const fileOwners = new Map<string, string[]>()
  for (const item of inspected) {
    if (!item.exists || item.killed) {
      continue
    }
    for (const filePath of item.changedFiles) {
      let owners = fileOwners.get(filePath)
      if (!owners) {
        owners = []
        fileOwners.set(filePath, owners)
      }
      if (!owners.includes(item.memberName)) {
        owners.push(item.memberName)
      }
    }
  }

  const collisions: WorktreeCollision[] = []
  const memberCollisions = new Map<string, string[]>()

  for (const filePath of [...fileOwners.keys()].sort()) {
    const owners = fileOwners.get(filePath)!
    if (owners.length >= 2) {
      collisions.push({
        filePath,
        members: [...owners],
      })
      for (const owner of owners) {
        let list = memberCollisions.get(owner)
        if (!list) {
          list = []
          memberCollisions.set(owner, list)
        }
        list.push(filePath)
      }
    }
  }

  const byMember: Record<string, WorktreeMemberAudit> = {}
  const unmergedMembers: string[] = []
  const unmergedDoneMembers: string[] = []
  const errorMembers: string[] = []

  for (const item of inspected) {
    item.collisions = memberCollisions.get(item.memberName) ?? []
    byMember[item.memberName] = item
    const verificationFailed = item.exists && (!item.statusVerified || !item.ancestryVerified)
    if (!item.killed && (item.error || verificationFailed)) {
      errorMembers.push(item.memberName)
    }
    if (item.exists && !item.killed && (item.unmergedRisk || verificationFailed)) {
      unmergedMembers.push(item.memberName)
      if (item.donePosted) {
        unmergedDoneMembers.push(item.memberName)
      }
    }
  }

  return {
    auditedAt: Date.now(),
    baseRepoPath: normalizedBase,
    worktrees: inspected,
    members: inspected,
    byMember,
    collisions,
    unmergedMembers,
    unmergedDoneMembers,
    errorMembers,
    safeToKillAll:
      unmergedMembers.length === 0 &&
      collisions.length === 0 &&
      errorMembers.length === 0,
  }
}

function truncateUtf16Safe(
  input: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (input.length <= maxChars) {
    return { text: input, truncated: false }
  }
  let end = maxChars
  if (end > 0) {
    const code = input.charCodeAt(end - 1)
    // Avoid splitting a UTF-16 surrogate pair at the boundary.
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1
    }
  }
  return {
    text: input.slice(0, end),
    truncated: true,
  }
}

function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function formatUntrackedFilePatch(
  worktreeRoot: string,
  relPosixPath: string,
  maxBytesToRead: number,
): Promise<{ patch: string; statLine: string; overflowed: boolean }> {
  const absPath = path.resolve(worktreeRoot, ...relPosixPath.split('/'))
  if (!isPathInsideRoot(worktreeRoot, absPath)) {
    return { patch: '', statLine: '', overflowed: false }
  }

  try {
    const linkInfo = await lstat(absPath)
    if (linkInfo.isSymbolicLink()) {
      return {
        patch: `diff --git a/${relPosixPath} b/${relPosixPath}\nnew file mode 120000\n--- /dev/null\n+++ b/${relPosixPath}\n`,
        statLine: ` ${relPosixPath} (untracked symlink) | 1 +`,
        overflowed: false,
      }
    }
    if (!linkInfo.isFile()) {
      return { patch: '', statLine: '', overflowed: false }
    }

    const cap = Math.max(1024, maxBytesToRead)
    const handle = await open(absPath, 'r')
    try {
      const readLen = Math.min(linkInfo.size, cap)
      const buffer = new Uint8Array(readLen)
      const { bytesRead } = await handle.read(buffer, 0, readLen, 0)
      const slice = buffer.subarray(0, bytesRead)

      if (slice.includes(0)) {
        return {
          patch:
            `diff --git a/${relPosixPath} b/${relPosixPath}\n` +
            `new file mode 100644\n` +
            `Binary files /dev/null and b/${relPosixPath} differ\n`,
          statLine: ` ${relPosixPath} (untracked) | Bin 0 -> ${linkInfo.size} bytes`,
          overflowed: false,
        }
      }

      const content = new TextDecoder('utf-8').decode(slice)
      const rawLines = content.length === 0 ? [] : content.replace(/\r\n/g, '\n').split('\n')
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '' && content.endsWith('\n')) {
        rawLines.pop()
      }

      const header =
        `diff --git a/${relPosixPath} b/${relPosixPath}\n` +
        `new file mode 100644\n` +
        `--- /dev/null\n` +
        `+++ b/${relPosixPath}\n` +
        (rawLines.length > 0 ? `@@ -0,0 +1,${rawLines.length} @@\n` : '')

      const body = rawLines.length > 0 ? `${rawLines.map((l) => `+${l}`).join('\n')}\n` : ''
      return {
        patch: header + body,
        statLine: ` ${relPosixPath} (untracked) | ${rawLines.length} +`,
        overflowed: linkInfo.size > bytesRead,
      }
    } finally {
      await handle.close()
    }
  } catch {
    return { patch: '', statLine: '', overflowed: false }
  }
}

/**
 * Produces a unified diff + summary stat combining committed changes since merge-base
 * with staged, unstaged, and untracked working-tree changes, safely capped at `maxChars`.
 */
export async function getWorktreeDiff(
  worktreePath: string,
  baseRepoPath?: string | null,
  maxChars: number = DEFAULT_DIFF_MAX_CHARS,
): Promise<WorktreeDiffResult> {
  const effectiveMaxChars =
    typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : DEFAULT_DIFF_MAX_CHARS

  const status = await inspectMemberWorktree(worktreePath, baseRepoPath)
  if (!status.exists) {
    return {
      worktreePath: status.worktreePath,
      exists: false,
      branch: null,
      headSha: null,
      stat: '',
      diff: '',
      truncated: false,
      changedFiles: [],
      error: status.error ?? null,
    }
  }

  const diffBase =
    status.mergeBaseSha ??
    status.fullHeadSha ??
    (await resolveEmptyTreeOid(status.worktreePath, status.fullHeadSha))

  const normalizedBase =
    baseRepoPath && baseRepoPath.trim().length > 0 ? normalizeWorktreePath(baseRepoPath) : null
  let altEnv: Record<string, string | undefined> | undefined
  if (
    normalizedBase &&
    !(await pathsReferToSameDirectory(status.worktreePath, normalizedBase))
  ) {
    const baseHead = await resolveRepoHeadSha(normalizedBase)
    if (baseHead && (!status.fullHeadSha || baseHead.length === status.fullHeadSha.length)) {
      altEnv = buildAlternateObjectsEnv(await resolveGitCommonObjectsDir(normalizedBase))
    }
  }

  const [statRes, diffRes, statusZRes] = await Promise.all([
    runGit(
      status.worktreePath,
      ['--no-pager', 'diff', '--no-ext-diff', '--no-color', '--stat', diffBase, '--'],
      { extraEnv: altEnv },
    ),
    runGit(
      status.worktreePath,
      ['--no-pager', 'diff', '--no-ext-diff', '--no-color', diffBase, '--'],
      { extraEnv: altEnv },
    ),
    runGit(status.worktreePath, ['status', '--porcelain=v1', '-z', '-uall']),
  ])

  const untrackedFiles = statusZRes.ok
    ? parsePorcelainStatusZ(statusZRes.stdout).untrackedFiles
    : []

  const statParts: string[] = []
  if (statRes.ok && statRes.stdout.trim().length > 0) {
    statParts.push(statRes.stdout.trimEnd())
  }

  let combinedDiff = diffRes.ok ? diffRes.stdout : ''
  let hitUntrackedOverflow = false

  for (const relPath of untrackedFiles) {
    if (combinedDiff.length > effectiveMaxChars) {
      statParts.push(` ${relPath} (untracked) | new file`)
      hitUntrackedOverflow = true
      continue
    }
    const remainingBudget = effectiveMaxChars - combinedDiff.length + 4096
    const { patch, statLine, overflowed } = await formatUntrackedFilePatch(
      status.worktreePath,
      relPath,
      remainingBudget,
    )
    if (statLine) {
      statParts.push(statLine)
    }
    if (patch) {
      if (combinedDiff.length > 0 && !combinedDiff.endsWith('\n')) {
        combinedDiff += '\n'
      }
      combinedDiff += patch
    }
    if (overflowed) {
      hitUntrackedOverflow = true
    }
  }

  const { text: truncatedDiff, truncated } = truncateUtf16Safe(combinedDiff, effectiveMaxChars)

  let diffError: string | null = null
  if (!diffRes.ok) {
    diffError = (diffRes.stderr || 'Failed to read git diff').trim()
  } else if (!statusZRes.ok) {
    diffError = (statusZRes.stderr || 'Failed to read git status').trim()
  } else if (!status.statusVerified && status.error) {
    diffError = status.error
  }

  return {
    worktreePath: status.worktreePath,
    exists: true,
    branch: status.branch,
    headSha: status.headSha,
    stat: statParts.join('\n'),
    diff: truncatedDiff,
    truncated: truncated || hitUntrackedOverflow,
    changedFiles: status.changedFiles,
    error: diffError,
  }
}

async function resolveFallbackIdentityArgs(repoPath: string): Promise<string[]> {
  const [nameRes, emailRes] = await Promise.all([
    runGit(repoPath, ['config', '--get', 'user.name']),
    runGit(repoPath, ['config', '--get', 'user.email']),
  ])
  const hasName = nameRes.ok && nameRes.stdout.trim().length > 0
  const hasEmail = emailRes.ok && emailRes.stdout.trim().length > 0
  if (hasName && hasEmail) {
    return []
  }
  const args: string[] = []
  if (!hasName) {
    args.push('-c', 'user.name=Orca AGY Swarm Bridge')
  }
  if (!hasEmail) {
    args.push('-c', 'user.email=agy-swarm@orca.local')
  }
  return args
}

/**
 * Safely lands commits from a worker's `share` or `branch` worktree into `targetRepoPath`
 * via serialized `git merge --no-edit -m ... <verifiedOid>` or chronological `git cherry-pick`,
 * refusing pre-existing sequencer operations and aborting only operations started by this call.
 */
export async function landWorkerWorktree(
  options: LandWorkerWorktreeOptions,
): Promise<LandWorkerWorktreeResult> {
  const { mode, memberName } = options
  const memberLabel = memberName ? ` from ${memberName}` : ''

  if (mode !== 'merge' && mode !== 'cherry-pick') {
    return {
      ok: false,
      summary: `Unsupported land mode: ${String(mode)}`,
      commitsLanded: 0,
      error: `Invalid mode "${String(mode)}"; expected "merge" or "cherry-pick".`,
    }
  }

  const normalizedWorktree = normalizeWorktreePath(options.worktreePath)
  const normalizedTarget = normalizeWorktreePath(options.targetRepoPath)

  if (!normalizedWorktree || !normalizedTarget) {
    return {
      ok: false,
      summary: 'Both worktreePath and targetRepoPath are required.',
      commitsLanded: 0,
      error: 'Missing worktreePath or targetRepoPath.',
    }
  }

  if (!(await isExistingDirectory(normalizedTarget))) {
    return {
      ok: false,
      summary: 'Target repository does not exist or has no HEAD commit.',
      commitsLanded: 0,
      error: `Target repository not found at ${normalizedTarget}`,
    }
  }

  let canonicalTarget: string
  try {
    canonicalTarget = await realpath(normalizedTarget)
  } catch (err) {
    return {
      ok: false,
      summary: 'Failed to resolve canonical target repository path.',
      commitsLanded: 0,
      error:
        err instanceof Error
          ? err.message
          : `Failed to resolve realpath for ${normalizedTarget}`,
    }
  }

  const lockKey =
    process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget

  return withTargetRepoLock(lockKey, async (): Promise<LandWorkerWorktreeResult> => {
    if (await pathsReferToSameDirectory(normalizedWorktree, normalizedTarget)) {
      return {
        ok: true,
        summary: `Worktree${memberLabel} is already the target repository; nothing to land.`,
        commitsLanded: 0,
      }
    }

    // 1. Under the target lock, inspect target git-dir BEFORE touching anything so we never
    //    clobber or `--abort` someone else's in-progress merge/cherry-pick/rebase/bisect.
    const targetGitDir = await resolveGitDir(normalizedTarget)
    if (!targetGitDir) {
      return {
        ok: false,
        summary: 'Target repository does not exist or is not a valid Git worktree.',
        commitsLanded: 0,
        error: `Target repository is not a valid Git worktree at ${normalizedTarget}`,
      }
    }

    const preExistingTargetOps = await detectInProgressGitOperations(targetGitDir)
    if (preExistingTargetOps.length > 0) {
      return {
        ok: false,
        summary: `Refused to land${memberLabel}: target repository already has an in-progress Git operation (${preExistingTargetOps.join(', ')}). Resolve or abort it manually first.`,
        commitsLanded: 0,
        error: 'git_operation_in_progress',
      }
    }

    if (!(await isExistingDirectory(normalizedWorktree))) {
      return {
        ok: false,
        summary: `Worker worktree${memberLabel} does not exist or has no commits.`,
        commitsLanded: 0,
        error: `Worktree not found at ${normalizedWorktree}`,
      }
    }

    const workerGitDir = await resolveGitDir(normalizedWorktree)
    if (workerGitDir) {
      const preExistingWorkerOps = await detectInProgressGitOperations(workerGitDir)
      if (preExistingWorkerOps.length > 0) {
        return {
          ok: false,
          summary: `Refused to land${memberLabel}: worker worktree has an in-progress Git operation (${preExistingWorkerOps.join(', ')}).`,
          commitsLanded: 0,
          error: `Worker worktree has an in-progress Git operation (${preExistingWorkerOps.join(', ')}).`,
        }
      }
    }

    // 2. Inspect both source worktree and target repository under the target lock.
    const [workerStatus, targetStatus] = await Promise.all([
      inspectMemberWorktree(normalizedWorktree, normalizedTarget),
      inspectMemberWorktree(normalizedTarget, normalizedTarget),
    ])

    if (!workerStatus.exists) {
      return {
        ok: false,
        summary: `Worker worktree${memberLabel} does not exist or is not a valid Git worktree.`,
        commitsLanded: 0,
        error: workerStatus.error ?? `Worktree not valid at ${normalizedWorktree}`,
      }
    }

    if (!targetStatus.exists) {
      return {
        ok: false,
        summary: 'Target repository does not exist or is not a valid Git worktree.',
        commitsLanded: 0,
        error: targetStatus.error ?? `Target repository not valid at ${normalizedTarget}`,
      }
    }

    // Require verified git status on BOTH operands before checking dirtiness or HEAD!
    if (!workerStatus.statusVerified) {
      return {
        ok: false,
        summary: `Refused to land${memberLabel}: failed to verify git status of worker worktree.`,
        commitsLanded: 0,
        error: workerStatus.error ?? 'Worker worktree git status could not be verified.',
      }
    }

    if (!targetStatus.statusVerified) {
      return {
        ok: false,
        summary: 'Refused to land: failed to verify git status of target repository.',
        commitsLanded: 0,
        error: targetStatus.error ?? 'Target repository git status could not be verified.',
      }
    }

    if (!workerStatus.fullHeadSha) {
      return {
        ok: false,
        summary: `Worker worktree${memberLabel} has no valid HEAD commit.`,
        commitsLanded: 0,
        error: workerStatus.error ?? `No HEAD commit found in ${normalizedWorktree}`,
      }
    }

    if (!targetStatus.fullHeadSha) {
      return {
        ok: false,
        summary: 'Target repository has no valid HEAD commit (unborn branch).',
        commitsLanded: 0,
        error: targetStatus.error ?? `Target repository has no HEAD commit at ${normalizedTarget}`,
      }
    }

    if (!targetStatus.branch && options.allowDetachedTarget !== true) {
      return {
        ok: false,
        summary:
          'Refused to land: target repository HEAD is detached. Check out a named branch first or pass allowDetachedTarget: true.',
        commitsLanded: 0,
        error:
          'Target repository HEAD is detached; check out a named branch before landing (or set allowDetachedTarget: true).',
      }
    }

    if (workerStatus.dirtyCount > 0 || workerStatus.untrackedCount > 0) {
      const detail = `Worker worktree${memberLabel} has uncommitted changes (${workerStatus.dirtyCount} modified, ${workerStatus.untrackedCount} untracked).`
      return {
        ok: false,
        summary: `Refused to land${memberLabel}: worker worktree has dirty uncommitted changes.`,
        commitsLanded: 0,
        error: detail,
      }
    }

    if (targetStatus.dirtyCount > 0 || targetStatus.untrackedCount > 0) {
      const detail = `Target repository has dirty local changes (${targetStatus.dirtyCount} modified, ${targetStatus.untrackedCount} untracked).`
      return {
        ok: false,
        summary: 'Refused to land: target repository has dirty local changes.',
        commitsLanded: 0,
        error: detail,
      }
    }

    const verifiedWorkerHead = workerStatus.fullHeadSha
    const verifiedTargetHead = targetStatus.fullHeadSha

    if (verifiedWorkerHead.length !== verifiedTargetHead.length) {
      return {
        ok: false,
        summary: `Refused to land${memberLabel}: Git object format mismatch between worker and target repositories.`,
        commitsLanded: 0,
        error: 'Git object format mismatch (SHA-1 vs SHA-256).',
      }
    }

    if (options.onAfterInspect) {
      await options.onAfterInspect({
        workerHeadSha: verifiedWorkerHead,
        targetHeadSha: verifiedTargetHead,
        workerBranch: workerStatus.branch,
      })
    }

    // 3. Ensure verifiedWorkerHead commit object exists in targetRepoPath.
    const hasCommitObj = await runGit(normalizedTarget, [
      'cat-file',
      '-e',
      `${verifiedWorkerHead}^{commit}`,
    ])
    if (!hasCommitObj.ok) {
      const fetchRes = await runGit(
        normalizedTarget,
        ['fetch', '--no-tags', '--', normalizedWorktree, verifiedWorkerHead],
        { readOnly: false },
      )
      if (!fetchRes.ok) {
        return {
          ok: false,
          summary: `Failed to fetch commits${memberLabel} into target repository.`,
          commitsLanded: 0,
          error: (fetchRes.stderr || fetchRes.stdout || 'git fetch failed').trim(),
        }
      }
      const verifyFetchedObj = await runGit(normalizedTarget, [
        'cat-file',
        '-e',
        `${verifiedWorkerHead}^{commit}`,
      ])
      if (!verifyFetchedObj.ok) {
        return {
          ok: false,
          summary: `Fetched commits${memberLabel}, but verified OID ${verifiedWorkerHead.slice(0, 12)} was not found in target repository.`,
          commitsLanded: 0,
          error: `Commit ${verifiedWorkerHead} missing after git fetch.`,
        }
      }
    }

    const alreadyAncestorRes = await runGit(normalizedTarget, [
      'merge-base',
      '--is-ancestor',
      verifiedWorkerHead,
      verifiedTargetHead,
    ])
    if (alreadyAncestorRes.ok) {
      return {
        ok: true,
        summary: `No new commits to land${memberLabel} (already up to date).`,
        commitsLanded: 0,
      }
    }

    // 4. In cherry-pick mode, reject source history containing merge commits instead of
    //    silently dropping merge commits (and manual conflict resolutions) via `--no-merges`.
    if (mode === 'cherry-pick') {
      const mergeBaseRes = await runGit(normalizedTarget, [
        'merge-base',
        verifiedTargetHead,
        verifiedWorkerHead,
      ])
      const mergeBaseOid =
        mergeBaseRes.ok && HEX_OID_RE.test(mergeBaseRes.stdout.trim())
          ? mergeBaseRes.stdout.trim()
          : null
      const mergeRange = mergeBaseOid
        ? `${mergeBaseOid}..${verifiedWorkerHead}`
        : `${verifiedTargetHead}..${verifiedWorkerHead}`

      const mergeCountRes = await runGit(normalizedTarget, [
        'rev-list',
        '--merges',
        '--count',
        mergeRange,
        '--',
      ])
      if (!mergeCountRes.ok) {
        return {
          ok: false,
          summary: `Failed to inspect merge commits${memberLabel} before cherry-pick.`,
          commitsLanded: 0,
          error: (mergeCountRes.stderr || mergeCountRes.stdout || 'git rev-list --merges failed').trim(),
        }
      }
      const mergeCommitCount = Number.parseInt(mergeCountRes.stdout.trim(), 10)
      if (!Number.isFinite(mergeCommitCount) || mergeCommitCount < 0) {
        return {
          ok: false,
          summary: `Failed to parse merge commit count${memberLabel} before cherry-pick.`,
          commitsLanded: 0,
          error: `Unexpected git rev-list --merges --count output: "${mergeCountRes.stdout.trim()}"`,
        }
      }
      if (mergeCommitCount > 0) {
        return {
          ok: false,
          summary: `Refused cherry-pick${memberLabel}: source history contains ${mergeCommitCount} merge commit(s). Use mode: "merge" instead to preserve merge commits and conflict resolutions.`,
          commitsLanded: 0,
          error: `Source history contains ${mergeCommitCount} merge commit(s) in ${mergeRange}; use mode: "merge" instead of "cherry-pick".`,
        }
      }
    }

    const revListRes = await runGit(normalizedTarget, [
      'rev-list',
      '--reverse',
      `${verifiedTargetHead}..${verifiedWorkerHead}`,
      '--',
    ])
    if (!revListRes.ok) {
      return {
        ok: false,
        summary: `Failed to compute commits ahead${memberLabel}.`,
        commitsLanded: 0,
        error: (revListRes.stderr || revListRes.stdout || 'git rev-list failed').trim(),
      }
    }

    const commits = revListRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((sha) => HEX_OID_RE.test(sha))

    if (commits.length === 0) {
      return {
        ok: true,
        summary: `No new commits to land${memberLabel} (already up to date).`,
        commitsLanded: 0,
      }
    }

    // Re-verify target HEAD and absence of concurrent external sequencer operations right before mutating.
    const [currentTargetHead, midFlightTargetOps, identityArgs] = await Promise.all([
      resolveRepoHeadSha(normalizedTarget),
      detectInProgressGitOperations(targetGitDir),
      resolveFallbackIdentityArgs(normalizedTarget),
    ])

    if (midFlightTargetOps.length > 0) {
      return {
        ok: false,
        summary: `Refused to land${memberLabel}: an external Git operation (${midFlightTargetOps.join(', ')}) started on target repository.`,
        commitsLanded: 0,
        error: 'git_operation_in_progress',
      }
    }

    if (currentTargetHead !== verifiedTargetHead) {
      return {
        ok: false,
        summary: `Refused to land${memberLabel}: target HEAD changed concurrently during inspection.`,
        commitsLanded: 0,
        error: `Target HEAD changed from ${verifiedTargetHead.slice(0, 12)} to ${(currentTargetHead ?? 'none').slice(0, 12)} before landing.`,
      }
    }

    // 5. Execute landing by immutable verified OID(s) and abort ONLY operations started by this call.
    if (mode === 'merge') {
      const shortOid = verifiedWorkerHead.slice(0, 12)
      const mergeOrigin =
        memberName && workerStatus.branch
          ? `${memberName} (${workerStatus.branch} @ ${shortOid})`
          : memberName
            ? `${memberName} (${shortOid})`
            : workerStatus.branch
              ? `${workerStatus.branch} (${shortOid})`
              : shortOid
      const mergeMessage = `Merge swarm worktree ${mergeOrigin}`

      const mergeRes = await runGit(
        normalizedTarget,
        [...identityArgs, 'merge', '--no-edit', '-m', mergeMessage, verifiedWorkerHead],
        { readOnly: false },
      )

      if (!mergeRes.ok) {
        const mergeErr = (mergeRes.stderr || mergeRes.stdout || 'git merge conflict').trim()
        if (options.onBeforeAbort) {
          await options.onBeforeAbort()
        }

        const mergeHeadPath = path.join(targetGitDir, 'MERGE_HEAD')
        const hasMergeHead = await pathExists(mergeHeadPath)

        if (hasMergeHead) {
          const mergeHeadLines = await readGitStateLines(mergeHeadPath)
          const ownedByUs =
            mergeHeadLines !== null &&
            mergeHeadLines.length === 1 &&
            mergeHeadLines[0].toLowerCase() === verifiedWorkerHead.toLowerCase()

          if (!ownedByUs) {
            return {
              ok: false,
              commitsLanded: 0,
              summary: `Refused to abort target repository merge${memberLabel}: MERGE_HEAD belongs to another Git operation.`,
              error: 'git_operation_in_progress',
            }
          }

          const abortRes = await runGit(normalizedTarget, ['merge', '--abort'], {
            readOnly: false,
          })
          const [stillHasMergeHead, headAfterAbort] = await Promise.all([
            pathExists(mergeHeadPath),
            resolveRepoHeadSha(normalizedTarget),
          ])
          if (!abortRes.ok || stillHasMergeHead || headAfterAbort !== verifiedTargetHead) {
            const abortErr = (abortRes.stderr || abortRes.stdout || 'git merge --abort failed').trim()
            return {
              ok: false,
              rollbackFailed: true,
              summary: `Merge conflict landing ${commits.length} commit(s)${memberLabel}; rollback via git merge --abort failed (rollbackFailed: true). Manual recovery required.`,
              commitsLanded: 0,
              error: `${mergeErr} | rollbackFailed: true (${abortErr})`,
            }
          }
          return {
            ok: false,
            rollbackFailed: false,
            summary: `Merge conflict landing ${commits.length} commit(s)${memberLabel}; rolled back cleanly via git merge --abort.`,
            commitsLanded: 0,
            error: mergeErr,
          }
        }

        const headAfterFail = await resolveRepoHeadSha(normalizedTarget)
        if (headAfterFail !== verifiedTargetHead) {
          return {
            ok: false,
            rollbackFailed: true,
            summary: `Merge failed landing ${commits.length} commit(s)${memberLabel} and target HEAD changed unexpectedly (rollbackFailed: true).`,
            commitsLanded: 0,
            error: `${mergeErr} | rollbackFailed: true (HEAD changed without MERGE_HEAD)`,
          }
        }

        return {
          ok: false,
          rollbackFailed: false,
          summary: `Merge failed landing ${commits.length} commit(s)${memberLabel}; target repository was not modified.`,
          commitsLanded: 0,
          error: mergeErr,
        }
      }

      return {
        ok: true,
        summary: `Merged ${commits.length} commit(s)${memberLabel} (${shortOid}).`,
        commitsLanded: commits.length,
      }
    }

    // mode === 'cherry-pick': pick verified commits in chronological (`--reverse`) order via a single
    // git sequencer invocation so `git cherry-pick --abort` rewinds all picked commits on conflict.
    const cherryRes = await runGit(
      normalizedTarget,
      [...identityArgs, 'cherry-pick', ...commits],
      { readOnly: false },
    )

    if (!cherryRes.ok) {
      const cherryErr = (cherryRes.stderr || cherryRes.stdout || 'git cherry-pick conflict').trim()
      if (options.onBeforeAbort) {
        await options.onBeforeAbort()
      }

      const cpHeadPath = path.join(targetGitDir, 'CHERRY_PICK_HEAD')
      const sequencerPath = path.join(targetGitDir, 'sequencer')
      const sequencerHeadPath = path.join(sequencerPath, 'head')
      const [hasCpHead, hasSequencer] = await Promise.all([
        pathExists(cpHeadPath),
        pathExists(sequencerPath),
      ])

      if (hasCpHead || hasSequencer) {
        const expectedCommitsLower = new Set(commits.map((c) => c.toLowerCase()))
        const expectedTargetLower = verifiedTargetHead.toLowerCase()
        const [cpHeadLines, seqHeadLines] = await Promise.all([
          hasCpHead ? readGitStateLines(cpHeadPath) : Promise.resolve(null),
          hasSequencer ? readGitStateLines(sequencerHeadPath) : Promise.resolve(null),
        ])
        const cpOwned =
          !hasCpHead ||
          (cpHeadLines !== null &&
            cpHeadLines.length === 1 &&
            expectedCommitsLower.has(cpHeadLines[0].toLowerCase()))
        const seqOwned =
          !hasSequencer ||
          (seqHeadLines !== null &&
            seqHeadLines.length === 1 &&
            seqHeadLines[0].toLowerCase() === expectedTargetLower)

        if (!cpOwned || !seqOwned) {
          return {
            ok: false,
            commitsLanded: 0,
            summary: `Refused to abort target repository cherry-pick${memberLabel}: sequencer state belongs to another Git operation.`,
            error: 'git_operation_in_progress',
          }
        }

        const abortRes = await runGit(normalizedTarget, ['cherry-pick', '--abort'], {
          readOnly: false,
        })
        const [stillHasCpHead, stillHasSequencer, headAfterAbort] = await Promise.all([
          pathExists(cpHeadPath),
          pathExists(sequencerPath),
          resolveRepoHeadSha(normalizedTarget),
        ])
        if (
          !abortRes.ok ||
          stillHasCpHead ||
          stillHasSequencer ||
          headAfterAbort !== verifiedTargetHead
        ) {
          const abortErr = (
            abortRes.stderr ||
            abortRes.stdout ||
            'git cherry-pick --abort failed'
          ).trim()
          return {
            ok: false,
            rollbackFailed: true,
            summary: `Cherry-pick conflict landing ${commits.length} commit(s)${memberLabel}; rollback via git cherry-pick --abort failed (rollbackFailed: true). Manual recovery required.`,
            commitsLanded: 0,
            error: `${cherryErr} | rollbackFailed: true (${abortErr})`,
          }
        }
        return {
          ok: false,
          rollbackFailed: false,
          summary: `Cherry-pick conflict landing ${commits.length} commit(s)${memberLabel}; rolled back cleanly via git cherry-pick --abort.`,
          commitsLanded: 0,
          error: cherryErr,
        }
      }

      const headAfterFail = await resolveRepoHeadSha(normalizedTarget)
      if (headAfterFail !== verifiedTargetHead) {
        return {
          ok: false,
          rollbackFailed: true,
          summary: `Cherry-pick failed landing ${commits.length} commit(s)${memberLabel} and target HEAD changed unexpectedly (rollbackFailed: true).`,
          commitsLanded: 0,
          error: `${cherryErr} | rollbackFailed: true (HEAD changed without CHERRY_PICK_HEAD)`,
        }
      }

      return {
        ok: false,
        rollbackFailed: false,
        summary: `Cherry-pick failed landing ${commits.length} commit(s)${memberLabel}; target repository was not modified.`,
        commitsLanded: 0,
        error: cherryErr,
      }
    }

    return {
      ok: true,
      summary: `Cherry-picked ${commits.length} commit(s)${memberLabel} onto target branch.`,
      commitsLanded: commits.length,
    }
  })
}
