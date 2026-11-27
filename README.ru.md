# AGY Swarm Bridge (`agy-swarm`)

> [English](./README.md) | **Русский**

**AGY Swarm Bridge** — нативный плагин для [Orca](https://github.com/orca-hq) (Manifest v2, `trusted-worker` + HTML-панель + MCP-сервер), объединяющий мультиагентные сессии **Google Antigravity (`/swarm`)** с боковой панелью Orca, терминалами, git worktree, строкой состояния, уведомлениями и внешним код-ревью Codex.

## Основные возможности

- **Живая панель управления AGY `/swarm`** в правой боковой панели Orca (автоматическая поддержка светлой и тёмной тем через токены `--orca-*`, полная локализация на русский и английский):
  - **Обзор (Overview)**: отображение целей и потоков из `plan.json` и сводки из `view.json` в безопасном текстовом виде (Plain View), а также изолированный хост `<iframe sandbox="allow-scripts">` для кастомного `view.html` от Narrator со строгим CSP, лимитами размера/частоты сообщений и автоматическим откатом через 3 секунды.
  - **Доска (Board)**: инкрементальная лента `board.jsonl` с фильтрами по каналам и участникам, поиском, режимом слежения (`Follow` / `Latest`), кликабельными ссылками `#seq`, метками `@mention` и разделителем непрочитанных сообщений.
  - **Агенты и Git (Members & Git)**: иерархическое дерево по `added_by`, статусы, бейджи моделей (`neon-xhigh` / `carbon-high`), счётчики шагов/постов/непрочитанного, индикатор активности, безопасное подключение терминала (`agy -r`, блокируется пока агент активно работает) и карточки **Git Worktree**.
  - **Граф (Graph)**: интерактивный детерминированный SVG-граф `@mention`-связей с переключателями «Скрыть неактивных» / «Раскрыть `@all`» и режимом **воспроизведения по шагам (`#1..#head`, `1x/2x/4x`)**.
- **Мост для эфемерных Git Worktree (`share` / `branch`)**:
  - Кроссплатформенная нормализация путей AGY (`/C:/...`, `file:///...` на Windows и POSIX).
  - Аудит незакоммиченных изменений, коммитов `+ahead` / `-behind`, **коллизий файлов** между агентами и **рисков потери ветки** перед `swarm kill`.
  - Выдвижная панель **Git-диффа** с открытием файлов прямо в редакторе Orca, открытие терминала в папке worktree, безопасные **`Merge`** и **`Cherry-pick`** (с автоматическим `--abort` при конфликте) и перенос ветки в рабочую область Orca (**Promote to Orca WT**).
- **Готовые мультимодельные пресеты и внешнее ревью Codex**:
  - **Смешанный рой (Mixed Swarm)**: параллельные авторы + ревьюеры + монитор застоя на связке `gemini-4-neon-xhigh` и `gemini-4-carbon-high` с инструкциями `agy-fast --cli`.
  - **Архитектурное и security-ревью** и **Параллельный поиск бага**.
  - Запуск внешнего **Orca Codex Review** (`gpt-6.2-astra` с усилием `xhigh` по умолчанию; горячая клавиша `Mod+Alt+Shift+R`).
- **Сторожевой монитор, строка состояния и уведомления**:
  - Живой индикатор в строке состояния (`agy-swarm-status`) со счётчиками и статусом тревог.
  - Дедуплицированные уведомления об исчерпании квоты (`429`), застое (`[stall]`), коллизиях файлов, невлитых `share`-ветках у завершившихся агентов, критических сигналах Narrator и завершении роя (`[done]`).
- **Автономный MCP-сервер без зависимостей (`agy_swarm_bridge`) и режим `--cli`**:
  - Доступен агентам Orca (`agy`, Claude Code, Codex, OpenCode) по stdio JSON-RPC (line-delimited и `Content-Length`), а также напрямую через `--cli` для воркеров роя.

## Требования

- **Orca** `>= 1.4.276`
- **Node.js** `>= 22.13.0`
- **Google Antigravity CLI (`agy`)** для запуска сессий `/swarm`

## Установка

### Из Git-репозитория
```bash
orca plugin install https://github.com/Jozoko/orca-plugin-agy
orca plugin enable Jozoko.agy-swarm --approve # для локальной установки используйте `local.agy-swarm`
```

### Локальная разработка
```bash
git clone https://github.com/Jozoko/orca-plugin-agy.git
cd orca-plugin-agy
npm run build:mcp
orca plugin types .
orca plugin dev load .
```

## Команды и горячие клавиши

| ID команды | Название | Область | Клавиши |
| --- | --- | --- | --- |
| `agy-swarm.openPanel` | AGY Swarm: Refresh & Update Status | Глобально | — |
| `agy-swarm.preset.mixedSwarm` | AGY Swarm: Launch Mixed Swarm (Neon XHigh + Carbon High + Reviewers) | Проект | — |
| `agy-swarm.preset.codeReview` | AGY Swarm: Launch Architecture & Security Review Swarm | Проект | — |
| `agy-swarm.preset.bugHunt` | AGY Swarm: Launch Parallel Bug Investigation Swarm | Проект | — |
| `agy-swarm.codexReview` | AGY Swarm: Run External Orca Codex Review (GPT-6.2-Astra XHigh) | Проект | `Mod+Alt+Shift+R` |
| `agy-swarm.auditWorktrees` | AGY Swarm: Audit Worker Share/Branch Worktrees | Проект | — |

## Настройки

| Ключ | Тип | По умолчанию | Описание |
| --- | --- | --- | --- |
| `autoSendCoordinatorPrompts` | `boolean` | `false` | Автоматически нажимать Enter при отправке промптов координатору. При `false` текст вставляется в терминал и фокусируется для проверки. |
| `notificationsLevel` | `enum` (`critical` \| `all` \| `off`) | `"critical"` | Уровень системных уведомлений Orca от роя. |
| `includeAgyFastBootstrap` | `boolean` | `true` | Добавлять инструкции по `agy-fast --cli` и раздельному владению файлами в промпты пресетов. |
| `codexReviewModel` | `string` | `"gpt-6.2-astra"` | Модель для внешнего запуска Orca Codex Review. |
| `codexReviewEffort` | `enum` (`low` \| `medium` \| `high` \| `xhigh`) | `"xhigh"` | Уровень рассуждений для внешнего ревью Codex. |
| `customWorkerBootstrap` | `string` (многострочный) | `""` | Дополнительные инструкции, добавляемые в генерируемые промпты и брифы воркеров. |

## MCP-сервер (`agy_swarm_bridge`) и режим `--cli`

Orca автоматически подключает MCP-сервер `agy_swarm_bridge` через безопасный к чужому `cwd` загрузчик (автоматически синхронизируется в `~/.gemini/agy-swarm-bridge/mcp-server.mjs` при активации плагина, с резервным поиском в каталогах плагинов Orca и без обращений к `process.cwd()`) с 5 инструментами:

- `swarm_list` — поиск активных и исторических роёв AGY в `~/.gemini/*/brain/`.
- `swarm_snapshot` — компактный (`<= 16 КБ`) снимок состава роя, хвоста доски, каналов, упоминаний и предупреждений.
- `swarm_worker_transcript` — последние шаги транскрипта, вызовы инструментов и ошибки указанного агента.
- `swarm_worktree_audit` — аудит git worktree (`share`/`branch`): грязные файлы, коммиты впереди, коллизии и флаг `safeToKillAll`.
- `swarm_brief_builder` — генератор структурированных брифов для воркеров с автообнаружением пути `agy-fast`.

Прямой запуск из командной строки (`--cli`):

```bash
node dist/mcp-server.mjs --cli list --json
node dist/mcp-server.mjs --cli snapshot --workspace . --json
node dist/mcp-server.mjs --cli transcript --member worker-name --json
node dist/mcp-server.mjs --cli audit --workspace . --json
```

## Гарантии безопасности и надёжности

- **Без инъекций в оболочку**: все вызовы `git` выполняются только через `execFile('git', [...], { windowsHide: true })` с массивом аргументов.
- **Безопасность для WSL и SSH**: хук `agent.launch.before` укладывается с запасом в лимит 2 с и никогда не модифицирует запуски в WSL (`\\wsl.localhost\`, `\\wsl$\`), SSH (`ssh:`) или `runtime:`.
- **Защита активных сессий**: `agent.resume` блокируется, если участник роя находится в состоянии `working`.
- **Безопасный откат Git**: `merge` и `cherry-pick` выполняют `--abort` при конфликте и отказываются работать при грязном рабочем дереве.
- **Защита интерфейса**: текст от агентов выводится строго через `textContent` (без небезопасного `innerHTML`), а iframe Narrator изолирован флагом `sandbox="allow-scripts"` (без `allow-same-origin`).

## Запрашиваемые разрешения

`workspace:read`, `workspace:write`, `workspace:create`, `agent:read`, `agent:launch`, `terminal:send`, `notifications:show`, `storage:own`, `settings:own`.

## Проверка и тестирование

```bash
npm run build:mcp
orca plugin types .
npm run typecheck
npm run validate
npm run test
npm run check
```

## Лицензия

[MIT](./LICENSE) © 2026 Jozoko
