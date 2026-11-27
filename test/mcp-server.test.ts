import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  fileUriToFsPath,
  normalizeFsPath,
  pathsMatchOrContained,
  capSnapshotToBytes,
  type SwarmSnapshotResult
} from '../src/mcp/mcp-server.ts';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_SERVER_PATH = path.join(REPO_ROOT, 'dist', 'mcp-server.mjs');

interface RpcResponse {
  jsonrpc: string;
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const res = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: 15000,
    encoding: 'utf8'
  });
  return res.stdout ?? '';
}

function toAgyMemberWorkspacePath(fsPath: string): string {
  const fwd = fsPath.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(fwd)) {
    return `/${fwd}`;
  }
  return fwd;
}

function makeFixtureEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir
  };
  delete env.ANTIGRAVITY_APP_DATA_DIR;
  return env;
}

async function runCliProcess(
  args: string[],
  homeDir: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_SERVER_PATH, '--cli', ...args], {
      env: makeFixtureEnv(homeDir),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function runNdjsonSession(
  messages: string[],
  homeDir: string
): Promise<{ responses: RpcResponse[]; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_SERVER_PATH], {
      env: makeFixtureEnv(homeDir),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const responses = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RpcResponse);
      resolve({ responses, stderr, code });
    });

    for (const m of messages) {
      child.stdin.write(`${m}\n`);
    }
    child.stdin.end();
  });
}

function frameContentLength(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'latin1');
  return Buffer.concat([header, body]);
}

function parseContentLengthFrames(raw: Buffer): { frames: RpcResponse[]; rawByteLengths: number[] } {
  const frames: RpcResponse[] = [];
  const rawByteLengths: number[] = [];
  let buf = raw;
  while (buf.length > 0) {
    const sepIdx = buf.indexOf('\r\n\r\n');
    assert.notEqual(sepIdx, -1, 'Expected Content-Length header separator in response');
    const header = buf.subarray(0, sepIdx).toString('latin1');
    const match = /^Content-Length:\s*(\d+)$/im.exec(header);
    if (!match) {
      throw new Error(`Missing Content-Length header: ${header}`);
    }
    const len = Number(match[1]);
    const bodyStart = sepIdx + 4;
    const bodyBuf = buf.subarray(bodyStart, bodyStart + len);
    assert.equal(bodyBuf.length, len, 'Truncated Content-Length body');
    rawByteLengths.push(len);
    frames.push(JSON.parse(bodyBuf.toString('utf8')) as RpcResponse);
    buf = buf.subarray(bodyStart + len);
  }
  return { frames, rawByteLengths };
}

async function runContentLengthSession(
  payloads: unknown[],
  homeDir: string
): Promise<{ frames: RpcResponse[]; rawByteLengths: number[]; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_SERVER_PATH], {
      env: makeFixtureEnv(homeDir),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const outChunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const full = Buffer.concat(outChunks);
      const { frames, rawByteLengths } = parseContentLengthFrames(full);
      resolve({ frames, rawByteLengths, stderr, code });
    });

    // Write frames split into uneven chunks to test partial-frame buffering
    const combined = Buffer.concat(payloads.map((p) => frameContentLength(p)));
    const chunkSize = 19;
    for (let offset = 0; offset < combined.length; offset += chunkSize) {
      child.stdin.write(combined.subarray(offset, Math.min(offset + chunkSize, combined.length)));
    }
    child.stdin.end();
  });
}

describe('agy_swarm_bridge MCP server and --cli mode', () => {
  let tmpRoot = '';
  let fakeHome = '';
  let emptyHome = '';
  let baseRepo = '';
  let wtA = '';
  let wtB = '';
  let wtClean = '';
  let branchClone = '';
  let brokenWtDir = '';
  let appDir = '';

  const ACTIVE_SWARM_ID = 'swarm-active-01';
  const HIST_SWARM_ID = 'swarm-hist-02';
  const CLEAN_SWARM_ID = 'swarm-clean-03';
  const BIG_SWARM_ID = 'swarm-big-04';
  const BRANCH_SWARM_ID = 'swarm-branch-05';
  const RESTALL_SWARM_ID = 'swarm-restall-06';
  const WTERR_SWARM_ID = 'swarm-wterr-07';

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-mcp-bridge-test-'));
    fakeHome = path.join(tmpRoot, 'home-main');
    emptyHome = path.join(tmpRoot, 'home-empty');
    baseRepo = path.join(tmpRoot, 'repo');
    wtA = path.join(tmpRoot, 'wt-worker-a');
    wtB = path.join(tmpRoot, 'wt-worker-b');
    wtClean = path.join(tmpRoot, 'wt-worker-clean');
    branchClone = path.join(tmpRoot, 'clone-worker-branch');
    brokenWtDir = path.join(tmpRoot, 'wt-broken-nongit');

    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(emptyHome, { recursive: true });
    await fs.mkdir(baseRepo, { recursive: true });
    await fs.mkdir(brokenWtDir, { recursive: true });

    // Create a fake agy-fast CLI binary in fakeHome for auto-detection tests
    const agyFastBin = path.join(fakeHome, '.gemini', 'config', 'plugins', 'agy-fast', 'dist', 'mcp-server.mjs');
    await fs.mkdir(path.dirname(agyFastBin), { recursive: true });
    await fs.writeFile(agyFastBin, '// stub agy-fast cli\n', 'utf8');

    // Initialize temp git repo + 3 share worktrees
    await runGit(['init', '-b', 'main'], baseRepo);
    await runGit(['config', 'user.email', 'test@example.com'], baseRepo);
    await runGit(['config', 'user.name', 'Test User'], baseRepo);
    await fs.mkdir(path.join(baseRepo, 'src'), { recursive: true });
    await fs.writeFile(path.join(baseRepo, 'src', 'shared.ts'), 'export const v = 1;\n', 'utf8');
    await fs.writeFile(path.join(baseRepo, 'src', 'base.ts'), 'export const base = true;\n', 'utf8');
    await runGit(['add', '.'], baseRepo);
    await runGit(['commit', '-m', 'initial'], baseRepo);

    // Worktree A: 1 committed change ahead touching src/shared.ts + src/a.ts
    await runGit(['worktree', 'add', '-b', 'feat/worker-a', wtA], baseRepo);
    await fs.writeFile(path.join(wtA, 'src', 'shared.ts'), 'export const v = 2; // from A\n', 'utf8');
    await fs.writeFile(path.join(wtA, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await runGit(['add', '.'], wtA);
    await runGit(['commit', '-m', 'worker-a changes'], wtA);

    // Worktree B: dirty modification on src/shared.ts (collision with worker-a!) + untracked file
    await runGit(['worktree', 'add', '-b', 'feat/worker-b', wtB], baseRepo);
    await fs.writeFile(path.join(wtB, 'src', 'shared.ts'), 'export const v = 3; // from B\n', 'utf8');
    await fs.writeFile(path.join(wtB, 'src', 'untracked.ts'), 'export const u = 1;\n', 'utf8');

    // Worktree Clean: zero dirty, zero untracked, zero ahead commits
    await runGit(['worktree', 'add', '-b', 'feat/worker-clean', wtClean], baseRepo);

    // Isolated branch clone: clone from baseRepo, commit 1 ahead in clone,
    // and advance baseRepo separately so baseRepo HEAD is NOT in the clone's object store!
    await runGit(['clone', baseRepo, branchClone], tmpRoot);
    await runGit(['config', 'user.email', 'test@example.com'], branchClone);
    await runGit(['config', 'user.name', 'Test User'], branchClone);
    await fs.writeFile(path.join(branchClone, 'src', 'isolated.ts'), 'export const iso = 1;\n', 'utf8');
    await runGit(['add', '.'], branchClone);
    await runGit(['commit', '-m', 'isolated branch commit'], branchClone);

    await fs.writeFile(path.join(baseRepo, 'src', 'base.ts'), 'export const base = 2;\n', 'utf8');
    await runGit(['add', '.'], baseRepo);
    await runGit(['commit', '-m', 'advance baseRepo'], baseRepo);

    // Reset clean worktree to new baseRepo HEAD so clean worktree stays at 0 ahead / 0 behind
    await runGit(['reset', '--hard', 'main'], wtClean);

    // Build fake ~/.gemini/antigravity-cli structure
    appDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    await fs.mkdir(path.join(appDir, 'cache'), { recursive: true });
    await fs.mkdir(path.join(appDir, 'brain'), { recursive: true });

    const baseRepoUri = pathToFileURL(baseRepo).href;
    await fs.writeFile(
      path.join(appDir, 'cache', 'conversation_metadata.json'),
      JSON.stringify({
        conversations: {
          [ACTIVE_SWARM_ID]: {
            summary: {
              ID: ACTIVE_SWARM_ID,
              Title: 'Active Plugin Swarm',
              UpdatedAt: '2026-11-27T21:00:00Z',
              WorkspaceURIs: [baseRepoUri]
            }
          },
          [HIST_SWARM_ID]: {
            summary: {
              ID: HIST_SWARM_ID,
              Title: 'Old Completed Swarm',
              UpdatedAt: '2026-11-25T10:00:00Z',
              WorkspaceURIs: [baseRepoUri]
            }
          },
          [CLEAN_SWARM_ID]: {
            summary: {
              ID: CLEAN_SWARM_ID,
              Title: 'Clean Worktree Swarm',
              UpdatedAt: '2026-11-27T20:00:00Z',
              WorkspaceURIs: [baseRepoUri]
            }
          },
          [BIG_SWARM_ID]: {
            summary: {
              ID: BIG_SWARM_ID,
              Title: 'Huge Board Swarm',
              UpdatedAt: '2026-11-27T19:00:00Z',
              WorkspaceURIs: ['file:///tmp/other-project']
            }
          }
        }
      }),
      'utf8'
    );

    await fs.writeFile(
      path.join(appDir, 'cache', 'last_conversations.json'),
      JSON.stringify({ [baseRepo]: ACTIVE_SWARM_ID }),
      'utf8'
    );

    // Helper to create swarm dir + member transcripts
    const writeTranscript = async (convId: string, lines: Record<string, unknown>[]) => {
      const logDir = path.join(appDir, 'brain', convId, '.system_generated', 'logs');
      await fs.mkdir(logDir, { recursive: true });
      await fs.writeFile(
        path.join(logDir, 'transcript.jsonl'),
        `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
        'utf8'
      );
    };

    // 1. Active swarm
    const activeSwarmDir = path.join(appDir, 'brain', ACTIVE_SWARM_ID, '.system_generated', 'swarm');
    await fs.mkdir(activeSwarmDir, { recursive: true });
    await fs.writeFile(
      path.join(activeSwarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: ACTIVE_SWARM_ID }),
      'utf8'
    );
    await fs.writeFile(
      path.join(activeSwarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'Ship MCP Bridge', line: 'Build and audit worktrees.' },
        tasks: { 'worker-a': 'Edit A', 'worker-b': 'Edit B' },
        threads: [{ id: 't1', title: 'Core' }]
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(activeSwarmDir, 'view.json'),
      JSON.stringify({ headline: '2 workers active, 1 quota hit', phase: 'executing', attention: [{ id: 'a1' }] }),
      'utf8'
    );
    await fs.writeFile(
      path.join(activeSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Active Plugin Swarm',
        members: {
          coordinator: {
            conversation_id: ACTIVE_SWARM_ID,
            role: 'coordinator',
            model: 'gemini-4-carbon-high',
            workspace_mode: 'inherit',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 3,
            killed: false
          },
          'worker-a': {
            conversation_id: 'conv-worker-a',
            role: 'worker',
            added_by: 'coordinator',
            model: 'gemini-4-neon-xhigh',
            workspace_mode: 'share',
            workspace: toAgyMemberWorkspacePath(wtA),
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 2,
            killed: false
          },
          'worker-b': {
            conversation_id: 'conv-worker-b',
            role: 'worker',
            added_by: 'coordinator',
            model: 'gemini-4-carbon-high',
            workspace_mode: 'share',
            workspace: toAgyMemberWorkspacePath(wtB),
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 3,
            killed: false
          },
          'worker-quota': {
            conversation_id: 'conv-worker-quota',
            role: 'worker',
            added_by: 'coordinator',
            model: 'gemini-4-neon-xhigh',
            workspace_mode: 'inherit',
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 1,
            killed: false
          }
        }
      }),
      'utf8'
    );

    const activeBoard = [
      {
        seq: 1,
        agent: 'coordinator',
        kind: 'brief',
        text: '@worker-a @worker-b start work; post [done] when finished and watch for [stall] alerts',
        time: '2026-11-27 21:00:00'
      },
      { seq: 2, agent: 'worker-a', text: '@coordinator [done] committed feat/worker-a', time: '2026-11-27 21:02:00' },
      { seq: 3, agent: 'worker-b', channel: 'review', text: '@worker-a checking shared.ts (mentions [stall] in prose only)', time: '2026-11-27 21:03:00' }
    ];
    await fs.writeFile(
      path.join(activeSwarmDir, 'board.jsonl'),
      `${activeBoard.map((b) => JSON.stringify(b)).join('\n')}\n`,
      'utf8'
    );

    await writeTranscript(ACTIVE_SWARM_ID, [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T21:00:05Z',
        tool_calls: [{ name: 'swarm_wait', args: { since: '3' } }]
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-27T21:00:06Z',
        content: 'Waiting for mentions'
      }
    ]);
    await writeTranscript('conv-worker-a', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T21:01:00Z',
        model: 'gemini-4-neon-xhigh',
        thinking: 'Implementing worker A changes',
        tool_calls: [{ name: 'run_command', args: { toolSummary: '"Run unit tests"' } }]
      }
    ]);
    await writeTranscript('conv-worker-b', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T21:03:00Z',
        tool_calls: [{ name: 'swarm_wait', args: { since: '3' } }]
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-27T21:03:01Z',
        content: 'Waiting for a message'
      }
    ]);
    await writeTranscript('conv-worker-quota', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T21:01:00Z',
        tool_calls: [{ name: 'read_file', args: { Path: 'src/index.ts' } }]
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'ERROR',
        created_at: '2026-11-27T21:01:30Z',
        error: 'HTTP 429 RESOURCE_EXHAUSTED: model quota exceeded'
      }
    ]);

    // 2. Historical swarm (all workers killed)
    const histSwarmDir = path.join(appDir, 'brain', HIST_SWARM_ID, '.system_generated', 'swarm');
    await fs.mkdir(histSwarmDir, { recursive: true });
    await fs.writeFile(
      path.join(histSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Old Completed Swarm',
        members: {
          coordinator: {
            conversation_id: HIST_SWARM_ID,
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false
          },
          'old-worker': {
            conversation_id: 'conv-old-worker',
            role: 'worker',
            phase: 'KILLED',
            killed: true
          }
        }
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(histSwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', text: '[done] finished', time: '2026-11-25 10:00:00' })}\n`,
      'utf8'
    );

    // 3. Clean worktree swarm (safeToKillAll === true)
    const cleanSwarmDir = path.join(appDir, 'brain', CLEAN_SWARM_ID, '.system_generated', 'swarm');
    await fs.mkdir(cleanSwarmDir, { recursive: true });
    await fs.writeFile(
      path.join(cleanSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Clean Worktree Swarm',
        members: {
          coordinator: {
            conversation_id: CLEAN_SWARM_ID,
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false
          },
          'worker-clean': {
            conversation_id: 'conv-worker-clean',
            role: 'worker',
            workspace_mode: 'share',
            workspace: toAgyMemberWorkspacePath(wtClean),
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false
          }
        }
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(cleanSwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'worker-clean', text: '@coordinator [done] nothing pending', time: '2026-11-27 20:00:00' })}\n`,
      'utf8'
    );

    // 4. Huge board swarm (>80KB board.jsonl) to verify <=16KB snapshot cap
    const bigSwarmDir = path.join(appDir, 'brain', BIG_SWARM_ID, '.system_generated', 'swarm');
    await fs.mkdir(bigSwarmDir, { recursive: true });
    await fs.writeFile(
      path.join(bigSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Huge Board Swarm',
        members: {
          coordinator: { conversation_id: BIG_SWARM_ID, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'chatter-bot': { conversation_id: 'conv-chatter', role: 'worker', phase: 'RUNNING', wake_mode: 'working', killed: false }
        }
      }),
      'utf8'
    );
    const bigLines: string[] = [];
    for (let i = 1; i <= 90; i++) {
      bigLines.push(
        JSON.stringify({
          seq: i,
          agent: 'chatter-bot',
          text: `Message #${i}: ${'Lorem ipsum dolor sit amet, привет мир! '.repeat(35)}`,
          time: '2026-11-27 19:00:00'
        })
      );
    }
    await fs.writeFile(path.join(bigSwarmDir, 'board.jsonl'), `${bigLines.join('\n')}\n`, 'utf8');

    // 5. Isolated branch clone swarm (baseRepo moved ahead after clone)
    const branchSwarmDir = path.join(appDir, 'brain', BRANCH_SWARM_ID, '.system_generated', 'swarm');
    await fs.mkdir(branchSwarmDir, { recursive: true });
    await fs.writeFile(
      path.join(branchSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Isolated Branch Clone Swarm',
        members: {
          coordinator: { conversation_id: BRANCH_SWARM_ID, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'branch-worker': {
            conversation_id: 'conv-branch-worker',
            role: 'worker',
            workspace_mode: 'branch',
            workspace: toAgyMemberWorkspacePath(branchClone),
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false
          }
        }
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(branchSwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'branch-worker', text: '@coordinator [done] isolated commit', time: '2026-11-27 20:30:00' })}\n`,
      'utf8'
    );

    // 6. Resolved [stall] followed by implicit all-waiting stall re-detection
    const restallDir = path.join(appDir, 'brain', RESTALL_SWARM_ID, '.system_generated', 'swarm');
    await fs.mkdir(restallDir, { recursive: true });
    await fs.writeFile(
      path.join(restallDir, 'members.json'),
      JSON.stringify({
        title: 'Re-Stalled Swarm',
        members: {
          coordinator: { conversation_id: RESTALL_SWARM_ID, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          monitor: { conversation_id: 'conv-restall-mon', role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'idle-worker': { conversation_id: 'conv-restall-w', role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false }
        }
      }),
      'utf8'
    );
    const restallBoard = [
      { seq: 1, agent: 'monitor', text: '@coordinator [stall] earlier stall', time: '2026-11-27 20:40:00' },
      { seq: 2, agent: 'idle-worker', text: '@coordinator resumed briefly then parked again', time: '2026-11-27 20:41:00' }
    ];
    await fs.writeFile(
      path.join(restallDir, 'board.jsonl'),
      `${restallBoard.map((b) => JSON.stringify(b)).join('\n')}\n`,
      'utf8'
    );

    // 7. Existing non-git worktree directory => wt.error => safeToKillAll: false
    const wtErrDir = path.join(appDir, 'brain', WTERR_SWARM_ID, '.system_generated', 'swarm');
    await fs.mkdir(wtErrDir, { recursive: true });
    await fs.writeFile(
      path.join(wtErrDir, 'members.json'),
      JSON.stringify({
        title: 'Broken Worktree Swarm',
        members: {
          coordinator: { conversation_id: WTERR_SWARM_ID, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'broken-wt': {
            conversation_id: 'conv-broken-wt',
            role: 'worker',
            workspace_mode: 'share',
            workspace: toAgyMemberWorkspacePath(brokenWtDir),
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false
          }
        }
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(wtErrDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'broken-wt', text: '@coordinator [done] finished', time: '2026-11-27 20:45:00' })}\n`,
      'utf8'
    );
  });

  after(async () => {
    if (tmpRoot) {
      try {
        await runGit(['worktree', 'remove', '--force', wtA], baseRepo).catch(() => {});
        await runGit(['worktree', 'remove', '--force', wtB], baseRepo).catch(() => {});
        await runGit(['worktree', 'remove', '--force', wtClean], baseRepo).catch(() => {});
      } catch {
        // ignore cleanup errors
      }
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('normalizes Windows /C:/..., file:///..., and POSIX paths accurately', () => {
    assert.equal(fileUriToFsPath('file:///H:/repositories/my%20repo'), 'H:/repositories/my repo');
    assert.equal(fileUriToFsPath('file:///home/dev/project'), '/home/dev/project');
    assert.equal(normalizeFsPath('/C:/Users/dev/worktrees/s1').replace(/\\/g, '/'), 'C:/Users/dev/worktrees/s1');
    assert.equal(pathsMatchOrContained('H:\\repositories\\app', 'file:///h:/repositories/app/src'), true);
    assert.equal(pathsMatchOrContained('H:/repositories/app', 'H:/repositories/app2'), false);
    assert.equal(pathsMatchOrContained('/tmp/project', '/tmp/project/sub'), true);
    assert.equal(pathsMatchOrContained('/tmp/project', '/tmp/project-other'), false);
  });

  it('hard-caps snapshots to <= 16384 UTF-8 bytes even with huge payloads', () => {
    const huge: SwarmSnapshotResult = {
      swarmId: 'big',
      title: 'Big',
      backend: 'local',
      workspacePaths: [],
      active: true,
      headSeq: 100,
      updatedAt: null,
      channels: ['main'],
      plan: null,
      narrator: null,
      counts: { total: 2, working: 1, waiting: 1, stopped: 0, killed: 0 },
      systemAttention: [],
      members: [],
      messages: Array.from({ length: 80 }, (_, idx) => ({
        seq: idx + 1,
        agent: 'worker',
        text: 'Ж'.repeat(600),
        time: '2026-11-27 12:00:00',
        channel: 'main',
        mentions: [],
        done: false,
        stall: false
      })),
      truncated: false
    };
    const capped = capSnapshotToBytes(huge, 16384);
    assert.ok(Buffer.byteLength(capped.json, 'utf8') <= 16384);
    assert.equal(capped.snapshot.truncated, true);
  });

  it('handles NDJSON MCP stdio lifecycle and all 5 tools cleanly', async () => {
    const requests = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'swarm_list', arguments: { workspacePath: baseRepo } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'swarm_list', arguments: { workspacePath: baseRepo, includeHistorical: true } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'swarm_snapshot', arguments: { swarmId: ACTIVE_SWARM_ID, channel: 'review' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'swarm_snapshot', arguments: { swarmId: BIG_SWARM_ID, tailMessages: 90 } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'swarm_worker_transcript', arguments: { swarmId: ACTIVE_SWARM_ID, memberName: 'worker-quota', maxSteps: 10 } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'swarm_worker_transcript', arguments: { swarmId: ACTIVE_SWARM_ID, memberName: 'worker-b', maxSteps: 10 } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'swarm_worktree_audit', arguments: { swarmId: ACTIVE_SWARM_ID, baseRepoPath: baseRepo } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'swarm_worktree_audit', arguments: { swarmId: CLEAN_SWARM_ID, baseRepoPath: baseRepo } } }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'swarm_brief_builder',
          arguments: {
            name: 'api-author',
            goal: 'Implement endpoints',
            ownedPaths: ['src/api.ts', 'test/api.test.ts'],
            model: 'gemini-4-neon-xhigh',
            workspaceMode: 'share',
            reviewer: 'rev-core',
            includeAgyFast: true
          }
        }
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'unknown/method' }),
      JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'does_not_exist', arguments: {} } }),
      JSON.stringify({ foo: 'bar' }),
      '{bad json'
    ];

    const { responses, code } = await runNdjsonSession(requests, fakeHome);
    assert.equal(code, 0);

    // notifications/initialized must NOT emit a response (16 responses total for 17 lines)
    assert.equal(responses.length, 16);
    const byId = new Map<string | number | null, RpcResponse>();
    const nullIdErrors: number[] = [];
    for (const r of responses) {
      if (r.id === null && r.error) {
        nullIdErrors.push(r.error.code);
      } else {
        byId.set(r.id, r);
      }
    }

    // 1. initialize
    const init = byId.get(1)!;
    assert.equal(init.result?.protocolVersion, '2024-11-05');
    assert.equal((init.result?.serverInfo as { name: string }).name, 'agy_swarm_bridge');

    // 2. ping
    assert.deepEqual(byId.get(2)?.result, {});

    // 3. tools/list
    const tools = (byId.get(3)?.result?.tools as Array<{ name: string }>).map((t) => t.name);
    assert.deepEqual(tools, [
      'swarm_list',
      'swarm_snapshot',
      'swarm_worker_transcript',
      'swarm_worktree_audit',
      'swarm_brief_builder'
    ]);

    const parseToolText = (id: number): Record<string, unknown> => {
      const content = byId.get(id)?.result?.content as Array<{ type: string; text: string }>;
      assert.equal(content[0].type, 'text');
      return JSON.parse(content[0].text) as Record<string, unknown>;
    };

    // 4 & 5. swarm_list active vs includeHistorical
    const activeOnly = parseToolText(4);
    const activeIds = (activeOnly.swarms as Array<{ swarmId: string }>).map((s) => s.swarmId);
    assert.ok(activeIds.includes(ACTIVE_SWARM_ID));
    assert.ok(activeIds.includes(CLEAN_SWARM_ID));
    assert.ok(!activeIds.includes(HIST_SWARM_ID));
    assert.ok(!activeIds.includes(BIG_SWARM_ID));

    const withHist = parseToolText(5);
    const withHistIds = (withHist.swarms as Array<{ swarmId: string }>).map((s) => s.swarmId);
    assert.ok(withHistIds.includes(HIST_SWARM_ID));

    // 6. swarm_snapshot channel filter + attention (brief/prose [done]/[stall] must NOT false-trigger)
    const snap = parseToolText(6) as unknown as SwarmSnapshotResult;
    assert.equal(snap.swarmId, ACTIVE_SWARM_ID);
    assert.equal(snap.messages.length, 1);
    assert.equal(snap.messages[0].channel, 'review');
    assert.equal(snap.messages[0].stall, false);
    assert.ok(snap.systemAttention.some((a) => a.kind === 'quota' && a.member === 'worker-quota'));
    assert.ok(!snap.systemAttention.some((a) => a.kind === 'stall'));
    const coordInSnap = snap.members.find((m) => m.name === 'coordinator')!;
    const workerAInSnap = snap.members.find((m) => m.name === 'worker-a')!;
    assert.equal(coordInSnap.donePosted, false);
    assert.equal(workerAInSnap.donePosted, true);

    // 7. swarm_snapshot <= 16KB hard cap
    const bigText = (byId.get(7)?.result?.content as Array<{ text: string }>)[0].text;
    assert.ok(Buffer.byteLength(bigText, 'utf8') <= 16384, `Snapshot exceeded 16KB: ${Buffer.byteLength(bigText, 'utf8')}`);
    const bigSnap = JSON.parse(bigText) as SwarmSnapshotResult;
    assert.equal(bigSnap.truncated, true);

    // 8 & 9. swarm_worker_transcript (quota error + swarm_wait waiting state)
    const quotaTx = parseToolText(8);
    assert.equal((quotaTx.failure as { kind: string }).kind, 'quota');
    const parkedTx = parseToolText(9);
    assert.equal(parkedTx.status, 'waiting');

    // 10. swarm_worktree_audit (ahead + dirty + untracked + collision -> safeToKillAll: false)
    const audit = parseToolText(10) as {
      safeToKillAll: boolean;
      unmergedMembers: string[];
      collisions: Array<{ filePath: string; members: string[] }>;
      worktrees: Array<{ name: string; exists: boolean; aheadCount: number; dirtyCount: number; untrackedCount: number; unmergedRisk: boolean }>;
    };
    assert.equal(audit.safeToKillAll, false);
    assert.deepEqual(audit.unmergedMembers.sort(), ['worker-a', 'worker-b']);
    assert.ok(
      audit.collisions.some(
        (c) => c.filePath === 'src/shared.ts' && c.members.includes('worker-a') && c.members.includes('worker-b')
      ),
      `Expected collision on src/shared.ts, got ${JSON.stringify(audit.collisions)}`
    );
    const wa = audit.worktrees.find((w) => w.name === 'worker-a')!;
    const wb = audit.worktrees.find((w) => w.name === 'worker-b')!;
    assert.equal(wa.exists, true);
    assert.equal(wa.aheadCount, 1);
    assert.equal(wa.dirtyCount, 0);
    assert.equal(wb.exists, true);
    assert.equal(wb.dirtyCount, 1);
    assert.equal(wb.untrackedCount, 1);

    // 11. swarm_worktree_audit on clean worktree -> safeToKillAll: true
    const cleanAudit = parseToolText(11) as { safeToKillAll: boolean; unmergedMembers: string[]; collisions: unknown[] };
    assert.equal(cleanAudit.safeToKillAll, true);
    assert.deepEqual(cleanAudit.unmergedMembers, []);
    assert.deepEqual(cleanAudit.collisions, []);

    // 12. swarm_brief_builder (auto-detected agy-fast from fakeHome)
    const briefOut = parseToolText(12) as { agyFastDetected: boolean; agyFastCliPath: string; brief: string; swarmAddArgs: { workspace: string; model: string } };
    assert.equal(briefOut.agyFastDetected, true);
    assert.ok(briefOut.agyFastCliPath.includes('agy-fast/dist/mcp-server.mjs'));
    assert.ok(briefOut.brief.includes('@rev-core'));
    assert.ok(briefOut.brief.includes('src/api.ts'));
    assert.equal(briefOut.swarmAddArgs.workspace, 'share');
    assert.equal(briefOut.swarmAddArgs.model, 'gemini-4-neon-xhigh');

    // 13, 14, 15, 16: JSON-RPC errors (-32601, -32602, -32600 without id, -32700 parse error)
    assert.equal(byId.get(13)?.error?.code, -32601);
    assert.equal(byId.get(14)?.error?.code, -32602);
    assert.deepEqual(nullIdErrors.sort((a, b) => a - b), [-32700, -32600]);
  });

  it('handles Content-Length framed stdio with UTF-8 multibyte text and chunked delivery', async () => {
    const payloads = [
      { jsonrpc: '2.0', id: 'init-cl', method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { jsonrpc: '2.0', id: 'ping-cl', method: 'ping' },
      {
        jsonrpc: '2.0',
        id: 'brief-cl',
        method: 'tools/call',
        params: {
          name: 'swarm_brief_builder',
          arguments: {
            name: 'ru-worker',
            goal: 'Реализовать модуль без жёстких путей',
            workspaceMode: 'inherit'
          }
        }
      }
    ];

    const { frames, rawByteLengths, code } = await runContentLengthSession(payloads, emptyHome);
    assert.equal(code, 0);
    // Notification emits nothing -> 3 frames
    assert.equal(frames.length, 3);
    assert.equal(frames[0].id, 'init-cl');
    assert.equal(frames[0].result?.protocolVersion, '2025-03-26');
    assert.equal(frames[1].id, 'ping-cl');
    assert.deepEqual(frames[1].result, {});
    assert.equal(frames[2].id, 'brief-cl');
    assert.equal(rawByteLengths[2], Buffer.byteLength(JSON.stringify(frames[2]), 'utf8'));

    const briefContent = JSON.parse((frames[2].result?.content as Array<{ text: string }>)[0].text) as {
      agyFastDetected: boolean;
      brief: string;
    };
    assert.equal(briefContent.agyFastDetected, false);
    assert.ok(briefContent.brief.includes('Реализовать модуль без жёстких путей'));
  });

  it('supports --cli mode across all 5 subcommands with --json and human output', async () => {
    const listRes = await runCliProcess(['list', '--workspace', baseRepo, '--json'], fakeHome);
    assert.equal(listRes.code, 0, listRes.stderr);
    const listJson = JSON.parse(listRes.stdout) as { swarms: Array<{ swarmId: string }> };
    assert.ok(listJson.swarms.some((s) => s.swarmId === ACTIVE_SWARM_ID));

    const snapRes = await runCliProcess(['snapshot', '--swarm', ACTIVE_SWARM_ID, '--since', '1', '--json'], fakeHome);
    assert.equal(snapRes.code, 0, snapRes.stderr);
    assert.ok(Buffer.byteLength(snapRes.stdout.trim(), 'utf8') <= 16384);
    const snapJson = JSON.parse(snapRes.stdout) as SwarmSnapshotResult;
    assert.equal(snapJson.messages.length, 2);

    const txRes = await runCliProcess(['transcript', '--swarm', ACTIVE_SWARM_ID, '--member', 'worker-a', '--json'], fakeHome);
    assert.equal(txRes.code, 0, txRes.stderr);
    const txJson = JSON.parse(txRes.stdout) as { memberName: string; status: string };
    assert.equal(txJson.memberName, 'worker-a');
    assert.equal(txJson.status, 'working');

    const auditRes = await runCliProcess(['audit', '--swarm', ACTIVE_SWARM_ID, '--base-repo', baseRepo, '--json'], fakeHome);
    assert.equal(auditRes.code, 0, auditRes.stderr);
    const auditJson = JSON.parse(auditRes.stdout) as { safeToKillAll: boolean; collisions: Array<{ filePath: string }> };
    assert.equal(auditJson.safeToKillAll, false);
    assert.equal(auditJson.collisions[0].filePath, 'src/shared.ts');

    const briefRes = await runCliProcess(
      ['brief', '--name', 'cli-worker', '--goal', 'Verify CLI brief', '--owned', 'src/a.ts,src/b.ts'],
      fakeHome
    );
    assert.equal(briefRes.code, 0, briefRes.stderr);
    assert.ok(briefRes.stdout.includes('You are `cli-worker`'));
    assert.ok(briefRes.stdout.includes('src/a.ts'));

    const badRes = await runCliProcess(['nonexistent'], fakeHome);
    assert.equal(badRes.code, 1);
    assert.ok(badRes.stderr.includes('Unknown --cli subcommand'));

    // Audit isolated branch clone where baseRepo advanced after clone
    const branchAuditRes = await runCliProcess(['audit', '--swarm', BRANCH_SWARM_ID, '--base-repo', baseRepo, '--json'], fakeHome);
    assert.equal(branchAuditRes.code, 0, branchAuditRes.stderr);
    const branchAudit = JSON.parse(branchAuditRes.stdout) as {
      safeToKillAll: boolean;
      unmergedMembers: string[];
      worktrees: Array<{ name: string; aheadCount: number; changedFiles: string[]; unmergedRisk: boolean }>;
    };
    assert.equal(branchAudit.safeToKillAll, false);
    assert.deepEqual(branchAudit.unmergedMembers, ['branch-worker']);
    assert.equal(branchAudit.worktrees[0].aheadCount, 1);
    assert.ok(branchAudit.worktrees[0].changedFiles.includes('src/isolated.ts'));

    // Re-stall detection after an earlier [stall] post was resolved
    const restallSnapRes = await runCliProcess(['snapshot', '--swarm', RESTALL_SWARM_ID, '--json'], fakeHome);
    assert.equal(restallSnapRes.code, 0, restallSnapRes.stderr);
    const restallSnap = JSON.parse(restallSnapRes.stdout) as SwarmSnapshotResult;
    assert.ok(
      restallSnap.systemAttention.some((a) => a.kind === 'stall' && a.severity === 'medium'),
      `Expected implicit all-waiting stall after resolved [stall], got ${JSON.stringify(restallSnap.systemAttention)}`
    );

    // Git inspection error on existing worktree => safeToKillAll: false
    const wtErrRes = await runCliProcess(['audit', '--swarm', WTERR_SWARM_ID, '--base-repo', baseRepo, '--json'], fakeHome);
    assert.equal(wtErrRes.code, 0, wtErrRes.stderr);
    const wtErrAudit = JSON.parse(wtErrRes.stdout) as {
      safeToKillAll: boolean;
      errorMembers: string[];
      summary: string;
      worktrees: Array<{ name: string; exists: boolean; error?: string }>;
    };
    assert.equal(wtErrAudit.safeToKillAll, false);
    assert.deepEqual(wtErrAudit.errorMembers, ['broken-wt']);
    assert.ok(Boolean(wtErrAudit.worktrees[0].error));
    assert.ok(wtErrAudit.summary.includes('Inspection failed'));
  });
});
