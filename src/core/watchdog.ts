export type SupportedLocale = 'en' | 'ru';

export type StatusBarIcon = 'activity' | 'warning' | 'error' | 'check';
export type StatusBarTone = 'neutral' | 'accent' | 'warning' | 'danger' | 'success';
export type NotificationsLevel = 'critical' | 'all' | 'off';

export type WatchdogNotificationKind =
  | 'quota'
  | 'stall'
  | 'narrator-attention'
  | 'unmerged-share'
  | 'file-collision'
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
  stepIndex?: number | null;
  timestamp?: string | null;
}

export interface WatchdogMemberInput {
  name: string;
  role?: string | null;
  status?: string | null;
  killed?: boolean;
  donePosted?: boolean;
  quotaExhausted?: boolean;
  steps?: number | null;
  stepCount?: number | null;
  updatedAt?: number | null;
  transcriptMtimeMs?: number | null;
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
  autoCommitSeen?: boolean;
  notifyCollisions?: boolean;
  initialSeenKeys?: Iterable<string>;
}

export interface WatchdogEvaluateOptions {
  locale?: SupportedLocale;
  notificationsLevel?: NotificationsLevel;
  visibleWhenIdle?: boolean;
  autoCommitSeen?: boolean;
  notifyCollisions?: boolean;
}

export const MAX_STATUS_BAR_TEXT_CHARS = 64;
export const MAX_STATUS_BAR_TOOLTIP_CHARS = 256;
export const MAX_NOTIFICATION_TITLE_CHARS = 120;
export const MAX_NOTIFICATION_BODY_CHARS = 1000;

const DEFAULT_STATUS_BAR_ID = 'agy-swarm-status';
const DEFAULT_MAX_SEEN_KEYS = 500;
const WM_SEQ_PREFIX = '__wm:seq:';
const WM_TS_PREFIX = '__wm:ts:';
const HIGH_SEVERITY_LEVELS = new Set([
  'high',
  'critical',
  'urgent',
  'danger',
  'error',
  'p0',
  'p1',
]);

function clampText(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (maxChars <= 0) return '';
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars === 1) return '…';
  let cut = maxChars - 1;
  const lastCode = cleaned.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
    cut -= 1;
  }
  return `${cleaned.slice(0, cut).trimEnd()}…`;
}

function parseSeqFromKey(key: string): { swarmId: string; seq: number } | null {
  const match = /^[^:]+:(.+):seq[:-](\d+)$/.exec(key);
  if (!match) return null;
  const seq = Number.parseInt(match[2], 10);
  if (!Number.isInteger(seq) || seq <= 0) return null;
  const body = match[1];
  const prefix = key.slice(0, key.indexOf(':'));
  let swarmId = body;
  if (prefix === 'quota' || prefix === 'narrator') {
    const lastColon = body.lastIndexOf(':');
    if (lastColon > 0) {
      swarmId = body.slice(0, lastColon);
    }
  }
  return swarmId ? { swarmId, seq } : null;
}

function parseTimestampFromKey(key: string): { swarmId: string; tsMs: number } | null {
  const match = /^[^:]+:(.+):at:(\d+)$/.exec(key);
  if (!match) return null;
  const tsMs = Number.parseInt(match[2], 10);
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null;
  const body = match[1];
  const prefix = key.slice(0, key.indexOf(':'));
  let swarmId = body;
  if (prefix === 'quota' || prefix === 'narrator') {
    const lastColon = body.lastIndexOf(':');
    if (lastColon > 0) {
      swarmId = body.slice(0, lastColon);
    }
  }
  return swarmId ? { swarmId, tsMs } : null;
}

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

interface SeenKeyMeta {
  swarmId: string;
  seq?: number;
  tsMs?: number;
}

interface QuotaEpisodeState {
  active: boolean;
  episode: number;
}

export class SwarmWatchdog {
  private readonly statusBarId: string;
  private readonly maxSeenKeys: number;
  private defaultLocale: SupportedLocale;
  private readonly defaultNotificationsLevel: NotificationsLevel;
  private readonly defaultVisibleWhenIdle: boolean;
  private readonly defaultAutoCommitSeen: boolean;
  private readonly defaultNotifyCollisions: boolean;
  private seenKeys: Set<string>;
  private readonly seenKeyMeta: Map<string, SeenKeyMeta>;
  private readonly evictedSeqWatermark: Map<string, number>;
  private readonly evictedTsWatermark: Map<string, number>;
  private readonly memberQuotaEpisodes: Map<string, QuotaEpisodeState>;

  constructor(options?: SwarmWatchdogOptions) {
    this.statusBarId = options?.statusBarId?.trim() || DEFAULT_STATUS_BAR_ID;
    this.maxSeenKeys = Math.max(16, options?.maxSeenKeys ?? DEFAULT_MAX_SEEN_KEYS);
    this.defaultLocale = options?.locale === 'ru' ? 'ru' : 'en';
    this.defaultNotificationsLevel = options?.notificationsLevel ?? 'all';
    this.defaultVisibleWhenIdle = options?.visibleWhenIdle ?? true;
    this.defaultAutoCommitSeen = options?.autoCommitSeen ?? true;
    this.defaultNotifyCollisions = options?.notifyCollisions ?? true;
    this.seenKeys = new Set<string>();
    this.seenKeyMeta = new Map<string, SeenKeyMeta>();
    this.evictedSeqWatermark = new Map<string, number>();
    this.evictedTsWatermark = new Map<string, number>();
    this.memberQuotaEpisodes = new Map<string, QuotaEpisodeState>();
    if (options?.initialSeenKeys) {
      this.loadSeenKeys(options.initialSeenKeys);
    }
  }

  public setLocale(locale: SupportedLocale): void {
    this.defaultLocale = locale === 'ru' ? 'ru' : 'en';
  }

  /**
   * Exports deduplication keys (plus any non-zero eviction watermarks) for persistence in `orca.storage`.
   */
  public exportSeenKeys(): string[] {
    const out = Array.from(this.seenKeys);
    for (const [swarmId, seq] of this.evictedSeqWatermark.entries()) {
      if (seq > 0) {
        out.push(`${WM_SEQ_PREFIX}${swarmId}:${seq}`);
      }
    }
    for (const [swarmId, tsMs] of this.evictedTsWatermark.entries()) {
      if (tsMs > 0) {
        out.push(`${WM_TS_PREFIX}${swarmId}:${tsMs}`);
      }
    }
    return out;
  }

  /**
   * Restores deduplication keys and eviction watermarks previously saved in `orca.storage`.
   */
  public loadSeenKeys(keys: Iterable<string> | null | undefined): void {
    this.seenKeys.clear();
    this.seenKeyMeta.clear();
    this.evictedSeqWatermark.clear();
    this.evictedTsWatermark.clear();
    if (!keys) {
      return;
    }
    for (const rawKey of keys) {
      if (typeof rawKey !== 'string') continue;
      const key = rawKey.trim();
      if (!key) continue;

      if (key.startsWith(WM_SEQ_PREFIX)) {
        const rest = key.slice(WM_SEQ_PREFIX.length);
        const lastColon = rest.lastIndexOf(':');
        if (lastColon > 0) {
          const swarmId = rest.slice(0, lastColon);
          const seq = Number.parseInt(rest.slice(lastColon + 1), 10);
          if (swarmId && Number.isInteger(seq) && seq > 0) {
            const prev = this.evictedSeqWatermark.get(swarmId) ?? 0;
            if (seq > prev) this.evictedSeqWatermark.set(swarmId, seq);
          }
        }
        continue;
      }

      if (key.startsWith(WM_TS_PREFIX)) {
        const rest = key.slice(WM_TS_PREFIX.length);
        const lastColon = rest.lastIndexOf(':');
        if (lastColon > 0) {
          const swarmId = rest.slice(0, lastColon);
          const tsMs = Number.parseInt(rest.slice(lastColon + 1), 10);
          if (swarmId && Number.isFinite(tsMs) && tsMs > 0) {
            const prev = this.evictedTsWatermark.get(swarmId) ?? 0;
            if (tsMs > prev) this.evictedTsWatermark.set(swarmId, tsMs);
          }
        }
        continue;
      }

      this.rememberKey(key);
    }
  }

  /**
   * Acknowledges notifications after actual host delivery succeeds (`delivered: true`).
   */
  public markDelivered(
    items: Iterable<string | Pick<WatchdogNotification, 'key' | 'swarmId' | 'seq'>>,
  ): void {
    for (const item of items) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) {
          this.rememberKey(trimmed);
        }
      } else if (item && typeof item.key === 'string' && item.key.trim()) {
        this.rememberKey(item.key.trim(), {
          swarmId: item.swarmId,
          seq: item.seq,
        });
      }
    }
  }

  public getSeqWatermark(swarmId: string): number {
    return this.evictedSeqWatermark.get(swarmId) ?? 0;
  }

  public resetSeenKeys(): void {
    this.seenKeys.clear();
    this.seenKeyMeta.clear();
    this.evictedSeqWatermark.clear();
    this.evictedTsWatermark.clear();
    this.memberQuotaEpisodes.clear();
  }

  public hasSeenKey(key: string): boolean {
    if (this.seenKeys.has(key)) {
      return true;
    }
    const parsedSeq = parseSeqFromKey(key);
    if (parsedSeq) {
      const wm = this.evictedSeqWatermark.get(parsedSeq.swarmId) ?? 0;
      if (wm > 0 && parsedSeq.seq <= wm) {
        return true;
      }
    }
    const parsedTs = parseTimestampFromKey(key);
    if (parsedTs) {
      const wmTs = this.evictedTsWatermark.get(parsedTs.swarmId) ?? 0;
      if (wmTs > 0 && parsedTs.tsMs <= wmTs) {
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates a swarm snapshot + optional worktree audit into an Orca statusBar update
   * and deduplicated notifications across:
   * 1. `429` / quota exhaustion (active episode state)
   * 2. `[stall]` (unresolved latest stall episode)
   * 3. Narrator high-severity `decision` / `failure`
   * 4. Unmerged `share` branch on a `[done]` worker
   * 5. File collisions across worker worktrees (separate notification policy from statusBar)
   * 6. `[done]` whole-swarm completion
   */
  public evaluate(
    snapshot: WatchdogSnapshotInput | null | undefined,
    worktreeAudit?: WatchdogWorktreeAuditInput | null,
    options?: WatchdogEvaluateOptions,
  ): WatchdogEvaluation {
    const locale: SupportedLocale =
      options?.locale === 'ru'
        ? 'ru'
        : options?.locale === 'en'
          ? 'en'
          : this.defaultLocale;
    const notificationsLevel: NotificationsLevel =
      options?.notificationsLevel ?? this.defaultNotificationsLevel;
    const visibleWhenIdle = options?.visibleWhenIdle ?? this.defaultVisibleWhenIdle;
    const autoCommitSeen = options?.autoCommitSeen ?? this.defaultAutoCommitSeen;
    const notifyCollisions = options?.notifyCollisions ?? this.defaultNotifyCollisions;

    if (!snapshot) {
      return {
        statusBar: {
          id: this.statusBarId,
          text: clampText(
            locale === 'ru' ? 'Рой: ожидание' : 'Swarm: idle',
            MAX_STATUS_BAR_TEXT_CHARS,
          ),
          icon: 'activity',
          tone: 'neutral',
          tooltip: clampText(
            locale === 'ru'
              ? 'AGY Swarm Bridge — нет активного роя'
              : 'Google Antigravity Swarm Bridge — no active swarm',
            MAX_STATUS_BAR_TOOLTIP_CHARS,
          ),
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
    const rawPosts = snapshot.messages ?? snapshot.board ?? snapshot.posts ?? [];
    const posts = [...rawPosts].sort((a, b) => a.seq - b.seq);
    const systemAttention = [
      ...(snapshot.systemAttention ?? []),
      ...(snapshot.attention ?? []),
    ];

    let workingCount = 0;
    let waitingCount = 0;
    let killedCount = 0;
    const killedMemberNames = new Set<string>();
    const doneSenders = new Set<string>();
    const memberByName = new Map<string, WatchdogMemberInput>();

    for (const post of posts) {
      const sender = (post.agent ?? post.author ?? post.from ?? '').trim();
      if (sender && isBoardDonePost(post)) {
        doneSenders.add(sender);
      }
    }

    for (const member of members) {
      memberByName.set(member.name, member);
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
    const coordinatorPostedDone =
      doneSenders.has('coordinator') || Boolean(snapshot.coordinatorDone);
    const explicitComplete =
      Boolean(snapshot.completed) ||
      snapshotPhase === 'completed' ||
      snapshotPhase === 'done' ||
      narratorPhase === 'done' ||
      narratorPhase === 'complete' ||
      narratorPhase === 'completed';
    const swarmExplicitlyDone = coordinatorPostedDone || explicitComplete;

    const candidates: WatchdogNotification[] = [];

    // 1. Detect active 429 / Quota & runtime member errors (latest episode state, ignoring killed)
    const quotaMembers = new Set<string>();
    const liveQuotaMembersThisPass = new Set<string>();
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
        liveQuotaMembersThisPass.add(member.name);
        const episodeKey = this.nextMemberQuotaOccurrenceSegment(swarmId, member, failure);
        const modelLabel = member.appliedModel ?? member.model ?? 'default';
        candidates.push({
          key: `quota:${swarmId}:${member.name}:${episodeKey}`,
          kind: 'quota',
          severity: 'critical',
          swarmId,
          memberName: member.name,
          title: clampText(
            locale === 'ru'
              ? `AGY Swarm: исчерпана квота 429 (@${member.name})`
              : `AGY Swarm: 429 Quota Exhausted (@${member.name})`,
            MAX_NOTIFICATION_TITLE_CHARS,
          ),
          body: clampText(
            locale === 'ru'
              ? `Воркер @${member.name} (${modelLabel}) упёрся в лимит 429/квоту в "${title}". Переключите модель через swarm{action:"model"}.`
              : `Worker @${member.name} (${modelLabel}) hit 429 / quota exhaustion in "${title}". Switch its model via swarm{action:"model"}.`,
            MAX_NOTIFICATION_BODY_CHARS,
          ),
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

    // Mark any previously active member quota episodes that have now recovered as inactive
    const swarmPrefix = `${swarmId}\u0000`;
    for (const [epKey, epState] of this.memberQuotaEpisodes.entries()) {
      if (!epKey.startsWith(swarmPrefix)) continue;
      const memberName = epKey.slice(swarmPrefix.length);
      if (!liveQuotaMembersThisPass.has(memberName)) {
        epState.active = false;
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
          const occSegment =
            item.seq !== undefined && item.seq !== null
              ? `seq:${item.seq}`
              : item.id?.trim()
                ? slugifyKeySegment(item.id)
                : slugifyKeySegment(msg || 'active');
          const bodyText =
            locale === 'ru'
              ? target
                ? `Обнаружен отказ по квоте 429 у @${target} в рое "${title}".`
                : `Обнаружен отказ по квоте 429 в рое "${title}".`
              : msg || `Detected 429 quota exhaustion in swarm "${title}".`;
          candidates.push({
            key: `quota:${swarmId}:${memberKey}:${occSegment}`,
            kind: 'quota',
            severity: 'critical',
            swarmId,
            memberName: target || undefined,
            seq: item.seq ?? undefined,
            title: clampText(
              locale === 'ru'
                ? `AGY Swarm: лимит квоты 429 (${target ? `@${target}` : title})`
                : `AGY Swarm: 429 Quota Alert (${target ? `@${target}` : title})`,
              MAX_NOTIFICATION_TITLE_CHARS,
            ),
            body: clampText(bodyText, MAX_NOTIFICATION_BODY_CHARS),
          });
        }
      } else if (kind === 'error' || kind === 'worker_error') {
        runtimeErrorCount += 1;
      }
    }

    // Board [quota] posts: evaluate ONLY the latest quota post per sender, and skip if resolved!
    if (!swarmExplicitlyDone) {
      const latestQuotaPostBySender = new Map<string, WatchdogBoardPostInput>();
      for (const post of posts) {
        if (!isBoardQuotaPost(post)) continue;
        const sender = (post.agent ?? post.author ?? post.from ?? '').trim() || 'board';
        latestQuotaPostBySender.set(sender, post);
      }

      for (const [sender, quotaPost] of latestQuotaPostBySender.entries()) {
        if (sender !== 'board' && killedMemberNames.has(sender)) {
          continue;
        }
        if (quotaMembers.has(sender)) {
          continue;
        }
        const memberState = sender !== 'board' ? memberByName.get(sender) : undefined;
        // Resolved if member has resumed working without failure, posted [done], or posted later progress
        const memberRecovered =
          memberState !== undefined &&
          (memberState.status === 'working' || Boolean(memberState.donePosted));
        const hasLaterProgressBySender = posts.some((p) => {
          if (p.seq <= quotaPost.seq) return false;
          if (isBriefPost(p) || isBoardQuotaPost(p)) return false;
          const pSender = (p.agent ?? p.author ?? p.from ?? '').trim();
          return sender !== 'board' && pSender === sender;
        });
        if (memberRecovered || hasLaterProgressBySender) {
          continue;
        }

        quotaMembers.add(sender);
        candidates.push({
          key: `quota:${swarmId}:${sender}:seq:${quotaPost.seq}`,
          kind: 'quota',
          severity: 'critical',
          swarmId,
          memberName: sender !== 'board' ? sender : undefined,
          seq: quotaPost.seq,
          title: clampText(
            locale === 'ru'
              ? `AGY Swarm: предупреждение о квоте 429 (#${quotaPost.seq})`
              : `AGY Swarm: 429 Quota Warning (#${quotaPost.seq})`,
            MAX_NOTIFICATION_TITLE_CHARS,
          ),
          body: clampText(
            (quotaPost.text ?? '').trim() ||
              (locale === 'ru'
                ? `Воркер @${sender} сообщил о нехватке квоты (#${quotaPost.seq}) в "${title}".`
                : `Worker @${sender} reported a quota warning (#${quotaPost.seq}) in "${title}".`),
            MAX_NOTIFICATION_BODY_CHARS,
          ),
        });
      }
    }

    // 2. Detect active [stall] (latest transition only; resolved historical [stall] posts do NOT re-assert)
    let stallDetected = Boolean(snapshot.stalled);
    let stallAdded = false;

    if (!swarmExplicitlyDone) {
      let latestStallPost: WatchdogBoardPostInput | null = null;
      for (let i = posts.length - 1; i >= 0; i -= 1) {
        if (isBoardStallPost(posts[i])) {
          latestStallPost = posts[i];
          break;
        }
      }

      if (latestStallPost) {
        const hasProgressAfterStall = posts.some((p) => {
          if (p.seq <= latestStallPost!.seq) return false;
          if (isBriefPost(p) || isBoardStallPost(p)) return false;
          const pSender = (p.agent ?? p.author ?? p.from ?? '').trim().toLowerCase();
          return pSender !== 'monitor';
        });
        if (!hasProgressAfterStall) {
          stallDetected = true;
          stallAdded = true;
          candidates.push({
            key: `stall:${swarmId}:seq:${latestStallPost.seq}`,
            kind: 'stall',
            severity: 'critical',
            swarmId,
            seq: latestStallPost.seq,
            title: clampText(
              locale === 'ru'
                ? `AGY Swarm: рой завис [stall] (#${latestStallPost.seq})`
                : `AGY Swarm: Stall Detected [stall] (#${latestStallPost.seq})`,
              MAX_NOTIFICATION_TITLE_CHARS,
            ),
            body: clampText(
              (latestStallPost.text ?? '').trim().slice(0, 240) ||
                (locale === 'ru'
                  ? `Монитор зафиксировал остановку прогресса в "${title}".`
                  : `Monitor reported a swarm stall in "${title}".`),
              MAX_NOTIFICATION_BODY_CHARS,
            ),
          });
        }
      }
    }

    for (const item of systemAttention) {
      const kind = (item.kind ?? item.type ?? item.category ?? '').toLowerCase();
      const target = (item.memberName ?? item.member ?? item.target ?? '').trim();
      if (target && killedMemberNames.has(target)) {
        continue;
      }
      if (kind === 'stall' || kind === 'stuck') {
        stallDetected = true;
        if (!stallAdded) {
          const slug =
            item.seq !== undefined && item.seq !== null
              ? `seq:${item.seq}`
              : item.id?.trim()
                ? slugifyKeySegment(item.id)
                : slugifyKeySegment(
                    item.target ??
                      item.memberName ??
                      item.summary ??
                      item.detail ??
                      item.message ??
                      'active',
                  );
          const fallbackBody =
            locale === 'ru'
              ? `Все воркеры ожидают без активного прогресса в "${title}".`
              : `Workers are parked with no active progress in "${title}".`;
          const rawItemBody = (item.summary ?? item.detail ?? item.message ?? item.text ?? '').trim();
          candidates.push({
            key: `stall:${swarmId}:${slug}`,
            kind: 'stall',
            severity: 'critical',
            swarmId,
            memberName: target || undefined,
            seq: item.seq ?? undefined,
            title: clampText(
              locale === 'ru'
                ? `AGY Swarm: обнаружен простой [stall] (${title})`
                : `AGY Swarm: Swarm Stall Detected (${title})`,
              MAX_NOTIFICATION_TITLE_CHARS,
            ),
            body: clampText(
              locale === 'ru' ? fallbackBody : rawItemBody || fallbackBody,
              MAX_NOTIFICATION_BODY_CHARS,
            ),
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
        title: clampText(
          locale === 'ru'
            ? `AGY Swarm: обнаружен простой [stall] (${title})`
            : `AGY Swarm: Swarm Stall Detected (${title})`,
          MAX_NOTIFICATION_TITLE_CHARS,
        ),
        body: clampText(
          locale === 'ru'
            ? `Рой "${title}" остановился и ожидает вмешательства.`
            : `Swarm "${title}" appears stalled and needs a nudge.`,
          MAX_NOTIFICATION_BODY_CHARS,
        ),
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
        title: clampText(
          rawKind === 'decision'
            ? locale === 'ru'
              ? `AGY Swarm: требуется решение (${title})`
              : `AGY Swarm: High-Severity Decision Required (${title})`
            : locale === 'ru'
              ? `AGY Swarm: критический сбой Narrator (${title})`
              : `AGY Swarm: High-Severity Failure Reported (${title})`,
          MAX_NOTIFICATION_TITLE_CHARS,
        ),
        body: clampText(
          headlineText ||
            (locale === 'ru'
              ? `Narrator отметил критический элемент (${rawKind}) в "${title}".`
              : `Narrator flagged a high-severity ${rawKind} in "${title}".`),
          MAX_NOTIFICATION_BODY_CHARS,
        ),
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
          title: clampText(
            locale === 'ru'
              ? `AGY Swarm: невлитая share-ветка у @${member.name}`
              : `AGY Swarm: Unmerged share Branch (@${member.name})`,
            MAX_NOTIFICATION_TITLE_CHARS,
          ),
          body: clampText(
            locale === 'ru'
              ? `Воркер @${member.name}${branchInfo} опубликовал [done], но его ветка ещё не влита. Слейте изменения до swarm kill!`
              : `Worker @${member.name}${branchInfo} posted [done] with unmerged changes. Merge or cherry-pick before swarm kill!`,
            MAX_NOTIFICATION_BODY_CHARS,
          ),
        });
      }
    }

    // 5. Evaluate file-collision notification policy separately from status bar
    const collisions = effectiveAudit?.collisions ?? [];
    if (notifyCollisions && collisions.length > 0) {
      const seenCollisionKeysInPass = new Set<string>();
      for (const col of collisions) {
        const cleanPath = (col.filePath ?? '').trim();
        if (!cleanPath) continue;
        const sortedMembers = [...(col.members ?? [])]
          .map((m) => m.trim())
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b));
        const collisionKey = `collision:${swarmId}:${slugifyKeySegment(cleanPath)}:${sortedMembers.map(slugifyKeySegment).join(',') || 'workers'}`;
        if (seenCollisionKeysInPass.has(collisionKey)) {
          continue;
        }
        seenCollisionKeysInPass.add(collisionKey);
        const memberList = sortedMembers.map((m) => `@${m}`).join(', ');
        candidates.push({
          key: collisionKey,
          kind: 'file-collision',
          severity: 'critical',
          swarmId,
          memberName: sortedMembers[0],
          title: clampText(
            locale === 'ru'
              ? `AGY Swarm: коллизия файла (${cleanPath})`
              : `AGY Swarm: File Collision (${cleanPath})`,
            MAX_NOTIFICATION_TITLE_CHARS,
          ),
          body: clampText(
            locale === 'ru'
              ? `Файл ${cleanPath} изменён одновременно воркерами ${memberList || 'роя'} в "${title}". Проверьте дифф перед слиянием.`
              : `File ${cleanPath} was modified concurrently by ${memberList || 'multiple workers'} in "${title}". Inspect diff before merging.`,
            MAX_NOTIFICATION_BODY_CHARS,
          ),
        });
      }
    }

    // 6. Detect `[done]` whole-swarm completion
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
        title: clampText(
          locale === 'ru'
            ? `AGY Swarm: рой завершил работу [done]`
            : `AGY Swarm: Swarm Completed [done]`,
          MAX_NOTIFICATION_TITLE_CHARS,
        ),
        body: clampText(
          locale === 'ru'
            ? `Рой "${title}" завершил выполнение всех задач.`
            : `Swarm "${title}" has completed all assigned tasks.`,
          MAX_NOTIFICATION_BODY_CHARS,
        ),
      });
    }

    // Filter & deduplicate notifications (respecting eviction watermarks and autoCommitSeen)
    const emittedNotifications: WatchdogNotification[] = [];
    if (notificationsLevel !== 'off') {
      for (const candidate of candidates) {
        if (notificationsLevel === 'critical' && candidate.severity !== 'critical') {
          continue;
        }
        if (this.isCandidateSeen(candidate)) {
          continue;
        }
        if (autoCommitSeen) {
          this.rememberKey(candidate.key, {
            swarmId: candidate.swarmId,
            seq: candidate.seq,
          });
        }
        emittedNotifications.push(candidate);
      }
    }

    // Compute Status Bar state (`neutral` | `accent` | `warning` | `danger` | `success`)
    const collisionCount = collisions.length;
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

  private nextMemberQuotaOccurrenceSegment(
    swarmId: string,
    member: WatchdogMemberInput,
    failure: WatchdogMemberFailureInput | string | null | undefined,
  ): string {
    const epKey = `${swarmId}\u0000${member.name}`;
    let epState = this.memberQuotaEpisodes.get(epKey);
    if (!epState) {
      epState = { active: true, episode: 1 };
      this.memberQuotaEpisodes.set(epKey, epState);
    } else if (!epState.active) {
      epState.active = true;
      epState.episode += 1;
    }

    if (
      typeof failure === 'object' &&
      failure !== null &&
      typeof failure.stepIndex === 'number' &&
      Number.isInteger(failure.stepIndex) &&
      failure.stepIndex >= 0
    ) {
      return `step:${failure.stepIndex}`;
    }

    if (
      typeof failure === 'object' &&
      failure !== null &&
      typeof failure.timestamp === 'string' &&
      failure.timestamp.trim()
    ) {
      const parsedMs = Date.parse(failure.timestamp);
      if (Number.isFinite(parsedMs) && parsedMs > 0) {
        return `at:${Math.floor(parsedMs)}`;
      }
      return `ts:${slugifyKeySegment(failure.timestamp)}`;
    }

    const steps = member.stepCount ?? member.steps;
    if (typeof steps === 'number' && Number.isInteger(steps) && steps > 0) {
      return `steps:${steps}`;
    }

    const updatedAt = member.updatedAt ?? member.transcriptMtimeMs;
    if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0) {
      return `at:${Math.floor(updatedAt)}`;
    }

    return `ep:${epState.episode}`;
  }

  private isCandidateSeen(candidate: WatchdogNotification): boolean {
    if (this.seenKeys.has(candidate.key)) {
      return true;
    }
    const seq = candidate.seq ?? parseSeqFromKey(candidate.key)?.seq;
    if (seq !== undefined && seq > 0) {
      const wm = this.evictedSeqWatermark.get(candidate.swarmId) ?? 0;
      if (wm > 0 && seq <= wm) {
        return true;
      }
    }
    const parsedTs = parseTimestampFromKey(candidate.key);
    if (parsedTs) {
      const wmTs = this.evictedTsWatermark.get(candidate.swarmId) ?? 0;
      if (wmTs > 0 && parsedTs.tsMs <= wmTs) {
        return true;
      }
    }
    return false;
  }

  private rememberKey(key: string, meta?: SeenKeyMeta): void {
    if (this.seenKeys.has(key)) {
      this.seenKeys.delete(key);
    }
    this.seenKeys.add(key);

    const inferredSeq = parseSeqFromKey(key);
    const inferredTs = parseTimestampFromKey(key);
    const resolvedSwarmId = meta?.swarmId ?? inferredSeq?.swarmId ?? inferredTs?.swarmId;
    const resolvedSeq = meta?.seq ?? inferredSeq?.seq;
    const resolvedTs = meta?.tsMs ?? inferredTs?.tsMs;

    if (resolvedSwarmId && (resolvedSeq !== undefined || resolvedTs !== undefined)) {
      this.seenKeyMeta.set(key, {
        swarmId: resolvedSwarmId,
        seq: resolvedSeq,
        tsMs: resolvedTs,
      });
    }

    while (this.seenKeys.size > this.maxSeenKeys) {
      const oldest = this.seenKeys.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.seenKeys.delete(oldest);
      const evictedMeta = this.seenKeyMeta.get(oldest);
      this.seenKeyMeta.delete(oldest);

      const evictedSeq = evictedMeta?.seq ?? parseSeqFromKey(oldest)?.seq;
      const evictedSwarm = evictedMeta?.swarmId ?? parseSeqFromKey(oldest)?.swarmId;
      if (evictedSwarm && evictedSeq !== undefined && evictedSeq > 0) {
        const prev = this.evictedSeqWatermark.get(evictedSwarm) ?? 0;
        if (evictedSeq > prev) {
          this.evictedSeqWatermark.set(evictedSwarm, evictedSeq);
        }
      }

      const evictedTs = evictedMeta?.tsMs ?? parseTimestampFromKey(oldest)?.tsMs;
      const evictedTsSwarm = evictedMeta?.swarmId ?? parseTimestampFromKey(oldest)?.swarmId;
      if (evictedTsSwarm && evictedTs !== undefined && evictedTs > 0) {
        const prevTs = this.evictedTsWatermark.get(evictedTsSwarm) ?? 0;
        if (evictedTs > prevTs) {
          this.evictedTsWatermark.set(evictedTsSwarm, evictedTs);
        }
      }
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
    const maxTitleForTooltip = Math.max(16, MAX_STATUS_BAR_TOOLTIP_CHARS - countsSuffix.length - 3);
    const boundedTitle = clampText(title, maxTitleForTooltip);
    const tooltip = clampText(`${boundedTitle} — ${countsSuffix}`, MAX_STATUS_BAR_TOOLTIP_CHARS);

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
        text: clampText(text, MAX_STATUS_BAR_TEXT_CHARS),
        icon: 'error',
        tone: 'danger',
        tooltip,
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
        text: clampText(text, MAX_STATUS_BAR_TEXT_CHARS),
        icon: 'warning',
        tone: 'warning',
        tooltip,
        visible: true,
      };
    }

    if (swarmCompleted) {
      return {
        id: this.statusBarId,
        text: clampText(
          locale === 'ru' ? 'Рой: готово [done]' : 'Swarm: done',
          MAX_STATUS_BAR_TEXT_CHARS,
        ),
        icon: 'check',
        tone: 'success',
        tooltip,
        visible: true,
      };
    }

    if (workingCount > 0) {
      return {
        id: this.statusBarId,
        text: clampText(
          locale === 'ru'
            ? `Рой: ${workingCount} актив. · ${waitingCount} ждут`
            : `Swarm: ${workingCount} working · ${waitingCount} waiting`,
          MAX_STATUS_BAR_TEXT_CHARS,
        ),
        icon: 'activity',
        tone: 'accent',
        tooltip,
        visible: true,
      };
    }

    return {
      id: this.statusBarId,
      text: clampText(
        waitingCount > 0
          ? locale === 'ru'
            ? `Рой: ${waitingCount} ждут`
            : `Swarm: ${waitingCount} waiting`
          : locale === 'ru'
            ? 'Рой: ожидание'
            : 'Swarm: idle',
        MAX_STATUS_BAR_TEXT_CHARS,
      ),
      icon: 'activity',
      tone: 'neutral',
      tooltip,
      visible: true,
    };
  }
}
