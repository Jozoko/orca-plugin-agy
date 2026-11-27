import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

function git(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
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
        if (err) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr || err.message}`))
          return
        }
        resolve(String(stdout))
      },
    )
  })
}

const tempRoots: string[] = []

async function createTempSandbox(prefix = 'orca-agy-wt-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

async function initBaseRepo(sandboxDir: string): Promise<string> {
  const repoDir = path.join(sandboxDir, 'base-repo')
  await mkdir(repoDir, { recursive: true })
  await git(repoDir, ['init', '-b', 'main'])
  await git(repoDir, ['config', 'user.name', 'Test Author'])
  await git(repoDir, ['config', 'user.email', 'test@orca.local'])
  await mkdir(path.join(repoDir, 'src'), { recursive: true })
  await writeFile(path.join(repoDir, 'src', 'base.ts'), 'export const base = 1\n', 'utf8')
  await git(repoDir, ['add', '.'])
  await git(repoDir, ['commit', '-m', 'chore: initial commit'])
  return repoDir
}

async function addShareWorktree(
  baseRepo: string,
  sandboxDir: string,
  name: string,
): Promise<string> {
  const wtDir = path.join(sandboxDir, 'worktrees', `swarm-${name}`)
  await mkdir(path.dirname(wtDir), { recursive: true })
  await git(baseRepo, ['worktree', 'add', '-b', `swarm/${name}`, wtDir, 'HEAD'])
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
    await git(wt1, ['add', 'src/feature.ts'])
    await git(wt1, ['commit', '-m', 'feat: add feature'])

    // Advance baseRepo main by 1 unrelated commit so worker-1 is 1 ahead, 1 behind
    await writeFile(path.join(baseRepo, 'src', 'main-only.ts'), 'export const m = true\n', 'utf8')
    await git(baseRepo, ['add', 'src/main-only.ts'])
    await git(baseRepo, ['commit', '-m', 'chore: advance main'])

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
    await git(baseRepo, ['worktree', 'add', '--detach', detachedDir, 'HEAD'])
    const detachedStatus = await inspectMemberWorktree(detachedDir, baseRepo)
    assert.equal(detachedStatus.exists, true)
    assert.equal(detachedStatus.branch, null)
  })

  it('audits multiple worktrees concurrently and detects file collisions + unmerged kill-loss risks', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wtA = await addShareWorktree(baseRepo, sandbox, 'author-a')
    const wtB = await addShareWorktree(baseRepo, sandbox, 'author-b')
    const wtClean = await addShareWorktree(baseRepo, sandbox, 'verifier')

    // author-a commits changes to shared.ts and only-a.ts
    await writeFile(path.join(wtA, 'src', 'shared.ts'), 'export const owner = "a"\n', 'utf8')
    await writeFile(path.join(wtA, 'src', 'only-a.ts'), 'export const a = 1\n', 'utf8')
    await git(wtA, ['add', '.'])
    await git(wtA, ['commit', '-m', 'feat(a): touch shared and only-a'])

    // author-b leaves uncommitted modification/untracked file on shared.ts + only-b.ts
    await writeFile(path.join(wtB, 'src', 'shared.ts'), 'export const owner = "b"\n', 'utf8')
    await writeFile(path.join(wtB, 'src', 'only-b.ts'), 'export const b = 2\n', 'utf8')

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
        filePath: 'src/shared.ts',
        members: ['author-a', 'author-b'],
      },
    ])
    assert.deepEqual(report.byMember['author-a'].collisions, ['src/shared.ts'])
    assert.deepEqual(report.byMember['author-b'].collisions, ['src/shared.ts'])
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
    await git(wtPick, ['add', 'src/seq.ts'])
    await git(wtPick, ['commit', '-m', 'feat: step 1'])

    await writeFile(
      path.join(wtPick, 'src', 'seq.ts'),
      'export const step = 1\nexport const step2 = 2\n',
      'utf8',
    )
    await git(wtPick, ['add', 'src/seq.ts'])
    await git(wtPick, ['commit', '-m', 'feat: step 2'])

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
    await git(wtMerge, ['add', 'src/merged.ts'])
    await git(wtMerge, ['commit', '-m', 'feat: add merged module'])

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
    await git(sandbox, ['clone', baseRepo, cloneDir])
    await git(cloneDir, ['config', 'user.name', 'Clone Worker'])
    await git(cloneDir, ['config', 'user.email', 'clone@orca.local'])
    await writeFile(path.join(cloneDir, 'src', 'from-clone.ts'), 'export const cloned = 1\n', 'utf8')
    await git(cloneDir, ['add', 'src/from-clone.ts'])
    await git(cloneDir, ['commit', '-m', 'feat: isolated clone commit'])

    const cloneStatus = await inspectMemberWorktree(cloneDir, baseRepo)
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

  it('aborts cleanly on merge and multi-commit cherry-pick conflicts so targetRepoPath stays clean', async () => {
    const sandbox = await createTempSandbox()
    const baseRepo = await initBaseRepo(sandbox)
    const wtConflict = await addShareWorktree(baseRepo, sandbox, 'conflicter')

    // Commit 1 on worker is clean; commit 2 modifies src/base.ts in a conflicting way
    await writeFile(
      path.join(wtConflict, 'src', 'clean-first.ts'),
      'export const first = true\n',
      'utf8',
    )
    await git(wtConflict, ['add', 'src/clean-first.ts'])
    await git(wtConflict, ['commit', '-m', 'feat: clean first commit'])

    await writeFile(
      path.join(wtConflict, 'src', 'base.ts'),
      'export const base = "worker-version"\n',
      'utf8',
    )
    await git(wtConflict, ['add', 'src/base.ts'])
    await git(wtConflict, ['commit', '-m', 'feat: conflicting base update'])

    // Advance baseRepo main with a conflicting edit on src/base.ts
    await writeFile(
      path.join(baseRepo, 'src', 'base.ts'),
      'export const base = "main-version"\n',
      'utf8',
    )
    await git(baseRepo, ['add', 'src/base.ts'])
    await git(baseRepo, ['commit', '-m', 'feat: main base update'])

    const headBefore = (await git(baseRepo, ['rev-parse', 'HEAD'])).trim()

    // 1. Conflicting merge aborts cleanly
    const failedMerge = await landWorkerWorktree({
      worktreePath: wtConflict,
      targetRepoPath: baseRepo,
      mode: 'merge',
      memberName: 'conflicter',
    })
    assert.equal(failedMerge.ok, false)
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
    assert.equal(failedPick.commitsLanded, 0)

    const statusAfterPickAbort = await inspectMemberWorktree(baseRepo)
    assert.equal(statusAfterPickAbort.dirtyCount, 0)
    assert.equal(statusAfterPickAbort.untrackedCount, 0)
    assert.equal(statusAfterPickAbort.fullHeadSha, headBefore)
    const baseContent = await readFile(path.join(baseRepo, 'src', 'base.ts'), 'utf8')
    assert.equal(baseContent, 'export const base = "main-version"\n')
  })
})
