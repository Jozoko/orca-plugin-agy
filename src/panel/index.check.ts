// `orca plugin check` scenarios for the AGY Swarm Bridge panel.
import { defineCheck } from 'orca/testing'
import type { PanelViewState, SwarmSnapshotView } from '../protocol'

const now = 1795800000000

const emptyState: PanelViewState = {
  scope: 'workspace',
  workspaceId: 'ws-demo',
  workspacePath: '/repo/orca-plugin-agy',
  workspaceName: 'orca-plugin-agy',
  selectedSwarmId: null,
  swarms: [],
  snapshot: null,
  coordinatorTerminalId: null,
  settings: {
    autoSendCoordinatorPrompts: false,
    notificationsLevel: 'critical',
    includeAgyFastBootstrap: true,
    codexReviewModel: 'gpt-6.2-astra',
    codexReviewEffort: 'xhigh',
    customWorkerBootstrap: ''
  },
  refreshedAt: now
}

const activeSnapshot: SwarmSnapshotView = {
  id: 'swarm-demo-001',
  title: 'AGY Swarm Bridge v0.1',
  workspacePaths: ['/repo/orca-plugin-agy'],
  primaryWorkspacePath: '/repo/orca-plugin-agy',
  active: true,
  headSeq: 4,
  updatedAt: now,
  channels: ['main', 'reviews'],
  members: [
    {
      name: 'coordinator',
      conversationId: 'swarm-demo-001',
      role: 'coordinator',
      addedBy: null,
      model: 'gemini-4-neon-xhigh',
      appliedModel: 'gemini-4-neon-xhigh',
      workspaceMode: 'inherit',
      workspacePath: '/repo/orca-plugin-agy',
      status: 'waiting',
      lastReadSeq: 4,
      unreadCount: 0,
      postCount: 1,
      stepCount: 12,
      killed: false,
      donePosted: false,
      activity: 'Waiting on reviewers',
      worktree: null
    },
    {
      name: 'core-engine',
      conversationId: 'conv-core-002',
      role: 'worker',
      addedBy: 'coordinator',
      model: 'gemini-4-neon-xhigh',
      appliedModel: 'gemini-4-neon-xhigh',
      workspaceMode: 'share',
      workspacePath: '/tmp/worktrees/swarm-core-engine',
      status: 'working',
      lastReadSeq: 3,
      unreadCount: 1,
      postCount: 2,
      stepCount: 18,
      killed: false,
      donePosted: false,
      activity: 'Running unit tests for SwarmStore',
      worktree: {
        memberName: 'core-engine',
        workspaceMode: 'share',
        worktreePath: '/tmp/worktrees/swarm-core-engine',
        exists: true,
        branch: 'swarm/core-engine',
        headSha: 'a1b2c3d',
        dirtyCount: 1,
        untrackedCount: 0,
        aheadCount: 2,
        behindCount: 0,
        changedFiles: ['src/core/swarm-store.ts', 'src/protocol.ts'],
        unmergedRisk: true,
        collisions: ['src/protocol.ts']
      }
    },
    {
      name: 'ui-builder',
      conversationId: 'conv-ui-003',
      role: 'worker',
      addedBy: 'coordinator',
      model: 'gemini-4-carbon-high',
      appliedModel: 'gemini-4-carbon-high',
      workspaceMode: 'share',
      workspacePath: '/tmp/worktrees/swarm-ui-builder',
      status: 'waiting',
      lastReadSeq: 4,
      unreadCount: 0,
      postCount: 1,
      stepCount: 14,
      killed: false,
      donePosted: true,
      activity: 'Posted [done] for panel shell',
      quotaExhausted: false,
      worktree: {
        memberName: 'ui-builder',
        workspaceMode: 'share',
        worktreePath: '/tmp/worktrees/swarm-ui-builder',
        exists: true,
        branch: 'swarm/ui-builder',
        headSha: 'e4f5a6b',
        dirtyCount: 0,
        untrackedCount: 0,
        aheadCount: 1,
        behindCount: 0,
        changedFiles: ['src/panel/app.ts', 'src/protocol.ts'],
        unmergedRisk: true,
        collisions: ['src/protocol.ts']
      }
    },
    {
      name: 'rev-security',
      conversationId: 'conv-rev-004',
      role: 'reviewer',
      addedBy: 'core-engine',
      model: 'gemini-4-carbon-high',
      appliedModel: 'gemini-4-carbon-high',
      workspaceMode: 'inherit',
      workspacePath: '/repo/orca-plugin-agy',
      status: 'error',
      lastReadSeq: 3,
      unreadCount: 1,
      postCount: 0,
      stepCount: 6,
      killed: false,
      donePosted: false,
      activity: '429 RESOURCE_EXHAUSTED',
      lastError: '429 RESOURCE_EXHAUSTED',
      quotaExhausted: true,
      worktree: null
    }
  ],
  posts: [
    {
      seq: 1,
      agent: 'coordinator',
      text: '@all Kickoff: build AGY Swarm Bridge with disjoint ownership.',
      time: '2026-11-27 23:55:00',
      channel: 'main',
      mentions: [],
      mentionsAll: true,
      channelRefs: [],
      seqRefs: [],
      isDone: false,
      isStall: false
    },
    {
      seq: 2,
      agent: 'core-engine',
      text: 'Incremental board reader ready per #1; @rev-security please audit.',
      time: '2026-11-27 23:57:10',
      channel: 'main',
      mentions: ['rev-security'],
      mentionsAll: false,
      channelRefs: [],
      seqRefs: [1],
      isDone: false,
      isStall: false
    },
    {
      seq: 3,
      agent: 'ui-builder',
      text: '@coordinator [done] Panel shell & check scenarios landed referencing #2.',
      time: '2026-11-27 23:58:20',
      channel: 'main',
      mentions: ['coordinator'],
      mentionsAll: false,
      channelRefs: [],
      seqRefs: [2],
      isDone: true,
      isStall: false
    },
    {
      seq: 4,
      agent: 'core-engine',
      text: '@ui-builder verifying shared protocol alignment in #reviews.',
      time: '2026-11-27 23:59:05',
      channel: 'reviews',
      mentions: ['ui-builder'],
      mentionsAll: false,
      channelRefs: ['reviews'],
      seqRefs: [],
      isDone: false,
      isStall: false
    }
  ],
  edges: [
    { from: 'coordinator', to: 'core-engine', count: 1, direct: 0, viaAll: 1, lastSeq: 1 },
    { from: 'core-engine', to: 'rev-security', count: 1, direct: 1, viaAll: 0, lastSeq: 2 },
    { from: 'ui-builder', to: 'coordinator', count: 1, direct: 1, viaAll: 0, lastSeq: 3 },
    { from: 'core-engine', to: 'ui-builder', count: 1, direct: 1, viaAll: 0, lastSeq: 4 }
  ],
  attention: [
    {
      id: 'quota-rev-security',
      kind: 'quota_exhausted',
      severity: 'danger',
      title: '429 Quota exhausted on rev-security',
      detail: '429 RESOURCE_EXHAUSTED during security audit',
      memberName: 'rev-security',
      suggestedAction: 'switch_model',
      suggestedPrompt: 'Switch rev-security to an alternate model and resume audit.'
    },
    {
      id: 'unmerged-ui-builder',
      kind: 'unmerged_worktree',
      severity: 'warning',
      title: 'Unmerged worktree branch on ui-builder',
      detail: 'swarm/ui-builder (+1 ahead, clean)',
      memberName: 'ui-builder',
      suggestedAction: 'merge_worktree'
    }
  ],
  overview: {
    goal: 'Ship AGY Swarm Bridge Orca plugin with zero security issues.',
    tasks: [
      { id: 't1', title: 'Core SwarmStore & Worktree Bridge', status: 'in_progress', owner: 'core-engine' },
      { id: 't2', title: 'HTML Panel Shell', status: 'done', owner: 'ui-builder' }
    ],
    threads: [
      { id: 'th1', title: 'Core & Git', status: 'active', members: ['core-engine', 'rev-security'] },
      { id: 'th2', title: 'UI Panel', status: 'done', members: ['ui-builder'] }
    ],
    headline: 'Panel shell complete; core engine testing in progress',
    phase: 'verification',
    updatedSeq: 4,
    attention: [
      {
        id: 'na1',
        severity: 'high',
        kind: 'failure',
        title: 'rev-security hit 429 quota',
        member: 'rev-security',
        action: { type: 'member', target: 'rev-security', label: 'Inspect' }
      }
    ],
    workstreams: [
      { id: 'ws1', name: 'Core Engine', status: 'in_progress', owner: 'core-engine', progress: 80, seq: 2 },
      { id: 'ws2', name: 'Panel UI', status: 'done', owner: 'ui-builder', progress: 100, seq: 3 }
    ],
    milestones: [{ id: 'm1', title: 'Panel Shell Ready', status: 'done', seq: 3, owner: 'ui-builder' }],
    risks: [
      {
        id: 'r1',
        severity: 'high',
        title: 'File collision on src/protocol.ts',
        mitigation: 'Land ui-builder first, then rebase core-engine',
        member: 'core-engine'
      }
    ],
    feedbackAck: [],
    viewHtml: null
  },
  worktreeAudit: {
    auditedAt: now,
    baseRepoPath: '/repo/orca-plugin-agy',
    worktrees: [
      {
        memberName: 'core-engine',
        workspaceMode: 'share',
        worktreePath: '/tmp/worktrees/swarm-core-engine',
        exists: true,
        branch: 'swarm/core-engine',
        headSha: 'a1b2c3d',
        dirtyCount: 1,
        untrackedCount: 0,
        aheadCount: 2,
        behindCount: 0,
        changedFiles: ['src/core/swarm-store.ts', 'src/protocol.ts'],
        unmergedRisk: true,
        collisions: ['src/protocol.ts']
      },
      {
        memberName: 'ui-builder',
        workspaceMode: 'share',
        worktreePath: '/tmp/worktrees/swarm-ui-builder',
        exists: true,
        branch: 'swarm/ui-builder',
        headSha: 'e4f5a6b',
        dirtyCount: 0,
        untrackedCount: 0,
        aheadCount: 1,
        behindCount: 0,
        changedFiles: ['src/panel/app.ts', 'src/protocol.ts'],
        unmergedRisk: true,
        collisions: ['src/protocol.ts']
      }
    ],
    collisions: [{ filePath: 'src/protocol.ts', members: ['core-engine', 'ui-builder'] }],
    unmergedMembers: ['core-engine', 'ui-builder'],
    safeToKillAll: false
  }
}

const activeState: PanelViewState = {
  ...emptyState,
  selectedSwarmId: activeSnapshot.id,
  coordinatorTerminalId: 'term-coord-1',
  swarms: [
    {
      id: activeSnapshot.id,
      title: activeSnapshot.title,
      workspacePaths: activeSnapshot.workspacePaths,
      primaryWorkspacePath: activeSnapshot.primaryWorkspacePath,
      active: true,
      headSeq: activeSnapshot.headSeq,
      updatedAt: activeSnapshot.updatedAt,
      memberCounts: { total: 4, working: 1, waiting: 2, stopped: 0, killed: 0 },
      hasAttention: true,
      hasWorktrees: true
    }
  ],
  snapshot: activeSnapshot
}

export default defineCheck({
  empty: {
    theme: 'dark',
    requests: {
      'swarm.getState': emptyState,
      'swarm.setScope': emptyState,
      'swarm.selectSwarm': emptyState
    }
  },
  activeSwarmDark: {
    theme: 'dark',
    requests: {
      'swarm.getState': activeState,
      'swarm.setScope': activeState,
      'swarm.selectSwarm': activeState
    }
  },
  activeSwarmLight: {
    theme: 'light',
    requests: {
      'swarm.getState': activeState,
      'swarm.setScope': activeState,
      'swarm.selectSwarm': activeState
    }
  }
})
