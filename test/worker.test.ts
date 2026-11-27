import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../src/worker/index.ts'
import {
  adaptAuditForWatchdog,
  adaptSnapshotForWatchdog,
  createLiveWorkerBackend,
  isRemoteOrWslWorkspace,
  resetWorkerBackend,
  setWorkerBackend,
  type WorkerBackend,
} from '../src/worker/adapters.ts'
import { buildCodexReviewDispatch, buildSwarmPresetPrompt } from '../src/core/presets.ts'
import { SwarmWatchdog } from '../src/core/watchdog.ts'
import type {
  MemberInspectionResult,
  SwarmMemberView,
  SwarmSnapshotView,
  SwarmSummary,
  WorktreeAuditView,
  WorktreeDiffResult,
  WorktreeLandOutput,
} from '../src/protocol.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
  quotaOnWorker?: boolean
  workingMember?: boolean
  doneAll?: boolean
}): { summary: SwarmSummary; snapshot: SwarmSnapshotView } {
  const worktreePath = 'C:/tmp/agy-worktrees/swarm-worker-a'
  const worktreeStatus = {
    memberName: 'worker-a',
    workspaceMode: 'share' as const,
    worktreePath,
    exists: true,
    branch: 'swarm/worker-a',
    headSha: 'abc1234',
    fullHeadSha: 'abc1234567890',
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
    baseRepoPath: 'H:/repositories/my-projects/orca-plugin-agy',
    worktrees: [worktreeStatus],
    collisions: [],
    unmergedMembers: ['worker-a'],
    safeToKillAll: false,
  }

  const members: SwarmMemberView[] = [
    makeMember({
      name: 'coordinator',
      conversationId: 'swarm-1',
      role: 'coordinator',
      addedBy: null,
      model: 'gemini-4-neon-xhigh',
      appliedModel: 'gemini-4-neon-xhigh',
      status: options?.doneAll ? 'waiting' : 'working',
      donePosted: Boolean(options?.doneAll),
    }),
    makeMember({
      name: 'worker-a',
      conversationId: 'conv-worker-a',
      workspaceMode: 'share',
      workspacePath: worktreePath,
      status: options?.workingMember ? 'working' : 'waiting',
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
    id: 'swarm-1',
    title: 'Orca Plugin Swarm',
    workspacePaths: ['H:/repositories/my-projects/orca-plugin-agy'],
    primaryWorkspacePath: 'H:/repositories/my-projects/orca-plugin-agy',
    active: !options?.doneAll,
    headSeq: posts.length,
    updatedAt: Date.now(),
    channels: ['main'],
    members,
    posts,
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
  landResult?: WorktreeLandOutput
}): {
  backend: WorkerBackend
  calls: {
    scanCount: number
    diffPaths: string[]
    landCalls: Array<{ worktreePath: string; targetRepoPath: string; mode: string }>
    inspectCalls: string[]
  }
  setFixture: (next: { summary: SwarmSummary; snapshot: SwarmSnapshotView }) => void
} {
  let current = { summary: initial.summary, snapshot: initial.snapshot }
  const watchdog = new SwarmWatchdog({ statusBarId: 'agy-swarm-status', visibleWhenIdle: true })
  const calls = {
    scanCount: 0,
    diffPaths: [] as string[],
    landCalls: [] as Array<{ worktreePath: string; targetRepoPath: string; mode: string }>,
    inspectCalls: [] as string[],
  }

  const backend: WorkerBackend = {
    async scanSwarms() {
      calls.scanCount += 1
      return [current.summary]
    },
    async getSnapshot(swarmId) {
      if (swarmId !== current.snapshot.id) return null
      return current.snapshot
    },
    async inspectMember(opts): Promise<MemberInspectionResult | null> {
      calls.inspectCalls.push(opts.memberName)
      const member = current.snapshot.members.find((m) => m.name === opts.memberName)
      if (!member) return null
      return {
        swarmId: current.snapshot.id,
        memberName: member.name,
        conversationId: member.conversationId,
        status: member.status,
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
        recentPosts: current.snapshot.posts.filter((p) => p.agent === member.name),
        worktree: member.worktree ?? null,
      }
    },
    async auditWorktrees() {
      return (
        current.snapshot.worktreeAudit ?? {
          auditedAt: Date.now(),
          baseRepoPath: current.snapshot.primaryWorkspacePath,
          worktrees: [],
          collisions: [],
          unmergedMembers: [],
          safeToKillAll: true,
        }
      )
    },
    async getWorktreeDiff(worktreePath): Promise<WorktreeDiffResult> {
      calls.diffPaths.push(worktreePath)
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
  }

  return {
    backend,
    calls,
    setFixture(next) {
      current = next
    },
  }
}

function makeStandardMockHost(overrides?: {
  settings?: Record<string, string | boolean>
  storage?: Record<string, any>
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
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      'agent.launch': { terminalId: 'term-launched' },
      'agent.resume': { terminalId: 'term-resumed', started: true },
      'terminal.create': { terminalId: 'term-created' },
      'terminal.sendText': { accepted: true },
      'terminal.focus': { focused: true },
      'editor.open': { opened: true },
      'workspace.create': { workspaceId: 'ws-promoted', terminalId: 'term-promoted' },
    },
  })
}

test('isRemoteOrWslWorkspace accurately identifies WSL, SSH, and runtime workspaces', () => {
  assert.equal(
    isRemoteOrWslWorkspace({ path: 'H:/repositories/my-projects/orca-plugin-agy', hostId: 'local' }),
    false,
  )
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
})

test('agent.launch.before records local antigravity launches and never rewrites WSL/SSH/runtime', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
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

test('all 6 manifest commands work cleanly, including Codex review gpt-6.2-astra xhigh', async () => {
  const fake = createFakeBackend(makeFixture())
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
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
    const codexTerm = createdTerms.find((t) => t.command?.includes('orchestration'))
    assert.ok(codexTerm, 'expected terminal.create call for Codex review')
    assert.match(
      codexTerm.command ?? '',
      /orca orchestration worker-start --environment local --worktree current --agent codex --model gpt-6\.2-astra --effort xhigh --spec /,
    )
    assert.ok(host.callsOf('terminal.focus').length >= 1)

    const auditMsg = await worker.command('agy-swarm.auditWorktrees')
    assert.match(String(auditMsg), /Audited 1 worktree/)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('swarm.openWorkerTerminal refuses working members and resumes waiting members', async () => {
  const fake = createFakeBackend(makeFixture({ workingMember: true }))
  setWorkerBackend(fake.backend)
  const host = makeStandardMockHost()
  const worker = await mountWorker(workerModule, { host })

  try {
    // Working member MUST be refused safely without calling agent.resume
    const refused = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.refusedReason, 'member_working')
    assert.equal(host.callsOf('agent.resume').length, 0)

    // Switch worker-a to waiting -> agent.resume MUST be called cleanly
    fake.setFixture(makeFixture({ workingMember: false }))
    const opened = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(opened.ok, true)
    assert.equal(opened.terminalId, 'term-resumed')
    const resumeCalls = host.callsOf('agent.resume') as Array<{
      workspaceId: string
      agent: string
      sessionId: string
    }>
    assert.equal(resumeCalls.length, 1)
    assert.deepEqual(resumeCalls[0], {
      workspaceId: 'ws-local',
      agent: 'antigravity',
      sessionId: 'conv-worker-a',
    })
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
    assert.match(codexRes.command, /--agent codex --model gpt-6\.2-astra --effort xhigh/)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})

test('host schema guards prevent refusals on >4096-char prompts, openFile outside workspace, long notifications, invalid session/branch', async () => {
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

    // 4. swarm.openFile strips active workspace & worktree prefixes, rejects outside/traversal paths
    const openCallsBefore = host.callsOf('editor.open').length
    const absInWs = await worker.request('swarm.openFile', {
      path: 'H:\\repositories\\my-projects\\orca-plugin-agy\\src\\worker\\index.ts',
    })
    assert.equal(absInWs.ok, true)

    const absInWt = await worker.request('swarm.openFile', {
      path: 'C:/tmp/agy-worktrees/swarm-worker-a/./test/worker.test.ts',
      memberName: 'worker-a',
    })
    assert.equal(absInWt.ok, true)

    const openCalls = host.callsOf('editor.open').slice(openCallsBefore) as Array<{
      workspaceId: string
      path: string
    }>
    assert.equal(openCalls.length, 2)
    assert.equal(openCalls[0].path, 'src/worker/index.ts')
    assert.equal(openCalls[1].path, 'test/worker.test.ts')

    for (const badPath of [
      '/brain/swarm-1/plan.json',
      '../outside.txt',
      'C:/Windows/win.ini',
      '.',
    ]) {
      const rejected = await worker.request('swarm.openFile', { path: badPath })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.error, 'outside_workspace')
    }
    assert.equal(host.callsOf('editor.open').length, openCallsBefore + 2)

    // 5. Invalid sessionId refused safely before agent.resume
    const badSessionFixture = makeFixture()
    badSessionFixture.snapshot.members[1].conversationId = '-bad session id'
    fake.setFixture(badSessionFixture)
    const badResume = await worker.request('swarm.openWorkerTerminal', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(badResume.ok, false)
    assert.equal(badResume.refusedReason, 'invalid_session_id')
    assert.equal(host.callsOf('agent.resume').length, 0)

    // 6. Invalid branch refused safely before workspace.create; long/control-char name clamped
    const badBranchFixture = makeFixture()
    if (badBranchFixture.snapshot.members[1].worktree) {
      badBranchFixture.snapshot.members[1].worktree.branch = '-bad branch'
    }
    fake.setFixture(badBranchFixture)
    const badPromote = await worker.request('swarm.worktreePromote', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
    })
    assert.equal(badPromote.ok, false)
    assert.equal(badPromote.error, 'invalid_branch')
    assert.equal(host.callsOf('workspace.create').length, 0)

    fake.setFixture(makeFixture())
    const longPromote = await worker.request('swarm.worktreePromote', {
      swarmId: 'swarm-1',
      memberName: 'worker-a',
      name: `wt\n${'z'.repeat(250)}`,
    })
    assert.equal(longPromote.ok, true)
    const createCalls = host.callsOf('workspace.create') as Array<{ name?: string }>
    assert.equal(createCalls.length, 1)
    assert.ok((createCalls[0].name ?? '').length <= 200)
    assert.ok(!/[\x00-\x1f]/.test(createCalls[0].name ?? ''))

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    resetWorkerBackend()
  }
})
