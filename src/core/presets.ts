import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export type PresetId = 'mixed-large-swarm' | 'architecture-review' | 'bug-hunt';

export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';
export type SupportedLocale = 'en' | 'ru';

export const ARCHITECT_MODEL = 'gemini-4-neon-xhigh' as const;
export const FAST_WORKER_MODEL = 'gemini-4-carbon-high' as const;
export const DEFAULT_CODEX_REVIEW_MODEL = 'gpt-6.2-astra' as const;
export const DEFAULT_CODEX_REVIEW_EFFORT = 'xhigh' as const;
export const AGY_FAST_RELATIVE_PATH = '.gemini/config/plugins/agy-fast/dist/mcp-server.mjs' as const;
export const MAX_CODEX_SHELL_COMMAND_CHARS = 3900 as const;

export interface SwarmPresetRoleTemplate {
  name: string;
  model: string;
  workspaceMode: SwarmWorkspaceMode;
  responsibility: string;
}

export interface SwarmPresetDefinition {
  id: PresetId;
  commandId: string;
  title: string;
  titleRu: string;
  shortLabel: string;
  shortLabelRu: string;
  description: string;
  descriptionRu: string;
  architectModel: string;
  workerModel: string;
  codexReviewModel?: string;
  codexReviewEffort?: string;
  recommendedWorkspaceMode: SwarmWorkspaceMode;
  roles: ReadonlyArray<SwarmPresetRoleTemplate>;
}

export interface WorkerBootstrapOptions {
  includeAgyFast?: boolean;
  agyFastCliPath?: string | null;
  customRules?: string;
  workspaceMode?: SwarmWorkspaceMode;
  locale?: SupportedLocale;
}

export interface SwarmPresetPromptOptions {
  presetId?: PresetId;
  task?: string;
  goal?: string;
  workspacePath?: string;
  includeAgyFast?: boolean;
  agyFastCliPath?: string | null;
  customRules?: string;
  architectModel?: string;
  workerModel?: string;
  codexModel?: string;
  codexEffort?: string;
  workspaceMode?: SwarmWorkspaceMode;
  locale?: SupportedLocale;
}

export interface WorkerBriefOptions {
  name: string;
  goal?: string;
  task?: string;
  ownedPaths?: string[];
  ownedFiles?: string[];
  forbiddenPaths?: string[];
  model?: string;
  workspaceMode?: SwarmWorkspaceMode;
  reviewer?: string;
  verifyCommand?: string;
  includeAgyFast?: boolean;
  agyFastCliPath?: string | null;
  customRules?: string;
  locale?: SupportedLocale;
}

export interface CodexReviewDispatchOptions {
  swarmTitle?: string;
  branch?: string;
  changedFiles?: string[];
  extraInstructions?: string;
  model?: string;
  effort?: string;
  environment?: string;
  worktree?: string;
  locale?: SupportedLocale;
  shell?: 'posix' | 'powershell' | 'auto';
}

export interface CodexReviewDispatch {
  agent: 'codex';
  model: string;
  effort: string;
  environment: string;
  worktree: string;
  spec: string;
  orcaCliArgs: string[];
  shellCommand: string;
}

/**
 * Normalizes filesystem paths to portable forward slashes while stripping
 * AGY-style leading slash before Windows drive letters (e.g. `/C:/...` -> `C:/...`).
 */
export function normalizeForwardSlashes(inputPath: string): string {
  const trimmed = inputPath.trim();
  const strippedWinDrive = trimmed.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  return strippedWinDrive.replace(/\\/g, '/');
}

/**
 * Cross-platform lookup for `<home>/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs`
 * using `os.homedir()` when `homeDir` is omitted. Never hardcodes usernames.
 */
export async function detectAgyFastCliPath(homeDir?: string): Promise<string | null> {
  const baseHome = homeDir !== undefined ? homeDir.trim() : os.homedir().trim();
  if (!baseHome) {
    return null;
  }

  const normalizedHome = baseHome.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  const candidate = path.join(
    normalizedHome,
    '.gemini',
    'config',
    'plugins',
    'agy-fast',
    'dist',
    'mcp-server.mjs',
  );

  try {
    const stat = await fs.stat(candidate);
    if (!stat.isFile()) {
      return null;
    }
    return normalizeForwardSlashes(candidate);
  } catch {
    return null;
  }
}

/**
 * Builds concise operational rules for AGY `/swarm` workers:
 * - `agy-fast --cli` commands for batch search, outline, slices, checks, and edits
 * - Parallel ranged `read_file` (`<=200` lines per read)
 * - Disjoint file ownership boundaries
 * - Staging & committing `share`/`branch` worktrees before posting `[done]`
 */
export function buildWorkerBootstrap(options?: WorkerBootstrapOptions): string {
  const includeAgyFast = options?.includeAgyFast !== false;
  const locale: SupportedLocale = options?.locale === 'ru' ? 'ru' : 'en';
  const workspaceMode = options?.workspaceMode;
  const rawCliPath = options?.agyFastCliPath?.trim();
  const cliPath = rawCliPath
    ? normalizeForwardSlashes(rawCliPath)
    : `~/${AGY_FAST_RELATIVE_PATH}`;

  const lines: string[] = [];

  if (locale === 'ru') {
    lines.push('### Правила быстрого выполнения воркера (Worker Bootstrap)');
    if (includeAgyFast) {
      lines.push(
        `- **Быстрый CLI (` +
          '`agy-fast --cli`' +
          `)**: используйте \`node "${cliPath}" --cli <search|outline|slice|check|edit> ...\` для пакетного поиска, структурного обзора и быстрых проверок.`,
      );
    }
    lines.push(
      '- **Параллельное чтение**: вызывайте `read_file` параллельно небольшими диапазонами (`<=200` строк за вызов), не читайте большие файлы целиком последовательно.',
    );
    lines.push(
      '- **Строго раздельное владение файлами (disjoint ownership)**: создавайте и редактируйте ТОЛЬКО назначенные вам файлы; никогда не трогайте чужие модули и `.orca/`.',
    );
    if (workspaceMode === 'inherit') {
      lines.push(
        '- **Режим `inherit` (общее рабочее дерево)**: НИКОГДА не выполняйте `git checkout`, `git reset`, `git clean` или `git commit` в общем дереве; если добавляете `share`-помощников, они обязаны сделать `git commit` своей ветки до публикации `[done]`.',
      );
    } else {
      lines.push(
        '- **Сохранность веток `share`/`branch`**: перед отправкой `[done]` обязательно выполните `git add` и `git commit` всех своих файлов в ветке `share` (убедитесь, что `git status` чист), так как `swarm kill` безвозвратно удаляет временное рабочее дерево.',
      );
    }
  } else {
    lines.push('### Worker Bootstrap & Execution Rules');
    if (includeAgyFast) {
      lines.push(
        `- **Fast CLI (\`agy-fast --cli\`)**: run \`node "${cliPath}" --cli <search|outline|slice|check|edit> ...\` for batched code search, symbol outlines, targeted slices, and verification checks.`,
      );
    }
    lines.push(
      '- **Parallel ranged reads**: batch independent `read_file` calls in parallel using bounded line ranges (`<=200` lines per read) instead of sequential full-file reads.',
    );
    lines.push(
      '- **Strict disjoint file ownership**: create or edit ONLY your assigned owned files; never touch sibling worker files or transient `.orca/` artifacts.',
    );
    if (workspaceMode === 'inherit') {
      lines.push(
        '- **Shared workspace (`inherit`)**: NEVER run `git checkout`, `git reset`, `git clean`, or `git commit` in the shared working tree; any `share` sub-workers MUST commit their `share` branch before posting `[done]`.',
      );
    } else {
      lines.push(
        '- **Commit `share` branches before `[done]`**: in `share` (or `branch`) workspaces, stage and `git commit` all owned changes on your branch and verify a clean `git status` BEFORE posting `[done]` — `swarm kill` permanently deletes ephemeral worktrees.',
      );
    }
  }

  const extra = options?.customRules?.trim();
  if (extra) {
    lines.push(`- **Custom rules**: ${extra}`);
  }

  return lines.join('\n');
}

export const PRESETS: Record<PresetId, SwarmPresetDefinition> = {
  'mixed-large-swarm': {
    id: 'mixed-large-swarm',
    commandId: 'agy-swarm.preset.mixedSwarm',
    title: 'Mixed Large Swarm (Neon XHigh + Carbon High + Codex Review)',
    titleRu: 'Смешанный большой рой (Neon XHigh + Carbon High + ревью Codex)',
    shortLabel: 'Mixed Neon+Carbon Swarm',
    shortLabelRu: 'Смешанный рой Neon+Carbon',
    description:
      'Parallel multi-author swarm mixing gemini-4-neon-xhigh (architecture & complex core) with gemini-4-carbon-high (parallel slices, verifiers, monitor) plus external GPT-6.2-Astra XHigh Codex review.',
    descriptionRu:
      'Параллельный рой авторов и верификаторов: gemini-4-neon-xhigh для архитектуры и сложного ядра, gemini-4-carbon-high для быстрых срезов и проверок, плюс внешнее ревью Codex (GPT-6.2-Astra XHigh).',
    architectModel: ARCHITECT_MODEL,
    workerModel: FAST_WORKER_MODEL,
    codexReviewModel: DEFAULT_CODEX_REVIEW_MODEL,
    codexReviewEffort: DEFAULT_CODEX_REVIEW_EFFORT,
    recommendedWorkspaceMode: 'share',
    roles: [
      {
        name: 'arch-core',
        model: ARCHITECT_MODEL,
        workspaceMode: 'share',
        responsibility: 'Architecture, shared contracts, and complex core algorithms',
      },
      {
        name: 'slice-author',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'share',
        responsibility: 'Fast parallel feature slices, UI components, and git/CLI helpers',
      },
      {
        name: 'verifier',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Dedicated read-only verifier (1 verifier per 2-3 authors)',
      },
      {
        name: 'integrator',
        model: ARCHITECT_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Deep integration reconciliation, full test/check gate, and branch landing',
      },
      {
        name: 'monitor',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Stall detection watchdog running swarm_monitor skill',
      },
    ],
  },
  'architecture-review': {
    id: 'architecture-review',
    commandId: 'agy-swarm.preset.codeReview',
    title: 'Multi-Angle Architecture, Security & Orca API Review',
    titleRu: 'Многостороннее ревью архитектуры, безопасности и Orca API',
    shortLabel: 'Arch Review',
    shortLabelRu: 'Арх-ревью',
    description:
      'Read-only parallel review across security, performance, correctness, and orca-api-compliance with a gemini-4-neon-xhigh synthesizer.',
    descriptionRu:
      'Параллельный аудит безопасности, производительности, корректности и совместимости с Orca API со сводным синтезатором на gemini-4-neon-xhigh.',
    architectModel: ARCHITECT_MODEL,
    workerModel: FAST_WORKER_MODEL,
    recommendedWorkspaceMode: 'inherit',
    roles: [
      {
        name: 'security',
        model: ARCHITECT_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'XSS, command injection, iframe sandbox/CSP, capabilities, and boundary safety',
      },
      {
        name: 'performance',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'I/O complexity, incremental tail caching, hook <2s budgets, and rendering cost',
      },
      {
        name: 'correctness',
        model: ARCHITECT_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'State invariants, race conditions, error recovery, and cross-platform paths',
      },
      {
        name: 'orca-api-compliance',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Orca manifest v2 rules, worker surface APIs, capabilities, and --orca-* tokens',
      },
      {
        name: 'synthesizer',
        model: ARCHITECT_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Deduplicates findings, verifies file:line evidence, and ranks P0-P3 report',
      },
    ],
  },
  'bug-hunt': {
    id: 'bug-hunt',
    commandId: 'agy-swarm.preset.bugHunt',
    title: 'Competing-Hypotheses Bug Hunt, Reproducer & Verified Fix',
    titleRu: 'Поиск бага: конкурирующие гипотезы, репродуктор и проверенный фикс',
    shortLabel: 'Bug Hunt',
    shortLabelRu: 'Поиск бага',
    description:
      'Parallel root-cause investigators testing competing hypotheses, minimal failing reproducer, surgical fix, and independent regression verifier.',
    descriptionRu:
      'Параллельная проверка конкурирующих гипотез первопричины, минимальный воспроизводящий тест, точечный фикс и независимая проверка регрессий.',
    architectModel: ARCHITECT_MODEL,
    workerModel: FAST_WORKER_MODEL,
    recommendedWorkspaceMode: 'share',
    roles: [
      {
        name: 'hypothesis-1',
        model: ARCHITECT_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Deep root-cause investigation of primary state/concurrency hypothesis',
      },
      {
        name: 'hypothesis-2',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Parallel investigation of secondary boundary/environment/input hypothesis',
      },
      {
        name: 'reproducer',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'share',
        responsibility: 'Builds deterministic minimal failing reproduction test',
      },
      {
        name: 'fixer',
        model: ARCHITECT_MODEL,
        workspaceMode: 'share',
        responsibility: 'Applies minimal root-cause fix once evidence converges',
      },
      {
        name: 'verifier',
        model: FAST_WORKER_MODEL,
        workspaceMode: 'inherit',
        responsibility: 'Verifies reproducer passes, audits diff minimalism, and runs full test suite',
      },
    ],
  },
};

export const PRESET_LIST: ReadonlyArray<SwarmPresetDefinition> = [
  PRESETS['mixed-large-swarm'],
  PRESETS['architecture-review'],
  PRESETS['bug-hunt'],
];

const PRESET_ALIASES: Record<string, PresetId> = {
  'mixed-large-swarm': 'mixed-large-swarm',
  mixedSwarm: 'mixed-large-swarm',
  'agy-swarm.preset.mixedSwarm': 'mixed-large-swarm',
  'architecture-review': 'architecture-review',
  codeReview: 'architecture-review',
  'agy-swarm.preset.codeReview': 'architecture-review',
  'bug-hunt': 'bug-hunt',
  bugHunt: 'bug-hunt',
  'agy-swarm.preset.bugHunt': 'bug-hunt',
};

export function resolvePresetId(idOrCommand: string): PresetId | null {
  return PRESET_ALIASES[idOrCommand.trim()] ?? null;
}

function truncateCodePointSafe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (text.length <= maxUnits) return text;
  if (maxUnits === 1) return '…';
  let cut = maxUnits - 1;
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
    cut -= 1;
  }
  return `${text.slice(0, cut).trimEnd()}…`;
}

function sanitizeCliToken(raw: string | undefined, fallback: string, maxLen: number): string {
  const cleaned = (raw ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const value = cleaned || fallback;
  return truncateCodePointSafe(value, maxLen);
}

function sanitizeMultilineSpec(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Escapes a single CLI argument safely so shell metacharacters, quotes, spaces,
 * `$()`, typographic PowerShell quotes, and backticks cannot trigger injection
 * or word splitting.
 */
export function shellQuoteArg(value: string, shell: 'posix' | 'powershell' = 'posix'): string {
  const sanitized = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ').replace(/[\r\n]+/g, ' ');
  if (sanitized.length > 0 && /^[A-Za-z0-9._:/=-]+$/.test(sanitized)) {
    return sanitized;
  }
  if (shell === 'powershell') {
    // PowerShell recognizes ASCII apostrophe AND Unicode single-quote delimiters.
    return `'${sanitized.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
  }
  return `'${sanitized.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds a shell-agnostic `node -e "<ASCII base64 bootstrap>"` command that runs
 * `child_process.spawnSync('orca', args, { stdio: 'inherit' })` without shell
 * interpolation. Works identically in `cmd.exe`, PowerShell, Git Bash, and zsh
 * with arbitrary spaces, quotes, Unicode, and multiline arguments.
 */
export function buildCrossShellOrcaCommand(args: readonly string[]): string {
  const payload = Buffer.from(JSON.stringify({ args: [...args] }), 'utf8').toString('base64');
  return `node -e "(function(r){if(r.error){console.error(r.error.message);process.exit(1)}process.exit(r.status??1)})(require('child_process').spawnSync('orca',JSON.parse(Buffer.from('${payload}','base64').toString('utf8')).args,{stdio:'inherit'}))"`;
}

/**
 * Builds an external Orca Codex review worker launch specification and a
 * cross-shell-safe `node -e` command bounded well under Orca's 4096-char limit.
 */
export function buildCodexReviewDispatch(options?: CodexReviewDispatchOptions): CodexReviewDispatch {
  const model = sanitizeCliToken(options?.model, DEFAULT_CODEX_REVIEW_MODEL, 128);
  const effort = sanitizeCliToken(options?.effort, DEFAULT_CODEX_REVIEW_EFFORT, 32);
  const environment = sanitizeCliToken(options?.environment, 'local', 64);
  const worktree = sanitizeCliToken(options?.worktree, 'current', 256);
  const locale: SupportedLocale = options?.locale === 'ru' ? 'ru' : 'en';

  const cleanTitle = options?.swarmTitle
    ? truncateCodePointSafe(
        options.swarmTitle.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim(),
        140,
      )
    : '';
  const cleanBranch = options?.branch
    ? truncateCodePointSafe(
        options.branch.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim(),
        120,
      )
    : '';

  const titlePart = cleanTitle
    ? locale === 'ru'
      ? ` для роя "${cleanTitle}"`
      : ` for swarm "${cleanTitle}"`
    : '';
  const branchPart = cleanBranch
    ? locale === 'ru'
      ? ` (ветка ${cleanBranch})`
      : ` (branch ${cleanBranch})`
    : '';

  const allNormalizedFiles = (options?.changedFiles ?? [])
    .map((f) => normalizeForwardSlashes(f).replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim())
    .filter((f) => f.length > 0)
    .map((f) => truncateCodePointSafe(f, 160));

  const cleanExtra = options?.extraInstructions ? sanitizeMultilineSpec(options.extraInstructions) : '';

  const buildSpecText = (fileCount: number, extraText: string): string => {
    const shownFiles = allNormalizedFiles.slice(0, fileCount);
    const omittedCount = allNormalizedFiles.length - shownFiles.length;
    let filesPart = '';
    if (shownFiles.length > 0) {
      const moreSuffix =
        omittedCount > 0
          ? locale === 'ru'
            ? ` (+ещё ${omittedCount})`
            : ` (+${omittedCount} more)`
          : '';
      filesPart =
        locale === 'ru'
          ? ` Изменённые файлы: ${shownFiles.join(', ')}${moreSuffix}.`
          : ` Changed files: ${shownFiles.join(', ')}${moreSuffix}.`;
    } else if (allNormalizedFiles.length > 0) {
      filesPart =
        locale === 'ru'
          ? ` Изменено файлов: ${allNormalizedFiles.length}.`
          : ` Changed files count: ${allNormalizedFiles.length}.`;
    }

    const extraPart = extraText ? `\n${extraText}` : '';
    const rawSpec =
      locale === 'ru'
        ? `Проведи независимое глубокое код-ревью в текущем рабочем дереве${titlePart}${branchPart}.${filesPart} Проверь корректность, безопасность (XSS, инъекции команд, песочницы), гонки, чистоту git-дерева, соответствие Orca API и покрытие тестами. Не делай разрушающих git-операций; выдай отчёт с приоритетами P0-P3 и точными ссылками file:line.${extraPart}`
        : `Run an independent deep review of the integrated changes in the current worktree${titlePart}${branchPart}.${filesPart} Audit correctness, security (XSS, command injection, sandbox boundaries), concurrency races, git worktree cleanliness, Orca API compliance, and test coverage. Do not perform destructive git resets; report actionable P0-P3 findings with exact file:line citations.${extraPart}`;

    return sanitizeMultilineSpec(rawSpec);
  };

  const makeOrcaArgs = (specText: string): string[] => [
    'orchestration',
    'worker-start',
    '--environment',
    environment,
    '--worktree',
    worktree,
    '--agent',
    'codex',
    '--model',
    model,
    '--effort',
    effort,
    '--spec',
    specText,
  ];

  const fitsLimit = (specText: string): boolean =>
    buildCrossShellOrcaCommand(makeOrcaArgs(specText)).length <= MAX_CODEX_SHELL_COMMAND_CHARS;

  const maxInitialFiles = Math.min(allNormalizedFiles.length, 40);
  let chosenExtra = cleanExtra;
  let chosenFileCount = maxInitialFiles;
  let spec = buildSpecText(chosenFileCount, chosenExtra);

  // 1. If over budget, shrink included changedFiles first via binary search
  if (!fitsLimit(spec) && chosenFileCount > 0) {
    let lo = 0;
    let hi = chosenFileCount;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fitsLimit(buildSpecText(mid, chosenExtra))) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    chosenFileCount = best;
    spec = buildSpecText(chosenFileCount, chosenExtra);
  }

  // 2. If still over budget, trim extraInstructions on Unicode code-point boundaries
  if (!fitsLimit(spec) && chosenExtra.length > 0) {
    let lo = 0;
    let hi = chosenExtra.length;
    let bestExtra = '';
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidateExtra = mid === 0 ? '' : truncateCodePointSafe(chosenExtra, mid);
      if (fitsLimit(buildSpecText(chosenFileCount, candidateExtra))) {
        bestExtra = candidateExtra;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    chosenExtra = bestExtra;
    spec = buildSpecText(chosenFileCount, chosenExtra);
  }

  // 3. Final safety fallback: binary-search truncate spec directly so shellCommand <= 3900 ALWAYS
  if (!fitsLimit(spec)) {
    let lo = 0;
    let hi = spec.length;
    let bestSpec = '';
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidateSpec = mid === 0 ? '' : truncateCodePointSafe(spec, mid);
      if (fitsLimit(candidateSpec)) {
        bestSpec = candidateSpec;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    spec = bestSpec;
  }

  const orcaCliArgs = makeOrcaArgs(spec);
  const shellCommand = buildCrossShellOrcaCommand(orcaCliArgs);

  return {
    agent: 'codex',
    model,
    effort,
    environment,
    worktree,
    spec,
    orcaCliArgs,
    shellCommand,
  };
}

/**
 * Builds a complete, self-contained `/swarm` worker assignment brief with strict
 * owned file boundaries, embedded Worker Bootstrap, and peer review handoff.
 */
export function buildWorkerBrief(options: WorkerBriefOptions): string {
  const name = options.name.trim() || 'worker';
  const goal = (options.goal ?? options.task ?? '').trim() || 'Complete assigned slice cleanly.';
  const workspaceMode: SwarmWorkspaceMode = options.workspaceMode ?? 'share';
  const model = options.model?.trim() || FAST_WORKER_MODEL;
  const locale: SupportedLocale = options.locale === 'ru' ? 'ru' : 'en';
  const owned = [...(options.ownedPaths ?? []), ...(options.ownedFiles ?? [])]
    .map((p) => normalizeForwardSlashes(p))
    .filter((p, idx, arr) => p.length > 0 && arr.indexOf(p) === idx);
  const forbidden = (options.forbiddenPaths ?? [])
    .map((p) => normalizeForwardSlashes(p))
    .filter((p) => p.length > 0);

  const bootstrap = buildWorkerBootstrap({
    includeAgyFast: options.includeAgyFast,
    agyFastCliPath: options.agyFastCliPath,
    customRules: options.customRules,
    workspaceMode,
    locale,
  });

  const sections: string[] = [];
  sections.push(
    `@${name} Role & Goal (model: \`${model}\`, workspace: \`${workspaceMode}\`): ${goal}`,
  );

  if (owned.length > 0) {
    sections.push(
      `### Owned Files (STRICT — create/edit ONLY these paths)\n${owned.map((p) => `- \`${p}\``).join('\n')}`,
    );
  }
  if (forbidden.length > 0) {
    sections.push(
      `### Off-Limits Paths\n${forbidden.map((p) => `- \`${p}\``).join('\n')}`,
    );
  }

  sections.push(bootstrap);

  const deliveryLines: string[] = ['### Delivery'];
  if (options.verifyCommand?.trim()) {
    deliveryLines.push(`- Run verification: \`${options.verifyCommand.trim()}\``);
  }
  if (workspaceMode === 'share' || workspaceMode === 'branch') {
    deliveryLines.push(
      '- Commit all owned files on your branch and confirm `git status --short` is clean before reporting.',
    );
  }
  if (options.reviewer?.trim()) {
    const rev = options.reviewer.trim().replace(/^@/, '');
    deliveryLines.push(
      `- Post your summary and verification results to \`@${rev}\` first; once approved, post \`[done]\` mentioning \`@coordinator\`.`,
    );
  } else {
    deliveryLines.push('- When verified, post `[done]` to `@coordinator` with a concise summary.');
  }
  sections.push(deliveryLines.join('\n'));

  return sections.join('\n\n');
}

/**
 * Builds a ready-to-send `/swarm` coordinator prompt for one of the 3 presets.
 */
export function buildSwarmPresetPrompt(
  presetOrOptions: PresetId | (SwarmPresetPromptOptions & { presetId: PresetId }),
  optionsOrTask?: SwarmPresetPromptOptions | string,
): string {
  let presetId: PresetId;
  let opts: SwarmPresetPromptOptions;

  if (typeof presetOrOptions === 'string') {
    const resolved = resolvePresetId(presetOrOptions);
    if (!resolved) {
      throw new Error(`Unknown swarm preset: ${presetOrOptions}`);
    }
    presetId = resolved;
    if (typeof optionsOrTask === 'string') {
      opts = { task: optionsOrTask };
    } else {
      opts = optionsOrTask ?? {};
    }
  } else {
    const resolved = resolvePresetId(presetOrOptions.presetId);
    if (!resolved) {
      throw new Error(`Unknown swarm preset: ${String(presetOrOptions.presetId)}`);
    }
    presetId = resolved;
    opts = presetOrOptions;
  }

  const preset = PRESETS[presetId];
  const locale: SupportedLocale = opts.locale === 'ru' ? 'ru' : 'en';
  const architectModel = opts.architectModel?.trim() || preset.architectModel;
  const workerModel = opts.workerModel?.trim() || preset.workerModel;
  const codexModel = opts.codexModel?.trim() || preset.codexReviewModel || DEFAULT_CODEX_REVIEW_MODEL;
  const codexEffort =
    opts.codexEffort?.trim() || preset.codexReviewEffort || DEFAULT_CODEX_REVIEW_EFFORT;
  const workspaceMode = opts.workspaceMode ?? preset.recommendedWorkspaceMode;
  const userTask =
    (opts.task ?? opts.goal ?? '').trim() ||
    (locale === 'ru'
      ? '<Опишите целевую задачу или модуль здесь>'
      : '<Describe your target task, module, or bug here>');

  const bootstrap = buildWorkerBootstrap({
    includeAgyFast: opts.includeAgyFast,
    agyFastCliPath: opts.agyFastCliPath,
    customRules: opts.customRules,
    workspaceMode,
    locale,
  });

  if (presetId === 'mixed-large-swarm') {
    const codexDispatch = buildCodexReviewDispatch({
      model: codexModel,
      effort: codexEffort,
      locale,
    });

    return [
      `/swarm Execute the following objective using a parallel mixed-model swarm:`,
      ``,
      `### Objective`,
      userTask,
      ``,
      `### Mixed-Model Topology & Roster Plan`,
      `- **\`${architectModel}\` (Architect / Deep Core / Deep Review)**: assign to architecture & shared contracts, security-critical or complex core logic authors, and the final integration shepherd.`,
      `- **\`${workerModel}\` (Fast Parallel Slices / Verifiers / Monitor)**: assign to independent parallel feature slices, git/UI helpers, dedicated read-only verifiers (**1 verifier per 2-3 authors**), and \`monitor\` (instructed to load the \`swarm_monitor\` skill and post only on stalls).`,
      `- Give concurrent code authors isolated \`workspace: "${workspaceMode}"\` worktrees (or strictly disjoint owned file lists) so two workers NEVER edit the same file.`,
      `- Embed the **Worker Bootstrap** below verbatim into every worker brief.`,
      `- Never \`swarm kill\` a \`share\` or \`branch\` worker until its committed branch is verified and merged cleanly into the base working copy.`,
      ``,
      bootstrap,
      ``,
      `### Post-Integration External Orca Codex Review`,
      `After all verifiers approve, branches are integrated, and unit/type checks pass, run an independent external Codex review (\`${codexModel}\` at \`${codexEffort}\` effort):`,
      `\`\`\`sh`,
      codexDispatch.shellCommand,
      `\`\`\``,
      `Resolve any P0/P1 findings reported by Codex before posting final \`[done]\`.`,
    ].join('\n');
  }

  if (presetId === 'architecture-review') {
    return [
      `/swarm Run a multi-angle read-only architecture and code review swarm:`,
      ``,
      `### Review Scope`,
      userTask,
      ``,
      `### Multi-Angle Review Roster (Read-Only Workers + Synthesizer)`,
      `- **\`security\`** (\`${architectModel}\`): audit XSS, command/shell injection, iframe sandbox & CSP boundaries, capability leaks, and untrusted input handling.`,
      `- **\`performance\`** (\`${workerModel}\`): audit I/O bottlenecks, incremental caching, algorithmic complexity, memory bounds, and <2s hook execution budgets.`,
      `- **\`correctness\`** (\`${architectModel}\`): audit state invariants, race conditions, error handling/abort rollback safety, and Windows/POSIX path normalization.`,
      `- **\`orca-api-compliance\`** (\`${workerModel}\`): audit Orca manifest v2 schema, worker capability boundaries, \`--orca-*\` theme tokens, and i18n parity.`,
      `- **\`synthesizer\`** (\`${architectModel}\`): collect reports from all 4 review angles, verify \`file:line\` citations, deduplicate overlaps, and deliver a ranked P0-P3 report.`,
      `- **\`monitor\`** (\`${workerModel}\`): load \`swarm_monitor\` to watch for stalled reviewers.`,
      `- Reviewers MUST NOT modify repository files; embed the **Worker Bootstrap** below in every brief.`,
      ``,
      bootstrap,
    ].join('\n');
  }

  return [
    `/swarm Run a competing-hypotheses root-cause bug hunt and verified minimal fix swarm:`,
    ``,
    `### Bug Report / Symptom`,
    userTask,
    ``,
    `### Competing-Hypotheses & Fix Pipeline`,
    `- **Competing Investigators** (\`hypothesis-1\` on \`${architectModel}\`, \`hypothesis-2\` on \`${workerModel}\`, plus additional angles if warranted): investigate distinct root-cause theories in parallel without speculative edits; cite concrete code paths and logs on the board.`,
    `- **\`reproducer\`** (\`${workerModel}\`, \`workspace: "${workspaceMode}"\`): write a deterministic minimal failing test that reproduces the exact bug.`,
    `- **\`fixer\`** (\`${architectModel}\`, \`workspace: "${workspaceMode}"\`): once evidence proves the root cause, implement the smallest surgical fix (no unrelated refactors) and commit on its branch.`,
    `- **\`verifier\`** (\`${workerModel}\`, read-only): independently verify that the reproducer fails before the fix, passes after the fix, and the full test suite remains green before coordinator lands the fix and posts \`[done]\`.`,
    `- **\`monitor\`** (\`${workerModel}\`): load \`swarm_monitor\` to break any stall.`,
    `- Embed the **Worker Bootstrap** below into every worker brief.`,
    ``,
    bootstrap,
  ].join('\n');
}
