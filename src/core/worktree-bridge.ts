/**
 * Ephemeral `share` / `branch` Git Worktree Inspector, Collision Detector,
 * Diff Engine, and Safe Merge / Cherry-Pick Lander for AGY Swarm Bridge.
 *
 * Security invariants:
 * - Pure `node:child_process` `execFile('git', args, { cwd, windowsHide: true, timeout })`.
 * - Zero shell string interpolation (`shell` is never enabled).
 * - Cross-platform path normalization for AGY `/C:/Users/...` and `file:///...` paths.
 */

import { execFile } from 'node:child_process'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

export type WorkspaceMode = 'inherit' | 'share' | 'branch'

export interface WorktreeStatus {
  worktreePath: string
  exists: boolean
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
}

export interface LandWorkerWorktreeResult {
  ok: boolean
  summary: string
  commitsLanded: number
  error?: string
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
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const HEX_SHA_RE = /^[0-9a-f]{40}$/i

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
    const stripped = slashNormalized.replace(/^\/([A-Za-z]:\/)/, '$1').replace(/^\/+([A-Za-z]:\/)/, '$1')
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
  options?: { readOnly?: boolean; timeoutMs?: number },
): Promise<GitExecResult> {
  const readOnly = options?.readOnly ?? true
  const timeout = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const env: Record<string, string | undefined> = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
  }
  if (readOnly) {
    env.GIT_OPTIONAL_LOCKS = '0'
  }

  return new Promise((resolve) => {
    execFile(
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
  const res = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'])
  if (!res.ok) {
    return null
  }
  const sha = res.stdout.trim()
  return HEX_SHA_RE.test(sha) ? sha : null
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
      error: (insideRes.stderr || 'Directory is not a valid git worktree').trim(),
    }
  }

  const [branchRes, fullHeadRes, shortHeadRes, statusRes] = await Promise.all([
    runGit(normalizedPath, ['symbolic-ref', '--short', '-q', 'HEAD']),
    runGit(normalizedPath, ['rev-parse', '--verify', 'HEAD']),
    runGit(normalizedPath, ['rev-parse', '--short', 'HEAD']),
    runGit(normalizedPath, ['status', '--porcelain=v1', '-z', '-uall']),
  ])

  const branch = branchRes.ok && branchRes.stdout.trim().length > 0 ? branchRes.stdout.trim() : null
  const fullHeadCandidate = fullHeadRes.ok ? fullHeadRes.stdout.trim() : ''
  const fullHeadSha = HEX_SHA_RE.test(fullHeadCandidate) ? fullHeadCandidate : null
  const headSha =
    shortHeadRes.ok && shortHeadRes.stdout.trim().length > 0
      ? shortHeadRes.stdout.trim()
      : fullHeadSha
        ? fullHeadSha.slice(0, 7)
        : null

  const parsedStatus = statusRes.ok
    ? parsePorcelainStatusZ(statusRes.stdout)
    : { dirtyCount: 0, untrackedCount: 0, workingTreeFiles: [], untrackedFiles: [] }

  const changedFileSet = new Set<string>(parsedStatus.workingTreeFiles)
  let mergeBaseSha: string | null = null
  let aheadCount = 0
  let behindCount = 0

  const effectiveBasePath =
    baseRepoPath && baseRepoPath.trim().length > 0
      ? normalizeWorktreePath(baseRepoPath)
      : await discoverMainWorktreePath(normalizedPath)

  if (
    fullHeadSha &&
    effectiveBasePath &&
    !(await pathsReferToSameDirectory(normalizedPath, effectiveBasePath))
  ) {
    let baseHeadSha = await resolveRepoHeadSha(effectiveBasePath)
    let mergeBaseRes = baseHeadSha
      ? await runGit(normalizedPath, ['merge-base', 'HEAD', baseHeadSha])
      : { ok: false, code: 1, stdout: '', stderr: '' }

    // Fallback for isolated `branch` clones if baseRepoPath moved ahead without fetch:
    // compare against `@{upstream}` or `origin/HEAD` when available inside the clone.
    if (!mergeBaseRes.ok) {
      for (const fallbackRef of ['@{upstream}', 'origin/HEAD']) {
        const refRes = await runGit(normalizedPath, ['rev-parse', '--verify', fallbackRef])
        const refSha = refRes.ok ? refRes.stdout.trim() : ''
        if (HEX_SHA_RE.test(refSha)) {
          baseHeadSha = refSha
          mergeBaseRes = await runGit(normalizedPath, ['merge-base', 'HEAD', refSha])
          if (mergeBaseRes.ok) {
            break
          }
        }
      }
    }

    if (baseHeadSha && mergeBaseRes.ok) {
      const mbCandidate = mergeBaseRes.stdout.trim()
      if (HEX_SHA_RE.test(mbCandidate)) {
        mergeBaseSha = mbCandidate
      }

      const [countsRes, committedDiffRes] = await Promise.all([
        runGit(normalizedPath, ['rev-list', '--left-right', '--count', `${baseHeadSha}...HEAD`]),
        mergeBaseSha
          ? runGit(normalizedPath, ['diff', '--name-only', '-z', mergeBaseSha, 'HEAD'])
          : Promise.resolve({ ok: false, code: 1, stdout: '', stderr: '' }),
      ])

      if (countsRes.ok) {
        const parts = countsRes.stdout.trim().split(/\s+/)
        if (parts.length >= 2) {
          const parsedBehind = Number.parseInt(parts[0], 10)
          const parsedAhead = Number.parseInt(parts[1], 10)
          if (Number.isFinite(parsedBehind) && parsedBehind >= 0) {
            behindCount = parsedBehind
          }
          if (Number.isFinite(parsedAhead) && parsedAhead >= 0) {
            aheadCount = parsedAhead
          }
        }
      }

      if (committedDiffRes.ok) {
        for (const f of parseNullDelimitedPaths(committedDiffRes.stdout)) {
          changedFileSet.add(f)
        }
      }
    }
  } else if (fullHeadSha) {
    mergeBaseSha = fullHeadSha
  }

  const changedFiles = [...changedFileSet].sort()
  const statusError = statusRes.ok ? null : (statusRes.stderr || 'Failed to read git status').trim()
  const unmergedRisk =
    parsedStatus.dirtyCount > 0 ||
    parsedStatus.untrackedCount > 0 ||
    aheadCount > 0 ||
    Boolean(statusError)

  return {
    worktreePath: normalizedPath,
    exists: true,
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
    error: statusError,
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
    if (!item.killed && item.error) {
      errorMembers.push(item.memberName)
    }
    if (item.exists && !item.killed && item.unmergedRisk) {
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

  const diffBase = status.mergeBaseSha ?? status.fullHeadSha ?? EMPTY_TREE_SHA
  const [statRes, diffRes, statusZRes] = await Promise.all([
    runGit(status.worktreePath, [
      '--no-pager',
      'diff',
      '--no-ext-diff',
      '--no-color',
      '--stat',
      diffBase,
    ]),
    runGit(status.worktreePath, [
      '--no-pager',
      'diff',
      '--no-ext-diff',
      '--no-color',
      diffBase,
    ]),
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

  return {
    worktreePath: status.worktreePath,
    exists: true,
    branch: status.branch,
    headSha: status.headSha,
    stat: statParts.join('\n'),
    diff: truncatedDiff,
    truncated: truncated || hitUntrackedOverflow,
    changedFiles: status.changedFiles,
    error: diffRes.ok ? null : (diffRes.stderr || 'Failed to read git diff').trim(),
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
 * via `git merge --no-edit` or chronological `git cherry-pick`, aborting cleanly on conflict.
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

  if (await pathsReferToSameDirectory(normalizedWorktree, normalizedTarget)) {
    return {
      ok: true,
      summary: `Worktree${memberLabel} is already the target repository; nothing to land.`,
      commitsLanded: 0,
    }
  }

  const [workerStatus, targetStatus] = await Promise.all([
    inspectMemberWorktree(normalizedWorktree, normalizedTarget),
    inspectMemberWorktree(normalizedTarget, null),
  ])

  if (!workerStatus.exists || !workerStatus.fullHeadSha) {
    return {
      ok: false,
      summary: `Worker worktree${memberLabel} does not exist or has no commits.`,
      commitsLanded: 0,
      error: workerStatus.error ?? `Worktree not found at ${normalizedWorktree}`,
    }
  }

  if (!targetStatus.exists || !targetStatus.fullHeadSha) {
    return {
      ok: false,
      summary: 'Target repository does not exist or has no HEAD commit.',
      commitsLanded: 0,
      error: targetStatus.error ?? `Target repository not valid at ${normalizedTarget}`,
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

  const workerHead = workerStatus.fullHeadSha
  const targetHead = targetStatus.fullHeadSha

  // Ensure worker commit objects exist in targetRepoPath (automatic for `share` worktrees;
  // fetches objects cleanly into FETCH_HEAD for isolated `branch` clones).
  const hasCommitObj = await runGit(normalizedTarget, ['cat-file', '-e', `${workerHead}^{commit}`])
  if (!hasCommitObj.ok) {
    const fetchRes = await runGit(
      normalizedTarget,
      ['fetch', '--no-tags', '--', normalizedWorktree, workerHead],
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
  }

  const revListArgs =
    mode === 'cherry-pick'
      ? ['rev-list', '--reverse', '--no-merges', `${targetHead}..${workerHead}`]
      : ['rev-list', '--reverse', `${targetHead}..${workerHead}`]
  const revListRes = await runGit(normalizedTarget, revListArgs)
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
    .filter((sha) => HEX_SHA_RE.test(sha))

  if (commits.length === 0) {
    return {
      ok: true,
      summary: `No new commits to land${memberLabel} (already up to date).`,
      commitsLanded: 0,
    }
  }

  const identityArgs = await resolveFallbackIdentityArgs(normalizedTarget)

  if (mode === 'merge') {
    let mergeRef = workerHead
    if (workerStatus.branch && !workerStatus.branch.startsWith('-')) {
      const localBranchRes = await runGit(normalizedTarget, [
        'rev-parse',
        '--verify',
        `refs/heads/${workerStatus.branch}`,
      ])
      if (localBranchRes.ok && localBranchRes.stdout.trim() === workerHead) {
        mergeRef = workerStatus.branch
      }
    }

    const mergeRes = await runGit(
      normalizedTarget,
      [...identityArgs, 'merge', '--no-edit', mergeRef],
      { readOnly: false },
    )

    if (!mergeRes.ok) {
      await runGit(normalizedTarget, ['merge', '--abort'], { readOnly: false })
      return {
        ok: false,
        summary: `Merge conflict landing ${commits.length} commit(s)${memberLabel}; rolled back cleanly via git merge --abort.`,
        commitsLanded: 0,
        error: (mergeRes.stderr || mergeRes.stdout || 'git merge conflict').trim(),
      }
    }

    return {
      ok: true,
      summary: `Merged ${commits.length} commit(s)${memberLabel} (${mergeRef}).`,
      commitsLanded: commits.length,
    }
  }

  // mode === 'cherry-pick': pick commits in chronological (`--reverse`) order via a single
  // git sequencer invocation so `git cherry-pick --abort` rolls back all picked commits on conflict.
  const cherryRes = await runGit(
    normalizedTarget,
    [...identityArgs, 'cherry-pick', ...commits],
    { readOnly: false },
  )

  if (!cherryRes.ok) {
    await runGit(normalizedTarget, ['cherry-pick', '--abort'], { readOnly: false })
    return {
      ok: false,
      summary: `Cherry-pick conflict landing ${commits.length} commit(s)${memberLabel}; rolled back cleanly via git cherry-pick --abort.`,
      commitsLanded: 0,
      error: (cherryRes.stderr || cherryRes.stdout || 'git cherry-pick conflict').trim(),
    }
  }

  return {
    ok: true,
    summary: `Cherry-picked ${commits.length} commit(s)${memberLabel} onto target branch.`,
    commitsLanded: commits.length,
  }
}
