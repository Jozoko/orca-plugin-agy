import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import {
  auditSwarmWorktrees,
  getWorktreeDiff,
  inspectMemberWorktree,
  landWorkerWorktree,
  normalizeWorktreePath,
} from '../src/core/worktree-bridge.ts'

function git(
  cwd: string,
  args: readonly string[],
  options?: { allowNonZero?: boolean },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...args],
      {
        cwd,
        windowsHide: true,
        timeout: 10_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_EDITOR: 'true',
        },
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
          return
        }
        const rawCode = (err as { code?: unknown }).code
        const exitCode = typeof rawCode === 'number' ? rawCode : 1
        if (options?.allowNonZero) {
          resolve({ code: exitCode, stdout: String(stdout), stderr: String(stderr) })
          return
        }
        reject(new Error(`git ${args.join(' ')} failed: ${stderr || err.message}`))
      },
    )
    child.stdin?.end()
  })
}

async function gitOut(cwd: string, args: readonly string[]): Promise<string> {
  const res = await git(cwd, args)
  return res.stdout
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch {
    return false
  }
}

const tempRoots: string[] = []

async function createTempSandbox(prefix = 'orca-agy-wt-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

async function initBaseRepo(
  sandboxDir: string,
  options?: { objectFormat?: 'sha1' | 'sha256' },
): Promise<string> {
  const repoDir = path.join(sandboxDir, 'base-repo')
  await mkdir(repoDir, { recursive: true })
  const initArgs = ['init', '-b', 'main']
  if (options?.objectFormat === 'sha256') {
    initArgs.push('--object-format=sha256')
  }
  await gitOut(repoDir, initArgs)
  await gitOut(repoDir, ['config', 'user.name', 'Test Author'])
  await gitOut(repoDir, ['config', 'user.email', 'test@orca.local'])
  await mkdir(path.join(repoDir, 'src'), { recursive: true })
  await writeFile(path.join(repoDir, 'src', 'base.ts'), 'export const base = 1\n', 'utf8')
  await gitOut(repoDir, ['add', '.'])
  await gitOut(repoDir, ['commit', '-m', 'chore: initial commit'])
  return repoDir
}

async function addShareWorktree(
  baseRepo: string,
  sandboxDir: string,
  name: string,
): Promise<string> {
  const wtDir = path.join(sandboxDir, 'worktrees', `swarm-${name}`)
  await mkdir(path.dirname(wtDir), { recursive: true })
  await gitOut(baseRepo, ['worktree', 'add', '-b', `swarm/${name}`, wtDir, 'HEAD'])
  return wtDir
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('worktree-bridge', () => {
  it('normalizes AGY /C:/... and file:///... paths across win32 and posix', () => {
    const agyWinPath = '/C:/Users/demo/.gemini/antigravity-cli/worktrees/conv-1/swarm-w1-a1b2'
    assert.equal(
      normalizeWorktreePath(agyWinPath, 'win32'),
      'C:\\Users\\demo\\.gemini\\antigravity-cli\\worktrees\\conv-1\\swarm-w1-a1b2',
    )

    const lowerDriveUri = 'file:///h:/repositories/sample-repo/'
    assert.equal(
      normalizeWorktreePath(lowerDriveUri, 'win32'),
      'H:\\repositories\\sample-repo',
    )

    const wslUri = 'file://wsl.localhost/Ubuntu/home/dev/project'
    assert.equal(
      normalizeWorktreePath(wslUri, 'win32'),
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\project',
    )

    const posixPath = '/tmp/worktrees/conv-1/swarm-w1-a1b2/'
    assert.equal(
      normalizeWorktreePath(posixPath, 'linux'),
      '/tmp/worktrees/conv-1/swarm-w1-a1b2',
    )
    assert.equal(
      normalizeWorktreePath('/C:/keep-leading-slash-on-linux', 'linux'),
      '/C:/keep-leading-slash-on-linux',
    )
  })

  it('handles missing / killed worktree folders gracefully', async () => {
    const sandbox = await createTempSandbox()
    const missingPath = path.join(sandbox, 'deleted-after-swarm-kill')

    const status = await inspectMemberWorktree(missingPath)
    assert.equal(status.exists, false)
    assert.equal(status.statusVerified, false)
    assert.equal(status.ancestryVerified, false)
    assert.equal(status.branch, null)
    assert.equal(status.headSha, null)
    assert.equal(status.fullHeadSha, null)
    assert.equal(status.unmergedRisk, false)
    assert.deepEqual(status.changedFiles, [])

    const diff = await getWorktreeDiff(missingPath)
    assert.equal(diff.exists, false)
    assert.equal(diff.diff, '')
    assert.equal(diff.truncated, false)
  })

  it('detects ahead/behind commits, dirty + untracked files, AGY /Drive:/ path input, and truncated diffs', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wt1 = await addShareWorktree(baseRepo, sandbox, 'worker-1')

    // Advance worker-1 by 1 commit
    await writeFile(path.join(wt1, 'src', 'feature.ts'), 'export const feature = "v1"\n', 'utf8')
    await gitOut(wt1, ['add', 'src/feature.ts'])
    await gitOut(wt1, ['commit', '-m', 'feat: add feature'])

    // Advance baseRepo main by 1 unrelated commit so worker-1 is 1 ahead, 1 behind
    await writeFile(path.join(baseRepo, 'src', 'main-only.ts'), 'export const m = true\n', 'utf8')
    await gitOut(baseRepo, ['add', 'src/main-only.ts'])
    await gitOut(baseRepo, ['commit', '-m', 'chore: advance main'])

    // Create 1 modified tracked file and 1 nested untracked file in worker-1
    await writeFile(path.join(wt1, 'src', 'base.ts'), 'export const base = 2\n', 'utf8')
    await mkdir(path.join(wt1, 'src', 'nested'), { recursive: true })
    await writeFile(
      path.join(wt1, 'src', 'nested', 'untracked.ts'),
      `export const payload = "${'x'.repeat(400)}"\n`,
      'utf8',
    )

    // Pass AGY-formatted `/C:/...` path when running on Windows
    const agyFormattedWt1 =
      process.platform === 'win32' ? `/${wt1.replace(/\\/g, '/')}` : wt1

    const status = await inspectMemberWorktree(agyFormattedWt1, baseRepo)
    assert.equal(status.exists, true)
    assert.equal(status.statusVerified, true)
    assert.equal(status.ancestryVerified, true)
    assert.equal(status.branch, 'swarm/worker-1')
    assert.ok(status.headSha && status.headSha.length >= 7)
    assert.ok(status.fullHeadSha && status.fullHeadSha.length === 40)
    assert.equal(status.aheadCount, 1)
    assert.equal(status.behindCount, 1)
    assert.equal(status.dirtyCount, 1)
    assert.equal(status.untrackedCount, 1)
    assert.equal(status.unmergedRisk, true)
    assert.deepEqual(status.changedFiles, [
      'src/base.ts',
      'src/feature.ts',
      'src/nested/untracked.ts',
    ])

    // Full diff combines committed feature.ts + modified base.ts + untracked.ts
    const fullDiff = await getWorktreeDiff(agyFormattedWt1, baseRepo)
    assert.equal(fullDiff.exists, true)
    assert.equal(fullDiff.truncated, false)
    assert.match(fullDiff.diff, /src\/feature\.ts/)
    assert.match(fullDiff.diff, /src\/base\.ts/)
    assert.match(fullDiff.diff, /src\/nested\/untracked\.ts/)

    // Truncated diff respects maxChars cap safely
    const cappedDiff = await getWorktreeDiff(agyFormattedWt1, baseRepo, 140)
    assert.equal(cappedDiff.truncated, true)
    assert.ok(cappedDiff.diff.length <= 140)

    // Detached HEAD reports branch === null
    const detachedDir = path.join(sandbox, 'worktrees', 'swarm-detached')
    await gitOut(baseRepo, ['worktree', 'add', '--detach', detachedDir, 'HEAD'])
    const detachedStatus = await inspectMemberWorktree(detachedDir, baseRepo)
    assert.equal(detachedStatus.exists, true)
    assert.equal(detachedStatus.statusVerified, true)
    assert.equal(detachedStatus.ancestryVerified, true)
    assert.equal(detachedStatus.branch, null)
  })

  it('audits multiple worktrees concurrently and detects file collisions (including nested untracked directories) + unmerged kill-loss risks', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wtA = await addShareWorktree(baseRepo, sandbox, 'author-a')
    const wtB = await addShareWorktree(baseRepo, sandbox, 'author-b')
    const wtClean = await addShareWorktree(baseRepo, sandbox, 'verifier')

    // author-a commits changes to shared.ts, only-a.ts, and a deeply nested new path
    await writeFile(path.join(wtA, 'src', 'shared.ts'), 'export const owner = "a"\n', 'utf8')
    await writeFile(path.join(wtA, 'src', 'only-a.ts'), 'export const a = 1\n', 'utf8')
    await mkdir(path.join(wtA, 'new-pkg', 'deep', 'sub'), { recursive: true })
    await writeFile(
      path.join(wtA, 'new-pkg', 'deep', 'sub', 'nested-collision.ts'),
      'export const fromA = true\n',
      'utf8',
    )
    await gitOut(wtA, ['add', '.'])
    await gitOut(wtA, ['commit', '-m', 'feat(a): touch shared, only-a, and deep nested file'])

    // author-b leaves uncommitted modification on shared.ts + untracked nested file inside brand-new directory
    await writeFile(path.join(wtB, 'src', 'shared.ts'), 'export const owner = "b"\n', 'utf8')
    await writeFile(path.join(wtB, 'src', 'only-b.ts'), 'export const b = 2\n', 'utf8')
    await mkdir(path.join(wtB, 'new-pkg', 'deep', 'sub'), { recursive: true })
    await writeFile(
      path.join(wtB, 'new-pkg', 'deep', 'sub', 'nested-collision.ts'),
      'export const fromB = true\n',
      'utf8',
    )

    const report = await auditSwarmWorktrees(
      [
        {
          name: 'coordinator',
          status: 'working',
          workspaceMode: 'inherit',
          workspacePath: baseRepo,
        },
        {
          name: 'author-a',
          status: 'waiting',
          donePosted: true,
          workspaceMode: 'share',
          workspacePath: wtA,
        },
        {
          name: 'author-b',
          status: 'working',
          donePosted: false,
          workspaceMode: 'share',
          workspacePath: wtB,
        },
        {
          name: 'verifier',
          status: 'waiting',
          donePosted: true,
          workspaceMode: 'share',
          workspacePath: wtClean,
        },
      ],
      baseRepo,
    )

    assert.equal(report.worktrees.length, 3)
    assert.deepEqual(report.collisions, [
      {
        filePath: 'new-pkg/deep/sub/nested-collision.ts',
        members: ['author-a', 'author-b'],
      },
      {
        filePath: 'src/shared.ts',
        members: ['author-a', 'author-b'],
      },
    ])
    assert.deepEqual(report.byMember['author-a'].collisions, [
      'new-pkg/deep/sub/nested-collision.ts',
      'src/shared.ts',
    ])
    assert.deepEqual(report.byMember['author-b'].collisions, [
      'new-pkg/deep/sub/nested-collision.ts',
      'src/shared.ts',
    ])
    assert.deepEqual(report.unmergedMembers, ['author-a', 'author-b'])
    assert.deepEqual(report.unmergedDoneMembers, ['author-a'])
    assert.equal(report.safeToKillAll, false)

    // Fail-closed safety: an existing non-git/corrupted directory on an active worker sets safeToKillAll=false
    const brokenWt = path.join(sandbox, 'worktrees', 'broken-non-git')
    await mkdir(brokenWt, { recursive: true })
    const brokenReport = await auditSwarmWorktrees(
      [
        {
          name: 'verifier',
          status: 'waiting',
          donePosted: true,
          workspaceMode: 'share',
          workspacePath: wtClean,
        },
        {
          name: 'broken-worker',
          status: 'waiting',
          workspaceMode: 'share',
          workspacePath: brokenWt,
        },
      ],
      baseRepo,
    )
    assert.deepEqual(brokenReport.errorMembers, ['broken-worker'])
    assert.equal(brokenReport.safeToKillAll, false)

    // When all active worktrees are clean and error-free, safeToKillAll is true
    const cleanReport = await auditSwarmWorktrees(
      [
        {
          name: 'verifier',
          status: 'waiting',
          donePosted: true,
          workspaceMode: 'share',
          workspacePath: wtClean,
        },
      ],
      baseRepo,
    )
    assert.deepEqual(cleanReport.unmergedMembers, [])
    assert.deepEqual(cleanReport.errorMembers, [])
    assert.equal(cleanReport.safeToKillAll, true)
  })

  it('lands clean worker branches via merge and chronological cherry-pick, refusing dirty trees', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wtPick = await addShareWorktree(baseRepo, sandbox, 'picker')
    const wtMerge = await addShareWorktree(baseRepo, sandbox, 'merger')

    // Create 2 sequential commits on picker to verify chronological (--reverse) order
    await writeFile(path.join(wtPick, 'src', 'seq.ts'), 'export const step = 1\n', 'utf8')
    await gitOut(wtPick, ['add', 'src/seq.ts'])
    await gitOut(wtPick, ['commit', '-m', 'feat: step 1'])

    await writeFile(
      path.join(wtPick, 'src', 'seq.ts'),
      'export const step = 1\nexport const step2 = 2\n',
      'utf8',
    )
    await gitOut(wtPick, ['add', 'src/seq.ts'])
    await gitOut(wtPick, ['commit', '-m', 'feat: step 2'])

    // Refuse when worker worktree has dirty uncommitted file
    await writeFile(path.join(wtPick, 'src', 'temp.txt'), 'uncommitted\n', 'utf8')
    const refusedWorkerDirty = await landWorkerWorktree({
      worktreePath: wtPick,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'picker',
    })
    assert.equal(refusedWorkerDirty.ok, false)
    assert.equal(refusedWorkerDirty.commitsLanded, 0)
    await rm(path.join(wtPick, 'src', 'temp.txt'))

    // Refuse when targetRepoPath has dirty local changes
    await writeFile(path.join(baseRepo, 'src', 'local-dirty.txt'), 'dirty\n', 'utf8')
    const refusedTargetDirty = await landWorkerWorktree({
      worktreePath: wtPick,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'picker',
    })
    assert.equal(refusedTargetDirty.ok, false)
    assert.equal(refusedTargetDirty.commitsLanded, 0)
    await rm(path.join(baseRepo, 'src', 'local-dirty.txt'))

    // Clean cherry-pick lands both commits in chronological order
    const pickRes = await landWorkerWorktree({
      worktreePath: wtPick,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'picker',
    })
    assert.equal(pickRes.ok, true)
    assert.equal(pickRes.commitsLanded, 2)
    const seqContent = await readFile(path.join(baseRepo, 'src', 'seq.ts'), 'utf8')
    assert.match(seqContent, /step2 = 2/)

    // Commit on wtMerge (which branched before picker landed, so non-FF merge commit is exercised!)
    await writeFile(path.join(wtMerge, 'src', 'merged.ts'), 'export const merged = true\n', 'utf8')
    await gitOut(wtMerge, ['add', 'src/merged.ts'])
    await gitOut(wtMerge, ['commit', '-m', 'feat: add merged module'])

    const mergeRes = await landWorkerWorktree({
      worktreePath: wtMerge,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'merger',
    })
    assert.equal(mergeRes.ok, true)
    assert.equal(mergeRes.commitsLanded, 1)
    const mergedContent = await readFile(path.join(baseRepo, 'src', 'merged.ts'), 'utf8')
    assert.match(mergedContent, /merged = true/)

    // Re-landing an already-merged branch is a safe 0-commit no-op
    const noopRes = await landWorkerWorktree({
      worktreePath: wtMerge,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'merger',
    })
    assert.equal(noopRes.ok, true)
    assert.equal(noopRes.commitsLanded, 0)

    // Isolated `branch` clone (separate object store) inspects and lands cleanly via fetch + cherry-pick
    const cloneDir = path.join(sandbox, 'clones', 'swarm-isolated')
    await mkdir(path.dirname(cloneDir), { recursive: true })
    await gitOut(sandbox, ['clone', baseRepo, cloneDir])
    await gitOut(cloneDir, ['config', 'user.name', 'Clone Worker'])
    await gitOut(cloneDir, ['config', 'user.email', 'clone@orca.local'])
    await writeFile(path.join(cloneDir, 'src', 'from-clone.ts'), 'export const cloned = 1\n', 'utf8')
    await gitOut(cloneDir, ['add', 'src/from-clone.ts'])
    await gitOut(cloneDir, ['commit', '-m', 'feat: isolated clone commit'])

    const cloneStatus = await inspectMemberWorktree(cloneDir, baseRepo)
    assert.equal(cloneStatus.statusVerified, true)
    assert.equal(cloneStatus.ancestryVerified, true)
    assert.equal(cloneStatus.aheadCount, 1)
    assert.equal(cloneStatus.unmergedRisk, true)

    const cloneLandRes = await landWorkerWorktree({
      worktreePath: cloneDir,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'isolated-worker',
    })
    assert.equal(cloneLandRes.ok, true)
    assert.equal(cloneLandRes.commitsLanded, 1)
    const clonedContent = await readFile(path.join(baseRepo, 'src', 'from-clone.ts'), 'utf8')
    assert.equal(clonedContent, 'export const cloned = 1\n')
  })

  it('aborts cleanly on merge and multi-commit cherry-pick conflicts, and reports rollbackFailed: true if --abort fails', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wtConflict = await addShareWorktree(baseRepo, sandbox, 'conflicter')

    // Commit 1 on worker is clean; commit 2 modifies src/base.ts in a conflicting way
    await writeFile(
      path.join(wtConflict, 'src', 'clean-first.ts'),
      'export const first = true\n',
      'utf8',
    )
    await gitOut(wtConflict, ['add', 'src/clean-first.ts'])
    await gitOut(wtConflict, ['commit', '-m', 'feat: clean first commit'])

    await writeFile(
      path.join(wtConflict, 'src', 'base.ts'),
      'export const base = "worker-version"\n',
      'utf8',
    )
    await gitOut(wtConflict, ['add', 'src/base.ts'])
    await gitOut(wtConflict, ['commit', '-m', 'feat: conflicting base update'])

    // Advance baseRepo main with a conflicting edit on src/base.ts
    await writeFile(
      path.join(baseRepo, 'src', 'base.ts'),
      'export const base = "main-version"\n',
      'utf8',
    )
    await gitOut(baseRepo, ['add', 'src/base.ts'])
    await gitOut(baseRepo, ['commit', '-m', 'feat: main base update'])

    const headBefore = (await gitOut(baseRepo, ['rev-parse', 'HEAD'])).trim()

    // 1. Conflicting merge aborts cleanly
    const failedMerge = await landWorkerWorktree({
      worktreePath: wtConflict,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'conflicter',
    })
    assert.equal(failedMerge.ok, false)
    assert.equal(failedMerge.rollbackFailed, false)
    assert.equal(failedMerge.commitsLanded, 0)

    const statusAfterMergeAbort = await inspectMemberWorktree(baseRepo)
    assert.equal(statusAfterMergeAbort.dirtyCount, 0)
    assert.equal(statusAfterMergeAbort.untrackedCount, 0)
    assert.equal(statusAfterMergeAbort.fullHeadSha, headBefore)

    // 2. Conflicting multi-commit cherry-pick aborts the entire sequence back to headBefore
    const failedPick = await landWorkerWorktree({
      worktreePath: wtConflict,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'conflicter',
    })
    assert.equal(failedPick.ok, false)
    assert.equal(failedPick.rollbackFailed, false)
    assert.equal(failedPick.commitsLanded, 0)

    const statusAfterPickAbort = await inspectMemberWorktree(baseRepo)
    assert.equal(statusAfterPickAbort.dirtyCount, 0)
    assert.equal(statusAfterPickAbort.untrackedCount, 0)
    assert.equal(statusAfterPickAbort.fullHeadSha, headBefore)
    const baseContent = await readFile(path.join(baseRepo, 'src', 'base.ts'), 'utf8')
    assert.equal(baseContent, 'export const base = "main-version"\n')

    // 3. When `--abort` itself fails (e.g. `.git/index.lock` held), honestly reports `rollbackFailed: true`
    const indexLockPath = path.join(baseRepo, '.git', 'index.lock')
    const failedRollback = await landWorkerWorktree({
      worktreePath: wtConflict,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'conflicter',
      onBeforeAbort: async () => {
        await writeFile(indexLockPath, 'locked', 'utf8')
      },
    })
    assert.equal(failedRollback.ok, false)
    assert.equal(failedRollback.rollbackFailed, true)
    assert.match(failedRollback.error ?? '', /rollbackFailed: true/)
    assert.match(failedRollback.summary, /rollbackFailed: true/)
    assert.equal(await pathExists(path.join(baseRepo, '.git', 'MERGE_HEAD')), true)

    // Clean up simulated index lock and abort manually
    await rm(indexLockPath, { force: true })
    await gitOut(baseRepo, ['merge', '--abort'])

    // 4. Ownership check before `--abort`: if MERGE_HEAD / CHERRY_PICK_HEAD belongs to a foreign OID
    //    (simulated external concurrent operation between pre-flight and `--abort`), refuse with
    //    `git_operation_in_progress` and NEVER abort the foreign operation!
    const foreignOid = 'f'.repeat(40)
    const mergeHeadPath = path.join(baseRepo, '.git', 'MERGE_HEAD')
    const foreignMergeRes = await landWorkerWorktree({
      worktreePath: wtConflict,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'conflicter',
      onBeforeAbort: async () => {
        await writeFile(mergeHeadPath, `${foreignOid}\n`, 'utf8')
      },
    })
    assert.equal(foreignMergeRes.ok, false)
    assert.equal(foreignMergeRes.error, 'git_operation_in_progress')
    assert.equal((await readFile(mergeHeadPath, 'utf8')).trim(), foreignOid)
    await gitOut(baseRepo, ['merge', '--abort'])

    const cpHeadPath = path.join(baseRepo, '.git', 'CHERRY_PICK_HEAD')
    const foreignPickRes = await landWorkerWorktree({
      worktreePath: wtConflict,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'conflicter',
      onBeforeAbort: async () => {
        await writeFile(cpHeadPath, `${foreignOid}\n`, 'utf8')
      },
    })
    assert.equal(foreignPickRes.ok, false)
    assert.equal(foreignPickRes.error, 'git_operation_in_progress')
    assert.equal((await readFile(cpHeadPath, 'utf8')).trim(), foreignOid)
    await gitOut(baseRepo, ['cherry-pick', '--abort'])
  })

  it('preserves pre-existing MERGE_HEAD and CHERRY_PICK_HEAD in target repo (even with clean index) without running --abort', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wtOther = await addShareWorktree(baseRepo, sandbox, 'other-op')
    const wtWorker = await addShareWorktree(baseRepo, sandbox, 'worker-land')

    await writeFile(path.join(wtOther, 'src', 'other.ts'), 'export const other = 1\n', 'utf8')
    await gitOut(wtOther, ['add', 'src/other.ts'])
    await gitOut(wtOther, ['commit', '-m', 'feat: other branch commit'])
    const otherSha = (await gitOut(wtOther, ['rev-parse', 'HEAD'])).trim()

    await writeFile(path.join(wtWorker, 'src', 'worker.ts'), 'export const worker = 1\n', 'utf8')
    await gitOut(wtWorker, ['add', 'src/worker.ts'])
    await gitOut(wtWorker, ['commit', '-m', 'feat: worker commit'])

    // Advance baseRepo so `git merge --no-commit -s ours` creates MERGE_HEAD with ZERO index diff!
    await writeFile(path.join(baseRepo, 'src', 'main-advance.ts'), 'export const m = 1\n', 'utf8')
    await gitOut(baseRepo, ['add', 'src/main-advance.ts'])
    await gitOut(baseRepo, ['commit', '-m', 'chore: advance main'])

    await gitOut(baseRepo, ['merge', '--no-commit', '-s', 'ours', otherSha])
    const mergeHeadPath = path.join(baseRepo, '.git', 'MERGE_HEAD')
    const originalMergeHead = (await readFile(mergeHeadPath, 'utf8')).trim()
    assert.equal(originalMergeHead, otherSha)

    // Confirm porcelain status is empty (the exact Finding #2 bypass condition!)
    const rawPorcelain = await gitOut(baseRepo, ['status', '--porcelain=v1'])
    assert.equal(rawPorcelain.trim(), '')

    // Both merge and cherry-pick must refuse immediately with `git_operation_in_progress` and keep MERGE_HEAD intact!
    for (const mode of ['merge', 'cherry-pick'] as const) {
      const res = await landWorkerWorktree({
        worktreePath: wtWorker,
        targetRepoPath: baseRepo,
        mode,
        memberName: 'worker-land',
      })
      assert.equal(res.ok, false)
      assert.equal(res.error, 'git_operation_in_progress')
      assert.equal(res.commitsLanded, 0)
      assert.equal(await pathExists(mergeHeadPath), true)
      assert.equal((await readFile(mergeHeadPath, 'utf8')).trim(), originalMergeHead)
    }

    // Clean up user's merge, then test pre-existing CHERRY_PICK_HEAD preservation as well
    await gitOut(baseRepo, ['merge', '--abort'])
    await writeFile(path.join(baseRepo, 'src', 'other.ts'), 'export const other = 999\n', 'utf8')
    await gitOut(baseRepo, ['add', 'src/other.ts'])
    await gitOut(baseRepo, ['commit', '-m', 'feat: conflicting other on main'])

    const cpSetup = await git(baseRepo, ['cherry-pick', otherSha], { allowNonZero: true })
    assert.notEqual(cpSetup.code, 0)
    const cpHeadPath = path.join(baseRepo, '.git', 'CHERRY_PICK_HEAD')
    assert.equal(await pathExists(cpHeadPath), true)
    const originalCpHead = (await readFile(cpHeadPath, 'utf8')).trim()

    const refusedDuringCp = await landWorkerWorktree({
      worktreePath: wtWorker,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'worker-land',
    })
    assert.equal(refusedDuringCp.ok, false)
    assert.equal(refusedDuringCp.error, 'git_operation_in_progress')
    assert.equal(await pathExists(cpHeadPath), true)
    assert.equal((await readFile(cpHeadPath, 'utf8')).trim(), originalCpHead)

    await gitOut(baseRepo, ['cherry-pick', '--abort'])
  })

  it('serializes concurrent landWorkerWorktree calls on the same target repo and merges verified OID even if branch moves', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wt1 = await addShareWorktree(baseRepo, sandbox, 'concurrent-1')
    const wt2 = await addShareWorktree(baseRepo, sandbox, 'concurrent-2')
    const wtMoving = await addShareWorktree(baseRepo, sandbox, 'moving-branch')

    await writeFile(path.join(wt1, 'src', 'c1.ts'), 'export const c1 = 1\n', 'utf8')
    await gitOut(wt1, ['add', 'src/c1.ts'])
    await gitOut(wt1, ['commit', '-m', 'feat: concurrent 1'])

    await writeFile(path.join(wt2, 'src', 'c2.ts'), 'export const c2 = 2\n', 'utf8')
    await gitOut(wt2, ['add', 'src/c2.ts'])
    await gitOut(wt2, ['commit', '-m', 'feat: concurrent 2'])

    // Pass differently formatted paths to the same canonical target repo to verify realpath mutex keying
    const altTargetFormat =
      process.platform === 'win32' ? `/${baseRepo.replace(/\\/g, '/')}` : `${baseRepo}/`

    const [res1, res2] = await Promise.all([
      landWorkerWorktree({
        worktreePath: wt1,
        targetRepoPath: baseRepo,
        mode: 'merge',
        memberName: 'concurrent-1',
      }),
      landWorkerWorktree({
        worktreePath: wt2,
        targetRepoPath: altTargetFormat,
        mode: 'cherry-pick',
        memberName: 'concurrent-2',
      }),
    ])

    assert.equal(res1.ok, true)
    assert.equal(res2.ok, true)
    assert.equal(res1.commitsLanded, 1)
    assert.equal(res2.commitsLanded, 1)
    assert.equal(await readFile(path.join(baseRepo, 'src', 'c1.ts'), 'utf8'), 'export const c1 = 1\n')
    assert.equal(await readFile(path.join(baseRepo, 'src', 'c2.ts'), 'utf8'), 'export const c2 = 2\n')

    // Verify `mode: 'merge'` merges the inspected immutable OID, NOT the mutable branch name if it advances mid-flight
    await writeFile(path.join(wtMoving, 'src', 'inspected.ts'), 'export const ok = true\n', 'utf8')
    await gitOut(wtMoving, ['add', 'src/inspected.ts'])
    await gitOut(wtMoving, ['commit', '-m', 'feat: inspected commit'])
    const inspectedCommitOid = (await gitOut(wtMoving, ['rev-parse', 'HEAD'])).trim()

    let uninspectedCommitOid = ''
    const movedRes = await landWorkerWorktree({
      worktreePath: wtMoving,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'moving-branch',
      onAfterInspect: async ({ workerHeadSha }) => {
        assert.equal(workerHeadSha, inspectedCommitOid)
        await writeFile(
          path.join(wtMoving, 'src', 'uninspected-race.ts'),
          'export const race = true\n',
          'utf8',
        )
        await gitOut(wtMoving, ['add', 'src/uninspected-race.ts'])
        await gitOut(wtMoving, ['commit', '-m', 'feat: race commit after inspection'])
        uninspectedCommitOid = (await gitOut(wtMoving, ['rev-parse', 'HEAD'])).trim()
      },
    })

    assert.equal(movedRes.ok, true)
    assert.equal(movedRes.commitsLanded, 1)
    assert.notEqual(uninspectedCommitOid, inspectedCommitOid)
    assert.equal(await pathExists(path.join(baseRepo, 'src', 'inspected.ts')), true)
    assert.equal(await pathExists(path.join(baseRepo, 'src', 'uninspected-race.ts')), false)
    const secondParent = (await gitOut(baseRepo, ['rev-parse', 'HEAD^2'])).trim()
    assert.equal(secondParent, inspectedCommitOid)
  })

  it('fails closed on corrupted git status and on isolated branch clones whose upstream matches but target baseRepo lacks the commits', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)

    // 1. Isolated clone with commits pushed to its own feature remote while baseRepo moved ahead independently
    const cloneDir = path.join(sandbox, 'clones', 'isolated-pushed-feature')
    const featureRemote = path.join(sandbox, 'remotes', 'feature-upstream.git')
    await mkdir(path.dirname(cloneDir), { recursive: true })
    await mkdir(path.dirname(featureRemote), { recursive: true })
    await gitOut(sandbox, ['clone', baseRepo, cloneDir])
    await gitOut(cloneDir, ['config', 'user.name', 'Clone Worker'])
    await gitOut(cloneDir, ['config', 'user.email', 'clone@orca.local'])

    // Advance baseRepo so its HEAD is NOT even in cloneDir's local object store
    await writeFile(path.join(baseRepo, 'src', 'base-next.ts'), 'export const next = 1\n', 'utf8')
    await gitOut(baseRepo, ['add', 'src/base-next.ts'])
    await gitOut(baseRepo, ['commit', '-m', 'chore: advance baseRepo independently'])

    // Create feature commit in cloneDir and push to `featureRemote` as its upstream (`@{upstream}` has 0 ahead!)
    await gitOut(sandbox, ['init', '--bare', featureRemote])
    await gitOut(cloneDir, ['checkout', '-b', 'feat/only-on-fork'])
    await writeFile(
      path.join(cloneDir, 'src', 'unmerged-feature.ts'),
      'export const preciousWork = true\n',
      'utf8',
    )
    await gitOut(cloneDir, ['add', 'src/unmerged-feature.ts'])
    await gitOut(cloneDir, ['commit', '-m', 'feat: precious clone-only work'])
    await gitOut(cloneDir, ['remote', 'add', 'fork', featureRemote])
    await gitOut(cloneDir, ['push', '-u', 'fork', 'feat/only-on-fork'])

    const cloneFeatureStatus = await inspectMemberWorktree(cloneDir, baseRepo)
    assert.equal(cloneFeatureStatus.statusVerified, true)
    assert.equal(cloneFeatureStatus.ancestryVerified, true)
    assert.equal(cloneFeatureStatus.aheadCount, 1)
    assert.equal(cloneFeatureStatus.behindCount, 1)
    assert.equal(cloneFeatureStatus.unmergedRisk, true)
    assert.ok(cloneFeatureStatus.changedFiles.includes('src/unmerged-feature.ts'))

    const cloneAudit = await auditSwarmWorktrees(
      [
        {
          name: 'clone-worker',
          status: 'waiting',
          donePosted: true,
          workspaceMode: 'branch',
          workspacePath: cloneDir,
        },
      ],
      baseRepo,
    )
    assert.deepEqual(cloneAudit.unmergedMembers, ['clone-worker'])
    assert.deepEqual(cloneAudit.unmergedDoneMembers, ['clone-worker'])
    assert.equal(cloneAudit.safeToKillAll, false)

    // 2. Unverifiable ancestry (missing baseRepoPath OR direct `inspectMemberWorktree(cloneDir)` without baseRepoPath)
    //    sets ancestryVerified=false, unmergedRisk=true, errorMembers, and safeToKillAll=false
    const directCloneNoBase = await inspectMemberWorktree(cloneDir)
    assert.equal(directCloneNoBase.statusVerified, true)
    assert.equal(directCloneNoBase.ancestryVerified, false)
    assert.equal(directCloneNoBase.unmergedRisk, true)
    assert.ok(directCloneNoBase.error)

    const sameDirBaseStatus = await inspectMemberWorktree(baseRepo, baseRepo)
    assert.equal(sameDirBaseStatus.statusVerified, true)
    assert.equal(sameDirBaseStatus.ancestryVerified, true)
    assert.equal(sameDirBaseStatus.unmergedRisk, false)

    const missingBase = path.join(sandbox, 'does-not-exist-base')
    const unverifiableAncestry = await inspectMemberWorktree(cloneDir, missingBase)
    assert.equal(unverifiableAncestry.statusVerified, true)
    assert.equal(unverifiableAncestry.ancestryVerified, false)
    assert.equal(unverifiableAncestry.unmergedRisk, true)
    assert.ok(unverifiableAncestry.error)

    const unverifiableAudit = await auditSwarmWorktrees(
      [
        {
          name: 'clone-worker',
          status: 'waiting',
          workspaceMode: 'branch',
          workspacePath: cloneDir,
        },
      ],
      null,
    )
    assert.equal(unverifiableAudit.byMember['clone-worker'].ancestryVerified, false)
    assert.equal(unverifiableAudit.byMember['clone-worker'].unmergedRisk, true)
    assert.deepEqual(unverifiableAudit.errorMembers, ['clone-worker'])
    assert.equal(unverifiableAudit.safeToKillAll, false)

    // 3. Corrupted git index causing `git status` to fail sets statusVerified=false, unmergedRisk=true, and refuses landing
    const wtCorrupt = await addShareWorktree(baseRepo, sandbox, 'corrupt-index')
    const wtGitDir = path.resolve(
      wtCorrupt,
      (await gitOut(wtCorrupt, ['rev-parse', '--git-dir'])).trim(),
    )
    await writeFile(path.join(wtGitDir, 'index'), 'CORRUPT_INDEX', 'utf8')

    const corruptStatus = await inspectMemberWorktree(wtCorrupt, baseRepo)
    assert.equal(corruptStatus.exists, true)
    assert.equal(corruptStatus.statusVerified, false)
    assert.equal(corruptStatus.unmergedRisk, true)
    assert.ok(corruptStatus.error)

    const corruptAudit = await auditSwarmWorktrees(
      [
        {
          name: 'corrupt-worker',
          status: 'waiting',
          workspaceMode: 'share',
          workspacePath: wtCorrupt,
        },
      ],
      baseRepo,
    )
    assert.deepEqual(corruptAudit.errorMembers, ['corrupt-worker'])
    assert.deepEqual(corruptAudit.unmergedMembers, ['corrupt-worker'])
    assert.equal(corruptAudit.safeToKillAll, false)

    const refusedSourceStatus = await landWorkerWorktree({
      worktreePath: wtCorrupt,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'corrupt-worker',
    })
    assert.equal(refusedSourceStatus.ok, false)
    assert.equal(refusedSourceStatus.commitsLanded, 0)

    // Also refuse if targetRepoPath's status cannot be verified
    const targetCopy = path.join(sandbox, 'corrupt-target')
    await gitOut(sandbox, ['clone', baseRepo, targetCopy])
    await writeFile(path.join(targetCopy, '.git', 'index'), 'CORRUPT_TARGET_INDEX', 'utf8')
    const refusedTargetStatus = await landWorkerWorktree({
      worktreePath: cloneDir,
      targetRepoPath: targetCopy,
      mode: 'merge',
      memberName: 'clone-worker',
    })
    assert.equal(refusedTargetStatus.ok, false)
    assert.equal(refusedTargetStatus.commitsLanded, 0)
  })

  it('refuses detached and unborn targets by default, and refuses cherry-pick when source history contains merge commits', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wtMergeHistory = await addShareWorktree(baseRepo, sandbox, 'merge-author')

    // Create a side branch merged into wtMergeHistory with manual conflict resolution
    await gitOut(wtMergeHistory, ['checkout', '-b', 'swarm/helper-subbranch'])
    await writeFile(
      path.join(wtMergeHistory, 'src', 'base.ts'),
      'export const base = "helper-edit"\n',
      'utf8',
    )
    await gitOut(wtMergeHistory, ['add', 'src/base.ts'])
    await gitOut(wtMergeHistory, ['commit', '-m', 'feat: helper edit'])
    const helperSha = (await gitOut(wtMergeHistory, ['rev-parse', 'HEAD'])).trim()

    await gitOut(wtMergeHistory, ['checkout', 'swarm/merge-author'])
    await writeFile(
      path.join(wtMergeHistory, 'src', 'base.ts'),
      'export const base = "author-edit"\n',
      'utf8',
    )
    await gitOut(wtMergeHistory, ['add', 'src/base.ts'])
    await gitOut(wtMergeHistory, ['commit', '-m', 'feat: author edit'])

    const mergeAttempt = await git(wtMergeHistory, ['merge', '--no-edit', helperSha], {
      allowNonZero: true,
    })
    assert.notEqual(mergeAttempt.code, 0)
    await writeFile(
      path.join(wtMergeHistory, 'src', 'base.ts'),
      'export const base = "manual-merge-resolution"\n',
      'utf8',
    )
    await gitOut(wtMergeHistory, ['add', 'src/base.ts'])
    await gitOut(wtMergeHistory, ['commit', '-m', 'merge: manual resolution'])

    // 1. Refuse unborn target repository
    const unbornTarget = path.join(sandbox, 'unborn-target')
    await mkdir(unbornTarget, { recursive: true })
    await gitOut(unbornTarget, ['init', '-b', 'main'])
    const refusedUnborn = await landWorkerWorktree({
      worktreePath: wtMergeHistory,
      targetRepoPath: unbornTarget,
      mode: 'merge',
      memberName: 'merge-author',
    })
    assert.equal(refusedUnborn.ok, false)
    assert.equal(refusedUnborn.commitsLanded, 0)

    // 2. Refuse detached HEAD target unless `allowDetachedTarget: true`
    const detachedTarget = path.join(sandbox, 'detached-target')
    await gitOut(sandbox, ['clone', baseRepo, detachedTarget])
    await gitOut(detachedTarget, ['config', 'user.name', 'Detached Tester'])
    await gitOut(detachedTarget, ['config', 'user.email', 'detached@orca.local'])
    await gitOut(detachedTarget, ['checkout', '--detach', 'HEAD'])

    const refusedDetached = await landWorkerWorktree({
      worktreePath: wtMergeHistory,
      targetRepoPath: detachedTarget,
      mode: 'merge',
      memberName: 'merge-author',
    })
    assert.equal(refusedDetached.ok, false)
    assert.equal(refusedDetached.commitsLanded, 0)
    assert.match(refusedDetached.error ?? '', /detached/i)

    const allowedDetached = await landWorkerWorktree({
      worktreePath: wtMergeHistory,
      targetRepoPath: detachedTarget,
      mode: 'merge',
      memberName: 'merge-author',
      allowDetachedTarget: true,
    })
    assert.equal(allowedDetached.ok, true)
    assert.ok(allowedDetached.commitsLanded > 0)

    // 3. Refuse cherry-pick on merge-containing source history with actionable advice to use `mode: "merge"`
    const refusedCherryPick = await landWorkerWorktree({
      worktreePath: wtMergeHistory,
      targetRepoPath: baseRepo,
      mode: 'cherry-pick',
      memberName: 'merge-author',
    })
    assert.equal(refusedCherryPick.ok, false)
    assert.equal(refusedCherryPick.commitsLanded, 0)
    assert.match(refusedCherryPick.error ?? '', /merge/i)
    assert.match(refusedCherryPick.summary, /mode: "merge"/)

    // 4. Landing via `mode: "merge"` preserves the manual conflict resolution
    const landedMerge = await landWorkerWorktree({
      worktreePath: wtMergeHistory,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'merge-author',
    })
    assert.equal(landedMerge.ok, true)
    assert.equal(
      await readFile(path.join(baseRepo, 'src', 'base.ts'), 'utf8'),
      'export const base = "manual-merge-resolution"\n',
    )
  })

  it('supports SHA-256 Git repositories across inspection, unborn empty-tree diff, audit, and landing', async () => {
    const sandbox = await createTempSandbox()
    const probeDir = path.join(sandbox, 'sha256-probe')
    await mkdir(probeDir, { recursive: true })
    const probe = await git(probeDir, ['init', '--object-format=sha256', '-b', 'main'], {
      allowNonZero: true,
    })
    if (probe.code !== 0) {
      // Installed Git binary lacks --object-format=sha256 support; skip gracefully.
      return
    }

    // Exercise dynamic SHA-256 empty tree resolution on an unborn SHA-256 repository with staged file
    await gitOut(probeDir, ['config', 'user.name', 'SHA256 Tester'])
    await gitOut(probeDir, ['config', 'user.email', 'sha256@orca.local'])
    await writeFile(path.join(probeDir, 'staged.ts'), 'export const sha256 = true\n', 'utf8')
    await gitOut(probeDir, ['add', 'staged.ts'])
    const unbornDiff = await getWorktreeDiff(probeDir)
    assert.equal(unbornDiff.exists, true)
    assert.equal(unbornDiff.error, null)
    assert.match(unbornDiff.diff, /staged\.ts/)

    // Full SHA-256 workflow: baseRepo + share worktree + inspect + audit + cherry-pick + merge
    const baseSha256 = await initBaseRepo(sandbox, { objectFormat: 'sha256' })
    const wtSha256 = await addShareWorktree(baseSha256, sandbox, 'sha256-worker')

    await writeFile(path.join(wtSha256, 'src', 'sha256-mod.ts'), 'export const bits = 256\n', 'utf8')
    await gitOut(wtSha256, ['add', 'src/sha256-mod.ts'])
    await gitOut(wtSha256, ['commit', '-m', 'feat: sha256 commit'])

    const status = await inspectMemberWorktree(wtSha256, baseSha256)
    assert.equal(status.exists, true)
    assert.equal(status.statusVerified, true)
    assert.equal(status.ancestryVerified, true)
    assert.equal(status.fullHeadSha?.length, 64)
    assert.equal(status.mergeBaseSha?.length, 64)
    assert.equal(status.aheadCount, 1)
    assert.equal(status.unmergedRisk, true)

    const diff = await getWorktreeDiff(wtSha256, baseSha256)
    assert.equal(diff.error, null)
    assert.match(diff.diff, /sha256-mod\.ts/)

    const landRes = await landWorkerWorktree({
      worktreePath: wtSha256,
      targetRepoPath: baseSha256,
      mode: 'merge',
      memberName: 'sha256-worker',
    })
    assert.equal(landRes.ok, true)
    assert.equal(landRes.commitsLanded, 1)

    const auditAfter = await auditSwarmWorktrees(
      [
        {
          name: 'sha256-worker',
          status: 'waiting',
          donePosted: true,
          workspaceMode: 'share',
          workspacePath: wtSha256,
        },
      ],
      baseSha256,
    )
    assert.equal(auditAfter.safeToKillAll, true)
  })
})
