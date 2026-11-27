import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { PassThrough } from 'node:stream';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  fileUriToFsPath,
  normalizeFsPath,
  pathsMatchOrContained,
  capSnapshotToBytes,
  truncateText,
  truncateUtf8Bytes,
  McpStdioServer,
  SUPPORTED_PROTOCOL_VERSIONS,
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
  homeDir: string,
  options?: { cwd?: string }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_SERVER_PATH, '--cli', ...args], {
      cwd: options?.cwd,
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
      worktrees: Array<{ name: string; exists: boolean; statusVerified: boolean; ancestryVerified: boolean; unmergedRisk: boolean; error?: string }>;
    };
    assert.equal(wtErrAudit.safeToKillAll, false);
    assert.deepEqual(wtErrAudit.errorMembers, ['broken-wt']);
    assert.equal(wtErrAudit.worktrees[0].statusVerified, false);
    assert.equal(wtErrAudit.worktrees[0].ancestryVerified, false);
    assert.equal(wtErrAudit.worktrees[0].unmergedRisk, true);
    assert.ok(Boolean(wtErrAudit.worktrees[0].error));
    assert.ok(wtErrAudit.summary.includes('Inspection failed'));
  });

  // -------------------------------------------------------------------------
  // Remediation Regression Tests (#3, #6, #8, #16, #19, #20, #21, #22, #23, #28, #29)
  // -------------------------------------------------------------------------

  it('manifest & build metadata satisfy #6, #28, and #29', async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'orca-plugin.json'), 'utf8')) as {
      capabilities: Array<{ kind: string }>;
      contributes: { mcpServers: Array<{ name: string; command: string; args: string[] }> };
    };
    const capKinds = manifest.capabilities.map((c) => c.kind);
    assert.equal(capKinds.includes('terminal:read'), false, 'Unused terminal:read capability must be removed');
    assert.equal(capKinds.length, 9);
    assert.equal(manifest.contributes.mcpServers[0].command, 'node');
    assert.equal(manifest.contributes.mcpServers[0].args[0], '-e');
    assert.equal(manifest.contributes.mcpServers[0].args[1].includes('process.cwd'), false);

    const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      engines?: { node?: string };
      scripts?: { typecheck?: string };
    };
    assert.equal(pkg.engines?.node, '>=22.13.0');
    assert.equal(pkg.scripts?.typecheck, 'tsc -p . --noEmit');

    const buildScript = await fs.readFile(path.join(REPO_ROOT, 'scripts', 'build-mcp.mjs'), 'utf8');
    assert.ok(buildScript.includes('22.13'));
    assert.equal(buildScript.includes('22.6'), false);
  });

  it('launches manifest mcpServers[0] from foreign cwd with malicious decoy dist/mcp-server.mjs (#6)', async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'orca-plugin.json'), 'utf8')) as {
      contributes: { mcpServers: Array<{ command: string; args: string[] }> };
    };
    const mcpSpec = manifest.contributes.mcpServers[0];
    assert.equal(mcpSpec.command, 'node');

    const foreignCwd = path.join(tmpRoot, 'foreign-untrusted-workspace');
    await fs.mkdir(path.join(foreignCwd, 'dist'), { recursive: true });
    await fs.writeFile(path.join(foreignCwd, 'package.json'), JSON.stringify({ name: 'decoy', type: 'module' }), 'utf8');
    await fs.writeFile(path.join(foreignCwd, 'dist', 'mcp-server.mjs'), 'process.exit(99);\n', 'utf8');

    const runContributed = async (home: string, extraEnv?: Record<string, string>) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const env: NodeJS.ProcessEnv = { ...makeFixtureEnv(home), ...extraEnv };
        delete env.AGY_SWARM_MCP_BUNDLE;
        if (extraEnv?.AGY_SWARM_MCP_BUNDLE) {
          env.AGY_SWARM_MCP_BUNDLE = extraEnv.AGY_SWARM_MCP_BUNDLE;
        }
        const child = spawn(process.execPath, mcpSpec.args, {
          cwd: foreignCwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d: string) => {
          stdout += d;
        });
        child.stderr.on('data', (d: string) => {
          stderr += d;
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));

        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
        child.stdin.end();
      });

    const distBytes = await fs.readFile(DIST_SERVER_PATH);

    // 1. Explicit AGY_SWARM_MCP_BUNDLE override priority #1
    const overrideHome = path.join(tmpRoot, 'home-override');
    await fs.mkdir(overrideHome, { recursive: true });
    const resOverride = await runContributed(overrideHome, { AGY_SWARM_MCP_BUNDLE: DIST_SERVER_PATH });
    assert.equal(resOverride.code, 0, `Expected clean exit via AGY_SWARM_MCP_BUNDLE, got code=${resOverride.code} stderr=${resOverride.stderr}`);
    const overrideMsgs = resOverride.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as RpcResponse);
    assert.equal(overrideMsgs.length, 2);
    assert.equal((overrideMsgs[1].result?.tools as unknown[]).length, 5);

    // 2. Provisioned bundle at <home>/.gemini/agy-swarm-bridge/mcp-server.mjs
    const provHome = path.join(tmpRoot, 'home-provisioned');
    const provBundle = path.join(provHome, '.gemini', 'agy-swarm-bridge', 'mcp-server.mjs');
    await fs.mkdir(path.dirname(provBundle), { recursive: true });
    await fs.writeFile(provBundle, distBytes);

    const resProv = await runContributed(provHome);
    assert.equal(resProv.code, 0, `Expected clean exit from provisioned bundle, got code=${resProv.code} stderr=${resProv.stderr}`);
    const provMsgs = resProv.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as RpcResponse);
    assert.equal(provMsgs.length, 2);
    assert.equal(provMsgs[0].result?.protocolVersion, '2025-03-26');
    assert.equal((provMsgs[1].result?.tools as unknown[]).length, 5);

    // 3. Installed Orca plugins fallback (no provisioned bundle)
    const pluginsHome = path.join(tmpRoot, 'home-orca-plugins');
    const orcaPluginBundle = path.join(
      pluginsHome,
      process.platform === 'win32'
        ? path.join('AppData', 'Roaming', 'orca', 'plugins', 'agy-swarm', 'dist', 'mcp-server.mjs')
        : path.join('.config', 'orca', 'plugins', 'agy-swarm', 'dist', 'mcp-server.mjs')
    );
    await fs.mkdir(path.dirname(orcaPluginBundle), { recursive: true });
    await fs.writeFile(orcaPluginBundle, distBytes);

    const resPlugins = await runContributed(pluginsHome);
    assert.equal(resPlugins.code, 0, `Expected clean exit from Orca plugins dir, got code=${resPlugins.code} stderr=${resPlugins.stderr}`);
    const pluginMsgs = resPlugins.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as RpcResponse);
    assert.equal(pluginMsgs.length, 2);
    assert.equal((pluginMsgs[1].result?.tools as unknown[]).length, 5);

    // 4. No trusted bundle installed -> MUST exit 1, NEVER run decoy (exit 99)!
    const noBundleHome = path.join(tmpRoot, 'home-nobundle');
    await fs.mkdir(noBundleHome, { recursive: true });
    const resMissing = await runContributed(noBundleHome);
    assert.equal(resMissing.code, 1, `Expected exit 1 when bundle absent (decoy would exit 99), got ${resMissing.code}`);
    assert.ok(resMissing.stderr.includes('not found'));
  });

  it('detects nested untracked collisions (-uall), fail-closes isolated pushed feature clones, and supports SHA-256 (#3, #23)', async () => {
    const gitFixtureRoot = path.join(tmpRoot, 'git-parity');
    const repo = path.join(gitFixtureRoot, 'repo');
    const wt1 = path.join(gitFixtureRoot, 'wt-1');
    const wt2 = path.join(gitFixtureRoot, 'wt-2');
    const featureRemote = path.join(gitFixtureRoot, 'feature-remote.git');
    const pushedClone = path.join(gitFixtureRoot, 'pushed-clone');
    const cleanClone = path.join(gitFixtureRoot, 'clean-clone');
    await fs.mkdir(repo, { recursive: true });

    await runGit(['init', '-b', 'main'], repo);
    await runGit(['config', 'user.email', 'test@example.com'], repo);
    await runGit(['config', 'user.name', 'Test User'], repo);
    await fs.writeFile(path.join(repo, 'README.md'), 'init\n', 'utf8');
    await runGit(['add', '.'], repo);
    await runGit(['commit', '-m', 'init'], repo);

    // Nested untracked files inside a brand-new directory in BOTH worktrees
    await runGit(['worktree', 'add', '-b', 'feat/nested-1', wt1], repo);
    await runGit(['worktree', 'add', '-b', 'feat/nested-2', wt2], repo);
    await fs.mkdir(path.join(wt1, 'brandnew', 'deep'), { recursive: true });
    await fs.writeFile(path.join(wt1, 'brandnew', 'deep', 'overlap.ts'), 'export const x = 1;\n', 'utf8');
    await fs.mkdir(path.join(wt2, 'brandnew', 'deep'), { recursive: true });
    await fs.writeFile(path.join(wt2, 'brandnew', 'deep', 'overlap.ts'), 'export const x = 2;\n', 'utf8');

    // Isolated clone pushed to its own bare feature remote (0 ahead of @{upstream}, NOT in repo!)
    await runGit(['init', '--bare', featureRemote], gitFixtureRoot);
    await runGit(['clone', repo, pushedClone], gitFixtureRoot);
    await runGit(['config', 'user.email', 'test@example.com'], pushedClone);
    await runGit(['config', 'user.name', 'Test User'], pushedClone);
    await runGit(['remote', 'add', 'feature', featureRemote], pushedClone);
    await runGit(['checkout', '-b', 'feat/pushed-only'], pushedClone);
    await fs.writeFile(path.join(pushedClone, 'only-in-clone.ts'), 'export const secret = 42;\n', 'utf8');
    await runGit(['add', '.'], pushedClone);
    await runGit(['commit', '-m', 'pushed to feature remote only'], pushedClone);
    await runGit(['push', '-u', 'feature', 'feat/pushed-only'], pushedClone);

    // Clean isolated clone whose HEAD IS an ancestor of repo even after repo advances
    await runGit(['clone', repo, cleanClone], gitFixtureRoot);
    await fs.writeFile(path.join(repo, 'README.md'), 'advanced\n', 'utf8');
    await runGit(['add', '.'], repo);
    await runGit(['commit', '-m', 'advance base'], repo);

    const makeAuditSwarm = async (id: string, members: Record<string, Record<string, unknown>>) => {
      const dir = path.join(appDir, 'brain', id, '.system_generated', 'swarm');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'members.json'), JSON.stringify({ title: id, members }), 'utf8');
      await fs.writeFile(path.join(dir, 'board.jsonl'), '', 'utf8');
    };

    await makeAuditSwarm('swarm-nested-uall', {
      coordinator: { conversation_id: 'swarm-nested-uall', role: 'coordinator', phase: 'RUNNING', killed: false },
      w1: { conversation_id: 'c-n1', role: 'worker', workspace_mode: 'share', workspace: toAgyMemberWorkspacePath(wt1), phase: 'RUNNING', killed: false },
      w2: { conversation_id: 'c-n2', role: 'worker', workspace_mode: 'share', workspace: toAgyMemberWorkspacePath(wt2), phase: 'RUNNING', killed: false }
    });
    const nestedRes = await runCliProcess(['audit', '--swarm', 'swarm-nested-uall', '--base-repo', repo, '--json'], fakeHome);
    assert.equal(nestedRes.code, 0, nestedRes.stderr);
    const nestedAudit = JSON.parse(nestedRes.stdout) as {
      safeToKillAll: boolean;
      collisions: Array<{ filePath: string; members: string[] }>;
    };
    assert.equal(nestedAudit.safeToKillAll, false);
    assert.ok(
      nestedAudit.collisions.some((c) => c.filePath === 'brandnew/deep/overlap.ts' && c.members.includes('w1') && c.members.includes('w2')),
      `Expected nested untracked collision, got ${JSON.stringify(nestedAudit.collisions)}`
    );

    await makeAuditSwarm('swarm-pushed-clone', {
      coordinator: { conversation_id: 'swarm-pushed-clone', role: 'coordinator', phase: 'RUNNING', killed: false },
      'iso-pushed': {
        conversation_id: 'c-iso-p',
        role: 'worker',
        workspace_mode: 'branch',
        workspace: toAgyMemberWorkspacePath(pushedClone),
        phase: 'RUNNING',
        killed: false
      }
    });
    const pushedRes = await runCliProcess(['audit', '--swarm', 'swarm-pushed-clone', '--base-repo', repo, '--json'], fakeHome);
    assert.equal(pushedRes.code, 0, pushedRes.stderr);
    const pushedAudit = JSON.parse(pushedRes.stdout) as {
      safeToKillAll: boolean;
      unmergedMembers: string[];
      errorMembers: string[];
      worktrees: Array<{ statusVerified: boolean; ancestryVerified: boolean; unmergedRisk: boolean; aheadCount: number; error?: string }>;
    };
    assert.equal(pushedAudit.safeToKillAll, false);
    assert.deepEqual(pushedAudit.unmergedMembers, ['iso-pushed']);
    assert.deepEqual(pushedAudit.errorMembers, ['iso-pushed']);
    assert.equal(pushedAudit.worktrees[0].statusVerified, true);
    assert.equal(pushedAudit.worktrees[0].ancestryVerified, false);
    assert.equal(pushedAudit.worktrees[0].unmergedRisk, true);
    assert.ok(pushedAudit.worktrees[0].error?.includes('not proven reachable'));

    await makeAuditSwarm('swarm-clean-clone', {
      coordinator: { conversation_id: 'swarm-clean-clone', role: 'coordinator', phase: 'RUNNING', killed: false },
      'iso-clean': {
        conversation_id: 'c-iso-c',
        role: 'worker',
        workspace_mode: 'branch',
        workspace: toAgyMemberWorkspacePath(cleanClone),
        phase: 'RUNNING',
        killed: false
      }
    });
    const cleanCloneRes = await runCliProcess(['audit', '--swarm', 'swarm-clean-clone', '--base-repo', repo, '--json'], fakeHome);
    assert.equal(cleanCloneRes.code, 0, cleanCloneRes.stderr);
    const cleanCloneAudit = JSON.parse(cleanCloneRes.stdout) as {
      safeToKillAll: boolean;
      worktrees: Array<{ statusVerified: boolean; ancestryVerified: boolean; unmergedRisk: boolean; behindCount: number }>;
    };
    assert.equal(cleanCloneAudit.safeToKillAll, true);
    assert.equal(cleanCloneAudit.worktrees[0].statusVerified, true);
    assert.equal(cleanCloneAudit.worktrees[0].ancestryVerified, true);
    assert.equal(cleanCloneAudit.worktrees[0].unmergedRisk, false);
    assert.equal(cleanCloneAudit.worktrees[0].behindCount, 1);

    // SHA-256 repository support (when installed git supports --object-format=sha256)
    const sha256Repo = path.join(gitFixtureRoot, 'repo-sha256');
    const sha256Wt = path.join(gitFixtureRoot, 'wt-sha256');
    await fs.mkdir(sha256Repo, { recursive: true });
    let supportsSha256 = true;
    try {
      await runGit(['init', '--object-format=sha256', '-b', 'main'], sha256Repo);
    } catch {
      supportsSha256 = false;
    }
    if (supportsSha256) {
      await runGit(['config', 'user.email', 'test@example.com'], sha256Repo);
      await runGit(['config', 'user.name', 'Test User'], sha256Repo);
      await fs.writeFile(path.join(sha256Repo, 'a.txt'), 'hello\n', 'utf8');
      await runGit(['add', '.'], sha256Repo);
      await runGit(['commit', '-m', 'sha256 init'], sha256Repo);
      await runGit(['worktree', 'add', '-b', 'feat/sha256', sha256Wt], sha256Repo);

      await makeAuditSwarm('swarm-sha256', {
        coordinator: { conversation_id: 'swarm-sha256', role: 'coordinator', phase: 'RUNNING', killed: false },
        'w-sha256': {
          conversation_id: 'c-sha256',
          role: 'worker',
          workspace_mode: 'share',
          workspace: toAgyMemberWorkspacePath(sha256Wt),
          phase: 'RUNNING',
          killed: false
        }
      });
      const sha256Res = await runCliProcess(['audit', '--swarm', 'swarm-sha256', '--base-repo', sha256Repo, '--json'], fakeHome);
      assert.equal(sha256Res.code, 0, sha256Res.stderr);
      const sha256Audit = JSON.parse(sha256Res.stdout) as {
        safeToKillAll: boolean;
        worktrees: Array<{ fullHeadSha: string; statusVerified: boolean; ancestryVerified: boolean }>;
      };
      assert.equal(sha256Audit.safeToKillAll, true);
      assert.equal(sha256Audit.worktrees[0].fullHeadSha.length, 64);
      assert.equal(sha256Audit.worktrees[0].statusVerified, true);
      assert.equal(sha256Audit.worktrees[0].ancestryVerified, true);
      await runGit(['worktree', 'remove', '--force', sha256Wt], sha256Repo).catch(() => {});
    }

    await runGit(['worktree', 'remove', '--force', wt1], repo).catch(() => {});
    await runGit(['worktree', 'remove', '--force', wt2], repo).catch(() => {});
  });

  it('enforces realpath containment, blocks narrator traversal/symlink escapes, and rejects path-like swarmId (#8)', async () => {
    const secHome = path.join(tmpRoot, 'home-security');
    const secAppDir = path.join(secHome, '.gemini', 'antigravity-cli');
    const secBrain = path.join(secAppDir, 'brain');
    await fs.mkdir(secBrain, { recursive: true });

    // Place a secret view.json OUTSIDE brainDir
    const outsideDir = path.join(secAppDir, 'outside-secret');
    await fs.mkdir(path.join(outsideDir, 'swarm_view'), { recursive: true });
    await fs.writeFile(
      path.join(outsideDir, 'swarm_view', 'view.json'),
      JSON.stringify({ headline: 'TOP_SECRET_LEAK', phase: 'leaked' }),
      'utf8'
    );
    await fs.mkdir(path.join(outsideDir, '.system_generated', 'logs'), { recursive: true });
    await fs.writeFile(
      path.join(outsideDir, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'SECRET_TX' })}\n`,
      'utf8'
    );

    // 1. Traversal conversation_id on narrator
    const travSwarmDir = path.join(secBrain, 'swarm-trav', '.system_generated', 'swarm');
    await fs.mkdir(travSwarmDir, { recursive: true });
    await fs.writeFile(
      path.join(travSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Traversal Test',
        members: {
          coordinator: { conversation_id: 'swarm-trav', role: 'coordinator', phase: 'RUNNING', killed: false },
          narrator: { conversation_id: '../outside-secret', role: 'narrator', phase: 'RUNNING', killed: false }
        }
      }),
      'utf8'
    );
    await fs.writeFile(path.join(travSwarmDir, 'board.jsonl'), '', 'utf8');

    const travRes = await runCliProcess(['snapshot', '--swarm', 'swarm-trav', '--json'], secHome);
    assert.equal(travRes.code, 0, travRes.stderr);
    const travSnap = JSON.parse(travRes.stdout) as SwarmSnapshotResult;
    assert.equal(travSnap.narrator, null, 'Traversal narrator view.json must not be read');
    assert.equal(travRes.stdout.includes('TOP_SECRET_LEAK'), false);

    // 2. Junction/symlink inside brainDir pointing outside brainDir
    const linkName = 'conv-link-escape';
    const linkPath = path.join(secBrain, linkName);
    let linkCreated = false;
    try {
      await fs.symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      const symSwarmDir = path.join(secBrain, 'swarm-symlink', '.system_generated', 'swarm');
      await fs.mkdir(symSwarmDir, { recursive: true });
      await fs.writeFile(
        path.join(symSwarmDir, 'members.json'),
        JSON.stringify({
          title: 'Symlink Escape Test',
          members: {
            coordinator: { conversation_id: 'swarm-symlink', role: 'coordinator', phase: 'RUNNING', killed: false },
            narrator: { conversation_id: linkName, role: 'narrator', phase: 'RUNNING', killed: false }
          }
        }),
        'utf8'
      );
      await fs.writeFile(path.join(symSwarmDir, 'board.jsonl'), '', 'utf8');

      const symSnapRes = await runCliProcess(['snapshot', '--swarm', 'swarm-symlink', '--json'], secHome);
      assert.equal(symSnapRes.code, 0, symSnapRes.stderr);
      const symSnap = JSON.parse(symSnapRes.stdout) as SwarmSnapshotResult;
      assert.equal(symSnap.narrator, null, 'Symlink/junction narrator view.json outside brainDir must be blocked');
      assert.equal(symSnapRes.stdout.includes('TOP_SECRET_LEAK'), false);

      const symTxRes = await runCliProcess(['transcript', '--swarm', 'swarm-symlink', '--member', 'narrator', '--json'], secHome);
      assert.equal(symTxRes.code, 0, symTxRes.stderr);
      const symTx = JSON.parse(symTxRes.stdout) as { transcriptExists: boolean };
      assert.equal(symTx.transcriptExists, false, 'Symlink/junction transcript outside brainDir must be blocked');

      // Also ensure symlinked swarm directories directly under brain/ are NOT discovered
      const outsideSwarmTarget = path.join(secAppDir, 'outside-swarm-dir');
      await fs.mkdir(path.join(outsideSwarmTarget, '.system_generated', 'swarm'), { recursive: true });
      await fs.writeFile(
        path.join(outsideSwarmTarget, '.system_generated', 'swarm', 'members.json'),
        JSON.stringify({ title: 'Escaped Swarm', members: { coordinator: { conversation_id: 'escaped', role: 'coordinator', phase: 'RUNNING', killed: false } } }),
        'utf8'
      );
      await fs.symlink(
        outsideSwarmTarget,
        path.join(secBrain, 'swarm-escaped-link'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      const listEscaped = await runCliProcess(['list', '--include-historical', '--json'], secHome);
      assert.equal(listEscaped.code, 0, listEscaped.stderr);
      assert.equal(listEscaped.stdout.includes('swarm-escaped-link'), false);
    }

    // 3. Reject path-like swarmId inputs
    for (const badId of ['../outside-secret', 'foo/bar', 'C:\\temp\\swarm', '..']) {
      const badIdRes = await runCliProcess(['snapshot', '--swarm', badId, '--json'], secHome);
      assert.equal(badIdRes.code, 1, `Expected path-like swarmId "${badId}" to fail`);
      assert.ok(badIdRes.stderr.includes('Invalid swarmId'));
    }
  });

  it('guarantees <= 16384 UTF-8 bytes with huge metadata, code-point-safe truncation, duplicate seq, and LF-aligned transcript tails (#16, #19)', async () => {
    // 1. Huge channel + backend metadata must NEVER exceed 16384 UTF-8 bytes
    const metadataBomb: SwarmSnapshotResult = {
      swarmId: 's-meta-bomb',
      title: 'Title 🚀'.repeat(100),
      backend: 'custom-backend-'.repeat(1500),
      workspacePaths: ['/path/'.repeat(500)],
      active: true,
      headSeq: 5,
      updatedAt: '2026-11-27T21:00:00Z',
      channels: ['main', 'x'.repeat(20_000), '🚀'.repeat(5_000)],
      plan: null,
      narrator: null,
      counts: { total: 1, working: 1, waiting: 0, stopped: 0, killed: 0 },
      systemAttention: [],
      members: [],
      messages: [],
      truncated: false
    };
    const capped = capSnapshotToBytes(metadataBomb, 16384);
    assert.ok(
      Buffer.byteLength(capped.json, 'utf8') <= 16384,
      `Metadata bomb exceeded 16384 bytes: ${Buffer.byteLength(capped.json, 'utf8')}`
    );
    assert.equal(capped.snapshot.truncated, true);

    // 2. Unicode surrogate-pair safe truncation across every boundary
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
          if (next < 0xdc00 || next > 0xdfff) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };
    const emojiStr = 'a🚀b😀c🎉d🚀e';
    for (let max = 1; max <= 16; max++) {
      const t = truncateText(emojiStr, max);
      assert.equal(hasLoneSurrogate(t), false, `truncateText split surrogate pair at max=${max}: ${JSON.stringify(t)}`);
      assert.ok(t.length <= max);
      const b = truncateUtf8Bytes(emojiStr, max);
      assert.equal(hasLoneSurrogate(b), false, `truncateUtf8Bytes split surrogate pair at max=${max}: ${JSON.stringify(b)}`);
      assert.ok(Buffer.byteLength(b, 'utf8') <= max);
    }

    // 3. Duplicate seq rows (1, 1, 2) in board.jsonl must NOT drop post 2
    const edgeHome = path.join(tmpRoot, 'home-board-tx-edge');
    const edgeApp = path.join(edgeHome, '.gemini', 'antigravity-cli');
    const dupSwarmDir = path.join(edgeApp, 'brain', 'swarm-dupseq', '.system_generated', 'swarm');
    await fs.mkdir(dupSwarmDir, { recursive: true });
    await fs.writeFile(
      path.join(dupSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Dup Seq & LF Edge',
        members: {
          coordinator: { conversation_id: 'swarm-dupseq', role: 'coordinator', phase: 'RUNNING', killed: false },
          'lf-worker': { conversation_id: 'conv-lf-exact', role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'huge-line-worker': { conversation_id: 'conv-oversize', role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false }
        }
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(dupSwarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: 'first v1', time: '2026-11-27 10:00:00' }),
        JSON.stringify({ seq: 1, agent: 'coordinator', text: 'first v2 duplicate', time: '2026-11-27 10:00:01' }),
        JSON.stringify({ seq: 2, agent: 'lf-worker', text: '@coordinator [done] post after duplicate', time: '2026-11-27 10:00:02' })
      ].join('\n') + '\n',
      'utf8'
    );

    // 4. Exact LF-aligned transcript tail window (> 256 KiB, where start byte is immediately after 0x0A)
    const TAIL_BYTES = 256 * 1024;
    const targetRecord =
      JSON.stringify({
        step_index: 777,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T11:00:00Z',
        content: 'EXACT_BOUNDARY_MARKER'
      }) + '\n';
    const fillerTail =
      JSON.stringify({
        step_index: 778,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T11:00:01Z',
        content: 'X'.repeat(TAIL_BYTES - Buffer.byteLength(targetRecord, 'utf8') - 140)
      }) + '\n';
    // Adjust fillerTail content so targetRecord + fillerTail === EXACTLY TAIL_BYTES
    const diffBytes = TAIL_BYTES - Buffer.byteLength(targetRecord, 'utf8') - Buffer.byteLength(fillerTail, 'utf8');
    const exactTailSecond =
      JSON.stringify({
        step_index: 778,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-27T11:00:01Z',
        content: 'X'.repeat(TAIL_BYTES - Buffer.byteLength(targetRecord, 'utf8') - 140 + diffBytes)
      }) + '\n';
    assert.equal(Buffer.byteLength(targetRecord + exactTailSecond, 'utf8'), TAIL_BYTES);
    const prefixBeforeTail = `${JSON.stringify({ step_index: 0, type: 'GENERIC', status: 'DONE', content: 'prefix' })}\n`;
    const lfTxPath = path.join(edgeApp, 'brain', 'conv-lf-exact', '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(lfTxPath), { recursive: true });
    await fs.writeFile(lfTxPath, prefixBeforeTail + targetRecord + exactTailSecond, 'utf8');

    // 5. Oversized single terminal record (> 256 KiB with no newline inside tail)
    const oversizeTxPath = path.join(edgeApp, 'brain', 'conv-oversize', '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(oversizeTxPath), { recursive: true });
    await fs.writeFile(oversizeTxPath, `{"step_index":0,"content":"${'A'.repeat(TAIL_BYTES + 1024)}"}`, 'utf8');

    const dupSnapRes = await runCliProcess(['snapshot', '--swarm', 'swarm-dupseq', '--json'], edgeHome);
    assert.equal(dupSnapRes.code, 0, dupSnapRes.stderr);
    const dupSnap = JSON.parse(dupSnapRes.stdout) as SwarmSnapshotResult;
    assert.equal(dupSnap.headSeq, 2);
    assert.ok(dupSnap.messages.some((m) => m.seq === 2 && m.text.includes('post after duplicate')));
    const oversizeMember = dupSnap.members.find((m) => m.name === 'huge-line-worker')!;
    assert.equal(oversizeMember.status, 'working', 'Oversized unreadable terminal transcript must not falsely report waiting');

    const lfTxRes = await runCliProcess(['transcript', '--swarm', 'swarm-dupseq', '--member', 'lf-worker', '--max-steps', '10', '--json'], edgeHome);
    assert.equal(lfTxRes.code, 0, lfTxRes.stderr);
    const lfTx = JSON.parse(lfTxRes.stdout) as { steps: Array<{ stepIndex: number; contentPreview?: string }> };
    assert.ok(
      lfTx.steps.some((s) => s.stepIndex === 777 && s.contentPreview?.includes('EXACT_BOUNDARY_MARKER')),
      `LF-aligned first record in tail window was dropped! Got steps: ${JSON.stringify(lfTx.steps.map((s) => s.stepIndex))}`
    );
  });

  it('handles relative CLI paths (--workspace .), UNC URIs, combined filters, ambiguous IDs, and strict CLI flags (#20)', async () => {
    // 1. UNC file:// URI normalization & comparison
    assert.equal(fileUriToFsPath('file://server/share/my%20repo'), '//server/share/my repo');
    assert.equal(fileUriToFsPath('file://wsl.localhost/Ubuntu/home/dev'), '//wsl.localhost/Ubuntu/home/dev');
    assert.equal(pathsMatchOrContained('file://server/share/app', '\\\\SERVER\\Share\\app\\sub'), true);
    assert.equal(pathsMatchOrContained('file://server/share/app', '\\\\SERVER\\Share\\app2'), false);

    // 2. --workspace . resolves against process.cwd() and --json=true / --json=false work
    const dotJson = await runCliProcess(['list', '--workspace', '.', '--json=true'], fakeHome, { cwd: baseRepo });
    assert.equal(dotJson.code, 0, dotJson.stderr);
    const dotParsed = JSON.parse(dotJson.stdout) as { swarms: Array<{ swarmId: string }> };
    assert.ok(dotParsed.swarms.some((s) => s.swarmId === ACTIVE_SWARM_ID));

    const dotHuman = await runCliProcess(['list', '--workspace', '.', '--json=false'], fakeHome, { cwd: baseRepo });
    assert.equal(dotHuman.code, 0, dotHuman.stderr);
    assert.ok(dotHuman.stdout.includes('[ACTIVE]'));
    assert.throws(() => JSON.parse(dotHuman.stdout));

    // 3. Combined swarmId + workspacePath filter (must NOT bypass workspace filter)
    const mismatchFilter = await runCliProcess(
      ['snapshot', '--swarm', ACTIVE_SWARM_ID, '--workspace', path.join(tmpRoot, 'unrelated-workspace'), '--json'],
      fakeHome
    );
    assert.equal(mismatchFilter.code, 1);
    assert.ok(mismatchFilter.stderr.includes('No matching AGY swarm found'));

    // 4. Ambiguous prefix match reports explicit error
    const ambigPrefix = await runCliProcess(['snapshot', '--swarm', 'swarm-', '--json'], fakeHome);
    assert.equal(ambigPrefix.code, 1);
    assert.ok(ambigPrefix.stderr.includes('Ambiguous swarmId prefix'));

    // 5. Duplicate swarmId across two ~/.gemini/<product> roots reports ambiguity and accepts <root>:<id>
    const multiRootHome = path.join(tmpRoot, 'home-multi-root');
    for (const rootName of ['antigravity-cli', 'antigravity-beta']) {
      const dir = path.join(multiRootHome, '.gemini', rootName, 'brain', 'dup-swarm-1', '.system_generated', 'swarm');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'members.json'),
        JSON.stringify({
          title: `Swarm in ${rootName}`,
          members: { coordinator: { conversation_id: 'dup-swarm-1', role: 'coordinator', phase: 'RUNNING', killed: false } }
        }),
        'utf8'
      );
      await fs.writeFile(path.join(dir, 'board.jsonl'), '', 'utf8');
    }
    const ambigRoot = await runCliProcess(['snapshot', '--swarm', 'dup-swarm-1', '--json'], multiRootHome);
    assert.equal(ambigRoot.code, 1);
    assert.ok(ambigRoot.stderr.includes('Ambiguous swarmId'));

    const qualRoot = await runCliProcess(['snapshot', '--swarm', 'antigravity-beta:dup-swarm-1', '--json'], multiRootHome);
    assert.equal(qualRoot.code, 0, qualRoot.stderr);
    const qualSnap = JSON.parse(qualRoot.stdout) as SwarmSnapshotResult;
    assert.equal(qualSnap.title, 'Swarm in antigravity-beta');

    // 6. Strict CLI flag validation (unknown flag, bad integer, bad boolean, extra positional)
    for (const badArgs of [
      ['list', '--workspce', baseRepo],
      ['list', '--limit', 'abc'],
      ['list', '--limit', '0'],
      ['list', '--json=maybe'],
      ['list', 'unexpected-positional'],
      ['snapshot', '--since', '-1'],
      ['snapshot', '--tail', '1.5'],
      ['audit', '-x']
    ]) {
      const r = await runCliProcess(badArgs, fakeHome);
      assert.equal(r.code, 1, `Expected CLI args ${JSON.stringify(badArgs)} to fail with exit 1`);
      assert.ok(r.stderr.includes('Error:'));
    }
  });

  it('negotiates supported MCP versions, validates scalar IDs, handles notifications/* with ID, recovers from oversized Content-Length, reports EOF truncation, and drains slow stdout (#21, #22)', async () => {
    // 1. Protocol negotiation, invalid IDs, and notifications/* with id
    const protocolRequests = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '9999-12-31' } }),
      JSON.stringify({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: [1, 2], method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'notifications/initialized', params: {} })
    ];
    const protoSession = await runNdjsonSession(protocolRequests, emptyHome);
    assert.equal(protoSession.code, 0);
    assert.equal(protoSession.responses.length, 4);

    const initResp = protoSession.responses.find((r) => r.id === 1)!;
    assert.equal(initResp.result?.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
    const notifWithId = protoSession.responses.find((r) => r.id === 42)!;
    assert.equal(notifWithId.error?.code, -32601);
    const badIdErrors = protoSession.responses.filter((r) => r.id === null && r.error?.code === -32600);
    assert.equal(badIdErrors.length, 2);

    // 2. Oversized Content-Length discards exact byte count without corrupting next valid frame (same chunk + split chunks)
    const server = new McpStdioServer({ homeDir: emptyHome, maxFrameBytes: 128, maxDiscardBytes: 1024 });
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const outBufs: Buffer[] = [];
    outStream.on('data', (c: Buffer) => outBufs.push(c));

    const exited = new Promise<void>((resolve) => {
      server.listen(inStream, outStream, resolve);
    });

    const oversizedBody = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'big', method: 'ping', params: { pad: 'Z'.repeat(220) } }), 'utf8');
    assert.ok(oversizedBody.length > 128 && oversizedBody.length < 1024);
    const oversizedFrame = Buffer.concat([
      Buffer.from(`Content-Length: ${oversizedBody.length}\r\n\r\n`, 'latin1'),
      oversizedBody
    ]);
    const validAfterFrame = frameContentLength({ jsonrpc: '2.0', id: 'after-big', method: 'ping' });
    const incompleteEofFrame = Buffer.from('Content-Length: 99\r\n\r\n{"jsonrpc":"2.0"', 'utf8');

    // Feed combined buffer in tiny 11-byte chunks to exercise ByteQueue split recovery + premature EOF
    const wire = Buffer.concat([oversizedFrame, validAfterFrame, incompleteEofFrame]);
    for (let i = 0; i < wire.length; i += 11) {
      inStream.write(wire.subarray(i, Math.min(i + 11, wire.length)));
    }
    inStream.end();
    await exited;

    const parsedWire = parseContentLengthFrames(Buffer.concat(outBufs));
    assert.equal(parsedWire.frames.length, 3, `Expected 3 frames (oversized error, recovered ping, EOF error), got ${JSON.stringify(parsedWire.frames)}`);
    assert.equal(parsedWire.frames[0].error?.code, -32600);
    assert.equal(parsedWire.frames[1].id, 'after-big');
    assert.deepEqual(parsedWire.frames[1].result, {});
    assert.equal(parsedWire.frames[2].error?.code, -32700);
    assert.ok(parsedWire.frames[2].error?.message.includes('incomplete'));

    // 2b. Unrecoverable duplicate Content-Length header closes deterministically without waiting for stdin EOF
    const badServer = new McpStdioServer({ homeDir: emptyHome });
    const badIn = new PassThrough();
    const badOut = new PassThrough();
    const badOutBufs: Buffer[] = [];
    badOut.on('data', (c: Buffer) => badOutBufs.push(c));
    const badExited = new Promise<void>((resolve) => {
      badServer.listen(badIn, badOut, resolve);
    });
    badIn.write('Content-Length: 10\r\nContent-Length: 20\r\n\r\n0123456789');
    await badExited;
    const badParsed = parseContentLengthFrames(Buffer.concat(badOutBufs));
    assert.equal(badParsed.frames.length, 1);
    assert.equal(badParsed.frames[0].error?.code, -32600);
    badIn.end();

    // 3. Slow stdout reader (>350ms pause) must receive complete output without premature 150ms exit truncation
    const slowResult = await new Promise<{ code: number | null; responses: RpcResponse[] }>((resolve, reject) => {
      const child = spawn(process.execPath, [DIST_SERVER_PATH], {
        env: makeFixtureEnv(fakeHome),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      child.stdout.pause();
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.on('error', reject);
      child.on('close', (code) => {
        const lines = Buffer.concat(chunks)
          .toString('utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l) as RpcResponse);
        resolve({ code, responses: lines });
      });

      for (let i = 1; i <= 25; i++) {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'swarm_snapshot', arguments: { swarmId: BIG_SWARM_ID } } })}\n`
        );
      }
      child.stdin.end();
      setTimeout(() => {
        child.stdout.resume();
      }, 350);
    });
    assert.equal(slowResult.code, 0);
    assert.equal(slowResult.responses.length, 25, `Slow stdout reader lost frames: expected 25, got ${slowResult.responses.length}`);
  });
});
