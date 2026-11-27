import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import type { SwarmSnapshot } from '../src/core/types.ts';
import type { SwarmSnapshotView } from '../src/protocol.ts';
import {
  ARCHITECT_MODEL,
  DEFAULT_CODEX_REVIEW_EFFORT,
  DEFAULT_CODEX_REVIEW_MODEL,
  FAST_WORKER_MODEL,
  MAX_CODEX_SHELL_COMMAND_CHARS,
  PRESETS,
  buildCodexReviewDispatch,
  buildSwarmPresetPrompt,
  buildWorkerBootstrap,
  buildWorkerBrief,
  detectAgyFastCliPath,
  resolvePresetId,
  shellQuoteArg,
} from '../src/core/presets.ts';
import {
  MAX_NOTIFICATION_BODY_CHARS,
  MAX_NOTIFICATION_TITLE_CHARS,
  MAX_STATUS_BAR_TEXT_CHARS,
  MAX_STATUS_BAR_TOOLTIP_CHARS,
  SwarmWatchdog,
} from '../src/core/watchdog.ts';

describe('src/core/presets.ts', () => {
  it('detectAgyFastCliPath resolves cross-platform <home>/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs with forward slashes', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-fast-home-'));
    try {
      const missing = await detectAgyFastCliPath(tmpHome);
      assert.equal(missing, null);

      const pluginDir = path.join(
        tmpHome,
        '.gemini',
        'config',
        'plugins',
        'agy-fast',
        'dist',
      );
      await fs.mkdir(pluginDir, { recursive: true });
      const cliFile = path.join(pluginDir, 'mcp-server.mjs');
      await fs.writeFile(cliFile, '// stub mcp server\n', 'utf8');

      const detected = await detectAgyFastCliPath(tmpHome);
      assert.notEqual(detected, null);
      if (detected === null) {
        throw new Error('Expected detectAgyFastCliPath to return normalized path');
      }
      assert.equal(detected.includes('\\'), false);
      assert.ok(detected.endsWith('/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs'));
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('buildWorkerBootstrap includes agy-fast --cli, parallel ranged read_file <=200, disjoint ownership, and share commit rules', () => {
    const bootstrap = buildWorkerBootstrap({
      includeAgyFast: true,
      agyFastCliPath: 'D:\\tools\\.gemini\\config\\plugins\\agy-fast\\dist\\mcp-server.mjs',
      workspaceMode: 'share',
      customRules: 'Run node --test before reporting.',
    });

    assert.match(bootstrap, /D:\/tools\/\.gemini\/config\/plugins\/agy-fast\/dist\/mcp-server\.mjs/);
    assert.match(bootstrap, /--cli/);
    assert.match(bootstrap, /read_file/);
    assert.match(bootstrap, /<=200/);
    assert.match(bootstrap, /disjoint file ownership/i);
    assert.match(bootstrap, /share/);
    assert.match(bootstrap, /\[done\]/);
    assert.match(bootstrap, /Run node --test before reporting\./);

    const withoutFast = buildWorkerBootstrap({
      includeAgyFast: false,
      workspaceMode: 'inherit',
    });
    assert.doesNotMatch(withoutFast, /mcp-server\.mjs/);
    assert.match(withoutFast, /NEVER run `git checkout`/);
  });

  it('PRESETS and buildSwarmPresetPrompt mix gemini-4-neon-xhigh + gemini-4-carbon-high and embed bootstrap + Codex review', () => {
    assert.equal(resolvePresetId('agy-swarm.preset.mixedSwarm'), 'mixed-large-swarm');
    assert.equal(resolvePresetId('agy-swarm.preset.codeReview'), 'architecture-review');
    assert.equal(resolvePresetId('agy-swarm.preset.bugHunt'), 'bug-hunt');

    assert.equal(PRESETS['mixed-large-swarm'].architectModel, 'gemini-4-neon-xhigh');
    assert.equal(PRESETS['mixed-large-swarm'].workerModel, 'gemini-4-carbon-high');

    const mixedPrompt = buildSwarmPresetPrompt('mixed-large-swarm', {
      task: 'Build streaming parser and UI inspector',
      agyFastCliPath: '/opt/home/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs',
    });
    assert.match(mixedPrompt, /^\/swarm /);
    assert.match(mixedPrompt, /gemini-4-neon-xhigh/);
    assert.match(mixedPrompt, /gemini-4-carbon-high/);
    assert.match(mixedPrompt, /1 verifier per 2-3 authors/);
    assert.match(mixedPrompt, /monitor/);
    assert.match(mixedPrompt, /gpt-6\.2-astra/);
    assert.match(mixedPrompt, /xhigh/);
    assert.match(mixedPrompt, /<=200/);

    const archPrompt = buildSwarmPresetPrompt('architecture-review', 'Audit plugin security');
    assert.match(archPrompt, /security/);
    assert.match(archPrompt, /performance/);
    assert.match(archPrompt, /correctness/);
    assert.match(archPrompt, /orca-api-compliance/);
    assert.match(archPrompt, /synthesizer/);
    assert.match(archPrompt, /gemini-4-neon-xhigh/);
    assert.match(archPrompt, /gemini-4-carbon-high/);

    const bugPrompt = buildSwarmPresetPrompt({
      presetId: 'bug-hunt',
      task: 'Fix intermittent race on file truncation',
    });
    assert.match(bugPrompt, /hypothesis-1/);
    assert.match(bugPrompt, /reproducer/);
    assert.match(bugPrompt, /fixer/);
    assert.match(bugPrompt, /verifier/);
    assert.match(bugPrompt, new RegExp(ARCHITECT_MODEL));
    assert.match(bugPrompt, new RegExp(FAST_WORKER_MODEL));
  });

  it('buildWorkerBrief generates strict owned-file worker brief with reviewer handoff', () => {
    const brief = buildWorkerBrief({
      name: 'core-slice',
      goal: 'Implement incremental log reader',
      ownedPaths: ['src\\core\\reader.ts', 'test\\reader.test.ts'],
      model: ARCHITECT_MODEL,
      workspaceMode: 'share',
      reviewer: 'rev-core',
      verifyCommand: 'node --experimental-strip-types --test test/reader.test.ts',
    });

    assert.match(brief, /@core-slice/);
    assert.match(brief, /gemini-4-neon-xhigh/);
    assert.match(brief, /`src\/core\/reader\.ts`/);
    assert.match(brief, /`test\/reader\.test\.ts`/);
    assert.match(brief, /@rev-core/);
    assert.match(brief, /\[done\]/);
  });

  it('buildCodexReviewDispatch defaults to gpt-6.2-astra + xhigh, uses cross-shell base64 node -e launcher, and stays <= 3900 chars', async () => {
    const dispatch = buildCodexReviewDispatch({
      swarmTitle: `Swarm 'Alpha' \u2018Typo\u2019 $(whoami) \`rm -rf /\` %PATH%`,
      branch: 'feat/mixed-swarm',
      changedFiles: ['src\\core\\presets.ts', 'src/core/watchdog.ts'],
      extraInstructions: `Check "quotes" & 'apostrophes' \u2019unicode\u2018\nand multiline specs 🚀!`,
    });

    assert.equal(dispatch.agent, 'codex');
    assert.equal(dispatch.model, DEFAULT_CODEX_REVIEW_MODEL);
    assert.equal(dispatch.effort, DEFAULT_CODEX_REVIEW_EFFORT);
    assert.deepEqual(dispatch.orcaCliArgs.slice(0, 12), [
      'orchestration',
      'worker-start',
      '--environment',
      'local',
      '--worktree',
      'current',
      '--agent',
      'codex',
      '--model',
      'gpt-6.2-astra',
      '--effort',
      'xhigh',
    ]);
    assert.equal(dispatch.orcaCliArgs[12], '--spec');
    assert.equal(dispatch.spec.includes('\n'), true);
    assert.match(dispatch.spec, /src\/core\/presets\.ts/);
    assert.ok(dispatch.shellCommand.length <= MAX_CODEX_SHELL_COMMAND_CHARS);

    // Must be shell-agnostic `node -e "<ASCII only>"` with zero spaces or shell expansion chars (`$`, `` ` ``, `\`, `!`, `%`, `>`, `<`)
    assert.ok(dispatch.shellCommand.startsWith('node -e "'));
    assert.ok(dispatch.shellCommand.endsWith('"'));
    const innerScript = dispatch.shellCommand.slice('node -e "'.length, -1);
    assert.equal(/["$`\\!%&|<>^\s]/.test(innerScript), false);
    assert.equal(/^[\x21-\x7e]+$/.test(innerScript), true);

    // Extract base64 payload and verify exact JSON `{ args }` round-trip equality with orcaCliArgs
    const b64Match = /Buffer\.from\('([A-Za-z0-9+/=]+)','base64'\)/.exec(innerScript);
    assert.ok(b64Match, 'Expected pure base64 payload inside Buffer.from(...)');
    const decoded = JSON.parse(Buffer.from(b64Match![1], 'base64').toString('utf8')) as {
      args: string[];
    };
    assert.deepEqual(decoded.args, dispatch.orcaCliArgs);

    // Oversized file list (60 x 120-char paths) + huge extra instructions -> STILL <= 3900 chars (< Orca's 4096 limit)
    const manyLongFiles = Array.from(
      { length: 60 },
      (_, i) => `packages/service-${i}/${'nested-dir/'.repeat(8)}file-${i}.ts`,
    );
    const bounded = buildCodexReviewDispatch({
      swarmTitle: 'Massive Swarm '.repeat(30),
      branch: 'feature/very-long-branch-name-'.repeat(10),
      changedFiles: manyLongFiles,
      extraInstructions: `Проверь каждую строку 🚀\n`.repeat(300),
      locale: 'ru',
    });
    assert.ok(
      bounded.shellCommand.length <= MAX_CODEX_SHELL_COMMAND_CHARS,
      `Expected <= ${MAX_CODEX_SHELL_COMMAND_CHARS}, got ${bounded.shellCommand.length}`,
    );
    const boundedB64 = /Buffer\.from\('([A-Za-z0-9+/=]+)','base64'\)/.exec(bounded.shellCommand);
    assert.ok(boundedB64);
    const boundedDecoded = JSON.parse(Buffer.from(boundedB64![1], 'base64').toString('utf8')) as {
      args: string[];
    };
    assert.deepEqual(boundedDecoded.args, bounded.orcaCliArgs);

    // PowerShell shellQuoteArg escapes both ASCII apostrophes and Unicode typographic single quotes
    const psQuoted = shellQuoteArg(`a'b\u2018c\u2019d`, 'powershell');
    assert.equal(psQuoted, `'a''b\u2018\u2018c\u2019\u2019d'`);

    // Real cross-shell execution round-trip check using the exact `node -e "..."` pattern (cmd.exe, pwsh, and bash/sh)
    const probeScript = `(function(p){process.stdout.write(JSON.stringify(p.args))})(JSON.parse(Buffer.from('${b64Match![1]}','base64').toString('utf8')))`;
    const exactCommand = `node -e "${probeScript}"`;
    const pathSep = process.platform === 'win32' ? ';' : ':';
    const envWithNode = {
      ...process.env,
      PATH: `${path.dirname(process.execPath)}${pathSep}${process.env.PATH ?? ''}`,
    };

    if (process.platform === 'win32') {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-shell-roundtrip-'));
      try {
        const batPath = path.join(tmpDir, 'probe.cmd');
        await fs.writeFile(batPath, `@echo off\r\n${exactCommand}\r\n`, 'utf8');
        const cmdRes = await execFileAsync('cmd.exe', ['/d', '/c', batPath], {
          env: envWithNode,
          windowsHide: true,
        });
        assert.deepEqual(JSON.parse(cmdRes.stdout), dispatch.orcaCliArgs);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }

      try {
        const pwshRes = await execFileAsync(
          'pwsh',
          ['-NoProfile', '-NonInteractive', '-Command', exactCommand],
          { env: envWithNode, windowsHide: true },
        );
        assert.deepEqual(JSON.parse(pwshRes.stdout), dispatch.orcaCliArgs);
      } catch (err) {
        if ((err as { code?: string }).code !== 'ENOENT') {
          throw err;
        }
      }

      try {
        const bashRes = await execFileAsync('bash', ['-c', exactCommand], {
          env: envWithNode,
          windowsHide: true,
        });
        assert.deepEqual(JSON.parse(bashRes.stdout), dispatch.orcaCliArgs);
      } catch (err) {
        if ((err as { code?: string }).code !== 'ENOENT') {
          throw err;
        }
      }
    } else {
      const shRes = await execFileAsync('/bin/sh', ['-c', exactCommand], {
        env: envWithNode,
      });
      assert.deepEqual(JSON.parse(shRes.stdout), dispatch.orcaCliArgs);
    }
  });
});

describe('src/core/watchdog.ts (SwarmWatchdog)', () => {
  it('transitions statusBar across neutral -> accent -> warning -> danger -> success', () => {
    const watchdog = new SwarmWatchdog();

    // 1. Idle (null snapshot) -> neutral
    const idleEval = watchdog.evaluate(null);
    assert.equal(idleEval.statusBar.tone, 'neutral');
    assert.equal(idleEval.statusBar.icon, 'activity');
    assert.equal(idleEval.notifications.length, 0);

    // 2. Active working swarm -> accent
    const workingEval = watchdog.evaluate({
      swarmId: 'sw-1',
      title: 'Build Plugin',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'author-a', status: 'working' },
        { name: 'author-b', status: 'waiting' },
      ],
    });
    assert.equal(workingEval.statusBar.tone, 'accent');
    assert.equal(workingEval.statusBar.icon, 'activity');
    assert.match(workingEval.statusBar.text, /1 working/);

    // 3. Stall -> warning
    const stalledEval = watchdog.evaluate({
      swarmId: 'sw-1',
      title: 'Build Plugin',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'author-a', status: 'waiting' },
      ],
      messages: [{ seq: 9, agent: 'monitor', text: '@coordinator [stall] nobody working' }],
    });
    assert.equal(stalledEval.statusBar.tone, 'warning');
    assert.equal(stalledEval.statusBar.icon, 'warning');

    // 4. 429 Quota -> danger (overrides warning)
    const quotaEval = watchdog.evaluate({
      swarmId: 'sw-1',
      title: 'Build Plugin',
      members: [
        {
          name: 'author-a',
          status: 'waiting',
          model: 'gemini-4-neon-xhigh',
          failure: { kind: 'quota', code: 429, message: '429 RESOURCE_EXHAUSTED' },
        },
      ],
    });
    assert.equal(quotaEval.statusBar.tone, 'danger');
    assert.equal(quotaEval.statusBar.icon, 'error');

    // 5. Completed cleanly -> success
    const doneEval = watchdog.evaluate({
      swarmId: 'sw-1',
      title: 'Build Plugin',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'author-a', status: 'waiting', donePosted: true },
      ],
      messages: [{ seq: 15, agent: 'coordinator', text: '[done] All slices merged and verified' }],
    });
    assert.equal(doneEval.statusBar.tone, 'success');
    assert.equal(doneEval.statusBar.icon, 'check');
  });

  it('emits and deduplicates 429 quota, [stall], Narrator high-severity decision/failure, unmerged share on [done], and swarm [done] across storage round-trips', () => {
    const watchdog = new SwarmWatchdog();

    const snapshot = {
      swarmId: 'sw-dedup',
      title: 'Core Refactor',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        {
          name: 'worker-quota',
          status: 'waiting',
          workspaceMode: 'share',
          failure: { kind: 'quota', message: 'HTTP 429 RESOURCE_EXHAUSTED' },
        },
        {
          name: 'worker-share',
          status: 'waiting',
          workspaceMode: 'share',
          donePosted: true,
        },
      ],
      messages: [
        { seq: 11, agent: 'worker-share', text: '@coordinator [done] finished slice' },
        { seq: 12, agent: 'monitor', text: '@coordinator [stall] worker-quota stopped responding' },
      ],
      narrator: {
        view: {
          phase: 'executing',
          attention: [
            {
              id: 'dec-1',
              kind: 'decision',
              severity: 'high',
              title: 'Approve schema migration v2',
            },
            {
              id: 'note-low',
              kind: 'decision',
              severity: 'low',
              title: 'Minor naming preference (should not alert)',
            },
            {
              id: 'fail-1',
              kind: 'failure',
              severity: 'critical',
              title: 'IPC handshake failed in sandbox',
            },
          ],
        },
      },
    };

    const audit = {
      unmergedMembers: ['worker-share'],
      worktrees: {
        'worker-share': {
          exists: true,
          branch: 'swarm/worker-share',
          aheadCount: 2,
          dirtyCount: 0,
          unmergedRisk: true,
        },
      },
    };

    const first = watchdog.evaluate(snapshot, audit);
    const kinds = first.notifications.map((n) => n.kind);
    assert.deepEqual(kinds, [
      'quota',
      'stall',
      'narrator-attention',
      'narrator-attention',
      'unmerged-share',
    ]);

    // Second evaluation of identical state emits zero duplicate notifications
    const second = watchdog.evaluate(snapshot, audit);
    assert.equal(second.notifications.length, 0);

    // Export seen keys and restore into a brand new SwarmWatchdog instance (simulating orca.storage)
    const persistedKeys = watchdog.exportSeenKeys();
    assert.equal(persistedKeys.length, 5);

    const restoredWatchdog = new SwarmWatchdog();
    restoredWatchdog.loadSeenKeys(persistedKeys);

    const afterRestore = restoredWatchdog.evaluate(snapshot, audit);
    assert.equal(afterRestore.notifications.length, 0);

    // Once swarm finishes cleanly, only the new `swarm-done` notification is emitted
    const completedSnapshot = {
      swarmId: 'sw-dedup',
      title: 'Core Refactor',
      completed: true,
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'worker-share', status: 'waiting', workspaceMode: 'share', donePosted: true },
      ],
      messages: [{ seq: 20, agent: 'coordinator', text: '[done] Integrated cleanly' }],
    };

    const finalEval = restoredWatchdog.evaluate(completedSnapshot, {
      unmergedMembers: [],
      safeToKillAll: true,
    });
    assert.equal(finalEval.statusBar.tone, 'success');
    assert.deepEqual(
      finalEval.notifications.map((n) => n.kind),
      ['swarm-done'],
    );

    // Re-evaluating completed snapshot does not re-emit `swarm-done`
    assert.equal(restoredWatchdog.evaluate(completedSnapshot).notifications.length, 0);
  });

  it('evaluates protocol SwarmSnapshotView shapes directly (quotaExhausted, overview.attention, embedded worktreeAudit)', () => {
    const watchdog = new SwarmWatchdog();
    const viewSnapshot: SwarmSnapshotView = {
      id: 'sw-proto-1',
      title: 'Protocol Compatibility Test',
      workspacePaths: ['/repo'],
      primaryWorkspacePath: '/repo',
      active: true,
      headSeq: 7,
      updatedAt: 1700000000000,
      channels: ['main'],
      members: [
        {
          name: 'coordinator',
          conversationId: 'c-0',
          role: 'coordinator',
          addedBy: null,
          model: ARCHITECT_MODEL,
          workspaceMode: 'inherit',
          workspacePath: '/repo',
          status: 'waiting',
          lastReadSeq: 7,
          unreadCount: 0,
          postCount: 2,
          stepCount: 5,
          killed: false,
          donePosted: false,
          quotaExhausted: false,
        },
        {
          name: 'slice-1',
          conversationId: 'c-1',
          role: 'worker',
          addedBy: 'coordinator',
          model: FAST_WORKER_MODEL,
          workspaceMode: 'share',
          workspacePath: '/wt/slice-1',
          status: 'waiting',
          lastReadSeq: 7,
          unreadCount: 0,
          postCount: 1,
          stepCount: 12,
          killed: false,
          donePosted: true,
          quotaExhausted: true,
          lastError: '429 RESOURCE_EXHAUSTED',
        },
      ],
      posts: [
        {
          seq: 7,
          agent: 'slice-1',
          text: '@coordinator [done] committed branch',
          time: '00:01:00',
          channel: 'main',
          mentions: ['coordinator'],
          mentionsAll: false,
          channelRefs: [],
          seqRefs: [],
          isDone: true,
          isStall: false,
        },
      ],
      edges: [],
      attention: [],
      overview: {
        goal: 'Ship plugin',
        tasks: [],
        threads: [],
        headline: 'Awaiting merge',
        phase: 'review',
        updatedSeq: 7,
        attention: [
          {
            id: 'att-dec',
            severity: 'high',
            kind: 'decision',
            title: 'Confirm merge order',
          },
        ],
        workstreams: [],
        milestones: [],
        risks: [],
        feedbackAck: [],
        viewHtml: null,
      },
      worktreeAudit: {
        auditedAt: 1700000000000,
        baseRepoPath: '/repo',
        worktrees: [
          {
            memberName: 'slice-1',
            workspaceMode: 'share',
            worktreePath: '/wt/slice-1',
            exists: true,
            branch: 'swarm/slice-1',
            headSha: 'abc1234',
            dirtyCount: 0,
            untrackedCount: 0,
            aheadCount: 1,
            behindCount: 0,
            changedFiles: ['src/a.ts'],
            unmergedRisk: true,
            collisions: [],
          },
        ],
        collisions: [],
        unmergedMembers: ['slice-1'],
        safeToKillAll: false,
      },
    };

    const result = watchdog.evaluate(viewSnapshot);
    assert.equal(result.statusBar.tone, 'danger');
    assert.deepEqual(
      result.notifications.map((n) => n.kind),
      ['quota', 'narrator-attention', 'unmerged-share'],
    );
  });

  it('evaluates core SwarmSnapshot (summary.id/title, hasDoneMarker/hasStallMarker) directly', () => {
    const watchdog = new SwarmWatchdog();
    const coreSnapshot: SwarmSnapshot = {
      summary: {
        id: 'conv-core-99',
        swarmDir: '/tmp/swarm',
        appDir: '/tmp/app',
        coordinatorConversationId: 'conv-core-99',
        title: 'Core Store Native Snapshot',
        workspacePaths: ['/repo'],
        updatedAt: '2026-11-28T00:00:00Z',
        updatedAtMs: 1700000000000,
        headSeq: 4,
        active: false,
        counts: {
          total: 2,
          alive: 2,
          working: 0,
          waiting: 2,
          stopped: 0,
          killed: 0,
          done: 1,
          failed: 0,
        },
        hasAttention: false,
        highestAttentionSeverity: null,
        remote: null,
      },
      members: [
        {
          name: 'coordinator',
          conversationId: 'conv-core-99',
          role: 'coordinator',
          addedBy: null,
          parent: null,
          children: ['worker-1'],
          model: ARCHITECT_MODEL,
          desiredModel: null,
          appliedModel: ARCHITECT_MODEL,
          workspaceMode: 'inherit',
          workspacePath: '/repo',
          rawWorkspacePath: '/repo',
          phase: 'WAITING',
          desiredState: null,
          wakeMode: null,
          waitSince: 4,
          lastReadSeq: 4,
          lastNudgedSeq: 4,
          killed: false,
          channels: ['main'],
          status: 'waiting',
          statusConfidence: 'confirmed',
          canResumeSafely: true,
          steps: 6,
          postCount: 2,
          unreadCount: 0,
          lastPostSeq: 4,
          lastPostTime: '00:02:00',
          activity: null,
          donePosted: true,
          failure: null,
          transcriptMtimeMs: 1700000000000,
          lastStepAt: '2026-11-28T00:00:00Z',
        },
        {
          name: 'worker-1',
          conversationId: 'conv-w-1',
          role: 'worker',
          addedBy: 'coordinator',
          parent: 'coordinator',
          children: [],
          model: FAST_WORKER_MODEL,
          desiredModel: null,
          appliedModel: FAST_WORKER_MODEL,
          workspaceMode: 'inherit',
          workspacePath: '/repo',
          rawWorkspacePath: '/repo',
          phase: 'WAITING',
          desiredState: null,
          wakeMode: null,
          waitSince: 3,
          lastReadSeq: 3,
          lastNudgedSeq: 3,
          killed: false,
          channels: ['main'],
          status: 'waiting',
          statusConfidence: 'confirmed',
          canResumeSafely: true,
          steps: 4,
          postCount: 1,
          unreadCount: 0,
          lastPostSeq: 3,
          lastPostTime: '00:01:30',
          activity: null,
          donePosted: true,
          failure: null,
          transcriptMtimeMs: 1700000000000,
          lastStepAt: '2026-11-28T00:00:00Z',
        },
      ],
      memberOrder: ['coordinator', 'worker-1'],
      hierarchyRoots: ['coordinator'],
      boardHeadSeq: 4,
      posts: [
        {
          seq: 4,
          agent: 'coordinator',
          text: '[done] Shipped!',
          time: '00:02:00',
          channel: 'main',
          mentions: [],
          mentionsAll: false,
          mentionedChannels: [],
          hasDoneMarker: true,
          hasStallMarker: false,
          citedSeqs: [],
        },
      ],
      totalPosts: 1,
      totalMessages: 1,
      hasOlderMessages: false,
      channels: ['main'],
      mentionEdges: [],
      plan: null,
      narrator: {
        view: null,
        html: null,
        htmlTruncated: false,
        sourceDir: null,
        narratorMember: null,
        parseError: null,
      },
      systemAttention: [],
      scannedAt: '2026-11-28T00:00:00Z',
    };

    const evalRes = watchdog.evaluate(coreSnapshot);
    assert.equal(evalRes.statusBar.tone, 'success');
    assert.match(evalRes.statusBar.tooltip, /Core Store Native Snapshot/);
    assert.equal(evalRes.notifications.length, 1);
    assert.equal(evalRes.notifications[0]?.key, 'swarm-done:conv-core-99');
  });

  it('ignores brief posts, mid-sentence prose mentions, killed-member failures, all-killed workers without [done], and duplicate narrator aliases', () => {
    const watchdog = new SwarmWatchdog();

    // 1) Briefs & prose mentions of [done], [stall], [quota], 429, and explicit isDone/isStall: false
    const proseAndBriefEval = watchdog.evaluate({
      swarmId: 'sw-edge-1',
      title: 'Edge Guard',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'worker-live', role: 'worker', status: 'working' },
        {
          name: 'worker-killed',
          role: 'worker',
          status: 'killed',
          killed: true,
          quotaExhausted: true,
          failure: { kind: 'quota', code: 429, message: '429 RESOURCE_EXHAUSTED' },
          lastError: 'Old error before kill',
        },
      ],
      messages: [
        {
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          text: '@worker-live Post [done] when ready; detect 429, [stall], and [quota] alerts!',
        },
        {
          seq: 2,
          agent: 'worker-live',
          text: 'Implemented 429 rate-limit parser and [stall] / [done] / [quota] regex tests.',
          isDone: false,
          isStall: false,
        },
        {
          seq: 3,
          agent: 'coordinator',
          text: 'Reminder: wait until all reviewers post [done] before merging.',
        },
      ],
    });

    assert.equal(proseAndBriefEval.statusBar.tone, 'accent');
    assert.equal(proseAndBriefEval.notifications.length, 0);

    // 2) Anchored `[quota]` board warning DOES alert
    const anchoredQuotaEval = watchdog.evaluate({
      swarmId: 'sw-edge-quota',
      title: 'Anchored Quota',
      members: [{ name: 'worker-live', role: 'worker', status: 'waiting' }],
      messages: [{ seq: 5, agent: 'worker-live', text: '@coordinator [quota] low quota warning' }],
    });
    assert.equal(anchoredQuotaEval.statusBar.tone, 'danger');
    assert.deepEqual(
      anchoredQuotaEval.notifications.map((n) => n.kind),
      ['quota'],
    );

    // 3) All task workers killed with zero `[done]` posts must NOT mark swarm completed
    const allKilledEval = watchdog.evaluate({
      swarmId: 'sw-all-killed',
      title: 'Aborted Swarm',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'worker-a', role: 'worker', status: 'killed', killed: true, donePosted: false },
        { name: 'worker-b', role: 'worker', status: 'killed', killed: true, donePosted: false },
      ],
      messages: [],
    });
    assert.notEqual(allKilledEval.statusBar.tone, 'success');
    assert.equal(allKilledEval.statusBar.tone, 'neutral');
    assert.equal(allKilledEval.notifications.length, 0);

    // 4) Both narrator.view.attention and overview.attention populated -> no double-counting
    const dualNarratorWatchdog = new SwarmWatchdog();
    const sharedAttention = [
      { id: 'fail-dup', kind: 'failure', severity: 'high', title: 'Sandbox timeout' },
    ];
    const dualNarratorEval = dualNarratorWatchdog.evaluate({
      swarmId: 'sw-dual-narrator',
      title: 'Narrator Alias Dedup',
      members: [{ name: 'worker-1', role: 'worker', status: 'working' }],
      narrator: { view: { phase: 'active', attention: sharedAttention } },
      overview: { view: { phase: 'active', attention: sharedAttention }, attention: sharedAttention },
    });
    assert.equal(dualNarratorEval.statusBar.tone, 'danger');
    assert.equal(dualNarratorEval.statusBar.text, 'Swarm: error (1)');
    assert.equal(dualNarratorEval.notifications.length, 1);
  });

  it('P2 #15, P2 #17 & P3 #26: clamps statusBar/notification limits, tracks stall/quota episode transitions & recurrence, supports markDelivered ack, watermark eviction, collision policy, and RU locale', () => {
    // 1. Orca schema limits: statusBar.text <= 64, statusBar.tooltip <= 256, notification title <= 120, body <= 1000
    const clampWatchdog = new SwarmWatchdog();
    const hugeTitle = `Сверхдлинное название роя 🚀 ${'X'.repeat(400)}`;
    const clampedEval = clampWatchdog.evaluate(
      {
        swarmId: 'antigravity-cli:sw-clamp',
        title: hugeTitle,
        members: [
          {
            name: 'worker-alpha',
            status: 'waiting',
            failure: { kind: 'quota', code: 429, stepIndex: 1, message: '429 '.repeat(400) },
          },
        ],
      },
      {
        collisions: [
          {
            filePath: `src/${'very-long-segment/'.repeat(20)}file.ts`,
            members: ['worker-alpha', 'worker-beta'],
          },
        ],
      },
      { locale: 'ru' },
    );
    assert.ok(clampedEval.statusBar.text.length <= MAX_STATUS_BAR_TEXT_CHARS);
    assert.ok(clampedEval.statusBar.tooltip.length <= MAX_STATUS_BAR_TOOLTIP_CHARS);
    assert.match(clampedEval.statusBar.text, /Рой: квота 429/);
    assert.match(clampedEval.statusBar.tooltip, /в работе/);
    assert.equal(clampedEval.notifications.length, 2); // quota + file-collision
    for (const note of clampedEval.notifications) {
      assert.ok(note.title.length <= MAX_NOTIFICATION_TITLE_CHARS);
      assert.ok(note.body.length <= MAX_NOTIFICATION_BODY_CHARS);
    }
    assert.match(clampedEval.notifications[1].title, /коллизия файла/);

    // 2. Stall -> progress -> stall episode transitions (historical [stall] must NOT re-assert after progress)
    const episodeWatchdog = new SwarmWatchdog();
    const stall1 = episodeWatchdog.evaluate({
      swarmId: 'sw-ep',
      title: 'Episode Test',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'worker-a', status: 'waiting' },
      ],
      messages: [{ seq: 5, agent: 'monitor', text: '@coordinator [stall] nobody active' }],
    });
    assert.equal(stall1.statusBar.tone, 'warning');
    assert.equal(stall1.notifications.length, 1);
    assert.equal(stall1.notifications[0].key, 'stall:sw-ep:seq:5');

    // Progress arrives at seq 6 -> historical stall at seq 5 is resolved!
    const resumed = episodeWatchdog.evaluate({
      swarmId: 'sw-ep',
      title: 'Episode Test',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'worker-a', status: 'working' },
      ],
      messages: [
        { seq: 5, agent: 'monitor', text: '@coordinator [stall] nobody active' },
        { seq: 6, agent: 'worker-a', text: '@coordinator back in action' },
      ],
    });
    assert.equal(resumed.statusBar.tone, 'accent');
    assert.equal(resumed.notifications.length, 0);

    // New stall arrives at seq 10 -> fresh alert fires!
    const stall2 = episodeWatchdog.evaluate({
      swarmId: 'sw-ep',
      title: 'Episode Test',
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting' },
        { name: 'worker-a', status: 'waiting' },
      ],
      messages: [
        { seq: 5, agent: 'monitor', text: '@coordinator [stall] nobody active' },
        { seq: 6, agent: 'worker-a', text: '@coordinator back in action' },
        { seq: 10, agent: 'monitor', text: '@coordinator [stall] stalled again' },
      ],
    });
    assert.equal(stall2.statusBar.tone, 'warning');
    assert.equal(stall2.notifications.length, 1);
    assert.equal(stall2.notifications[0].key, 'stall:sw-ep:seq:10');

    // 3. Quota recovery & genuine recurrence (both with stepIndex and without stepIndex, plus board [quota])
    const quotaWatchdog = new SwarmWatchdog();
    const q1 = quotaWatchdog.evaluate({
      swarmId: 'sw-q',
      title: 'Quota Recurrence',
      members: [
        {
          name: 'worker-a',
          status: 'waiting',
          failure: { kind: 'quota', code: 429, stepIndex: 3, message: '429 limit' },
        },
      ],
    });
    assert.equal(q1.statusBar.tone, 'danger');
    assert.equal(q1.notifications.length, 1);

    // Recovery -> clears danger
    const qRecovered = quotaWatchdog.evaluate({
      swarmId: 'sw-q',
      title: 'Quota Recurrence',
      members: [{ name: 'worker-a', status: 'working', failure: null }],
    });
    assert.equal(qRecovered.statusBar.tone, 'accent');
    assert.equal(qRecovered.notifications.length, 0);

    // Genuine recurrence at new stepIndex -> MUST alert again!
    const q2 = quotaWatchdog.evaluate({
      swarmId: 'sw-q',
      title: 'Quota Recurrence',
      members: [
        {
          name: 'worker-a',
          status: 'waiting',
          failure: { kind: 'quota', code: 429, stepIndex: 9, message: '429 limit again' },
        },
      ],
    });
    assert.equal(q2.statusBar.tone, 'danger');
    assert.equal(q2.notifications.length, 1);
    assert.notEqual(q2.notifications[0].key, q1.notifications[0].key);

    // Board [quota] resolved by later progress post does NOT stay in danger
    const boardQuotaResolved = quotaWatchdog.evaluate({
      swarmId: 'sw-bq',
      title: 'Board Quota',
      members: [{ name: 'worker-b', status: 'waiting' }],
      messages: [
        { seq: 4, agent: 'worker-b', text: '@coordinator [quota] low quota' },
        { seq: 5, agent: 'worker-b', text: '@coordinator switched model and resumed' },
      ],
    });
    assert.equal(boardQuotaResolved.statusBar.tone, 'neutral');
    assert.equal(boardQuotaResolved.notifications.length, 0);

    // 4. Ack-after-delivery (`autoCommitSeen: false` + `markDelivered`)
    const ackWatchdog = new SwarmWatchdog({ autoCommitSeen: false });
    const ackSnap = {
      swarmId: 'sw-ack',
      title: 'Ack Test',
      members: [{ name: 'w1', status: 'waiting' }],
      messages: [{ seq: 2, agent: 'monitor', text: '@coordinator [stall] stuck' }],
    };
    const attempt1 = ackWatchdog.evaluate(ackSnap);
    assert.equal(attempt1.notifications.length, 1);
    // Simulate delivered: false -> do NOT call markDelivered -> next poll retries!
    const attempt2 = ackWatchdog.evaluate(ackSnap);
    assert.equal(attempt2.notifications.length, 1);
    // Simulate delivered: true -> call markDelivered -> subsequent poll suppresses!
    ackWatchdog.markDelivered(attempt2.notifications);
    const attempt3 = ackWatchdog.evaluate(ackSnap);
    assert.equal(attempt3.notifications.length, 0);

    // 5. Bounded cache eviction watermark prevents replaying ancient seqs (including across storage export/load)
    const wmWatchdog = new SwarmWatchdog({ maxSeenKeys: 16 });
    const compositeSwarmId = 'antigravity-cli:sw-wm';
    for (let seq = 1; seq <= 30; seq += 1) {
      const res = wmWatchdog.evaluate({
        swarmId: compositeSwarmId,
        title: 'Watermark Test',
        members: [{ name: 'w1', status: 'waiting' }],
        messages: [{ seq, agent: 'monitor', text: `@coordinator [stall] stall #${seq}` }],
      });
      assert.equal(res.notifications.length, 1);
    }
    assert.ok(wmWatchdog.getSeqWatermark(compositeSwarmId) >= 14);

    // Re-evaluating an evicted ancient seq (seq: 5) MUST NOT replay!
    const replayOld = wmWatchdog.evaluate({
      swarmId: compositeSwarmId,
      title: 'Watermark Test',
      members: [{ name: 'w1', status: 'waiting' }],
      messages: [{ seq: 5, agent: 'monitor', text: '@coordinator [stall] old stall #5' }],
    });
    assert.equal(replayOld.notifications.length, 0);

    // Export -> load into fresh instance -> ancient seq 5 STILL suppressed, fresh seq 31 alerts!
    const exported = wmWatchdog.exportSeenKeys();
    const restoredWm = new SwarmWatchdog({ maxSeenKeys: 16 });
    restoredWm.loadSeenKeys(exported);
    assert.equal(
      restoredWm.evaluate({
        swarmId: compositeSwarmId,
        title: 'Watermark Test',
        members: [{ name: 'w1', status: 'waiting' }],
        messages: [{ seq: 5, agent: 'monitor', text: '@coordinator [stall] old stall #5' }],
      }).notifications.length,
      0,
    );
    assert.equal(
      restoredWm.evaluate({
        swarmId: compositeSwarmId,
        title: 'Watermark Test',
        members: [{ name: 'w1', status: 'waiting' }],
        messages: [{ seq: 31, agent: 'monitor', text: '@coordinator [stall] brand new #31' }],
      }).notifications.length,
      1,
    );

    // 6. Collision notification policy evaluated separately from status bar
    const colWatchdog = new SwarmWatchdog();
    const colSnap = {
      swarmId: 'sw-col',
      title: 'Collision Policy',
      members: [{ name: 'w1', status: 'working' }],
    };
    const colAudit = {
      collisions: [{ filePath: 'src/shared.ts', members: ['w1', 'w2'] }],
    };
    const mutedCol = colWatchdog.evaluate(colSnap, colAudit, { notifyCollisions: false });
    assert.equal(mutedCol.statusBar.tone, 'warning');
    assert.equal(mutedCol.statusBar.text, 'Swarm: collision (1)');
    assert.equal(mutedCol.notifications.length, 0);

    const enabledCol = colWatchdog.evaluate(colSnap, colAudit, {
      notifyCollisions: true,
      locale: 'en',
    });
    assert.equal(enabledCol.statusBar.tone, 'warning');
    assert.equal(enabledCol.notifications.length, 1);
    assert.equal(enabledCol.notifications[0].kind, 'file-collision');
  });
});
