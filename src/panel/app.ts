/**
 * AGY Swarm Bridge — Orca HTML Panel Shell (`src/panel/app.ts`)
 *
 * Security invariants:
 * - Zero `innerHTML` usage with any untrusted data: all DOM nodes use
 *   `doc.createElement`, `doc.createTextNode`, and `textContent`.
 * - Zero external network requests and zero bare npm imports.
 * - Styled exclusively via `--orca-*` tokens in `./styles.css`.
 */

import type { OrcaFrameApi } from 'orca/frame'
import { resolveLocale, t, TRANSLATIONS } from '../i18n.ts'
import type {
  BoardPostView,
  Locale,
  MemberInspectionResult,
  PanelViewState,
  PresetId,
  SwarmMemberView,
  SwarmScope,
  SwarmSnapshotView,
  SwarmSummary,
  SwarmToastEvent,
  SystemAttentionItem,
  WorktreeDiffResult,
  WorktreeStatusView
} from '../protocol.ts'
import { renderGraphView, type GraphViewController } from './graph.ts'
import { renderOverviewView, type OverviewViewController } from './narrator-frame.ts'

type TabId = 'overview' | 'board' | 'members' | 'graph'
type ColorScheme = 'light' | 'dark'
type DrawerMode = 'transcript' | 'diff'

interface TreeRow {
  member: SwarmMemberView
  depth: number
  parentName: string | null
}

interface DrawerState {
  open: boolean
  swarmId: string | null
  requestToken: number
  mode: DrawerMode
  memberName: string
  loading: boolean
  error: string | null
  inspection: MemberInspectionResult | null
  diff: WorktreeDiffResult | null
}

export interface PanelAppHandle {
  dispose(): void
}

const TAB_ORDER: readonly TabId[] = ['overview', 'board', 'members', 'graph']
const PRESET_IDS: readonly PresetId[] = ['mixed-large-swarm', 'architecture-review', 'bug-hunt']
const INLINE_TOKEN_RE = /(@(?:all|[A-Za-z0-9][A-Za-z0-9_-]{0,31})|#\d+\b)/g
const CYRILLIC_RE = /[А-Яа-яЁё]/

type PanelLocalKey =
  | 'error.loadStateTitle'
  | 'error.loadStateBody'
  | 'error.scopeSwitchTitle'
  | 'error.scopeSwitchBody'
  | 'error.selectSwarmTitle'
  | 'error.selectSwarmBody'
  | 'error.requestFailed'
  | 'error.inspectFailed'
  | 'error.diffFailed'
  | 'codex.cardDesc'
  | 'prompt.shortcutHint'
  | 'header.switchToRu'
  | 'header.switchToEn'
  | 'toast.terminalRefusedTitle'
  | 'toast.coordinatorTitle'
  | 'toast.worktreeAuditTitle'
  | 'toast.worktreePromotedTitle'
  | 'toast.landSuccessTitle'
  | 'toast.landFailedTitle'

const PANEL_LOCAL_COPY: Readonly<Record<Locale, Readonly<Record<PanelLocalKey, string>>>> = {
  en: {
    'error.loadStateTitle': 'Failed to load swarm state',
    'error.loadStateBody': 'Could not load current swarm state from the plugin worker.',
    'error.scopeSwitchTitle': 'Scope switch failed',
    'error.scopeSwitchBody': 'Could not switch swarm discovery scope.',
    'error.selectSwarmTitle': 'Failed to select swarm',
    'error.selectSwarmBody': 'Could not switch to the selected swarm.',
    'error.requestFailed': 'Could not complete the requested swarm action.',
    'error.inspectFailed': 'Could not load member transcript inspection.',
    'error.diffFailed': 'Could not load member worktree diff.',
    'codex.cardDesc': 'External multi-file audit via Orca Codex worker (gpt-6.2-astra / xhigh).',
    'prompt.shortcutHint': '@coordinator · Shift+Enter ↵',
    'header.switchToRu': 'Switch to Russian',
    'header.switchToEn': 'Switch to English',
    'toast.terminalRefusedTitle': 'Terminal Refused',
    'toast.coordinatorTitle': 'Coordinator Terminal',
    'toast.worktreeAuditTitle': 'Worktree Audit',
    'toast.worktreePromotedTitle': 'Worktree Promoted',
    'toast.landSuccessTitle': 'Landed @{member}',
    'toast.landFailedTitle': 'Land Failed (@{member})'
  },
  ru: {
    'error.loadStateTitle': 'Не удалось загрузить состояние роя',
    'error.loadStateBody': 'Не удалось получить текущее состояние роя от воркера плагина.',
    'error.scopeSwitchTitle': 'Не удалось сменить область поиска',
    'error.scopeSwitchBody': 'Не удалось переключить режим отображения роёв.',
    'error.selectSwarmTitle': 'Не удалось выбрать рой',
    'error.selectSwarmBody': 'Не удалось переключиться на выбранный рой.',
    'error.requestFailed': 'Не удалось выполнить запрошенное действие.',
    'error.inspectFailed': 'Не удалось загрузить транскрипт участника роя.',
    'error.diffFailed': 'Не удалось загрузить Git-дифф рабочей копии.',
    'codex.cardDesc': 'Внешний аудит изменений через воркер Orca Codex (gpt-6.2-astra / xhigh).',
    'prompt.shortcutHint': '@coordinator · Shift+Enter — новая строка',
    'header.switchToRu': 'Переключить на русский',
    'header.switchToEn': 'Переключить на английский',
    'toast.terminalRefusedTitle': 'Подключение терминала отклонено',
    'toast.coordinatorTitle': 'Терминал координатора',
    'toast.worktreeAuditTitle': 'Аудит Worktree',
    'toast.worktreePromotedTitle': 'Ветка перенесена в Orca',
    'toast.landSuccessTitle': 'Влиты изменения @{member}',
    'toast.landFailedTitle': 'Ошибка вливания (@{member})'
  }
}

const REASON_CODE_COPY: Readonly<Record<Locale, Readonly<Record<string, string>>>> = {
  en: {
    outside_workspace: 'Cannot open "{path}": file path is outside the active Orca workspace.',
    member_worktree_not_promoted:
      'Worktree for "{member}" is not open as an Orca workspace yet. Promote it first or inspect changes in the Diff drawer.',
    workspace_not_open_in_orca:
      'This swarm repository is not open as a local workspace in Orca.',
    member_working:
      'Refused: {member} is currently working. Wait until it pauses or finishes before attaching a terminal.',
    status_unconfirmed:
      'Refused: {member} has an unconfirmed runtime state. Wait until its transcript confirms an idle state.',
    unknown_status:
      'Refused: {member} has an unconfirmed runtime state. Wait until its transcript confirms an idle state.',
    member_killed: 'Cannot resume {member}: worker has already been terminated.',
    member_not_found: 'Swarm member "{member}" was not found.',
    missing_session_id: 'Member "{member}" has no conversation session ID.',
    invalid_session_id: 'Member "{member}" has an invalid conversation session ID.',
    missing_workspace: 'No active Orca workspace is available for this swarm.',
    no_workspace: 'No active Orca workspace is focused.',
    no_swarm: 'No swarm is currently selected.',
    no_coordinator_terminal: 'No Antigravity coordinator terminal found in the target workspace.',
    ambiguous_coordinator:
      'Multiple Antigravity sessions are active in this workspace; cannot pick a coordinator terminal unambiguously.',
    partial_refused: 'Terminal rejected part of the prompt input; Enter was not sent.',
    send_refused: 'Terminal rejected the prompt input.',
    missing_worktree: 'Worktree directory for "{member}" does not exist on disk.',
    worktree_missing: 'Worktree directory for "{member}" does not exist on disk.',
    missing_target_repo: 'Target repository path could not be resolved for landing commits.',
    missing_branch: 'Cannot promote "{member}": worktree has no named branch (detached HEAD).',
    invalid_branch: 'Cannot promote "{member}": worktree branch name is invalid.',
    missing_project: 'Matching Git project was not found in Orca for worktree promotion.',
    dirty_worktree: 'Cannot land changes while worker worktree has uncommitted files.',
    dirty_target: 'Cannot land changes while target repository has uncommitted modifications.',
    operation_in_progress:
      'Target repository already has a Git merge or cherry-pick in progress.',
    git_operation_in_progress:
      'Target repository already has a Git merge or cherry-pick in progress.',
    pre_existing_operation:
      'Target repository already has a Git merge or cherry-pick in progress.',
    sequencer_active:
      'Target repository already has a Git merge or cherry-pick in progress.',
    detached_target:
      'Target repository is on a detached HEAD; switch to a named branch before landing.',
    merge_commits_present:
      'Worker branch contains merge commits; use Merge instead of Cherry-pick.',
    merge_conflict: 'Merge conflict detected; landing was safely aborted.',
    cherry_pick_conflict: 'Cherry-pick conflict detected; landing was safely aborted.',
    unverifiable_status: 'Git repository state could not be verified safely.',
    path_too_long: 'File path exceeds Orca host length limit (1024 characters).',
    command_too_long: 'Terminal command exceeds Orca host length limit (4096 characters).',
    not_permitted: 'Action is not permitted by Orca host permissions.',
    too_large: 'Payload exceeds Orca host transport size limits.',
    rate_limited: 'Request was rate-limited by Orca host; try again shortly.',
    timeout: 'Request timed out while waiting for Orca host.',
    invalid_params: 'Invalid request parameters.',
    action_failed: 'Orca host reported that the requested action failed.'
  },
  ru: {
    outside_workspace:
      'Невозможно открыть «{path}»: путь находится за пределами рабочей области Orca.',
    member_worktree_not_promoted:
      'Рабочая копия агента «{member}» ещё не открыта как рабочая область Orca. Перенесите ветку в Orca WT или просмотрите изменения в панели диффа.',
    workspace_not_open_in_orca:
      'Репозиторий выбранного роя не открыт как локальная рабочая область в Orca.',
    member_working:
      'Отказано: агент {member} сейчас активно работает. Дождитесь паузы или завершения перед подключением терминала.',
    status_unconfirmed:
      'Отказано: состояние агента {member} ещё не подтверждено по транскрипту. Дождитесь завершения текущего шага.',
    unknown_status:
      'Отказано: состояние агента {member} ещё не подтверждено по транскрипту. Дождитесь завершения текущего шага.',
    member_killed: 'Невозможно возобновить {member}: агент уже завершён.',
    member_not_found: 'Участник роя «{member}» не найден.',
    missing_session_id: 'У участника «{member}» отсутствует идентификатор сессии.',
    invalid_session_id: 'У участника «{member}» некорректный идентификатор сессии.',
    missing_workspace: 'Для выбранного роя не найдена локальная рабочая область в Orca.',
    no_workspace: 'Нет активной рабочей области Orca.',
    no_swarm: 'Рой не выбран.',
    no_coordinator_terminal:
      'В целевой рабочей области не найден активный терминал координатора Antigravity.',
    ambiguous_coordinator:
      'В рабочей области запущено несколько сессий Antigravity; невозможно однозначно выбрать терминал координатора.',
    partial_refused:
      'Терминал отклонил часть текста промпта; отправка Enter остановлена.',
    send_refused: 'Терминал отклонил передачу промпта.',
    missing_worktree: 'Директория worktree агента «{member}» отсутствует на диске.',
    worktree_missing: 'Директория worktree агента «{member}» отсутствует на диске.',
    missing_target_repo: 'Не удалось определить целевой репозиторий для вливания коммитов.',
    missing_branch:
      'Невозможно перенести «{member}»: у worktree нет именованной ветки (detached HEAD).',
    invalid_branch: 'Невозможно перенести «{member}»: некорректное имя ветки.',
    missing_project: 'Соответствующий Git-проект не найден в Orca для переноса ветки.',
    dirty_worktree:
      'Невозможно влить изменения: в рабочей копии агента есть незакоммиченные файлы.',
    dirty_target:
      'Невозможно влить изменения: в целевом репозитории есть незакоммиченные правки.',
    operation_in_progress:
      'В целевом репозитории уже выполняется операция Git merge или cherry-pick.',
    git_operation_in_progress:
      'В целевом репозитории уже выполняется операция Git merge или cherry-pick.',
    pre_existing_operation:
      'В целевом репозитории уже выполняется операция Git merge или cherry-pick.',
    sequencer_active:
      'В целевом репозитории уже выполняется операция Git merge или cherry-pick.',
    detached_target:
      'Целевой репозиторий находится в detached HEAD; переключитесь на ветку перед вливанием.',
    merge_commits_present:
      'Ветка агента содержит merge-коммиты; используйте «Смержить» вместо Cherry-pick.',
    merge_conflict: 'Обнаружен конфликт слияния; операция безопасно отменена.',
    cherry_pick_conflict: 'Обнаружен конфликт cherry-pick; операция безопасно отменена.',
    unverifiable_status: 'Не удалось безопасно проверить состояние Git-репозитория.',
    path_too_long: 'Путь к файлу превышает лимит хоста Orca (1024 символа).',
    command_too_long: 'Команда терминала превышает лимит хоста Orca (4096 символов).',
    not_permitted: 'Действие запрещено настройками разрешений Orca.',
    too_large: 'Размер данных превышает допустимый лимит транспорта Orca.',
    rate_limited: 'Слишком частые запросы к хосту Orca; повторите попытку позже.',
    timeout: 'Превышено время ожидания ответа от хоста Orca.',
    invalid_params: 'Переданы некорректные параметры запроса.',
    action_failed: 'Хост Orca сообщил об ошибке выполнения действия.'
  }
}

function interpolateTemplate(
  template: string,
  params?: Record<string, string | number | undefined>
): string {
  if (!params) return template
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    const val = params[key]
    return val === undefined || val === null ? match : String(val)
  })
}

const SHARED_PANEL_KEY_ALIASES: Partial<Record<PanelLocalKey, string>> = {
  'error.loadStateTitle': 'panel.loadFailed',
  'error.scopeSwitchTitle': 'panel.scopeSwitchFailed',
  'error.selectSwarmTitle': 'panel.selectSwarmFailed',
  'error.requestFailed': 'panel.actionFailed',
  'error.inspectFailed': 'panel.inspectFailed',
  'error.diffFailed': 'panel.diffFailed',
  'toast.terminalRefusedTitle': 'worker.toast.terminalRefusedTitle',
  'toast.coordinatorTitle': 'worker.toast.coordinatorTitle',
  'toast.worktreeAuditTitle': 'worker.toast.auditTitle',
  'toast.worktreePromotedTitle': 'worker.toast.promoteTitle',
  'toast.landSuccessTitle': 'worker.toast.landSuccessTitle',
  'toast.landFailedTitle': 'worker.toast.landFailedTitle'
}

function panelText(
  loc: Locale,
  key: PanelLocalKey,
  params?: Record<string, string | number | undefined>
): string {
  const dict = TRANSLATIONS[loc]
  const sharedAlias = SHARED_PANEL_KEY_ALIASES[key]
  if (dict && sharedAlias && Object.prototype.hasOwnProperty.call(dict, sharedAlias)) {
    return t(loc, sharedAlias, params)
  }
  if (dict && Object.prototype.hasOwnProperty.call(dict, key)) {
    return t(loc, key, params)
  }
  return interpolateTemplate(PANEL_LOCAL_COPY[loc][key], params)
}

function lookupSharedTranslationIfPresent(
  loc: Locale,
  candidateKeys: readonly string[],
  params?: Record<string, string | number | undefined>
): string | null {
  const dict = TRANSLATIONS[loc]
  if (!dict) return null
  for (const key of candidateKeys) {
    if (Object.prototype.hasOwnProperty.call(dict, key)) {
      return t(loc, key, params)
    }
  }
  return null
}

function localizeReasonCode(
  loc: Locale,
  rawCode: string | null | undefined,
  params?: { member?: string; path?: string; branch?: string }
): string | null {
  if (!rawCode || typeof rawCode !== 'string') return null
  const normalized = rawCode
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  if (!normalized || !/^[a-z0-9_.:]+$/.test(normalized)) return null

  const cleanParams = {
    member: params?.member ?? 'worker',
    path: params?.path ?? '',
    branch: params?.branch ?? ''
  }

  // Prefer shared i18n keys when defined in src/i18n.ts
  if (normalized === 'member_working' || normalized === 'working') {
    return t(loc, 'worker.refuseWorkingResume', cleanParams)
  }
  if (normalized === 'member_not_found') {
    return t(loc, 'worker.memberNotFound', cleanParams)
  }
  if (normalized === 'no_workspace') {
    return t(loc, 'worker.noWorkspace', cleanParams)
  }
  if (normalized === 'no_swarm') {
    return t(loc, 'worker.noSwarm', cleanParams)
  }
  if (normalized === 'no_coordinator_terminal') {
    return t(loc, 'worker.noCoordinatorTerminal', cleanParams)
  }
  if (normalized === 'missing_worktree' || normalized === 'worktree_missing') {
    return t(loc, 'worker.worktreeMissing', cleanParams)
  }

  const shared = lookupSharedTranslationIfPresent(
    loc,
    [`worker.error.${normalized}`, `worker.${normalized}`, `error.${normalized}`],
    cleanParams
  )
  if (shared) return shared

  const localTemplate = REASON_CODE_COPY[loc][normalized]
  if (localTemplate) {
    return interpolateTemplate(localTemplate, cleanParams)
  }
  return null
}

function translateEnglishOperationalMessageToRu(
  rawMessage: string,
  fallbackKey: PanelLocalKey,
  params?: { member?: string; path?: string; branch?: string; model?: string; effort?: string; preset?: string }
): string {
  const trimmed = rawMessage.trim()
  if (!trimmed) return panelText('ru', fallbackKey, params)
  if (CYRILLIC_RE.test(trimmed)) return trimmed

  const codeMatch = localizeReasonCode('ru', trimmed, params)
  if (codeMatch) return codeMatch

  if (/currently working|refused to resume/i.test(trimmed)) {
    return t('ru', 'worker.refuseWorkingResume', { member: params?.member ?? 'worker' })
  }
  if (/unconfirmed|inconclusive|confidence/i.test(trimmed)) {
    return localizeReasonCode('ru', 'status_unconfirmed', params)!
  }
  if (/not open in orca|workspace_not_open_in_orca/i.test(trimmed)) {
    return localizeReasonCode('ru', 'workspace_not_open_in_orca', params)!
  }
  if (/not promoted|member_worktree_not_promoted/i.test(trimmed)) {
    return localizeReasonCode('ru', 'member_worktree_not_promoted', params)!
  }
  if (/relative to the active workspace|outside.*workspace/i.test(trimmed)) {
    return localizeReasonCode('ru', 'outside_workspace', params)!
  }
  if (/coordinator terminal/i.test(trimmed)) {
    if (/sent prompt/i.test(trimmed)) return t('ru', 'worker.promptSent')
    if (/pasted prompt/i.test(trimmed)) return t('ru', 'worker.promptPasted')
    if (/multiple|ambiguous/i.test(trimmed)) return localizeReasonCode('ru', 'ambiguous_coordinator', params)!
    return t('ru', 'worker.noCoordinatorTerminal')
  }
  if (/member.*not found/i.test(trimmed)) {
    return t('ru', 'worker.memberNotFound', { member: params?.member ?? 'worker' })
  }
  if (/no active swarm|no swarm/i.test(trimmed)) {
    return t('ru', 'worker.noSwarm')
  }
  if (/no.*orca workspace|no focused orca workspace/i.test(trimmed)) {
    return t('ru', 'worker.noWorkspace')
  }
  if (/does not have a worktree|has no worktree|worktree.*does not exist/i.test(trimmed)) {
    return t('ru', 'worker.worktreeMissing', { member: params?.member ?? 'worker' })
  }
  if (/no named branch|detached head/i.test(trimmed)) {
    return localizeReasonCode('ru', 'missing_branch', params)!
  }
  if (/merge_head|cherry_pick_head|in progress|sequencer/i.test(trimmed)) {
    return localizeReasonCode('ru', 'operation_in_progress', params)!
  }
  if (/conflict/i.test(trimmed)) {
    return localizeReasonCode('ru', 'merge_conflict', params)!
  }
  if (/dirty|uncommitted/i.test(trimmed)) {
    return localizeReasonCode('ru', 'dirty_worktree', params)!
  }
  if (/opened shell terminal|opened terminal in .* worktree/i.test(trimmed)) {
    return t('ru', 'worker.wtTerminalOpened', { member: params?.member ?? 'worker' })
  }
  if (/promoted branch/i.test(trimmed)) {
    return t('ru', 'worker.worktreePromoted', { member: params?.member ?? 'worker' })
  }
  if (/launched preset|prepared preset/i.test(trimmed)) {
    return t('ru', 'worker.presetLaunched', { preset: params?.preset ?? '' })
  }
  if (/started external codex review|launched external orca codex review/i.test(trimmed)) {
    return t('ru', 'worker.codexLaunched', {
      model: params?.model ?? 'gpt-6.2-astra',
      effort: params?.effort ?? 'xhigh'
    })
  }
  if (/timed? out/i.test(trimmed)) {
    return localizeReasonCode('ru', 'timeout', params)!
  }
  if (/not permitted|permission/i.test(trimmed)) {
    return localizeReasonCode('ru', 'not_permitted', params)!
  }
  if (/rate[- ]?limit/i.test(trimmed)) {
    return localizeReasonCode('ru', 'rate_limited', params)!
  }
  if (/too large|exceeds.*limit/i.test(trimmed)) {
    return localizeReasonCode('ru', 'too_large', params)!
  }

  return panelText('ru', fallbackKey, params)
}

function localizeRpcText(
  loc: Locale,
  options: {
    code?: string | null
    message?: string | null
    fallbackKey: PanelLocalKey
    params?: { member?: string; path?: string; branch?: string; model?: string; effort?: string; preset?: string }
  }
): string {
  const fromCode = localizeReasonCode(loc, options.code, options.params)
  if (fromCode) return fromCode

  const rawMsg = typeof options.message === 'string' ? options.message.trim() : ''
  const msgAsCode = localizeReasonCode(loc, rawMsg, options.params)
  if (msgAsCode) return msgAsCode

  if (loc === 'en') {
    return rawMsg || panelText('en', options.fallbackKey, options.params)
  }

  return translateEnglishOperationalMessageToRu(rawMsg, options.fallbackKey, options.params)
}

function localizeErrorObject(
  loc: Locale,
  err: unknown,
  fallbackKey: PanelLocalKey,
  params?: { member?: string; path?: string }
): string {
  const errCode =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
      ? (err as { code: string }).code
      : null
  const errMsg =
    err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string'
      ? (err as { message: string }).message
      : typeof err === 'string'
        ? err
        : ''

  return localizeRpcText(loc, {
    code: errCode,
    message: errMsg,
    fallbackKey,
    params
  })
}

function localizeIncomingToast(loc: Locale, toast: SwarmToastEvent): SwarmToastEvent {
  if (loc !== 'ru') return toast
  let title = toast.title
  let body = toast.body

  if (!CYRILLIC_RE.test(title)) {
    const trimmedTitle = title.trim()
    if (/^terminal refused$/i.test(trimmedTitle)) {
      title = panelText('ru', 'toast.terminalRefusedTitle')
    } else if (/^coordinator terminal$/i.test(trimmedTitle)) {
      title = panelText('ru', 'toast.coordinatorTitle')
    } else if (/^agy swarm preset$/i.test(trimmedTitle)) {
      title = t('ru', 'header.launchPreset')
    } else if (/^codex review$/i.test(trimmedTitle)) {
      title = t('ru', 'header.codexReview')
    } else if (/^worktree audit$/i.test(trimmedTitle)) {
      title = panelText('ru', 'toast.worktreeAuditTitle')
    } else if (/^worktree promoted$/i.test(trimmedTitle)) {
      title = panelText('ru', 'toast.worktreePromotedTitle')
    } else {
      const landedMatch = trimmedTitle.match(/^landed\s+@?(.+)$/i)
      const landFailMatch = trimmedTitle.match(/^land failed\s*\(@?(.+)\)$/i)
      if (landedMatch) {
        title = panelText('ru', 'toast.landSuccessTitle', { member: landedMatch[1] })
      } else if (landFailMatch) {
        title = panelText('ru', 'toast.landFailedTitle', { member: landFailMatch[1] })
      } else {
        title = t('ru', 'app.title')
      }
    }
  }

  if (typeof body === 'string' && body.trim() && !CYRILLIC_RE.test(body)) {
    body = translateEnglishOperationalMessageToRu(body, 'error.requestFailed')
  }

  return { ...toast, title, body }
}

function formatModelBadge(model: string | null | undefined): {
  label: string
  variant: 'neon' | 'carbon' | 'default'
} | null {
  if (!model) return null
  const raw = model.trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  if (lower.includes('neon')) {
    const label = lower.includes('xhigh')
      ? 'neon-xhigh'
      : lower.includes('high')
        ? 'neon-high'
        : raw.replace(/^gemini-[\d.]+-/i, '')
    return { label, variant: 'neon' }
  }
  if (lower.includes('carbon')) {
    const label = lower.includes('high')
      ? 'carbon-high'
      : lower.includes('medium')
        ? 'carbon-med'
        : raw.replace(/^gemini-[\d.]+-/i, '')
    return { label, variant: 'carbon' }
  }
  const short = raw.length > 22 ? raw.slice(0, 21) + '…' : raw
  return { label: short, variant: 'default' }
}

function formatShortTime(timeStr: string | null | undefined): string {
  if (!timeStr) return ''
  const trimmed = timeStr.trim()
  const timeMatch = trimmed.match(/(\d{2}:\d{2}:\d{2})/)
  if (timeMatch) return timeMatch[1]
  return trimmed.length > 16 ? trimmed.slice(0, 16) : trimmed
}

function computeMemberCounts(
  snapshot: SwarmSnapshotView | null,
  swarms: readonly SwarmSummary[],
  selectedId: string | null
): { working: number; waiting: number; killed: number; headSeq: number } {
  if (snapshot) {
    let working = 0
    let waiting = 0
    let killed = 0
    for (const m of snapshot.members) {
      if (m.killed || m.status === 'killed') killed += 1
      else if (m.status === 'working') working += 1
      else waiting += 1
    }
    return { working, waiting, killed, headSeq: snapshot.headSeq }
  }
  const match = swarms.find((s) => s.id === selectedId) ?? swarms[0]
  if (match) {
    return {
      working: match.memberCounts.working,
      waiting: match.memberCounts.waiting,
      killed: match.memberCounts.killed,
      headSeq: match.headSeq
    }
  }
  return { working: 0, waiting: 0, killed: 0, headSeq: 0 }
}

function findWorktreeForMember(
  snapshot: SwarmSnapshotView | null,
  member: SwarmMemberView
): WorktreeStatusView | null {
  if (member.worktree) return member.worktree
  const audited = snapshot?.worktreeAudit?.worktrees
  if (!audited) return null
  return audited.find((w) => w.memberName === member.name) ?? null
}

function getCollisionsForMember(
  snapshot: SwarmSnapshotView | null,
  memberName: string,
  wt: WorktreeStatusView | null
): string[] {
  const files = new Set<string>()
  if (wt?.collisions) {
    for (const f of wt.collisions) files.add(f)
  }
  const auditCollisions = snapshot?.worktreeAudit?.collisions ?? []
  for (const c of auditCollisions) {
    if (c.members.includes(memberName)) {
      files.add(c.filePath)
    }
  }
  return Array.from(files)
}

function buildMemberTree(
  members: readonly SwarmMemberView[],
  includeKilled: boolean
): TreeRow[] {
  const visible = members.filter((m) => includeKilled || (!m.killed && m.status !== 'killed'))
  const byName = new Map<string, SwarmMemberView>()
  for (const m of visible) byName.set(m.name, m)

  const statusRank = (m: SwarmMemberView): number => {
    if (m.name === 'coordinator' || m.role === 'coordinator') return 0
    if (m.status === 'error' || m.quotaExhausted) return 1
    if (m.status === 'working') return 2
    if (m.status === 'waiting') return 3
    if (m.status === 'stopped') return 4
    return 5
  }

  const sortMembers = (list: SwarmMemberView[]): SwarmMemberView[] =>
    [...list].sort((a, b) => {
      const dr = statusRank(a) - statusRank(b)
      if (dr !== 0) return dr
      return a.name.localeCompare(b.name)
    })

  const childrenMap = new Map<string, SwarmMemberView[]>()
  const roots: SwarmMemberView[] = []

  // Resolve nearest visible ancestor so hiding a killed parent never hides active children.
  const allByName = new Map<string, SwarmMemberView>()
  for (const m of members) allByName.set(m.name, m)

  for (const m of visible) {
    let parentCandidate = m.addedBy
    const seen = new Set<string>([m.name])
    let resolvedParent: string | null = null
    while (parentCandidate && !seen.has(parentCandidate)) {
      seen.add(parentCandidate)
      if (byName.has(parentCandidate)) {
        resolvedParent = parentCandidate
        break
      }
      parentCandidate = allByName.get(parentCandidate)?.addedBy ?? null
    }

    if (resolvedParent) {
      const bucket = childrenMap.get(resolvedParent) ?? []
      bucket.push(m)
      childrenMap.set(resolvedParent, bucket)
    } else {
      roots.push(m)
    }
  }

  const rows: TreeRow[] = []
  const visited = new Set<string>()

  const visit = (node: SwarmMemberView, depth: number, parentName: string | null): void => {
    if (visited.has(node.name)) return
    visited.add(node.name)
    rows.push({ member: node, depth, parentName })
    const kids = sortMembers(childrenMap.get(node.name) ?? [])
    for (const kid of kids) {
      visit(kid, Math.min(depth + 1, 5), node.name)
    }
  }

  for (const root of sortMembers(roots)) {
    visit(root, 0, null)
  }

  for (const m of sortMembers(visible)) {
    if (!visited.has(m.name)) {
      visit(m, 0, null)
    }
  }

  return rows
}

function escapeAttrSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, '\\$&')
}

export function mountPanelApp(rootDoc?: Document, orcaApi?: OrcaFrameApi): PanelAppHandle {
  const doc = rootDoc ?? document
  const win = (doc.defaultView ??
    (typeof window !== 'undefined' ? window : undefined)) as (Window & typeof globalThis) | undefined
  const bridge = orcaApi ?? (typeof orca !== 'undefined' ? orca : undefined)

  const appRoot = doc.getElementById('app')
  const toastStack = doc.getElementById('toast-stack')

  let disposed = false
  let panelState: PanelViewState | null = null
  let activeTab: TabId = 'overview'
  let locale: Locale = resolveLocale(
    bridge && typeof bridge.locale === 'string' && bridge.locale
      ? bridge.locale
      : doc.documentElement?.lang
        ? doc.documentElement.lang
        : typeof navigator !== 'undefined'
          ? navigator.language
          : 'en'
  )

  const detectInitialColorScheme = (): ColorScheme => {
    const root = doc.documentElement
    if (root) {
      if (root.classList.contains('light') || root.dataset?.colorScheme === 'light') {
        return 'light'
      }
      if (root.classList.contains('dark') || root.dataset?.colorScheme === 'dark') {
        return 'dark'
      }
    }
    if (win && typeof win.matchMedia === 'function') {
      return win.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    }
    return 'dark'
  }

  let colorScheme: ColorScheme = detectInitialColorScheme()

  // Board state
  let boardSearch = ''
  let boardChannel = 'all'
  let boardMember = 'all'
  let boardFollow = true
  let highlightedSeq: number | null = null
  let highlightTimer: ReturnType<typeof setTimeout> | null = null
  const lastSeenSeqBySwarm = new Map<string, number>()
  let boardUnreadAnchorSeq: number | null = null

  // Members state
  let showKilled = false
  let selectedMemberName: string | null = null

  // Header / menu / prompt / autoSend sync state
  let presetMenuOpen = false
  let promptText = ''
  let userOverrodeAutoSend = false
  let userAutoSendValue = false
  let lastKnownSettingAutoSend: boolean | undefined = undefined
  let refreshing = false
  let sendingPrompt = false
  const busyKeys = new Set<string>()

  // Drawer state with monotonic request token + swarmId fencing
  let drawerRequestCounter = 0
  const drawer: DrawerState = {
    open: false,
    swarmId: null,
    requestToken: 0,
    mode: 'transcript',
    memberName: '',
    loading: false,
    error: null,
    inspection: null,
    diff: null
  }

  // Sub-view controllers & monotonic mount generations
  let overviewGeneration = 0
  let overviewController: OverviewViewController | null = null
  let overviewMount: HTMLElement | null = null
  let overviewMountedLocale: Locale | null = null
  let overviewMountedSwarmId: string | null = null

  let graphGeneration = 0
  let graphController: GraphViewController | null = null
  let graphMount: HTMLElement | null = null
  let graphMountedLocale: Locale | null = null
  let graphMountedSwarmId: string | null = null

  // Preserved DOM refs
  let headerEl: HTMLElement | null = null
  let attentionEl: HTMLElement | null = null
  let tabsEl: HTMLElement | null = null
  let mainEl: HTMLElement | null = null
  let promptBarEl: HTMLElement | null = null
  let promptInputEl: HTMLTextAreaElement | null = null
  let promptSendBtnEl: HTMLButtonElement | null = null
  let promptAutoCheckboxEl: HTMLInputElement | null = null
  let promptAutoLabelSpanEl: HTMLElement | null = null
  let promptHintEl: HTMLElement | null = null
  let drawerBackdropEl: HTMLElement | null = null
  let boardPanelEl: HTMLElement | null = null
  let boardFeedEl: HTMLElement | null = null
  let boardLatestBtnEl: HTMLButtonElement | null = null
  let membersPanelEl: HTMLElement | null = null
  let overviewPanelEl: HTMLElement | null = null
  let graphPanelEl: HTMLElement | null = null
  let emptyStateEl: HTMLElement | null = null

  const disposables: Array<{ dispose(): void }> = []
  const toastTimers = new Set<ReturnType<typeof setTimeout>>()

  function scheduleTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (disposed) return
      fn()
    }, ms)
  }

  function scheduleFrame(fn: () => void): void {
    if (win && typeof win.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(() => {
        if (!disposed) fn()
      })
    } else {
      const tId = setTimeout(() => {
        toastTimers.delete(tId)
        if (!disposed) fn()
      }, 0)
      toastTimers.add(tId)
    }
  }

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  function withLocale<T extends Record<string, unknown>>(payload: T): T & { locale: Locale } {
    return { ...payload, locale }
  }

  function getEffectiveAutoSend(): boolean {
    if (userOverrodeAutoSend) return userAutoSendValue
    return Boolean(panelState?.settings?.autoSendCoordinatorPrompts)
  }

  function syncSettingsAutoSend(nextSettings: PanelViewState['settings'] | undefined): void {
    const nextVal = Boolean(nextSettings?.autoSendCoordinatorPrompts)
    if (lastKnownSettingAutoSend !== undefined && nextVal !== lastKnownSettingAutoSend) {
      // External plugin setting changed while panel is open: resync unless overridden to the same state
      if (!userOverrodeAutoSend || userAutoSendValue === nextVal) {
        userOverrodeAutoSend = false
        userAutoSendValue = nextVal
      }
    } else if (!userOverrodeAutoSend) {
      userAutoSendValue = nextVal
    }
    lastKnownSettingAutoSend = nextVal
  }

  function applyColorScheme(scheme: ColorScheme): void {
    if (disposed) return
    colorScheme = scheme
    const root = doc.documentElement
    if (root) {
      if (root.dataset) root.dataset.colorScheme = scheme
      root.classList.toggle('light', scheme === 'light')
      root.classList.toggle('dark', scheme === 'dark')
    }
    if (overviewController && panelState?.snapshot) {
      try {
        overviewController.update(panelState.snapshot, colorScheme)
      } catch {
        // Narrator frame handles its own fallback.
      }
    }
  }

  function applyLocale(next: Locale): void {
    if (disposed) return
    locale = next
    if (doc.documentElement) {
      doc.documentElement.lang = next
    }
    destroySubControllers()
    renderAll()
    // Refresh worker-side localized attention/messages when connected
    if (bridge) {
      void fetchState(false)
    }
  }

  function getEffectiveAttentionItems(snapshot: SwarmSnapshotView | null): SystemAttentionItem[] {
    if (!snapshot) return []
    const items: SystemAttentionItem[] = snapshot.attention.map((item) => {
      if (locale !== 'ru') return item
      let title = item.title
      let detail = item.detail
      if (!CYRILLIC_RE.test(title)) {
        if (item.kind === 'quota_exhausted') {
          title = t('ru', 'attention.quota', { member: item.memberName ?? 'worker' })
        } else if (item.kind === 'stall') {
          title = t('ru', 'attention.stall')
        } else if (item.kind === 'file_collision') {
          title = t('ru', 'attention.collision', { file: item.filePath ?? '' })
        } else if (item.kind === 'unmerged_worktree') {
          title = t('ru', 'attention.unmerged', { member: item.memberName ?? 'worker' })
        } else if (item.kind === 'worker_error') {
          title = `${t('ru', 'members.status.error')}: ${item.memberName ?? 'worker'}`
        }
      }
      if (detail && !CYRILLIC_RE.test(detail) && item.kind === 'unmerged_worktree') {
        detail = detail
          .replace(/\b(\d+)\s+ahead\b/gi, '+$1 комм.')
          .replace(/\b(\d+)\s+dirty\b/gi, '$1 измен.')
          .replace(/\b(\d+)\s+untracked\b/gi, '$1 новых')
          .replace(/\bclean\b/gi, 'чисто')
      }
      return { ...item, title, detail }
    })

    const seenKeys = new Set<string>(
      items.map((i) => `${i.kind}:${i.memberName ?? ''}:${i.filePath ?? ''}`)
    )

    const audit = snapshot.worktreeAudit
    if (audit) {
      for (const col of audit.collisions) {
        const key = `file_collision::${col.filePath}`
        const memberKey = `file_collision:${col.members[0] ?? ''}:${col.filePath}`
        if (!seenKeys.has(key) && !seenKeys.has(memberKey)) {
          seenKeys.add(key)
          items.push({
            id: `wt-col-${col.filePath}`,
            kind: 'file_collision',
            severity: 'danger',
            title: t(locale, 'attention.collision', { file: col.filePath }),
            detail: col.members.join(', '),
            memberName: col.members[0] ?? null,
            filePath: col.filePath,
            suggestedAction: 'open_diff'
          })
        }
      }

      for (const memberName of audit.unmergedMembers) {
        const hasExisting = items.some(
          (i) => i.kind === 'unmerged_worktree' && i.memberName === memberName
        )
        if (!hasExisting) {
          const wt = audit.worktrees.find((w) => w.memberName === memberName)
          const parts: string[] = []
          if (wt?.branch) parts.push(wt.branch)
          if (wt && wt.aheadCount > 0) {
            parts.push(t(locale, 'members.worktree.ahead', { count: wt.aheadCount }))
          }
          if (wt && wt.dirtyCount > 0) {
            parts.push(t(locale, 'members.worktree.dirty', { count: wt.dirtyCount }))
          }
          if (wt && wt.untrackedCount > 0) {
            parts.push(t(locale, 'members.worktree.untracked', { count: wt.untrackedCount }))
          }
          items.push({
            id: `wt-unmerged-${memberName}`,
            kind: 'unmerged_worktree',
            severity: 'warning',
            title: t(locale, 'attention.unmerged', { member: memberName }),
            detail: parts.join(' · ') || (wt?.worktreePath ?? ''),
            memberName,
            suggestedAction: 'merge_worktree'
          })
        }
      }
    }

    return items
  }

  function getUnreadBoardCount(snapshot: SwarmSnapshotView | null): number {
    if (!snapshot) return 0
    const lastSeen = lastSeenSeqBySwarm.get(snapshot.id)
    if (lastSeen === undefined) return 0
    return Math.max(0, snapshot.headSeq - lastSeen)
  }

  function markBoardRead(snapshot: SwarmSnapshotView | null): void {
    if (!snapshot) return
    const prev = lastSeenSeqBySwarm.get(snapshot.id) ?? 0
    if (snapshot.headSeq > prev) {
      lastSeenSeqBySwarm.set(snapshot.id, snapshot.headSeq)
    }
  }

  function showToast(toast: SwarmToastEvent): void {
    if (disposed || !toastStack) return
    const card = el('div', `toast ${toast.tone}`)
    const textWrap = el('div')
    const titleEl = el('strong', undefined, toast.title)
    textWrap.append(titleEl)
    if (toast.body) {
      const bodyEl = el('div', undefined, toast.body)
      bodyEl.style.color = 'var(--muted-fg)'
      bodyEl.style.marginTop = '2px'
      textWrap.append(bodyEl)
    }
    const closeBtn = el('button', 'btn btn-xs btn-ghost', '×')
    closeBtn.type = 'button'
    closeBtn.setAttribute('aria-label', t(locale, 'drawer.close'))

    const duration =
      typeof toast.durationMs === 'number' && toast.durationMs > 0 ? toast.durationMs : 4200
    const timerId = scheduleTimeout(() => {
      toastTimers.delete(timerId)
      card.remove()
    }, duration)
    toastTimers.add(timerId)

    closeBtn.addEventListener('click', () => {
      clearTimeout(timerId)
      toastTimers.delete(timerId)
      card.remove()
    })

    card.append(textWrap, closeBtn)
    toastStack.append(card)
  }

  function prefillCoordinatorPrompt(text: string): void {
    promptText = text
    if (promptInputEl) {
      promptInputEl.value = text
      promptInputEl.focus()
      if (typeof promptInputEl.setSelectionRange === 'function') {
        promptInputEl.setSelectionRange(text.length, text.length)
      }
    }
    updatePromptBarControls()
  }

  async function runWithBusy(key: string, fn: () => Promise<void>): Promise<void> {
    if (disposed || busyKeys.has(key)) return
    busyKeys.add(key)
    renderHeader()
    renderAttentionStrip()
    renderMembersTab()
    try {
      await fn()
    } finally {
      busyKeys.delete(key)
      if (!disposed) {
        renderHeader()
        renderAttentionStrip()
        renderMembersTab()
      }
    }
  }

  // --- RPC Calls ---

  async function fetchState(force = false): Promise<void> {
    if (!bridge || disposed) return
    refreshing = true
    renderHeader()
    try {
      const next = await bridge.plugin.request(
        'swarm.getState',
        withLocale({
          force,
          scope: panelState?.scope,
          swarmId: panelState?.selectedSwarmId ?? undefined
        })
      )
      if (!disposed) {
        applyPanelState(next)
      }
    } catch (err) {
      if (!disposed) {
        showToast({
          tone: 'danger',
          title: panelText(locale, 'error.loadStateTitle'),
          body: localizeErrorObject(locale, err, 'error.loadStateBody')
        })
      }
    } finally {
      refreshing = false
      if (!disposed) renderHeader()
    }
  }

  async function setScope(scope: SwarmScope): Promise<void> {
    if (!bridge || disposed) return
    if (panelState?.scope === scope) return
    await runWithBusy(`scope:${scope}`, async () => {
      try {
        const next = await bridge.plugin.request('swarm.setScope', withLocale({ scope }))
        if (!disposed) applyPanelState(next)
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: panelText(locale, 'error.scopeSwitchTitle'),
            body: localizeErrorObject(locale, err, 'error.scopeSwitchBody')
          })
        }
      }
    })
  }

  async function selectSwarm(swarmId: string | null): Promise<void> {
    if (!bridge || disposed) return
    const currentId = panelState?.snapshot?.id ?? panelState?.selectedSwarmId ?? null
    if (swarmId !== currentId) {
      destroySubControllers()
      closeDrawer()
    }
    await runWithBusy('selectSwarm', async () => {
      try {
        const next = await bridge.plugin.request('swarm.selectSwarm', withLocale({ swarmId }))
        if (disposed) return
        boardChannel = 'all'
        boardMember = 'all'
        boardFollow = true
        highlightedSeq = null
        selectedMemberName = null
        closeDrawer()
        applyPanelState(next)
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: panelText(locale, 'error.selectSwarmTitle'),
            body: localizeErrorObject(locale, err, 'error.selectSwarmBody')
          })
        }
      }
    })
  }

  async function launchPreset(presetId: PresetId): Promise<void> {
    if (!bridge || disposed) return
    presetMenuOpen = false
    renderHeader()
    await runWithBusy(`preset:${presetId}`, async () => {
      try {
        const res = await bridge.plugin.request('swarm.launchPreset', { presetId, locale })
        if (disposed) return
        const body = res.ok
          ? locale === 'ru' && !CYRILLIC_RE.test(res.message)
            ? t('ru', 'worker.presetLaunched', { preset: t('ru', `preset.${presetId}.title`) })
            : res.message
          : localizeRpcText(locale, {
              code: (res as { error?: string }).error,
              message: res.message,
              fallbackKey: 'error.requestFailed',
              params: { preset: presetId }
            })
        showToast({
          tone: res.ok ? 'success' : 'warning',
          title: t(locale, `preset.${presetId}.title`),
          body
        })
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: t(locale, 'header.launchPreset'),
            body: localizeErrorObject(locale, err, 'error.requestFailed')
          })
        }
      }
    })
  }

  async function launchCodexReview(): Promise<void> {
    if (!bridge || disposed) return
    await runWithBusy('codexReview', async () => {
      try {
        const snapshot = panelState?.snapshot
        const changedFiles = snapshot?.worktreeAudit?.worktrees.flatMap((w) => w.changedFiles) ?? []
        const uniqueFiles = Array.from(new Set(changedFiles)).slice(0, 40)
        const res = await bridge.plugin.request('swarm.launchCodexReview', {
          swarmId: snapshot?.id,
          changedFiles: uniqueFiles.length > 0 ? uniqueFiles : undefined,
          model: panelState?.settings?.codexReviewModel,
          effort: panelState?.settings?.codexReviewEffort,
          locale
        })
        if (disposed) return
        const body = res.ok
          ? locale === 'ru' && !CYRILLIC_RE.test(res.message)
            ? t('ru', 'worker.codexLaunched', { model: res.model, effort: res.effort })
            : res.message
          : localizeRpcText(locale, {
              code: (res as { error?: string }).error,
              message: res.message,
              fallbackKey: 'error.requestFailed',
              params: { model: res.model, effort: res.effort }
            })
        showToast({
          tone: res.ok ? 'success' : 'warning',
          title: t(locale, 'header.codexReview'),
          body
        })
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: t(locale, 'header.codexReview'),
            body: localizeErrorObject(locale, err, 'error.requestFailed')
          })
        }
      }
    })
  }

  async function sendCoordinatorPrompt(
    promptOverride?: string,
    autoSendOverride?: boolean
  ): Promise<void> {
    if (!bridge || disposed) return
    const text = (promptOverride ?? promptText).trim()
    if (!text || sendingPrompt) return

    sendingPrompt = true
    updatePromptBarControls()
    try {
      const res = await bridge.plugin.request(
        'swarm.sendCoordinatorPrompt',
        withLocale({
          swarmId: panelState?.snapshot?.id,
          prompt: text,
          autoSend: autoSendOverride ?? getEffectiveAutoSend()
        })
      )
      if (disposed) return
      if (res.ok && promptOverride === undefined) {
        promptText = ''
        if (promptInputEl) promptInputEl.value = ''
      }
      const body = res.ok
        ? locale === 'ru' && !CYRILLIC_RE.test(res.message)
          ? res.sent
            ? t('ru', 'worker.promptSent')
            : t('ru', 'worker.promptPasted')
          : res.message
        : localizeRpcText(locale, {
            code: (res as { error?: string; status?: string }).error ?? (res as { status?: string }).status,
            message: res.message,
            fallbackKey: 'error.requestFailed'
          })
      showToast({
        tone: res.ok ? 'success' : 'warning',
        title: res.sent ? t(locale, 'prompt.send') : t(locale, 'prompt.paste'),
        body
      })
    } catch (err) {
      if (!disposed) {
        showToast({
          tone: 'danger',
          title: t(locale, 'prompt.send'),
          body: localizeErrorObject(locale, err, 'error.requestFailed')
        })
      }
    } finally {
      sendingPrompt = false
      if (!disposed) updatePromptBarControls()
    }
  }

  async function openWorkerTerminal(member: SwarmMemberView): Promise<void> {
    if (!bridge || disposed) return
    if (member.status === 'working' || member.phase === 'RUNNING') {
      showToast({
        tone: 'warning',
        title: member.name,
        body: t(locale, 'members.action.terminalWorkingHint')
      })
      return
    }
    const targetSwarmId = panelState?.snapshot?.id
    await runWithBusy(`term:${member.name}`, async () => {
      try {
        const res = await bridge.plugin.request(
          'swarm.openWorkerTerminal',
          withLocale({
            swarmId: targetSwarmId,
            memberName: member.name
          })
        )
        if (disposed) return
        const body = res.ok
          ? locale === 'ru' && !CYRILLIC_RE.test(res.message)
            ? `${t('ru', 'members.action.terminal')}: @${member.name}`
            : res.message
          : localizeRpcText(locale, {
              code: res.refusedReason,
              message: res.message,
              fallbackKey: 'error.requestFailed',
              params: { member: member.name }
            })
        showToast({
          tone: res.ok ? 'success' : 'warning',
          title: `${member.name} · ${t(locale, 'members.action.terminal')}`,
          body
        })
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: member.name,
            body: localizeErrorObject(locale, err, 'error.requestFailed', { member: member.name })
          })
        }
      }
    })
  }

  async function openWorktreeTerminal(memberName: string): Promise<void> {
    if (!bridge || disposed) return
    const targetSwarmId = panelState?.snapshot?.id
    await runWithBusy(`wtTerm:${memberName}`, async () => {
      try {
        const res = await bridge.plugin.request(
          'swarm.worktreeTerminal',
          withLocale({
            swarmId: targetSwarmId,
            memberName
          })
        )
        if (disposed) return
        const body = res.ok
          ? locale === 'ru' && !CYRILLIC_RE.test(res.message)
            ? t('ru', 'worker.wtTerminalOpened', { member: memberName })
            : res.message
          : localizeRpcText(locale, {
              code: (res as { error?: string }).error,
              message: res.message,
              fallbackKey: 'error.requestFailed',
              params: { member: memberName }
            })
        showToast({
          tone: res.ok ? 'success' : 'warning',
          title: `${memberName} · ${t(locale, 'members.action.wtTerminal')}`,
          body
        })
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: memberName,
            body: localizeErrorObject(locale, err, 'error.requestFailed', { member: memberName })
          })
        }
      }
    })
  }

  async function landWorktree(memberName: string, mode: 'merge' | 'cherry-pick'): Promise<void> {
    if (!bridge || disposed) return
    const targetSwarmId = panelState?.snapshot?.id
    await runWithBusy(`land:${mode}:${memberName}`, async () => {
      try {
        const res = await bridge.plugin.request(
          'swarm.worktreeLand',
          withLocale({
            swarmId: targetSwarmId,
            memberName,
            mode
          })
        )
        if (disposed) return
        const body = res.ok
          ? locale === 'ru' && !CYRILLIC_RE.test(res.summary)
            ? `${panelText('ru', 'toast.landSuccessTitle', { member: memberName })} (${res.commitsLanded})`
            : res.summary
          : localizeRpcText(locale, {
              code: res.error,
              message: res.summary || res.error,
              fallbackKey: 'error.requestFailed',
              params: { member: memberName }
            })
        showToast({
          tone: res.ok ? 'success' : 'danger',
          title: `${memberName} · ${mode === 'merge' ? t(locale, 'members.action.merge') : t(locale, 'members.action.cherryPick')}`,
          body
        })
        if (res.ok) {
          await fetchState(true)
        }
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: memberName,
            body: localizeErrorObject(locale, err, 'error.requestFailed', { member: memberName })
          })
        }
      }
    })
  }

  async function promoteWorktree(memberName: string): Promise<void> {
    if (!bridge || disposed) return
    const targetSwarmId = panelState?.snapshot?.id
    await runWithBusy(`promote:${memberName}`, async () => {
      try {
        const res = await bridge.plugin.request(
          'swarm.worktreePromote',
          withLocale({
            swarmId: targetSwarmId,
            memberName,
            open: true
          })
        )
        if (disposed) return
        const body = res.ok
          ? locale === 'ru' && !CYRILLIC_RE.test(res.message)
            ? t('ru', 'worker.worktreePromoted', { member: memberName })
            : res.message
          : localizeRpcText(locale, {
              code: res.error,
              message: res.message || res.error,
              fallbackKey: 'error.requestFailed',
              params: { member: memberName, branch: res.branch ?? undefined }
            })
        showToast({
          tone: res.ok ? 'success' : 'warning',
          title: `${memberName} · ${t(locale, 'members.action.promote')}`,
          body
        })
      } catch (err) {
        if (!disposed) {
          showToast({
            tone: 'danger',
            title: memberName,
            body: localizeErrorObject(locale, err, 'error.requestFailed', { member: memberName })
          })
        }
      }
    })
  }

  async function openFileInOrca(filePath: string, memberName?: string): Promise<void> {
    if (!bridge || disposed) return
    const targetSwarmId = panelState?.snapshot?.id
    try {
      const res = await bridge.plugin.request(
        'swarm.openFile',
        withLocale({
          path: filePath,
          workspaceId: panelState?.workspaceId ?? undefined,
          swarmId: targetSwarmId,
          memberName
        })
      )
      if (disposed) return
      if (!res.ok) {
        const body = localizeRpcText(locale, {
          code: res.error,
          message: res.message || res.error,
          fallbackKey: 'error.requestFailed',
          params: { member: memberName, path: filePath }
        })
        showToast({ tone: 'warning', title: filePath, body })
        if (
          res.error === 'member_worktree_not_promoted' &&
          memberName &&
          panelState?.snapshot?.id === targetSwarmId &&
          !(drawer.open && drawer.memberName === memberName && drawer.mode === 'diff')
        ) {
          void openInspectorDrawer(memberName, 'diff')
        }
      }
    } catch (err) {
      if (!disposed) {
        showToast({
          tone: 'danger',
          title: filePath,
          body: localizeErrorObject(locale, err, 'error.requestFailed', {
            member: memberName,
            path: filePath
          })
        })
      }
    }
  }

  async function openInspectorDrawer(memberName: string, mode: DrawerMode): Promise<void> {
    if (disposed) return
    const targetSwarmId = panelState?.snapshot?.id ?? null
    if (!targetSwarmId) return

    const token = ++drawerRequestCounter
    drawer.open = true
    drawer.swarmId = targetSwarmId
    drawer.requestToken = token
    drawer.mode = mode
    drawer.memberName = memberName
    drawer.loading = true
    drawer.error = null
    if (mode === 'transcript') {
      drawer.inspection = null
    } else {
      drawer.diff = null
    }
    renderDrawer()

    if (!bridge) {
      drawer.loading = false
      renderDrawer()
      return
    }

    const isCurrentRequest = (): boolean =>
      !disposed &&
      drawer.open &&
      drawer.requestToken === token &&
      drawer.swarmId === targetSwarmId &&
      drawer.memberName === memberName &&
      drawer.mode === mode &&
      panelState?.snapshot?.id === targetSwarmId

    try {
      if (mode === 'transcript') {
        const result = await bridge.plugin.request(
          'swarm.inspectMember',
          withLocale({
            swarmId: targetSwarmId,
            memberName,
            maxSteps: 60
          })
        )
        if (!isCurrentRequest()) return
        if (result.swarmId && result.swarmId !== targetSwarmId) return
        if (result.memberName && result.memberName !== memberName) return
        drawer.inspection = result
      } else {
        const result = await bridge.plugin.request(
          'swarm.worktreeDiff',
          withLocale({
            swarmId: targetSwarmId,
            memberName,
            maxChars: 32000
          })
        )
        if (!isCurrentRequest()) return
        if (result.memberName && result.memberName !== memberName) return
        drawer.diff = result
      }
    } catch (err) {
      if (!isCurrentRequest()) return
      drawer.error = localizeErrorObject(
        locale,
        err,
        mode === 'transcript' ? 'error.inspectFailed' : 'error.diffFailed',
        { member: memberName }
      )
    } finally {
      if (isCurrentRequest()) {
        drawer.loading = false
        renderDrawer()
      }
    }
  }

  function closeDrawer(): void {
    drawerRequestCounter += 1
    const wasOpen = drawer.open
    drawer.open = false
    drawer.swarmId = null
    drawer.loading = false
    drawer.error = null
    drawer.inspection = null
    drawer.diff = null
    if (wasOpen) {
      renderDrawer()
    } else if (drawerBackdropEl) {
      drawerBackdropEl.hidden = true
      drawerBackdropEl.replaceChildren()
    }
  }

  // --- Navigation helpers ---

  function switchTab(next: TabId, focusTabButton = false): void {
    if (disposed) return
    if (activeTab === next && !focusTabButton) return

    const prevTab = activeTab
    if (prevTab === 'graph' && next !== 'graph') {
      graphController?.pause()
    }
    if (prevTab === 'overview' && next !== 'overview') {
      overviewController?.setActive(false)
    }

    activeTab = next
    if (next === 'overview') {
      overviewController?.setActive(true)
    }

    if (next === 'board' && panelState?.snapshot) {
      const prevSeen = lastSeenSeqBySwarm.get(panelState.snapshot.id)
      if (prevSeen !== undefined && prevSeen > 0 && panelState.snapshot.headSeq > prevSeen) {
        boardUnreadAnchorSeq = prevSeen
      } else {
        boardUnreadAnchorSeq = null
      }
      if (boardFollow) {
        markBoardRead(panelState.snapshot)
      }
    } else {
      boardUnreadAnchorSeq = null
    }
    renderTabs()
    syncVisibleTabPanel()
    if (next === 'board') {
      renderBoardTab()
      if (boardFollow) scrollBoardToBottom(false)
    } else if (next === 'members') {
      renderMembersTab()
    } else if (next === 'overview') {
      syncOverviewView()
    } else if (next === 'graph') {
      syncGraphView()
    }
    if (focusTabButton && tabsEl) {
      const btn = tabsEl.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)
      btn?.focus()
    }
  }

  function jumpToBoardSeq(seq: number): void {
    if (disposed || !panelState?.snapshot) return
    const exists = panelState.snapshot.posts.some((p) => p.seq === seq)
    if (!exists) {
      showToast({ tone: 'info', title: `#${seq}`, body: t(locale, 'board.empty') })
      return
    }

    const targetPost = panelState.snapshot.posts.find((p) => p.seq === seq)
    if (targetPost) {
      if (boardChannel !== 'all' && targetPost.channel !== boardChannel) boardChannel = 'all'
      if (boardMember !== 'all' && targetPost.agent !== boardMember) boardMember = 'all'
      if (boardSearch.trim()) boardSearch = ''
    }

    boardFollow = false
    highlightedSeq = seq
    if (highlightTimer !== null) clearTimeout(highlightTimer)
    highlightTimer = scheduleTimeout(() => {
      highlightTimer = null
      highlightedSeq = null
      const oldEl = boardFeedEl?.querySelector('.board-post.is-highlighted')
      oldEl?.classList.remove('is-highlighted')
    }, 2400)

    switchTab('board')
    renderBoardTab()

    scheduleFrame(() => {
      const targetEl = boardFeedEl?.querySelector<HTMLElement>(`.board-post[data-seq="${seq}"]`)
      if (targetEl && typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    })
  }

  function focusMemberInTree(memberName: string, openTranscript = false): void {
    if (disposed) return
    selectedMemberName = memberName
    const target = panelState?.snapshot?.members.find((m) => m.name === memberName)
    if (target && (target.killed || target.status === 'killed')) {
      showKilled = true
    }
    switchTab('members')
    renderMembersTab()
    scheduleFrame(() => {
      const card = membersPanelEl?.querySelector<HTMLElement>(
        `[data-member="${escapeAttrSelector(memberName)}"]`
      )
      if (card && typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    })
    if (openTranscript) {
      void openInspectorDrawer(memberName, 'transcript')
    }
  }

  function scrollBoardToBottom(smooth = true): void {
    if (!boardFeedEl) return
    if (typeof boardFeedEl.scrollTo === 'function') {
      boardFeedEl.scrollTo({
        top: boardFeedEl.scrollHeight,
        behavior: smooth ? 'smooth' : 'auto'
      })
    } else {
      boardFeedEl.scrollTop = boardFeedEl.scrollHeight
    }
  }

  // --- Sub-view Mount/Update ---

  function destroySubControllers(): void {
    overviewGeneration += 1
    graphGeneration += 1
    if (overviewController) {
      try {
        overviewController.destroy()
      } catch {
        // ignore
      }
      overviewController = null
      overviewMountedLocale = null
      overviewMountedSwarmId = null
    }
    if (overviewMount) {
      overviewMount.replaceChildren()
    }
    if (graphController) {
      try {
        graphController.destroy()
      } catch {
        // ignore
      }
      graphController = null
      graphMountedLocale = null
      graphMountedSwarmId = null
    }
    if (graphMount) {
      graphMount.replaceChildren()
    }
  }

  function handleOverviewAction(action: { type: string; target: string }): void {
    if (disposed || !action || typeof action.type !== 'string') return
    const kind = action.type.toLowerCase()
    const target = typeof action.target === 'string' ? action.target : ''

    if (
      kind === 'board_post' ||
      kind === 'seq' ||
      kind === 'post' ||
      kind === 'jump_seq' ||
      kind === 'board'
    ) {
      const seqNum = Number.parseInt(target.replace(/^#/, ''), 10)
      if (Number.isFinite(seqNum) && seqNum > 0) {
        jumpToBoardSeq(seqNum)
      } else {
        switchTab('board')
      }
      return
    }
    if (kind === 'diff' || kind === 'worktree') {
      if (target) void openInspectorDrawer(target, 'diff')
      return
    }
    if (
      kind === 'open_conv' ||
      kind === 'member' ||
      kind === 'inspect' ||
      kind === 'select_member' ||
      kind === 'open_member'
    ) {
      if (target) focusMemberInTree(target, true)
      return
    }
    if (kind === 'channel') {
      boardChannel = target || 'all'
      switchTab('board')
      renderBoardTab()
      return
    }
    if (kind === 'file') {
      if (target) void openFileInOrca(target)
      return
    }
    if (kind === 'url') {
      try {
        const parsed = new URL(target)
        if (parsed.protocol === 'https:' && bridge?.shell?.openExternal) {
          void bridge.shell.openExternal(parsed.toString())
        }
      } catch {
        // Ignore malformed URLs defensively.
      }
      return
    }
    if (kind === 'prompt' || kind === 'switch_model' || kind === 'nudge') {
      if (target) prefillCoordinatorPrompt(target)
    }
  }

  function handleOverviewFeedback(text: string): void {
    if (disposed) return
    const trimmed = text.trim()
    if (!trimmed) return
    const formatted = /^@narrator\b/i.test(trimmed) ? trimmed : `@narrator user feedback: ${trimmed}`
    void sendCoordinatorPrompt(formatted)
  }

  function syncOverviewView(): void {
    if (!overviewMount || disposed) return
    const snapshot = panelState?.snapshot ?? null
    if (!snapshot) {
      if (overviewController) {
        overviewController.destroy()
        overviewController = null
      }
      overviewMount.replaceChildren()
      return
    }

    const needsRemount =
      !overviewController ||
      overviewMountedLocale !== locale ||
      overviewMountedSwarmId !== snapshot.id

    if (needsRemount || !overviewController) {
      if (overviewController) {
        try {
          overviewController.destroy()
        } catch {
          // ignore
        }
        overviewController = null
      }
      overviewMount.replaceChildren()
      const boundSwarmId = snapshot.id
      const boundGen = ++overviewGeneration
      const isBoundActive = (): boolean =>
        !disposed &&
        activeTab === 'overview' &&
        boundGen === overviewGeneration &&
        panelState?.snapshot?.id === boundSwarmId

      overviewController = renderOverviewView(overviewMount, snapshot, {
        locale,
        colorScheme,
        isActive: isBoundActive,
        onAction: (act) => {
          if (!isBoundActive()) return
          handleOverviewAction(act)
        },
        onFeedback: (txt) => {
          if (!isBoundActive()) return
          handleOverviewFeedback(txt)
        }
      })
      overviewController.setActive(activeTab === 'overview')
      overviewMountedLocale = locale
      overviewMountedSwarmId = snapshot.id
    } else {
      overviewController.setActive(activeTab === 'overview')
      overviewController.update(snapshot, colorScheme)
    }
  }

  function syncGraphView(): void {
    if (!graphMount || disposed) return
    const snapshot = panelState?.snapshot ?? null
    if (!snapshot) {
      if (graphController) {
        graphController.destroy()
        graphController = null
      }
      graphMount.replaceChildren()
      return
    }

    const needsRemount =
      !graphController ||
      graphMountedLocale !== locale ||
      graphMountedSwarmId !== snapshot.id

    if (needsRemount || !graphController) {
      if (graphController) {
        try {
          graphController.destroy()
        } catch {
          // ignore
        }
        graphController = null
      }
      graphMount.replaceChildren()
      const boundSwarmId = snapshot.id
      const boundGen = ++graphGeneration
      const isBoundGraphActive = (): boolean =>
        !disposed &&
        activeTab === 'graph' &&
        boundGen === graphGeneration &&
        panelState?.snapshot?.id === boundSwarmId

      graphController = renderGraphView(graphMount, snapshot, {
        locale,
        onSelectMember: (name: string) => {
          if (!isBoundGraphActive()) return
          focusMemberInTree(name, true)
        },
        onJumpSeq: (seq: number) => {
          if (!isBoundGraphActive()) return
          jumpToBoardSeq(seq)
        }
      })
      graphMountedLocale = locale
      graphMountedSwarmId = snapshot.id
    } else {
      graphController.update(snapshot)
      if (activeTab !== 'graph') {
        graphController.pause()
      }
    }
  }

  // --- Rendering ---

  function ensureShell(): void {
    if (!appRoot || headerEl) return
    appRoot.replaceChildren()
    if (appRoot.dataset) appRoot.dataset.ready = 'true'

    headerEl = el('header', 'swarm-header')
    attentionEl = el('section', 'attention-strip')
    attentionEl.setAttribute('aria-label', t(locale, 'attention.title'))
    attentionEl.hidden = true

    tabsEl = el('div', 'swarm-tabs')
    tabsEl.setAttribute('role', 'tablist')

    mainEl = el('main', 'swarm-main')

    overviewPanelEl = el('section', 'tab-panel')
    overviewPanelEl.id = 'panel-overview'
    overviewPanelEl.setAttribute('role', 'tabpanel')
    overviewPanelEl.setAttribute('aria-labelledby', 'tab-overview')
    overviewMount = el('div', 'viz-mount')
    overviewPanelEl.append(overviewMount)

    boardPanelEl = el('section', 'tab-panel')
    boardPanelEl.id = 'panel-board'
    boardPanelEl.setAttribute('role', 'tabpanel')
    boardPanelEl.setAttribute('aria-labelledby', 'tab-board')

    membersPanelEl = el('section', 'tab-panel')
    membersPanelEl.id = 'panel-members'
    membersPanelEl.setAttribute('role', 'tabpanel')
    membersPanelEl.setAttribute('aria-labelledby', 'tab-members')

    graphPanelEl = el('section', 'tab-panel')
    graphPanelEl.id = 'panel-graph'
    graphPanelEl.setAttribute('role', 'tabpanel')
    graphPanelEl.setAttribute('aria-labelledby', 'tab-graph')
    graphMount = el('div', 'viz-mount')
    graphPanelEl.append(graphMount)

    emptyStateEl = el('section', 'empty-state')
    emptyStateEl.hidden = true

    mainEl.append(overviewPanelEl, boardPanelEl, membersPanelEl, graphPanelEl, emptyStateEl)

    promptBarEl = el('footer', 'prompt-bar')
    buildPromptBar(promptBarEl)

    drawerBackdropEl = el('div', 'drawer-backdrop')
    drawerBackdropEl.hidden = true
    drawerBackdropEl.addEventListener('click', (ev) => {
      if (ev.target === drawerBackdropEl) closeDrawer()
    })

    appRoot.append(headerEl, attentionEl, tabsEl, mainEl, promptBarEl, drawerBackdropEl)
  }

  function buildPromptBar(container: HTMLElement): void {
    container.replaceChildren()
    const row = el('div', 'prompt-bar-row')

    const textarea = el('textarea', 'prompt-input')
    textarea.rows = 1
    textarea.value = promptText
    textarea.placeholder = t(locale, 'prompt.placeholder')
    textarea.setAttribute('aria-label', t(locale, 'prompt.placeholder'))
    textarea.addEventListener('input', () => {
      promptText = textarea.value
      updatePromptBarControls()
    })
    textarea.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault()
        void sendCoordinatorPrompt()
      }
    })

    const sendBtn = el('button', 'btn btn-primary')
    sendBtn.type = 'button'
    sendBtn.addEventListener('click', () => {
      void sendCoordinatorPrompt()
    })

    row.append(textarea, sendBtn)

    const meta = el('div', 'prompt-meta')
    const autoLabel = el('label', 'follow-switch')
    const autoCheckbox = el('input')
    autoCheckbox.type = 'checkbox'
    autoCheckbox.className = 'prompt-autosend-checkbox'
    autoCheckbox.checked = getEffectiveAutoSend()
    autoCheckbox.addEventListener('change', () => {
      userOverrodeAutoSend = true
      userAutoSendValue = autoCheckbox.checked
      updatePromptBarControls()
    })
    const autoSpan = el('span', undefined, t(locale, 'prompt.autoSend'))
    autoLabel.append(autoCheckbox, autoSpan)

    const hint = el('span', undefined, panelText(locale, 'prompt.shortcutHint'))
    meta.append(autoLabel, hint)

    container.append(row, meta)
    promptInputEl = textarea
    promptSendBtnEl = sendBtn
    promptAutoCheckboxEl = autoCheckbox
    promptAutoLabelSpanEl = autoSpan
    promptHintEl = hint
    updatePromptBarControls()
  }

  function updatePromptBarControls(): void {
    const autoSend = getEffectiveAutoSend()
    if (promptAutoCheckboxEl) {
      promptAutoCheckboxEl.checked = autoSend
    }
    if (promptAutoLabelSpanEl) {
      promptAutoLabelSpanEl.textContent = t(locale, 'prompt.autoSend')
    }
    if (promptHintEl) {
      promptHintEl.textContent = panelText(locale, 'prompt.shortcutHint')
    }
    if (promptInputEl) {
      promptInputEl.placeholder = t(locale, 'prompt.placeholder')
      promptInputEl.setAttribute('aria-label', t(locale, 'prompt.placeholder'))
      promptInputEl.disabled = sendingPrompt
    }
    if (promptSendBtnEl) {
      promptSendBtnEl.textContent = autoSend ? t(locale, 'prompt.send') : t(locale, 'prompt.paste')
      promptSendBtnEl.disabled = sendingPrompt || promptText.trim().length === 0
    }
  }

  function renderHeader(): void {
    if (!headerEl) return
    headerEl.replaceChildren()
    if (attentionEl) {
      attentionEl.setAttribute('aria-label', t(locale, 'attention.title'))
    }

    const scope: SwarmScope = panelState?.scope ?? 'workspace'
    const swarms = panelState?.swarms ?? []
    const snapshot = panelState?.snapshot ?? null
    const counts = computeMemberCounts(snapshot, swarms, panelState?.selectedSwarmId ?? null)

    const topRow = el('div', 'header-row header-row-top')

    const scopeGroup = el('div', 'scope-toggle')
    scopeGroup.setAttribute('role', 'group')

    const wsBtn = el(
      'button',
      `scope-btn${scope === 'workspace' ? ' active' : ''}`,
      t(locale, 'header.scopeWorkspace')
    )
    wsBtn.type = 'button'
    wsBtn.setAttribute('aria-pressed', String(scope === 'workspace'))
    wsBtn.addEventListener('click', () => void setScope('workspace'))

    const globalBtn = el(
      'button',
      `scope-btn${scope === 'global' ? ' active' : ''}`,
      t(locale, 'header.scopeGlobal')
    )
    globalBtn.type = 'button'
    globalBtn.setAttribute('aria-pressed', String(scope === 'global'))
    globalBtn.addEventListener('click', () => void setScope('global'))

    scopeGroup.append(wsBtn, globalBtn)

    const counters = el('div', 'header-counters')
    if (snapshot || swarms.length > 0) {
      const wSuffix = locale === 'ru' ? 'Р' : 'W'
      const iSuffix = locale === 'ru' ? 'О' : 'I'
      const kSuffix = locale === 'ru' ? 'З' : 'K'
      const workingPill = el('span', 'stat-pill working', `${counts.working}${wSuffix}`)
      workingPill.title = t(locale, 'header.counts', {
        working: counts.working,
        waiting: counts.waiting,
        killed: counts.killed
      })
      const waitingPill = el('span', 'stat-pill waiting', `${counts.waiting}${iSuffix}`)
      waitingPill.title = workingPill.title
      const killedPill = el('span', 'stat-pill killed', `${counts.killed}${kSuffix}`)
      killedPill.title = workingPill.title
      const seqPill = el(
        'span',
        'stat-pill seq',
        t(locale, 'header.headSeq', { seq: counts.headSeq })
      )
      counters.append(workingPill, waitingPill, killedPill, seqPill)
    }

    const inlineActions = el('div', 'header-actions-inline')
    const localeBtn = el('button', 'btn btn-xs', t(locale, 'header.localeToggle'))
    localeBtn.type = 'button'
    localeBtn.dataset.action = 'toggle-locale'
    localeBtn.title =
      locale === 'en' ? panelText('en', 'header.switchToRu') : panelText('ru', 'header.switchToEn')
    localeBtn.addEventListener('click', () => applyLocale(locale === 'en' ? 'ru' : 'en'))

    const refreshBtn = el('button', 'btn btn-xs', refreshing ? '…' : t(locale, 'header.refresh'))
    refreshBtn.type = 'button'
    refreshBtn.dataset.action = 'refresh'
    refreshBtn.disabled = refreshing
    refreshBtn.addEventListener('click', () => void fetchState(true))

    inlineActions.append(localeBtn, refreshBtn)
    topRow.append(scopeGroup, counters, inlineActions)

    const bottomRow = el('div', 'header-row')

    const select = el('select', 'swarm-select')
    select.setAttribute('aria-label', t(locale, 'header.selectSwarm'))
    if (swarms.length === 0) {
      const opt = el('option', undefined, t(locale, 'header.noSwarms'))
      opt.value = ''
      select.append(opt)
      select.disabled = true
    } else {
      const selectedId = panelState?.selectedSwarmId ?? snapshot?.id ?? swarms[0].id
      const wSuffix = locale === 'ru' ? 'Р' : 'W'
      const iSuffix = locale === 'ru' ? 'О' : 'I'
      for (const sw of swarms) {
        const prefix = sw.active ? '● ' : '○ '
        const suffix = ` (#${sw.headSeq} · ${sw.memberCounts.working}${wSuffix}/${sw.memberCounts.waiting}${iSuffix})`
        const opt = el('option', undefined, `${prefix}${sw.title || sw.id}${suffix}`)
        opt.value = sw.id
        if (sw.id === selectedId) opt.selected = true
        select.append(opt)
      }
      select.addEventListener('change', () => {
        void selectSwarm(select.value || null)
      })
    }

    const presetWrap = el('div', 'dropdown')
    const presetBtn = el('button', 'btn btn-sm', `${t(locale, 'header.launchPreset')} ▾`)
    presetBtn.type = 'button'
    presetBtn.setAttribute('aria-haspopup', 'menu')
    presetBtn.setAttribute('aria-expanded', String(presetMenuOpen))
    presetBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      presetMenuOpen = !presetMenuOpen
      renderHeader()
    })
    presetWrap.append(presetBtn)

    if (presetMenuOpen) {
      const menu = el('div', 'dropdown-menu')
      menu.setAttribute('role', 'menu')
      menu.addEventListener('click', (ev) => ev.stopPropagation())
      for (const pid of PRESET_IDS) {
        const itemBtn = el('button', 'dropdown-item')
        itemBtn.type = 'button'
        itemBtn.setAttribute('role', 'menuitem')
        itemBtn.append(
          el('span', 'dropdown-item-title', t(locale, `preset.${pid}.title`)),
          el('span', 'dropdown-item-desc', t(locale, `preset.${pid}.desc`))
        )
        itemBtn.addEventListener('click', () => void launchPreset(pid))
        menu.append(itemBtn)
      }
      presetWrap.append(menu)
    }

    const codexBtn = el('button', 'btn btn-sm btn-primary', t(locale, 'header.codexReviewFull'))
    codexBtn.type = 'button'
    codexBtn.disabled = busyKeys.has('codexReview')
    codexBtn.addEventListener('click', () => void launchCodexReview())

    bottomRow.append(select, presetWrap, codexBtn)
    headerEl.append(topRow, bottomRow)
  }

  function renderAttentionStrip(): void {
    if (!attentionEl) return
    const snapshot = panelState?.snapshot ?? null
    const items = getEffectiveAttentionItems(snapshot)
    attentionEl.replaceChildren()

    if (items.length === 0) {
      attentionEl.hidden = true
      return
    }

    attentionEl.hidden = false
    for (const item of items) {
      const kindClass =
        item.kind === 'quota_exhausted'
          ? 'kind-quota'
          : item.kind === 'file_collision'
            ? 'kind-collision'
            : item.kind === 'unmerged_worktree'
              ? 'kind-unmerged'
              : item.kind === 'stall'
                ? 'kind-stall'
                : 'kind-error'
      const sevClass = item.severity === 'danger' ? 'severity-high' : 'severity-medium'
      const card = el('div', `attention-card ${kindClass} ${sevClass}`)

      const body = el('div', 'attention-body')
      const title = el('div', 'attention-title', item.title)
      const detail = el('div', 'attention-detail', item.detail)
      detail.title = item.detail
      body.append(title, detail)

      const actions = el('div', 'attention-actions')

      if (item.kind === 'quota_exhausted') {
        const switchBtn = el(
          'button',
          'btn btn-xs btn-danger',
          t(locale, 'attention.action.switchModel')
        )
        switchBtn.type = 'button'
        switchBtn.addEventListener('click', () => {
          const targetMember = item.memberName || 'worker'
          const prompt =
            item.suggestedPrompt ||
            `Member ${targetMember} hit 429 quota. Switch its model via swarm{action:"model", name:"${targetMember}", model:"..."} and resume its task.`
          prefillCoordinatorPrompt(prompt)
        })
        actions.append(switchBtn)
      }

      if (item.kind === 'stall') {
        const nudgeBtn = el(
          'button',
          'btn btn-xs btn-warn',
          t(locale, 'attention.action.nudgeResume')
        )
        nudgeBtn.type = 'button'
        nudgeBtn.addEventListener('click', () => {
          const seqPart = item.seq ? ` (last #${item.seq})` : ''
          const prompt =
            item.suggestedPrompt ||
            `Swarm stalled${seqPart}. Review waiting workers, unblock or nudge the owner of the next step, and continue.`
          prefillCoordinatorPrompt(prompt)
        })
        actions.append(nudgeBtn)
      }

      if (item.kind === 'unmerged_worktree' && item.memberName) {
        const memberName = item.memberName
        const diffBtn = el('button', 'btn btn-xs', t(locale, 'attention.action.diff'))
        diffBtn.type = 'button'
        diffBtn.addEventListener('click', () => void openInspectorDrawer(memberName, 'diff'))

        const mergeBtn = el('button', 'btn btn-xs btn-warn', t(locale, 'attention.action.merge'))
        mergeBtn.type = 'button'
        mergeBtn.disabled = busyKeys.has(`land:merge:${memberName}`)
        mergeBtn.addEventListener('click', () => void landWorktree(memberName, 'merge'))
        actions.append(diffBtn, mergeBtn)
      }

      if (item.kind === 'file_collision') {
        if (item.memberName) {
          const memberName = item.memberName
          const diffBtn = el('button', 'btn btn-xs', t(locale, 'attention.action.diff'))
          diffBtn.type = 'button'
          diffBtn.addEventListener('click', () => void openInspectorDrawer(memberName, 'diff'))
          actions.append(diffBtn)
        }
        const inspectBtn = el('button', 'btn btn-xs btn-danger', t(locale, 'tab.members'))
        inspectBtn.type = 'button'
        inspectBtn.addEventListener('click', () => {
          if (item.memberName) focusMemberInTree(item.memberName, false)
          else switchTab('members')
        })
        actions.append(inspectBtn)
      }

      if (item.kind === 'worker_error' && item.memberName) {
        const memberName = item.memberName
        const inspectBtn = el(
          'button',
          'btn btn-xs btn-danger',
          t(locale, 'attention.action.inspect')
        )
        inspectBtn.type = 'button'
        inspectBtn.addEventListener(
          'click',
          () => void openInspectorDrawer(memberName, 'transcript')
        )
        actions.append(inspectBtn)
      }

      if (typeof item.seq === 'number' && item.seq > 0) {
        const seqNum = item.seq
        const jumpBtn = el(
          'button',
          'btn btn-xs',
          t(locale, 'attention.action.jump', { seq: seqNum })
        )
        jumpBtn.type = 'button'
        jumpBtn.addEventListener('click', () => jumpToBoardSeq(seqNum))
        actions.append(jumpBtn)
      }

      card.append(body, actions)
      attentionEl.append(card)
    }
  }

  function renderTabs(): void {
    if (!tabsEl) return
    const snapshot = panelState?.snapshot ?? null
    tabsEl.replaceChildren()
    tabsEl.hidden = !snapshot

    if (!snapshot) return

    const unreadBoard = getUnreadBoardCount(snapshot)
    const activeMembers = snapshot.members.filter((m) => !m.killed && m.status !== 'killed').length
    const wtWarnings =
      (snapshot.worktreeAudit?.collisions.length ?? 0) +
      (snapshot.worktreeAudit?.unmergedMembers.length ?? 0)

    const defs: Array<{ id: TabId; label: string; badge?: string; alert?: boolean }> = [
      { id: 'overview', label: t(locale, 'tab.overview') },
      {
        id: 'board',
        label: t(locale, 'tab.board'),
        badge: unreadBoard > 0 ? `+${unreadBoard}` : String(snapshot.posts.length),
        alert: unreadBoard > 0
      },
      {
        id: 'members',
        label: t(locale, 'tab.members'),
        badge: wtWarnings > 0 ? `${activeMembers} !` : String(activeMembers),
        alert: wtWarnings > 0
      },
      { id: 'graph', label: t(locale, 'tab.graph') }
    ]

    for (const def of defs) {
      const selected = activeTab === def.id
      const btn = el('button', 'tab-btn')
      btn.type = 'button'
      btn.id = `tab-${def.id}`
      btn.dataset.tab = def.id
      btn.setAttribute('role', 'tab')
      btn.setAttribute('aria-selected', String(selected))
      btn.setAttribute('aria-controls', `panel-${def.id}`)
      btn.tabIndex = selected ? 0 : -1

      btn.append(doc.createTextNode(def.label))
      if (def.badge) {
        btn.append(el('span', `tab-badge${def.alert ? ' alert' : ''}`, def.badge))
      }

      btn.addEventListener('click', () => switchTab(def.id))
      btn.addEventListener('keydown', (ev) => {
        const idx = TAB_ORDER.indexOf(def.id)
        let nextIdx = -1
        if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length
        else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
        else if (ev.key === 'Home') nextIdx = 0
        else if (ev.key === 'End') nextIdx = TAB_ORDER.length - 1
        if (nextIdx >= 0) {
          ev.preventDefault()
          switchTab(TAB_ORDER[nextIdx], true)
        }
      })

      tabsEl.append(btn)
    }
  }

  function syncVisibleTabPanel(): void {
    const hasSnapshot = Boolean(panelState?.snapshot)
    if (overviewPanelEl) overviewPanelEl.hidden = !hasSnapshot || activeTab !== 'overview'
    if (boardPanelEl) boardPanelEl.hidden = !hasSnapshot || activeTab !== 'board'
    if (membersPanelEl) membersPanelEl.hidden = !hasSnapshot || activeTab !== 'members'
    if (graphPanelEl) graphPanelEl.hidden = !hasSnapshot || activeTab !== 'graph'
    if (emptyStateEl) emptyStateEl.hidden = hasSnapshot
    if (promptBarEl) promptBarEl.hidden = !hasSnapshot
  }

  function renderEmptyState(): void {
    if (!emptyStateEl) return
    emptyStateEl.replaceChildren()

    const isInitialLoading = Boolean(
      panelState?.loading && !panelState?.snapshot && (panelState?.swarms.length ?? 0) === 0
    )

    const loadingLabel =
      lookupSharedTranslationIfPresent(locale, ['panel.loading']) ?? t(locale, 'drawer.loading')

    const title = el(
      'h2',
      'empty-title',
      isInitialLoading ? loadingLabel : t(locale, 'empty.title')
    )
    const subtitle = el('p', 'empty-subtitle', t(locale, 'empty.description'))
    emptyStateEl.append(title, subtitle)

    if (panelState?.loadError) {
      const errBanner = el(
        'div',
        'step-card is-error',
        localizeRpcText(locale, {
          code: panelState.loadError,
          message: panelState.loadError,
          fallbackKey: 'error.loadStateBody'
        })
      )
      emptyStateEl.append(errBanner)
    }

    if ((panelState?.scope ?? 'workspace') === 'workspace') {
      const switchScopeBtn = el('button', 'btn btn-sm', t(locale, 'header.scopeGlobal'))
      switchScopeBtn.type = 'button'
      switchScopeBtn.addEventListener('click', () => void setScope('global'))
      emptyStateEl.append(switchScopeBtn)
    }

    const grid = el('div', 'preset-grid')
    for (const pid of PRESET_IDS) {
      const card = el('button', 'preset-card')
      card.type = 'button'
      card.disabled = busyKeys.has(`preset:${pid}`)
      card.append(
        el('span', 'preset-card-title', t(locale, `preset.${pid}.title`)),
        el('span', 'preset-card-desc', t(locale, `preset.${pid}.desc`))
      )
      card.addEventListener('click', () => void launchPreset(pid))
      grid.append(card)
    }

    const codexCard = el('button', 'preset-card')
    codexCard.type = 'button'
    codexCard.disabled = busyKeys.has('codexReview')
    codexCard.append(
      el('span', 'preset-card-title', t(locale, 'header.codexReviewFull')),
      el('span', 'preset-card-desc', panelText(locale, 'codex.cardDesc'))
    )
    codexCard.addEventListener('click', () => void launchCodexReview())
    grid.append(codexCard)

    emptyStateEl.append(grid)
  }

  function appendParsedPostText(
    container: HTMLElement,
    text: string,
    rosterNames: ReadonlySet<string>
  ): void {
    INLINE_TOKEN_RE.lastIndex = 0
    let cursor = 0
    let match: RegExpExecArray | null

    while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
      const idx = match.index
      const token = match[0]
      if (idx > cursor) {
        container.append(doc.createTextNode(text.slice(cursor, idx)))
      }

      if (token.startsWith('@')) {
        const target = token.slice(1)
        const isAll = target === 'all'
        const pill = el('button', `mention-pill${isAll ? ' is-all' : ''}`, token)
        pill.type = 'button'
        if (!isAll) {
          pill.addEventListener('click', () => {
            if (rosterNames.has(target)) {
              focusMemberInTree(target, true)
            } else {
              boardMember = boardMember === target ? 'all' : target
              renderBoardTab()
            }
          })
        }
        container.append(pill)
      } else if (token.startsWith('#')) {
        const seqNum = Number.parseInt(token.slice(1), 10)
        if (Number.isFinite(seqNum) && seqNum > 0) {
          const citeBtn = el('button', 'cite-pill', token)
          citeBtn.type = 'button'
          citeBtn.title = t(locale, 'board.jumpToSeq', { seq: seqNum })
          citeBtn.addEventListener('click', () => jumpToBoardSeq(seqNum))
          container.append(citeBtn)
        } else {
          container.append(doc.createTextNode(token))
        }
      }
      cursor = idx + token.length
    }

    if (cursor < text.length) {
      container.append(doc.createTextNode(text.slice(cursor)))
    }
  }

  function renderBoardTab(): void {
    if (!boardPanelEl) return
    const snapshot = panelState?.snapshot ?? null
    if (!snapshot) {
      boardPanelEl.replaceChildren()
      return
    }

    const prevScrollTop = boardFeedEl?.scrollTop ?? 0
    const activeEl = doc.activeElement as HTMLInputElement | null
    const hadFocusOnSearch = Boolean(
      activeEl && activeEl.classList && activeEl.classList.contains('search-input')
    )
    const searchSelStart = hadFocusOnSearch ? activeEl?.selectionStart ?? null : null
    const searchSelEnd = hadFocusOnSearch ? activeEl?.selectionEnd ?? null : null

    boardPanelEl.replaceChildren()

    const toolbar = el('div', 'board-toolbar')
    const topRow = el('div', 'board-toolbar-row')

    const searchInput = el('input', 'search-input')
    searchInput.type = 'search'
    searchInput.value = boardSearch
    searchInput.placeholder = t(locale, 'board.searchPlaceholder')
    searchInput.setAttribute('aria-label', t(locale, 'board.searchPlaceholder'))
    searchInput.addEventListener('input', () => {
      boardSearch = searchInput.value
      renderBoardTab()
    })

    const followLabel = el('label', 'follow-switch')
    const followCheck = el('input')
    followCheck.type = 'checkbox'
    followCheck.checked = boardFollow
    followCheck.addEventListener('change', () => {
      boardFollow = followCheck.checked
      if (boardFollow) {
        markBoardRead(snapshot)
        renderTabs()
        scrollBoardToBottom(true)
      }
      updateLatestButtonVisibility()
    })
    followLabel.append(followCheck, el('span', undefined, t(locale, 'board.follow')))

    const latestBtn = el('button', 'btn btn-xs btn-primary', t(locale, 'board.latest'))
    latestBtn.type = 'button'
    latestBtn.hidden = boardFollow && getUnreadBoardCount(snapshot) === 0
    latestBtn.addEventListener('click', () => {
      boardFollow = true
      boardUnreadAnchorSeq = null
      followCheck.checked = true
      markBoardRead(snapshot)
      renderTabs()
      renderBoardTab()
      scrollBoardToBottom(true)
    })
    boardLatestBtnEl = latestBtn

    topRow.append(searchInput, followLabel, latestBtn)
    toolbar.append(topRow)

    const channels = new Set<string>(['main'])
    for (const ch of snapshot.channels) {
      if (ch) channels.add(ch.replace(/^#/, ''))
    }
    for (const p of snapshot.posts) {
      if (p.channel) channels.add(p.channel.replace(/^#/, ''))
    }

    const channelRow = el('div', 'chip-bar')
    const allChBtn = el(
      'button',
      `chip${boardChannel === 'all' ? ' active' : ''}`,
      t(locale, 'board.channelAll')
    )
    allChBtn.type = 'button'
    allChBtn.addEventListener('click', () => {
      boardChannel = 'all'
      renderBoardTab()
    })
    channelRow.append(allChBtn)

    for (const ch of channels) {
      const active = boardChannel === ch
      const chBtn = el('button', `chip${active ? ' active' : ''}`, `#${ch}`)
      chBtn.type = 'button'
      chBtn.addEventListener('click', () => {
        boardChannel = active ? 'all' : ch
        renderBoardTab()
      })
      channelRow.append(chBtn)
    }
    toolbar.append(channelRow)

    const memberNames = new Set<string>()
    for (const m of snapshot.members) memberNames.add(m.name)
    for (const p of snapshot.posts) memberNames.add(p.agent)

    const memberRow = el('div', 'chip-bar')
    const allMemBtn = el(
      'button',
      `chip${boardMember === 'all' ? ' active' : ''}`,
      t(locale, 'board.memberAll')
    )
    allMemBtn.type = 'button'
    allMemBtn.addEventListener('click', () => {
      boardMember = 'all'
      renderBoardTab()
    })
    memberRow.append(allMemBtn)

    for (const name of memberNames) {
      const active = boardMember === name
      const mBtn = el('button', `chip${active ? ' active' : ''}`, `@${name}`)
      mBtn.type = 'button'
      mBtn.addEventListener('click', () => {
        boardMember = active ? 'all' : name
        renderBoardTab()
      })
      memberRow.append(mBtn)
    }
    toolbar.append(memberRow)

    const q = boardSearch.trim().toLowerCase()
    const filtered = snapshot.posts.filter((p) => {
      const normCh = (p.channel || 'main').replace(/^#/, '')
      if (boardChannel !== 'all' && normCh !== boardChannel) return false
      if (boardMember !== 'all' && p.agent !== boardMember) return false
      if (q) {
        const hay = `#${p.seq} ${p.agent} #${normCh} ${p.text}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    const feed = el('div', 'board-feed')
    feed.addEventListener('scroll', () => {
      const distFromBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight
      if (distFromBottom > 44 && boardFollow) {
        boardFollow = false
        followCheck.checked = false
        updateLatestButtonVisibility()
      } else if (distFromBottom <= 20 && !boardFollow) {
        markBoardRead(snapshot)
        renderTabs()
        updateLatestButtonVisibility()
      }
    })

    if (filtered.length === 0) {
      feed.append(el('div', 'empty-inline', t(locale, 'board.empty')))
    } else {
      const memberMap = new Map<string, SwarmMemberView>()
      const rosterSet = new Set<string>()
      for (const m of snapshot.members) {
        memberMap.set(m.name, m)
        rosterSet.add(m.name)
      }

      const lastSeen = boardUnreadAnchorSeq ?? lastSeenSeqBySwarm.get(snapshot.id)
      let unreadDividerPlaced = false

      interface PostGroup {
        agent: string
        posts: BoardPostView[]
        startsAfterUnreadDivider: boolean
      }

      const groups: PostGroup[] = []
      for (const post of filtered) {
        const isFirstUnread =
          !unreadDividerPlaced &&
          lastSeen !== undefined &&
          lastSeen > 0 &&
          post.seq > lastSeen

        if (isFirstUnread) {
          unreadDividerPlaced = true
        }

        const prevGroup = groups[groups.length - 1]
        if (prevGroup && prevGroup.agent === post.agent && !isFirstUnread) {
          prevGroup.posts.push(post)
        } else {
          groups.push({
            agent: post.agent,
            posts: [post],
            startsAfterUnreadDivider: isFirstUnread
          })
        }
      }

      for (const grp of groups) {
        if (grp.startsAfterUnreadDivider) {
          feed.append(el('div', 'unread-divider', t(locale, 'board.unreadDivider')))
        }

        const groupCard = el('article', 'board-group')
        const header = el('div', 'board-group-header')
        const authorWrap = el('div', 'board-author-wrap')

        const member = memberMap.get(grp.agent)
        const dot = el('span', `status-dot ${member?.status ?? 'waiting'}`)
        const authorBtn = el('button', 'board-author-btn', grp.agent)
        authorBtn.type = 'button'
        authorBtn.addEventListener('click', () => {
          if (rosterSet.has(grp.agent)) {
            void openInspectorDrawer(grp.agent, 'transcript')
          }
        })
        authorWrap.append(dot, authorBtn)

        const modelInfo = formatModelBadge(member?.appliedModel ?? member?.model)
        if (modelInfo) {
          authorWrap.append(el('span', `model-badge ${modelInfo.variant}`, modelInfo.label))
        }

        header.append(authorWrap)
        groupCard.append(header)

        for (const post of grp.posts) {
          const postEl = el(
            'div',
            `board-post${highlightedSeq === post.seq ? ' is-highlighted' : ''}`
          )
          postEl.dataset.seq = String(post.seq)

          const meta = el('div', 'board-post-meta')
          const seqBtn = el('button', 'seq-badge', `#${post.seq}`)
          seqBtn.type = 'button'
          seqBtn.addEventListener('click', () => jumpToBoardSeq(post.seq))
          meta.append(seqBtn)

          const normCh = (post.channel || 'main').replace(/^#/, '')
          if (normCh !== 'main') {
            meta.append(el('span', 'channel-tag', `#${normCh}`))
          }
          if (post.isDone) {
            meta.append(el('span', 'tag-badge done', t(locale, 'board.doneBadge')))
          }
          if (post.isStall) {
            meta.append(el('span', 'tag-badge stall', t(locale, 'board.stallBadge')))
          }
          if (post.time) {
            meta.append(el('span', 'post-time', formatShortTime(post.time)))
          }

          const body = el('p', 'post-body')
          appendParsedPostText(body, post.text, rosterSet)

          postEl.append(meta, body)
          groupCard.append(postEl)
        }

        feed.append(groupCard)
      }
    }

    boardPanelEl.append(toolbar, feed)
    boardFeedEl = feed

    if (hadFocusOnSearch) {
      searchInput.focus()
      if (
        searchSelStart !== null &&
        searchSelEnd !== null &&
        typeof searchInput.setSelectionRange === 'function'
      ) {
        searchInput.setSelectionRange(searchSelStart, searchSelEnd)
      }
    }

    if (boardFollow) {
      scrollBoardToBottom(false)
    } else {
      feed.scrollTop = prevScrollTop
    }
  }

  function updateLatestButtonVisibility(): void {
    if (!boardLatestBtnEl) return
    const unread = getUnreadBoardCount(panelState?.snapshot ?? null)
    boardLatestBtnEl.hidden = boardFollow && unread === 0
  }

  function renderWorktreeCard(
    snapshot: SwarmSnapshotView,
    member: SwarmMemberView,
    wt: WorktreeStatusView | null
  ): HTMLElement {
    const collisions = getCollisionsForMember(snapshot, member.name, wt)
    const card = el('div', `worktree-card${collisions.length > 0 ? ' has-collision' : ''}`)

    const head = el('div', 'worktree-header')
    head.append(
      el(
        'span',
        'tag-badge neutral',
        t(locale, 'members.worktree.title', { mode: member.workspaceMode })
      )
    )

    if (!wt) {
      head.append(el('span', 'wt-sha', member.workspacePath ?? ''))
    } else if (!wt.exists) {
      head.append(el('span', 'wt-pill dirty', t(locale, 'members.worktree.deleted')))
    } else {
      head.append(el('span', 'wt-branch', wt.branch || t(locale, 'members.worktree.detached')))
      if (wt.headSha) {
        head.append(el('span', 'wt-sha', wt.headSha.slice(0, 7)))
      }
      if (wt.aheadCount > 0) {
        head.append(
          el('span', 'wt-pill ahead', t(locale, 'members.worktree.ahead', { count: wt.aheadCount }))
        )
      }
      if (wt.behindCount > 0) {
        head.append(
          el('span', 'wt-pill', t(locale, 'members.worktree.behind', { count: wt.behindCount }))
        )
      }
      if (wt.dirtyCount > 0) {
        head.append(
          el('span', 'wt-pill dirty', t(locale, 'members.worktree.dirty', { count: wt.dirtyCount }))
        )
      }
      if (wt.untrackedCount > 0) {
        head.append(
          el(
            'span',
            'wt-pill dirty',
            t(locale, 'members.worktree.untracked', { count: wt.untrackedCount })
          )
        )
      }
      if (wt.error) {
        head.append(
          el(
            'span',
            'wt-pill dirty',
            localizeRpcText(locale, {
              code: wt.error,
              message: wt.error,
              fallbackKey: 'error.requestFailed',
              params: { member: member.name }
            })
          )
        )
      } else if (
        wt.dirtyCount === 0 &&
        wt.untrackedCount === 0 &&
        wt.aheadCount === 0 &&
        collisions.length === 0
      ) {
        head.append(el('span', 'wt-pill clean', t(locale, 'members.worktree.clean')))
      }
      if (collisions.length > 0) {
        const colPill = el(
          'span',
          'wt-pill collision',
          t(locale, 'members.worktree.collision', { count: collisions.length })
        )
        colPill.title = collisions.join('\n')
        head.append(colPill)
      }
    }

    const actions = el('div', 'worktree-actions')
    const exists = wt ? wt.exists : Boolean(member.workspacePath)
    const wtVerified =
      (wt as { statusVerified?: boolean; ancestryVerified?: boolean } | null)?.statusVerified !==
        false &&
      (wt as { statusVerified?: boolean; ancestryVerified?: boolean } | null)?.ancestryVerified !==
        false
    const canLand = Boolean(
      wt &&
        wt.exists &&
        !wt.error &&
        wtVerified &&
        wt.aheadCount > 0 &&
        wt.dirtyCount === 0 &&
        wt.untrackedCount === 0
    )

    const wtTermBtn = el('button', 'btn btn-xs', t(locale, 'members.action.wtTerminal'))
    wtTermBtn.type = 'button'
    wtTermBtn.disabled = !exists || busyKeys.has(`wtTerm:${member.name}`)
    wtTermBtn.addEventListener('click', () => void openWorktreeTerminal(member.name))

    const diffBtn = el('button', 'btn btn-xs', t(locale, 'members.action.diff'))
    diffBtn.type = 'button'
    diffBtn.disabled = !exists
    diffBtn.addEventListener('click', () => void openInspectorDrawer(member.name, 'diff'))

    const mergeBtn = el('button', 'btn btn-xs', t(locale, 'members.action.merge'))
    mergeBtn.type = 'button'
    mergeBtn.disabled = !canLand || busyKeys.has(`land:merge:${member.name}`)
    mergeBtn.addEventListener('click', () => void landWorktree(member.name, 'merge'))

    const cherryBtn = el('button', 'btn btn-xs', t(locale, 'members.action.cherryPick'))
    cherryBtn.type = 'button'
    cherryBtn.disabled = !canLand || busyKeys.has(`land:cherry-pick:${member.name}`)
    cherryBtn.addEventListener('click', () => void landWorktree(member.name, 'cherry-pick'))

    const promoteBtn = el('button', 'btn btn-xs', t(locale, 'members.action.promote'))
    promoteBtn.type = 'button'
    promoteBtn.disabled = !exists || busyKeys.has(`promote:${member.name}`)
    promoteBtn.addEventListener('click', () => void promoteWorktree(member.name))

    actions.append(wtTermBtn, diffBtn, mergeBtn, cherryBtn, promoteBtn)
    card.append(head, actions)
    return card
  }

  function renderMembersTab(): void {
    if (!membersPanelEl) return
    const snapshot = panelState?.snapshot ?? null
    membersPanelEl.replaceChildren()
    if (!snapshot) return

    const killedCount = snapshot.members.filter((m) => m.killed || m.status === 'killed').length

    const toolbar = el('div', 'members-toolbar')
    const toggleBtn = el(
      'button',
      'btn btn-xs',
      showKilled
        ? t(locale, 'members.hideKilled', { count: killedCount })
        : t(locale, 'members.showKilled', { count: killedCount })
    )
    toggleBtn.type = 'button'
    toggleBtn.disabled = killedCount === 0
    toggleBtn.addEventListener('click', () => {
      showKilled = !showKilled
      renderMembersTab()
    })
    toolbar.append(toggleBtn)

    const audit = snapshot.worktreeAudit
    if (audit && audit.worktrees.length > 0) {
      const unsafeCount = Math.max(1, audit.unmergedMembers.length)
      const summaryText = audit.safeToKillAll
        ? t(locale, 'members.worktree.safeToKill')
        : t(locale, 'members.worktree.unsafeToKill', { count: unsafeCount })
      const summaryBadge = el(
        'span',
        `wt-pill ${audit.safeToKillAll ? 'clean' : 'dirty'}`,
        summaryText
      )
      toolbar.append(summaryBadge)
    }

    const treeEl = el('div', 'members-tree')
    const rows = buildMemberTree(snapshot.members, showKilled)

    if (rows.length === 0) {
      treeEl.append(el('div', 'empty-inline', t(locale, 'members.empty')))
    } else {
      for (const row of rows) {
        const m = row.member
        const isKilled = m.killed || m.status === 'killed'
        const cardClasses = [
          'member-node',
          isKilled ? 'is-killed' : '',
          selectedMemberName === m.name ? 'is-selected' : '',
          row.depth > 0 ? 'has-depth' : ''
        ]
          .filter(Boolean)
          .join(' ')

        const node = el('article', cardClasses)
        node.dataset.member = m.name
        if (row.depth > 0) {
          node.style.setProperty('--tree-depth', String(row.depth))
        }

        const top = el('div', 'member-top')
        const ident = el('div', 'member-identity')

        const dot = el('span', `status-dot ${m.quotaExhausted ? 'error' : m.status}`)
        dot.title = t(locale, `members.status.${m.status}`)
        const nameEl = el('span', 'member-name', m.name)
        ident.append(dot, nameEl)

        if (m.role && m.role !== m.name && m.role !== 'worker') {
          ident.append(el('span', 'tag-badge neutral', m.role))
        }

        const modelInfo = formatModelBadge(m.appliedModel ?? m.model)
        if (modelInfo) {
          const badge = el('span', `model-badge ${modelInfo.variant}`, modelInfo.label)
          badge.title = m.appliedModel ?? m.model ?? ''
          ident.append(badge)
        }

        if (m.donePosted) {
          ident.append(el('span', 'tag-badge done', t(locale, 'board.doneBadge')))
        }

        if (row.parentName) {
          ident.append(
            el(
              'span',
              'tag-badge neutral',
              t(locale, 'members.meta.addedBy', { parent: row.parentName })
            )
          )
        }

        const metrics = el('div', 'member-metrics')
        metrics.append(
          el('span', undefined, t(locale, 'members.meta.steps', { count: m.stepCount })),
          el('span', undefined, t(locale, 'members.meta.posts', { count: m.postCount }))
        )
        if (m.unreadCount > 0) {
          metrics.append(
            el('span', 'tag-badge neutral', t(locale, 'members.meta.unread', { count: m.unreadCount }))
          )
        }

        top.append(ident, metrics)
        node.append(top)

        if (m.activity) {
          const actEl = el(
            'div',
            `member-activity${m.status === 'working' ? ' is-shimmer' : ''}`,
            m.activity
          )
          actEl.title = m.activity
          node.append(actEl)
        }

        if (m.quotaExhausted || m.lastError) {
          const failBar = el('div', 'member-failure')
          const failText = m.quotaExhausted
            ? t(locale, 'attention.quota', { member: m.name })
            : m.lastError ?? ''
          failBar.append(el('span', undefined, failText))
          if (m.quotaExhausted) {
            const switchBtn = el(
              'button',
              'btn btn-xs btn-danger',
              t(locale, 'attention.action.switchModel')
            )
            switchBtn.type = 'button'
            switchBtn.addEventListener('click', () => {
              prefillCoordinatorPrompt(
                `Member ${m.name} hit 429 quota. Switch its model via swarm{action:"model", name:"${m.name}", model:"..."} and resume.`
              )
            })
            failBar.append(switchBtn)
          }
          node.append(failBar)
        }

        const actions = el('div', 'member-actions')
        const transcriptBtn = el('button', 'btn btn-xs', t(locale, 'members.action.transcript'))
        transcriptBtn.type = 'button'
        transcriptBtn.dataset.action = 'transcript'
        transcriptBtn.addEventListener(
          'click',
          () => void openInspectorDrawer(m.name, 'transcript')
        )

        const termBtn = el('button', 'btn btn-xs', t(locale, 'members.action.terminal'))
        termBtn.type = 'button'
        termBtn.dataset.action = 'terminal'
        const isWorking = m.status === 'working' || m.phase === 'RUNNING'
        termBtn.disabled = isWorking || busyKeys.has(`term:${m.name}`)
        if (isWorking) {
          termBtn.title = t(locale, 'members.action.terminalWorkingHint')
        }
        termBtn.addEventListener('click', () => void openWorkerTerminal(m))

        actions.append(transcriptBtn, termBtn)
        node.append(actions)

        const wt = findWorktreeForMember(snapshot, m)
        if (m.workspaceMode === 'share' || m.workspaceMode === 'branch' || wt !== null) {
          node.append(renderWorktreeCard(snapshot, m, wt))
        }

        treeEl.append(node)
      }
    }

    membersPanelEl.append(toolbar, treeEl)
  }

  function renderDrawer(): void {
    if (!drawerBackdropEl) return
    if (!drawer.open) {
      drawerBackdropEl.hidden = true
      drawerBackdropEl.replaceChildren()
      return
    }

    drawerBackdropEl.hidden = false
    drawerBackdropEl.replaceChildren()

    const panel = el('aside', 'inspector-drawer')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-modal', 'true')
    panel.setAttribute(
      'aria-label',
      drawer.mode === 'transcript'
        ? t(locale, 'drawer.transcriptTitle', { member: drawer.memberName })
        : t(locale, 'drawer.diffTitle', { member: drawer.memberName })
    )

    const header = el('div', 'drawer-header')
    const titleGroup = el('div', 'drawer-title-group')
    const titleText =
      drawer.mode === 'transcript'
        ? t(locale, 'drawer.transcriptTitle', { member: drawer.memberName })
        : t(locale, 'drawer.diffTitle', { member: drawer.memberName })
    titleGroup.append(el('h3', 'drawer-title', titleText))

    const memberObj = panelState?.snapshot?.members.find((m) => m.name === drawer.memberName) ?? null
    const wtObj = memberObj ? findWorktreeForMember(panelState?.snapshot ?? null, memberObj) : null
    const subParts: string[] = []
    if (memberObj) subParts.push(t(locale, `members.status.${memberObj.status}`))
    if (memberObj?.appliedModel || memberObj?.model) {
      subParts.push(memberObj.appliedModel ?? memberObj.model ?? '')
    }
    if (wtObj?.branch) subParts.push(wtObj.branch)
    if (subParts.length > 0) {
      titleGroup.append(el('span', 'drawer-subtitle', subParts.join(' · ')))
    }

    const headActions = el('div', 'drawer-header-actions')
    const refreshBtn = el('button', 'btn btn-xs', t(locale, 'header.refresh'))
    refreshBtn.type = 'button'
    refreshBtn.disabled = drawer.loading
    refreshBtn.addEventListener(
      'click',
      () => void openInspectorDrawer(drawer.memberName, drawer.mode)
    )

    const closeBtn = el('button', 'btn btn-xs', t(locale, 'drawer.close'))
    closeBtn.type = 'button'
    closeBtn.addEventListener('click', closeDrawer)
    headActions.append(refreshBtn, closeBtn)

    header.append(titleGroup, headActions)
    panel.append(header)

    if (
      memberObj &&
      (memberObj.workspaceMode === 'share' || memberObj.workspaceMode === 'branch' || wtObj !== null)
    ) {
      const modeTabs = el('div', 'drawer-tabs')
      const trBtn = el(
        'button',
        `btn btn-xs${drawer.mode === 'transcript' ? ' btn-primary' : ''}`,
        t(locale, 'members.action.transcript')
      )
      trBtn.type = 'button'
      trBtn.addEventListener('click', () => {
        if (drawer.mode !== 'transcript') void openInspectorDrawer(drawer.memberName, 'transcript')
      })

      const dfBtn = el(
        'button',
        `btn btn-xs${drawer.mode === 'diff' ? ' btn-primary' : ''}`,
        t(locale, 'members.action.diff')
      )
      dfBtn.type = 'button'
      dfBtn.addEventListener('click', () => {
        if (drawer.mode !== 'diff') void openInspectorDrawer(drawer.memberName, 'diff')
      })

      modeTabs.append(trBtn, dfBtn)
      panel.append(modeTabs)
    }

    const body = el('div', 'drawer-body')

    if (drawer.loading) {
      body.append(el('div', 'empty-inline', t(locale, 'drawer.loading')))
    } else if (drawer.error) {
      const errCard = el('div', 'step-card is-error')
      errCard.append(el('p', 'step-text', drawer.error))
      body.append(errCard)
    } else if (drawer.mode === 'transcript') {
      renderTranscriptDrawerBody(body, drawer.inspection)
    } else {
      renderDiffDrawerBody(body, drawer.diff, drawer.memberName)
    }

    panel.append(body)
    drawerBackdropEl.append(panel)
  }

  function renderTranscriptDrawerBody(
    body: HTMLElement,
    data: MemberInspectionResult | null
  ): void {
    if (!data) {
      body.append(el('div', 'empty-inline', t(locale, 'drawer.emptySteps')))
      return
    }

    if (data.quotaExhausted || data.lastError) {
      const failCard = el('div', 'step-card is-error')
      failCard.append(
        el(
          'p',
          'step-text',
          data.quotaExhausted
            ? `${t(locale, 'attention.quota', { member: data.memberName })}${data.lastError ? ` — ${data.lastError}` : ''}`
            : data.lastError ?? ''
        )
      )
      body.append(failCard)
    }

    if (data.steps.length === 0) {
      body.append(el('div', 'empty-inline', t(locale, 'drawer.emptySteps')))
    } else {
      for (const step of data.steps) {
        const card = el('div', `step-card${step.isError ? ' is-error' : ''}`)
        const head = el('div', 'step-head')
        const label = [
          `#${step.index}`,
          step.role,
          step.toolName || step.kind,
          step.errorCode ? `[${step.errorCode}]` : ''
        ]
          .filter(Boolean)
          .join(' · ')
        head.append(el('span', undefined, label))
        if (step.timestamp) {
          head.append(el('span', undefined, formatShortTime(step.timestamp)))
        }
        const text = el('p', 'step-text', step.summary)
        card.append(head, text)
        body.append(card)
      }
    }

    if (data.recentPosts.length > 0) {
      const heading = el('div', 'chip-label', t(locale, 'drawer.recentPosts'))
      heading.style.marginTop = '8px'
      body.append(heading)
      for (const post of data.recentPosts) {
        const card = el('div', 'step-card')
        const head = el('div', 'step-head')
        const seqBtn = el('button', 'seq-badge', `#${post.seq}`)
        seqBtn.type = 'button'
        seqBtn.addEventListener('click', () => {
          closeDrawer()
          jumpToBoardSeq(post.seq)
        })
        head.append(seqBtn, el('span', undefined, formatShortTime(post.time)))
        card.append(head, el('p', 'step-text', post.text))
        body.append(card)
      }
    }
  }

  function renderDiffDrawerBody(
    body: HTMLElement,
    data: WorktreeDiffResult | null,
    memberName: string
  ): void {
    if (!data) {
      body.append(el('div', 'empty-inline', t(locale, 'drawer.emptyDiff')))
      return
    }

    if (data.error) {
      const errCard = el('div', 'step-card is-error')
      const localizedDiffError = localizeRpcText(locale, {
        code: data.error,
        message: data.error,
        fallbackKey: 'error.diffFailed',
        params: { member: memberName }
      })
      errCard.append(el('p', 'step-text', localizedDiffError))
      body.append(errCard)
    }

    if (!data.exists) {
      body.append(el('div', 'empty-inline', t(locale, 'members.worktree.deleted')))
      return
    }

    if (data.changedFiles.length > 0) {
      body.append(
        el('div', 'chip-label', t(locale, 'drawer.changedFiles', { count: data.changedFiles.length }))
      )
      const filesWrap = el('div', 'diff-files')
      for (const filePath of data.changedFiles) {
        const fileBtn = el('button', 'diff-file-btn', filePath)
        fileBtn.type = 'button'
        fileBtn.title = `${t(locale, 'drawer.openFile')}: ${filePath}`
        fileBtn.addEventListener('click', () => void openFileInOrca(filePath, memberName))
        filesWrap.append(fileBtn)
      }
      body.append(filesWrap)
    }

    if (data.stat && data.stat.trim()) {
      body.append(el('pre', 'diff-stat', data.stat))
    }

    if (data.truncated) {
      body.append(el('div', 'wt-pill dirty', t(locale, 'drawer.truncated')))
    }

    if (!data.diff || !data.diff.trim()) {
      body.append(el('div', 'empty-inline', t(locale, 'drawer.emptyDiff')))
      return
    }

    const viewer = el('div', 'diff-viewer')
    const lines = data.diff.split(/\r?\n/)
    for (const line of lines) {
      let cls = 'diff-line'
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) {
        cls = 'diff-line meta'
      } else if (line.startsWith('@@')) {
        cls = 'diff-line hunk'
      } else if (line.startsWith('+')) {
        cls = 'diff-line add'
      } else if (line.startsWith('-')) {
        cls = 'diff-line del'
      }
      viewer.append(el('div', cls, line))
    }
    body.append(viewer)
  }

  function renderAll(): void {
    if (disposed) return
    ensureShell()
    renderHeader()
    renderAttentionStrip()
    renderTabs()
    syncVisibleTabPanel()

    if (panelState?.snapshot) {
      if (activeTab === 'overview') syncOverviewView()
      else if (activeTab === 'board') renderBoardTab()
      else if (activeTab === 'members') renderMembersTab()
      else if (activeTab === 'graph') syncGraphView()
    } else {
      renderEmptyState()
    }

    updatePromptBarControls()
    renderDrawer()
  }

  function applyPanelState(next: PanelViewState): void {
    if (disposed) return
    const prevSwarmId = panelState?.snapshot?.id ?? null
    const nextSwarmId = next.snapshot?.id ?? null

    syncSettingsAutoSend(next.settings)
    panelState = next

    if (next.snapshot) {
      if (!lastSeenSeqBySwarm.has(next.snapshot.id)) {
        lastSeenSeqBySwarm.set(next.snapshot.id, next.snapshot.headSeq)
      } else if (activeTab === 'board' && boardFollow) {
        markBoardRead(next.snapshot)
      }
    }

    // Immediately destroy old sub-controllers and close stale drawers when active swarm changes!
    if (prevSwarmId !== nextSwarmId) {
      boardChannel = 'all'
      boardMember = 'all'
      highlightedSeq = null
      boardUnreadAnchorSeq = null
      selectedMemberName = null
      destroySubControllers()
      if (drawer.open && drawer.swarmId !== nextSwarmId) {
        closeDrawer()
      }
    }

    ensureShell()
    renderHeader()
    renderAttentionStrip()
    renderTabs()
    syncVisibleTabPanel()

    if (next.snapshot) {
      if (activeTab === 'overview') syncOverviewView()
      else if (activeTab === 'board') renderBoardTab()
      else if (activeTab === 'members') renderMembersTab()
      else if (activeTab === 'graph') syncGraphView()
    } else {
      destroySubControllers()
      if (drawer.open) closeDrawer()
      renderEmptyState()
    }

    updatePromptBarControls()
    if (drawer.open) renderDrawer()
  }

  // --- Bootstrap & Lifecycle Cleanup ---

  applyColorScheme(colorScheme)
  if (doc.documentElement) {
    doc.documentElement.lang = locale
  }
  ensureShell()
  renderHeader()
  syncVisibleTabPanel()
  renderEmptyState()
  updatePromptBarControls()

  const onDocClick = (): void => {
    if (disposed) return
    if (presetMenuOpen) {
      presetMenuOpen = false
      renderHeader()
    }
  }

  const onDocKeydown = (ev: KeyboardEvent): void => {
    if (disposed) return
    if (ev.key === 'Escape') {
      if (drawer.open) {
        closeDrawer()
      } else if (presetMenuOpen) {
        presetMenuOpen = false
        renderHeader()
      }
    }
  }

  doc.addEventListener('click', onDocClick)
  doc.addEventListener('keydown', onDocKeydown)

  if (bridge) {
    disposables.push(
      bridge.on('theme', ({ colorScheme: nextScheme }) => {
        applyColorScheme(nextScheme)
      })
    )
    disposables.push(
      bridge.plugin.on('swarm.stateChanged', (nextState) => {
        applyPanelState(nextState)
      })
    )
    disposables.push(
      bridge.plugin.on('swarm.toast', (toast) => {
        showToast(localizeIncomingToast(locale, toast))
      })
    )
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    drawerRequestCounter += 1
    destroySubControllers()
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer)
      highlightTimer = null
    }
    for (const tId of toastTimers) {
      clearTimeout(tId)
    }
    toastTimers.clear()
    doc.removeEventListener('click', onDocClick)
    doc.removeEventListener('keydown', onDocKeydown)
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('beforeunload', dispose)
    }
    while (disposables.length > 0) {
      const d = disposables.pop()
      try {
        d?.dispose()
      } catch {
        // ignore
      }
    }
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('beforeunload', dispose)
  }

  void fetchState(false)

  return { dispose }
}

declare global {
  var __AGY_PANEL_TEST__: boolean | undefined
}

if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  !(globalThis as { __AGY_PANEL_TEST__?: boolean }).__AGY_PANEL_TEST__
) {
  mountPanelApp(document, typeof orca !== 'undefined' ? orca : undefined)
}
