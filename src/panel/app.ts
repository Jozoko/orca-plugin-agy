/**
 * AGY Swarm Bridge — Orca HTML Panel Shell (`src/panel/app.ts`)
 *
 * Security invariants:
 * - Zero `innerHTML` usage with any untrusted data: all DOM nodes use
 *   `document.createElement`, `document.createTextNode`, and `textContent`.
 * - Zero external network requests and zero bare npm imports.
 * - Styled exclusively via `--orca-*` tokens in `./styles.css`.
 */

import { resolveLocale, t } from '../i18n'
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
} from '../protocol'
import { renderGraphView } from './graph'
import { renderOverviewView } from './narrator-frame'

type TabId = 'overview' | 'board' | 'members' | 'graph'
type ColorScheme = 'light' | 'dark'
type DrawerMode = 'transcript' | 'diff'

interface OverviewController {
  update(snapshot: SwarmSnapshotView | null, colorScheme: ColorScheme): void
  destroy(): void
}

interface GraphController {
  update(snapshot: SwarmSnapshotView | null): void
  destroy(): void
}

interface TreeRow {
  member: SwarmMemberView
  depth: number
  parentName: string | null
}

interface DrawerState {
  open: boolean
  mode: DrawerMode
  memberName: string
  loading: boolean
  error: string | null
  inspection: MemberInspectionResult | null
  diff: WorktreeDiffResult | null
}

const TAB_ORDER: readonly TabId[] = ['overview', 'board', 'members', 'graph']
const PRESET_IDS: readonly PresetId[] = ['mixed-large-swarm', 'architecture-review', 'bug-hunt']
const INLINE_TOKEN_RE = /(@(?:all|[A-Za-z0-9][A-Za-z0-9_-]{0,31})|#\d+\b)/g

const appRoot = document.getElementById('app')
const toastStack = document.getElementById('toast-stack')

let panelState: PanelViewState | null = null
let activeTab: TabId = 'overview'
let locale: Locale = resolveLocale(
  typeof orca !== 'undefined' && typeof orca.locale === 'string'
    ? orca.locale
    : typeof navigator !== 'undefined'
      ? navigator.language
      : 'en'
)
let colorScheme: ColorScheme = detectInitialColorScheme()

// Board state
let boardSearch = ''
let boardChannel = 'all'
let boardMember = 'all'
let boardFollow = true
let highlightedSeq: number | null = null
let highlightTimer: number | null = null
const lastSeenSeqBySwarm = new Map<string, number>()
let boardUnreadAnchorSeq: number | null = null

// Members state
let showKilled = false
let selectedMemberName: string | null = null

// Header / menu / prompt / busy state
let presetMenuOpen = false
let promptText = ''
let promptAutoSendOverride: boolean | null = null
let refreshing = false
let sendingPrompt = false
const busyKeys = new Set<string>()

// Drawer state
const drawer: DrawerState = {
  open: false,
  mode: 'transcript',
  memberName: '',
  loading: false,
  error: null,
  inspection: null,
  diff: null
}

// Persistent sub-view controllers & containers
let overviewController: OverviewController | null = null
let overviewMount: HTMLElement | null = null
let overviewMountedLocale: Locale | null = null
let overviewMountedSwarmId: string | null = null

let graphController: GraphController | null = null
let graphMount: HTMLElement | null = null
let graphMountedLocale: Locale | null = null
let graphMountedSwarmId: string | null = null

// DOM refs preserved across incremental updates
let headerEl: HTMLElement | null = null
let attentionEl: HTMLElement | null = null
let tabsEl: HTMLElement | null = null
let mainEl: HTMLElement | null = null
let promptBarEl: HTMLElement | null = null
let promptInputEl: HTMLTextAreaElement | null = null
let promptSendBtnEl: HTMLButtonElement | null = null
let drawerBackdropEl: HTMLElement | null = null
let boardPanelEl: HTMLElement | null = null
let boardFeedEl: HTMLElement | null = null
let boardLatestBtnEl: HTMLButtonElement | null = null
let membersPanelEl: HTMLElement | null = null
let overviewPanelEl: HTMLElement | null = null
let graphPanelEl: HTMLElement | null = null
let emptyStateEl: HTMLElement | null = null

const disposables: Array<{ dispose(): void }> = []

function detectInitialColorScheme(): ColorScheme {
  const root = document.documentElement
  if (root.classList.contains('light') || root.dataset.colorScheme === 'light') {
    return 'light'
  }
  if (root.classList.contains('dark') || root.dataset.colorScheme === 'dark') {
    return 'dark'
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }
  return 'dark'
}

function applyColorScheme(scheme: ColorScheme): void {
  colorScheme = scheme
  const root = document.documentElement
  root.dataset.colorScheme = scheme
  root.classList.toggle('light', scheme === 'light')
  root.classList.toggle('dark', scheme === 'dark')
  if (overviewController && panelState?.snapshot) {
    try {
      overviewController.update(panelState.snapshot, colorScheme)
    } catch {
      // Defensive: narrator frame handles its own fallback.
    }
  }
}

function applyLocale(next: Locale): void {
  locale = next
  document.documentElement.lang = next
  destroySubControllers()
  renderAll()
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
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

function getEffectiveAutoSend(): boolean {
  if (promptAutoSendOverride !== null) return promptAutoSendOverride
  return Boolean(panelState?.settings?.autoSendCoordinatorPrompts)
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

  // Fallback for any pure cycle outside roots.
  for (const m of sortMembers(visible)) {
    if (!visited.has(m.name)) {
      visit(m, 0, null)
    }
  }

  return rows
}

function getEffectiveAttentionItems(snapshot: SwarmSnapshotView | null): SystemAttentionItem[] {
  if (!snapshot) return []
  const items: SystemAttentionItem[] = [...snapshot.attention]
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
        if (wt && wt.aheadCount > 0) parts.push(`+${wt.aheadCount}`)
        if (wt && wt.dirtyCount > 0) parts.push(`${wt.dirtyCount} dirty`)
        if (wt && wt.untrackedCount > 0) parts.push(`${wt.untrackedCount} untracked`)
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
  if (!toastStack) return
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
  closeBtn.addEventListener('click', () => card.remove())

  card.append(textWrap, closeBtn)
  toastStack.append(card)

  const duration = typeof toast.durationMs === 'number' && toast.durationMs > 0 ? toast.durationMs : 4200
  window.setTimeout(() => {
    card.remove()
  }, duration)
}

function errorMessageOf(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message
  }
  return String(err)
}

function prefillCoordinatorPrompt(text: string): void {
  promptText = text
  if (promptInputEl) {
    promptInputEl.value = text
    promptInputEl.focus()
    promptInputEl.setSelectionRange(text.length, text.length)
  }
}

async function runWithBusy(key: string, fn: () => Promise<void>): Promise<void> {
  if (busyKeys.has(key)) return
  busyKeys.add(key)
  renderHeader()
  renderAttentionStrip()
  renderMembersTab()
  try {
    await fn()
  } finally {
    busyKeys.delete(key)
    renderHeader()
    renderAttentionStrip()
    renderMembersTab()
  }
}

// --- RPC Calls ---

async function fetchState(force = false): Promise<void> {
  if (typeof orca === 'undefined') return
  refreshing = true
  renderHeader()
  try {
    const next = await orca.plugin.request('swarm.getState', {
      force,
      scope: panelState?.scope,
      swarmId: panelState?.selectedSwarmId ?? undefined
    })
    applyPanelState(next)
  } catch (err) {
    showToast({ tone: 'danger', title: 'Failed to load swarm state', body: errorMessageOf(err) })
  } finally {
    refreshing = false
    renderHeader()
  }
}

async function setScope(scope: SwarmScope): Promise<void> {
  if (typeof orca === 'undefined') return
  if (panelState?.scope === scope) return
  await runWithBusy(`scope:${scope}`, async () => {
    try {
      const next = await orca.plugin.request('swarm.setScope', { scope })
      applyPanelState(next)
    } catch (err) {
      showToast({ tone: 'danger', title: 'Scope switch failed', body: errorMessageOf(err) })
    }
  })
}

async function selectSwarm(swarmId: string | null): Promise<void> {
  if (typeof orca === 'undefined') return
  await runWithBusy('selectSwarm', async () => {
    try {
      const next = await orca.plugin.request('swarm.selectSwarm', { swarmId })
      boardChannel = 'all'
      boardMember = 'all'
      boardFollow = true
      highlightedSeq = null
      selectedMemberName = null
      closeDrawer()
      applyPanelState(next)
    } catch (err) {
      showToast({ tone: 'danger', title: 'Failed to select swarm', body: errorMessageOf(err) })
    }
  })
}

async function launchPreset(presetId: PresetId): Promise<void> {
  if (typeof orca === 'undefined') return
  presetMenuOpen = false
  renderHeader()
  await runWithBusy(`preset:${presetId}`, async () => {
    try {
      const res = await orca.plugin.request('swarm.launchPreset', { presetId, locale })
      showToast({
        tone: res.ok ? 'success' : 'warning',
        title: t(locale, `preset.${presetId}.title`),
        body: res.message
      })
    } catch (err) {
      showToast({ tone: 'danger', title: t(locale, 'header.launchPreset'), body: errorMessageOf(err) })
    }
  })
}

async function launchCodexReview(): Promise<void> {
  if (typeof orca === 'undefined') return
  await runWithBusy('codexReview', async () => {
    try {
      const snapshot = panelState?.snapshot
      const changedFiles = snapshot?.worktreeAudit?.worktrees.flatMap((w) => w.changedFiles) ?? []
      const uniqueFiles = Array.from(new Set(changedFiles)).slice(0, 40)
      const res = await orca.plugin.request('swarm.launchCodexReview', {
        swarmId: snapshot?.id,
        changedFiles: uniqueFiles.length > 0 ? uniqueFiles : undefined,
        model: panelState?.settings?.codexReviewModel,
        effort: panelState?.settings?.codexReviewEffort,
        locale
      })
      showToast({
        tone: res.ok ? 'success' : 'warning',
        title: t(locale, 'header.codexReview'),
        body: res.message
      })
    } catch (err) {
      showToast({ tone: 'danger', title: t(locale, 'header.codexReview'), body: errorMessageOf(err) })
    }
  })
}

async function sendCoordinatorPrompt(promptOverride?: string, autoSendOverride?: boolean): Promise<void> {
  if (typeof orca === 'undefined') return
  const text = (promptOverride ?? promptText).trim()
  if (!text || sendingPrompt) return

  sendingPrompt = true
  updatePromptBarControls()
  try {
    const res = await orca.plugin.request('swarm.sendCoordinatorPrompt', {
      swarmId: panelState?.snapshot?.id,
      prompt: text,
      autoSend: autoSendOverride ?? getEffectiveAutoSend()
    })
    if (res.ok && promptOverride === undefined) {
      promptText = ''
      if (promptInputEl) promptInputEl.value = ''
    }
    showToast({
      tone: res.ok ? 'success' : 'warning',
      title: res.sent ? t(locale, 'prompt.send') : t(locale, 'prompt.paste'),
      body: res.message
    })
  } catch (err) {
    showToast({ tone: 'danger', title: t(locale, 'prompt.send'), body: errorMessageOf(err) })
  } finally {
    sendingPrompt = false
    updatePromptBarControls()
  }
}

async function openWorkerTerminal(member: SwarmMemberView): Promise<void> {
  if (typeof orca === 'undefined') return
  if (member.status === 'working') {
    showToast({
      tone: 'warning',
      title: member.name,
      body: t(locale, 'members.action.terminalWorkingHint')
    })
    return
  }
  await runWithBusy(`term:${member.name}`, async () => {
    try {
      const res = await orca.plugin.request('swarm.openWorkerTerminal', {
        swarmId: panelState?.snapshot?.id,
        memberName: member.name
      })
      showToast({
        tone: res.ok ? 'success' : 'warning',
        title: `${member.name} · ${t(locale, 'members.action.terminal')}`,
        body: res.message
      })
    } catch (err) {
      showToast({ tone: 'danger', title: member.name, body: errorMessageOf(err) })
    }
  })
}

async function openWorktreeTerminal(memberName: string): Promise<void> {
  if (typeof orca === 'undefined') return
  await runWithBusy(`wtTerm:${memberName}`, async () => {
    try {
      const res = await orca.plugin.request('swarm.worktreeTerminal', {
        swarmId: panelState?.snapshot?.id,
        memberName
      })
      showToast({
        tone: res.ok ? 'success' : 'warning',
        title: `${memberName} · ${t(locale, 'members.action.wtTerminal')}`,
        body: res.message
      })
    } catch (err) {
      showToast({ tone: 'danger', title: memberName, body: errorMessageOf(err) })
    }
  })
}

async function landWorktree(memberName: string, mode: 'merge' | 'cherry-pick'): Promise<void> {
  if (typeof orca === 'undefined') return
  await runWithBusy(`land:${mode}:${memberName}`, async () => {
    try {
      const res = await orca.plugin.request('swarm.worktreeLand', {
        swarmId: panelState?.snapshot?.id,
        memberName,
        mode
      })
      showToast({
        tone: res.ok ? 'success' : 'danger',
        title: `${memberName} · ${mode === 'merge' ? t(locale, 'members.action.merge') : t(locale, 'members.action.cherryPick')}`,
        body: res.error || res.summary
      })
      if (res.ok) {
        await fetchState(true)
      }
    } catch (err) {
      showToast({ tone: 'danger', title: memberName, body: errorMessageOf(err) })
    }
  })
}

async function promoteWorktree(memberName: string): Promise<void> {
  if (typeof orca === 'undefined') return
  await runWithBusy(`promote:${memberName}`, async () => {
    try {
      const res = await orca.plugin.request('swarm.worktreePromote', {
        swarmId: panelState?.snapshot?.id,
        memberName,
        open: true
      })
      showToast({
        tone: res.ok ? 'success' : 'warning',
        title: `${memberName} · ${t(locale, 'members.action.promote')}`,
        body: res.error || res.message
      })
    } catch (err) {
      showToast({ tone: 'danger', title: memberName, body: errorMessageOf(err) })
    }
  })
}

async function openFileInOrca(filePath: string, memberName?: string): Promise<void> {
  if (typeof orca === 'undefined') return
  try {
    const res = await orca.plugin.request('swarm.openFile', {
      path: filePath,
      workspaceId: panelState?.workspaceId ?? undefined,
      swarmId: panelState?.snapshot?.id,
      memberName
    })
    if (!res.ok) {
      showToast({ tone: 'warning', title: filePath, body: res.error || res.message })
    }
  } catch (err) {
    showToast({ tone: 'danger', title: filePath, body: errorMessageOf(err) })
  }
}

async function openInspectorDrawer(memberName: string, mode: DrawerMode): Promise<void> {
  drawer.open = true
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

  if (typeof orca === 'undefined') {
    drawer.loading = false
    renderDrawer()
    return
  }

  try {
    if (mode === 'transcript') {
      const result = await orca.plugin.request('swarm.inspectMember', {
        swarmId: panelState?.snapshot?.id,
        memberName,
        maxSteps: 60
      })
      if (drawer.open && drawer.memberName === memberName && drawer.mode === 'transcript') {
        drawer.inspection = result
      }
    } else {
      const result = await orca.plugin.request('swarm.worktreeDiff', {
        swarmId: panelState?.snapshot?.id,
        memberName,
        maxChars: 32000
      })
      if (drawer.open && drawer.memberName === memberName && drawer.mode === 'diff') {
        drawer.diff = result
      }
    }
  } catch (err) {
    if (drawer.open && drawer.memberName === memberName) {
      drawer.error = errorMessageOf(err)
    }
  } finally {
    if (drawer.open && drawer.memberName === memberName) {
      drawer.loading = false
      renderDrawer()
    }
  }
}

function closeDrawer(): void {
  if (!drawer.open) return
  drawer.open = false
  renderDrawer()
}

// --- Navigation helpers ---

function switchTab(next: TabId, focusTabButton = false): void {
  if (activeTab === next && !focusTabButton) return
  activeTab = next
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
  if (!panelState?.snapshot) return
  const exists = panelState.snapshot.posts.some((p) => p.seq === seq)
  if (!exists) {
    showToast({ tone: 'info', title: `#${seq}`, body: t(locale, 'board.empty') })
    return
  }

  // Clear filters if the target post would be hidden by active filters.
  const targetPost = panelState.snapshot.posts.find((p) => p.seq === seq)
  if (targetPost) {
    if (boardChannel !== 'all' && targetPost.channel !== boardChannel) boardChannel = 'all'
    if (boardMember !== 'all' && targetPost.agent !== boardMember) boardMember = 'all'
    if (boardSearch.trim()) boardSearch = ''
  }

  boardFollow = false
  highlightedSeq = seq
  if (highlightTimer !== null) window.clearTimeout(highlightTimer)
  highlightTimer = window.setTimeout(() => {
    highlightedSeq = null
    const oldEl = boardFeedEl?.querySelector('.board-post.is-highlighted')
    oldEl?.classList.remove('is-highlighted')
  }, 2400)

  switchTab('board')
  renderBoardTab()

  window.requestAnimationFrame(() => {
    const targetEl = boardFeedEl?.querySelector<HTMLElement>(`.board-post[data-seq="${seq}"]`)
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  })
}

function escapeAttrSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, '\\$&')
}

function focusMemberInTree(memberName: string, openTranscript = false): void {
  selectedMemberName = memberName
  const target = panelState?.snapshot?.members.find((m) => m.name === memberName)
  if (target && (target.killed || target.status === 'killed')) {
    showKilled = true
  }
  switchTab('members')
  renderMembersTab()
  window.requestAnimationFrame(() => {
    const card = membersPanelEl?.querySelector<HTMLElement>(
      `[data-member="${escapeAttrSelector(memberName)}"]`
    )
    card?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
  if (openTranscript) {
    void openInspectorDrawer(memberName, 'transcript')
  }
}

function scrollBoardToBottom(smooth = true): void {
  if (!boardFeedEl) return
  boardFeedEl.scrollTo({
    top: boardFeedEl.scrollHeight,
    behavior: smooth ? 'smooth' : 'auto'
  })
}

// --- Sub-view Mount/Update (panel-viz sibling modules) ---

function destroySubControllers(): void {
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
}

function handleOverviewAction(action: { type: string; target: string }): void {
  if (!action || typeof action.type !== 'string') return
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
      if (parsed.protocol === 'https:' && typeof orca !== 'undefined' && orca.shell?.openExternal) {
        void orca.shell.openExternal(parsed.toString())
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
  const trimmed = text.trim()
  if (!trimmed) return
  const formatted = /^@narrator\b/i.test(trimmed) ? trimmed : `@narrator user feedback: ${trimmed}`
  void sendCoordinatorPrompt(formatted)
}

function syncOverviewView(): void {
  if (!overviewMount) return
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
    overviewController = renderOverviewView(overviewMount, snapshot, {
      locale,
      colorScheme,
      onAction: handleOverviewAction,
      onFeedback: handleOverviewFeedback
    })
    overviewMountedLocale = locale
    overviewMountedSwarmId = snapshot.id
  } else {
    overviewController.update(snapshot, colorScheme)
  }
}

function syncGraphView(): void {
  if (!graphMount) return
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
    graphController = renderGraphView(graphMount, snapshot, {
      locale,
      onSelectMember: (name: string) => focusMemberInTree(name, true),
      onJumpSeq: (seq: number) => jumpToBoardSeq(seq)
    })
    graphMountedLocale = locale
    graphMountedSwarmId = snapshot.id
  } else {
    graphController.update(snapshot)
  }
}

// --- Rendering ---

function ensureShell(): void {
  if (!appRoot || headerEl) return
  appRoot.replaceChildren()
  appRoot.dataset.ready = 'true'

  headerEl = el('header', 'swarm-header')
  attentionEl = el('section', 'attention-strip')
  attentionEl.setAttribute('aria-label', t(locale, 'attention.title'))
  attentionEl.hidden = true

  tabsEl = el('div', 'swarm-tabs')
  tabsEl.setAttribute('role', 'tablist')

  mainEl = el('main', 'swarm-main')

  // Tab panels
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
  autoCheckbox.checked = getEffectiveAutoSend()
  autoCheckbox.addEventListener('change', () => {
    promptAutoSendOverride = autoCheckbox.checked
    updatePromptBarControls()
  })
  const autoSpan = el('span', undefined, t(locale, 'prompt.autoSend'))
  autoLabel.append(autoCheckbox, autoSpan)

  const hint = el('span', undefined, '@coordinator · Shift+Enter ↵')
  meta.append(autoLabel, hint)

  container.append(row, meta)
  promptInputEl = textarea
  promptSendBtnEl = sendBtn
  updatePromptBarControls()
}

function updatePromptBarControls(): void {
  if (promptInputEl) {
    promptInputEl.placeholder = t(locale, 'prompt.placeholder')
    promptInputEl.disabled = sendingPrompt
  }
  if (promptSendBtnEl) {
    const autoSend = getEffectiveAutoSend()
    promptSendBtnEl.textContent = autoSend ? t(locale, 'prompt.send') : t(locale, 'prompt.paste')
    promptSendBtnEl.disabled = sendingPrompt || promptText.trim().length === 0
  }
}

function renderHeader(): void {
  if (!headerEl) return
  headerEl.replaceChildren()

  const scope: SwarmScope = panelState?.scope ?? 'workspace'
  const swarms = panelState?.swarms ?? []
  const snapshot = panelState?.snapshot ?? null
  const counts = computeMemberCounts(snapshot, swarms, panelState?.selectedSwarmId ?? null)

  // Row 1: Scope toggle + live counts + locale toggle + refresh
  const topRow = el('div', 'header-row header-row-top')

  const scopeGroup = el('div', 'scope-toggle')
  scopeGroup.setAttribute('role', 'group')

  const wsBtn = el('button', `scope-btn${scope === 'workspace' ? ' active' : ''}`, t(locale, 'header.scopeWorkspace'))
  wsBtn.type = 'button'
  wsBtn.setAttribute('aria-pressed', String(scope === 'workspace'))
  wsBtn.addEventListener('click', () => void setScope('workspace'))

  const globalBtn = el('button', `scope-btn${scope === 'global' ? ' active' : ''}`, t(locale, 'header.scopeGlobal'))
  globalBtn.type = 'button'
  globalBtn.setAttribute('aria-pressed', String(scope === 'global'))
  globalBtn.addEventListener('click', () => void setScope('global'))

  scopeGroup.append(wsBtn, globalBtn)

  const counters = el('div', 'header-counters')
  if (snapshot || swarms.length > 0) {
    const workingPill = el('span', 'stat-pill working', `${counts.working}W`)
    workingPill.title = t(locale, 'header.counts', {
      working: counts.working,
      waiting: counts.waiting,
      killed: counts.killed
    })
    const waitingPill = el('span', 'stat-pill waiting', `${counts.waiting}I`)
    waitingPill.title = workingPill.title
    const killedPill = el('span', 'stat-pill killed', `${counts.killed}K`)
    killedPill.title = workingPill.title
    const seqPill = el('span', 'stat-pill seq', t(locale, 'header.headSeq', { seq: counts.headSeq }))
    counters.append(workingPill, waitingPill, killedPill, seqPill)
  }

  const inlineActions = el('div', 'header-actions-inline')
  const localeBtn = el('button', 'btn btn-xs', locale === 'en' ? 'EN / RU' : 'RU / EN')
  localeBtn.type = 'button'
  localeBtn.title = locale === 'en' ? 'Switch to Russian' : 'Переключить на английский'
  localeBtn.addEventListener('click', () => applyLocale(locale === 'en' ? 'ru' : 'en'))

  const refreshBtn = el('button', 'btn btn-xs', refreshing ? '…' : t(locale, 'header.refresh'))
  refreshBtn.type = 'button'
  refreshBtn.disabled = refreshing
  refreshBtn.addEventListener('click', () => void fetchState(true))

  inlineActions.append(localeBtn, refreshBtn)
  topRow.append(scopeGroup, counters, inlineActions)

  // Row 2: Swarm history <select> + Launch Preset dropdown + Codex Review button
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
    for (const sw of swarms) {
      const prefix = sw.active ? '● ' : '○ '
      const suffix = ` (#${sw.headSeq} · ${sw.memberCounts.working}W/${sw.memberCounts.waiting}I)`
      const opt = el('option', undefined, `${prefix}${sw.title || sw.id}${suffix}`)
      opt.value = sw.id
      if (sw.id === selectedId) opt.selected = true
      select.append(opt)
    }
    select.addEventListener('change', () => {
      void selectSwarm(select.value || null)
    })
  }

  // Launch Preset dropdown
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
      const switchBtn = el('button', 'btn btn-xs btn-danger', t(locale, 'attention.action.switchModel'))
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
      const nudgeBtn = el('button', 'btn btn-xs btn-warn', t(locale, 'attention.action.nudgeResume'))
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
      const inspectBtn = el('button', 'btn btn-xs btn-danger', t(locale, 'attention.action.inspect'))
      inspectBtn.type = 'button'
      inspectBtn.addEventListener('click', () => void openInspectorDrawer(memberName, 'transcript'))
      actions.append(inspectBtn)
    }

    if (typeof item.seq === 'number' && item.seq > 0) {
      const seqNum = item.seq
      const jumpBtn = el('button', 'btn btn-xs', t(locale, 'attention.action.jump', { seq: seqNum }))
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

    btn.append(document.createTextNode(def.label))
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

  const title = el('h2', 'empty-title', t(locale, 'empty.title'))
  const subtitle = el('p', 'empty-subtitle', t(locale, 'empty.description'))
  emptyStateEl.append(title, subtitle)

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
    el('span', 'preset-card-desc', 'orca orchestration worker-start · gpt-6.2-astra / xhigh')
  )
  codexCard.addEventListener('click', () => void launchCodexReview())
  grid.append(codexCard)

  emptyStateEl.append(grid)
}

function appendParsedPostText(container: HTMLElement, text: string, rosterNames: ReadonlySet<string>): void {
  INLINE_TOKEN_RE.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null

  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    const idx = match.index
    const token = match[0]
    if (idx > cursor) {
      container.append(document.createTextNode(text.slice(cursor, idx)))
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
        container.append(document.createTextNode(token))
      }
    }
    cursor = idx + token.length
  }

  if (cursor < text.length) {
    container.append(document.createTextNode(text.slice(cursor)))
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
  const hadFocusOnSearch =
    document.activeElement instanceof HTMLInputElement &&
    document.activeElement.classList.contains('search-input')
  const searchSelStart = hadFocusOnSearch ? (document.activeElement as HTMLInputElement).selectionStart : null
  const searchSelEnd = hadFocusOnSearch ? (document.activeElement as HTMLInputElement).selectionEnd : null

  boardPanelEl.replaceChildren()

  // Toolbar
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

  // Channel chips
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

  // Member filter chips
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

  // Filtered posts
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
    if (searchSelStart !== null && searchSelEnd !== null) {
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
    el('span', 'tag-badge neutral', t(locale, 'members.worktree.title', { mode: member.workspaceMode }))
  )

  if (!wt) {
    head.append(el('span', 'wt-sha', member.workspacePath ?? ''))
  } else if (!wt.exists) {
    head.append(el('span', 'wt-pill dirty', t(locale, 'members.worktree.deleted')))
  } else {
    head.append(
      el('span', 'wt-branch', wt.branch || t(locale, 'members.worktree.detached'))
    )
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
    if (wt.dirtyCount === 0 && wt.untrackedCount === 0 && wt.aheadCount === 0 && collisions.length === 0) {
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
  const canLand =
    Boolean(wt && wt.exists && wt.aheadCount > 0 && wt.dirtyCount === 0 && wt.untrackedCount === 0)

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

  // Toolbar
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
    const summaryText = audit.safeToKillAll
      ? t(locale, 'members.worktree.safeToKill')
      : t(locale, 'members.worktree.unsafeToKill', { count: audit.unmergedMembers.length })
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
          el('span', 'tag-badge neutral', t(locale, 'members.meta.addedBy', { parent: row.parentName }))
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

      // Shimmering activity line
      if (m.activity) {
        const actEl = el(
          'div',
          `member-activity${m.status === 'working' ? ' is-shimmer' : ''}`,
          m.activity
        )
        actEl.title = m.activity
        node.append(actEl)
      }

      // Quota or error callout
      if (m.quotaExhausted || m.lastError) {
        const failBar = el('div', 'member-failure')
        const failText = m.quotaExhausted
          ? t(locale, 'attention.quota', { member: m.name })
          : m.lastError ?? ''
        failBar.append(el('span', undefined, failText))
        if (m.quotaExhausted) {
          const switchBtn = el('button', 'btn btn-xs btn-danger', t(locale, 'attention.action.switchModel'))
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

      // Core member buttons
      const actions = el('div', 'member-actions')
      const transcriptBtn = el('button', 'btn btn-xs', t(locale, 'members.action.transcript'))
      transcriptBtn.type = 'button'
      transcriptBtn.addEventListener('click', () => void openInspectorDrawer(m.name, 'transcript'))

      const termBtn = el('button', 'btn btn-xs', t(locale, 'members.action.terminal'))
      termBtn.type = 'button'
      const isWorking = m.status === 'working'
      termBtn.disabled = isWorking || busyKeys.has(`term:${m.name}`)
      if (isWorking) {
        termBtn.title = t(locale, 'members.action.terminalWorkingHint')
      }
      termBtn.addEventListener('click', () => void openWorkerTerminal(m))

      actions.append(transcriptBtn, termBtn)
      node.append(actions)

      // Worktree Card for share / branch workers (or any member carrying worktree status)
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
  if (memberObj) subParts.push(memberObj.status)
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
  refreshBtn.addEventListener('click', () => void openInspectorDrawer(drawer.memberName, drawer.mode))

  const closeBtn = el('button', 'btn btn-xs', t(locale, 'drawer.close'))
  closeBtn.type = 'button'
  closeBtn.addEventListener('click', closeDrawer)
  headActions.append(refreshBtn, closeBtn)

  header.append(titleGroup, headActions)
  panel.append(header)

  // Mode switcher inside drawer if member has worktree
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

function renderTranscriptDrawerBody(body: HTMLElement, data: MemberInspectionResult | null): void {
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
    errCard.append(el('p', 'step-text', data.error))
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

  if (promptBarEl) {
    buildPromptBar(promptBarEl)
  }
  renderDrawer()
}

function applyPanelState(next: PanelViewState): void {
  const prevSwarmId = panelState?.snapshot?.id ?? null
  const nextSwarmId = next.snapshot?.id ?? null
  panelState = next

  if (next.snapshot) {
    if (!lastSeenSeqBySwarm.has(next.snapshot.id)) {
      lastSeenSeqBySwarm.set(next.snapshot.id, next.snapshot.headSeq)
    } else if (activeTab === 'board' && boardFollow) {
      markBoardRead(next.snapshot)
    }
  }

  if (prevSwarmId !== nextSwarmId) {
    boardChannel = 'all'
    boardMember = 'all'
    highlightedSeq = null
    boardUnreadAnchorSeq = null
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
    renderEmptyState()
  }

  updatePromptBarControls()
  if (drawer.open) renderDrawer()
}

// --- Bootstrap ---

function init(): void {
  applyColorScheme(colorScheme)
  document.documentElement.lang = locale
  ensureShell()
  renderHeader()
  syncVisibleTabPanel()
  renderEmptyState()

  // Close preset dropdown on outside click; close dropdown/drawer on Escape
  document.addEventListener('click', () => {
    if (presetMenuOpen) {
      presetMenuOpen = false
      renderHeader()
    }
  })

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (drawer.open) {
        closeDrawer()
      } else if (presetMenuOpen) {
        presetMenuOpen = false
        renderHeader()
      }
    }
  })

  if (typeof orca !== 'undefined') {
    disposables.push(
      orca.on('theme', ({ colorScheme: nextScheme }) => {
        applyColorScheme(nextScheme)
      })
    )
    disposables.push(
      orca.plugin.on('swarm.stateChanged', (nextState) => {
        applyPanelState(nextState)
      })
    )
    disposables.push(
      orca.plugin.on('swarm.toast', (toast) => {
        showToast(toast)
      })
    )
  }

  window.addEventListener('beforeunload', () => {
    destroySubControllers()
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // ignore
      }
    }
  })

  void fetchState(false)
}

init()
