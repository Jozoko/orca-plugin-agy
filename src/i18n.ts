/**
 * Bilingual English / Russian localization helper for AGY Swarm Bridge.
 * Zero runtime dependencies; safe for both Orca worker and sandboxed HTML panel.
 */

import type { Locale } from './protocol.ts'

export type { Locale }

export type TranslationParams = Record<string, string | number | boolean | null | undefined>

export function resolveLocale(bcp47?: string | null): Locale {
  if (!bcp47 || typeof bcp47 !== 'string') return 'en'
  const normalized = bcp47.trim().toLowerCase()
  if (normalized === 'ru' || normalized.startsWith('ru-') || normalized.startsWith('ru_')) {
    return 'ru'
  }
  return 'en'
}

export const TRANSLATIONS: Record<Locale, Record<string, string>> = {
  en: {
    // General & Header
    'app.title': 'AGY Swarm',
    'app.subtitle': 'Google Antigravity Swarm Bridge',
    'header.scopeWorkspace': 'Workspace',
    'header.scopeGlobal': 'Global Active',
    'header.selectSwarm': 'Select swarm',
    'header.noSwarms': 'No swarms',
    'header.refresh': 'Refresh',
    'header.launchPreset': 'Launch Preset',
    'header.codexReview': 'Codex Review',
    'header.codexReviewFull': 'Codex Review (Astra 6.2 XHigh)',
    'header.counts': '{working} working · {waiting} waiting · {killed} killed',
    'header.headSeq': '#{seq}',
    'header.localeToggle': 'RU',

    // Tabs
    'tab.overview': 'Overview',
    'tab.board': 'Board',
    'tab.members': 'Members & Git',
    'tab.graph': 'Graph',

    // Attention strip
    'attention.title': 'Attention',
    'attention.quota': '429 Quota exhausted on {member}',
    'attention.stall': 'Swarm stall detected',
    'attention.collision': 'File collision on {file}',
    'attention.unmerged': 'Unmerged worktree branch on {member}',
    'attention.action.switchModel': 'Switch Model',
    'attention.action.nudgeResume': 'Nudge / Resume',
    'attention.action.diff': 'Diff',
    'attention.action.merge': 'Merge',
    'attention.action.inspect': 'Inspect',
    'attention.action.jump': 'Jump #{seq}',

    // Overview / Narrator
    'overview.title': 'Swarm Overview',
    'overview.plainView': 'Plain View',
    'overview.liveView': 'Narrator HTML',
    'overview.goal': 'Goal',
    'overview.phase': 'Phase',
    'overview.attention': 'Priority Attention',
    'overview.workstreams': 'Workstreams',
    'overview.milestones': 'Milestones',
    'overview.risks': 'Risks',
    'overview.threads': 'Threads',
    'overview.tasks': 'Plan Tasks',
    'overview.feedbackAck': 'Narrator Feedback Acknowledgements',
    'overview.feedbackPlaceholder': 'Send note to @narrator…',
    'overview.feedbackSend': 'Send to @narrator',
    'overview.fallbackNotice': 'Custom narrator frame timed out or failed validation — showing safe Plain View.',
    'overview.empty': 'No narrator overview or plan available yet for this swarm.',

    // Board tab
    'board.searchPlaceholder': 'Filter posts, @mentions, #seq…',
    'board.channelAll': 'All channels',
    'board.memberAll': 'All members',
    'board.follow': 'Follow',
    'board.latest': 'Latest',
    'board.unreadDivider': 'New since last read',
    'board.empty': 'No board messages match the current filters.',
    'board.jumpToSeq': 'Jump to #{seq}',
    'board.doneBadge': 'done',
    'board.stallBadge': 'stall',

    // Members & Git tab
    'members.showKilled': 'Show killed ({count})',
    'members.hideKilled': 'Hide killed ({count})',
    'members.empty': 'No members recorded in this swarm.',
    'members.status.working': 'Working',
    'members.status.waiting': 'Waiting',
    'members.status.stopped': 'Stopped',
    'members.status.killed': 'Killed',
    'members.status.error': 'Error',
    'members.meta.steps': '{count} steps',
    'members.meta.posts': '{count} posts',
    'members.meta.unread': '{count} unread',
    'members.meta.addedBy': 'by {parent}',
    'members.worktree.title': 'Git Worktree ({mode})',
    'members.worktree.detached': 'detached HEAD',
    'members.worktree.ahead': '+{count} ahead',
    'members.worktree.behind': '-{count} behind',
    'members.worktree.dirty': '{count} dirty',
    'members.worktree.untracked': '{count} untracked',
    'members.worktree.clean': 'clean',
    'members.worktree.collision': 'Collision ({count})',
    'members.worktree.deleted': 'Worktree removed from disk',
    'members.worktree.safeToKill': 'All worktrees merged & clean',
    'members.worktree.unsafeToKill': '{count} worktree(s) have unmerged changes',
    'members.action.transcript': 'Transcript',
    'members.action.terminal': 'Terminal (agy -r)',
    'members.action.terminalWorkingHint': 'Disabled while agent is actively working to avoid corrupting session state.',
    'members.action.wtTerminal': 'WT Terminal',
    'members.action.diff': 'Diff',
    'members.action.merge': 'Merge',
    'members.action.cherryPick': 'Cherry-pick',
    'members.action.promote': 'Promote to Orca WT',

    // Graph tab
    'graph.title': 'Communication Graph',
    'graph.hideInactive': 'Hide inactive',
    'graph.expandAll': 'Expand @all',
    'graph.stepBack': 'Step Back',
    'graph.play': 'Play',
    'graph.pause': 'Pause',
    'graph.stepForward': 'Step Forward',
    'graph.live': 'Live',
    'graph.replay': 'Replay #{seq} / #{head}',
    'graph.speed': 'Speed',
    'graph.empty': 'No @mention traffic recorded yet.',
    'graph.allBadge': '@all {count}',

    // Prompt bar & Inspector drawer
    'prompt.placeholder': 'Message coordinator terminal (@worker … or instruction)…',
    'prompt.send': 'Send',
    'prompt.paste': 'Paste & Focus',
    'prompt.autoSend': 'Auto-send',
    'drawer.close': 'Close',
    'drawer.loading': 'Loading…',
    'drawer.transcriptTitle': 'Transcript: {member}',
    'drawer.diffTitle': 'Git Diff: {member}',
    'drawer.emptySteps': 'No transcript steps recorded yet.',
    'drawer.emptyDiff': 'No uncommitted or unmerged diff found in this worktree.',
    'drawer.truncated': 'Diff output truncated for readability.',
    'drawer.changedFiles': 'Changed files ({count})',
    'drawer.openFile': 'Open',
    'drawer.recentPosts': 'Recent board posts',

    // Empty state & Presets
    'empty.title': 'No active Antigravity swarm found',
    'empty.description': 'Start a /swarm session in Antigravity or launch a curated multi-model preset in this workspace.',
    'preset.mixed-large-swarm.title': 'Mixed Neon + Carbon Swarm',
    'preset.mixed-large-swarm.desc': 'Parallel authors + verifiers + monitor mixing gemini-4-neon-xhigh & gemini-4-carbon-high, followed by Codex Astra 6.2 XHigh review.',
    'preset.architecture-review.title': 'Architecture & Security Review',
    'preset.architecture-review.desc': 'Multi-angle audit (security, performance, correctness, Orca API compliance, synthesizer).',
    'preset.bug-hunt.title': 'Parallel Bug Investigation',
    'preset.bug-hunt.desc': 'Competing-hypotheses root-cause hunt + reproducer + minimal fix + verifier.',

    // Status bar & Worker notifications
    'status.idle': 'Swarm: idle',
    'status.active': 'Swarm: {working}W/{waiting}I #{head}',
    'status.attention': 'Swarm: ! {count} alert(s) · {working}W #{head}',
    'status.done': 'Swarm: done #{head}',
    'status.tooltipIdle': 'Google Antigravity Swarm Bridge — no active swarm in current workspace.',
    'status.tooltipActive': '{title} — {working} working, {waiting} waiting, {killed} killed (board #{head}).',
    'notify.quotaTitle': 'AGY Swarm: Quota Exhausted (429)',
    'notify.quotaBody': '{member} hit quota limits in "{title}". Consider switching its model.',
    'notify.stallTitle': 'AGY Swarm: Stall Detected',
    'notify.stallBody': 'Stall reported in "{title}" at board #{seq}.',
    'notify.unmergedTitle': 'AGY Swarm: Unmerged Worktree Branch',
    'notify.unmergedBody': '{member} finished in "{title}" with unmerged commits or dirty files. Land before killing.',
    'notify.doneTitle': 'AGY Swarm: Completed',
    'notify.doneBody': '"{title}" posted [done] at board #{seq}.',
    'notify.narratorTitle': 'AGY Swarm: Narrator Alert',
    'notify.narratorBody': '{headline} — {detail}',
    'notify.auditCleanTitle': 'AGY Swarm: Worktree Audit Clean',
    'notify.auditCleanBody': 'All worker worktrees are clean and merged.',
    'notify.auditIssuesTitle': 'AGY Swarm: Worktree Audit Warnings',
    'notify.auditIssuesBody': '{unmerged} unmerged worktree(s), {collisions} file collision(s).',

    // Worker action responses
    'worker.refuseWorkingResume': 'Refused: {member} is currently working. Wait until it pauses or finishes before attaching a terminal.',
    'worker.noWorkspace': 'No active Orca workspace is focused.',
    'worker.noSwarm': 'No swarm is currently selected.',
    'worker.memberNotFound': 'Swarm member "{member}" was not found.',
    'worker.noCoordinatorTerminal': 'No Antigravity coordinator terminal found in the active workspace.',
    'worker.promptSent': 'Sent prompt to coordinator terminal.',
    'worker.promptPasted': 'Pasted prompt into coordinator terminal and focused it for review.',
    'worker.codexLaunched': 'Launched external Orca Codex review ({model} / {effort}).',
    'worker.presetLaunched': 'Launched preset "{preset}" in Antigravity.',
    'worker.wtTerminalOpened': 'Opened terminal in {member} worktree.',
    'worker.worktreeMissing': 'Worktree directory for "{member}" does not exist on disk.',
    'worker.worktreePromoted': 'Promoted {member} branch into Orca workspace.',
    'worker.fileOpened': 'Opened {path} in Orca editor.',
  },

  ru: {
    // General & Header
    'app.title': 'AGY Рой',
    'app.subtitle': 'Мост роя Google Antigravity',
    'header.scopeWorkspace': 'Проект',
    'header.scopeGlobal': 'Все активные',
    'header.selectSwarm': 'Выбрать рой',
    'header.noSwarms': 'Нет роёв',
    'header.refresh': 'Обновить',
    'header.launchPreset': 'Пресет',
    'header.codexReview': 'Ревью Codex',
    'header.codexReviewFull': 'Ревью Codex (Astra 6.2 XHigh)',
    'header.counts': '{working} в работе · {waiting} ждут · {killed} завершены',
    'header.headSeq': '#{seq}',
    'header.localeToggle': 'EN',

    // Tabs
    'tab.overview': 'Обзор',
    'tab.board': 'Доска',
    'tab.members': 'Агенты и Git',
    'tab.graph': 'Граф',

    // Attention strip
    'attention.title': 'Внимание',
    'attention.quota': 'Исчерпана квота 429 у {member}',
    'attention.stall': 'Обнаружено зависание роя',
    'attention.collision': 'Конфликт правок файла {file}',
    'attention.unmerged': 'Несмёрдженная ветка worktree у {member}',
    'attention.action.switchModel': 'Сменить модель',
    'attention.action.nudgeResume': 'Подтолкнуть / Продолжить',
    'attention.action.diff': 'Дифф',
    'attention.action.merge': 'Смержить',
    'attention.action.inspect': 'Инспектор',
    'attention.action.jump': 'К #{seq}',

    // Overview / Narrator
    'overview.title': 'Обзор роя',
    'overview.plainView': 'Текстовый вид',
    'overview.liveView': 'HTML-обзор Narrator',
    'overview.goal': 'Цель',
    'overview.phase': 'Фаза',
    'overview.attention': 'Требует внимания',
    'overview.workstreams': 'Направления работ',
    'overview.milestones': 'Вехи',
    'overview.risks': 'Риски',
    'overview.threads': 'Потоки',
    'overview.tasks': 'Задачи плана',
    'overview.feedbackAck': 'Подтверждения обратной связи Narrator',
    'overview.feedbackPlaceholder': 'Отправить заметку @narrator…',
    'overview.feedbackSend': 'Отправить @narrator',
    'overview.fallbackNotice': 'Пользовательский фрейм Narrator не ответил или не прошёл проверку — показан безопасный текстовый вид.',
    'overview.empty': 'Для этого роя ещё нет обзора Narrator или плана.',

    // Board tab
    'board.searchPlaceholder': 'Фильтр постов, @упоминаний, #seq…',
    'board.channelAll': 'Все каналы',
    'board.memberAll': 'Все агенты',
    'board.follow': 'Следить',
    'board.latest': 'Вниз',
    'board.unreadDivider': 'Новые сообщения',
    'board.empty': 'Нет сообщений, подходящих под текущие фильтры.',
    'board.jumpToSeq': 'Перейти к #{seq}',
    'board.doneBadge': 'готово',
    'board.stallBadge': 'застой',

    // Members & Git tab
    'members.showKilled': 'Показать завершённых ({count})',
    'members.hideKilled': 'Скрыть завершённых ({count})',
    'members.empty': 'В этом рое пока нет участников.',
    'members.status.working': 'Работает',
    'members.status.waiting': 'Ожидает',
    'members.status.stopped': 'Остановлен',
    'members.status.killed': 'Завершён',
    'members.status.error': 'Ошибка',
    'members.meta.steps': '{count} шаг.',
    'members.meta.posts': '{count} пост.',
    'members.meta.unread': '{count} непрочит.',
    'members.meta.addedBy': 'от {parent}',
    'members.worktree.title': 'Git Worktree ({mode})',
    'members.worktree.detached': 'detached HEAD',
    'members.worktree.ahead': '+{count} комм.',
    'members.worktree.behind': '-{count} позади',
    'members.worktree.dirty': '{count} измен.',
    'members.worktree.untracked': '{count} новых',
    'members.worktree.clean': 'чисто',
    'members.worktree.collision': 'Коллизия ({count})',
    'members.worktree.deleted': 'Директория worktree удалена с диска',
    'members.worktree.safeToKill': 'Все worktree чисты и влиты',
    'members.worktree.unsafeToKill': 'Есть невлитые изменения в {count} worktree',
    'members.action.transcript': 'Транскрипт',
    'members.action.terminal': 'Терминал (agy -r)',
    'members.action.terminalWorkingHint': 'Отключено, пока агент активно работает, чтобы не повредить состояние сессии.',
    'members.action.wtTerminal': 'Терминал WT',
    'members.action.diff': 'Дифф',
    'members.action.merge': 'Смержить',
    'members.action.cherryPick': 'Cherry-pick',
    'members.action.promote': 'В Orca WT',

    // Graph tab
    'graph.title': 'Граф коммуникаций',
    'graph.hideInactive': 'Скрыть неактивных',
    'graph.expandAll': 'Раскрыть @all',
    'graph.stepBack': 'Назад',
    'graph.play': 'Пуск',
    'graph.pause': 'Пауза',
    'graph.stepForward': 'Вперёд',
    'graph.live': 'Live',
    'graph.replay': 'Повтор #{seq} / #{head}',
    'graph.speed': 'Скорость',
    'graph.empty': 'Пока нет @упоминаний для построения графа.',
    'graph.allBadge': '@all {count}',

    // Prompt bar & Inspector drawer
    'prompt.placeholder': 'Сообщение в терминал координатора (@агент … или инструкция)…',
    'prompt.send': 'Отправить',
    'prompt.paste': 'Вставить и сфокусировать',
    'prompt.autoSend': 'Автоотправка',
    'drawer.close': 'Закрыть',
    'drawer.loading': 'Загрузка…',
    'drawer.transcriptTitle': 'Транскрипт: {member}',
    'drawer.diffTitle': 'Git-дифф: {member}',
    'drawer.emptySteps': 'Шагов транскрипта пока нет.',
    'drawer.emptyDiff': 'В этом worktree нет незакоммиченных или невлитых изменений.',
    'drawer.truncated': 'Вывод диффа сокращён для удобства чтения.',
    'drawer.changedFiles': 'Изменённые файлы ({count})',
    'drawer.openFile': 'Открыть',
    'drawer.recentPosts': 'Последние посты на доске',

    // Empty state & Presets
    'empty.title': 'Активный рой Antigravity не найден',
    'empty.description': 'Запустите /swarm в Antigravity или выберите один из мультимодельных пресетов для текущей рабочей области.',
    'preset.mixed-large-swarm.title': 'Смешанный рой Neon + Carbon',
    'preset.mixed-large-swarm.desc': 'Параллельные авторы + ревьюеры + монитор на gemini-4-neon-xhigh и gemini-4-carbon-high, затем ревью Codex Astra 6.2 XHigh.',
    'preset.architecture-review.title': 'Архитектурное и security-ревью',
    'preset.architecture-review.desc': 'Многоаспектный аудит (безопасность, производительность, корректность, Orca API, синтез).',
    'preset.bug-hunt.title': 'Параллельный поиск бага',
    'preset.bug-hunt.desc': 'Конкурирующие гипотезы первопричины + воспроизведение + минимальный фикс + верификатор.',

    // Status bar & Worker notifications
    'status.idle': 'Рой: ожидание',
    'status.active': 'Рой: {working}Р/{waiting}О #{head}',
    'status.attention': 'Рой: ! {count} пред. · {working}Р #{head}',
    'status.done': 'Рой: готово #{head}',
    'status.tooltipIdle': 'Мост роя Google Antigravity — в текущей рабочей области нет активного роя.',
    'status.tooltipActive': '{title} — {working} работают, {waiting} ждут, {killed} завершены (доска #{head}).',
    'notify.quotaTitle': 'AGY Рой: исчерпана квота (429)',
    'notify.quotaBody': 'У агента {member} закончилась квота в «{title}». Рекомендуется переключить модель.',
    'notify.stallTitle': 'AGY Рой: обнаружен застой',
    'notify.stallBody': 'Зафиксирован застой в «{title}» на сообщении #{seq}.',
    'notify.unmergedTitle': 'AGY Рой: невлитая ветка Worktree',
    'notify.unmergedBody': 'Агент {member} завершил работу в «{title}» с невлитыми коммитами или изменёнными файлами. Смержите перед удалением.',
    'notify.doneTitle': 'AGY Рой: работа завершена',
    'notify.doneBody': '«{title}» опубликовал [done] на сообщении #{seq}.',
    'notify.narratorTitle': 'AGY Рой: сигнал Narrator',
    'notify.narratorBody': '{headline} — {detail}',
    'notify.auditCleanTitle': 'AGY Рой: аудит worktree чист',
    'notify.auditCleanBody': 'Все рабочие копии агентов чисты и влиты.',
    'notify.auditIssuesTitle': 'AGY Рой: предупреждения аудита worktree',
    'notify.auditIssuesBody': 'Невлитых worktree: {unmerged}, коллизий файлов: {collisions}.',

    // Worker action responses
    'worker.refuseWorkingResume': 'Отказано: агент {member} сейчас активно работает. Дождитесь паузы или завершения перед подключением терминала.',
    'worker.noWorkspace': 'Нет активной рабочей области Orca.',
    'worker.noSwarm': 'Рой не выбран.',
    'worker.memberNotFound': 'Участник роя «{member}» не найден.',
    'worker.noCoordinatorTerminal': 'В активной рабочей области не найден терминал координатора Antigravity.',
    'worker.promptSent': 'Промпт отправлен в терминал координатора.',
    'worker.promptPasted': 'Промпт вставлен в терминал координатора и сфокусирован для проверки.',
    'worker.codexLaunched': 'Запущено внешнее ревью Orca Codex ({model} / {effort}).',
    'worker.presetLaunched': 'Запущен пресет «{preset}» в Antigravity.',
    'worker.wtTerminalOpened': 'Открыт терминал в worktree агента {member}.',
    'worker.worktreeMissing': 'Директория worktree агента «{member}» отсутствует на диске.',
    'worker.worktreePromoted': 'Ветка агента {member} перенесена в рабочую область Orca.',
    'worker.fileOpened': 'Открыт файл {path} в редакторе Orca.',
  },
}

export function t(
  locale: Locale | string | undefined,
  key: string,
  params?: TranslationParams
): string {
  const resolved = resolveLocale(locale)
  const template = TRANSLATIONS[resolved][key] ?? TRANSLATIONS.en[key] ?? key
  if (!params) return template
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, token: string) => {
    const value = params[token]
    return value === undefined || value === null ? match : String(value)
  })
}
