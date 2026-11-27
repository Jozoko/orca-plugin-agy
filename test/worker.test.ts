import { execFile, spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import * as workerModule from '../src/worker/index.ts'
import { provisionMcpBundle } from '../src/worker/index.ts'
import {
  adaptAuditForWatchdog,
  adaptSnapshotForWatchdog,
  buildCdShellCommand,
  buildCrossShellExecCommand,
  createLiveWorkerBackend,
  decodeCrossShellBase64Payload,
  isPositivelyLocalWorkspace,
  isRemoteOrWslWorkspace,
  prepareWorktreeForPromotion,
  resetWorkerBackend,
  setWorkerBackend,
  type PrepareWorktreePromoteParams,
  type PrepareWorktreePromoteResult,
  type WorkerBackend,
} from '../src/worker/adapters.ts'
import { buildCodexReviewDispatch, buildSwarmPresetPrompt } from '../src/core/presets.ts'
import { SwarmWatchdog } from '../src/core/watchdog.ts'
import { TRANSLATIONS } from '../src/i18n.ts'
import type {
  MemberInspectionResult,
  PanelViewState,
  SwarmMemberView,
  SwarmSnapshotView,
  SwarmSummary,
  WorktreeAuditView,
  WorktreeDiffResult,
  WorktreeLandOutput,
} from '../src/protocol.ts'

const execFileAsync = promisify(execFile)

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForInitialLoad(worker: TestWorker): Promise<PanelViewState> {
  for (let i = 0; i < 60; i += 1) {
    const st = await worker.request('swarm.getState')
    if (!st.loading) return st
    await delay(10)
  }
  return worker.request('swarm.getState', { force: true })
}

async function runCmdExeLine(commandLine: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/q'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code, stdout, stderr })
    })
    child.stdin.write(`@echo off\r\n${commandLine}\r\nexit /b %ERRORLEVEL%\r\n`)
    child.stdin.end()
  })
}

function makeMember(overrides: Partial<SwarmMemberView> & { name: string }): SwarmMemberView {
  return {
    name: overrides.name,
    conversationId: overrides.conversationId ?? `conv-${overrides.name}`,
    role: overrides.role ?? 'worker',
    addedBy: overrides.addedBy ?? 'coordinator',
    model: overrides.model ?? 'gemini-4-carbon-high',
    desiredModel: overrides.desiredModel ?? null,
    appliedModel: overrides.appliedModel ?? 'gemini-4-carbon-high',
    workspaceMode: overrides.workspaceMode ?? 'inherit',
    workspacePath: overrides.workspacePath ?? null,
    status: overrides.status ?? 'waiting',
    statusConfidence: overrides.statusConfidence ?? 'confirmed',
    canResumeSafely: overrides.canResumeSafely,
    phase: overrides.phase ?? 'IDLE',
    desiredState: overrides.desiredState ?? null,
    wakeMode: overrides.wakeMode ?? null,
    waitSince: overrides.waitSince ?? null,
    lastReadSeq: overrides.lastReadSeq ?? 5,
    lastNudgedSeq: overrides.lastNudgedSeq ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    postCount: overrides.postCount ?? 2,
    stepCount: overrides.stepCount ?? 10,
    killed: overrides.killed ?? false,
    donePosted: overrides.donePosted ?? false,
    activity: overrides.activity ?? null,
    lastError: overrides.lastError ?? null,
    quotaExhausted: overrides.quotaExhausted ?? false,
    updatedAt: overrides.updatedAt ?? Date.now(),
    worktree: overrides.worktree ?? null,
  }
}

function makeFixture(options?: {
  swarmId?: string
  title?: string
  repoPath?: string
  worktreePath?: string
  branch?: string
  quotaOnWorker?: boolean
  workingMember?: boolean
  doneAll?: boolean
}): { summary: SwarmSummary; snapshot: SwarmSnapshotView } {
  const swarmId = options?.swarmId ?? 'swarm-1'
  const repoPath = options?.repoPath ?? 'H:/repositories/my-projects/orca-plugin-agy'
  const worktreePath = options?.worktreePath ?? 'C:/tmp/agy-worktrees/swarm-worker-a'
  const branch = options?.branch ?? 'swarm/worker-a'
  const worktreeStatus = {
    memberName: 'worker-a',
    workspaceMode: 'share' as const,
    worktreePath,
    exists: true,
    branch,
    headSha: 'abc1234',
    fullHeadSha: 'abc1234567890abcdef1234567890abcdef12345',
    dirtyCount: 0,
    untrackedCount: 0,
    aheadCount: 2,
    behindCount: 0,
    changedFiles: ['src/worker/index.ts', 'test/worker.test.ts'],
    unmergedRisk: true,
    collisions: [],
    error: null,
  }

  const worktreeAudit: WorktreeAuditView = {
    auditedAt: Date.now(),
    baseRepoPath: repoPath,
    worktrees: [worktreeStatus],
    collisions: [],
    unmergedMembers: ['worker-a'],
    safeToKillAll: false,
  }

  const members: SwarmMemberView[] = [
    makeMember({
      name: 'coordinator',
      conversationId: swarmId,
      role: 'coordinator',
      addedBy: null,
      model: 'gemini-4-neon-xhigh',
      appliedModel: 'gemini-4-neon-xhigh',
      status: options?.doneAll ? 'waiting' : 'working',
      phase: options?.doneAll ? 'IDLE' : 'RUNNING',
      donePosted: Boolean(options?.doneAll),
    }),
    makeMember({
      name: 'worker-a',
      conversationId: `conv-worker-a-${swarmId}`,
      workspaceMode: 'share',
      workspacePath: worktreePath,
      status: options?.workingMember ? 'working' : 'waiting',
      phase: options?.workingMember ? 'RUNNING' : 'IDLE',
      statusConfidence: 'confirmed',
      canResumeSafely: !options?.workingMember,
      quotaExhausted: Boolean(options?.quotaOnWorker),
      lastError: options?.quotaOnWorker ? 'HTTP 429 RESOURCE_EXHAUSTED' : null,
      donePosted: Boolean(options?.doneAll),
      worktree: worktreeStatus,
    }),
  ]

  const posts = [
    {
      seq: 1,
      agent: 'coordinator',
      text: '@worker-a implement slice',
      time: '2026-11-28 00:00:01',
      timestamp: Date.parse('2026-11-28T00:00:01Z'),
      channel: 'main',
      kind: 'brief',
      mentions: ['worker-a'],
      mentionsAll: false,
      channelRefs: [],
      seqRefs: [],
      isDone: false,
      isStall: false,
    },
    ...(options?.doneAll
      ? [
          {
            seq: 2,
            agent: 'coordinator',
            text: '[done] All work verified and merged.',
            time: '2026-11-28 00:05:00',
            timestamp: Date.parse('2026-11-28T00:05:00Z'),
            channel: 'main',
            kind: null,
            mentions: [],
            mentionsAll: false,
            channelRefs: [],
            seqRefs: [],
            isDone: true,
            isStall: false,
          },
        ]
      : []),
  ]

  const snapshot: SwarmSnapshotView = {
    id: swarmId,
    coordinatorConversationId: swarmId,
    title: options?.title ?? 'Orca Plugin Swarm',
    workspacePaths: [repoPath],
    primaryWorkspacePath: repoPath,
    active: !options?.doneAll,
    headSeq: posts.length,
    updatedAt: Date.now(),
    channels: ['main'],
    members,
    posts,
    totalMessages: posts.length,
    hasOlderMessages: false,
    edges: [
      { from: 'coordinator', to: 'worker-a', count: 1, direct: 1, viaAll: 0, lastSeq: 1 },
    ],
    attention: options?.quotaOnWorker
      ? [
          {
            id: 'quota:worker-a',
            kind: 'quota_exhausted',
            severity: 'danger',
            title: '429 Quota exhausted on @worker-a',
            detail: 'HTTP 429 RESOURCE_EXHAUSTED',
            memberName: 'worker-a',
            filePath: null,
            seq: null,
            suggestedAction: 'switch_model',
            suggestedPrompt: 'Switch @worker-a model.',
          },
        ]
      : [],
    overview: null,
    worktreeAudit,
  }

  const summary: SwarmSummary = {
    id: snapshot.id,
    coordinatorConversationId: swarmId,
    title: snapshot.title,
    workspacePaths: snapshot.workspacePaths,
    primaryWorkspacePath: snapshot.primaryWorkspacePath,
    active: snapshot.active,
    headSeq: snapshot.headSeq,
    updatedAt: snapshot.updatedAt,
    memberCounts: {
      total: members.length,
      working: members.filter((m) => m.status === 'working').length,
      waiting: members.filter((m) => m.status === 'waiting').length,
      stopped: 0,
      killed: 0,
    },
    hasAttention: snapshot.attention.length > 0,
    hasWorktrees: true,
  }

  return { summary, snapshot }
}

function createFakeBackend(initial: {
  summary: SwarmSummary
  snapshot: SwarmSnapshotView
  extraFixtures?: Array<{ summary: SwarmSummary; snapshot: SwarmSnapshotView }>
  landResult?: WorktreeLandOutput
  preparePromote?: (params: PrepareWorktreePromoteParams) => Promise<PrepareWorktreePromoteResult>
  scanDelayMs?: number
}): {
  backend: WorkerBackend
  calls: {
    scanCount: number
    snapshotBaseRepos: Array<{ swarmId: string; baseRepoPath: string | null | undefined }>
    diffCalls: Array<{ worktreePath: string; baseRepoPath: string | null | undefined }>
    landCalls: Array<{ worktreePath: string; targetRepoPath: string; mode: string }>
    inspectCalls: string[]
    promotePrepCalls: PrepareWorktreePromoteParams[]
  }
  setFixture: (next: { summary: SwarmSummary; snapshot: SwarmSnapshotView }) => void
} {
  let fixtures = [
    { summary: initial.summary, snapshot: initial.snapshot },
    ...(initial.extraFixtures ?? []),
  ]
  const watchdog = new SwarmWatchdog({ statusBarId: 'agy-swarm-status', visibleWhenIdle: true })
  const calls = {
    scanCount: 0,
    snapshotBaseRepos: [] as Array<{ swarmId: string; baseRepoPath: string | null | undefined }>,
    diffCalls: [] as Array<{ worktreePath: string; baseRepoPath: string | null | undefined }>,
    landCalls: [] as Array<{ worktreePath: string; targetRepoPath: string; mode: string }>,
    inspectCalls: [] as string[],
    promotePrepCalls: [] as PrepareWorktreePromoteParams[],
  }

  const backend: WorkerBackend = {
    async scanSwarms(opts) {
      calls.scanCount += 1
      if (initial.scanDelayMs && initial.scanDelayMs > 0) {
        await delay(initial.scanDelayMs)
      }
      if (opts?.workspacePath) {
        const target = opts.workspacePath.toLowerCase()
        return fixtures
          .filter((f) => f.summary.workspacePaths.some((p) => p.toLowerCase() === target))
          .map((f) => f.summary)
      }
      return fixtures.map((f) => f.summary)
    },
    async getSnapshot(swarmId, opts) {
      calls.snapshotBaseRepos.push({ swarmId, baseRepoPath: opts?.baseRepoPath })
      const found = fixtures.find((f) => f.snapshot.id === swarmId)
      return found ? found.snapshot : null
    },
    async inspectMember(opts): Promise<MemberInspectionResult | null> {
      calls.inspectCalls.push(opts.memberName)
      const found = fixtures.find((f) => f.snapshot.id === opts.swarmId)
      const member = found?.snapshot.members.find((m) => m.name === opts.memberName)
      if (!found || !member) return null
      return {
        swarmId: found.snapshot.id,
        memberName: member.name,
        conversationId: member.conversationId,
        status: member.status,
        statusConfidence: member.statusConfidence,
        canResumeSafely: member.canResumeSafely,
        model: member.model,
        workspaceMode: member.workspaceMode,
        workspacePath: member.workspacePath,
        activity: member.activity ?? 'Editing worker files',
        lastError: member.lastError ?? null,
        quotaExhausted: Boolean(member.quotaExhausted),
        totalSteps: member.stepCount,
        steps: [
          {
            index: 1,
            role: 'assistant',
            kind: 'tool',
            summary: 'read_file src/protocol.ts',
            toolName: 'read_file',
            isError: false,
            errorCode: null,
            timestamp: '2026-11-28T00:01:00Z',
          },
        ],
        recentPosts: found.snapshot.posts.filter((p) => p.agent === member.name),
        worktree: member.worktree ?? null,
      }
    },
    async auditWorktrees() {
      return (
        fixtures[0].snapshot.worktreeAudit ?? {
          auditedAt: Date.now(),
          baseRepoPath: fixtures[0].snapshot.primaryWorkspacePath,
          worktrees: [],
          collisions: [],
          unmergedMembers: [],
          safeToKillAll: true,
        }
      )
    },
    async getWorktreeDiff(worktreePath, baseRepoPath): Promise<WorktreeDiffResult> {
      calls.diffCalls.push({ worktreePath, baseRepoPath })
      return {
        worktreePath,
        exists: true,
        branch: 'swarm/worker-a',
        headSha: 'abc1234',
        stat: '2 files changed, 42 insertions(+)',
        diff: 'diff --git a/src/worker/index.ts b/src/worker/index.ts\n+export default activate',
        truncated: false,
        changedFiles: ['src/worker/index.ts', 'test/worker.test.ts'],
        error: null,
      }
    },
    async landWorkerWorktree(opts): Promise<WorktreeLandOutput> {
      calls.landCalls.push({
        worktreePath: opts.worktreePath,
        targetRepoPath: opts.targetRepoPath,
        mode: opts.mode,
      })
      return (
        initial.landResult ?? {
          ok: true,
          summary: `Landed 2 commit(s) via ${opts.mode}.`,
          commitsLanded: 2,
        }
      )
    },
    async prepareWorktreeForPromotion(opts): Promise<PrepareWorktreePromoteResult> {
      calls.promotePrepCalls.push(opts)
      if (initial.preparePromote) {
        return initial.preparePromote(opts)
      }
      return {
        ok: true,
        baseBranch: opts.branch,
        verifiedHeadSha: opts.expectedHeadSha ?? 'abc1234567890abcdef1234567890abcdef12345',
        imported: false,
      }
    },
    async detectAgyFastCliPath() {
      return 'C:/Users/tester/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs'
    },
    buildPresetPrompt(presetId, options) {
      return buildSwarmPresetPrompt(presetId, options)
    },
    buildCodexReviewDispatch(options) {
      return buildCodexReviewDispatch(options)
    },
    evaluateWatchdog(snapshot, audit, options) {
      return watchdog.evaluate(
        adaptSnapshotForWatchdog(snapshot),
        adaptAuditForWatchdog(audit),
        options,
      )
    },
    loadWatchdogSeenKeys(keys) {
      watchdog.loadSeenKeys(keys)
    },
    exportWatchdogSeenKeys() {
      return watchdog.exportSeenKeys()
    },
    markWatchdogDelivered(items) {
      watchdog.markDelivered(items)
    },
  }

  return {
    backend,
    calls,
    setFixture(next) {
      fixtures = [next, ...fixtures.slice(1)]
    },
  }
}

function makeStandardMockHost(overrides?: {
  settings?: Record<string, string | boolean>
  storage?: Record<string, any>
  results?: Record<string, unknown>
  agents?: Array<{
    terminalId: string | null
    title: string | null
    agent: string | null
    state: 'working' | 'blocked' | 'waiting' | 'done'
    stateStartedAt: number
    sessionId?: string | null
  }>
}) {
  return mockHost({
    settings: {
      autoSendCoordinatorPrompts: false,
      notificationsLevel: 'critical',
      includeAgyFastBootstrap: true,
      codexReviewModel: 'gpt-6.2-astra',
      codexReviewEffort: 'xhigh',
      customWorkerBootstrap: '',
      ...(overrides?.settings ?? {}),
    },
    storage: overrides?.storage ?? {},
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-local',
        branch: 'main',
        displayName: 'orca-plugin-agy',
        terminals: [{ id: 'term-coord', title: 'antigravity' }],
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-local',
            kind: 'worktree',
            name: 'orca-plugin-agy',
            project: 'orca-plugin-agy',
            projectId: 'proj-1',
            path: 'H:/repositories/my-projects/orca-plugin-agy',
            branch: 'main',
            hostId: 'local',
          },
          {
            id: 'ws-wsl-unc',
            kind: 'worktree',
            name: 'wsl-repo',
            project: 'wsl-repo',
            projectId: 'proj-wsl',
            path: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo',
            branch: 'main',
            hostId: 'local',
          },
          {
            id: 'ws-wsl-dollar',
            kind: 'folder',
            name: 'wsl-legacy',
            projectId: null,
            path: '\\\\wsl$\\Ubuntu\\home\\dev\\repo',
            branch: null,
            hostId: 'local',
          },
          {
            id: 'ws-wsl-forward',
            kind: 'folder',
            name: 'wsl-fwd',
            projectId: null,
            path: '//wsl.localhost/Ubuntu/home/dev/repo',
            branch: null,
            hostId: 'local',
          },
          {
            id: 'ws-ssh',
            kind: 'worktree',
            name: 'remote-ssh',
            projectId: 'proj-ssh',
            path: '/srv/repo',
            branch: 'main',
            hostId: 'ssh:devbox',
          },
          {
            id: 'ws-runtime',
            kind: 'worktree',
            name: 'remote-rt',
            projectId: 'proj-rt',
            path: '/workspace/repo',
            branch: 'main',
            hostId: 'runtime:pod-42',
          },
        ],
        truncated: false,
      },
      'project.list': {
        projects: [
          {
            id: 'proj-1',
            name: 'orca-plugin-agy',
            kind: 'git',
            hostId: 'local',
            path: 'H:/repositories/my-projects/orca-plugin-agy',
          },
        ],
        truncated: false,
      },
      'agents.list': {
        agents: overrides?.agents ?? [
          {
            terminalId: 'term-coord',
            title: 'antigravity',
            agent: 'antigravity',
            state: 'waiting',
            stateStartedAt: Date.now() - 5000,
            sessionId: 'swarm-1',
          },
        ],
      },
      'workspace.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      'agent.launch': { terminalId: 'term-launched' },
      'agent.resume': { terminalId: 'term-resumed', started: true },
      'terminal.create': { terminalId: 'term-created' },
      'terminal.sendText': { accepted: true },
      'terminal.focus': { focused: true },
      'editor.open': { opened: true },
      'workspace.create': { workspaceId: 'ws-promoted', terminalId: 'term-promoted' },
      ...(overrides?.results ?? {}),
    },
  })
}

test('isRemoteOrWslWorkspace and isPositivelyLocalWorkspace enforce positive locality', () => {
  assert.equal(
    isRemoteOrWslWorkspace({ path: 'H:/repositories/my-projects/orca-plugin-agy', hostId: 'local' }),
    false,
  )
  assert.equal(
    isPositivelyLocalWorkspace({ path: 'H:/repositories/my-projects/orca-plugin-agy', hostId: 'local' }),
    true,
  )
  assert.equal(isPositivelyLocalWorkspace({ path: '/Users/dev/repo', hostId: null }), true)
  assert.equal(isPositivelyLocalWorkspace(null), false)
  assert.equal(isPositivelyLocalWorkspace({ path: '', hostId: 'local' }), false)
  assert.equal(
    isRemoteOrWslWorkspace({ path: '\\\\wsl.localhost\\Ubuntu\\repo', hostId: 'local' }),
    true,
  )
  assert.equal(isRemoteOrWslWorkspace({ path: '\\\\wsl$\\Ubuntu\\repo', hostId: 'local' }), true)
  assert.equal(
    isRemoteOrWslWorkspace({ path: '//wsl.localhost/Ubuntu/repo', hostId: 'local' }),
    true,
  )
  assert.equal(isRemoteOrWslWorkspace({ path: '/srv/repo', hostId: 'ssh:prod' }), true)
  assert.equal(isRemoteOrWslWorkspace({ path: '/work/repo', hostId: 'runtime:k8s-1' }), true)
  assert.equal(isPositivelyLocalWorkspace({ path: '/srv/repo', hostId: 'ssh:prod' }), false)
})

test('P1 #9: activate() returns non-blocking <100ms, exposes loading:true until first scan, and cancels cleanly on deactivate() mid-init', async () => {
  const fake = createFakeBackend({ ...makeFixture(), scanDelayMs: 320 })
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()

  const t0 = Date.now()
  const worker = await mountWorker(workerModule, { host })
  const activateMs = Date.now() - t0

  try {
    assert.ok(activateMs < 100, `expected activate() < 100ms, got ${activateMs}ms`)

    const immediateState = await worker.request('swarm.getState')
    assert.equal(immediateState.loading, true)
    assert.deepEqual(immediateState.swarms, [])

    const settled = await waitForInitialLoad(worker)
    assert.equal(settled.loading, false)
    assert.equal(settled.selectedSwarmId, 'swarm-1')
    assert.ok(
      worker.posts.some(
        (p) =>
          p.event === 'swarm.stateChanged' &&
          (p.payload as PanelViewState | undefined)?.loading === false,
      ),
    )
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }

  // Deactivate mid-init -> ZERO statusBar, notification, or panel posts afterwards
  const slowFake = createFakeBackend({ ...makeFixture({ quotaOnWorker: true }), scanDelayMs: 300 })
  setWorkerBackend(slowFake.backend)
  const hostCancel = makeStandardMockHost()
  const workerCancel = await mountWorker(workerModule, { host: hostCancel })
  await delay(25)
  await workerCancel.deactivate()
  await delay(360)
  assert.equal(hostCancel.callsOf('statusBar.update').length, 0)
  assert.equal(hostCancel.callsOf('notifications.show').length, 0)
  assert.equal(workerCancel.posts.length, 0)
  assert.deepEqual(workerCancel.refusals, [])
  resetWorkerBackend()
})

test('P1 #6: provisionMcpBundle atomically copies, skips identical, and updates on change without leaving tmp files', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-prov-test-'))
  try {
    const srcBundle = path.join(tmpRoot, 'mcp-server.mjs')
    const fakeHome = path.join(tmpRoot, 'home')
    await fs.writeFile(srcBundle, '// bundle v1\nexport const v = 1;\n', 'utf8')

    const first = await provisionMcpBundle({ sourcePath: srcBundle, homeDir: fakeHome })
    assert.equal(first.provisioned, true)
    assert.equal(first.updated, true)
    assert.ok(first.targetPath)
    const content1 = await fs.readFile(first.targetPath, 'utf8')
    assert.equal(content1, '// bundle v1\nexport const v = 1;\n')

    const second = await provisionMcpBundle({ sourcePath: srcBundle, homeDir: fakeHome })
    assert.equal(second.provisioned, true)
    assert.equal(second.updated, false)

    await fs.writeFile(srcBundle, '// bundle v2\nexport const v = 2;\n', 'utf8')
    const third = await provisionMcpBundle({ sourcePath: srcBundle, homeDir: fakeHome })
    assert.equal(third.provisioned, true)
    assert.equal(third.updated, true)
    const content2 = await fs.readFile(first.targetPath, 'utf8')
    assert.equal(content2, '// bundle v2\nexport const v = 2;\n')

    const entries = await fs.readdir(path.dirname(first.targetPath))
    assert.deepEqual(entries, ['mcp-server.mjs'])
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('P1 #1: global scope Swarm B isolation never cross-contaminates focused Project A, refuses ambiguous/title-only terminals, and focuses target workspace before sendText', async () => {
  const fixA = makeFixture({
    swarmId: 'swarm-a',
    title: 'Project A Swarm',
    repoPath: 'H:/repos/project-a',
    worktreePath: 'C:/tmp/wt-a/worker-a',
    branch: 'swarm/a-worker',
  })
  const fixB = makeFixture({
    swarmId: 'swarm-b',
    title: 'Project B Swarm',
    repoPath: 'H:/repos/project-b',
    worktreePath: 'C:/tmp/wt-b/worker-a',
    branch: 'swarm/b-worker',
  })
  const fixC = makeFixture({
    swarmId: 'swarm-c',
    title: 'Project C Unopened Swarm',
    repoPath: 'H:/repos/project-c',
    worktreePath: 'C:/tmp/wt-c/worker-a',
    branch: 'swarm/c-worker',
  })

  const fake = createFakeBackend({
    summary: fixA.summary,
    snapshot: fixA.snapshot,
    extraFixtures: [fixB, fixC],
  })
  setWorkerBackend(fake.backend)

  let agentsMode: 'exact' | 'ambiguous' | 'empty' = 'exact'
  const host = makeStandardMockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-proj-a',
        branch: 'main',
        displayName: 'project-a',
        terminals: [{ id: 'term-stale-title', title: 'antigravity swarm' }],
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-proj-a',
            kind: 'worktree',
            name: 'project-a',
            project: 'project-a',
            projectId: 'proj-a',
            path: 'H:/repos/project-a',
            branch: 'main',
            hostId: 'local',
          },
          {
            id: 'ws-proj-b',
            kind: 'worktree',
            name: 'project-b',
            project: 'project-b',
            projectId: 'proj-b',
            path: 'H:/repos/project-b',
            branch: 'develop',
            hostId: 'local',
          },
        ],
        truncated: false,
      },
      'project.list': {
        projects: [
          { id: 'proj-a', name: 'project-a', kind: 'git', hostId: 'local', path: 'H:/repos/project-a' },
          { id: 'proj-b', name: 'project-b', kind: 'git', hostId: 'local', path: 'H:/repos/project-b' },
        ],
        truncated: false,
      },
      'agents.list': (params?: { workspaceId?: string }) => {
        if (agentsMode === 'empty') return { agents: [] }
        if (params?.workspaceId === 'ws-proj-b') {
          if (agentsMode === 'ambiguous') {
            return {
              agents: [
                {
                  terminalId: 'term-b-1',
                  title: 'antigravity',
                  agent: 'antigravity',
                  state: 'waiting',
                  stateStartedAt: Date.now(),
                  sessionId: null,
                },
                {
                  terminalId: 'term-b-2',
                  title: 'antigravity',
                  agent: 'antigravity',
                  state: 'waiting',
                  stateStartedAt: Date.now(),
                  sessionId: null,
                },
              ],
            }
          }
          return {
            agents: [
              {
                terminalId: 'term-b-other',
                title: 'antigravity',
                agent: 'antigravity',
                state: 'waiting',
                stateStartedAt: Date.now(),
                sessionId: 'some-other-session',
              },
              {
                terminalId: 'term-b-coord',
                title: 'antigravity',
                agent: 'antigravity',
                state: 'waiting',
                stateStartedAt: Date.now(),
                sessionId: 'swarm-b',
              },
            ],
          }
        }
        return {
          agents: [
            {
              terminalId: 'term-a',
              title: 'antigravity',
              agent: 'antigravity',
              state: 'waiting',
              stateStartedAt: Date.now(),
              sessionId: 'swarm-a',
            },
          ],
        }
      },
    },
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)
    await worker.request('swarm.setScope', { scope: 'global' })
    const stateB = await worker.request('swarm.selectSwarm', { swarmId: 'swarm-b' })
    assert.equal(stateB.selectedSwarmId, 'swarm-b')
    assert.equal(stateB.coordinatorTerminalId, 'term-b-coord')

    // Audit/snapshot for swarm-b MUST receive Project B's path, NEVER Project A's!
    const bSnaps = fake.calls.snapshotBaseRepos.filter((c) => c.swarmId === 'swarm-b')
    assert.ok(bSnaps.length >= 1)
    assert.ok(bSnaps.every((c) => c.baseRepoPath === 'H:/repos/project-b'))

    // worktreeDiff for swarm-b -> Project B baseRepoPath
    await worker.request('swarm.worktreeDiff', { swarmId: 'swarm-b', memberName: 'worker-a' })
    assert.equal(fake.calls.diffCalls[fake.calls.diffCalls.length - 1].baseRepoPath, 'H:/repos/project-b')

    // worktreeLand for swarm-b -> Project B targetRepoPath
    await worker.request('swarm.worktreeLand', {
      swarmId: 'swarm-b',
      memberName: 'worker-a',
      mode: 'merge',
    })
    assert.equal(
      fake.calls.landCalls[fake.calls.landCalls.length - 1].targetRepoPath,
      'H:/repos/project-b',
    )

    // worktreeTerminal for swarm-b -> ws-proj-b
    const wtTerm = await worker.request('swarm.worktreeTerminal', {
      swarmId: 'swarm-b',
      memberName: 'worker-a',
    })
    assert.equal(wtTerm.ok, true)
    const termCreates = host.callsOf('terminal.create') as Array<{ workspaceId: string }>
    assert.equal(termCreates[termCreates.length - 1].workspaceId, 'ws-proj-b')

    // worktreePromote for swarm-b -> proj-b (NEVER proj-a!)
    const promo = await worker.request('swarm.worktreePromote', {
      swarmId: 'swarm-b',
      memberName: 'worker-a',
    })
    assert.equal(promo.ok, true)
    const wsCreates = host.callsOf('workspace.create') as Array<{ projectId: string }>
    assert.equal(wsCreates[wsCreates.length - 1].projectId, 'proj-b')

    // sendCoordinatorPrompt for swarm-b -> opens ws-proj-b via workspace.open AND sends to term-b-coord
    const sentB = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-b',
      prompt: 'Ping Swarm B',
      autoSend: true,
    })
    assert.equal(sentB.ok, true)
    assert.equal(sentB.terminalId, 'term-b-coord')
    const opens = host.callsOf('workspace.open') as Array<{ workspaceId: string }>
    assert.ok(opens.some((o) => o.workspaceId === 'ws-proj-b'))
    const sends = host.callsOf('terminal.sendText') as Array<{ terminalId: string }>
    assert.equal(sends[sends.length - 1].terminalId, 'term-b-coord')

    // Ambiguous (>=2 antigravity agents, no sessionId match) -> REFUSED, ZERO writes
    const sendsBeforeAmb = host.callsOf('terminal.sendText').length
    agentsMode = 'ambiguous'
    const ambRes = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-b',
      prompt: 'Must not guess',
      autoSend: true,
    })
    assert.equal(ambRes.ok, false)
    assert.equal(ambRes.sent, false)
    assert.equal(ambRes.error, 'ambiguous_coordinator_terminal')
    assert.equal(host.callsOf('terminal.sendText').length, sendsBeforeAmb)

    // Empty agents.list despite matching terminal title 'antigravity swarm' -> REFUSED, ZERO writes
    agentsMode = 'empty'
    const titleRes = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-a',
      prompt: 'Must not match title',
      autoSend: true,
    })
    assert.equal(titleRes.ok, false)
    assert.equal(titleRes.error, 'no_coordinator_terminal')
    assert.equal(host.callsOf('terminal.sendText').length, sendsBeforeAmb)

    // Swarm C (not open in Orca) -> workspace_not_open_in_orca on every Orca-workspace action!
    agentsMode = 'exact'
    const cWt = await worker.request('swarm.worktreeTerminal', {
      swarmId: 'swarm-c',
      memberName: 'worker-a',
    })
    assert.equal(cWt.ok, false)
    assert.equal(cWt.error, 'workspace_not_open_in_orca')

    const cPromote = await worker.request('swarm.worktreePromote', {
      swarmId: 'swarm-c',
      memberName: 'worker-a',
    })
    assert.equal(cPromote.ok, false)
    assert.equal(cPromote.error, 'workspace_not_open_in_orca')

    const cResume = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-c',
      memberName: 'worker-a',
    })
    assert.equal(cResume.ok, false)
    assert.equal(cResume.refusedReason, 'workspace_not_open_in_orca')

    const cPrompt = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-c',
      prompt: 'Hello C',
    })
    assert.equal(cPrompt.ok, false)
    assert.equal(cPrompt.error, 'workspace_not_open_in_orca')

    const cOpen = await worker.request('swarm.openFile', {
      swarmId: 'swarm-c',
      path: 'README.md',
    })
    assert.equal(cOpen.ok, false)
    assert.equal(cOpen.error, 'workspace_not_open_in_orca')

    const cCodex = await worker.request('swarm.launchCodexReview', { swarmId: 'swarm-c' })
    assert.equal(cCodex.ok, false)
    assert.equal(cCodex.error, 'workspace_not_open_in_orca')

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('P1 #4: openWorkerTerminal enforces fresh liveness, transcript confidence, existing terminal focus, and per-session serialization', async () => {
  const fixture = makeFixture({ workingMember: false })
  const fake = createFakeBackend(fixture)
  setWorkerBackend(fake.backend)

  let activeAgents: Array<{
    terminalId: string | null
    title: string | null
    agent: string | null
    state: 'working' | 'blocked' | 'waiting' | 'done'
    stateStartedAt: number
    sessionId?: string | null
  }> = [
    {
      terminalId: 'term-coord',
      title: 'antigravity',
      agent: 'antigravity',
      state: 'waiting',
      stateStartedAt: Date.now(),
      sessionId: 'swarm-1',
    },
  ]

  let resumeCount = 0
  const host = makeStandardMockHost({
    results: {
      'agents.list': () => ({ agents: activeAgents }),
      'agent.resume': async (params: { sessionId: string }) => {
        resumeCount += 1
        await delay(60)
        activeAgents = [
          ...activeAgents,
          {
            terminalId: `term-resumed-${resumeCount}`,
            title: 'antigravity',
            agent: 'antigravity',
            state: 'waiting',
            stateStartedAt: Date.now(),
            sessionId: params.sessionId,
          },
        ]
        return { terminalId: `term-resumed-${resumeCount}`, started: true }
      },
    },
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)

    // 1. desiredState=STOPPED while phase=RUNNING -> MUST REFUSE!
    const runningStopped = makeFixture({ workingMember: false })
    runningStopped.snapshot.members[1].status = 'stopped'
    runningStopped.snapshot.members[1].desiredState = 'STOPPED'
    runningStopped.snapshot.members[1].phase = 'RUNNING'
    fake.setFixture(runningStopped)
    const res1 = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(res1.ok, false)
    assert.equal(res1.refusedReason, 'member_working')
    assert.equal(host.callsOf('agent.resume').length, 0)

    // 2. statusConfidence='unknown' -> MUST REFUSE!
    const unknownConf = makeFixture({ workingMember: false })
    unknownConf.snapshot.members[1].statusConfidence = 'unknown'
    unknownConf.snapshot.members[1].canResumeSafely = undefined
    fake.setFixture(unknownConf)
    const res2 = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(res2.ok, false)
    assert.equal(res2.refusedReason, 'status_unconfirmed')
    assert.equal(host.callsOf('agent.resume').length, 0)

    // 3. canResumeSafely=false -> MUST REFUSE!
    const unsafeFlag = makeFixture({ workingMember: false })
    unsafeFlag.snapshot.members[1].canResumeSafely = false
    fake.setFixture(unsafeFlag)
    const res3 = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(res3.ok, false)
    assert.equal(res3.refusedReason, 'status_unconfirmed')
    assert.equal(host.callsOf('agent.resume').length, 0)

    // 4. killed=true -> MUST REFUSE!
    const killedFix = makeFixture({ workingMember: false })
    killedFix.snapshot.members[1].killed = true
    fake.setFixture(killedFix)
    const res4 = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(res4.ok, false)
    assert.equal(res4.refusedReason, 'member_killed')
    assert.equal(host.callsOf('agent.resume').length, 0)

    // 5. Concurrent double click -> serialized per sessionId, ONLY 1 agent.resume, 2nd focuses existing!
    fake.setFixture(makeFixture({ workingMember: false }))
    const [rA, rB] = await Promise.all([
      worker.request('swarm.openWorkerTerminal', { swarmId: 'swarm-1', memberName: 'worker-a' }),
      worker.request('swarm.openWorkerTerminal', { swarmId: 'swarm-1', memberName: 'worker-a' }),
    ])
    assert.equal(rA.ok, true)
    assert.equal(rA.started, true)
    assert.equal(rA.terminalId, 'term-resumed-1')
    assert.equal(rB.ok, true)
    assert.equal(rB.started, false)
    assert.equal(rB.terminalId, 'term-resumed-1')
    assert.equal(host.callsOf('agent.resume').length, 1)

    // 6. Existing live terminal in agents.list while member is phase=RUNNING (and while unknown) ->
    //    MUST call terminal.focus with started:false and ZERO extra agent.resume calls!
    const focusBeforeExisting = host.callsOf('terminal.focus').length
    const runningExisting = makeFixture({ workingMember: true })
    runningExisting.snapshot.members[1].phase = 'RUNNING'
    runningExisting.snapshot.members[1].statusConfidence = 'unknown'
    runningExisting.snapshot.members[1].canResumeSafely = false
    fake.setFixture(runningExisting)

    const focusedRunning = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(focusedRunning.ok, true)
    assert.equal(focusedRunning.started, false)
    assert.equal(focusedRunning.terminalId, 'term-resumed-1')
    assert.equal(host.callsOf('agent.resume').length, 1)
    assert.equal(host.callsOf('terminal.focus').length, focusBeforeExisting + 1)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('P1 #5 & P2 #15: cross-shell base64 terminal commands round-trip cleanly in real cmd.exe/PowerShell and obey 4096/512/64/256 host limits', async () => {
  // 1. Direct cross-shell command payload check (spaces, ASCII apostrophe, typographic apostrophe)
  const nastyDir = "C:/tmp/my worktrees/dev's repo’s/worker-a"
  const cdCmd = buildCdShellCommand(nastyDir, 'win32')
  assert.ok(cdCmd.startsWith('node -e "'))
  assert.ok(!cdCmd.includes('Set-Location'))
  assert.ok(cdCmd.length <= 4096)
  const decodedCd = decodeCrossShellBase64Payload<{ cwd: string }>(cdCmd)
  assert.equal(decodedCd?.cwd, "C:\\tmp\\my worktrees\\dev's repo’s\\worker-a")

  // 2. Real shell execution round-trip with spaces, ASCII ', typographic ’, and multiline arg
  const testArgs = [
    '-e',
    'process.stdout.write("__RT__" + JSON.stringify(process.argv.slice(1)) + "__END__")',
    '--',
    "path with space/dev's repo’s",
    'multiline\nreview spec',
  ]
  const parseRoundTrip = (raw: string): unknown => {
    const start = raw.indexOf('__RT__')
    const end = raw.indexOf('__END__', start >= 0 ? start + 6 : 0)
    assert.ok(start >= 0 && end > start, `missing round-trip sentinel in stdout: ${raw}`)
    return JSON.parse(raw.slice(start + 6, end))
  }
  // Use 'node' (not process.execPath, which is Orca's host binary under `orca plugin test`).
  const execCmd = buildCrossShellExecCommand('node', testArgs)
  assert.ok(execCmd.length <= 4096)

  const expectedArgs = ["path with space/dev's repo’s", 'multiline\nreview spec']
  if (process.platform === 'win32') {
    const cmdOut = await runCmdExeLine(execCmd)
    assert.equal(cmdOut.code, 0, `cmd.exe failed: ${cmdOut.stderr}`)
    assert.deepEqual(parseRoundTrip(cmdOut.stdout), expectedArgs)

    const psOut = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', execCmd],
      { windowsHide: true, timeout: 10_000 },
    )
    assert.deepEqual(parseRoundTrip(psOut.stdout), expectedArgs)

    const gitBashPath = 'C:\\Program Files\\Git\\bin\\bash.exe'
    try {
      await fs.access(gitBashPath)
      const bashOut = await execFileAsync(gitBashPath, ['-c', execCmd], {
        windowsHide: true,
        timeout: 10_000,
      })
      assert.deepEqual(parseRoundTrip(bashOut.stdout), expectedArgs)
    } catch {
      // Git Bash not installed at default path.
    }
  } else {
    const shOut = await execFileAsync('/bin/sh', ['-c', execCmd], { timeout: 10_000 })
    assert.deepEqual(parseRoundTrip(shOut.stdout), expectedArgs)
  }

  // 3. Codex review with 40 x 100-char filenames + 700-char model -> command <= 4096, title <= 512
  const fake = createFakeBackend(makeFixture())
  const baseEval = fake.backend.evaluateWatchdog.bind(fake.backend)
  fake.backend.evaluateWatchdog = (snap, audit, opts) => {
    const res = baseEval(snap, audit, opts)
    return {
      ...res,
      statusBar: {
        ...res.statusBar,
        text: `Status\u200B ${'X'.repeat(120)}`,
        tooltip: `Tooltip\u202E ${'Y'.repeat(400)}`,
      },
    }
  }
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)

    // statusBar.update clamped to <=64 text and <=256 tooltip with zero Unicode control/format chars
    const bars = host.callsOf('statusBar.update') as Array<{ text?: string; tooltip?: string }>
    assert.ok(bars.length >= 1)
    const lastBar = bars[bars.length - 1]
    assert.ok((lastBar.text ?? '').length <= 64)
    assert.ok((lastBar.tooltip ?? '').length <= 256)
    assert.ok(!/\p{C}/u.test(lastBar.text ?? ''))
    assert.ok(!/\p{C}/u.test(lastBar.tooltip ?? ''))

    const longFiles = Array.from({ length: 40 }, (_, i) => `src/deep/${'segment-'.repeat(11)}file-${i}.ts`)
    const codexRes = await worker.request('swarm.launchCodexReview', {
      swarmId: 'swarm-1',
      changedFiles: longFiles,
      extraInstructions: "Check dev's quote’s\nand multiline specs",
      model: `gpt-6.2-astra-${'m'.repeat(600)}`,
    })
    assert.equal(codexRes.ok, true)
    assert.ok(codexRes.command.length <= 4096)
    assert.ok(codexRes.command.startsWith('node -e "'))
    const createdTerms = host.callsOf('terminal.create') as Array<{
      title?: string
      command?: string
    }>
    const lastTerm = createdTerms[createdTerms.length - 1]
    assert.ok((lastTerm.command ?? '').length <= 4096)
    assert.ok((lastTerm.title ?? '').length <= 512)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('P2 #10: generation-fenced singleflight refresh discards stale scan on mid-scan swarm switch and queues follow-up', async () => {
  const fixA = makeFixture({ swarmId: 'swarm-a', title: 'Swarm A' })
  const fixB = makeFixture({ swarmId: 'swarm-b', title: 'Swarm B' })
  const fake = createFakeBackend({
    summary: fixA.summary,
    snapshot: fixA.snapshot,
    extraFixtures: [fixB],
  })

  let releaseSlowA!: () => void
  const slowAGate = new Promise<void>((resolve) => {
    releaseSlowA = resolve
  })
  const origGetSnapshot = fake.backend.getSnapshot.bind(fake.backend)
  let slowTriggered = false
  fake.backend.getSnapshot = async (swarmId, opts) => {
    if (swarmId === 'swarm-a' && !slowTriggered) {
      slowTriggered = true
      await slowAGate
    }
    return origGetSnapshot(swarmId, opts)
  }

  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })
  try {
    // Wait until slow initial scan is blocked inside getSnapshot('swarm-a')
    for (let i = 0; i < 30 && !slowTriggered; i += 1) {
      await delay(10)
    }
    assert.equal(slowTriggered, true)

    // Mid-scan user switches to global + swarm-b -> bumps generation & queues follow-up
    const switchPromise = worker.request('swarm.getState', {
      scope: 'global',
      swarmId: 'swarm-b',
    })

    // Now release the stale Swarm A scan -> its result MUST be discarded!
    releaseSlowA()
    const finalState = await switchPromise
    assert.equal(finalState.selectedSwarmId, 'swarm-b')
    assert.equal(finalState.snapshot?.id, 'swarm-b')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('P2 #11: per-terminal send queue serializes concurrent sends, halts immediately on accepted:false without Enter, and passes short autoSend preset prompt to agent.launch', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)

  const seenSends: Array<{ text: string; enter?: boolean }> = []
  let failSecondChunk = true
  const host = makeStandardMockHost({
    results: {
      'terminal.sendText': async (params: { terminalId: string; text: string; enter?: boolean }) => {
        seenSends.push({ text: params.text, enter: params.enter })
        await delay(15)
        if (failSecondChunk && seenSends.length === 2) {
          return { accepted: false }
        }
        return { accepted: true }
      },
    },
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)

    // 1. 3-chunk prompt where chunk #2 returns accepted:false -> MUST stop at 2 chunks, NO chunk #3, NO enter:true!
    const refused = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-1',
      prompt: 'A'.repeat(4096) + 'B'.repeat(4096) + 'C'.repeat(200),
      autoSend: true,
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.sent, false)
    assert.equal(refused.status, 'partial_refused')
    assert.equal(refused.error, 'terminal_send_refused')
    assert.equal(seenSends.length, 2)
    assert.equal(seenSends[0].enter, false)
    assert.equal(seenSends[1].enter, false)

    // 2. Concurrent multi-chunk sends to same terminal -> strictly serialized, zero interleaving!
    failSecondChunk = false
    seenSends.length = 0
    const [res1, res2] = await Promise.all([
      worker.request('swarm.sendCoordinatorPrompt', {
        swarmId: 'swarm-1',
        prompt: '1'.repeat(4096) + '2'.repeat(100),
        autoSend: true,
      }),
      worker.request('swarm.sendCoordinatorPrompt', {
        swarmId: 'swarm-1',
        prompt: '3'.repeat(4096) + '4'.repeat(100),
        autoSend: true,
      }),
    ])
    assert.equal(res1.ok, true)
    assert.equal(res1.status, 'sent')
    assert.equal(res2.ok, true)
    assert.equal(res2.status, 'sent')
    assert.deepEqual(
      seenSends.map((s) => s.text[0]),
      ['1', '2', '3', '4'],
    )
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }

  // 3. launchPreset with no existing antigravity terminal + short prompt + autoSend:true -> agent.launch gets prompt directly!
  const fake2 = createFakeBackend(makeFixture())
  fake2.backend.buildPresetPrompt = () => 'Short preset prompt <= 4096'
  setWorkerBackend(fake2.backend)
  const host2 = makeStandardMockHost({ agents: [] })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  try {
    await waitForInitialLoad(worker2)
    const launched = await worker2.request('swarm.launchPreset', {
      presetId: 'bug-hunt',
      autoSend: true,
    })
    assert.equal(launched.ok, true)
    assert.equal(launched.sent, true)
    assert.equal(launched.status, 'launched')
    assert.equal(host2.callsOf('terminal.sendText').length, 0)
    const launchCalls = host2.callsOf('agent.launch') as Array<{ prompt?: string }>
    assert.equal(launchCalls.length, 1)
    assert.equal(launchCalls[0].prompt, 'Short preset prompt <= 4096')
    assert.deepEqual(worker2.refusals, [])
  } finally {
    await worker2.deactivate()
    resetWorkerBackend()
  }
})

test('P2 #12: hooks require positive local workspace on cache miss and coalesce/flush slow storage writes on deactivate()', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)

  let includeNewRemote = false
  const host = makeStandardMockHost({
    results: {
      'workspace.list': () => ({
        workspaces: [
          {
            id: 'ws-local',
            kind: 'worktree',
            name: 'orca-plugin-agy',
            projectId: 'proj-1',
            path: 'H:/repositories/my-projects/orca-plugin-agy',
            branch: 'main',
            hostId: 'local',
          },
          ...(includeNewRemote
            ? [
                {
                  id: 'ws-new-remote',
                  kind: 'worktree',
                  name: 'fresh-ssh',
                  projectId: 'proj-ssh',
                  path: '/srv/new-remote',
                  branch: 'main',
                  hostId: 'ssh:newbox',
                },
              ]
            : []),
        ],
        truncated: false,
      }),
    },
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)

    // 1. Brand-new remote workspace NOT in initial cache with plain command 'agy' -> MUST NOT be recorded!
    includeNewRemote = true
    const remoteEv = {
      agent: 'antigravity',
      workspaceId: 'ws-new-remote',
      workspaceKind: 'worktree' as const,
      terminalId: 'term-new-remote',
      command: 'agy',
      env: {},
    }
    const dec1 = await worker.hooks.fire('agent.launch.before', remoteEv)
    assert.equal(dec1.kind, 'continue')
    assert.deepEqual(dec1.event, remoteEv)
    assert.equal(host.data().storage['agySwarm.trackedLaunches'], undefined)

    // 2. Unknown workspaceId absent from workspace.list -> fail closed, MUST NOT be recorded!
    const ghostEv = {
      agent: 'antigravity',
      workspaceId: 'ws-ghost-unknown',
      workspaceKind: 'worktree' as const,
      terminalId: 'term-ghost',
      command: 'agy',
      env: {},
    }
    await worker.hooks.fire('agent.launch.before', ghostEv)
    assert.equal(host.data().storage['agySwarm.trackedLaunches'], undefined)

    // 3. Local launch IS recorded cleanly
    await worker.hooks.fire('agent.launch.before', {
      agent: 'antigravity',
      workspaceId: 'ws-local',
      workspaceKind: 'worktree' as const,
      terminalId: 'term-local-ok',
      command: 'agy',
      env: {},
    })
    const stored = host.data().storage['agySwarm.trackedLaunches'] as Array<{
      workspaceId: string
      terminalId: string | null
    }>
    assert.equal(stored.length, 1)
    assert.equal(stored[0].workspaceId, 'ws-local')
    assert.equal(stored[0].terminalId, 'term-local-ok')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }

  // 4. Slow storage.set (>400ms) -> hook respects 400ms timeout, coalesces writes without overlap, and deactivate() flushes cleanly!
  const fakeSlow = createFakeBackend(makeFixture())
  setWorkerBackend(fakeSlow.backend)
  let activeWrites = 0
  let maxConcurrentWrites = 0
  const flushedSnapshots: Array<{ key: string; value: unknown }> = []
  const slowHost = makeStandardMockHost({
    results: {
      'storage.set': async (params: { key: string; value: unknown }) => {
        activeWrites += 1
        if (activeWrites > maxConcurrentWrites) maxConcurrentWrites = activeWrites
        await delay(460)
        flushedSnapshots.push({ key: params.key, value: params.value })
        activeWrites -= 1
        return { ok: true }
      },
    },
  })
  const slowWorker = await mountWorker(workerModule, { host: slowHost })
  try {
    await waitForInitialLoad(slowWorker)
    const hookStart = Date.now()
    await slowWorker.hooks.fire('agent.launch.before', {
      agent: 'antigravity',
      workspaceId: 'ws-local',
      workspaceKind: 'worktree' as const,
      terminalId: 'term-coalesce-1',
      command: 'agy',
      env: {},
    })
    const hookMs = Date.now() - hookStart
    assert.ok(hookMs < 650, `expected bounded hook wait, got ${hookMs}ms`)

    // Fire a second launch while the first storage write is still in-flight -> coalesces cleanly
    await slowWorker.hooks.fire('agent.launch.before', {
      agent: 'antigravity',
      workspaceId: 'ws-local',
      workspaceKind: 'worktree' as const,
      terminalId: 'term-coalesce-2',
      command: 'agy',
      env: {},
    })
    await slowWorker.deactivate()

    assert.equal(maxConcurrentWrites, 1, 'storage writes for same key must never overlap')
    const trackedWrites = flushedSnapshots.filter((w) => w.key === 'agySwarm.trackedLaunches')
    assert.ok(trackedWrites.length >= 1)
    const finalList = trackedWrites[trackedWrites.length - 1].value as Array<{
      terminalId: string | null
    }>
    assert.ok(finalList.some((x) => x.terminalId === 'term-coalesce-2'))
    assert.deepEqual(slowWorker.refusals, [])
  } finally {
    resetWorkerBackend()
  }
})

test('P2 #13: openFile enforces 1024-char limit, refuses unpromoted share worktree, opens promoted member worktree, and worktreePromote verifies/imports exact OID in real git repos', async () => {
  // 1. Real temp Git repo test for prepareWorktreeForPromotion (isolated clone + branch name collision)
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-promote-git-'))
  try {
    const baseRepo = path.join(tmpRoot, 'base')
    const cloneRepo = path.join(tmpRoot, 'clone')
    await fs.mkdir(baseRepo, { recursive: true })
    const git = async (cwd: string, args: string[]) => {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Tester',
          GIT_AUTHOR_EMAIL: 'tester@example.com',
          GIT_COMMITTER_NAME: 'Tester',
          GIT_COMMITTER_EMAIL: 'tester@example.com',
        },
      })
      return stdout.trim()
    }

    await git(baseRepo, ['init', '-b', 'main'])
    await fs.writeFile(path.join(baseRepo, 'README.md'), 'base\n', 'utf8')
    await git(baseRepo, ['add', 'README.md'])
    await git(baseRepo, ['commit', '-m', 'init'])
    const baseHead = await git(baseRepo, ['rev-parse', 'HEAD'])

    await git(tmpRoot, ['clone', baseRepo, cloneRepo])
    await git(cloneRepo, ['checkout', '-b', 'swarm/isolated-feature'])
    await fs.writeFile(path.join(cloneRepo, 'feature.txt'), 'new work\n', 'utf8')
    await git(cloneRepo, ['add', 'feature.txt'])
    await git(cloneRepo, ['commit', '-m', 'isolated feature commit'])
    const featureHead = await git(cloneRepo, ['rev-parse', 'HEAD'])

    // Case A: isolated clone branch absent from base repo -> imported by exact OID!
    const imported = await prepareWorktreeForPromotion({
      worktreePath: cloneRepo,
      baseRepoPath: baseRepo,
      branch: 'swarm/isolated-feature',
      expectedHeadSha: featureHead,
      memberName: 'worker-iso',
    })
    assert.equal(imported.ok, true)
    assert.equal(imported.imported, true)
    assert.equal(imported.baseBranch, 'swarm/isolated-feature')
    assert.equal(await git(baseRepo, ['rev-parse', 'refs/heads/swarm/isolated-feature']), featureHead)

    // Case B: isolated clone advances `main` (same branch name as baseRepo!) -> promotes non-colliding ref without overwriting baseRepo's `main`!
    await git(cloneRepo, ['checkout', 'main'])
    await fs.writeFile(path.join(cloneRepo, 'main-extra.txt'), 'diverged\n', 'utf8')
    await git(cloneRepo, ['add', 'main-extra.txt'])
    await git(cloneRepo, ['commit', '-m', 'clone main advance'])
    const cloneMainHead = await git(cloneRepo, ['rev-parse', 'HEAD'])

    const collided = await prepareWorktreeForPromotion({
      worktreePath: cloneRepo,
      baseRepoPath: baseRepo,
      branch: 'main',
      expectedHeadSha: cloneMainHead,
      memberName: 'worker-main',
    })
    assert.equal(collided.ok, true)
    assert.equal(collided.imported, true)
    assert.ok(collided.baseBranch.startsWith('swarm-promote/worker-main-'))
    assert.equal(await git(baseRepo, ['rev-parse', 'refs/heads/main']), baseHead)
    assert.equal(
      await git(baseRepo, ['rev-parse', `refs/heads/${collided.baseBranch}`]),
      cloneMainHead,
    )
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }

  // 2. openFile 1024-char limit + unpromoted vs promoted member worktree + strict project matching
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  let includePromotedWt = false
  const host = makeStandardMockHost({
    results: {
      'workspace.list': () => ({
        workspaces: [
          {
            id: 'ws-local',
            kind: 'worktree',
            name: 'orca-plugin-agy',
            projectId: null,
            path: 'H:/repositories/my-projects/orca-plugin-agy',
            branch: 'main',
            hostId: 'local',
          },
          ...(includePromotedWt
            ? [
                {
                  id: 'ws-worker-a',
                  kind: 'worktree',
                  name: 'promoted-worker-a',
                  projectId: 'proj-1',
                  path: 'C:/tmp/agy-worktrees/swarm-worker-a',
                  branch: 'swarm/worker-a',
                  hostId: 'local',
                },
              ]
            : []),
        ],
        truncated: false,
      }),
      'project.list': {
        projects: [
          {
            id: 'proj-unrelated',
            name: 'unrelated',
            kind: 'git',
            hostId: 'local',
            path: 'H:/repos/unrelated',
          },
        ],
        truncated: false,
      },
    },
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)

    // >1024-char editor path rejected BEFORE editor.open
    const tooLongPath = `${'a/'.repeat(513)}file.ts`
    assert.ok(tooLongPath.length > 1024)
    const longRes = await worker.request('swarm.openFile', { path: tooLongPath })
    assert.equal(longRes.ok, false)
    assert.equal(longRes.error, 'path_too_long')
    assert.equal(host.callsOf('editor.open').length, 0)

    // Unpromoted share worktree -> returns member_worktree_not_promoted (NEVER opens unmodified base file!)
    const unpromoted = await worker.request('swarm.openFile', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      path: 'test/worker.test.ts',
    })
    assert.equal(unpromoted.ok, false)
    assert.equal(unpromoted.error, 'member_worktree_not_promoted')
    assert.equal(host.callsOf('editor.open').length, 0)

    // Once member worktree exists in workspace.list -> opens inside THAT exact member workspace!
    includePromotedWt = true
    const promotedOpen = await worker.request('swarm.openFile', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      path: 'C:/tmp/agy-worktrees/swarm-worker-a/./test/worker.test.ts',
    })
    assert.equal(promotedOpen.ok, true)
    const openCalls = host.callsOf('editor.open') as Array<{ workspaceId: string; path: string }>
    assert.equal(openCalls.length, 1)
    assert.equal(openCalls[0].workspaceId, 'ws-worker-a')
    assert.equal(openCalls[0].path, 'test/worker.test.ts')

    // worktreePromote refuses when project.list has ONLY an unrelated git project (NEVER picks proj-unrelated!)
    const badProj = await worker.request('swarm.worktreePromote', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(badProj.ok, false)
    assert.equal(badProj.error, 'missing_project')
    assert.equal(host.callsOf('workspace.create').length, 0)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('P2 #17: notifications.show delivered:false does NOT persist seen key and retries until delivered:true', async () => {
  const fake = createFakeBackend(makeFixture({ quotaOnWorker: true }))
  setWorkerBackend(fake.backend)

  let deliverNow = false
  const host = makeStandardMockHost({
    settings: { notificationsLevel: 'critical' },
    results: {
      'notifications.show': () => ({ delivered: deliverNow }),
    },
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)

    // First attempt returned delivered:false -> must NOT persist seen key!
    assert.ok(host.callsOf('notifications.show').length >= 1)
    assert.equal(host.data().storage['agySwarm.seenAlertKeys'], undefined)

    // Now allow delivery -> next refresh MUST retry and deliver, THEN persist seen key!
    const countBeforeRetry = host.callsOf('notifications.show').length
    deliverNow = true
    await worker.request('swarm.getState', { force: true })
    assert.ok(host.callsOf('notifications.show').length > countBeforeRetry)
    const savedKeys = host.data().storage['agySwarm.seenAlertKeys'] as string[]
    assert.ok(Array.isArray(savedKeys) && savedKeys.length >= 1)

    // Third refresh -> deduplicated cleanly, zero extra notifications!
    const countAfterAck = host.callsOf('notifications.show').length
    await worker.request('swarm.getState', { force: true })
    assert.equal(host.callsOf('notifications.show').length, countAfterAck)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }

  // 2. Watchdog __wm:seq: watermark preservation across >500 alerts + delivered:false + adaptSnapshotForWatchdog metadata
  const metaFix = makeFixture({ quotaOnWorker: true })
  metaFix.snapshot.members[1].stepCount = 42
  metaFix.snapshot.members[1].updatedAt = 1_764_300_123_456
  const adapted = adaptSnapshotForWatchdog(metaFix.snapshot)
  assert.ok(adapted?.members)
  assert.equal(adapted.members[1].stepCount, 42)
  assert.equal(adapted.members[1].steps, 42)
  assert.equal(adapted.members[1].updatedAt, 1_764_300_123_456)
  assert.equal(adapted.members[1].quotaExhausted, true)

  const preloadedKeys: string[] = []
  for (let i = 1; i <= 505; i += 1) {
    preloadedKeys.push(`stall:swarm-1:seq:${i}`)
  }
  const wmFake = createFakeBackend(metaFix)
  setWorkerBackend(wmFake.backend)
  let wmDeliver = false
  const wmHost = makeStandardMockHost({
    settings: { notificationsLevel: 'critical' },
    storage: { 'agySwarm.seenAlertKeys': preloadedKeys },
    results: {
      'notifications.show': () => ({ delivered: wmDeliver }),
    },
  })
  const wmWorker = await mountWorker(workerModule, { host: wmHost })
  try {
    await waitForInitialLoad(wmWorker)
    // First attempt failed (`delivered: false`) -> watermark MUST still be intact in watchdog!
    const afterFailedKeys = wmFake.backend.exportWatchdogSeenKeys()
    assert.ok(
      afterFailedKeys.some((k) => k.startsWith('__wm:seq:swarm-1:')),
      'expected __wm:seq watermark to survive delivered:false',
    )

    // Now deliver quota alert -> persisted storage keys MUST include __wm:seq: watermark AND durable steps:42 quota key!
    wmDeliver = true
    await wmWorker.request('swarm.getState', { force: true })
    const persistedKeys = wmHost.data().storage['agySwarm.seenAlertKeys'] as string[]
    assert.ok(Array.isArray(persistedKeys))
    assert.ok(
      persistedKeys.some((k) => k.startsWith('__wm:seq:swarm-1:')),
      'expected persisted storage to keep __wm:seq watermark',
    )
    assert.ok(
      persistedKeys.some((k) => k.includes('quota:swarm-1:worker-a:steps:42')),
      `expected durable steps:42 quota key, got tail: ${persistedKeys.slice(-5).join(', ')}`,
    )

    // Historical evicted stall post (seq 2 <= watermark) MUST NOT replay!
    const oldStallFix = makeFixture({ quotaOnWorker: false })
    oldStallFix.snapshot.posts.push({
      seq: 2,
      agent: 'monitor',
      text: '[stall] ancient stall',
      time: '2026-11-28 00:00:02',
      timestamp: Date.parse('2026-11-28T00:00:02Z'),
      channel: 'main',
      kind: 'stall',
      mentions: [],
      mentionsAll: false,
      channelRefs: [],
      seqRefs: [],
      isDone: false,
      isStall: true,
    })
    wmFake.setFixture(oldStallFix)
    const notifBeforeAncient = wmHost.callsOf('notifications.show').length
    await wmWorker.request('swarm.getState', { force: true })
    assert.equal(wmHost.callsOf('notifications.show').length, notifBeforeAncient)
    assert.deepEqual(wmWorker.refusals, [])
  } finally {
    await wmWorker.deactivate()
    resetWorkerBackend()
  }
})

test('P1 #7: payload byte-budget trims panels.post <= 256 KiB (hasOlderMessages:true) and swarm.getState <= 1 MiB', async () => {
  const hugeFix = makeFixture()
  const chunkText = 'M'.repeat(4000)
  hugeFix.snapshot.posts = Array.from({ length: 320 }, (_, i) => ({
    seq: i + 1,
    agent: 'worker-a',
    text: `post-${i + 1} ${chunkText}`,
    time: '2026-11-28 00:01:00',
    timestamp: Date.parse('2026-11-28T00:01:00Z'),
    channel: 'main',
    kind: null,
    mentions: [],
    mentionsAll: false,
    channelRefs: [],
    seqRefs: [],
    isDone: false,
    isStall: false,
  }))
  hugeFix.snapshot.headSeq = 320
  hugeFix.snapshot.totalMessages = 320
  hugeFix.snapshot.hasOlderMessages = false
  hugeFix.snapshot.overview = {
    goal: 'Test byte budget',
    tasks: [],
    threads: [],
    headline: 'Huge overview',
    phase: 'build',
    updatedSeq: 320,
    attention: [],
    workstreams: [],
    milestones: [],
    risks: [],
    feedbackAck: [],
    viewHtml: `<div>${'H'.repeat(50_000)}</div>`,
    rawViewJson: { blob: 'J'.repeat(120_000) },
  }

  // Raw snapshot is > 1.3 MiB
  assert.ok(Buffer.byteLength(JSON.stringify(hugeFix.snapshot), 'utf8') > 1_048_576)

  const fake = createFakeBackend(hugeFix)
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)

    const rpcState = await worker.request('swarm.getState', { force: true })
    const rpcBytes = Buffer.byteLength(JSON.stringify(rpcState), 'utf8')
    assert.ok(rpcBytes <= 1_048_576, `expected RPC state <= 1 MiB, got ${rpcBytes}`)
    assert.equal(rpcState.snapshot?.hasOlderMessages, true)

    await worker.request('swarm.selectSwarm', { swarmId: 'swarm-1' })
    const statePosts = worker.posts.filter((p) => p.event === 'swarm.stateChanged')
    assert.ok(statePosts.length >= 1)
    const latestPost = statePosts[statePosts.length - 1].payload as PanelViewState
    const postBytes = Buffer.byteLength(JSON.stringify(latestPost), 'utf8')
    assert.ok(postBytes <= 262_144, `expected panels.post <= 256 KiB, got ${postBytes}`)
    assert.equal(latestPost.snapshot?.hasOlderMessages, true)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('P3 #26: full EN/RU localization across worker RPC responses, errors, toasts, watchdog statusBar, and i18n key parity', async () => {
  // 1. Strict key parity between EN and RU translation tables
  const enKeys = Object.keys(TRANSLATIONS.en).sort()
  const ruKeys = Object.keys(TRANSLATIONS.ru).sort()
  assert.deepEqual(ruKeys, enKeys)
  for (const key of enKeys) {
    assert.ok(TRANSLATIONS.en[key].trim().length > 0, `empty EN translation for ${key}`)
    assert.ok(TRANSLATIONS.ru[key].trim().length > 0, `empty RU translation for ${key}`)
  }

  // 2. Worker RPCs with locale: 'ru' emit Cyrillic Russian messages & watchdog statusBar
  const fake = createFakeBackend(makeFixture({ workingMember: true }))
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost({ agents: [] })
  const worker = await mountWorker(workerModule, { host })
  try {
    await waitForInitialLoad(worker)
    await worker.request('swarm.getState', { force: true, locale: 'ru' })

    const bars = host.callsOf('statusBar.update') as Array<{ text?: string }>
    assert.match(bars[bars.length - 1].text ?? '', /[А-Яа-яЁё]/)

    const refusedResume = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      locale: 'ru',
    })
    assert.equal(refusedResume.ok, false)
    assert.match(refusedResume.message, /[А-Яа-яЁё]/)

    const noCoord = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-1',
      prompt: 'Привет',
      locale: 'ru',
    })
    assert.equal(noCoord.ok, false)
    assert.match(noCoord.message, /[А-Яа-яЁё]/)

    const unpromoted = await worker.request('swarm.openFile', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      path: 'src/worker/index.ts',
      locale: 'ru',
    })
    assert.equal(unpromoted.ok, false)
    assert.match(unpromoted.message ?? '', /[А-Яа-яЁё]/)

    const codexRu = await worker.request('swarm.launchCodexReview', {
      swarmId: 'swarm-1',
      locale: 'ru',
    })
    assert.equal(codexRu.ok, true)
    assert.match(codexRu.message, /[А-Яа-яЁё]/)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('agent.launch.before records local antigravity launches and never rewrites WSL/SSH/runtime', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
    await waitForInitialLoad(worker)

    // 1. Local antigravity launch: pass unchanged + record in orca.storage
    const localEvent = {
      agent: 'antigravity',
      workspaceId: 'ws-local',
      workspaceKind: 'worktree' as const,
      terminalId: 'term-local-1',
      command: 'agy',
      env: { FOO: 'bar' },
    }
    const localDecision = await worker.hooks.fire('agent.launch.before', localEvent)
    assert.equal(localDecision.kind, 'continue')
    assert.deepEqual(localDecision.event, localEvent)

    const storedAfterLocal = host.data().storage['agySwarm.trackedLaunches'] as Array<{
      terminalId: string | null
      workspaceId: string
      launchedAt: number
    }>
    assert.ok(Array.isArray(storedAfterLocal))
    assert.equal(storedAfterLocal.length, 1)
    assert.equal(storedAfterLocal[0].workspaceId, 'ws-local')
    assert.equal(storedAfterLocal[0].terminalId, 'term-local-1')
    assert.ok(storedAfterLocal[0].launchedAt > 0)

    // 2. WSL UNC, WSL $, WSL //, SSH, and runtime launches: NEVER rewritten, NEVER recorded
    const remoteWorkspaceIds = [
      'ws-wsl-unc',
      'ws-wsl-dollar',
      'ws-wsl-forward',
      'ws-ssh',
      'ws-runtime',
    ]
    for (const wsId of remoteWorkspaceIds) {
      const ev = {
        agent: 'antigravity',
        workspaceId: wsId,
        workspaceKind: 'worktree' as const,
        terminalId: `term-${wsId}`,
        command: 'agy --remote',
        env: { KEEP: wsId },
      }
      const decision = await worker.hooks.fire('agent.launch.before', ev)
      assert.equal(decision.kind, 'continue')
      assert.deepEqual(decision.event, ev)
    }

    const storedAfterRemotes = host.data().storage['agySwarm.trackedLaunches'] as Array<{
      workspaceId: string
    }>
    assert.equal(storedAfterRemotes.length, 1)
    assert.equal(storedAfterRemotes[0].workspaceId, 'ws-local')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('agent.tool.after debounces swarm tool refreshes at 150ms and pushes state + statusBar', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
    await waitForInitialLoad(worker)
    const postsBefore = worker.posts.filter((p) => p.event === 'swarm.stateChanged').length
    const statusCallsBefore = host.callsOf('statusBar.update').length

    // Non-swarm tool should NOT trigger refresh
    await worker.hooks.fire('agent.tool.after', {
      agent: 'antigravity',
      workspaceId: 'ws-local',
      terminalId: 'term-coord',
      tool: 'read_file',
      input: { path: 'README.md' },
    })
    await delay(220)
    assert.equal(
      worker.posts.filter((p) => p.event === 'swarm.stateChanged').length,
      postsBefore,
    )

    // Burst of swarm tools should debounce into a single refresh after 150ms
    for (const tool of ['swarm', 'post_message', 'read_board', 'swarm_wait']) {
      await worker.hooks.fire('agent.tool.after', {
        agent: 'antigravity',
        workspaceId: 'ws-local',
        terminalId: 'term-coord',
        tool,
        input: {},
      })
    }
    await delay(250)

    const postsAfter = worker.posts.filter((p) => p.event === 'swarm.stateChanged').length
    const statusCallsAfter = host.callsOf('statusBar.update').length
    assert.equal(postsAfter, postsBefore + 1)
    assert.equal(statusCallsAfter, statusCallsBefore + 1)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('statusBar.update and notifications.show deduplicate alerts in orca.storage and respect notificationsLevel', async () => {
  const fake = createFakeBackend(makeFixture({ quotaOnWorker: true }))
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost({ settings: { notificationsLevel: 'critical' } })
  const worker = await mountWorker(workerModule, { host })

  try {
    await waitForInitialLoad(worker)
    const statusUpdates = host.callsOf('statusBar.update') as Array<{
      id: string
      icon: string
      tone: string
      visible: boolean
    }>
    assert.ok(statusUpdates.length >= 1)
    const latestBar = statusUpdates[statusUpdates.length - 1]
    assert.equal(latestBar.id, 'agy-swarm-status')
    assert.equal(latestBar.icon, 'error')
    assert.equal(latestBar.tone, 'danger')
    assert.equal(latestBar.visible, true)

    const notifCallsFirst = host.callsOf('notifications.show').length
    assert.ok(notifCallsFirst >= 1)

    const seenKeys = host.data().storage['agySwarm.seenAlertKeys'] as string[]
    assert.ok(Array.isArray(seenKeys) && seenKeys.length >= 1)

    // Trigger another refresh with same quota snapshot -> MUST NOT emit duplicate notification
    await worker.request('swarm.getState', { force: true })
    assert.equal(host.callsOf('notifications.show').length, notifCallsFirst)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }

  // Now verify notificationsLevel === 'off' suppresses all notifications
  const fakeOff = createFakeBackend(makeFixture({ quotaOnWorker: true }))
  setWorkerBackend(fakeOff.backend)
  const hostOff = makeStandardMockHost({ settings: { notificationsLevel: 'off' } })
  const workerOff = await mountWorker(workerModule, { host: hostOff })
  try {
    await waitForInitialLoad(workerOff)
    assert.equal(hostOff.callsOf('notifications.show').length, 0)
    assert.deepEqual(workerOff.refusals, [])
  } finally {
    await workerOff.deactivate()
    resetWorkerBackend()
  }

  // Verify notificationsLevel === 'all' emits info [done] notification while 'critical' suppresses it
  const doneFixture = makeFixture({ doneAll: true })
  doneFixture.snapshot.worktreeAudit = {
    auditedAt: Date.now(),
    baseRepoPath: doneFixture.snapshot.primaryWorkspacePath,
    worktrees: [],
    collisions: [],
    unmergedMembers: [],
    safeToKillAll: true,
  }
  doneFixture.snapshot.members[1].worktree = null

  const fakeCriticalDone = createFakeBackend(doneFixture)
  setWorkerBackend(fakeCriticalDone.backend)
  const hostCritDone = makeStandardMockHost({ settings: { notificationsLevel: 'critical' } })
  const workerCritDone = await mountWorker(workerModule, { host: hostCritDone })
  try {
    await waitForInitialLoad(workerCritDone)
    assert.equal(hostCritDone.callsOf('notifications.show').length, 0)
    assert.deepEqual(workerCritDone.refusals, [])
  } finally {
    await workerCritDone.deactivate()
    resetWorkerBackend()
  }

  const fakeAllDone = createFakeBackend(doneFixture)
  setWorkerBackend(fakeAllDone.backend)
  const hostAllDone = makeStandardMockHost({ settings: { notificationsLevel: 'all' } })
  const workerAllDone = await mountWorker(workerModule, { host: hostAllDone })
  try {
    await waitForInitialLoad(workerAllDone)
    assert.equal(hostAllDone.callsOf('notifications.show').length, 1)
    assert.deepEqual(workerAllDone.refusals, [])
  } finally {
    await workerAllDone.deactivate()
    resetWorkerBackend()
  }
})

test('createLiveWorkerBackend wires SwarmStore, worktree-bridge, presets, and SwarmWatchdog cleanly', async () => {
  const live = createLiveWorkerBackend({ appDirs: [] })
  const swarms = await live.scanSwarms()
  assert.deepEqual(swarms, [])
  const prompt = live.buildPresetPrompt('mixed-large-swarm', { task: 'Ship feature' })
  assert.match(prompt, /gemini-4-neon-xhigh/)
  assert.match(prompt, /gemini-4-carbon-high/)
  const dispatch = live.buildCodexReviewDispatch()
  assert.equal(dispatch.model, 'gpt-6.2-astra')
  assert.equal(dispatch.effort, 'xhigh')
  const evalIdle = live.evaluateWatchdog(null, null)
  assert.equal(evalIdle.statusBar.id, 'agy-swarm-status')
  assert.equal(evalIdle.statusBar.tone, 'neutral')
})

test('events workspace.changed and agent.status.changed refresh state cleanly with zero refusals', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
    await waitForInitialLoad(worker)
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-local',
        branch: 'main',
        displayName: 'orca-plugin-agy',
        terminals: [{ id: 'term-coord', title: 'antigravity' }],
      },
    })
    assert.ok(worker.posts.some((p) => p.event === 'swarm.stateChanged'))

    const beforeStatusEvent = worker.posts.filter((p) => p.event === 'swarm.stateChanged').length
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-local',
      workspaceListId: 'ws-local',
      paneKey: 'pane-1',
      terminalId: 'term-coord',
      title: 'antigravity',
      state: 'waiting',
      receivedAt: Date.now(),
      sessionId: 'swarm-1',
    })
    await delay(230)
    assert.ok(
      worker.posts.filter((p) => p.event === 'swarm.stateChanged').length > beforeStatusEvent,
    )
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('all 6 manifest commands work cleanly, including cross-shell Codex review gpt-6.2-astra xhigh', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
    await waitForInitialLoad(worker)
    const refreshMsg = await worker.command('agy-swarm.openPanel')
    assert.equal(typeof refreshMsg, 'string')
    assert.match(String(refreshMsg), /refreshed/i)

    const mixedMsg = await worker.command('agy-swarm.preset.mixedSwarm')
    assert.equal(typeof mixedMsg, 'string')
    const sentTexts = host.callsOf('terminal.sendText') as Array<{
      terminalId: string
      text: string
      enter: boolean
    }>
    assert.ok(sentTexts.length >= 1)
    assert.match(sentTexts[0].text, /gemini-4-neon-xhigh/)
    assert.match(sentTexts[0].text, /gemini-4-carbon-high/)
    assert.equal(sentTexts[0].enter, false)

    await worker.command('agy-swarm.preset.codeReview')
    await worker.command('agy-swarm.preset.bugHunt')

    const codexMsg = await worker.command('agy-swarm.codexReview')
    assert.equal(typeof codexMsg, 'string')
    const createdTerms = host.callsOf('terminal.create') as Array<{
      workspaceId: string
      title?: string
      command?: string
    }>
    const codexTerm = createdTerms[createdTerms.length - 1]
    assert.ok(codexTerm?.command, 'expected terminal.create call for Codex review')
    assert.ok(codexTerm.command.startsWith('node -e "'))
    const decoded = decodeCrossShellBase64Payload<{ cmd?: string; args?: string[] }>(
      codexTerm.command,
    )
    assert.ok(decoded?.args, 'expected decoded base64 args payload')
    assert.ok(decoded.args.includes('orchestration'))
    assert.ok(decoded.args.includes('worker-start'))
    assert.ok(decoded.args.includes('gpt-6.2-astra'))
    assert.ok(decoded.args.includes('xhigh'))
    assert.ok(host.callsOf('terminal.focus').length >= 1)

    const auditMsg = await worker.command('agy-swarm.auditWorktrees')
    assert.match(String(auditMsg), /Audited 1 worktree/)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('all 13 panel RPC handlers work end-to-end with zero host refusals', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. swarm.getState
    const state = await worker.request('swarm.getState', { force: true })
    assert.equal(state.scope, 'workspace')
    assert.equal(state.selectedSwarmId, 'swarm-1')
    assert.equal(state.snapshot?.id, 'swarm-1')

    // 2. swarm.setScope
    const globalState = await worker.request('swarm.setScope', { scope: 'global' })
    assert.equal(globalState.scope, 'global')

    // 3. swarm.selectSwarm
    const selected = await worker.request('swarm.selectSwarm', { swarmId: 'swarm-1' })
    assert.equal(selected.selectedSwarmId, 'swarm-1')

    // 4. swarm.inspectMember
    const inspected = await worker.request('swarm.inspectMember', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      maxSteps: 10,
    })
    assert.equal(inspected.memberName, 'worker-a')
    assert.equal(inspected.steps.length, 1)

    // 5. swarm.sendCoordinatorPrompt (enter: false focuses terminal; enter: true does not)
    const focusBefore = host.callsOf('terminal.focus').length
    const draftRes = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-1',
      prompt: '@all status check',
      autoSend: false,
    })
    assert.equal(draftRes.ok, true)
    assert.equal(draftRes.sent, false)
    assert.equal(draftRes.status, 'inserted')
    assert.equal(draftRes.focused, true)
    assert.equal(host.callsOf('terminal.focus').length, focusBefore + 1)

    const focusBeforeAuto = host.callsOf('terminal.focus').length
    const autoRes = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-1',
      prompt: '@all ship it',
      autoSend: true,
    })
    assert.equal(autoRes.ok, true)
    assert.equal(autoRes.sent, true)
    assert.equal(autoRes.status, 'sent')
    assert.equal(autoRes.focused, false)
    assert.equal(host.callsOf('terminal.focus').length, focusBeforeAuto)

    // 6. swarm.worktreeDiff
    const diff = await worker.request('swarm.worktreeDiff', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(diff.exists, true)
    assert.equal(diff.branch, 'swarm/worker-a')
    assert.equal(diff.memberName, 'worker-a')

    // 7. swarm.worktreeTerminal
    const wtTerm = await worker.request('swarm.worktreeTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(wtTerm.ok, true)
    assert.equal(wtTerm.terminalId, 'term-created')

    // 8. swarm.worktreeLand
    const landed = await worker.request('swarm.worktreeLand', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      mode: 'cherry-pick',
    })
    assert.equal(landed.ok, true)
    assert.equal(landed.commitsLanded, 2)
    assert.equal(fake.calls.landCalls.length, 1)
    assert.equal(fake.calls.landCalls[0].mode, 'cherry-pick')

    // 9. swarm.worktreePromote
    const promoted = await worker.request('swarm.worktreePromote', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      name: 'promoted-worker-a',
      open: true,
    })
    assert.equal(promoted.ok, true)
    assert.equal(promoted.workspaceId, 'ws-promoted')
    const createCalls = host.callsOf('workspace.create') as Array<{
      projectId: string
      baseBranch?: string
      name?: string
    }>
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0].projectId, 'proj-1')
    assert.equal(createCalls[0].baseBranch, 'swarm/worker-a')

    // 10. swarm.openFile
    const openedFile = await worker.request('swarm.openFile', {
      path: 'src/worker/index.ts',
    })
    assert.equal(openedFile.ok, true)
    assert.equal(host.callsOf('editor.open').length, 1)

    // 11. swarm.launchPreset
    const presetRes = await worker.request('swarm.launchPreset', {
      presetId: 'architecture-review',
      task: 'Audit security boundaries',
      autoSend: true,
    })
    assert.equal(presetRes.ok, true)
    assert.equal(presetRes.presetId, 'architecture-review')
    assert.equal(presetRes.sent, true)
    assert.match(presetRes.prompt, /Audit security boundaries/)

    // 12. swarm.launchCodexReview
    const codexRes = await worker.request('swarm.launchCodexReview', {
      swarmId: 'swarm-1',
      extraInstructions: 'Focus on worker capabilities.',
    })
    assert.equal(codexRes.ok, true)
    assert.equal(codexRes.model, 'gpt-6.2-astra')
    assert.equal(codexRes.effort, 'xhigh')
    assert.ok(codexRes.command.length <= 4096)
    const decodedCodex = decodeCrossShellBase64Payload<{ args?: string[] }>(codexRes.command)
    assert.ok(decodedCodex?.args?.includes('gpt-6.2-astra'))

    // 13. swarm.openWorkerTerminal
    const openedTerm = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(openedTerm.ok, true)
    assert.equal(openedTerm.terminalId, 'term-resumed')

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('host schema guards prevent refusals on >4096-char prompts, openFile outside workspace, long notifications, and Unicode control/format chars in session/branch/name', async () => {
  const fixture = makeFixture({ quotaOnWorker: true })
  const longTitle = 'A'.repeat(220)
  const longBody = 'B'.repeat(1500)
  const fake = createFakeBackend(fixture)
  const baseEval = fake.backend.evaluateWatchdog.bind(fake.backend)
  fake.backend.evaluateWatchdog = (snapshot, audit, options) => {
    const res = baseEval(snapshot, audit, options)
    return {
      ...res,
      notifications: res.notifications.map((n) => ({
        ...n,
        title: longTitle,
        body: longBody,
      })),
    }
  }

  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost({ settings: { notificationsLevel: 'critical' } })
  const worker = await mountWorker(workerModule, { host })

  try {
    await waitForInitialLoad(worker)

    // 1. Notifications clamped to <=120 title and <=1000 body with zero refusals
    const notifCalls = host.callsOf('notifications.show') as Array<{ title: string; body?: string }>
    assert.ok(notifCalls.length >= 1)
    assert.equal(notifCalls[0].title.length, 120)
    assert.equal(notifCalls[0].body?.length, 1000)

    // 2. >4096-char coordinator prompt chunked safely across multiple terminal.sendText calls
    const hugePrompt = 'X'.repeat(9000)
    const sendBefore = host.callsOf('terminal.sendText').length
    const sendRes = await worker.request('swarm.sendCoordinatorPrompt', {
      swarmId: 'swarm-1',
      prompt: hugePrompt,
      autoSend: true,
    })
    assert.equal(sendRes.ok, true)
    assert.equal(sendRes.sent, true)
    const sendCalls = host.callsOf('terminal.sendText').slice(sendBefore) as Array<{
      terminalId: string
      text: string
      enter?: boolean
    }>
    assert.equal(sendCalls.length, 3)
    assert.equal(sendCalls[0].text.length, 4096)
    assert.equal(sendCalls[0].enter, false)
    assert.equal(sendCalls[1].text.length, 4096)
    assert.equal(sendCalls[1].enter, false)
    assert.equal(sendCalls[2].text.length, 9000 - 8192)
    assert.equal(sendCalls[2].enter, true)

    // 3. >4096-char preset prompt also chunked with zero refusals
    const presetSendBefore = host.callsOf('terminal.sendText').length
    const presetRes = await worker.request('swarm.launchPreset', {
      presetId: 'mixed-large-swarm',
      task: 'Y'.repeat(5000),
      autoSend: false,
    })
    assert.equal(presetRes.ok, true)
    const presetCalls = host.callsOf('terminal.sendText').slice(presetSendBefore) as Array<{
      text: string
      enter?: boolean
    }>
    assert.ok(presetCalls.length >= 2)
    assert.ok(presetCalls.every((c) => c.text.length <= 4096))

    // 4. swarm.openFile strips active workspace prefix, rejects outside/traversal/control-char paths
    const openCallsBefore = host.callsOf('editor.open').length
    const absInWs = await worker.request('swarm.openFile', {
      path: 'H:\\repositories\\my-projects\\orca-plugin-agy\\src\\worker\\index.ts',
    })
    assert.equal(absInWs.ok, true)

    const openCalls = host.callsOf('editor.open').slice(openCallsBefore) as Array<{
      workspaceId: string
      path: string
    }>
    assert.equal(openCalls.length, 1)
    assert.equal(openCalls[0].path, 'src/worker/index.ts')

    for (const badPath of [
      '/brain/swarm-1/plan.json',
      '../outside.txt',
      'C:/Windows/win.ini',
      '.',
      'src/\u200Bhidden.ts',
    ]) {
      const rejected = await worker.request('swarm.openFile', { path: badPath })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.error, 'outside_workspace')
    }
    assert.equal(host.callsOf('editor.open').length, openCallsBefore + 1)

    // 5. Invalid sessionId (dash prefix & Unicode format char) refused safely before agent.resume
    for (const badSession of ['-bad session id', 'conv-\u202Eworker']) {
      const badSessionFixture = makeFixture()
      badSessionFixture.snapshot.members[1].conversationId = badSession
      fake.setFixture(badSessionFixture)
      const badResume = await worker.request('swarm.openWorkerTerminal', {
        swarmId: 'swarm-1',
        memberName: 'worker-a',
      })
      assert.equal(badResume.ok, false)
      assert.equal(badResume.refusedReason, 'invalid_session_id')
    }
    assert.equal(host.callsOf('agent.resume').length, 0)

    // 6. Invalid branch (dash prefix & Unicode format char) refused before workspace.create; long/format-char name clamped
    for (const badBranch of ['-bad branch', 'swarm/\u200Bbranch']) {
      const badBranchFixture = makeFixture()
      if (badBranchFixture.snapshot.members[1].worktree) {
        badBranchFixture.snapshot.members[1].worktree.branch = badBranch
      }
      fake.setFixture(badBranchFixture)
      const badPromote = await worker.request('swarm.worktreePromote', {
        swarmId: 'swarm-1',
        memberName: 'worker-a',
      })
      assert.equal(badPromote.ok, false)
      assert.equal(badPromote.error, 'invalid_branch')
    }
    assert.equal(host.callsOf('workspace.create').length, 0)

    fake.setFixture(makeFixture())
    const longPromote = await worker.request('swarm.worktreePromote', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      name: `wt\n\u200B\u202E${'z'.repeat(250)}`,
    })
    assert.equal(longPromote.ok, true)
    const createCalls = host.callsOf('workspace.create') as Array<{ name?: string }>
    assert.equal(createCalls.length, 1)
    assert.ok((createCalls[0].name ?? '').length <= 200)
    assert.ok(!/\p{C}/u.test(createCalls[0].name ?? ''))

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})
