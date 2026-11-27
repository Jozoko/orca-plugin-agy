import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ConversationMetadataCache,
  discoverGeminiAppDirs,
  fileUriToFsPath,
  isSafeConversationId,
  normalizeFsPath,
  pathsMatchOrContained,
} from '../src/core/paths.ts';
import {
  SwarmStore,
  parseBoardPostRecord,
  sanitizeNarratorViewData,
} from '../src/core/swarm-store.ts';

function must<T>(value: T | null | undefined, label = 'value'): T {
  assert.ok(value !== null && value !== undefined, `Expected ${label} to be defined`);
  return value as T;
}

async function withTempHome(fn: (homeDir: string, appDir: string) => Promise<void>): Promise<void> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-swarm-store-test-'));
  const appDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  await fs.mkdir(path.join(appDir, 'brain'), { recursive: true });
  await fs.mkdir(path.join(appDir, 'cache'), { recursive: true });
  try {
    await fn(homeDir, appDir);
  } finally {
    await fs.rm(homeDir, { recursive: true, force: true });
  }
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function writeJsonl(filePath: string, rows: unknown[], trailingNewline = true): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join('\n') + (trailingNewline ? '\n' : '');
  await fs.writeFile(filePath, body, 'utf8');
}

async function appendJsonl(filePath: string, rows: unknown[]): Promise<void> {
  const body = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  await fs.appendFile(filePath, body, 'utf8');
}

describe('paths: cross-platform URI normalization, containment & discovery', () => {
  it('normalizes Windows /C:/..., file:///H:/..., backslashes, UNC, and POSIX paths', () => {
    assert.equal(
      fileUriToFsPath('file:///H:/repositories/my-projects/orca-plugin-agy'),
      'H:/repositories/my-projects/orca-plugin-agy',
    );
    assert.equal(
      fileUriToFsPath('file:///C%3A/Users/alice/My%20Repo'),
      'C:/Users/alice/My Repo',
    );
    assert.equal(fileUriToFsPath('file:///home/alice/repo'), '/home/alice/repo');

    assert.equal(
      normalizeFsPath('/C:/Users/alice/worktrees/conv-1/swarm-w1-abc/'),
      'C:/Users/alice/worktrees/conv-1/swarm-w1-abc',
    );
    assert.equal(
      normalizeFsPath('h:\\repositories\\my-projects\\orca-plugin-agy\\'),
      'H:/repositories/my-projects/orca-plugin-agy',
    );
    assert.equal(
      normalizeFsPath('file:///h:/repositories/my-projects/orca-plugin-agy'),
      'H:/repositories/my-projects/orca-plugin-agy',
    );
    assert.equal(normalizeFsPath('/home/alice/repo/sub/../app/'), '/home/alice/repo/app');
    assert.equal(normalizeFsPath('\\\\server\\share\\folder\\'), '//server/share/folder');

    assert.equal(isSafeConversationId('05b0182d-b4cf-4a40-9aa6-f9bfec68a0ea'), true);
    assert.equal(isSafeConversationId('../escape'), false);
    assert.equal(isSafeConversationId('a/b'), false);
    assert.equal(isSafeConversationId('a\\b'), false);
    assert.equal(isSafeConversationId('conv:stream'), false);
    assert.equal(fileUriToFsPath('file://fileserver/share/repo'), '//fileserver/share/repo');
    assert.equal(normalizeFsPath('file://fileserver/share/repo/'), '//fileserver/share/repo');
  });

  it('matches exact and contained workspace paths without prefix false positives', () => {
    assert.equal(
      pathsMatchOrContained(
        'H:\\repositories\\my-projects\\orca-plugin-agy',
        'file:///h:/repositories/my-projects/orca-plugin-agy',
      ),
      true,
    );
    assert.equal(
      pathsMatchOrContained(
        'H:/repositories/my-projects',
        '/H:/repositories/my-projects/orca-plugin-agy',
      ),
      true,
    );
    assert.equal(
      pathsMatchOrContained(
        'H:/repositories/my-projects/orca-plugin-agy',
        'H:/repositories/my-projects',
      ),
      true,
    );
    assert.equal(
      pathsMatchOrContained('H:/repositories/app', 'H:/repositories/app-v2'),
      false,
    );
    assert.equal(pathsMatchOrContained('H:/repositories/app', 'H:/'), false);
    assert.equal(pathsMatchOrContained('/home/alice/repo', '/home/alice/repo/packages/a'), true);
    assert.equal(pathsMatchOrContained('/home/alice/repo', '/home/alice/Repo'), false);
  });

  it('discovers ~/.gemini/<product> directories containing brain/ plus ANTIGRAVITY_APP_DATA_DIR', async () => {
    await withTempHome(async (homeDir, cliDir) => {
      const ideDir = path.join(homeDir, '.gemini', 'antigravity');
      const noBrainDir = path.join(homeDir, '.gemini', 'config');
      const customEnvDir = path.join(homeDir, 'custom-agy-data');

      await fs.mkdir(path.join(ideDir, 'brain'), { recursive: true });
      await fs.mkdir(noBrainDir, { recursive: true });
      await fs.mkdir(path.join(customEnvDir, 'brain'), { recursive: true });

      const discovered = await discoverGeminiAppDirs(homeDir, {
        ANTIGRAVITY_APP_DATA_DIR: customEnvDir,
      });

      assert.equal(discovered.length, 3);
      assert.equal(normalizeFsPath(discovered[0]), normalizeFsPath(cliDir));
      assert.equal(normalizeFsPath(discovered[1]), normalizeFsPath(ideDir));
      assert.equal(normalizeFsPath(discovered[2]), normalizeFsPath(customEnvDir));
    });
  });

  it('caches conversation_metadata.json and last_conversations.json and tolerates mid-write JSON', async () => {
    await withTempHome(async (_homeDir, appDir) => {
      const metaPath = path.join(appDir, 'cache', 'conversation_metadata.json');
      const lastPath = path.join(appDir, 'cache', 'last_conversations.json');

      await writeJson(metaPath, {
        conversations: {
          'conv-1': {
            summary: {
              ID: 'conv-1',
              Title: 'Build Orca Plugin',
              UpdatedAt: '2026-11-27T20:00:00Z',
              WorkspaceURIs: ['file:///H:/projects/orca-plugin-agy'],
            },
          },
        },
      });
      await writeJson(lastPath, {
        'H:\\projects\\orca-plugin-agy\\subdir': 'conv-1',
        '/home/dev/other': 'conv-2',
      });

      const cache = new ConversationMetadataCache();
      const conv1 = must(await cache.getConversation(appDir, 'conv-1'), 'conv-1');
      assert.equal(conv1.title, 'Build Orca Plugin');
      assert.deepEqual(conv1.workspacePaths, [
        'H:/projects/orca-plugin-agy',
        'H:/projects/orca-plugin-agy/subdir',
      ]);

      const matches = await cache.findConversationsForWorkspace(
        appDir,
        'h:\\projects\\orca-plugin-agy',
      );
      assert.equal(matches.length, 1);
      assert.equal(matches[0].id, 'conv-1');

      // Simulate mid-write corrupt JSON -> keeps last good parse
      await fs.writeFile(metaPath, '{"conversations": {"conv-1": {broken', 'utf8');
      const future = new Date(Date.now() + 5000);
      await fs.utimes(metaPath, future, future);

      const kept = must(await cache.getConversation(appDir, 'conv-1'), 'kept conv-1');
      assert.equal(kept.title, 'Build Orca Plugin');
    });
  });
});

describe('SwarmStore: discovery, incremental board.jsonl, transcripts, hierarchy & attention', () => {
  test('parses board mentions, channels, citations, plan.json, added_by hierarchy, and incremental append/partial/truncation', async () => {
    await withTempHome(async (homeDir, appDir) => {
      const coordId = 'swarm-coord-1';
      const swarmDir = path.join(appDir, 'brain', coordId, '.system_generated', 'swarm');
      const boardPath = path.join(swarmDir, 'board.jsonl');

      await writeJson(path.join(appDir, 'cache', 'conversation_metadata.json'), {
        conversations: {
          [coordId]: {
            summary: {
              ID: coordId,
              Title: 'Meta Title',
              UpdatedAt: '2026-11-27T20:10:00Z',
              WorkspaceURIs: ['file:///H:/work/demo-repo'],
            },
          },
        },
      });

      await writeJson(path.join(swarmDir, 'members.json'), {
        title: 'Incremental Board Test Swarm',
        members: {
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            model: 'gemini-4-carbon-high',
            workspace_mode: 'inherit',
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 2,
            killed: false,
          },
          author: {
            conversation_id: 'conv-author',
            role: 'worker',
            model: 'gemini-4-neon-xhigh',
            workspace_mode: 'share',
            workspace: '/C:/Users/alice/worktrees/conv-author/swarm-author-1234',
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 1,
            killed: false,
          },
          helper: {
            conversation_id: 'conv-helper',
            role: 'worker',
            added_by: 'author',
            model: 'gemini-4-carbon-high',
            workspace_mode: 'inherit',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 2,
            killed: false,
          },
        },
      });

      await writeJson(path.join(swarmDir, 'plan.json'), {
        goal: { title: 'Ship Swarm Store', line: 'Build incremental reader and tests.' },
        tasks: { author: 'Core module', helper: 'Helper checks' },
        threads: [
          {
            id: 't-core',
            title: 'Core engine',
            goal: 'Read AGY swarm files',
            tasks: ['author', 'helper'],
          },
        ],
      });

      await writeJson(path.join(swarmDir, 'swarm.json'), {
        version: 1,
        backend: 'postgres',
        swarm_id: 'remote-swarm-99',
        db: 'postgres://redacted-host/swarm',
        created_at: '2026-11-27T20:00:00Z',
      });

      // Write 2 initial messages including UTF-8 Russian characters (multi-byte byte offsets!)
      await writeJsonl(boardPath, [
        {
          seq: 1,
          agent: 'coordinator',
          text: '@author Пишем модуль. Post [done] when finished. Check @#backend',
          time: '2026-11-27 20:01:00',
          kind: 'brief',
        },
        {
          seq: 2,
          agent: 'author',
          text: '@helper please inspect #1, cc @all (email user@example.com ignored)',
          time: '2026-11-27 20:02:00',
          channel: 'backend',
        },
      ]);

      const store = new SwarmStore({ homeDir });
      const swarms = await store.scanSwarms({ workspacePath: 'H:\\work\\demo-repo' });
      assert.equal(swarms.length, 1);
      assert.equal(swarms[0].id, `antigravity-cli:${coordId}`);
      assert.equal(swarms[0].coordinatorConversationId, coordId);
      assert.equal(swarms[0].title, 'Incremental Board Test Swarm');
      assert.equal(swarms[0].remote?.isRemote, true);
      assert.equal(swarms[0].remote?.backend, 'postgres');
      assert.equal(swarms[0].remote?.swarmId, 'remote-swarm-99');

      const snap1 = must(await store.getSnapshot(coordId), 'snap1');
      assert.equal(snap1.boardHeadSeq, 2);
      assert.equal(snap1.posts.length, 2);
      assert.deepEqual(snap1.channels, ['main', 'backend']);
      assert.equal(snap1.plan?.goal.title, 'Ship Swarm Store');
      assert.equal(snap1.plan?.threads.length, 1);

      // Brief should NOT count as coordinator [done]
      const coordMember = must(
        snap1.members.find((m) => m.name === 'coordinator'),
        'coordinator',
      );
      assert.equal(coordMember.donePosted, false);
      assert.equal(snap1.posts[0].hasDoneMarker, false);
      assert.deepEqual(snap1.posts[0].mentionedChannels, ['backend']);

      // Email should NOT become a mention; #1 should be cited; @all sets mentionsAll
      assert.deepEqual(snap1.posts[1].mentions, ['helper']);
      assert.equal(snap1.posts[1].mentionsAll, true);
      assert.deepEqual(snap1.posts[1].citedSeqs, [1]);

      // added_by hierarchy check: coordinator -> author -> helper
      assert.deepEqual(snap1.hierarchyRoots, ['coordinator']);
      assert.deepEqual(coordMember.children, ['author']);
      const authorMember = must(
        snap1.members.find((m) => m.name === 'author'),
        'author',
      );
      const helperMember = must(
        snap1.members.find((m) => m.name === 'helper'),
        'helper',
      );
      assert.equal(
        authorMember.workspacePath,
        'C:/Users/alice/worktrees/conv-author/swarm-author-1234',
      );
      assert.deepEqual(authorMember.children, ['helper']);
      assert.equal(helperMember.addedBy, 'author');
      assert.equal(helperMember.parent, 'author');

      // Mention edges: coordinator->author (direct 1), author->helper (direct 1), author->coordinator (viaAll 1)
      const edgeAuthorToHelper = snap1.mentionEdges.find(
        (e) => e.from === 'author' && e.to === 'helper',
      );
      const edgeAuthorToCoord = snap1.mentionEdges.find(
        (e) => e.from === 'author' && e.to === 'coordinator',
      );
      assert.deepEqual(edgeAuthorToHelper, {
        from: 'author',
        to: 'helper',
        count: 1,
        direct: 1,
        viaAll: 0,
      });
      assert.deepEqual(edgeAuthorToCoord, {
        from: 'author',
        to: 'coordinator',
        count: 1,
        direct: 0,
        viaAll: 1,
      });

      // Simulate mid-write partial line append, then completion (verifies offset recovery without duplicates)
      const seq3Line = JSON.stringify({
        seq: 3,
        agent: 'helper',
        text: '@author [done] Готово, проверил #2',
        time: '2026-11-27 20:03:00',
      });
      await fs.appendFile(boardPath, seq3Line.slice(0, 20), 'utf8');
      const snapMid = must(await store.getSnapshot(coordId), 'snapMid');
      assert.equal(snapMid.posts.length, 2);

      // Complete the rest of line 3 without newline, then read, then append newline + seq 4
      await fs.appendFile(boardPath, seq3Line.slice(20), 'utf8');
      const snapNoNl = must(await store.getSnapshot(coordId), 'snapNoNl');
      assert.equal(snapNoNl.boardHeadSeq, 3);
      assert.equal(snapNoNl.posts.length, 3);
      assert.equal(snapNoNl.posts[2].hasDoneMarker, true);

      await fs.appendFile(
        boardPath,
        '\n' +
          JSON.stringify({
            seq: 4,
            agent: 'author',
            text: '@coordinator thanks #3',
            time: '2026-11-27 20:04:00',
          }) +
          '\n',
        'utf8',
      );
      const snap2 = must(await store.getSnapshot(coordId), 'snap2');
      assert.equal(snap2.boardHeadSeq, 4);
      assert.equal(snap2.posts.length, 4);
      assert.equal(
        must(
          snap2.members.find((m) => m.name === 'helper'),
          'helper',
        ).donePosted,
        true,
      );

      // Truncate / rewrite board.jsonl with fewer lines -> byte-offset cache must reset cleanly
      await writeJsonl(boardPath, [
        {
          seq: 1,
          agent: 'coordinator',
          text: '@author Fresh restarted board',
          time: '2026-11-27 20:05:00',
        },
      ]);
      const snap3 = must(await store.getSnapshot(coordId), 'snap3');
      assert.equal(snap3.boardHeadSeq, 1);
      assert.equal(snap3.posts.length, 1);
      assert.equal(snap3.posts[0].text, '@author Fresh restarted board');

      // Pending unterminated trailing line (entry.offset < entry.size), then shrink to
      // entry.offset <= stat.size < entry.size, and same-size rewrite with newer mtime
      const line1 = JSON.stringify({
        seq: 1,
        agent: 'coordinator',
        text: '@author base line',
        time: '2026-11-27 20:06:00',
      });
      const longTrailing = JSON.stringify({
        seq: 2,
        agent: 'author',
        text: '@coordinator long unterminated trailing payload 1234567890',
        time: '2026-11-27 20:06:01',
      });
      await fs.writeFile(boardPath, `${line1}\n${longTrailing}`, 'utf8');
      const snapPending = must(await store.getSnapshot(coordId), 'snapPending');
      assert.equal(snapPending.posts.length, 2);
      assert.equal(snapPending.posts[1].text, '@coordinator long unterminated trailing payload 1234567890');

      // Shrink trailing line so entry.offset < newSize < oldSize
      const shorterTrailing = JSON.stringify({
        seq: 2,
        agent: 'author',
        text: '@coordinator short',
        time: '2026-11-27 20:06:02',
      });
      await fs.writeFile(boardPath, `${line1}\n${shorterTrailing}`, 'utf8');
      const snapShrunk = must(await store.getSnapshot(coordId), 'snapShrunk');
      assert.equal(snapShrunk.posts.length, 2);
      assert.equal(snapShrunk.posts[1].text, '@coordinator short');

      // Rewrite same byte length in-place with newer mtime while trailing line is pending
      const sameLenTrailing = JSON.stringify({
        seq: 2,
        agent: 'author',
        text: '@coordinator OTHER',
        time: '2026-11-27 20:06:03',
      });
      assert.equal(
        new TextEncoder().encode(sameLenTrailing).byteLength,
        new TextEncoder().encode(shorterTrailing).byteLength,
      );
      await fs.writeFile(boardPath, `${line1}\n${sameLenTrailing}`, 'utf8');
      const bumpedTime = new Date(Date.now() + 10_000);
      await fs.utimes(boardPath, bumpedTime, bumpedTime);
      const snapSameSize = must(await store.getSnapshot(coordId), 'snapSameSize');
      assert.equal(snapSameSize.posts.length, 2);
      assert.equal(snapSameSize.posts[1].text, '@coordinator OTHER');
    });
  });

  test('detects working vs swarm_wait parked state, 429 quota, non-429 error, recovery, stuck worker & >64KB tail', async () => {
    await withTempHome(async (homeDir, appDir) => {
      const coordId = 'swarm-coord-status';
      const swarmDir = path.join(appDir, 'brain', coordId, '.system_generated', 'swarm');
      const nowMs = Date.parse('2026-11-27T21:30:00Z');

      await writeJson(path.join(swarmDir, 'members.json'), {
        title: 'Transcript Status & Quota Test',
        members: {
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            model: 'gemini-4-carbon-high',
            phase: 'RUNNING',
            killed: false,
          },
          'worker-parked': {
            conversation_id: 'conv-parked',
            role: 'worker',
            model: 'gemini-4-carbon-high',
            phase: 'RUNNING',
            killed: false,
          },
          'worker-active': {
            conversation_id: 'conv-active',
            role: 'worker',
            model: 'gemini-4-neon-xhigh',
            phase: 'RUNNING',
            killed: false,
          },
          'worker-quota': {
            conversation_id: 'conv-quota',
            role: 'worker',
            model: 'gemini-4-neon-xhigh',
            phase: 'RUNNING',
            killed: false,
          },
          'worker-tool-err': {
            conversation_id: 'conv-tool-err',
            role: 'worker',
            model: 'gemini-4-carbon-high',
            phase: 'RUNNING',
            killed: false,
          },
          'worker-recovered': {
            conversation_id: 'conv-recovered',
            role: 'worker',
            model: 'gemini-4-carbon-high',
            phase: 'RUNNING',
            killed: false,
          },
          'worker-stuck': {
            conversation_id: 'conv-stuck',
            role: 'worker',
            model: 'gemini-4-carbon-high',
            phase: 'RUNNING',
            killed: false,
          },
          'worker-stopped': {
            conversation_id: 'conv-stopped',
            role: 'worker',
            model: 'gemini-4-carbon-high',
            phase: 'STOPPED',
            killed: false,
          },
          'worker-killed': {
            conversation_id: 'conv-killed',
            role: 'worker',
            model: 'gemini-4-carbon-high',
            phase: 'KILLED',
            killed: true,
          },
          'worker-traversal': {
            conversation_id: '../../outside',
            role: 'worker',
            model: 'gemini-4-carbon-high',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
        },
      });

      await writeJsonl(path.join(swarmDir, 'board.jsonl'), [
        { seq: 1, agent: 'coordinator', text: '@all start work', time: '2026-11-27 21:00:00' },
      ]);

      // Coordinator: plain reply with no tool calls -> waiting
      await writeJsonl(
        path.join(appDir, 'brain', coordId, '.system_generated', 'logs', 'transcript.jsonl'),
        [
          {
            step_index: 0,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-27T21:28:00Z',
            content: 'Swarm launched, waiting for workers.',
          },
        ],
      );

      // worker-parked: schedule RUNNING (daemon) + swarm_wait DONE -> waiting
      await writeJsonl(
        path.join(appDir, 'brain', 'conv-parked', '.system_generated', 'logs', 'transcript.jsonl'),
        [
          {
            step_index: 4,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-27T21:25:00Z',
            tool_calls: [
              { name: 'schedule', args: { CronExpression: '"*/3 * * * *"' } },
              { name: 'swarm_wait', args: { since: '1', mentions_only: 'true' } },
            ],
          },
          {
            step_index: 5,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'RUNNING',
            content: 'Tool is running as a background task',
          },
          {
            step_index: 6,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            content: 'Waiting for a message that calls on you by name, or on @all posted after #1.',
          },
        ],
      );

      // worker-active: large >64KB transcript tail with toolSummary -> working
      const activeLog = path.join(
        appDir,
        'brain',
        'conv-active',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      const largeRows: unknown[] = [];
      for (let i = 0; i < 40; i += 1) {
        largeRows.push({
          step_index: i,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: `Historical log line ${i}: ${'A'.repeat(2000)}`,
        });
      }
      largeRows.push(
        {
          step_index: 40,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-27T21:29:00Z',
          tool_calls: [{ name: 'run_command', args: { toolSummary: '"Run unit tests"' } }],
        },
        {
          step_index: 41,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-27T21:29:30Z',
          content: 'ok',
        },
      );
      await writeJsonl(activeLog, largeRows);
      await fs.utimes(activeLog, new Date(nowMs - 30_000), new Date(nowMs - 30_000));

      // worker-quota: hit 429 RESOURCE_EXHAUSTED
      await writeJsonl(
        path.join(appDir, 'brain', 'conv-quota', '.system_generated', 'logs', 'transcript.jsonl'),
        [
          {
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'read_file', args: { Path: '"a.ts"' } }],
          },
          {
            step_index: 3,
            source: 'SYSTEM',
            type: 'ERROR_MESSAGE',
            status: 'ERROR',
            created_at: '2026-11-27T21:29:00Z',
            content: 'HTTP 429 RESOURCE_EXHAUSTED: Model quota exceeded for gemini-4-neon-xhigh',
          },
        ],
      );

      // worker-tool-err: stuck failed tool step inside parallel batch -> error failure
      const toolErrLog = path.join(
        appDir,
        'brain',
        'conv-tool-err',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      await writeJsonl(toolErrLog, [
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'run_command', args: { toolSummary: '"Build bundle"' } },
            { name: 'read_file', args: { Path: '"x.ts"' } },
          ],
        },
        {
          step_index: 6,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'FAILED',
          content: 'EACCES: permission denied',
        },
        {
          step_index: 7,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'file content',
        },
      ]);
      await fs.utimes(toolErrLog, new Date(nowMs - 30_000), new Date(nowMs - 30_000));

      // worker-recovered: old 429 recovered by newer PLANNER_RESPONSE + swarm_wait DONE
      await writeJsonl(
        path.join(
          appDir,
          'brain',
          'conv-recovered',
          '.system_generated',
          'logs',
          'transcript.jsonl',
        ),
        [
          {
            step_index: 1,
            source: 'SYSTEM',
            type: 'ERROR_MESSAGE',
            status: 'ERROR',
            content: 'HTTP 429 RESOURCE_EXHAUSTED',
          },
          {
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'swarm_wait', args: { since: '1' } }],
          },
          {
            step_index: 3,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            content: 'Waiting for a message',
          },
        ],
      );

      // worker-stuck: working with transcript mtime 15 minutes ago -> stuck attention
      const stuckLog = path.join(
        appDir,
        'brain',
        'conv-stuck',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      await writeJsonl(stuckLog, [
        {
          step_index: 7,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          thinking: '**Compiling native extension**\nWaiting for build output.',
        },
      ]);
      const fifteenMinAgo = new Date(nowMs - 15 * 60 * 1000);
      await fs.utimes(stuckLog, fifteenMinAgo, fifteenMinAgo);

      const store = new SwarmStore({ homeDir, now: () => nowMs });
      const snap = must(await store.getSnapshot(coordId), 'snap');

      const byName = new Map(snap.members.map((m) => [m.name, m]));
      assert.equal(must(byName.get('coordinator')).status, 'waiting');
      assert.equal(must(byName.get('worker-parked')).status, 'waiting');
      assert.equal(must(byName.get('worker-parked')).steps, 7);
      assert.equal(must(byName.get('worker-active')).status, 'working');
      assert.equal(must(byName.get('worker-active')).activity, 'Run unit tests');
      assert.equal(must(byName.get('worker-active')).steps, 42);
      assert.equal(must(byName.get('worker-stopped')).status, 'stopped');
      assert.equal(must(byName.get('worker-killed')).status, 'killed');
      assert.equal(must(byName.get('worker-recovered')).status, 'waiting');
      assert.equal(must(byName.get('worker-recovered')).failure, null);
      assert.equal(must(byName.get('worker-traversal')).steps, 0);

      const quotaMember = must(byName.get('worker-quota'), 'worker-quota');
      const quotaFailure = must(quotaMember.failure, 'quota failure');
      assert.equal(quotaFailure.kind, 'quota');
      assert.match(quotaFailure.summary, /429|RESOURCE_EXHAUSTED/i);

      const errMember = must(byName.get('worker-tool-err'), 'worker-tool-err');
      const errFailure = must(errMember.failure, 'tool error failure');
      assert.equal(errFailure.kind, 'error');
      assert.match(errFailure.summary, /EACCES/);

      const stuckMember = must(byName.get('worker-stuck'), 'worker-stuck');
      assert.equal(stuckMember.status, 'working');
      assert.equal(stuckMember.activity, 'Compiling native extension');

      const quotaAttn = must(
        snap.systemAttention.find((a) => a.kind === 'quota' && a.memberName === 'worker-quota'),
        'quotaAttn',
      );
      const errAttn = must(
        snap.systemAttention.find((a) => a.kind === 'error' && a.memberName === 'worker-tool-err'),
        'errAttn',
      );
      const stuckAttn = must(
        snap.systemAttention.find((a) => a.kind === 'stuck' && a.memberName === 'worker-stuck'),
        'stuckAttn',
      );
      assert.equal(quotaAttn.severity, 'critical');
      assert.equal(quotaAttn.suggestedAction, 'switch-model');
      assert.equal(errAttn.severity, 'critical');
      assert.equal(stuckAttn.severity, 'warning');

      // Direct getMemberTranscript call
      const transcript = must(
        await store.getMemberTranscript(coordId, 'worker-active', 5),
        'transcript',
      );
      assert.equal(transcript.exists, true);
      assert.equal(transcript.steps, 42);
      assert.equal(transcript.recentSteps.length, 5);
      assert.equal(transcript.activity, 'Run unit tests');
    });
  });

  test('detects monitor [stall] posts and implicit all-waiting stall without coordinator [done]', async () => {
    await withTempHome(async (homeDir, appDir) => {
      const coordId = 'swarm-stall-1';
      const swarmDir = path.join(appDir, 'brain', coordId, '.system_generated', 'swarm');

      await writeJson(path.join(swarmDir, 'members.json'), {
        title: 'Stall Detection Swarm',
        members: {
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          worker1: {
            conversation_id: 'conv-w1',
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          monitor: {
            conversation_id: 'conv-mon',
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
        },
      });

      await writeJsonl(path.join(swarmDir, 'board.jsonl'), [
        { seq: 1, agent: 'coordinator', text: '@worker1 build X', time: '2026-11-27 21:00:00' },
      ]);

      const store = new SwarmStore({ homeDir });

      // Implicit deadlock stall: coordinator waiting, worker1 waiting, no coordinator [done]
      const snapImplicit = must(await store.getSnapshot(coordId), 'snapImplicit');
      const implicitStall = must(
        snapImplicit.systemAttention.find((a) => a.kind === 'stall'),
        'implicitStall',
      );
      assert.equal(implicitStall.suggestedAction, 'nudge');

      // Explicit monitor [stall] post overrides with board citation
      await appendJsonl(path.join(swarmDir, 'board.jsonl'), [
        {
          seq: 2,
          agent: 'monitor',
          text: '@coordinator [stall] worker1 has been waiting since #1',
          time: '2026-11-27 21:06:00',
        },
      ]);

      const snapMonitor = must(await store.getSnapshot(coordId), 'snapMonitor');
      const monitorStall = must(
        snapMonitor.systemAttention.find((a) => a.kind === 'stall'),
        'monitorStall',
      );
      assert.equal(monitorStall.id, 'stall:board:2');
      assert.equal(monitorStall.seq, 2);
      assert.match(monitorStall.title, /#2/);

      // Non-monitor progress resolves the old monitor [stall] so #2 does not resurface;
      // if workers are still waiting without coordinator [done], a fresh implicit stall fires
      await appendJsonl(path.join(swarmDir, 'board.jsonl'), [
        {
          seq: 3,
          agent: 'worker1',
          text: '@coordinator resumed and pushed fix',
          time: '2026-11-27 21:08:00',
        },
      ]);
      const snapResolvedStall = must(await store.getSnapshot(coordId), 'snapResolvedStall');
      const freshStall = must(
        snapResolvedStall.systemAttention.find((a) => a.kind === 'stall'),
        'freshStall',
      );
      assert.equal(freshStall.id, 'stall:idle:3');
      assert.equal(freshStall.seq, 3);

      // Once coordinator posts [done], stall clears and swarm becomes historical (active=false)
      await appendJsonl(path.join(swarmDir, 'board.jsonl'), [
        {
          seq: 4,
          agent: 'coordinator',
          text: '[done] Everything verified and committed.',
          time: '2026-11-27 21:10:00',
        },
      ]);

      const snapDone = must(await store.getSnapshot(coordId), 'snapDone');
      assert.equal(
        snapDone.systemAttention.some((a) => a.kind === 'stall'),
        false,
      );
      assert.equal(snapDone.summary.active, false);
    });
  });

  test('sanitizes view.json enums/strings, keeps last good parse on mid-write error, and falls back to narratorConv/swarm_view', async () => {
    await withTempHome(async (homeDir, appDir) => {
      const coordId = 'swarm-narrator-1';
      const narratorConv = 'conv-narrator-1';
      const swarmDir = path.join(appDir, 'brain', coordId, '.system_generated', 'swarm');
      const fallbackViewDir = path.join(appDir, 'brain', narratorConv, 'swarm_view');

      await writeJson(path.join(swarmDir, 'members.json'), {
        title: 'Narrator Sanitization Swarm',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING' },
          narrator: { conversation_id: narratorConv, role: 'worker', phase: 'RUNNING' },
          core: { conversation_id: 'conv-core', role: 'worker', phase: 'RUNNING' },
        },
      });
      await writeJsonl(path.join(swarmDir, 'board.jsonl'), [
        { seq: 1, agent: 'coordinator', text: '@core start', time: '2026-11-27 21:00:00' },
        { seq: 2, agent: 'core', text: '@coordinator progress', time: '2026-11-27 21:01:00' },
      ]);

      // Put view.json + view.html in fallback <appDir>/brain/<narratorConv>/swarm_view/
      const viewJsonPath = path.join(fallbackViewDir, 'view.json');
      const viewHtmlPath = path.join(fallbackViewDir, 'view.html');
      await writeJson(viewJsonPath, {
        headline: 'Core\u0000 module\u0007 shipping',
        phase: 'Implementation',
        attention: [
          {
            id: 'a1',
            severity: 'CRITICAL_INJECTED',
            kind: 'SCRIPT_KIND',
            title: 'Need decision',
            detail: 'Pick strategy',
            member: 'ghost-member',
            seq: 9999,
          },
          {
            id: 'a2',
            severity: 'high',
            kind: 'decision',
            title: 'Approve API',
            detail: 'Confirm schema',
            member: 'core',
            seq: 2,
          },
        ],
        workstreams: [
          {
            id: 'w1',
            title: 'Swarm Core',
            status: 'BOGUS_STATUS',
            summary: 'Parsing board',
            members: ['core', 'ghost-member'],
            progress: 145,
            seq: 2,
          },
        ],
        milestones: [{ title: 'M1', status: 'INVALID', seq: 1, owner: 'core' }],
        risks: [{ severity: 'low', title: 'R1', detail: 'Minor lag', member: 'core', seq: 2 }],
        feedback_ack: { seq: 2, text: 'Acknowledged user feedback' },
      });
      await fs.mkdir(fallbackViewDir, { recursive: true });
      await fs.writeFile(viewHtmlPath, '<div>Safe narrator HTML</div>', 'utf8');

      const store = new SwarmStore({ homeDir });
      const snap1 = must(await store.getSnapshot(coordId), 'snap1');
      assert.equal(normalizeFsPath(snap1.narrator.sourceDir ?? ''), normalizeFsPath(fallbackViewDir));
      assert.equal(snap1.narrator.html, '<div>Safe narrator HTML</div>');
      assert.equal(snap1.narrator.htmlTruncated, false);

      const view = must(snap1.narrator.view, 'narrator view');
      assert.equal(view.headline, 'Core module shipping');
      assert.equal(view.attention.length, 2);
      // Invalid enums fall back to safe defaults; unknown member and out-of-range seq are stripped
      assert.equal(view.attention[0].severity, 'medium');
      assert.equal(view.attention[0].kind, 'info');
      assert.equal(view.attention[0].member, undefined);
      assert.equal(view.attention[0].seq, undefined);
      assert.equal(view.attention[1].severity, 'high');
      assert.equal(view.attention[1].kind, 'decision');
      assert.equal(view.attention[1].member, 'core');
      assert.equal(view.attention[1].seq, 2);

      assert.equal(view.workstreams[0].status, 'active');
      assert.deepEqual(view.workstreams[0].members, ['core']);
      assert.equal(view.workstreams[0].progress, 100);
      assert.equal(view.milestones[0].status, 'pending');
      assert.equal(view.feedbackAck?.text, 'Acknowledged user feedback');

      // Corrupt view.json mid-write -> store keeps last good parsed view!
      await fs.writeFile(viewJsonPath, '{"headline": "half-written', 'utf8');
      const future = new Date(Date.now() + 5000);
      await fs.utimes(viewJsonPath, future, future);

      const snap2 = must(await store.getSnapshot(coordId), 'snap2');
      assert.equal(snap2.narrator.view?.headline, 'Core module shipping');
      assert.ok(snap2.narrator.parseError);

      // Oversized view.html (>64KB) gets capped and flagged htmlTruncated
      await fs.writeFile(viewHtmlPath, 'x'.repeat(70 * 1024), 'utf8');
      await fs.utimes(viewHtmlPath, future, future);
      const snap3 = must(await store.getSnapshot(coordId), 'snap3');
      assert.equal(snap3.narrator.htmlTruncated, true);
      assert.equal(new TextEncoder().encode(snap3.narrator.html ?? '').byteLength, 64 * 1024);
    });
  });

  test('pure helpers parseBoardPostRecord and sanitizeNarratorViewData reject malformed inputs safely', () => {
    assert.equal(parseBoardPostRecord(null), null);
    assert.equal(parseBoardPostRecord({ agent: 'a', text: 'missing seq' }), null);
    assert.equal(sanitizeNarratorViewData('not-an-object'), null);
    assert.equal(sanitizeNarratorViewData([]), null);
  });

  test('P1 #4: separates requested desired_state from confirmed phase and enforces transcript confidence for canResumeSafely', async () => {
    await withTempHome(async (homeDir, appDir) => {
      const coordId = 'swarm-p1-4';
      const swarmDir = path.join(appDir, 'brain', coordId, '.system_generated', 'swarm');

      await writeJson(path.join(swarmDir, 'members.json'), {
        title: 'Resume Safety & Confidence Test',
        members: {
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            phase: 'WAITING',
            killed: false,
          },
          'stopping-running': {
            conversation_id: 'conv-stopping-running',
            role: 'worker',
            phase: 'RUNNING',
            desired_state: 'STOPPED',
            wake_mode: 'mentions',
            killed: false,
          },
          'confirmed-stopped': {
            conversation_id: 'conv-confirmed-stopped',
            role: 'worker',
            phase: 'STOPPED',
            killed: false,
          },
          'starting-from-stopped': {
            conversation_id: 'conv-starting-stopped',
            role: 'worker',
            phase: 'STOPPED',
            desired_state: 'RUNNING',
            killed: false,
          },
          'running-parked': {
            conversation_id: 'conv-running-parked',
            role: 'worker',
            phase: 'RUNNING',
            killed: false,
          },
          'waiting-confirmed': {
            conversation_id: 'conv-waiting-confirmed',
            role: 'worker',
            phase: 'WAITING',
            killed: false,
          },
          'missing-transcript': {
            conversation_id: 'conv-missing',
            role: 'worker',
            phase: 'WAITING',
            wake_mode: 'mentions',
            killed: false,
          },
          'corrupt-tail': {
            conversation_id: 'conv-corrupt-tail',
            role: 'worker',
            phase: 'WAITING',
            wake_mode: 'mentions',
            killed: false,
          },
        },
      });

      await writeJsonl(path.join(swarmDir, 'board.jsonl'), [
        { seq: 1, agent: 'coordinator', text: '@all begin', time: '2026-11-27 22:00:00' },
      ]);

      // stopping-running has a waiting transcript, yet phase=RUNNING & desired_state=STOPPED -> MUST stay working & NOT resumable
      await writeJsonl(
        path.join(appDir, 'brain', 'conv-stopping-running', '.system_generated', 'logs', 'transcript.jsonl'),
        [
          {
            step_index: 0,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Finishing up',
          },
        ],
      );

      // running-parked has phase=RUNNING + swarm_wait DONE -> status waiting, confidence confirmed, canResumeSafely FALSE (phase is RUNNING)
      await writeJsonl(
        path.join(appDir, 'brain', 'conv-running-parked', '.system_generated', 'logs', 'transcript.jsonl'),
        [
          {
            step_index: 0,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'swarm_wait', args: { since: '1' } }],
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            tool_name: 'swarm_wait',
            content: 'Waiting for messages',
          },
        ],
      );

      // waiting-confirmed has phase=WAITING + conclusive swarm_wait DONE -> canResumeSafely TRUE
      await writeJsonl(
        path.join(appDir, 'brain', 'conv-waiting-confirmed', '.system_generated', 'logs', 'transcript.jsonl'),
        [
          {
            step_index: 0,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'swarm_wait', args: { since: '1' } }],
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            tool_name: 'swarm_wait',
            content: 'Waiting for messages',
          },
        ],
      );

      // corrupt-tail ends with a valid waiting turn FOLLOWED by an unparseable/mid-write final JSONL line
      const corruptPath = path.join(
        appDir,
        'brain',
        'conv-corrupt-tail',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      await fs.mkdir(path.dirname(corruptPath), { recursive: true });
      await fs.writeFile(
        corruptPath,
        `${JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' })}\n{"step_index":1,"type":"PLANNER_RESPONSE","content":"half-written`,
        'utf8',
      );

      const store = new SwarmStore({ homeDir });
      const snap = must(await store.getSnapshot(coordId), 'snap');
      const byName = new Map(snap.members.map((m) => [m.name, m]));

      const stopping = must(byName.get('stopping-running'));
      assert.equal(stopping.status, 'working');
      assert.equal(stopping.canResumeSafely, false);

      const stopped = must(byName.get('confirmed-stopped'));
      assert.equal(stopped.status, 'stopped');
      assert.equal(stopped.statusConfidence, 'confirmed');
      assert.equal(stopped.canResumeSafely, true);

      const starting = must(byName.get('starting-from-stopped'));
      assert.equal(starting.status, 'stopped');
      assert.equal(starting.canResumeSafely, false);

      const runningParked = must(byName.get('running-parked'));
      assert.equal(runningParked.status, 'waiting');
      assert.equal(runningParked.statusConfidence, 'confirmed');
      assert.equal(runningParked.canResumeSafely, false);

      const waitingConfirmed = must(byName.get('waiting-confirmed'));
      assert.equal(waitingConfirmed.status, 'waiting');
      assert.equal(waitingConfirmed.statusConfidence, 'confirmed');
      assert.equal(waitingConfirmed.canResumeSafely, true);

      const missing = must(byName.get('missing-transcript'));
      assert.equal(missing.statusConfidence, 'unknown');
      assert.equal(missing.canResumeSafely, false);

      const corrupt = must(byName.get('corrupt-tail'));
      assert.equal(corrupt.status, 'working');
      assert.equal(corrupt.statusConfidence, 'unknown');
      assert.equal(corrupt.canResumeSafely, false);

      const tRes = must(await store.getMemberTranscript(coordId, 'corrupt-tail'), 'tRes');
      assert.equal(tRes.statusConfidence, 'unknown');
      assert.equal(tRes.canResumeSafely, false);
    });
  });

  test('P1 #7: bounds getSnapshot to default 200 messages / 180KB UTF-8, supports beforeSeq/sinceSeq pagination, and incrementally caches scanSwarms', async () => {
    await withTempHome(async (homeDir, appDir) => {
      const coordId = 'swarm-bounded';
      const swarmDir = path.join(appDir, 'brain', coordId, '.system_generated', 'swarm');

      await writeJson(path.join(swarmDir, 'members.json'), {
        title: 'Large Board Swarm',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'STOPPED', killed: false },
        },
      });

      const rows: unknown[] = [];
      for (let i = 1; i <= 260; i += 1) {
        rows.push({
          seq: i,
          agent: 'coordinator',
          text: `Message #${i}: ${'Я'.repeat(700)}`, // ~1400 UTF-8 bytes each -> >360KB total
          time: '2026-11-27 22:00:00',
        });
      }
      await writeJsonl(path.join(swarmDir, 'board.jsonl'), rows);

      const store = new SwarmStore({ homeDir });

      // Default snapshot stays <= 200 posts AND <= 180_000 UTF-8 bytes
      const snapDefault = must(await store.getSnapshot(coordId), 'snapDefault');
      assert.equal(snapDefault.totalPosts, 260);
      assert.equal(snapDefault.totalMessages, 260);
      assert.equal(snapDefault.hasOlderMessages, true);
      assert.ok(snapDefault.posts.length > 0 && snapDefault.posts.length <= 200);
      assert.equal(snapDefault.posts[snapDefault.posts.length - 1].seq, 260);
      const defaultBytes = Buffer.byteLength(JSON.stringify(snapDefault), 'utf8');
      assert.ok(defaultBytes <= 180_000, `Expected <= 180000 bytes, got ${defaultBytes}`);

      // Paginate backwards using beforeSeq
      const oldestFirstPage = snapDefault.posts[0].seq;
      const snapOlder = must(
        await store.getSnapshot(coordId, { beforeSeq: oldestFirstPage, tailMessages: 20 }),
        'snapOlder',
      );
      assert.equal(snapOlder.posts.length, 20);
      assert.equal(snapOlder.posts[snapOlder.posts.length - 1].seq, oldestFirstPage - 1);
      assert.equal(snapOlder.hasOlderMessages, snapOlder.posts[0].seq > 1);

      // Tight maxBytes budget handles oversized payload cleanly without breaking UTF-8/surrogates
      const snapTight = must(await store.getSnapshot(coordId, { maxBytes: 10_000 }), 'snapTight');
      assert.ok(Buffer.byteLength(JSON.stringify(snapTight), 'utf8') <= 10_000);
      assert.equal(snapTight.hasOlderMessages, true);

      // Incremental scanSwarms cache: second call returns identical cached summary and reflects subsequent board append
      const scan1 = await store.scanSwarms();
      assert.equal(scan1.length, 1);
      assert.equal(scan1[0].headSeq, 260);
      const scan2 = await store.scanSwarms();
      assert.strictEqual(scan2[0], scan1[0], 'Expected unchanged historical swarm summary to hit incremental cache');

      // Append a new board message -> cache invalidates automatically
      await appendJsonl(path.join(swarmDir, 'board.jsonl'), [
        { seq: 261, agent: 'coordinator', text: 'Fresh post', time: '2026-11-27 22:05:00' },
      ]);
      const scan3 = await store.scanSwarms();
      assert.equal(scan3[0].headSeq, 261);
    });
  });

  test('P1 #8 & P2 #20: enforces opaque composite swarmId, disambiguates duplicate roots, rejects raw paths, and blocks symlink/junction escapes', async () => {
    await withTempHome(async (homeDir, cliDir) => {
      const ideDir = path.join(homeDir, '.gemini', 'antigravity');
      await fs.mkdir(path.join(ideDir, 'brain'), { recursive: true });

      const dupConvId = 'shared-conv-id';
      const uniqueConvId = 'only-in-cli';
      const cliSwarmDir = path.join(cliDir, 'brain', dupConvId, '.system_generated', 'swarm');
      const ideSwarmDir = path.join(ideDir, 'brain', dupConvId, '.system_generated', 'swarm');
      const uniqueSwarmDir = path.join(cliDir, 'brain', uniqueConvId, '.system_generated', 'swarm');

      await writeJson(path.join(cliSwarmDir, 'members.json'), {
        title: 'CLI Root Swarm',
        members: { coordinator: { conversation_id: dupConvId, role: 'coordinator', phase: 'RUNNING' } },
      });
      await writeJson(path.join(ideSwarmDir, 'members.json'), {
        title: 'IDE Root Swarm',
        members: { coordinator: { conversation_id: dupConvId, role: 'coordinator', phase: 'RUNNING' } },
      });
      await writeJson(path.join(uniqueSwarmDir, 'members.json'), {
        title: 'Unique CLI Swarm',
        members: {
          coordinator: { conversation_id: uniqueConvId, role: 'coordinator', phase: 'RUNNING' },
          narrator: { conversation_id: 'conv-narr-esc', role: 'worker', phase: 'RUNNING' },
          worker: { conversation_id: 'conv-work-esc', role: 'worker', phase: 'RUNNING' },
        },
      });

      // Create outside secret directories and link them via directory junctions (works on unprivileged Windows + POSIX)
      const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-outside-secret-'));
      try {
        const outsideSwarmConv = path.join(outsideRoot, 'outside-conv');
        await writeJson(path.join(outsideSwarmConv, '.system_generated', 'swarm', 'members.json'), {
          title: 'ESCAPED SWARM',
          members: { coordinator: { conversation_id: 'escaped-conv', role: 'coordinator' } },
        });
        const outsideNarratorView = path.join(outsideRoot, 'outside-narrator-view');
        await writeJson(path.join(outsideNarratorView, 'view.json'), {
          headline: 'LEAKED OUTSIDE SECRET',
          phase: 'leaked',
        });
        const outsideWorkerLogs = path.join(outsideRoot, 'outside-logs');
        await writeJsonl(path.join(outsideWorkerLogs, 'transcript.jsonl'), [
          { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'LEAKED TRANSCRIPT' },
        ]);

        const linkType = process.platform === 'win32' ? 'junction' : 'dir';
        await fs.symlink(outsideSwarmConv, path.join(cliDir, 'brain', 'escaped-conv'), linkType);
        await fs.mkdir(path.join(cliDir, 'brain', 'conv-narr-esc'), { recursive: true });
        await fs.symlink(
          outsideNarratorView,
          path.join(cliDir, 'brain', 'conv-narr-esc', 'swarm_view'),
          linkType,
        );
        await fs.mkdir(path.join(cliDir, 'brain', 'conv-work-esc', '.system_generated'), {
          recursive: true,
        });
        await fs.symlink(
          outsideWorkerLogs,
          path.join(cliDir, 'brain', 'conv-work-esc', '.system_generated', 'logs'),
          linkType,
        );

        const store = new SwarmStore({ homeDir });
        const summaries = await store.scanSwarms();
        const ids = summaries.map((s) => s.id).sort();

        // Both duplicate-root swarms discovered under distinct composite IDs; escaped symlink swarm excluded!
        assert.deepEqual(ids, [
          `antigravity-cli:${uniqueConvId}`,
          `antigravity-cli:${dupConvId}`,
          `antigravity:${dupConvId}`,
        ]);

        // Ambiguous bare ID rejected; composite IDs resolve to their exact roots
        assert.equal(await store.getSnapshot(dupConvId), null);
        assert.equal(await store.getMemberTranscript(dupConvId, 'coordinator'), null);
        assert.equal(
          must(await store.getSnapshot(`antigravity-cli:${dupConvId}`)).summary.title,
          'CLI Root Swarm',
        );
        assert.equal(
          must(await store.getSnapshot(`antigravity:${dupConvId}`)).summary.title,
          'IDE Root Swarm',
        );

        // Unambiguous bare ID still resolves cleanly
        const uniqueSnap = must(await store.getSnapshot(uniqueConvId), 'uniqueSnap');
        assert.equal(uniqueSnap.summary.id, `antigravity-cli:${uniqueConvId}`);

        // Escaped narrator fallback view.json and escaped worker transcript.jsonl are BLOCKED!
        assert.equal(uniqueSnap.narrator.view, null);
        assert.equal(uniqueSnap.narrator.sourceDir, null);
        const escWorker = must(uniqueSnap.members.find((m) => m.name === 'worker'));
        assert.equal(escWorker.steps, 0);
        assert.equal(escWorker.statusConfidence, 'unknown');
        assert.equal(escWorker.canResumeSafely, false);

        const escTranscript = must(await store.getMemberTranscript(uniqueConvId, 'worker'));
        assert.equal(escTranscript.exists, false);

        // Escaped swarm cannot be resolved even by composite ID
        assert.equal(await store.getSnapshot('antigravity-cli:escaped-conv'), null);

        // Raw filesystem paths are REJECTED by getSnapshot/getMemberTranscript, but allowed via explicit internal helper
        assert.equal(await store.getSnapshot(cliSwarmDir), null);
        assert.equal(await store.getMemberTranscript(cliSwarmDir, 'coordinator'), null);
        const directSnap = must(await store.getSnapshotFromDir(cliSwarmDir), 'directSnap');
        assert.equal(directSnap.summary.title, 'CLI Root Swarm');
        const directTr = must(
          await store.getMemberTranscriptFromDir(cliSwarmDir, 'coordinator'),
          'directTr',
        );
        assert.equal(directTr.memberName, 'coordinator');
      } finally {
        await fs.rm(outsideRoot, { recursive: true, force: true });
      }
    });
  });

  test('P2 #10 & P2 #16: handles duplicate seq (1,1,2), split 2/3/4-byte UTF-8 appends, concurrent snapshots, exact LF transcript boundary, and oversized final record', async () => {
    await withTempHome(async (homeDir, appDir) => {
      const coordId = 'swarm-p2-16';
      const swarmDir = path.join(appDir, 'brain', coordId, '.system_generated', 'swarm');
      const boardPath = path.join(swarmDir, 'board.jsonl');

      await writeJson(path.join(swarmDir, 'members.json'), {
        title: 'Board & Transcript Edge Cases',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'WAITING', killed: false },
          'lf-aligned': { conversation_id: 'conv-lf', role: 'worker', phase: 'WAITING', killed: false },
          'giant-last': { conversation_id: 'conv-giant', role: 'worker', phase: 'WAITING', killed: false },
        },
      });

      // Static board with embedded duplicate seq 1, 1, 2 -> MUST NOT abort and drop post 2!
      await writeJsonl(boardPath, [
        { seq: 1, agent: 'coordinator', text: 'first v1', time: '2026-11-27 22:00:00' },
        { seq: 1, agent: 'coordinator', text: 'first v2 replaced', time: '2026-11-27 22:00:01' },
        { seq: 2, agent: 'coordinator', text: 'second post must survive', time: '2026-11-27 22:00:02' },
      ]);

      // Exact LF-aligned transcript window: craft file where (size - tailBytes) lands right after '\n'
      const tailWindow = 512;
      const lfPath = path.join(appDir, 'brain', 'conv-lf', '.system_generated', 'logs', 'transcript.jsonl');
      await fs.mkdir(path.dirname(lfPath), { recursive: true });
      const tailRecord = `${JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Exact LF boundary record',
      })}\n`;
      const tailRecordBytes = Buffer.byteLength(tailRecord, 'utf8');
      // Add a second line so total tail section equals EXACTLY `tailWindow` bytes
      const padNeeded = tailWindow - tailRecordBytes;
      const fillerTemplate = (n: number) =>
        `${JSON.stringify({ step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'x'.repeat(n) })}\n`;
      const baseFillerLen = Buffer.byteLength(fillerTemplate(0), 'utf8');
      const secondLine = fillerTemplate(padNeeded - baseFillerLen);
      assert.equal(Buffer.byteLength(tailRecord + secondLine, 'utf8'), tailWindow);
      const prefixLine = `${JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'prefix '.repeat(40) })}\n`;
      await fs.writeFile(lfPath, prefixLine + tailRecord + secondLine, 'utf8');

      // Oversized final record (> tailWindow bytes with no trailing complete JSON inside tail) -> statusConfidence unknown
      const giantPath = path.join(appDir, 'brain', 'conv-giant', '.system_generated', 'logs', 'transcript.jsonl');
      await fs.mkdir(path.dirname(giantPath), { recursive: true });
      const giantLine = `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'G'.repeat(tailWindow * 3),
      })}\n`;
      await fs.writeFile(
        giantPath,
        `${JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'earlier' })}\n${giantLine}`,
        'utf8',
      );

      const store = new SwarmStore({ homeDir, transcriptTailBytes: tailWindow });
      const snap1 = must(await store.getSnapshot(coordId), 'snap1');

      // Duplicate seq 1, 1, 2 preserved post 2!
      assert.equal(snap1.boardHeadSeq, 2);
      assert.deepEqual(
        snap1.posts.map((p) => ({ seq: p.seq, text: p.text })),
        [
          { seq: 1, text: 'first v2 replaced' },
          { seq: 2, text: 'second post must survive' },
        ],
      );

      // Exact LF-aligned tail record was NOT skipped -> PLANNER_RESPONSE found -> confirmed!
      const lfMember = must(snap1.members.find((m) => m.name === 'lf-aligned'));
      assert.equal(lfMember.status, 'waiting');
      assert.equal(lfMember.statusConfidence, 'confirmed');
      assert.equal(lfMember.canResumeSafely, true);
      assert.equal(lfMember.activity, 'Exact LF boundary record');

      // Oversized final record marks statusConfidence: unknown and canResumeSafely: false
      const giantMember = must(snap1.members.find((m) => m.name === 'giant-last'));
      assert.equal(giantMember.status, 'working');
      assert.equal(giantMember.statusConfidence, 'unknown');
      assert.equal(giantMember.canResumeSafely, false);

      // Split 2-byte (Привет), 3-byte (—日本語), and 4-byte (🚀🎉) UTF-8 across raw byte appends
      const multiByteLine = Buffer.from(
        `${JSON.stringify({ seq: 3, agent: 'coordinator', text: 'Привет — 日本語 🚀🎉', time: '2026-11-27 22:00:03' })}\n`,
        'utf8',
      );
      for (let i = 0; i < multiByteLine.length; i += 3) {
        await fs.appendFile(boardPath, multiByteLine.subarray(i, Math.min(i + 3, multiByteLine.length)));
        await store.getSnapshot(coordId);
      }
      const snapUtf8 = must(await store.getSnapshot(coordId), 'snapUtf8');
      assert.equal(snapUtf8.boardHeadSeq, 3);
      assert.equal(snapUtf8.posts[2].text, 'Привет — 日本語 🚀🎉');

      // Concurrent getSnapshot calls serialized cleanly via per-file lock without races/duplicates
      await appendJsonl(boardPath, [
        { seq: 4, agent: 'coordinator', text: 'concurrent #4', time: '2026-11-27 22:00:04' },
        { seq: 4, agent: 'coordinator', text: 'concurrent #4 dup', time: '2026-11-27 22:00:04' },
        { seq: 5, agent: 'coordinator', text: 'concurrent #5', time: '2026-11-27 22:00:05' },
      ]);
      const concurrent = await Promise.all(
        Array.from({ length: 10 }, () => store.getSnapshot(coordId)),
      );
      for (const s of concurrent) {
        const res = must(s, 'concurrent snap');
        assert.equal(res.boardHeadSeq, 5);
        assert.deepEqual(
          res.posts.map((p) => p.seq),
          [1, 2, 3, 4, 5],
        );
        assert.equal(res.posts[3].text, 'concurrent #4 dup');
      }
    });
  });
});
