import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import type { OrcaFrameApi } from 'orca/frame'
import type {
  MemberInspectionResult,
  PanelViewState,
  SwarmSnapshotView,
  SwarmToastEvent,
  WorktreeDiffResult
} from '../src/protocol.ts'

;(globalThis as { __AGY_PANEL_TEST__?: boolean }).__AGY_PANEL_TEST__ = true

import { mountPanelApp } from '../src/panel/app.ts'

// --- Zero-dependency minimal DOM shim for exercising the real HTML panel in Node ---

type Listener = (ev: any) => void

class FakeClassList {
  private readonly owner: FakeElement
  constructor(owner: FakeElement) {
    this.owner = owner
  }
  private tokens(): Set<string> {
    const raw = this.owner.className.trim()
    return new Set(raw ? raw.split(/\s+/) : [])
  }
  private commit(set: Set<string>): void {
    this.owner.className = Array.from(set).join(' ')
  }
  add(...names: string[]): void {
    const set = this.tokens()
    for (const n of names) if (n) set.add(n)
    this.commit(set)
  }
  remove(...names: string[]): void {
    const set = this.tokens()
    for (const n of names) set.delete(n)
    this.commit(set)
  }
  toggle(name: string, force?: boolean): boolean {
    const set = this.tokens()
    const shouldHave = force !== undefined ? force : !set.has(name)
    if (shouldHave) set.add(name)
    else set.delete(name)
    this.commit(set)
    return shouldHave
  }
  contains(name: string): boolean {
    return this.tokens().has(name)
  }
}

class FakeStyle {
  private readonly props = new Map<string, string>()
  color = ''
  marginTop = ''
  width = ''
  display = ''
  flexDirection = ''
  flex = ''
  minHeight = ''
  overflow = ''
  colorScheme = ''

  setProperty(name: string, value: string): void {
    this.props.set(name, String(value))
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? ''
  }
}

abstract class FakeNode {
  ownerDocument: FakeDocument
  parentNode: FakeElement | null = null
  childNodes: FakeNode[] = []

  constructor(doc: FakeDocument) {
    this.ownerDocument = doc
  }

  abstract get textContent(): string
  abstract set textContent(val: string)
}

class FakeText extends FakeNode {
  data: string
  constructor(doc: FakeDocument, text: string) {
    super(doc)
    this.data = String(text)
  }
  get textContent(): string {
    return this.data
  }
  set textContent(val: string) {
    this.data = String(val)
  }
}

function toKebabAttr(prop: string): string {
  return 'data-' + prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
}

class FakeElement extends FakeNode {
  readonly tagName: string
  readonly namespaceURI: string | null
  readonly style = new FakeStyle()
  readonly classList: FakeClassList
  readonly dataset: Record<string, string | undefined>
  private readonly attrs = new Map<string, string>()
  private readonly listeners = new Map<string, Set<Listener>>()

  hidden = false
  disabled = false
  checked = false
  selected = false
  value = ''
  type = ''
  rows = 1
  placeholder = ''
  title = ''
  tabIndex = 0
  min = ''
  max = ''
  clientWidth = 760
  clientHeight = 460
  scrollHeight = 400
  scrollTop = 0
  private _srcdoc = ''
  contentWindow: { id: string; posted: unknown[]; postMessage: (msg: unknown, targetOrigin?: string) => void } | null = null

  constructor(doc: FakeDocument, tagName: string, namespaceURI: string | null = null) {
    super(doc)
    this.tagName = namespaceURI ? tagName : tagName.toUpperCase()
    this.namespaceURI = namespaceURI
    this.classList = new FakeClassList(this)

    const self = this
    this.dataset = new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined
          return self.attrs.get(toKebabAttr(prop))
        },
        set(_t, prop, val) {
          if (typeof prop !== 'string') return false
          const attr = toKebabAttr(prop)
          if (val === undefined) self.attrs.delete(attr)
          else self.attrs.set(attr, String(val))
          return true
        }
      }
    )

    if (this.tagName === 'IFRAME') {
      const posted: unknown[] = []
      this.contentWindow = {
        id: `iframe-win-${++doc.iframeSeq}`,
        posted,
        postMessage(msg: unknown) {
          posted.push(msg)
        }
      }
    }
  }

  get srcdoc(): string {
    return this._srcdoc
  }

  set srcdoc(val: string) {
    this._srcdoc = String(val)
  }

  get innerHTML(): string {
    return ''
  }

  set innerHTML(_val: string) {
    this.ownerDocument.innerHtmlWriteCount += 1
    throw new Error('Forbidden innerHTML assignment in panel DOM')
  }

  get id(): string {
    return this.attrs.get('id') ?? ''
  }

  set id(val: string) {
    if (val) this.attrs.set('id', String(val))
    else this.attrs.delete('id')
  }

  get className(): string {
    return this.attrs.get('class') ?? ''
  }

  set className(val: string) {
    if (val) this.attrs.set('class', String(val))
    else this.attrs.delete('class')
  }

  get lang(): string {
    return this.attrs.get('lang') ?? ''
  }

  set lang(val: string) {
    if (val) this.attrs.set('lang', String(val))
    else this.attrs.delete('lang')
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }

  set textContent(val: string) {
    this.replaceChildren()
    if (val !== '') {
      this.appendChild(new FakeText(this.ownerDocument, String(val)))
    }
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) {
      child.parentNode.removeChild(child)
    }
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  append(...items: Array<FakeNode | string>): void {
    for (const item of items) {
      if (typeof item === 'string') {
        this.appendChild(new FakeText(this.ownerDocument, item))
      } else {
        this.appendChild(item)
      }
    }
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }

  replaceChildren(...items: Array<FakeNode | string>): void {
    for (const c of this.childNodes) {
      c.parentNode = null
    }
    this.childNodes = []
    this.append(...items)
  }

  remove(): void {
    if (this.parentNode) {
      this.parentNode.removeChild(this)
    }
  }

  focus(): void {
    this.ownerDocument.activeElement = this
  }

  setSelectionRange(_start: number, _end: number): void {}
  scrollTo(_opts?: unknown): void {}
  scrollIntoView(_opts?: unknown): void {}

  addEventListener(type: string, cb: Listener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(cb)
  }

  removeEventListener(type: string, cb: Listener): void {
    this.listeners.get(type)?.delete(cb)
  }

  dispatchEvent(ev: { type: string; bubbles?: boolean; [key: string]: any }): boolean {
    const eventObj: {
      type: string
      bubbles?: boolean
      target: FakeElement
      currentTarget: FakeElement
      defaultPrevented: boolean
      propagationStopped: boolean
      preventDefault(): void
      stopPropagation(): void
      [key: string]: any
    } = {
      target: this as FakeElement,
      currentTarget: this as FakeElement,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this.propagationStopped = true
      },
      ...ev
    }
    const handlers = Array.from(this.listeners.get(eventObj.type) ?? [])
    for (const fn of handlers) {
      fn(eventObj)
    }
    if (!eventObj.propagationStopped && this.parentNode && eventObj.bubbles !== false) {
      let cur: FakeElement | null = this.parentNode
      while (cur && !eventObj.propagationStopped) {
        eventObj.currentTarget = cur
        for (const fn of Array.from(cur.listeners.get(eventObj.type) ?? [])) {
          fn(eventObj)
        }
        cur = cur.parentNode
      }
      if (!eventObj.propagationStopped) {
        this.ownerDocument.dispatchDirect(eventObj)
      }
    }
    return !eventObj.defaultPrevented
  }

  click(): void {
    if (this.disabled) return
    if (this.tagName === 'INPUT' && this.type === 'checkbox') {
      this.checked = !this.checked
      this.dispatchEvent({ type: 'click', bubbles: true })
      this.dispatchEvent({ type: 'change', bubbles: true })
      return
    }
    this.dispatchEvent({ type: 'click', bubbles: true })
  }

  querySelector<T = FakeElement>(selector: string): T | null {
    const all = this.querySelectorAll<T>(selector)
    return all[0] ?? null
  }

  querySelectorAll<T = FakeElement>(selector: string): T[] {
    const parts = selector.trim().split(/\s+/).filter(Boolean)
    if (parts.length === 0) return []

    let candidates: FakeElement[] = collectDescendants(this)
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      if (i === 0) {
        candidates = candidates.filter((el) => matchesSimpleSelector(el, part))
      } else {
        const nextSet = new Set<FakeElement>()
        for (const anc of candidates) {
          for (const desc of collectDescendants(anc)) {
            if (matchesSimpleSelector(desc, part)) nextSet.add(desc)
          }
        }
        candidates = Array.from(nextSet)
      }
    }
    return candidates as unknown as T[]
  }
}

function collectDescendants(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = []
  const visit = (node: FakeElement): void => {
    for (const child of node.childNodes) {
      if (child instanceof FakeElement) {
        out.push(child)
        visit(child)
      }
    }
  }
  visit(root)
  return out
}

function matchesSimpleSelector(el: FakeElement, sel: string): boolean {
  let rem = sel
  // Extract attribute selectors [k="v"] or [k]
  const attrChecks: Array<{ key: string; val: string | null }> = []
  rem = rem.replace(/\[([A-Za-z0-9_-]+)(?:="((?:\\.|[^"])*)")?\]/g, (_m, k: string, v?: string) => {
    attrChecks.push({
      key: k,
      val: v !== undefined ? v.replace(/\\(["\\])/g, '$1') : null
    })
    return ''
  })

  let idCheck: string | null = null
  rem = rem.replace(/#([A-Za-z0-9_-]+)/g, (_m, idVal: string) => {
    idCheck = idVal
    return ''
  })

  const classChecks: string[] = []
  rem = rem.replace(/\.([A-Za-z0-9_-]+)/g, (_m, clsVal: string) => {
    classChecks.push(clsVal)
    return ''
  })

  const tagCheck = rem.trim()
  if (tagCheck && el.tagName.toLowerCase() !== tagCheck.toLowerCase()) {
    return false
  }
  if (idCheck !== null && el.id !== idCheck) {
    return false
  }
  for (const cls of classChecks) {
    if (!el.classList.contains(cls)) return false
  }
  for (const a of attrChecks) {
    if (a.val === null) {
      if (!el.hasAttribute(a.key)) return false
    } else if (el.getAttribute(a.key) !== a.val) {
      return false
    }
  }
  return true
}

class FakeWindow {
  private readonly listeners = new Map<string, Set<Listener>>()
  readonly themeVars = new Map<string, string>([
    ['--orca-background', 'rgb(13, 17, 23)'],
    ['--orca-foreground', 'rgb(230, 237, 243)'],
    ['--orca-card', 'rgb(22, 27, 34)'],
    ['--orca-border', 'rgb(48, 54, 61)'],
    ['--orca-primary', 'rgb(88, 166, 255)'],
    ['--orca-muted-foreground', 'rgb(139, 148, 158)'],
    ['--orca-destructive', 'rgb(248, 81, 73)']
  ])

  addEventListener(type: string, cb: Listener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(cb)
  }

  removeEventListener(type: string, cb: Listener): void {
    this.listeners.get(type)?.delete(cb)
  }

  dispatchEvent(ev: Record<string, any>): void {
    for (const fn of Array.from(this.listeners.get(ev.type) ?? [])) {
      fn(ev)
    }
  }

  listenerCount(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0
    let total = 0
    for (const s of this.listeners.values()) total += s.size
    return total
  }

  matchMedia(_query: string): { matches: boolean } {
    return { matches: false }
  }

  getComputedStyle(_el: FakeElement): { getPropertyValue(name: string): string } {
    const vars = this.themeVars
    return {
      getPropertyValue(name: string): string {
        return vars.get(name) ?? ''
      }
    }
  }

  requestAnimationFrame(cb: () => void): number {
    cb()
    return 1
  }
}

class FakeDocument {
  readonly defaultView = new FakeWindow()
  readonly documentElement: FakeElement
  readonly head: FakeElement
  readonly body: FakeElement
  activeElement: FakeElement | null = null
  iframeSeq = 0
  innerHtmlWriteCount = 0
  private readonly docListeners = new Map<string, Set<Listener>>()

  constructor() {
    this.documentElement = new FakeElement(this, 'html')
    this.head = new FakeElement(this, 'head')
    this.body = new FakeElement(this, 'body')
    this.documentElement.append(this.head, this.body)

    const app = new FakeElement(this, 'div')
    app.id = 'app'
    app.className = 'swarm-shell'
    const toastStack = new FakeElement(this, 'div')
    toastStack.id = 'toast-stack'
    toastStack.className = 'toast-stack'
    this.body.append(app, toastStack)
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag)
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(this, tag, ns)
  }

  createTextNode(text: string): FakeText {
    return new FakeText(this, text)
  }

  getElementById(id: string): FakeElement | null {
    return this.documentElement.querySelector(`#${id}`)
  }

  querySelector<T = FakeElement>(sel: string): T | null {
    return this.documentElement.querySelector<T>(sel)
  }

  querySelectorAll<T = FakeElement>(sel: string): T[] {
    return this.documentElement.querySelectorAll<T>(sel)
  }

  addEventListener(type: string, cb: Listener): void {
    let set = this.docListeners.get(type)
    if (!set) {
      set = new Set()
      this.docListeners.set(type, set)
    }
    set.add(cb)
  }

  removeEventListener(type: string, cb: Listener): void {
    this.docListeners.get(type)?.delete(cb)
  }

  dispatchDirect(ev: Record<string, any>): void {
    for (const fn of Array.from(this.docListeners.get(ev.type) ?? [])) {
      fn(ev)
    }
  }

  listenerCount(type?: string): number {
    if (type) return this.docListeners.get(type)?.size ?? 0
    let total = 0
    for (const s of this.docListeners.values()) total += s.size
    return total
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

function createMockOrca(options: {
  locale?: string
  onRequest?: (method: string, params: any) => Promise<any> | any
}) {
  const frameListeners = new Map<string, Set<Listener>>()
  const pluginListeners = new Map<string, Set<Listener>>()
  const requests: Array<{ method: string; params: any }> = []
  const openedExternalUrls: string[] = []

  const api = {
    api: { major: 1, minor: 10 },
    locale: options.locale ?? 'en-US',
    on(event: string, handler: Listener) {
      let set = frameListeners.get(event)
      if (!set) {
        set = new Set()
        frameListeners.set(event, set)
      }
      set.add(handler)
      return {
        dispose() {
          set?.delete(handler)
        }
      }
    },
    plugin: {
      async request(method: string, params?: any) {
        requests.push({ method, params })
        if (options.onRequest) {
          return await options.onRequest(method, params)
        }
        throw new Error(`Unhandled request: ${method}`)
      },
      on(event: string, handler: Listener) {
        let set = pluginListeners.get(event)
        if (!set) {
          set = new Set()
          pluginListeners.set(event, set)
        }
        set.add(handler)
        return {
          dispose() {
            set?.delete(handler)
          }
        }
      }
    },
    shell: {
      async openExternal(url: string) {
        openedExternalUrls.push(url)
        return { opened: true }
      }
    }
  }

  return {
    orca: api as unknown as OrcaFrameApi,
    requests,
    openedExternalUrls,
    emitTheme(colorScheme: 'light' | 'dark') {
      for (const fn of Array.from(frameListeners.get('theme') ?? [])) {
        fn({ colorScheme })
      }
    },
    emitStateChanged(state: PanelViewState) {
      for (const fn of Array.from(pluginListeners.get('swarm.stateChanged') ?? [])) {
        fn(state)
      }
    },
    emitToast(toast: SwarmToastEvent) {
      for (const fn of Array.from(pluginListeners.get('swarm.toast') ?? [])) {
        fn(toast)
      }
    },
    subscriptionCount(): number {
      let count = 0
      for (const s of frameListeners.values()) count += s.size
      for (const s of pluginListeners.values()) count += s.size
      return count
    }
  }
}

function makeSnapshot(id: string, title: string, extra?: Partial<SwarmSnapshotView>): SwarmSnapshotView {
  return {
    id,
    title,
    workspacePaths: ['/repo/project'],
    primaryWorkspacePath: '/repo/project',
    active: true,
    headSeq: 3,
    updatedAt: 1795800000000,
    channels: ['main'],
    members: [
      {
        name: 'coordinator',
        conversationId: `conv-${id}-coord`,
        role: 'coordinator',
        addedBy: null,
        model: 'gemini-4-neon-xhigh',
        appliedModel: 'gemini-4-neon-xhigh',
        workspaceMode: 'inherit',
        workspacePath: '/repo/project',
        status: 'waiting',
        lastReadSeq: 3,
        unreadCount: 0,
        postCount: 2,
        stepCount: 10,
        killed: false,
        donePosted: false,
        activity: 'Coordinating',
        worktree: null
      },
      {
        name: 'worker-1',
        conversationId: `conv-${id}-w1`,
        role: 'worker',
        addedBy: 'coordinator',
        model: 'gemini-4-carbon-high',
        appliedModel: 'gemini-4-carbon-high',
        workspaceMode: 'share',
        workspacePath: `/tmp/${id}/worker-1`,
        status: 'waiting',
        lastReadSeq: 3,
        unreadCount: 0,
        postCount: 1,
        stepCount: 8,
        killed: false,
        donePosted: false,
        activity: `Idle in ${id}`,
        worktree: {
          memberName: 'worker-1',
          workspaceMode: 'share',
          worktreePath: `/tmp/${id}/worker-1`,
          exists: true,
          branch: `swarm/${id}-w1`,
          headSha: 'abc1234',
          dirtyCount: 0,
          untrackedCount: 0,
          aheadCount: 1,
          behindCount: 0,
          changedFiles: ['src/feature.ts'],
          unmergedRisk: true,
          collisions: []
        }
      }
    ],
    posts: [
      {
        seq: 1,
        agent: 'coordinator',
        text: '@worker-1 start phase 1',
        time: '2026-11-28 00:10:00',
        channel: 'main',
        mentions: ['worker-1'],
        mentionsAll: false,
        channelRefs: [],
        seqRefs: [],
        isDone: false,
        isStall: false
      },
      {
        seq: 2,
        agent: 'worker-1',
        text: '@coordinator working on phase 1',
        time: '2026-11-28 00:11:00',
        channel: 'main',
        mentions: ['coordinator'],
        mentionsAll: false,
        channelRefs: [],
        seqRefs: [1],
        isDone: false,
        isStall: false
      },
      {
        seq: 3,
        agent: 'coordinator',
        text: '@worker-1 proceed to verification',
        time: '2026-11-28 00:12:00',
        channel: 'main',
        mentions: ['worker-1'],
        mentionsAll: false,
        channelRefs: [],
        seqRefs: [2],
        isDone: false,
        isStall: false
      }
    ],
    edges: [
      { from: 'coordinator', to: 'worker-1', count: 2, direct: 2, viaAll: 0, lastSeq: 3 },
      { from: 'worker-1', to: 'coordinator', count: 1, direct: 1, viaAll: 0, lastSeq: 2 }
    ],
    attention: [],
    overview: {
      goal: `Goal for ${title}`,
      tasks: [],
      threads: [],
      headline: `${title} active`,
      phase: 'execution',
      updatedSeq: 3,
      attention: [],
      workstreams: [],
      milestones: [],
      risks: [],
      feedbackAck: [],
      viewHtml: '<div id="custom-view">Custom Overview</div>'
    },
    worktreeAudit: null,
    ...extra
  }
}

function makePanelState(
  snapshot: SwarmSnapshotView | null,
  autoSend = false,
  swarmsList?: SwarmSnapshotView[]
): PanelViewState {
  const snaps = swarmsList ?? (snapshot ? [snapshot] : [])
  return {
    scope: 'global',
    workspaceId: 'ws-1',
    workspacePath: '/repo/project',
    workspaceName: 'project',
    selectedSwarmId: snapshot?.id ?? null,
    swarms: snaps.map((s) => ({
      id: s.id,
      title: s.title,
      workspacePaths: s.workspacePaths,
      primaryWorkspacePath: s.primaryWorkspacePath,
      active: s.active,
      headSeq: s.headSeq,
      updatedAt: s.updatedAt,
      memberCounts: { total: 2, working: 0, waiting: 2, stopped: 0, killed: 0 },
      hasAttention: false,
      hasWorktrees: true
    })),
    snapshot,
    coordinatorTerminalId: 'term-coord-1',
    settings: {
      autoSendCoordinatorPrompts: autoSend,
      notificationsLevel: 'critical',
      includeAgyFastBootstrap: true,
      codexReviewModel: 'gpt-6.2-astra',
      codexReviewEffort: 'xhigh',
      customWorkerBootstrap: ''
    },
    refreshedAt: 1795800000000
  }
}

describe('HTML Panel DOM Controller (mountPanelApp)', () => {
  it('synchronizes autoSend checkbox with delayed initial settings and subsequent settings updates (P2 #24)', async () => {
    const doc = new FakeDocument()
    const initialDeferred = createDeferred<PanelViewState>()
    const sentPrompts: Array<{ prompt: string; autoSend: boolean; locale?: string }> = []

    const mock = createMockOrca({
      locale: 'en-US',
      onRequest: async (method, params) => {
        if (method === 'swarm.getState') {
          return initialDeferred.promise
        }
        if (method === 'swarm.sendCoordinatorPrompt') {
          sentPrompts.push(params)
          return {
            ok: true,
            sent: Boolean(params.autoSend),
            focused: !params.autoSend,
            message: 'ok'
          }
        }
        throw new Error(`Unexpected RPC ${method}`)
      }
    })

    const app = mountPanelApp(doc as unknown as Document, mock.orca)
    try {
      const checkbox = doc.querySelector<FakeElement>('.prompt-autosend-checkbox')
      const sendBtn = doc.querySelector<FakeElement>('.prompt-bar-row .btn-primary')
      const textarea = doc.querySelector<FakeElement>('.prompt-input')
      assert.ok(checkbox && sendBtn && textarea)

      // Before initial state arrives, checkbox defaults to false ("Paste & Focus")
      assert.equal(checkbox.checked, false)
      assert.equal(sendBtn.textContent, 'Paste & Focus')

      // Delayed initial state arrives with autoSendCoordinatorPrompts = true
      const snapA = makeSnapshot('swarm-a', 'Swarm Alpha')
      initialDeferred.resolve(makePanelState(snapA, true))
      await flushMicrotasks()

      assert.equal(checkbox.checked, true)
      assert.equal(sendBtn.textContent, 'Send')

      textarea.value = 'Check status @all'
      textarea.dispatchEvent({ type: 'input', bubbles: true })
      sendBtn.click()
      await flushMicrotasks()
      assert.equal(sentPrompts.length, 1)
      assert.equal(sentPrompts[0].autoSend, true)
      assert.equal(sentPrompts[0].locale, 'en')

      // Settings change while panel is open -> autoSendCoordinatorPrompts = false
      mock.emitStateChanged(makePanelState(snapA, false))
      assert.equal(checkbox.checked, false)
      assert.equal(sendBtn.textContent, 'Paste & Focus')

      textarea.value = 'Draft prompt'
      textarea.dispatchEvent({ type: 'input', bubbles: true })
      sendBtn.click()
      await flushMicrotasks()
      assert.equal(sentPrompts.length, 2)
      assert.equal(sentPrompts[1].autoSend, false)

      // User manually overrides checkbox -> preserved across routine poll refresh
      checkbox.click()
      assert.equal(checkbox.checked, true)
      mock.emitStateChanged(makePanelState(snapA, false))
      assert.equal(checkbox.checked, true)
    } finally {
      app.dispose()
    }
  })

  it('pauses hidden graph, blocks hidden iframe actions, destroys old swarm iframe, and discards stale worker-1 drawer responses (P2 #18)', async () => {
    const doc = new FakeDocument()
    const snapA = makeSnapshot('swarm-a', 'Swarm Alpha')
    const snapB = makeSnapshot('swarm-b', 'Swarm Beta')

    const inspectSwarmADeferred = createDeferred<MemberInspectionResult>()
    const inspectSwarmBDeferred = createDeferred<MemberInspectionResult>()
    const diffSwarmADeferred = createDeferred<WorktreeDiffResult>()
    const sentPrompts: any[] = []

    const mock = createMockOrca({
      locale: 'en-US',
      onRequest: async (method, params) => {
        if (method === 'swarm.getState') {
          return makePanelState(snapA, false, [snapA, snapB])
        }
        if (method === 'swarm.selectSwarm') {
          const target = params.swarmId === 'swarm-b' ? snapB : snapA
          return makePanelState(target, false, [snapA, snapB])
        }
        if (method === 'swarm.inspectMember') {
          if (params.swarmId === 'swarm-a') return inspectSwarmADeferred.promise
          return inspectSwarmBDeferred.promise
        }
        if (method === 'swarm.worktreeDiff') {
          if (params.swarmId === 'swarm-a') return diffSwarmADeferred.promise
          return {
            memberName: 'worker-1',
            worktreePath: '/tmp/swarm-b/worker-1',
            exists: true,
            branch: 'swarm/swarm-b-w1',
            headSha: 'def5678',
            stat: '1 file changed',
            diff: '+Swarm B clean diff line',
            truncated: false,
            changedFiles: ['src/b.ts']
          } satisfies WorktreeDiffResult
        }
        if (method === 'swarm.sendCoordinatorPrompt') {
          sentPrompts.push(params)
          return { ok: true, sent: false, focused: true, message: 'ok' }
        }
        throw new Error(`Unexpected RPC ${method}`)
      }
    })

    const app = mountPanelApp(doc as unknown as Document, mock.orca)
    try {
      await flushMicrotasks()

      // 1. Swarm A custom overview iframe is mounted with strict sandbox="allow-scripts"
      const iframeA = doc.querySelector<FakeElement>('iframe.agy-ov-iframe')
      assert.ok(iframeA && iframeA.contentWindow)
      assert.equal(iframeA.getAttribute('sandbox'), 'allow-scripts')
      const winA = iframeA.contentWindow

      // Complete READY + RENDERED handshake on Swarm A iframe
      doc.defaultView.dispatchEvent({
        type: 'message',
        source: winA,
        origin: 'null',
        data: { source: 'agy-narrator', type: 'READY' }
      })
      doc.defaultView.dispatchEvent({
        type: 'message',
        source: winA,
        origin: 'null',
        data: { source: 'agy-narrator', type: 'RENDERED' }
      })
      assert.equal(winA.posted.length, 1)

      // Theme change updates <html> and posts updated theme to mounted iframe
      mock.emitTheme('light')
      assert.equal(doc.documentElement.classList.contains('light'), true)
      assert.equal(doc.documentElement.dataset.colorScheme, 'light')
      assert.equal(winA.posted.length, 2)

      // 2. Switch to Graph tab, start replay playback, then switch to Board -> playback MUST pause!
      const graphTabBtn = doc.querySelector<FakeElement>('#tab-graph')!
      graphTabBtn.click()

      const playPauseBtn = doc
        .querySelectorAll<FakeElement>('#panel-graph .agy-graph-replay-controls button')
        .find((b) => b.textContent.includes('Play'))!
      assert.ok(playPauseBtn)
      playPauseBtn.click()
      assert.equal(playPauseBtn.getAttribute('aria-pressed'), 'true')

      const boardTabBtn = doc.querySelector<FakeElement>('#tab-board')!
      boardTabBtn.click()
      // Leaving Graph tab immediately pauses playback!
      assert.equal(playPauseBtn.getAttribute('aria-pressed'), 'false')

      // 3. While on Board tab (Overview is hidden), Swarm A's hidden iframe sends NAVIGATE & FEEDBACK_INTENT -> MUST be ignored!
      doc.defaultView.dispatchEvent({
        type: 'message',
        source: winA,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'NAVIGATE',
          action: { type: 'open_conv', target: 'worker-1' }
        }
      })
      doc.defaultView.dispatchEvent({
        type: 'message',
        source: winA,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'FEEDBACK_INTENT',
          text: 'Should be ignored while hidden'
        }
      })
      await flushMicrotasks()
      assert.equal(doc.querySelector<FakeElement>('#panel-board')?.hidden, false)
      assert.equal(sentPrompts.length, 0)
      assert.equal(
        mock.requests.filter((r) => r.method === 'swarm.inspectMember').length,
        0
      )

      // 4. Open transcript drawer for 'worker-1' in Swarm A (stays pending)
      const membersTabBtn = doc.querySelector<FakeElement>('#tab-members')!
      membersTabBtn.click()
      const worker1TranscriptBtn = doc.querySelector<FakeElement>(
        '[data-member="worker-1"] [data-action="transcript"]'
      )!
      worker1TranscriptBtn.click()
      await flushMicrotasks()

      const drawerBackdrop = doc.querySelector<FakeElement>('.drawer-backdrop')!
      assert.equal(drawerBackdrop.hidden, false)
      assert.ok(drawerBackdrop.textContent.includes('Loading'))

      // 5. Switch from Swarm A to Swarm B while on Members tab:
      //    - Swarm A's hidden Overview iframe + window message listener MUST be destroyed immediately!
      //    - Swarm A's open loading drawer MUST be closed!
      const swarmSelect = doc.querySelector<FakeElement>('select.swarm-select')!
      swarmSelect.value = 'swarm-b'
      swarmSelect.dispatchEvent({ type: 'change', bubbles: true })
      await flushMicrotasks()

      assert.equal(iframeA.parentNode, null)
      assert.equal(doc.querySelector('iframe.agy-ov-iframe'), null)
      assert.equal(doc.defaultView.listenerCount('message'), 0)
      assert.equal(drawerBackdrop.hidden, true)

      // Post message from detached Swarm A iframe -> completely ignored
      doc.defaultView.dispatchEvent({
        type: 'message',
        source: winA,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'NAVIGATE',
          action: { type: 'board_post', target: '1' }
        }
      })
      assert.equal(doc.querySelector<FakeElement>('#panel-members')?.hidden, false)

      // 6. Open transcript drawer for SAME-NAMED 'worker-1' in Swarm B
      const swarmBWorker1TranscriptBtn = doc.querySelector<FakeElement>(
        '[data-member="worker-1"] [data-action="transcript"]'
      )!
      swarmBWorker1TranscriptBtn.click()
      await flushMicrotasks()
      assert.equal(drawerBackdrop.hidden, false)

      // Late Swarm A 'worker-1' response resolves FIRST while Swarm B request is still in-flight!
      inspectSwarmADeferred.resolve({
        swarmId: 'swarm-a',
        memberName: 'worker-1',
        conversationId: 'conv-swarm-a-w1',
        status: 'waiting',
        model: 'gemini-4-carbon-high',
        workspaceMode: 'share',
        workspacePath: '/tmp/swarm-a/worker-1',
        activity: null,
        lastError: null,
        quotaExhausted: false,
        totalSteps: 1,
        steps: [
          {
            index: 1,
            role: 'assistant',
            kind: 'thought',
            summary: 'STALE_SWARM_A_TRANSCRIPT_STEP'
          }
        ],
        recentPosts: [],
        worktree: null
      })
      await flushMicrotasks()

      // Swarm B drawer must STILL be loading and MUST NOT contain Swarm A's stale step!
      assert.ok(drawerBackdrop.textContent.includes('Loading'))
      assert.ok(!drawerBackdrop.textContent.includes('STALE_SWARM_A_TRANSCRIPT_STEP'))

      // Now Swarm B's 'worker-1' inspection resolves -> populates drawer cleanly
      inspectSwarmBDeferred.resolve({
        swarmId: 'swarm-b',
        memberName: 'worker-1',
        conversationId: 'conv-swarm-b-w1',
        status: 'waiting',
        model: 'gemini-4-carbon-high',
        workspaceMode: 'share',
        workspacePath: '/tmp/swarm-b/worker-1',
        activity: null,
        lastError: null,
        quotaExhausted: false,
        totalSteps: 1,
        steps: [
          {
            index: 1,
            role: 'assistant',
            kind: 'tool',
            summary: 'FRESH_SWARM_B_TRANSCRIPT_STEP'
          }
        ],
        recentPosts: [],
        worktree: null
      })
      await flushMicrotasks()

      assert.ok(drawerBackdrop.textContent.includes('FRESH_SWARM_B_TRANSCRIPT_STEP'))
      assert.ok(!drawerBackdrop.textContent.includes('STALE_SWARM_A_TRANSCRIPT_STEP'))
      assert.equal(doc.innerHtmlWriteCount, 0)
    } finally {
      app.dispose()
    }

    // 7. Teardown verification: zero leaked listeners on document, window, or Orca bridge!
    assert.equal(doc.listenerCount(), 0)
    assert.equal(doc.defaultView.listenerCount(), 0)
    assert.equal(mock.subscriptionCount(), 0)
  })

  it('renders 100% localized Russian errors/toasts/empty states, passes locale on RPCs, and treats HTML markers strictly as text nodes (P3 #26)', async () => {
    const doc = new FakeDocument()
    let failInitialLoad = true
    const htmlPayloadA = '</script><script>globalThis.__xssExecuted = true</script>'
    const htmlPayloadB = '<img src=x onerror="alert(1)">'

    const ruSnap = makeSnapshot('swarm-ru', `Рой ${htmlPayloadA}`, {
      overview: {
        goal: `Безопасность ${htmlPayloadB}`,
        tasks: [{ id: 't1', title: `Задача ${htmlPayloadA}`, status: 'active', owner: 'worker-1' }],
        threads: [],
        headline: `Сводка ${htmlPayloadB}`,
        phase: 'ревью',
        updatedSeq: 3,
        attention: [
          {
            id: 'a1',
            severity: 'high',
            kind: 'failure',
            title: `Проверка ${htmlPayloadB}`,
            member: 'worker-1'
          }
        ],
        workstreams: [
          { id: 'ws1', name: `Поток ${htmlPayloadA}`, status: 'active', owner: 'worker-1', progress: 50 }
        ],
        milestones: [],
        risks: [{ id: 'r1', severity: 'high', title: `Риск ${htmlPayloadB}` }],
        feedbackAck: [],
        viewHtml: null
      },
      posts: [
        {
          seq: 1,
          agent: 'coordinator',
          text: `@worker-1 проверь маркеры ${htmlPayloadA} и ${htmlPayloadB}`,
          time: '2026-11-28 00:15:00',
          channel: 'main',
          mentions: ['worker-1'],
          mentionsAll: false,
          channelRefs: [],
          seqRefs: [],
          isDone: true,
          isStall: false
        }
      ]
    })

    const mock = createMockOrca({
      locale: 'ru-RU',
      onRequest: async (method, params) => {
        if (method === 'swarm.getState') {
          if (failInitialLoad) {
            failInitialLoad = false
            throw new Error('Worker connection failed')
          }
          return makePanelState(ruSnap, true)
        }
        if (method === 'swarm.openWorkerTerminal') {
          return {
            ok: false,
            refusedReason: 'member_working',
            message: 'Refused to resume @worker-1: member is currently working.'
          }
        }
        if (method === 'swarm.worktreePromote') {
          return {
            ok: false,
            error: 'workspace_not_open_in_orca',
            message: 'Workspace is not open in Orca.'
          }
        }
        if (method === 'swarm.openFile') {
          if (params.path === '../secret.txt') {
            return {
              ok: false,
              error: 'outside_workspace',
              message: 'Cannot open "../secret.txt": path must be relative to the active workspace.'
            }
          }
          return {
            ok: false,
            error: 'member_worktree_not_promoted',
            message: 'Member worktree is not promoted.'
          }
        }
        if (method === 'swarm.worktreeDiff') {
          return {
            memberName: 'worker-1',
            worktreePath: '/tmp/swarm-ru/worker-1',
            exists: true,
            branch: 'swarm/ru-w1',
            headSha: 'abc1234',
            stat: '1 file changed',
            diff: `+const marker = '${htmlPayloadA} ${htmlPayloadB}';`,
            truncated: false,
            changedFiles: ['src/feature.ts', '../secret.txt']
          } satisfies WorktreeDiffResult
        }
        throw new Error(`Unexpected RPC ${method}`)
      }
    })

    const app = mountPanelApp(doc as unknown as Document, mock.orca)
    try {
      await flushMicrotasks()

      // 1. Initial getState passed locale: 'ru' and empty state + failure toast have zero English prose leaks
      assert.equal(mock.requests[0].method, 'swarm.getState')
      assert.equal(mock.requests[0].params.locale, 'ru')
      assert.equal(doc.documentElement.lang, 'ru')

      const emptyState = doc.querySelector<FakeElement>('.empty-state')!
      assert.equal(emptyState.hidden, false)
      assert.ok(emptyState.textContent.includes('Активный рой Antigravity не найден'))
      assert.ok(!emptyState.textContent.includes('No active Antigravity swarm'))
      assert.ok(!emptyState.textContent.includes('orca orchestration worker-start'))

      const toastStack = doc.getElementById('toast-stack')!
      assert.ok(toastStack.textContent.includes('Не удалось загрузить состояние роя'))
      assert.ok(!toastStack.textContent.includes('Failed to load swarm state'))
      assert.ok(!toastStack.textContent.includes('Worker connection failed'))

      // 2. Click Refresh -> loads Russian swarm with HTML markers in overview, board, and diff
      const refreshBtn = doc.querySelector<FakeElement>('[data-action="refresh"]')!
      refreshBtn.click()
      await flushMicrotasks()

      // Overview Plain View renders Russian badges and preserves HTML markers strictly as text
      const overviewText = doc.querySelector<FakeElement>('#panel-overview')!.textContent
      assert.ok(overviewText.includes('сбой · высок.'))
      assert.ok(overviewText.includes('в работе'))
      assert.ok(overviewText.includes(htmlPayloadA))
      assert.ok(overviewText.includes(htmlPayloadB))

      // Switch to Board -> HTML markers rendered as literal text nodes, zero <script> or <img> elements!
      doc.querySelector<FakeElement>('#tab-board')!.click()
      const boardText = doc.querySelector<FakeElement>('#panel-board')!.textContent
      assert.ok(boardText.includes(htmlPayloadA))
      assert.ok(boardText.includes(htmlPayloadB))
      assert.equal(doc.querySelectorAll('script').length, 0)
      assert.equal(doc.querySelectorAll('img').length, 0)

      // 3. Switch to Members & trigger worker error codes (`member_working`, `workspace_not_open_in_orca`, `outside_workspace`, `member_worktree_not_promoted`)
      doc.querySelector<FakeElement>('#tab-members')!.click()
      toastStack.replaceChildren()

      const termBtn = doc.querySelector<FakeElement>(
        '[data-member="worker-1"] [data-action="terminal"]'
      )!
      termBtn.click()
      await flushMicrotasks()
      assert.ok(toastStack.textContent.includes('Отказано: агент worker-1 сейчас активно работает'))
      assert.ok(!toastStack.textContent.includes('currently working'))

      toastStack.replaceChildren()
      const promoteBtn = doc
        .querySelectorAll<FakeElement>('[data-member="worker-1"] .worktree-actions button')
        .find((b) => b.textContent.includes('Orca WT'))!
      promoteBtn.click()
      await flushMicrotasks()
      assert.ok(toastStack.textContent.includes('не открыта в Orca'))
      assert.ok(!toastStack.textContent.includes('not open in Orca'))

      // Trigger incoming English worker toast -> localized to Russian
      toastStack.replaceChildren()
      mock.emitToast({
        tone: 'warning',
        title: 'Coordinator Terminal',
        body: 'No active Antigravity coordinator terminal found in this workspace.'
      })
      assert.ok(toastStack.textContent.includes('Терминал координатора'))
      assert.ok(toastStack.textContent.includes('терминал координатора'))
      assert.ok(!toastStack.textContent.includes('No active Antigravity'))

      // Open Diff drawer, test `outside_workspace` and `member_worktree_not_promoted` + HTML markers in diff
      const diffBtn = doc
        .querySelectorAll<FakeElement>('[data-member="worker-1"] .worktree-actions button')
        .find((b) => b.textContent === 'Дифф')!
      diffBtn.click()
      await flushMicrotasks()

      const drawerBackdrop = doc.querySelector<FakeElement>('.drawer-backdrop')!
      assert.equal(drawerBackdrop.hidden, false)
      assert.ok(drawerBackdrop.textContent.includes(htmlPayloadA))
      assert.ok(drawerBackdrop.textContent.includes(htmlPayloadB))

      toastStack.replaceChildren()
      const fileBtns = drawerBackdrop.querySelectorAll<FakeElement>('.diff-file-btn')
      assert.equal(fileBtns.length, 2)

      // Click `../secret.txt` -> localized `outside_workspace`
      fileBtns[1].click()
      await flushMicrotasks()
      assert.ok(toastStack.textContent.includes('рабочей области'))
      assert.ok(!toastStack.textContent.includes('must be relative'))

      // Close drawer, then trigger `openFile` returning `member_worktree_not_promoted` -> localizes toast AND auto-opens Diff drawer!
      doc.dispatchDirect({ type: 'keydown', key: 'Escape' })
      assert.equal(drawerBackdrop.hidden, true)

      toastStack.replaceChildren()
      // Re-open diff and click `src/feature.ts`, or close right after click so auto-open triggers when closed
      diffBtn.click()
      await flushMicrotasks()
      const featureBtn = drawerBackdrop.querySelectorAll<FakeElement>('.diff-file-btn')[0]
      doc.dispatchDirect({ type: 'keydown', key: 'Escape' })
      assert.equal(drawerBackdrop.hidden, true)
      featureBtn.click()
      await flushMicrotasks()

      assert.ok(toastStack.textContent.includes('в панели диффа'))
      assert.equal(drawerBackdrop.hidden, false)

      // Verify every single RPC call included `locale: 'ru'`
      for (const req of mock.requests) {
        assert.equal(req.params?.locale, 'ru', `Expected locale='ru' on ${req.method}`)
      }

      assert.equal(doc.querySelectorAll('script').length, 0)
      assert.equal(doc.querySelectorAll('img').length, 0)
      assert.equal(doc.innerHtmlWriteCount, 0)
      assert.equal((globalThis as any).__xssExecuted, undefined)
    } finally {
      app.dispose()
    }
  })
})
