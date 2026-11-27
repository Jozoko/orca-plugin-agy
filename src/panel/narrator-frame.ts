/**
 * Overview Plain View & Hardened Sandboxed Narrator `view.html` Host
 * for AGY Swarm Bridge (`src/panel/narrator-frame.ts`).
 *
 * Security & Orca Frame guarantees:
 * - Safe DOM Plain View: zero `innerHTML` usage on host DOM (`createElement` + `textContent` only).
 * - Hardened `<iframe sandbox="allow-scripts">` (NEVER `allow-same-origin`!).
 * - Strict `srcdoc` CSP:
 *   `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'`
 * - Strict `event.source === iframe.contentWindow` verification, <= 8KB payload cap,
 *   >= 250ms message rate limit, strict navigation allowlist (`open_conv`, `board_post`, `url`, `file`),
 *   and 3s `READY` + `RENDERED` watchdog fallback to Plain View.
 * - `@narrator user feedback:` bar with optional `(default)` toggle.
 * - Styled exclusively with `--orca-*` CSS variables and `prefers-reduced-motion` aware.
 */

export type OverviewLocale = 'en' | 'ru';
export type ColorScheme = 'light' | 'dark';

export type NarratorAttentionKind =
  | 'decision'
  | 'failure'
  | 'review'
  | 'stuck'
  | 'quota'
  | 'error'
  | 'fyi';

export type NarratorSeverity = 'high' | 'med' | 'low';

export type NarratorWorkstreamState =
  | 'queued'
  | 'active'
  | 'blocked'
  | 'review'
  | 'done'
  | 'failed';

export interface SanitizedRef {
  seq?: number;
  member?: string;
}

export interface SanitizedAction {
  type: 'open_conv' | 'board_post' | 'url' | 'file';
  target: string;
  label?: string;
}

export interface SanitizedAttentionItem {
  id: string;
  kind: NarratorAttentionKind;
  severity: NarratorSeverity;
  title: string;
  why: string;
  refs: SanitizedRef[];
  actions: SanitizedAction[];
}

export interface SanitizedWorkstreamItem {
  id: string;
  title: string;
  owners: string[];
  state: NarratorWorkstreamState;
  note: string;
  progress: { done: number; total: number } | null;
  refs: SanitizedRef[];
}

export interface SanitizedMilestoneItem {
  id: string;
  text: string;
  status: string;
  refs: SanitizedRef[];
}

export interface SanitizedRiskItem {
  id: string;
  severity: NarratorSeverity;
  text: string;
  mitigation: string;
  refs: SanitizedRef[];
}

export interface SanitizedThreadItem {
  id: string;
  title: string;
  goal: string;
  now: string;
  workstreams: string[];
  attention: string[];
  members: string[];
}

export interface SanitizedFeedbackAck {
  through_seq: number;
  text: string;
}

export interface SanitizedNarratorView {
  version: number;
  as_of_seq: number;
  updated_at: string | null;
  headline: string | null;
  phase: { label: string; index: number; total: number } | null;
  goal: { title: string; line: string } | null;
  running_summary: string | null;
  threads: SanitizedThreadItem[];
  attention: SanitizedAttentionItem[];
  workstreams: SanitizedWorkstreamItem[];
  milestones: SanitizedMilestoneItem[];
  risks: SanitizedRiskItem[];
  feedback_ack: SanitizedFeedbackAck | null;
  now: Record<string, string>;
}

export interface OverviewViewOptions {
  locale: 'en' | 'ru';
  colorScheme: 'light' | 'dark';
  isActive?: () => boolean;
  onAction: (action: { type: string; target: string }) => void;
  onFeedback: (text: string) => void;
}

export interface OverviewViewController {
  update(snapshot: any, colorScheme?: 'light' | 'dark'): void;
  setActive(active: boolean): void;
  destroy(): void;
}

export const NARRATOR_IFRAME_SANDBOX = 'allow-scripts' as const;

export const NARRATOR_IFRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'" as const;

export const MAX_VIEW_JSON_BYTES = 64 * 1024;
export const MAX_VIEW_HTML_BYTES = 64 * 1024;
export const MAX_IFRAME_PAYLOAD_BYTES = 8 * 1024;
export const IFRAME_RATE_LIMIT_MS = 250;
export const IFRAME_SOURCE_BURST_LIMIT = 4;
export const IFRAME_WATCHDOG_MS = 3000;

const OVERVIEW_STYLE_ID = 'agy-swarm-overview-styles';

const VALID_ITEM_ID = /^[a-z0-9-]{1,40}$/;

const ATTENTION_KIND_RANK: Readonly<Record<NarratorAttentionKind, number>> = {
  decision: 0,
  failure: 1,
  review: 2,
  stuck: 3,
  quota: 4,
  error: 5,
  fyi: 6,
};

const SEVERITY_RANK: Readonly<Record<NarratorSeverity, number>> = {
  high: 0,
  med: 1,
  low: 2,
};

const WORKSTREAM_STATES = new Set<NarratorWorkstreamState>([
  'queued',
  'active',
  'blocked',
  'review',
  'done',
  'failed',
]);

const COPY = {
  en: {
    emptyOverview: 'No active swarm yet. Launch a preset or start `/swarm` in AGY.',
    plainViewBtn: 'Plain View',
    customViewBtn: 'Custom View (Sandboxed)',
    retryCustomBtn: 'Retry custom view',
    watchdogFallback:
      'Custom narrator view timed out (3s) or failed to render — switched to safe Plain View.',
    goalHeading: 'Goal',
    threadsHeading: 'Threads',
    tasksHeading: 'Plan Tasks',
    attentionHeading: 'Attention',
    workstreamsHeading: 'Workstreams',
    milestonesHeading: 'Milestones',
    risksHeading: 'Risks',
    feedbackAckPrefix: 'Narrator applied feedback',
    liveSummaryHeading: 'Live Swarm Summary',
    liveSummarySub: 'Synthesized from roster & board (no narrator view.json yet).',
    workingLabel: 'working',
    waitingLabel: 'waiting',
    stoppedLabel: 'stopped',
    killedLabel: 'killed',
    latestPostsHeading: 'Recent Board Highlights',
    feedbackPlaceholder: 'Tell narrator what to change in this overview…',
    feedbackDefaultLabel: 'Save as default',
    feedbackSendBtn: 'Send Feedback',
    openMember: 'Open',
    jumpPost: 'Jump to',
    openLink: 'Open link',
    openFile: 'Open file',
  },
  ru: {
    emptyOverview: 'Активного роя пока нет. Запустите пресет или `/swarm` в AGY.',
    plainViewBtn: 'Простой вид',
    customViewBtn: 'Кастомный вид (песочница)',
    retryCustomBtn: 'Повторить кастомный вид',
    watchdogFallback:
      'Кастомная страница нарратора не ответила за 3 сек. или вызвала ошибку — включён безопасный вид.',
    goalHeading: 'Цель роя',
    threadsHeading: 'Потоки работ',
    tasksHeading: 'Задачи плана',
    attentionHeading: 'Требует внимания',
    workstreamsHeading: 'Рабочие направления',
    milestonesHeading: 'Вехи',
    risksHeading: 'Риски',
    feedbackAckPrefix: 'Нарратор учёл отзыв',
    liveSummaryHeading: 'Живая сводка роя',
    liveSummarySub: 'Собрано по участникам и доске (`view.json` ещё не создан).',
    workingLabel: 'в работе',
    waitingLabel: 'ожидают',
    stoppedLabel: 'остановлены',
    killedLabel: 'завершены',
    latestPostsHeading: 'Последние сообщения доски',
    feedbackPlaceholder: 'Напишите нарратору, как изменить этот обзор…',
    feedbackDefaultLabel: 'По умолчанию',
    feedbackSendBtn: 'Отправить отзыв',
    openMember: 'Открыть',
    jumpPost: 'К посту',
    openLink: 'Ссылка',
    openFile: 'Файл',
  },
} as const;

function utf8ByteLength(input: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input).byteLength;
  }
  return input.length * 2;
}

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  // Strip ASCII control characters except standard whitespace
  const stripped = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return stripped.length > maxLen ? stripped.slice(0, maxLen) : stripped;
}

function sanitizeId(rawId: unknown, prefix: string, index: number): string {
  if (typeof rawId === 'string' && VALID_ITEM_ID.test(rawId)) {
    return rawId;
  }
  if (typeof rawId === 'string') {
    const slug = rawId
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    if (slug && VALID_ITEM_ID.test(slug)) {
      return slug;
    }
  }
  return `${prefix}-${index + 1}`;
}

function sanitizeKind(raw: unknown): NarratorAttentionKind {
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase();
    if (lower in ATTENTION_KIND_RANK) {
      return lower as NarratorAttentionKind;
    }
    if (lower === 'quota_exhausted') return 'quota';
    if (lower === 'stall' || lower === 'blocker') return 'stuck';
    if (lower === 'risk') return 'review';
    if (lower === 'worker_error' || lower === 'danger') return 'error';
  }
  return 'fyi';
}

function sanitizeSeverity(raw: unknown): NarratorSeverity {
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase();
    if (lower === 'high' || lower === 'danger' || lower === 'critical') return 'high';
    if (lower === 'med' || lower === 'medium' || lower === 'warning' || lower === 'warn') return 'med';
    if (lower === 'low' || lower === 'info') return 'low';
  }
  return 'low';
}

function sanitizeWorkstreamState(raw: unknown): NarratorWorkstreamState {
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase();
    if (WORKSTREAM_STATES.has(lower as NarratorWorkstreamState)) {
      return lower as NarratorWorkstreamState;
    }
    if (lower === 'working' || lower === 'in_progress' || lower === 'running') return 'active';
    if (lower === 'completed' || lower === 'complete' || lower === 'passed') return 'done';
    if (lower === 'error') return 'failed';
    if (lower === 'pending' || lower === 'waiting') return 'queued';
  }
  return 'queued';
}

function isSafeBrainFilePath(rawTarget: string): boolean {
  if (!rawTarget || rawTarget.length > 512) return false;
  if (/[\u0000-\u001F\u007F]/.test(rawTarget)) return false;
  // Reject dangerous URI schemes disguised as paths
  if (/^(?:javascript|vbscript|data|http|https|blob):/i.test(rawTarget.trim())) return false;
  const normalized = rawTarget.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) return false;
  return normalized.includes('/brain/');
}

/**
 * Validates a narrator navigation action against the closed allowlist:
 * - `open_conv`: `target` must be in `rosterNames`
 * - `board_post`: `target` must be an integer `1..headSeq`
 * - `url`: `target` must parse as strict `https:` URL
 * - `file`: `target` must reside under `<appData>/brain/` with zero `..` traversal
 */
export function validateNarratorAction(
  raw: unknown,
  rosterNames: ReadonlySet<string>,
  headSeq: number,
): SanitizedAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawType = typeof obj.type === 'string' ? obj.type.trim() : '';
  const label = cleanString(obj.label, 80) || undefined;

  if (
    rawType === 'open_conv' ||
    rawType === 'member' ||
    rawType === 'open_member' ||
    rawType === 'select_member' ||
    rawType === 'inspect'
  ) {
    const target = cleanString(obj.target, 64);
    if (!target || !rosterNames.has(target)) return null;
    return { type: 'open_conv', target, label };
  }

  if (
    rawType === 'board_post' ||
    rawType === 'seq' ||
    rawType === 'post' ||
    rawType === 'jump_seq'
  ) {
    const cleanedTarget =
      typeof obj.target === 'string' ? obj.target.trim().replace(/^#/, '') : obj.target;
    const num =
      typeof cleanedTarget === 'number'
        ? cleanedTarget
        : typeof cleanedTarget === 'string' && /^\d+$/.test(cleanedTarget)
          ? Number(cleanedTarget)
          : Number.NaN;
    if (!Number.isInteger(num) || num < 1 || num > Math.max(0, headSeq)) {
      return null;
    }
    return { type: 'board_post', target: String(num), label };
  }

  if (rawType === 'url') {
    const target = cleanString(obj.target, 512);
    if (!target) return null;
    try {
      const parsed = new URL(target);
      if (parsed.protocol !== 'https:') return null;
      return { type: 'url', target: parsed.toString(), label };
    } catch {
      return null;
    }
  }

  if (rawType === 'file') {
    const target = cleanString(obj.target, 512);
    if (!isSafeBrainFilePath(target)) return null;
    return { type: 'file', target, label };
  }

  return null;
}

function sanitizeRefs(
  rawRefs: unknown,
  fallbackMember: unknown,
  fallbackSeq: unknown,
  rosterNames: ReadonlySet<string>,
  headSeq: number,
): SanitizedRef[] {
  const result: SanitizedRef[] = [];
  const seenSeq = new Set<number>();
  const seenMember = new Set<string>();

  const addSeq = (val: unknown) => {
    const n = typeof val === 'number' ? val : Number.NaN;
    if (Number.isInteger(n) && n >= 1 && n <= Math.max(0, headSeq) && !seenSeq.has(n)) {
      seenSeq.add(n);
      result.push({ seq: n });
    }
  };

  const addMember = (val: unknown) => {
    if (typeof val === 'string' && rosterNames.has(val) && !seenMember.has(val)) {
      seenMember.add(val);
      result.push({ member: val });
    }
  };

  if (Array.isArray(rawRefs)) {
    for (const ref of rawRefs) {
      if (!ref || typeof ref !== 'object') continue;
      const r = ref as Record<string, unknown>;
      if (r.seq !== undefined) addSeq(r.seq);
      if (r.member !== undefined) addMember(r.member);
    }
  }

  if (fallbackSeq !== undefined && fallbackSeq !== null) addSeq(fallbackSeq);
  if (fallbackMember !== undefined && fallbackMember !== null) addMember(fallbackMember);

  return result;
}

/**
 * Pure testable sanitizer for untrusted AGY narrator `view.json` (or `NarratorOverviewData`).
 * Enforces <= 64KB size cap, closed enums, roster membership, `1..headSeq` bounds,
 * safe navigation actions, and deterministic ranking of `attention` items.
 */
export function sanitizeNarratorView(
  raw: unknown,
  rosterNames: ReadonlySet<string>,
  headSeq: number,
): SanitizedNarratorView | null {
  let obj: Record<string, unknown>;

  if (typeof raw === 'string') {
    if (utf8ByteLength(raw) > MAX_VIEW_JSON_BYTES) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  } else {
    return null;
  }

  const maxHead = Math.max(0, Math.floor(Number.isFinite(headSeq) ? headSeq : 0));

  const rawSeq =
    typeof obj.as_of_seq === 'number'
      ? obj.as_of_seq
      : typeof obj.updatedSeq === 'number'
        ? obj.updatedSeq
        : typeof obj.headSeq === 'number'
          ? obj.headSeq
          : 0;
  const asOfSeq = Number.isFinite(rawSeq)
    ? Math.max(0, Math.min(maxHead, Math.floor(rawSeq)))
    : 0;

  const headline = cleanString(obj.headline, 360) || null;
  const updatedAt = cleanString(obj.updated_at ?? obj.updatedAt, 64) || null;
  const runningSummary = cleanString(obj.running_summary ?? obj.summary, 360) || null;

  let phase: { label: string; index: number; total: number } | null = null;
  if (typeof obj.phase === 'string') {
    const label = cleanString(obj.phase, 80);
    if (label) {
      phase = { label, index: 1, total: 1 };
    }
  } else if (obj.phase && typeof obj.phase === 'object' && !Array.isArray(obj.phase)) {
    const p = obj.phase as Record<string, unknown>;
    const label = cleanString(p.label, 80);
    const totalRaw = typeof p.total === 'number' && Number.isFinite(p.total) ? Math.floor(p.total) : 1;
    const total = Math.max(1, Math.min(32, totalRaw));
    const idxRaw = typeof p.index === 'number' && Number.isFinite(p.index) ? Math.floor(p.index) : 1;
    const index = Math.max(1, Math.min(total, idxRaw));
    if (label) {
      phase = { label, index, total };
    }
  }

  let goal: { title: string; line: string } | null = null;
  if (typeof obj.goal === 'string') {
    const title = cleanString(obj.goal, 200);
    if (title) goal = { title, line: '' };
  } else if (obj.goal && typeof obj.goal === 'object' && !Array.isArray(obj.goal)) {
    const g = obj.goal as Record<string, unknown>;
    const title = cleanString(g.title, 200);
    const line = cleanString(g.line, 240);
    if (title || line) {
      goal = { title: title || line, line: title ? line : '' };
    }
  }

  // Sanitize & deterministically rank `attention`:
  // decision > failure > review > stuck > quota > error > fyi, then high > med > low
  const rawAttention = Array.isArray(obj.attention) ? obj.attention.slice(0, 64) : [];
  const attentionIndexed: Array<{ item: SanitizedAttentionItem; idx: number }> = [];

  rawAttention.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const a = entry as Record<string, unknown>;
    const shortObj =
      a.short && typeof a.short === 'object' && !Array.isArray(a.short)
        ? (a.short as Record<string, unknown>)
        : null;
    const title = cleanString(a.title ?? shortObj?.title, 220);
    if (!title) return;

    const why = cleanString(a.why ?? a.summary ?? a.detail ?? shortObj?.line, 400);
    const kind = sanitizeKind(a.kind);
    const severity = sanitizeSeverity(a.severity);
    const id = sanitizeId(a.id, 'att', idx);
    const refs = sanitizeRefs(a.refs, a.member, a.seq, rosterNames, maxHead);

    const actions: SanitizedAction[] = [];
    if (Array.isArray(a.actions)) {
      for (const act of a.actions.slice(0, 8)) {
        const valid = validateNarratorAction(act, rosterNames, maxHead);
        if (valid) actions.push(valid);
      }
    } else if (a.action) {
      const valid = validateNarratorAction(a.action, rosterNames, maxHead);
      if (valid) actions.push(valid);
    }

    attentionIndexed.push({
      idx,
      item: { id, kind, severity, title, why, refs, actions },
    });
  });

  attentionIndexed.sort((lhs, rhs) => {
    const kr = ATTENTION_KIND_RANK[lhs.item.kind] - ATTENTION_KIND_RANK[rhs.item.kind];
    if (kr !== 0) return kr;
    const sr = SEVERITY_RANK[lhs.item.severity] - SEVERITY_RANK[rhs.item.severity];
    if (sr !== 0) return sr;
    return lhs.idx - rhs.idx;
  });

  const attention = attentionIndexed.map((x) => x.item);
  const validAttentionIds = new Set(attention.map((a) => a.id));

  // Sanitize workstreams
  const rawWorkstreams = Array.isArray(obj.workstreams) ? obj.workstreams.slice(0, 64) : [];
  const workstreams: SanitizedWorkstreamItem[] = [];
  rawWorkstreams.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const w = entry as Record<string, unknown>;
    const shortObj =
      w.short && typeof w.short === 'object' && !Array.isArray(w.short)
        ? (w.short as Record<string, unknown>)
        : null;
    const title = cleanString(w.title ?? w.name ?? shortObj?.title, 200);
    if (!title) return;

    const id = sanitizeId(w.id, 'ws', idx);
    const state = sanitizeWorkstreamState(w.state ?? w.status);
    const note = cleanString(w.note ?? w.summary ?? shortObj?.line, 360);

    const ownersSet = new Set<string>();
    if (Array.isArray(w.owners)) {
      for (const owner of w.owners) {
        if (typeof owner === 'string' && rosterNames.has(owner)) {
          ownersSet.add(owner);
        }
      }
    }
    if (Array.isArray(w.members)) {
      for (const member of w.members) {
        if (typeof member === 'string' && rosterNames.has(member)) {
          ownersSet.add(member);
        }
      }
    }
    if (typeof w.owner === 'string' && rosterNames.has(w.owner)) {
      ownersSet.add(w.owner);
    }

    let progress: { done: number; total: number } | null = null;
    if (typeof w.progress === 'number' && Number.isFinite(w.progress)) {
      const clampedPct = Math.max(0, Math.min(100, Math.round(w.progress)));
      progress = { done: clampedPct, total: 100 };
    } else if (w.progress && typeof w.progress === 'object' && !Array.isArray(w.progress)) {
      const pr = w.progress as Record<string, unknown>;
      if (typeof pr.done === 'number' && typeof pr.total === 'number' && pr.total > 0) {
        const total = Math.max(1, Math.min(10000, Math.floor(pr.total)));
        const done = Math.max(0, Math.min(total, Math.floor(pr.done)));
        progress = { done, total };
      }
    }

    const refs = sanitizeRefs(w.refs, w.owner, w.seq, rosterNames, maxHead);
    workstreams.push({
      id,
      title,
      owners: Array.from(ownersSet),
      state,
      note,
      progress,
      refs,
    });
  });
  const validWorkstreamIds = new Set(workstreams.map((w) => w.id));

  // Sanitize threads
  const rawThreads = Array.isArray(obj.threads) ? obj.threads.slice(0, 16) : [];
  const threads: SanitizedThreadItem[] = [];
  rawThreads.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const th = entry as Record<string, unknown>;
    const title = cleanString(th.title, 140);
    if (!title) return;
    const id = sanitizeId(th.id, 't', idx);
    const threadGoal = cleanString(th.goal ?? th.summary, 220);
    const now = cleanString(th.now ?? th.status, 160);

    const wsIds = Array.isArray(th.workstreams)
      ? th.workstreams.filter((x): x is string => typeof x === 'string' && validWorkstreamIds.has(x))
      : [];
    const attIds = Array.isArray(th.attention)
      ? th.attention.filter((x): x is string => typeof x === 'string' && validAttentionIds.has(x))
      : [];
    const rawMembers = Array.isArray(th.members)
      ? th.members
      : Array.isArray(th.tasks)
        ? th.tasks
        : [];
    const members = rawMembers.filter(
      (m): m is string => typeof m === 'string' && rosterNames.has(m),
    );

    threads.push({
      id,
      title,
      goal: threadGoal,
      now,
      workstreams: wsIds,
      attention: attIds,
      members,
    });
  });

  // Sanitize milestones
  const rawMilestones = Array.isArray(obj.milestones) ? obj.milestones.slice(0, 48) : [];
  const milestones: SanitizedMilestoneItem[] = [];
  rawMilestones.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const m = entry as Record<string, unknown>;
    const text = cleanString(m.text ?? m.title, 280);
    if (!text) return;
    const id = sanitizeId(m.id, 'm', idx);
    const status = cleanString(m.status, 40) || 'done';
    const refs = sanitizeRefs(m.refs, m.owner, m.seq, rosterNames, maxHead);
    milestones.push({ id, text, status, refs });
  });

  // Sanitize risks
  const rawRisks = Array.isArray(obj.risks) ? obj.risks.slice(0, 48) : [];
  const risks: SanitizedRiskItem[] = [];
  rawRisks.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const r = entry as Record<string, unknown>;
    const text = cleanString(r.text ?? r.title, 280);
    if (!text) return;
    const id = sanitizeId(r.id, 'r', idx);
    const severity = sanitizeSeverity(r.severity);
    const mitigation = cleanString(r.mitigation ?? r.detail, 260);
    const refs = sanitizeRefs(r.refs, r.member, r.seq, rosterNames, maxHead);
    risks.push({ id, severity, text, mitigation, refs });
  });

  // Sanitize feedback_ack / feedbackAck
  let feedbackAck: SanitizedFeedbackAck | null = null;
  if (obj.feedback_ack && typeof obj.feedback_ack === 'object' && !Array.isArray(obj.feedback_ack)) {
    const fa = obj.feedback_ack as Record<string, unknown>;
    const text = cleanString(fa.text ?? fa.summary, 320);
    const rawThrough =
      typeof fa.through_seq === 'number'
        ? fa.through_seq
        : typeof fa.seq === 'number'
          ? fa.seq
          : 0;
    const throughSeq = Number.isFinite(rawThrough)
      ? Math.max(0, Math.min(maxHead, Math.floor(rawThrough)))
      : 0;
    if (text) {
      feedbackAck = { through_seq: throughSeq, text };
    }
  } else if (Array.isArray(obj.feedbackAck) && obj.feedbackAck.length > 0) {
    const last = obj.feedbackAck[obj.feedbackAck.length - 1];
    if (last && typeof last === 'object') {
      const fa = last as Record<string, unknown>;
      const text = cleanString(fa.summary ?? fa.text, 320);
      const rawThrough =
        typeof fa.seq === 'number'
          ? fa.seq
          : typeof fa.through_seq === 'number'
            ? fa.through_seq
            : 0;
      const throughSeq = Number.isFinite(rawThrough)
        ? Math.max(0, Math.min(maxHead, Math.floor(rawThrough)))
        : 0;
      if (text) {
        feedbackAck = { through_seq: throughSeq, text };
      }
    }
  } else if (obj.feedbackAck && typeof obj.feedbackAck === 'object' && !Array.isArray(obj.feedbackAck)) {
    const fa = obj.feedbackAck as Record<string, unknown>;
    const text = cleanString(fa.text ?? fa.summary, 320);
    const rawThrough =
      typeof fa.through_seq === 'number'
        ? fa.through_seq
        : typeof fa.seq === 'number'
          ? fa.seq
          : 0;
    const throughSeq = Number.isFinite(rawThrough)
      ? Math.max(0, Math.min(maxHead, Math.floor(rawThrough)))
      : 0;
    if (text) {
      feedbackAck = { through_seq: throughSeq, text };
    }
  }

  // Sanitize `now` map against rosterNames
  const nowMap: Record<string, string> = {};
  if (obj.now && typeof obj.now === 'object' && !Array.isArray(obj.now)) {
    for (const [member, statusText] of Object.entries(obj.now as Record<string, unknown>)) {
      if (!rosterNames.has(member)) continue;
      const cleaned = cleanString(statusText, 120);
      if (cleaned) {
        nowMap[member] = cleaned;
      }
    }
  }

  return {
    version: 1,
    as_of_seq: asOfSeq,
    updated_at: updatedAt,
    headline,
    phase,
    goal,
    running_summary: runningSummary,
    threads,
    attention,
    workstreams,
    milestones,
    risks,
    feedback_ack: feedbackAck,
    now: nowMap,
  };
}

/**
 * Formats outgoing narrator feedback using the exact AGY coordinator prefix
 * required by `swarm_narrator`: `@narrator user feedback:` or `@narrator user feedback (default):`.
 */
export function formatNarratorFeedback(rawInput: string, saveAsDefault = false): string | null {
  const cleaned = cleanString(rawInput, 1000);
  if (!cleaned) return null;
  if (
    cleaned.startsWith('@narrator user feedback:') ||
    cleaned.startsWith('@narrator user feedback (default):')
  ) {
    return cleaned;
  }
  const prefix = saveAsDefault ? '@narrator user feedback (default):' : '@narrator user feedback:';
  return `${prefix} ${cleaned}`;
}

export interface IframeThemeTokens {
  colorScheme: ColorScheme;
  background?: string;
  foreground?: string;
  card?: string;
  border?: string;
  primary?: string;
  mutedForeground?: string;
  destructive?: string;
}

/**
 * Wraps untrusted `view.html` into a hardened `srcdoc` document with:
 * - Strict Content-Security-Policy `<meta>` as the FIRST element in `<head>`
 * - Stripped `<base>` and `<meta http-equiv="refresh">` tags
 * - Frozen `window.narrator` bridge (`onData`, `navigate`) + `READY`/`RENDERED` handshake
 */
export function buildHardenedNarratorSrcdoc(
  rawHtml: string,
  theme: IframeThemeTokens,
): string | null {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) return null;
  if (utf8ByteLength(rawHtml) > MAX_VIEW_HTML_BYTES) return null;

  // Strip <base> or meta-refresh tags so untrusted markup cannot redirect or alter URI resolution
  const sanitizedMarkup = rawHtml
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '');

  const isLight = theme.colorScheme === 'light';
  const sanitizeCssVal = (v: string) => v.replace(/[^(),.%a-zA-Z0-9# -]/g, '');
  const bg = sanitizeCssVal(theme.background || (isLight ? 'rgb(255, 255, 255)' : 'rgb(13, 17, 23)'));
  const fg = sanitizeCssVal(theme.foreground || (isLight ? 'rgb(31, 35, 40)' : 'rgb(230, 237, 243)'));
  const card = sanitizeCssVal(theme.card || (isLight ? 'rgb(246, 248, 250)' : 'rgb(22, 27, 34)'));
  const border = sanitizeCssVal(theme.border || (isLight ? 'rgb(208, 215, 222)' : 'rgb(48, 54, 61)'));
  const primary = sanitizeCssVal(theme.primary || (isLight ? 'rgb(9, 105, 218)' : 'rgb(88, 166, 255)'));
  const mutedFg = sanitizeCssVal(
    theme.mutedForeground || (isLight ? 'rgb(87, 96, 106)' : 'rgb(139, 148, 158)'),
  );
  const destructive = sanitizeCssVal(
    theme.destructive || (isLight ? 'rgb(207, 34, 46)' : 'rgb(248, 81, 73)'),
  );

  const bootstrapCss = `
:root {
  color-scheme: ${isLight ? 'light' : 'dark'};
  --background: ${bg};
  --foreground: ${fg};
  --card: ${card};
  --border: ${border};
  --primary: ${primary};
  --muted-foreground: ${mutedFg};
  --destructive: ${destructive};
}
body {
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font-family: system-ui, -apple-system, sans-serif;
}`;

  const bootstrapScript = `
(function () {
  'use strict';
  var listeners = [];
  var latestData = null;
  var readySent = false;

  function sendToHost(payload) {
    try {
      parent.postMessage(payload, '*');
    } catch (_e) {}
  }

  function applyTheme(t) {
    if (!t || typeof t !== 'object') return;
    var root = document.documentElement;
    if (t.colorScheme === 'light' || t.colorScheme === 'dark') {
      root.style.colorScheme = t.colorScheme;
      root.setAttribute('data-theme', t.colorScheme);
    }
    var map = {
      '--background': t.background,
      '--foreground': t.foreground,
      '--card': t.card,
      '--border': t.border,
      '--primary': t.primary,
      '--muted-foreground': t.mutedForeground,
      '--destructive': t.destructive
    };
    for (var k in map) {
      if (typeof map[k] === 'string' && map[k]) {
        root.style.setProperty(k, map[k]);
      }
    }
  }

  function notifyListeners(view) {
    var ok = true;
    for (var i = 0; i < listeners.length; i++) {
      try {
        listeners[i](view);
      } catch (err) {
        ok = false;
        sendToHost({
          source: 'agy-narrator',
          type: 'ERROR',
          message: String(err && err.message ? err.message : err).slice(0, 240)
        });
      }
    }
    if (ok && listeners.length > 0) {
      sendToHost({ source: 'agy-narrator', type: 'RENDERED' });
    }
  }

  var api = Object.freeze({
    onData: function (cb) {
      if (typeof cb !== 'function') return;
      listeners.push(cb);
      if (!readySent) {
        readySent = true;
        sendToHost({ source: 'agy-narrator', type: 'READY' });
      }
      if (latestData !== null) {
        notifyListeners(latestData);
      }
    },
    navigate: function (action) {
      if (!action || typeof action !== 'object') return;
      sendToHost({
        source: 'agy-narrator',
        type: 'NAVIGATE',
        action: {
          type: String(action.type || ''),
          target: String(action.target === undefined || action.target === null ? '' : action.target)
        }
      });
    },
    feedback: function (text, saveAsDefault) {
      if (typeof text !== 'string' || !text.trim()) return;
      sendToHost({
        source: 'agy-narrator',
        type: 'FEEDBACK_INTENT',
        text: text.slice(0, 1000),
        saveAsDefault: Boolean(saveAsDefault)
      });
    }
  });

  Object.defineProperty(window, 'narrator', {
    value: api,
    writable: false,
    configurable: false
  });

  window.addEventListener('message', function (ev) {
    if (!ev || ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.source !== 'agy-narrator-host') return;
    if (msg.theme) applyTheme(msg.theme);
    if (msg.type === 'THEME') return;
    if (msg.type === 'DATA' || msg.type === 'DATA_UPDATE') {
      latestData = msg.view;
      notifyListeners(latestData);
      if (listeners.length === 0) {
        sendToHost({ source: 'agy-narrator', type: 'RENDERED' });
      }
    }
  });

  window.addEventListener('DOMContentLoaded', function () {
    if (!readySent) {
      readySent = true;
      sendToHost({ source: 'agy-narrator', type: 'READY' });
    }
  });
})();`;

  return [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${NARRATOR_IFRAME_CSP}">`,
    `<style>${bootstrapCss}</style>`,
    `<script>${bootstrapScript}</script>`,
    '</head>',
    '<body>',
    sanitizedMarkup,
    '</body>',
    '</html>',
  ].join('\n');
}

export type ValidatedIframeEvent =
  | { kind: 'READY' }
  | { kind: 'RENDERED' }
  | { kind: 'ERROR'; message: string }
  | { kind: 'NAVIGATE'; action: SanitizedAction }
  | { kind: 'FEEDBACK_INTENT'; text: string; saveAsDefault: boolean };

function readShallowPlainProps(
  raw: unknown,
  maxOwnKeys: number,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const key in raw as Record<string, unknown>) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    count += 1;
    if (count > maxOwnKeys || key.length > 32) {
      return null;
    }
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
      return null;
    }
    out[key] = desc.value;
  }
  return out;
}

/**
 * Stateful security gate for `message` events originating from the sandboxed narrator iframe.
 * Enforces:
 * 1. `event.source === expectedWindow` & opaque `origin`
 * 2. Cheap O(1) source-wide flood rate check BEFORE inspecting `event.data`
 * 3. Shallow getter-safe permitted-field inspection & `<= 8192` byte cap (never calls `JSON.stringify`!)
 * 4. Per-kind rate limit `>= 250ms` (`IFRAME_RATE_LIMIT_MS`)
 * 5. Strict `validateNarratorAction` check on `NAVIGATE`
 */
export function createIframeMessageGate(options: {
  getExpectedSource: () => unknown;
  getRosterNames: () => ReadonlySet<string>;
  getHeadSeq: () => number;
  now?: () => number;
}): (event: { source: unknown; origin?: string; data: unknown }) => ValidatedIframeEvent | null {
  const nowFn = options.now ?? (() => Date.now());
  const lastSeenByType = new Map<string, number>();
  let trackedSource: unknown = null;
  let sourceWindowStart = Number.NEGATIVE_INFINITY;
  let sourceWindowCount = 0;

  return (event) => {
    const expected = options.getExpectedSource();
    if (!expected || event.source !== expected) {
      return null;
    }

    // Opaque sandboxed iframe without allow-same-origin always reports origin 'null' (or '' in mocks)
    if (event.origin !== undefined && event.origin !== 'null' && event.origin !== '') {
      return null;
    }

    if (expected !== trackedSource) {
      trackedSource = expected;
      sourceWindowStart = Number.NEGATIVE_INFINITY;
      sourceWindowCount = 0;
      lastSeenByType.clear();
    }

    // O(1) pre-parse source-wide flood rate check BEFORE touching `event.data`
    const now = nowFn();
    if (now - sourceWindowStart >= IFRAME_RATE_LIMIT_MS) {
      sourceWindowStart = now;
      sourceWindowCount = 1;
    } else {
      sourceWindowCount += 1;
      if (sourceWindowCount > IFRAME_SOURCE_BURST_LIMIT) {
        return null;
      }
    }

    const msg = readShallowPlainProps(event.data, 5);
    if (!msg) {
      return null;
    }

    if (msg.source !== 'agy-narrator' || typeof msg.type !== 'string' || msg.type.length > 32) {
      return null;
    }

    const msgType = msg.type;
    if (
      msgType !== 'READY' &&
      msgType !== 'RENDERED' &&
      msgType !== 'ERROR' &&
      msgType !== 'NAVIGATE' &&
      msgType !== 'FEEDBACK_INTENT'
    ) {
      return null;
    }

    // Per-type rate check BEFORE field parsing / action validation
    const prevTime = lastSeenByType.get(msgType);
    if (prevTime !== undefined && now - prevTime < IFRAME_RATE_LIMIT_MS) {
      return null;
    }

    if (msgType === 'READY' || msgType === 'RENDERED') {
      for (const k of Object.keys(msg)) {
        if (k !== 'source' && k !== 'type') return null;
      }
      lastSeenByType.set(msgType, now);
      return msgType === 'READY' ? { kind: 'READY' } : { kind: 'RENDERED' };
    }

    if (msgType === 'ERROR') {
      for (const k of Object.keys(msg)) {
        if (k !== 'source' && k !== 'type' && k !== 'message') return null;
      }
      if (msg.message !== undefined && typeof msg.message !== 'string') {
        return null;
      }
      const rawMessage = typeof msg.message === 'string' ? msg.message : '';
      // Fast char cap before UTF-8 byte length check (overhead ~48 bytes for JSON envelope)
      if (
        rawMessage.length > MAX_IFRAME_PAYLOAD_BYTES ||
        utf8ByteLength(rawMessage) + 48 > MAX_IFRAME_PAYLOAD_BYTES
      ) {
        return null;
      }
      lastSeenByType.set(msgType, now);
      return { kind: 'ERROR', message: cleanString(rawMessage, 240) };
    }

    if (msgType === 'FEEDBACK_INTENT') {
      for (const k of Object.keys(msg)) {
        if (k !== 'source' && k !== 'type' && k !== 'text' && k !== 'saveAsDefault') return null;
      }
      if (typeof msg.text !== 'string' || msg.text.length > MAX_IFRAME_PAYLOAD_BYTES) {
        return null;
      }
      if (msg.saveAsDefault !== undefined && typeof msg.saveAsDefault !== 'boolean') {
        return null;
      }
      if (utf8ByteLength(msg.text) + 64 > MAX_IFRAME_PAYLOAD_BYTES) {
        return null;
      }
      const cleanedText = cleanString(msg.text, 1000);
      if (!cleanedText) return null;
      lastSeenByType.set(msgType, now);
      return {
        kind: 'FEEDBACK_INTENT',
        text: cleanedText,
        saveAsDefault: Boolean(msg.saveAsDefault),
      };
    }

    // msgType === 'NAVIGATE'
    for (const k of Object.keys(msg)) {
      if (k !== 'source' && k !== 'type' && k !== 'action') return null;
    }
    const rawAction = readShallowPlainProps(msg.action, 4);
    if (!rawAction) return null;
    for (const k of Object.keys(rawAction)) {
      if (k !== 'type' && k !== 'target' && k !== 'label') return null;
    }
    if (typeof rawAction.type !== 'string' || rawAction.type.length > 32) {
      return null;
    }
    if (typeof rawAction.target === 'string') {
      if (
        rawAction.target.length > 1024 ||
        utf8ByteLength(rawAction.target) + 96 > MAX_IFRAME_PAYLOAD_BYTES
      ) {
        return null;
      }
    } else if (typeof rawAction.target !== 'number' || !Number.isFinite(rawAction.target)) {
      return null;
    }
    if (rawAction.label !== undefined) {
      if (typeof rawAction.label !== 'string' || rawAction.label.length > 256) {
        return null;
      }
    }

    lastSeenByType.set(msgType, now);
    const validAction = validateNarratorAction(
      rawAction,
      options.getRosterNames(),
      options.getHeadSeq(),
    );
    if (!validAction) return null;
    return { kind: 'NAVIGATE', action: validAction };
  };
}

interface ExtractedOverviewContext {
  hasSwarm: boolean;
  swarmId: string | null;
  title: string;
  headSeq: number;
  rosterNames: Set<string>;
  memberCounts: { working: number; waiting: number; stopped: number; killed: number };
  recentPosts: Array<{ seq: number; agent: string; text: string }>;
  planGoal: { title: string; line: string } | null;
  planTasks: Array<{ owner: string; title: string; status: string }>;
  planThreads: Array<{ id: string; title: string; summary: string; members: string[] }>;
  sanitizedView: SanitizedNarratorView | null;
  viewHtml: string | null;
}

function extractOverviewContext(raw: any): ExtractedOverviewContext {
  const empty: ExtractedOverviewContext = {
    hasSwarm: false,
    swarmId: null,
    title: '',
    headSeq: 0,
    rosterNames: new Set<string>(['coordinator']),
    memberCounts: { working: 0, waiting: 0, stopped: 0, killed: 0 },
    recentPosts: [],
    planGoal: null,
    planTasks: [],
    planThreads: [],
    sanitizedView: null,
    viewHtml: null,
  };

  if (!raw || typeof raw !== 'object') return empty;
  const snap =
    raw.snapshot !== undefined
      ? raw.snapshot
      : raw.activeSwarm !== undefined
        ? raw.activeSwarm
        : raw.currentSwarm !== undefined
          ? raw.currentSwarm
          : raw;

  if (!snap || typeof snap !== 'object') return empty;

  const rosterNames = new Set<string>(['coordinator']);
  const counts = { working: 0, waiting: 0, stopped: 0, killed: 0 };

  const rawMembers = snap.members ?? raw.members;
  if (Array.isArray(rawMembers)) {
    for (const m of rawMembers) {
      if (!m || typeof m.name !== 'string') continue;
      rosterNames.add(m.name);
      if (m.killed || m.status === 'killed') counts.killed += 1;
      else if (m.status === 'stopped') counts.stopped += 1;
      else if (m.status === 'working') counts.working += 1;
      else counts.waiting += 1;
    }
  } else if (rawMembers && typeof rawMembers === 'object') {
    for (const [name, m] of Object.entries(rawMembers as Record<string, any>)) {
      rosterNames.add(name);
      if (m?.killed || m?.phase === 'KILLED') counts.killed += 1;
      else if (m?.phase === 'STOPPED') counts.stopped += 1;
      else counts.waiting += 1;
    }
  }

  const rawPosts = Array.isArray(snap.posts)
    ? snap.posts
    : Array.isArray(snap.messages)
      ? snap.messages
      : [];
  const sortedPosts = rawPosts
    .filter((p: any) => p && typeof p.seq === 'number' && typeof p.agent === 'string')
    .sort((a: any, b: any) => a.seq - b.seq);

  for (const p of sortedPosts) {
    rosterNames.add(p.agent);
  }

  const headSeq =
    typeof snap.headSeq === 'number'
      ? snap.headSeq
      : typeof snap.head === 'number'
        ? snap.head
        : sortedPosts.length > 0
          ? sortedPosts[sortedPosts.length - 1].seq
          : 0;

  const recentPosts = sortedPosts.slice(-4).reverse().map((p: any) => ({
    seq: p.seq,
    agent: p.agent,
    text: cleanString(p.text, 220),
  }));

  const overviewObj = snap.overview ?? snap.narrator ?? null;
  const planObj = snap.plan ?? null;

  // Plan goal
  let planGoal: { title: string; line: string } | null = null;
  if (planObj?.goal && typeof planObj.goal === 'object') {
    const t = cleanString(planObj.goal.title, 200);
    const l = cleanString(planObj.goal.line, 240);
    if (t || l) planGoal = { title: t || l, line: t ? l : '' };
  } else if (typeof overviewObj?.goal === 'string' && overviewObj.goal.trim()) {
    planGoal = { title: cleanString(overviewObj.goal, 200), line: '' };
  }

  // Plan tasks
  const planTasks: Array<{ owner: string; title: string; status: string }> = [];
  if (Array.isArray(overviewObj?.tasks)) {
    for (const t of overviewObj.tasks.slice(0, 32)) {
      if (!t || typeof t !== 'object') continue;
      const title = cleanString(t.title, 200);
      const owner = cleanString(t.owner ?? t.id, 64);
      if (title) {
        planTasks.push({ owner, title, status: cleanString(t.status, 32) || 'active' });
      }
    }
  } else if (planObj?.tasks && typeof planObj.tasks === 'object' && !Array.isArray(planObj.tasks)) {
    for (const [owner, desc] of Object.entries(planObj.tasks as Record<string, unknown>)) {
      if (!rosterNames.has(owner)) continue;
      const title = cleanString(desc, 200);
      if (title) {
        planTasks.push({ owner, title, status: 'active' });
      }
    }
  }

  // Plan threads
  const planThreads: Array<{ id: string; title: string; summary: string; members: string[] }> = [];
  const rawPlanThreads = Array.isArray(overviewObj?.threads)
    ? overviewObj.threads
    : Array.isArray(planObj?.threads)
      ? planObj.threads
      : [];
  rawPlanThreads.slice(0, 12).forEach((th: any, idx: number) => {
    if (!th || typeof th !== 'object') return;
    const title = cleanString(th.title, 140);
    if (!title) return;
    const summary = cleanString(th.summary ?? th.goal, 240);
    const membersArr = Array.isArray(th.members)
      ? th.members
      : Array.isArray(th.tasks)
        ? th.tasks
        : [];
    const members = membersArr.filter(
      (m: unknown): m is string => typeof m === 'string' && rosterNames.has(m),
    );
    planThreads.push({
      id: sanitizeId(th.id, 'pt', idx),
      title,
      summary,
      members,
    });
  });

  // Sanitize view.json / NarratorOverviewData
  const rawViewCandidate =
    overviewObj?.rawViewJson ??
    snap.view ??
    snap.viewJson ??
    (overviewObj &&
    (overviewObj.headline ||
      overviewObj.phase ||
      (Array.isArray(overviewObj.attention) && overviewObj.attention.length > 0) ||
      (Array.isArray(overviewObj.workstreams) && overviewObj.workstreams.length > 0) ||
      (Array.isArray(overviewObj.milestones) && overviewObj.milestones.length > 0) ||
      (Array.isArray(overviewObj.risks) && overviewObj.risks.length > 0) ||
      (Array.isArray(overviewObj.feedbackAck) && overviewObj.feedbackAck.length > 0))
      ? overviewObj
      : null);

  const sanitizedView = rawViewCandidate
    ? sanitizeNarratorView(rawViewCandidate, rosterNames, headSeq)
    : null;

  const rawHtml =
    typeof overviewObj?.viewHtml === 'string'
      ? overviewObj.viewHtml
      : typeof snap.viewHtml === 'string'
        ? snap.viewHtml
        : typeof snap.view_html === 'string'
          ? snap.view_html
          : null;
  const viewHtml =
    rawHtml && rawHtml.trim() && utf8ByteLength(rawHtml) <= MAX_VIEW_HTML_BYTES ? rawHtml : null;

  const title = cleanString(snap.title, 180);
  const swarmId = typeof snap.id === 'string' && snap.id.trim() ? snap.id.trim() : null;
  const hasSwarm = Boolean(swarmId || title || rawMembers || sortedPosts.length > 0);

  return {
    hasSwarm,
    swarmId,
    title,
    headSeq,
    rosterNames,
    memberCounts: counts,
    recentPosts,
    planGoal,
    planTasks,
    planThreads,
    sanitizedView,
    viewHtml,
  };
}

function readHostOrcaThemeTokens(doc: Document, colorScheme: ColorScheme): IframeThemeTokens {
  const win = doc.defaultView;
  if (!win || typeof win.getComputedStyle !== 'function') {
    return { colorScheme };
  }
  const style = win.getComputedStyle(doc.documentElement);
  const pick = (name: string): string | undefined => {
    const val = style.getPropertyValue(name).trim();
    return val || undefined;
  };
  return {
    colorScheme,
    background: pick('--orca-background'),
    foreground: pick('--orca-foreground'),
    card: pick('--orca-card'),
    border: pick('--orca-border'),
    primary: pick('--orca-primary'),
    mutedForeground: pick('--orca-muted-foreground'),
    destructive: pick('--orca-destructive'),
  };
}

function ensureOverviewStyles(doc: Document): void {
  if (doc.getElementById(OVERVIEW_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = OVERVIEW_STYLE_ID;
  style.textContent = `
.agy-ov-root {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  height: 100%;
  background: var(--orca-background);
  color: var(--orca-foreground);
  font-family: var(--orca-font-sans, sans-serif);
}
.agy-ov-modebar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  background: var(--orca-card);
  border-bottom: 1px solid var(--orca-border);
}
.agy-ov-mode-group {
  display: inline-flex;
  gap: 4px;
}
.agy-ov-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 25px;
  padding: 0 9px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border);
  background: var(--orca-secondary);
  color: var(--orca-foreground);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.agy-ov-btn:hover:not(:disabled) {
  background: var(--orca-accent);
  border-color: var(--orca-primary);
}
.agy-ov-btn[aria-pressed="true"],
.agy-ov-btn.is-primary {
  background: var(--orca-primary);
  border-color: var(--orca-primary);
  color: var(--orca-primary-foreground);
  font-weight: 600;
}
.agy-ov-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.agy-ov-warning {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  background: color-mix(in srgb, var(--orca-destructive) 12%, var(--orca-card));
  border-bottom: 1px solid color-mix(in srgb, var(--orca-destructive) 42%, var(--orca-border));
  font-size: 11.5px;
}
.agy-ov-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.agy-ov-iframe-wrap {
  flex: 1 1 auto;
  min-height: 280px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.agy-ov-iframe {
  flex: 1 1 auto;
  width: 100%;
  min-height: 280px;
  border: 0;
  background: var(--orca-background);
}
.agy-ov-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 9px 11px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border);
  background: var(--orca-card);
}
.agy-ov-card.sev-high {
  border-color: color-mix(in srgb, var(--orca-destructive) 55%, var(--orca-border));
  background: color-mix(in srgb, var(--orca-destructive) 10%, var(--orca-card));
}
.agy-ov-card.sev-med {
  border-color: color-mix(in srgb, var(--orca-primary) 48%, var(--orca-border));
}
.agy-ov-ack {
  padding: 7px 10px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid color-mix(in srgb, var(--orca-primary) 45%, var(--orca-border));
  background: color-mix(in srgb, var(--orca-primary) 12%, var(--orca-card));
  font-size: 11.5px;
}
.agy-ov-hero-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.agy-ov-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--orca-foreground);
}
.agy-ov-sub {
  margin: 0;
  font-size: 12px;
  color: var(--orca-muted-foreground);
}
.agy-ov-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.agy-ov-section-title {
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--orca-muted-foreground);
}
.agy-ov-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 7px;
}
.agy-ov-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.agy-ov-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-family: var(--orca-font-mono, monospace);
  font-size: 10px;
  font-weight: 600;
  background: var(--orca-secondary);
  color: var(--orca-muted-foreground);
  border: 1px solid var(--orca-border);
}
.agy-ov-badge.tone-primary {
  background: color-mix(in srgb, var(--orca-primary) 16%, var(--orca-card));
  color: var(--orca-primary);
  border-color: color-mix(in srgb, var(--orca-primary) 42%, var(--orca-border));
}
.agy-ov-badge.tone-danger {
  background: color-mix(in srgb, var(--orca-destructive) 16%, var(--orca-card));
  color: var(--orca-destructive);
  border-color: color-mix(in srgb, var(--orca-destructive) 42%, var(--orca-border));
}
.agy-ov-ref-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--orca-border);
  background: var(--orca-muted);
  color: var(--orca-primary);
  font-family: var(--orca-font-mono, monospace);
  font-size: 10.5px;
  cursor: pointer;
}
.agy-ov-ref-pill:hover {
  border-color: var(--orca-primary);
  background: var(--orca-accent);
}
.agy-ov-progress {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--orca-muted);
  overflow: hidden;
}
.agy-ov-progress-fill {
  height: 100%;
  background: var(--orca-primary);
  transition: width 160ms ease;
}
.agy-ov-feedback {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 7px 10px;
  background: var(--orca-card);
  border-top: 1px solid var(--orca-border);
}
.agy-ov-feedback-input {
  flex: 1 1 180px;
  height: 27px;
  padding: 0 8px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border);
  background: var(--orca-input);
  color: var(--orca-foreground);
  font-size: 12px;
}
.agy-ov-feedback-input::placeholder {
  color: var(--orca-muted-foreground);
}
.agy-ov-default-chk {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--orca-muted-foreground);
  cursor: pointer;
  user-select: none;
}
.agy-ov-default-chk input {
  accent-color: var(--orca-primary);
}
.agy-ov-empty {
  padding: 28px 14px;
  text-align: center;
  color: var(--orca-muted-foreground);
  font-size: 12.5px;
}
@media (prefers-reduced-motion: reduce) {
  .agy-ov-btn,
  .agy-ov-progress-fill {
    transition: none !important;
  }
}
`;
  doc.head.appendChild(style);
}

/**
 * Mounts the safe Plain View + hardened sandboxed `view.html` host + narrator feedback bar.
 */
export function renderOverviewView(
  container: HTMLElement,
  snapshot: any,
  options: OverviewViewOptions,
): OverviewViewController {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  ensureOverviewStyles(doc);

  let destroyed = false;
  let hostActive = true;
  let currentColorScheme: ColorScheme = options.colorScheme === 'light' ? 'light' : 'dark';
  let ctx = extractOverviewContext(snapshot);
  let preferCustomIframe = Boolean(ctx.viewHtml);
  let watchdogTripped = false;

  let activeIframe: HTMLIFrameElement | null = null;
  let activeIframeSwarmId: string | null = null;
  let activeHtmlSignature: string | null = null;
  let iframeReady = false;
  let iframeRendered = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

  const getCopy = () => COPY[options.locale === 'ru' ? 'ru' : 'en'];

  const isFrameInteractive = (): boolean => {
    if (destroyed || !hostActive) return false;
    if (options.isActive && !options.isActive()) return false;
    if (activeIframeSwarmId !== ctx.swarmId) return false;
    return true;
  };

  const clearWatchdog = (): void => {
    if (watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const teardownIframe = (): void => {
    clearWatchdog();
    if (activeIframe && activeIframe.parentNode) {
      activeIframe.parentNode.removeChild(activeIframe);
    }
    activeIframe = null;
    activeIframeSwarmId = null;
    activeHtmlSignature = null;
    iframeReady = false;
    iframeRendered = false;
  };

  const pushDataToIframe = (): void => {
    if (!activeIframe || !activeIframe.contentWindow) return;
    const theme = readHostOrcaThemeTokens(doc, currentColorScheme);
    const viewPayload = ctx.sanitizedView ?? {
      version: 1,
      as_of_seq: ctx.headSeq,
      headline: ctx.title || null,
      phase: null,
      goal: ctx.planGoal,
      threads: [],
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      feedback_ack: null,
      now: {},
    };
    try {
      activeIframe.contentWindow.postMessage(
        {
          source: 'agy-narrator-host',
          type: 'DATA',
          view: viewPayload,
          theme,
        },
        '*',
      );
    } catch {
      // Ignore postMessage error on detached frame
    }
  };

  const triggerWatchdogFallback = (): void => {
    teardownIframe();
    watchdogTripped = true;
    preferCustomIframe = false;
    renderContent();
  };

  const dispatchHostAction = (action: SanitizedAction): void => {
    if (action.type === 'open_conv') {
      options.onAction({ type: 'member', target: action.target });
      return;
    }
    if (action.type === 'board_post') {
      options.onAction({ type: 'seq', target: action.target });
      return;
    }
    options.onAction({ type: action.type, target: action.target });
  };

  const messageGate = createIframeMessageGate({
    getExpectedSource: () => activeIframe?.contentWindow ?? null,
    getRosterNames: () => ctx.rosterNames,
    getHeadSeq: () => ctx.headSeq,
  });

  const onWindowMessage = (ev: MessageEvent): void => {
    if (destroyed) return;
    const validated = messageGate(ev);
    if (!validated) return;

    if (validated.kind === 'READY') {
      iframeReady = true;
      pushDataToIframe();
      return;
    }

    if (validated.kind === 'RENDERED') {
      iframeReady = true;
      iframeRendered = true;
      clearWatchdog();
      return;
    }

    if (validated.kind === 'ERROR') {
      triggerWatchdogFallback();
      return;
    }

    if (validated.kind === 'NAVIGATE') {
      if (!isFrameInteractive()) return;
      dispatchHostAction(validated.action);
      return;
    }

    if (validated.kind === 'FEEDBACK_INTENT') {
      if (!isFrameInteractive()) return;
      const formatted = formatNarratorFeedback(validated.text, validated.saveAsDefault);
      if (formatted) {
        options.onFeedback(formatted);
      }
    }
  };

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('message', onWindowMessage);
  }

  // Root layout
  container.replaceChildren();
  const root = doc.createElement('div');
  root.className = 'agy-ov-root';

  const modeBar = doc.createElement('div');
  modeBar.className = 'agy-ov-modebar';

  const warningBar = doc.createElement('div');
  warningBar.className = 'agy-ov-warning';
  warningBar.hidden = true;

  const bodyHost = doc.createElement('div');
  bodyHost.style.display = 'flex';
  bodyHost.style.flexDirection = 'column';
  bodyHost.style.flex = '1 1 auto';
  bodyHost.style.minHeight = '0';
  bodyHost.style.overflow = 'hidden';

  // Narrator feedback bar
  const feedbackBar = doc.createElement('div');
  feedbackBar.className = 'agy-ov-feedback';

  const feedbackInput = doc.createElement('input');
  feedbackInput.type = 'text';
  feedbackInput.className = 'agy-ov-feedback-input';

  const defaultLabel = doc.createElement('label');
  defaultLabel.className = 'agy-ov-default-chk';
  const defaultCheckbox = doc.createElement('input');
  defaultCheckbox.type = 'checkbox';
  const defaultSpan = doc.createElement('span');
  defaultLabel.append(defaultCheckbox, defaultSpan);

  const sendFeedbackBtn = doc.createElement('button');
  sendFeedbackBtn.type = 'button';
  sendFeedbackBtn.className = 'agy-ov-btn is-primary';

  const submitFeedback = (): void => {
    const formatted = formatNarratorFeedback(feedbackInput.value, defaultCheckbox.checked);
    if (!formatted) return;
    feedbackInput.value = '';
    options.onFeedback(formatted);
  };

  sendFeedbackBtn.addEventListener('click', submitFeedback);
  feedbackInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      submitFeedback();
    }
  });

  feedbackBar.append(feedbackInput, defaultLabel, sendFeedbackBtn);
  root.append(modeBar, warningBar, bodyHost, feedbackBar);
  container.appendChild(root);

  const renderRefPills = (parent: HTMLElement, refs: readonly SanitizedRef[]): void => {
    for (const ref of refs) {
      if (typeof ref.seq === 'number') {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'agy-ov-ref-pill';
        btn.textContent = `#${ref.seq}`;
        btn.addEventListener('click', () => {
          dispatchHostAction({ type: 'board_post', target: String(ref.seq) });
        });
        parent.appendChild(btn);
      } else if (typeof ref.member === 'string') {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'agy-ov-ref-pill';
        btn.textContent = `@${ref.member}`;
        btn.addEventListener('click', () => {
          dispatchHostAction({ type: 'open_conv', target: ref.member! });
        });
        parent.appendChild(btn);
      }
    }
  };

  const formatKindBadge = (kind: NarratorAttentionKind, sev: NarratorSeverity): string => {
    if (options.locale !== 'ru') return `${kind} · ${sev}`;
    const kindMap: Record<NarratorAttentionKind, string> = {
      decision: 'решение',
      failure: 'сбой',
      review: 'ревью',
      stuck: 'застой',
      quota: 'квота',
      error: 'ошибка',
      fyi: 'инфо',
    };
    const sevMap: Record<NarratorSeverity, string> = {
      high: 'высок.',
      med: 'сред.',
      low: 'низк.',
    };
    return `${kindMap[kind]} · ${sevMap[sev]}`;
  };

  const formatSeverityBadge = (sev: NarratorSeverity): string => {
    if (options.locale !== 'ru') return sev;
    return sev === 'high' ? 'высокий' : sev === 'med' ? 'средний' : 'низкий';
  };

  const formatWorkstreamBadge = (state: NarratorWorkstreamState): string => {
    if (options.locale !== 'ru') return state;
    const stateMap: Record<NarratorWorkstreamState, string> = {
      queued: 'в очереди',
      active: 'в работе',
      blocked: 'блок',
      review: 'ревью',
      done: 'готово',
      failed: 'ошибка',
    };
    return stateMap[state];
  };

  const renderPlainDom = (): HTMLElement => {
    const c = getCopy();
    const scroll = doc.createElement('div');
    scroll.className = 'agy-ov-scroll';

    if (!ctx.hasSwarm) {
      const empty = doc.createElement('div');
      empty.className = 'agy-ov-empty';
      empty.textContent = c.emptyOverview;
      scroll.appendChild(empty);
      return scroll;
    }

    const v = ctx.sanitizedView;

    // Feedback acknowledgement banner
    if (v?.feedback_ack) {
      const ack = doc.createElement('div');
      ack.className = 'agy-ov-ack';
      const seqLabel = v.feedback_ack.through_seq > 0 ? ` (#${v.feedback_ack.through_seq})` : '';
      ack.textContent = `${c.feedbackAckPrefix}${seqLabel}: ${v.feedback_ack.text}`;
      scroll.appendChild(ack);
    }

    // Hero card: Goal + Headline + Phase
    const effectiveGoal = v?.goal ?? ctx.planGoal;
    if (effectiveGoal || v?.headline || v?.phase || v?.running_summary) {
      const hero = doc.createElement('div');
      hero.className = 'agy-ov-card';

      const headRow = doc.createElement('div');
      headRow.className = 'agy-ov-hero-head';

      const titleEl = doc.createElement('h3');
      titleEl.className = 'agy-ov-title';
      titleEl.textContent = effectiveGoal?.title || v?.headline || ctx.title || c.goalHeading;
      headRow.appendChild(titleEl);

      if (v?.phase) {
        const phaseBadge = doc.createElement('span');
        phaseBadge.className = 'agy-ov-badge tone-primary';
        phaseBadge.textContent =
          v.phase.total > 1
            ? `${v.phase.label} (${v.phase.index}/${v.phase.total})`
            : v.phase.label;
        headRow.appendChild(phaseBadge);
      }
      hero.appendChild(headRow);

      const subtitleText = effectiveGoal?.line || (effectiveGoal?.title ? v?.headline : '') || '';
      if (subtitleText) {
        const sub = doc.createElement('p');
        sub.className = 'agy-ov-sub';
        sub.textContent = subtitleText;
        hero.appendChild(sub);
      }

      if (v?.running_summary) {
        const runP = doc.createElement('p');
        runP.className = 'agy-ov-sub';
        runP.textContent = v.running_summary;
        hero.appendChild(runP);
      }

      if (v?.phase && v.phase.total > 1) {
        const bar = doc.createElement('div');
        bar.className = 'agy-ov-progress';
        const fill = doc.createElement('div');
        fill.className = 'agy-ov-progress-fill';
        fill.style.width = `${Math.round((v.phase.index / v.phase.total) * 100)}%`;
        bar.appendChild(fill);
        hero.appendChild(bar);
      }

      scroll.appendChild(hero);
    }

    // Ranked Attention section
    if (v && v.attention.length > 0) {
      const sec = doc.createElement('section');
      sec.className = 'agy-ov-section';
      const h = doc.createElement('h4');
      h.className = 'agy-ov-section-title';
      h.textContent = `${c.attentionHeading} (${v.attention.length})`;
      sec.appendChild(h);

      for (const att of v.attention) {
        const card = doc.createElement('div');
        card.className = `agy-ov-card sev-${att.severity}`;
        card.dataset.narratorId = att.id;

        const top = doc.createElement('div');
        top.className = 'agy-ov-row';

        const kindBadge = doc.createElement('span');
        kindBadge.className =
          att.severity === 'high' ? 'agy-ov-badge tone-danger' : 'agy-ov-badge tone-primary';
        kindBadge.textContent = formatKindBadge(att.kind, att.severity);

        const titleSpan = doc.createElement('strong');
        titleSpan.textContent = att.title;
        top.append(kindBadge, titleSpan);
        card.appendChild(top);

        if (att.why) {
          const whyP = doc.createElement('p');
          whyP.className = 'agy-ov-sub';
          whyP.textContent = att.why;
          card.appendChild(whyP);
        }

        if (att.refs.length > 0 || att.actions.length > 0) {
          const actRow = doc.createElement('div');
          actRow.className = 'agy-ov-row';
          renderRefPills(actRow, att.refs);

          for (const action of att.actions) {
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'agy-ov-btn';
            btn.textContent =
              action.label ||
              (action.type === 'open_conv'
                ? `${c.openMember} @${action.target}`
                : action.type === 'board_post'
                  ? `${c.jumpPost} #${action.target}`
                  : action.type === 'url'
                    ? c.openLink
                    : c.openFile);
            btn.addEventListener('click', () => {
              dispatchHostAction(action);
            });
            actRow.appendChild(btn);
          }
          card.appendChild(actRow);
        }

        sec.appendChild(card);
      }
      scroll.appendChild(sec);
    }

    // Threads (from view.json or plan.json)
    const threadsToRender =
      v && v.threads.length > 0
        ? v.threads.map((t) => ({
            id: t.id,
            title: t.title,
            summary: t.goal,
            now: t.now,
            members: t.members,
          }))
        : ctx.planThreads.map((t) => ({
            id: t.id,
            title: t.title,
            summary: t.summary,
            now: '',
            members: t.members,
          }));

    if (threadsToRender.length > 0) {
      const sec = doc.createElement('section');
      sec.className = 'agy-ov-section';
      const h = doc.createElement('h4');
      h.className = 'agy-ov-section-title';
      h.textContent = c.threadsHeading;
      sec.appendChild(h);

      const grid = doc.createElement('div');
      grid.className = 'agy-ov-grid';
      for (const th of threadsToRender) {
        const card = doc.createElement('div');
        card.className = 'agy-ov-card';
        card.dataset.narratorId = th.id;

        const tEl = doc.createElement('strong');
        tEl.textContent = th.title;
        card.appendChild(tEl);

        if (th.summary) {
          const p = doc.createElement('p');
          p.className = 'agy-ov-sub';
          p.textContent = th.summary;
          card.appendChild(p);
        }

        if (th.now) {
          const nowBadge = doc.createElement('span');
          nowBadge.className = 'agy-ov-badge tone-primary';
          nowBadge.textContent = th.now;
          card.appendChild(nowBadge);
        }

        if (th.members.length > 0) {
          const mRow = doc.createElement('div');
          mRow.className = 'agy-ov-row';
          renderRefPills(
            mRow,
            th.members.map((m) => ({ member: m })),
          );
          card.appendChild(mRow);
        }

        grid.appendChild(card);
      }
      sec.appendChild(grid);
      scroll.appendChild(sec);
    }

    // Workstreams
    if (v && v.workstreams.length > 0) {
      const sec = doc.createElement('section');
      sec.className = 'agy-ov-section';
      const h = doc.createElement('h4');
      h.className = 'agy-ov-section-title';
      h.textContent = `${c.workstreamsHeading} (${v.workstreams.length})`;
      sec.appendChild(h);

      const grid = doc.createElement('div');
      grid.className = 'agy-ov-grid';
      for (const ws of v.workstreams) {
        const card = doc.createElement('div');
        card.className = 'agy-ov-card';
        card.dataset.narratorId = ws.id;

        const head = doc.createElement('div');
        head.className = 'agy-ov-row';
        const badge = doc.createElement('span');
        badge.className =
          ws.state === 'failed' || ws.state === 'blocked'
            ? 'agy-ov-badge tone-danger'
            : ws.state === 'active' || ws.state === 'done'
              ? 'agy-ov-badge tone-primary'
              : 'agy-ov-badge';
        badge.textContent = formatWorkstreamBadge(ws.state);
        const titleEl = doc.createElement('strong');
        titleEl.textContent = ws.title;
        head.append(badge, titleEl);
        card.appendChild(head);

        if (ws.note) {
          const noteP = doc.createElement('p');
          noteP.className = 'agy-ov-sub';
          noteP.textContent = ws.note;
          card.appendChild(noteP);
        }

        if (ws.progress) {
          const bar = doc.createElement('div');
          bar.className = 'agy-ov-progress';
          const fill = doc.createElement('div');
          fill.className = 'agy-ov-progress-fill';
          fill.style.width = `${Math.round((ws.progress.done / ws.progress.total) * 100)}%`;
          bar.appendChild(fill);
          card.appendChild(bar);
        }

        const pillRow = doc.createElement('div');
        pillRow.className = 'agy-ov-row';
        renderRefPills(pillRow, [
          ...ws.owners.map((m) => ({ member: m })),
          ...ws.refs,
        ]);
        if (pillRow.childNodes.length > 0) {
          card.appendChild(pillRow);
        }

        grid.appendChild(card);
      }
      sec.appendChild(grid);
      scroll.appendChild(sec);
    } else if (ctx.planTasks.length > 0) {
      const sec = doc.createElement('section');
      sec.className = 'agy-ov-section';
      const h = doc.createElement('h4');
      h.className = 'agy-ov-section-title';
      h.textContent = c.tasksHeading;
      sec.appendChild(h);

      for (const task of ctx.planTasks) {
        const card = doc.createElement('div');
        card.className = 'agy-ov-card';
        const row = doc.createElement('div');
        row.className = 'agy-ov-row';
        if (task.owner && ctx.rosterNames.has(task.owner)) {
          renderRefPills(row, [{ member: task.owner }]);
        }
        const span = doc.createElement('span');
        span.textContent = task.title;
        row.appendChild(span);
        card.appendChild(row);
        sec.appendChild(card);
      }
      scroll.appendChild(sec);
    }

    // Milestones & Risks
    if (v && v.milestones.length > 0) {
      const sec = doc.createElement('section');
      sec.className = 'agy-ov-section';
      const h = doc.createElement('h4');
      h.className = 'agy-ov-section-title';
      h.textContent = c.milestonesHeading;
      sec.appendChild(h);

      for (const ms of v.milestones) {
        const card = doc.createElement('div');
        card.className = 'agy-ov-card';
        card.dataset.narratorId = ms.id;
        const row = doc.createElement('div');
        row.className = 'agy-ov-row';
        const span = doc.createElement('span');
        span.textContent = ms.text;
        row.appendChild(span);
        renderRefPills(row, ms.refs);
        card.appendChild(row);
        sec.appendChild(card);
      }
      scroll.appendChild(sec);
    }

    if (v && v.risks.length > 0) {
      const sec = doc.createElement('section');
      sec.className = 'agy-ov-section';
      const h = doc.createElement('h4');
      h.className = 'agy-ov-section-title';
      h.textContent = c.risksHeading;
      sec.appendChild(h);

      for (const rk of v.risks) {
        const card = doc.createElement('div');
        card.className = `agy-ov-card sev-${rk.severity}`;
        card.dataset.narratorId = rk.id;
        const row = doc.createElement('div');
        row.className = 'agy-ov-row';
        const badge = doc.createElement('span');
        badge.className = rk.severity === 'high' ? 'agy-ov-badge tone-danger' : 'agy-ov-badge';
        badge.textContent = formatSeverityBadge(rk.severity);
        const span = doc.createElement('strong');
        span.textContent = rk.text;
        row.append(badge, span);
        renderRefPills(row, rk.refs);
        card.appendChild(row);
        if (rk.mitigation) {
          const mit = doc.createElement('p');
          mit.className = 'agy-ov-sub';
          mit.textContent = rk.mitigation;
          card.appendChild(mit);
        }
        sec.appendChild(card);
      }
      scroll.appendChild(sec);
    }

    // Fallback Live Swarm Summary when neither view.json nor plan.json has content yet
    if (!v && !ctx.planGoal && ctx.planThreads.length === 0 && ctx.planTasks.length === 0) {
      const summaryCard = doc.createElement('div');
      summaryCard.className = 'agy-ov-card';
      const h = doc.createElement('h3');
      h.className = 'agy-ov-title';
      h.textContent = ctx.title || c.liveSummaryHeading;
      const sub = doc.createElement('p');
      sub.className = 'agy-ov-sub';
      sub.textContent = c.liveSummarySub;

      const countsRow = doc.createElement('div');
      countsRow.className = 'agy-ov-row';
      const mkCount = (n: number, label: string, primary = false) => {
        const b = doc.createElement('span');
        b.className = primary && n > 0 ? 'agy-ov-badge tone-primary' : 'agy-ov-badge';
        b.textContent = `${n} ${label}`;
        return b;
      };
      countsRow.append(
        mkCount(ctx.memberCounts.working, c.workingLabel, true),
        mkCount(ctx.memberCounts.waiting, c.waitingLabel),
        mkCount(ctx.memberCounts.stopped, c.stoppedLabel),
        mkCount(ctx.memberCounts.killed, c.killedLabel),
      );
      summaryCard.append(h, sub, countsRow);
      scroll.appendChild(summaryCard);

      if (ctx.recentPosts.length > 0) {
        const sec = doc.createElement('section');
        sec.className = 'agy-ov-section';
        const secTitle = doc.createElement('h4');
        secTitle.className = 'agy-ov-section-title';
        secTitle.textContent = c.latestPostsHeading;
        sec.appendChild(secTitle);

        for (const p of ctx.recentPosts) {
          const pCard = doc.createElement('div');
          pCard.className = 'agy-ov-card';
          const row = doc.createElement('div');
          row.className = 'agy-ov-row';
          renderRefPills(row, [{ seq: p.seq }, { member: p.agent }]);
          const txt = doc.createElement('span');
          txt.className = 'agy-ov-sub';
          txt.textContent = p.text;
          pCard.append(row, txt);
          sec.appendChild(pCard);
        }
        scroll.appendChild(sec);
      }
    }

    return scroll;
  };

  const mountOrUpdateSandboxedIframe = (): void => {
    if (!ctx.viewHtml) {
      teardownIframe();
      return;
    }

    const signature = `${ctx.swarmId ?? ''}:${ctx.viewHtml}`;
    if (
      activeIframe &&
      activeIframeSwarmId === ctx.swarmId &&
      activeHtmlSignature === signature &&
      activeIframe.parentNode
    ) {
      if (iframeReady) {
        pushDataToIframe();
      }
      return;
    }

    teardownIframe();
    const theme = readHostOrcaThemeTokens(doc, currentColorScheme);
    const srcdoc = buildHardenedNarratorSrcdoc(ctx.viewHtml, theme);
    if (!srcdoc) {
      triggerWatchdogFallback();
      return;
    }

    const wrap = doc.createElement('div');
    wrap.className = 'agy-ov-iframe-wrap';

    const iframe = doc.createElement('iframe');
    iframe.className = 'agy-ov-iframe';
    // CRITICAL SECURITY INVARIANT: sandbox="allow-scripts" ONLY — NEVER allow-same-origin!
    iframe.setAttribute('sandbox', NARRATOR_IFRAME_SANDBOX);
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.srcdoc = srcdoc;

    activeIframe = iframe;
    activeIframeSwarmId = ctx.swarmId;
    activeHtmlSignature = signature;
    iframeReady = false;
    iframeRendered = false;

    // 3s READY + RENDERED watchdog timer
    watchdogTimer = setTimeout(() => {
      if (!destroyed && (!iframeReady || !iframeRendered)) {
        triggerWatchdogFallback();
      }
    }, IFRAME_WATCHDOG_MS);

    wrap.appendChild(iframe);
    bodyHost.replaceChildren(wrap);
  };

  const renderContent = (): void => {
    if (destroyed) return;
    const c = getCopy();

    feedbackInput.placeholder = c.feedbackPlaceholder;
    defaultSpan.textContent = c.feedbackDefaultLabel;
    sendFeedbackBtn.textContent = c.feedbackSendBtn;
    feedbackInput.disabled = !ctx.hasSwarm;
    sendFeedbackBtn.disabled = !ctx.hasSwarm;

    // Mode bar (shown when custom view.html exists)
    modeBar.replaceChildren();
    if (ctx.viewHtml) {
      modeBar.hidden = false;
      const group = doc.createElement('div');
      group.className = 'agy-ov-mode-group';

      const plainBtn = doc.createElement('button');
      plainBtn.type = 'button';
      plainBtn.className = 'agy-ov-btn';
      plainBtn.textContent = c.plainViewBtn;
      plainBtn.setAttribute('aria-pressed', String(!preferCustomIframe));
      plainBtn.addEventListener('click', () => {
        preferCustomIframe = false;
        teardownIframe();
        renderContent();
      });

      const customBtn = doc.createElement('button');
      customBtn.type = 'button';
      customBtn.className = 'agy-ov-btn';
      customBtn.textContent = c.customViewBtn;
      customBtn.setAttribute('aria-pressed', String(preferCustomIframe));
      customBtn.addEventListener('click', () => {
        watchdogTripped = false;
        preferCustomIframe = true;
        renderContent();
      });

      group.append(plainBtn, customBtn);
      modeBar.appendChild(group);
    } else {
      modeBar.hidden = true;
    }

    // Watchdog fallback banner
    warningBar.replaceChildren();
    if (watchdogTripped) {
      warningBar.hidden = false;
      const msg = doc.createElement('span');
      msg.textContent = c.watchdogFallback;
      warningBar.appendChild(msg);

      if (ctx.viewHtml) {
        const retry = doc.createElement('button');
        retry.type = 'button';
        retry.className = 'agy-ov-btn';
        retry.textContent = c.retryCustomBtn;
        retry.addEventListener('click', () => {
          watchdogTripped = false;
          preferCustomIframe = true;
          renderContent();
        });
        warningBar.appendChild(retry);
      }
    } else {
      warningBar.hidden = true;
    }

    if (preferCustomIframe && ctx.viewHtml) {
      mountOrUpdateSandboxedIframe();
    } else {
      teardownIframe();
      bodyHost.replaceChildren(renderPlainDom());
    }
  };

  renderContent();

  return {
    update(nextSnapshot: any, nextColorScheme: ColorScheme = currentColorScheme): void {
      if (destroyed) return;
      const prevSwarmId = ctx.swarmId;
      const prevHadCustomHtml = Boolean(ctx.viewHtml);
      currentColorScheme = nextColorScheme === 'light' ? 'light' : 'dark';
      ctx = extractOverviewContext(nextSnapshot);
      if (prevSwarmId !== ctx.swarmId) {
        teardownIframe();
        watchdogTripped = false;
        preferCustomIframe = Boolean(ctx.viewHtml);
      } else if (!prevHadCustomHtml && ctx.viewHtml && !watchdogTripped) {
        preferCustomIframe = true;
      } else if (!ctx.viewHtml) {
        preferCustomIframe = false;
      }
      renderContent();
    },
    setActive(active: boolean): void {
      if (destroyed) return;
      hostActive = Boolean(active);
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      hostActive = false;
      teardownIframe();
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('message', onWindowMessage);
      }
      container.replaceChildren();
    },
  };
}
