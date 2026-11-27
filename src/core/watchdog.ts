export type SupportedLocale = 'en' | 'ru';

export type StatusBarIcon = 'activity' | 'warning' | 'error' | 'check';
export type StatusBarTone = 'neutral' | 'accent' | 'warning' | 'danger' | 'success';
export type NotificationsLevel = 'critical' | 'all' | 'off';

export type WatchdogNotificationKind =
  | 'quota'
  | 'stall'
  | 'narrator-attention'
  | 'unmerged-share'
  | 'swarm-done';

export interface WatchdogStatusBarState {
  id: string;
  text: string;
  icon: StatusBarIcon;
  tone: StatusBarTone;
  tooltip: string;
  visible: boolean;
}

export interface WatchdogNotification {
  key: string;
  kind: WatchdogNotificationKind;
  severity: 'critical' | 'info';
  title: string;
  body: string;
  swarmId: string;
  memberName?: string;
  seq?: number;
}

export interface WatchdogEvaluation {
  statusBar: WatchdogStatusBarState;
  notifications: WatchdogNotification[];
}

export interface WatchdogWorktreeItemInput {
  exists?: boolean;
  branch?: string | null;
  headSha?: string | null;
  fullHeadSha?: string | null;
  dirtyCount?: number;
  untrackedCount?: number;
  aheadCount?: number;
  behindCount?: number;
  unmergedRisk?: boolean;
  memberName?: string | null;
  name?: string | null;
  workspaceMode?: string | null;
  worktreePath?: string | null;
  error?: string | null;
}

export interface WatchdogMemberFailureInput {
  kind?: string | null;
  type?: string | null;
  code?: number | string | null;
  message?: string | null;
  summary?: string | null;
}

export interface WatchdogMemberInput {
  name: string;
  role?: string | null;
  status?: string | null;
  killed?: boolean;
  donePosted?: boolean;
  quotaExhausted?: boolean;
  workspaceMode?: string | null;
  workspace_mode?: string | null;
  workspacePath?: string | null;
  workspace?: string | null;
  model?: string | null;
  desiredModel?: string | null;
  appliedModel?: string | null;
  failure?: WatchdogMemberFailureInput | string | null;
  error?: string | null;
  lastError?: string | null;
  worktree?: WatchdogWorktreeItemInput | null;
}

export interface WatchdogBoardPostInput {
  seq: number;
  agent?: string | null;
  author?: string | null;
  from?: string | null;
  text: string;
  kind?: string | null;
  channel?: string | null;
  isDone?: boolean;
  isStall?: boolean;
  hasDoneMarker?: boolean;
  hasStallMarker?: boolean;
}

export interface WatchdogAttentionItemInput {
  id?: string | null;
  kind?: string | null;
  type?: string | null;
  category?: string | null;
  severity?: string | null;
  priority?: string | null;
  level?: string | null;
  memberName?: string | null;
  member?: string | null;
  target?: string | null;
  seq?: number | null;
  title?: string | null;
  summary?: string | null;
  detail?: string | null;
  message?: string | null;
  text?: string | null;
}

export interface WatchdogNarratorViewInput {
  headline?: string | null;
  phase?: string | null;
  attention?: ReadonlyArray<WatchdogAttentionItemInput> | null;
}

export interface WatchdogWorktreeAuditInput {
  unmergedMembers?: ReadonlyArray<string> | null;
  safeToKillAll?: boolean;
  collisions?: ReadonlyArray<{ filePath: string; members: ReadonlyArray<string> }> | null;
  worktrees?:
    | Readonly<Record<string, WatchdogWorktreeItemInput>>
    | ReadonlyArray<WatchdogWorktreeItemInput>
    | null;
  members?:
    | Readonly<Record<string, WatchdogWorktreeItemInput>>
    | ReadonlyArray<WatchdogWorktreeItemInput>
    | null;
}

export interface WatchdogSnapshotInput {
  swarmId?: string | null;
  id?: string | null;
  conversationId?: string | null;
  title?: string | null;
  summary?: {
    id?: string | null;
    swarmId?: string | null;
    coordinatorConversationId?: string | null;
    title?: string | null;
  } | null;
  status?: string | null;
  phase?: string | null;
  completed?: boolean;
  coordinatorDone?: boolean;
  stalled?: boolean;
  members?: ReadonlyArray<WatchdogMemberInput> | null;
  messages?: ReadonlyArray<WatchdogBoardPostInput> | null;
  board?: ReadonlyArray<WatchdogBoardPostInput> | null;
  posts?: ReadonlyArray<WatchdogBoardPostInput> | null;
  systemAttention?: ReadonlyArray<WatchdogAttentionItemInput> | null;
  attention?: ReadonlyArray<WatchdogAttentionItemInput> | null;
  worktreeAudit?: WatchdogWorktreeAuditInput | null;
  narrator?: {
    view?: WatchdogNarratorViewInput | null;
    attention?: ReadonlyArray<WatchdogAttentionItemInput> | null;
    phase?: string | null;
  } | null;
  view?: WatchdogNarratorViewInput | null;
  narratorView?: WatchdogNarratorViewInput | null;
  overview?: {
    view?: WatchdogNarratorViewInput | null;
    attention?: ReadonlyArray<WatchdogAttentionItemInput> | null;
    phase?: string | null;
    headline?: string | null;
  } | null;
}

export interface SwarmWatchdogOptions {
  statusBarId?: string;
  maxSeenKeys?: number;
  locale?: SupportedLocale;
  notificationsLevel?: NotificationsLevel;
  visibleWhenIdle?: boolean;
  initialSeenKeys?: Iterable<string>;
}

export interface WatchdogEvaluateOptions {
  locale?: SupportedLocale;
  notificationsLevel?: NotificationsLevel;
  visibleWhenIdle?: boolean;
}

const DEFAULT_STATUS_BAR_ID = 'agy-swarm-status';
const DEFAULT_MAX_SEEN_KEYS = 500;
const HIGH_SEVERITY_LEVELS = new Set([
  'high',
  'critical',
  'urgent',
  'danger',
  'error',
  'p0',
  'p1',
]);

function slugifyKeySegment(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 80) || 'item';
}

const ANCHORED_DONE_RE = /^\s*(?:@[A-Za-z0-9_.-]+\s+)*\[done\](?:\s|$|:)/i;
const ANCHORED_STALL_RE = /^\s*(?:@[A-Za-z0-9_.-]+\s+)*\[stall\](?:\s|$|:)/i;
const ANCHORED_QUOTA_RE = /^\s*(?:@[A-Za-z0-9_.-]+\s+)*\[quota\](?:\s|$|:)/i;

function isQuotaText(text: string): boolean {
  return /\b429\b|RESOURCE_EXHAUSTED|quota\s+exhausted|rate[\s-]*limit|\[quota\]/i.test(text);
}

function isBriefPost(post: WatchdogBoardPostInput): boolean {
  return (post.kind ?? '').trim().toLowerCase() === 'brief';
}

function isBoardDonePost(post: WatchdogBoardPostInput): boolean {
  if (isBriefPost(post)) {
    return false;
  }
  if (typeof post.isDone === 'boolean') {
    return post.isDone;
  }
  if (typeof post.hasDoneMarker === 'boolean') {
    return post.hasDoneMarker;
  }
  return ANCHORED_DONE_RE.test(post.text ?? '');
}

function isBoardStallPost(post: WatchdogBoardPostInput): boolean {
  if (isBriefPost(post)) {
    return false;
  }
  if ((post.kind ?? '').trim().toLowerCase() === 'stall') {
    return true;
  }
  if (typeof post.isStall === 'boolean') {
    return post.isStall;
  }
  if (typeof post.hasStallMarker === 'boolean') {
    return post.hasStallMarker;
  }
  return ANCHORED_STALL_RE.test(post.text ?? '');
}

function isBoardQuotaPost(post: WatchdogBoardPostInput): boolean {
  if (isBriefPost(post)) {
    return false;
  }
  if ((post.kind ?? '').trim().toLowerCase() === 'quota') {
    return true;
  }
  return ANCHORED_QUOTA_RE.test(post.text ?? '');
}

function isAuxiliaryRole(member: WatchdogMemberInput): boolean {
  const name = member.name.toLowerCase();
  const role = (member.role ?? '').toLowerCase();
  return (
    name === 'coordinator' ||
    name === 'monitor' ||
    name === 'narrator' ||
    role === 'coordinator' ||
    role === 'monitor' ||
    role === 'narrator'
  );
}

export class SwarmWatchdog {
  private readonly statusBarId: string;
  private readonly maxSeenKeys: number;
  private readonly defaultLocale: SupportedLocale;
  private readonly defaultNotificationsLevel: NotificationsLevel;
  private readonly defaultVisibleWhenIdle: boolean;
  private seenKeys: Set<string>;

  constructor(options?: SwarmWatchdogOptions) {
    this.statusBarId = options?.statusBarId?.trim() || DEFAULT_STATUS_BAR_ID;
    this.maxSeenKeys = Math.max(16, options?.maxSeenKeys ?? DEFAULT_MAX_SEEN_KEYS);
    this.defaultLocale = options?.locale === 'ru' ? 'ru' : 'en';
    this.defaultNotificationsLevel = options?.notificationsLevel ?? 'all';
    this.defaultVisibleWhenIdle = options?.visibleWhenIdle ?? true;
    this.seenKeys = new Set<string>();
    if (options?.initialSeenKeys) {
      this.loadSeenKeys(options.initialSeenKeys);
    }
  }

  /**
   * Exports deduplication keys for persistence in `orca.storage`.
   */
  public exportSeenKeys(): string[] {
    return Array.from(this.seenKeys);
  }

  /**
   * Restores deduplication keys previously saved in `orca.storage`.
   */
  public loadSeenKeys(keys: Iterable<string> | null | undefined): void {
    this.seenKeys.clear();
    if (!keys) {
      return;
    }
    for (const key of keys) {
      if (typeof key === 'string' && key.trim().length > 0) {
        this.rememberKey(key.trim());
      }
    }
  }

  public resetSeenKeys(): void {
    this.seenKeys.clear();
  }

  public hasSeenKey(key: string): boolean {
    return this.seenKeys.has(key);
  }

  /**
   * Evaluates a swarm snapshot + optional worktree audit into an Orca statusBar update
   * and deduplicated notifications across:
   * 1. `429` / quota exhaustion
   * 2. `[stall]`
   * 3. Narrator high-severity `decision` / `failure`
   * 4. Unmerged `share` branch on a `[done]` worker
   * 5. `[done]` whole-swarm completion
   */
  public evaluate(
    snapshot: WatchdogSnapshotInput | null | undefined,
    worktreeAudit?: WatchdogWorktreeAuditInput | null,
    options?: WatchdogEvaluateOptions,
  ): WatchdogEvaluation {
    const locale: SupportedLocale = options?.locale ?? this.defaultLocale;
    const notificationsLevel: NotificationsLevel =
      options?.notificationsLevel ?? this.defaultNotificationsLevel;
    const visibleWhenIdle = options?.visibleWhenIdle ?? this.defaultVisibleWhenIdle;

    if (!snapshot) {
      return {
        statusBar: {
          id: this.statusBarId,
          text: locale === 'ru' ? 'Рой: ожидание' : 'Swarm: idle',
          icon: 'activity',
          tone: 'neutral',
          tooltip:
            locale === 'ru'
              ? 'AGY Swarm Bridge — нет активного роя'
              : 'Google Antigravity Swarm Bridge — no active swarm',
          visible: visibleWhenIdle,
        },
        notifications: [],
      };
    }

    const effectiveAudit = worktreeAudit ?? snapshot.worktreeAudit ?? undefined;

    const swarmId =
      snapshot.swarmId?.trim() ||
      snapshot.id?.trim() ||
      snapshot.summary?.id?.trim() ||
      snapshot.summary?.swarmId?.trim() ||
      snapshot.conversationId?.trim() ||
      snapshot.summary?.coordinatorConversationId?.trim() ||
      'default-swarm';
    const title =
      snapshot.title?.trim() ||
      snapshot.summary?.title?.trim() ||
      'AGY Swarm';
    const members = snapshot.members ?? [];
    const posts = snapshot.messages ?? snapshot.board ?? snapshot.posts ?? [];
    const systemAttention = [
      ...(snapshot.systemAttention ?? []),
      ...(snapshot.attention ?? []),
    ];

    let workingCount = 0;
    let waitingCount = 0;
    let killedCount = 0;
    const killedMemberNames = new Set<string>();
    const doneSenders = new Set<string>();

    for (const post of posts) {
      const sender = (post.agent ?? post.author ?? post.from ?? '').trim();
      if (sender && isBoardDonePost(post)) {
        doneSenders.add(sender);
      }
    }

    for (const member of members) {
      const isKilled = Boolean(member.killed) || member.status === 'killed';
      if (isKilled) {
        killedCount += 1;
        killedMemberNames.add(member.name);
      } else if (member.status === 'working') {
        workingCount += 1;
      } else {
        waitingCount += 1;
      }
      if (member.donePosted) {
        doneSenders.add(member.name);
      }
    }

    const candidates: WatchdogNotification[] = [];

    // 1. Detect 429 / Quota & runtime member errors (ignoring already-killed members)
    const quotaMembers = new Set<string>();
    let runtimeErrorCount = 0;

    for (const member of members) {
      if (killedMemberNames.has(member.name)) {
        continue;
      }
      const failure = member.failure;
      const failureKind =
        typeof failure === 'string'
          ? failure.toLowerCase()
          : (failure?.kind ?? failure?.type ?? '').toLowerCase();
      const failureMsg =
        typeof failure === 'string'
          ? failure
          : `${failure?.code ?? ''} ${failure?.message ?? ''} ${failure?.summary ?? ''} ${member.error ?? ''} ${member.lastError ?? ''}`.trim();

      if (
        Boolean(member.quotaExhausted) ||
        failureKind === 'quota' ||
        failureKind === 'quota_exhausted' ||
        (typeof failure === 'object' && failure !== null && Number(failure.code) === 429) ||
        isQuotaText(failureMsg)
      ) {
        quotaMembers.add(member.name);
        const modelLabel = member.appliedModel ?? member.model ?? 'default';
        candidates.push({
          key: `quota:${swarmId}:${member.name}`,
          kind: 'quota',
          severity: 'critical',
          swarmId,
          memberName: member.name,
          title:
            locale === 'ru'
              ? `AGY Swarm: исчерпана квота 429 (@${member.name})`
              : `AGY Swarm: 429 Quota Exhausted (@${member.name})`,
          body:
            locale === 'ru'
              ? `Воркер @${member.name} (${modelLabel}) упёрся в лимит 429/квоту в "${title}". Переключите модель через swarm{action:"model"}.`
              : `Worker @${member.name} (${modelLabel}) hit 429 / quota exhaustion in "${title}". Switch its model via swarm{action:"model"}.`,
        });
      } else if (
        failureKind === 'error' ||
        member.status === 'error' ||
        Boolean(member.error?.trim()) ||
        Boolean(member.lastError?.trim())
      ) {
        runtimeErrorCount += 1;
      }
    }

    for (const item of systemAttention) {
      const kind = (item.kind ?? item.type ?? item.category ?? '').toLowerCase();
      const target = (item.memberName ?? item.member ?? item.target ?? '').trim();
      if (target && killedMemberNames.has(target)) {
        continue;
      }
      const msg = `${item.title ?? ''} ${item.summary ?? ''} ${item.detail ?? ''} ${item.message ?? ''} ${item.text ?? ''}`.trim();
      if (kind === 'quota' || kind === 'quota_exhausted' || isQuotaText(msg)) {
        const memberKey = target || 'swarm';
        if (!quotaMembers.has(memberKey)) {
          quotaMembers.add(memberKey);
          candidates.push({
            key: `quota:${swarmId}:${memberKey}`,
            kind: 'quota',
            severity: 'critical',
            swarmId,
            memberName: target || undefined,
            seq: item.seq ?? undefined,
            title:
              locale === 'ru'
                ? `AGY Swarm: лимит квоты 429 (${target ? `@${target}` : title})`
                : `AGY Swarm: 429 Quota Alert (${target ? `@${target}` : title})`,
            body:
              msg ||
              (locale === 'ru'
                ? `Обнаружен отказ по квоте 429 в рое "${title}".`
                : `Detected 429 quota exhaustion in swarm "${title}".`),
          });
        }
      } else if (kind === 'error' || kind === 'worker_error') {
        runtimeErrorCount += 1;
      }
    }

    for (const post of posts) {
      const sender = (post.agent ?? post.author ?? post.from ?? '').trim() || 'board';
      if (sender !== 'board' && killedMemberNames.has(sender)) {
        continue;
      }
      if (isBoardQuotaPost(post)) {
        if (!quotaMembers.has(sender)) {
          quotaMembers.add(sender);
          candidates.push({
            key: `quota:${swarmId}:${sender}`,
            kind: 'quota',
            severity: 'critical',
            swarmId,
            memberName: sender !== 'board' ? sender : undefined,
            seq: post.seq,
            title:
              locale === 'ru'
                ? `AGY Swarm: предупреждение о квоте 429 (#${post.seq})`
                : `AGY Swarm: 429 Quota Warning (#${post.seq})`,
            body: (post.text ?? '').slice(0, 240),
          });
        }
      }
    }

    // 2. Detect [stall]
    let stallDetected = Boolean(snapshot.stalled);
    let stallAdded = false;

    for (const post of posts) {
      if (isBoardStallPost(post)) {
        stallDetected = true;
        stallAdded = true;
        candidates.push({
          key: `stall:${swarmId}:seq:${post.seq}`,
          kind: 'stall',
          severity: 'critical',
          swarmId,
          seq: post.seq,
          title:
            locale === 'ru'
              ? `AGY Swarm: рой завис [stall] (#${post.seq})`
              : `AGY Swarm: Stall Detected [stall] (#${post.seq})`,
          body:
            (post.text ?? '').trim().slice(0, 240) ||
            (locale === 'ru'
              ? `Монитор зафиксировал остановку прогресса в "${title}".`
              : `Monitor reported a swarm stall in "${title}".`),
        });
      }
    }

    for (const item of systemAttention) {
      const kind = (item.kind ?? item.type ?? item.category ?? '').toLowerCase();
      if (kind === 'stall' || kind === 'stuck') {
        stallDetected = true;
        if (!stallAdded) {
          const slug =
            item.id ??
            (item.seq !== undefined && item.seq !== null
              ? `seq:${item.seq}`
              : slugifyKeySegment(
                  item.target ??
                    item.memberName ??
                    item.summary ??
                    item.detail ??
                    item.message ??
                    'active',
                ));
          candidates.push({
            key: `stall:${swarmId}:${slug}`,
            kind: 'stall',
            severity: 'critical',
            swarmId,
            memberName: (item.memberName ?? item.member ?? item.target) ?? undefined,
            seq: item.seq ?? undefined,
            title:
              locale === 'ru'
                ? `AGY Swarm: обнаружен простой [stall] (${title})`
                : `AGY Swarm: Swarm Stall Detected (${title})`,
            body:
              (item.summary ?? item.detail ?? item.message ?? item.text ?? '').trim() ||
              (locale === 'ru'
                ? `Все воркеры ожидают без активного прогресса в "${title}".`
                : `Workers are parked with no active progress in "${title}".`),
          });
          stallAdded = true;
        }
      }
    }

    if (stallDetected && !stallAdded) {
      candidates.push({
        key: `stall:${swarmId}:active`,
        kind: 'stall',
        severity: 'critical',
        swarmId,
        title:
          locale === 'ru'
            ? `AGY Swarm: обнаружен простой [stall] (${title})`
            : `AGY Swarm: Swarm Stall Detected (${title})`,
        body:
          locale === 'ru'
            ? `Рой "${title}" остановился и ожидает вмешательства.`
            : `Swarm "${title}" appears stalled and needs a nudge.`,
      });
    }

    // 3. Detect Narrator high-severity decision / failure (first populated alias only)
    const narratorAttentionSources = [
      snapshot.narrator?.view?.attention,
      snapshot.narrator?.attention,
      snapshot.view?.attention,
      snapshot.narratorView?.attention,
      snapshot.overview?.view?.attention,
      snapshot.overview?.attention,
    ];
    const narratorAttention: ReadonlyArray<WatchdogAttentionItemInput> =
      narratorAttentionSources.find((arr) => Array.isArray(arr) && arr.length > 0) ?? [];

    let highSeverityNarratorFailureCount = 0;
    let highSeverityNarratorDecisionCount = 0;
    const seenNarratorKeysInPass = new Set<string>();

    for (const att of narratorAttention) {
      const rawKind = (att.kind ?? att.type ?? att.category ?? '').trim().toLowerCase();
      if (rawKind !== 'decision' && rawKind !== 'failure') {
        continue;
      }
      const rawSeverity = (att.severity ?? att.priority ?? att.level ?? '').trim().toLowerCase();
      if (!HIGH_SEVERITY_LEVELS.has(rawSeverity)) {
        continue;
      }

      const headlineText = (
        att.title ??
        att.summary ??
        att.detail ??
        att.message ??
        att.text ??
        ''
      ).trim();
      const itemId =
        att.id?.trim() ||
        (att.seq !== undefined && att.seq !== null
          ? `seq-${att.seq}`
          : slugifyKeySegment(headlineText || rawKind));
      const narratorKey = `narrator:${swarmId}:${rawKind}:${itemId}`;
      if (seenNarratorKeysInPass.has(narratorKey)) {
        continue;
      }
      seenNarratorKeysInPass.add(narratorKey);

      if (rawKind === 'failure') {
        highSeverityNarratorFailureCount += 1;
      } else {
        highSeverityNarratorDecisionCount += 1;
      }

      candidates.push({
        key: narratorKey,
        kind: 'narrator-attention',
        severity: 'critical',
        swarmId,
        memberName: (att.memberName ?? att.member ?? att.target) ?? undefined,
        seq: att.seq ?? undefined,
        title:
          rawKind === 'decision'
            ? locale === 'ru'
              ? `AGY Swarm: требуется решение (${title})`
              : `AGY Swarm: High-Severity Decision Required (${title})`
            : locale === 'ru'
              ? `AGY Swarm: критический сбой Narrator (${title})`
              : `AGY Swarm: High-Severity Failure Reported (${title})`,
        body:
          headlineText ||
          (locale === 'ru'
            ? `Narrator отметил критический элемент (${rawKind}) в "${title}".`
            : `Narrator flagged a high-severity ${rawKind} in "${title}".`),
      });
    }

    // 4. Detect unmerged `share` (or `branch`) worktrees on `[done]` workers
    const auditUnmergedSet = new Set<string>(effectiveAudit?.unmergedMembers ?? []);
    const auditByMember = new Map<string, WatchdogWorktreeItemInput>();

    const registerWorktreeMap = (
      source:
        | Readonly<Record<string, WatchdogWorktreeItemInput>>
        | ReadonlyArray<WatchdogWorktreeItemInput>
        | null
        | undefined,
    ) => {
      if (!source) {
        return;
      }
      if (Array.isArray(source)) {
        for (const entry of source) {
          const key = (entry.memberName ?? entry.name ?? '').trim();
          if (key) {
            auditByMember.set(key, entry);
          }
        }
      } else {
        for (const [key, entry] of Object.entries(
          source as Record<string, WatchdogWorktreeItemInput>,
        )) {
          auditByMember.set(key, entry);
        }
      }
    };

    registerWorktreeMap(effectiveAudit?.worktrees);
    registerWorktreeMap(effectiveAudit?.members);

    const unmergedDoneMembers: string[] = [];

    for (const member of members) {
      const memberDone = Boolean(member.donePosted) || doneSenders.has(member.name);
      if (!memberDone) {
        continue;
      }
      const isKilled = Boolean(member.killed) || member.status === 'killed';
      const wt = auditByMember.get(member.name) ?? member.worktree ?? undefined;
      const mode = (
        member.workspaceMode ??
        member.workspace_mode ??
        wt?.workspaceMode ??
        ''
      ).toLowerCase();

      if (mode === 'inherit') {
        continue;
      }
      const isShareOrBranch =
        mode === 'share' ||
        mode === 'branch' ||
        wt !== undefined ||
        auditUnmergedSet.has(member.name);
      if (!isShareOrBranch) {
        continue;
      }
      if (isKilled && wt?.exists === false) {
        continue;
      }

      const hasUnmergedWork =
        auditUnmergedSet.has(member.name) ||
        Boolean(wt?.unmergedRisk) ||
        (wt?.aheadCount ?? 0) > 0 ||
        (wt?.dirtyCount ?? 0) > 0 ||
        (wt?.untrackedCount ?? 0) > 0;

      if (hasUnmergedWork) {
        unmergedDoneMembers.push(member.name);
        const branchInfo = wt?.branch ? ` (${wt.branch})` : '';
        candidates.push({
          key: `unmerged-share:${swarmId}:${member.name}`,
          kind: 'unmerged-share',
          severity: 'critical',
          swarmId,
          memberName: member.name,
          title:
            locale === 'ru'
              ? `AGY Swarm: невлитая share-ветка у @${member.name}`
              : `AGY Swarm: Unmerged share Branch (@${member.name})`,
          body:
            locale === 'ru'
              ? `Воркер @${member.name}${branchInfo} опубликовал [done], но его ветка ещё не влита. Слейте изменения до swarm kill!`
              : `Worker @${member.name}${branchInfo} posted [done] with unmerged changes. Merge or cherry-pick before swarm kill!`,
        });
      }
    }

    // 5. Detect `[done]` whole-swarm completion
    const narratorPhase = (
      snapshot.narrator?.view?.phase ??
      snapshot.narrator?.phase ??
      snapshot.view?.phase ??
      snapshot.narratorView?.phase ??
      snapshot.overview?.view?.phase ??
      snapshot.overview?.phase ??
      ''
    ).toLowerCase();
    const snapshotPhase = (snapshot.phase ?? snapshot.status ?? '').toLowerCase();

    const taskWorkers = members.filter((m) => !isAuxiliaryRole(m));
    const hasCompletedTaskWorker = taskWorkers.some(
      (m) => Boolean(m.donePosted) || doneSenders.has(m.name),
    );
    const allTaskWorkersDone =
      taskWorkers.length > 0 &&
      workingCount === 0 &&
      hasCompletedTaskWorker &&
      taskWorkers.every(
        (m) =>
          Boolean(m.donePosted) ||
          doneSenders.has(m.name) ||
          Boolean(m.killed) ||
          m.status === 'killed',
      );

    const coordinatorPostedDone =
      doneSenders.has('coordinator') || Boolean(snapshot.coordinatorDone);
    const explicitComplete =
      Boolean(snapshot.completed) ||
      snapshotPhase === 'completed' ||
      snapshotPhase === 'done' ||
      narratorPhase === 'done' ||
      narratorPhase === 'complete' ||
      narratorPhase === 'completed';

    const hasCriticalBlocker =
      quotaMembers.size > 0 ||
      runtimeErrorCount > 0 ||
      stallDetected ||
      highSeverityNarratorFailureCount > 0;

    const swarmCompleted =
      coordinatorPostedDone ||
      explicitComplete ||
      (allTaskWorkersDone && !hasCriticalBlocker);

    if (swarmCompleted) {
      candidates.push({
        key: `swarm-done:${swarmId}`,
        kind: 'swarm-done',
        severity: 'info',
        swarmId,
        title:
          locale === 'ru'
            ? `AGY Swarm: рой завершил работу [done]`
            : `AGY Swarm: Swarm Completed [done]`,
        body:
          locale === 'ru'
            ? `Рой "${title}" завершил выполнение всех задач.`
            : `Swarm "${title}" has completed all assigned tasks.`,
      });
    }

    // Filter & deduplicate notifications
    const emittedNotifications: WatchdogNotification[] = [];
    if (notificationsLevel !== 'off') {
      for (const candidate of candidates) {
        if (notificationsLevel === 'critical' && candidate.severity !== 'critical') {
          continue;
        }
        if (this.seenKeys.has(candidate.key)) {
          continue;
        }
        this.rememberKey(candidate.key);
        emittedNotifications.push(candidate);
      }
    }

    // Compute Status Bar state (`neutral` | `accent` | `warning` | `danger` | `success`)
    const collisionCount = effectiveAudit?.collisions?.length ?? 0;
    const statusBar = this.computeStatusBar({
      locale,
      title,
      workingCount,
      waitingCount,
      killedCount,
      quotaCount: quotaMembers.size,
      runtimeErrorCount,
      highSeverityNarratorFailureCount,
      highSeverityNarratorDecisionCount,
      stallDetected,
      collisionCount,
      unmergedDoneCount: unmergedDoneMembers.length,
      swarmCompleted,
    });

    return {
      statusBar,
      notifications: emittedNotifications,
    };
  }

  private rememberKey(key: string): void {
    if (this.seenKeys.has(key)) {
      this.seenKeys.delete(key);
    }
    this.seenKeys.add(key);
    while (this.seenKeys.size > this.maxSeenKeys) {
      const oldest = this.seenKeys.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.seenKeys.delete(oldest);
    }
  }

  private computeStatusBar(params: {
    locale: SupportedLocale;
    title: string;
    workingCount: number;
    waitingCount: number;
    killedCount: number;
    quotaCount: number;
    runtimeErrorCount: number;
    highSeverityNarratorFailureCount: number;
    highSeverityNarratorDecisionCount: number;
    stallDetected: boolean;
    collisionCount: number;
    unmergedDoneCount: number;
    swarmCompleted: boolean;
  }): WatchdogStatusBarState {
    const {
      locale,
      title,
      workingCount,
      waitingCount,
      killedCount,
      quotaCount,
      runtimeErrorCount,
      highSeverityNarratorFailureCount,
      highSeverityNarratorDecisionCount,
      stallDetected,
      collisionCount,
      unmergedDoneCount,
      swarmCompleted,
    } = params;

    const countsSuffix =
      locale === 'ru'
        ? `${workingCount} в работе · ${waitingCount} ждут · ${killedCount} заверш.`
        : `${workingCount} working · ${waitingCount} waiting · ${killedCount} killed`;

    if (quotaCount > 0 || runtimeErrorCount > 0 || highSeverityNarratorFailureCount > 0) {
      const text =
        quotaCount > 0
          ? locale === 'ru'
            ? `Рой: квота 429 (${quotaCount})`
            : `Swarm: 429 quota (${quotaCount})`
          : locale === 'ru'
            ? `Рой: ошибка (${runtimeErrorCount + highSeverityNarratorFailureCount})`
            : `Swarm: error (${runtimeErrorCount + highSeverityNarratorFailureCount})`;

      return {
        id: this.statusBarId,
        text,
        icon: 'error',
        tone: 'danger',
        tooltip: `${title} — ${countsSuffix}`,
        visible: true,
      };
    }

    if (
      stallDetected ||
      collisionCount > 0 ||
      unmergedDoneCount > 0 ||
      highSeverityNarratorDecisionCount > 0
    ) {
      let text: string;
      if (stallDetected) {
        text = locale === 'ru' ? 'Рой: простой [stall]' : 'Swarm: stalled';
      } else if (collisionCount > 0) {
        text =
          locale === 'ru'
            ? `Рой: коллизии (${collisionCount})`
            : `Swarm: collision (${collisionCount})`;
      } else if (unmergedDoneCount > 0) {
        text =
          locale === 'ru'
            ? `Рой: не влито (${unmergedDoneCount})`
            : `Swarm: unmerged (${unmergedDoneCount})`;
      } else {
        text = locale === 'ru' ? 'Рой: нужно решение' : 'Swarm: decision needed';
      }

      return {
        id: this.statusBarId,
        text,
        icon: 'warning',
        tone: 'warning',
        tooltip: `${title} — ${countsSuffix}`,
        visible: true,
      };
    }

    if (swarmCompleted) {
      return {
        id: this.statusBarId,
        text: locale === 'ru' ? 'Рой: готово [done]' : 'Swarm: done',
        icon: 'check',
        tone: 'success',
        tooltip: `${title} — ${countsSuffix}`,
        visible: true,
      };
    }

    if (workingCount > 0) {
      return {
        id: this.statusBarId,
        text:
          locale === 'ru'
            ? `Рой: ${workingCount} актив. · ${waitingCount} ждут`
            : `Swarm: ${workingCount} working · ${waitingCount} waiting`,
        icon: 'activity',
        tone: 'accent',
        tooltip: `${title} — ${countsSuffix}`,
        visible: true,
      };
    }

    return {
      id: this.statusBarId,
      text:
        waitingCount > 0
          ? locale === 'ru'
            ? `Рой: ${waitingCount} ждут`
            : `Swarm: ${waitingCount} waiting`
          : locale === 'ru'
            ? 'Рой: ожидание'
            : 'Swarm: idle',
      icon: 'activity',
      tone: 'neutral',
      tooltip: `${title} — ${countsSuffix}`,
      visible: true,
    };
  }
}
