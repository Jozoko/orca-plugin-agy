/**
 * Interactive SVG `@mention` Graph with Deterministic Radial/Layered Layout & Board Replay
 * for AGY Swarm Bridge (`src/panel/graph.ts`).
 *
 * Security & Orca Frame guarantees:
 * - Zero `innerHTML` usage: all HTML & SVG elements are built via `createElement` / `createElementNS` + `textContent`.
 * - Zero external dependencies or network fetches.
 * - Styled exclusively with `--orca-*` CSS variables and `prefers-reduced-motion` aware.
 */

export type GraphLocale = 'en' | 'ru';

export type NormalizedMemberStatus =
  | 'working'
  | 'waiting'
  | 'stopped'
  | 'killed'
  | 'error'
  | 'quota';

export interface GraphMemberInput {
  name: string;
  role?: string | null;
  addedBy?: string | null;
  added_by?: string | null;
  status?: string | null;
  state?: string | null;
  phase?: string | null;
  model?: string | null;
  killed?: boolean;
  donePosted?: boolean;
  failure?: string | null;
  quotaExhausted?: boolean;
  lastError?: string | null;
  steps?: number;
  stepCount?: number;
  postCount?: number;
  activity?: string | null;
}

export interface GraphPostInput {
  seq: number;
  agent: string;
  text: string;
  time?: string;
  channel?: string;
  kind?: string | null;
  mentions?: readonly string[];
  mentionsAll?: boolean;
  isDone?: boolean;
  isStall?: boolean;
}

export interface ComputedEdge {
  from: string;
  to: string;
  count: number;
  direct: number;
  viaAll: number;
  lastSeq: number;
}

export interface ReplaySliceOptions {
  expandAll?: boolean;
  hideInactive?: boolean;
}

export interface ReplaySliceResult {
  cursorSeq: number;
  minSeq: number;
  maxSeq: number;
  isLive: boolean;
  posts: GraphPostInput[];
  currentPost: GraphPostInput | null;
  edges: ComputedEdge[];
  allBroadcastCounts: Record<string, number>;
  postCountsByAgent: Record<string, number>;
  activeMembers: Set<string>;
  visibleMembers: GraphMemberInput[];
}

export interface LayoutNode {
  id: string;
  label: string;
  role: string;
  status: NormalizedMemberStatus;
  addedBy: string | null;
  layer: number;
  angle: number;
  x: number;
  y: number;
  width: number;
  height: number;
  allCount: number;
  postCount: number;
  inDegree: number;
  outDegree: number;
  donePosted: boolean;
}

export interface LayoutEdge {
  id: string;
  from: string;
  to: string;
  count: number;
  direct: number;
  viaAll: number;
  lastSeq: number;
  strokeWidth: number;
  path: string;
  labelX: number;
  labelY: number;
  isBidirectional: boolean;
}

export interface GraphLayoutOptions {
  width?: number;
  height?: number;
  mode?: 'radial' | 'layered';
  allBroadcastCounts?: Readonly<Record<string, number>>;
  postCountsByAgent?: Readonly<Record<string, number>>;
}

export interface GraphLayoutResult {
  width: number;
  height: number;
  mode: 'radial' | 'layered';
  nodes: LayoutNode[];
  edges: LayoutEdge[];
}

export interface GraphViewOptions {
  locale: 'en' | 'ru';
  onSelectMember?: (name: string) => void;
  onJumpSeq?: (seq: number) => void;
}

export interface GraphViewController {
  update(snapshot: any): void;
  pause(): void;
  isPlaying(): boolean;
  destroy(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const STYLE_ELEMENT_ID = 'agy-swarm-graph-styles';

const COPY = {
  en: {
    hideInactive: 'Hide inactive',
    expandAll: 'Expand @all',
    layoutRadial: 'Radial',
    layoutLayered: 'Layered',
    stepBack: 'Step back',
    play: 'Play',
    pause: 'Pause',
    stepForward: 'Step forward',
    live: 'Live',
    replay: 'Replay',
    noPosts: 'No board messages yet.',
    emptyGraph: 'No active swarm graph to display.',
    allHidden: 'All members are hidden by filters.',
    jumpToSeq: 'Jump to post',
    nodesLabel: 'nodes',
    edgesLabel: 'edges',
    postsCountLabel: 'posts',
    broadcastTitle: '@all broadcasts sent',
    directMentions: 'direct',
    viaAllMentions: 'via @all',
    lastPost: 'last',
    statusWorking: 'working',
    statusWaiting: 'waiting',
    statusStopped: 'stopped',
    statusKilled: 'killed',
    statusError: 'error',
    statusQuota: 'quota',
  },
  ru: {
    hideInactive: 'Скрыть неактивных',
    expandAll: 'Развернуть @all',
    layoutRadial: 'Радиальный',
    layoutLayered: 'По слоям',
    stepBack: 'Шаг назад',
    play: 'Пуск',
    pause: 'Пауза',
    stepForward: 'Шаг вперёд',
    live: 'В эфире',
    replay: 'Повтор',
    noPosts: 'Сообщений на доске пока нет.',
    emptyGraph: 'Нет активного графа роя.',
    allHidden: 'Все участники скрыты фильтром.',
    jumpToSeq: 'Перейти к посту',
    nodesLabel: 'узлов',
    edgesLabel: 'связей',
    postsCountLabel: 'постов',
    broadcastTitle: 'Отправлено @all оповещений',
    directMentions: 'прямых',
    viaAllMentions: 'через @all',
    lastPost: 'посл.',
    statusWorking: 'в работе',
    statusWaiting: 'ожидает',
    statusStopped: 'остановлен',
    statusKilled: 'завершён',
    statusError: 'ошибка',
    statusQuota: 'лимит 429',
  },
} as const;

const MENTION_REGEX = /(?:^|[^A-Za-z0-9_./-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})\b/g;

function normalizeStatus(m: GraphMemberInput): NormalizedMemberStatus {
  if (m.killed || m.status === 'killed' || m.phase === 'KILLED' || m.state === 'killed') {
    return 'killed';
  }
  if (m.quotaExhausted || m.failure === 'quota' || m.status === 'quota') {
    return 'quota';
  }
  if (m.failure === 'error' || m.status === 'error' || m.state === 'error') {
    return 'error';
  }
  if (m.status === 'stopped' || m.phase === 'STOPPED' || m.state === 'stopped') {
    return 'stopped';
  }
  if (m.status === 'working' || m.state === 'working') {
    return 'working';
  }
  return 'waiting';
}

function extractPostMentions(post: GraphPostInput): { targets: string[]; hasAll: boolean } {
  const seen = new Set<string>();
  let hasAll = Boolean(post.mentionsAll);

  if (Array.isArray(post.mentions)) {
    for (const raw of post.mentions) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw.startsWith('@') ? raw.slice(1) : raw;
      if (!cleaned) continue;
      if (cleaned === 'all') {
        hasAll = true;
      } else {
        seen.add(cleaned);
      }
    }
  }

  if (typeof post.text === 'string' && post.text.includes('@')) {
    MENTION_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MENTION_REGEX.exec(post.text)) !== null) {
      const token = match[1];
      if (!token) continue;
      if (token === 'all') {
        hasAll = true;
      } else if (!Array.isArray(post.mentions)) {
        seen.add(token);
      }
    }
  }

  return { targets: Array.from(seen), hasAll };
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Pure helper: slices board history at `cursorSeq` (`null`/`undefined` = live `#head`)
 * and deterministically computes directed `@mention` edges, `@all` broadcast badges,
 * and active/visible member sets.
 */
export function computeReplaySlice(
  posts: readonly GraphPostInput[],
  members: readonly GraphMemberInput[],
  cursorSeq?: number | null,
  options: ReplaySliceOptions = {},
): ReplaySliceResult {
  const expandAll = Boolean(options.expandAll);
  const hideInactive = Boolean(options.hideInactive);

  const sortedPosts = [...posts]
    .filter((p): p is GraphPostInput => Boolean(p && typeof p.seq === 'number' && typeof p.agent === 'string'))
    .sort((a, b) => a.seq - b.seq);

  const minSeq = sortedPosts.length > 0 ? sortedPosts[0].seq : 0;
  const maxSeq = sortedPosts.length > 0 ? sortedPosts[sortedPosts.length - 1].seq : 0;

  const isLive = cursorSeq === null || cursorSeq === undefined || cursorSeq >= maxSeq;
  const effectiveSeq = isLive
    ? maxSeq
    : Math.max(0, Math.min(Math.floor(cursorSeq), maxSeq));

  const slicedPosts = sortedPosts.filter((p) => p.seq <= effectiveSeq);
  const currentPost = slicedPosts.length > 0 ? slicedPosts[slicedPosts.length - 1] : null;

  const memberMap = new Map<string, GraphMemberInput>();
  for (const m of members) {
    if (!m || typeof m.name !== 'string' || !m.name.trim()) continue;
    memberMap.set(m.name, m);
  }

  // Ensure coordinator is represented when referenced by posts or addedBy
  const coordinatorReferenced =
    sortedPosts.some((p) => p.agent === 'coordinator') ||
    members.some((m) => (m.addedBy ?? m.added_by) === 'coordinator');
  if (coordinatorReferenced && !memberMap.has('coordinator')) {
    memberMap.set('coordinator', {
      name: 'coordinator',
      role: 'coordinator',
      addedBy: null,
      status: 'waiting',
    });
  }

  // Also include any board poster not yet listed in members
  for (const p of slicedPosts) {
    if (p.agent && !memberMap.has(p.agent)) {
      memberMap.set(p.agent, {
        name: p.agent,
        role: p.agent === 'coordinator' ? 'coordinator' : 'worker',
        addedBy: p.agent === 'coordinator' ? null : 'coordinator',
        status: 'waiting',
      });
    }
  }

  const allRosterNames = Array.from(memberMap.keys());
  const rosterSet = new Set<string>(allRosterNames);

  const allBroadcastCounts: Record<string, number> = {};
  const postCountsByAgent: Record<string, number> = {};
  const activeMembers = new Set<string>();
  const edgeMap = new Map<string, ComputedEdge>();

  const addEdge = (from: string, to: string, kind: 'direct' | 'viaAll', seq: number): void => {
    if (!from || !to || from === to) return;
    const key = `${from}\u0000${to}`;
    let existing = edgeMap.get(key);
    if (!existing) {
      existing = { from, to, count: 0, direct: 0, viaAll: 0, lastSeq: seq };
      edgeMap.set(key, existing);
    }
    existing.count += 1;
    if (kind === 'direct') {
      existing.direct += 1;
    } else {
      existing.viaAll += 1;
    }
    if (seq >= existing.lastSeq) {
      existing.lastSeq = seq;
    }
  };

  for (const post of slicedPosts) {
    const sender = post.agent;
    postCountsByAgent[sender] = (postCountsByAgent[sender] ?? 0) + 1;
    activeMembers.add(sender);

    const { targets, hasAll } = extractPostMentions(post);
    const directTargetsInPost = new Set<string>();

    for (const rawTarget of targets) {
      if (rawTarget === sender) continue;
      if (rosterSet.has(rawTarget)) {
        directTargetsInPost.add(rawTarget);
        activeMembers.add(rawTarget);
        addEdge(sender, rawTarget, 'direct', post.seq);
      } else {
        // Support AGY numbered worker prefix mentions (e.g. @reviewer -> reviewer-1, reviewer-2)
        const prefix = `${rawTarget}-`;
        for (const candidate of allRosterNames) {
          if (candidate !== sender && candidate.startsWith(prefix)) {
            directTargetsInPost.add(candidate);
            activeMembers.add(candidate);
            addEdge(sender, candidate, 'direct', post.seq);
          }
        }
      }
    }

    if (hasAll) {
      allBroadcastCounts[sender] = (allBroadcastCounts[sender] ?? 0) + 1;
      if (expandAll) {
        for (const target of allRosterNames) {
          if (target === sender || directTargetsInPost.has(target)) continue;
          activeMembers.add(target);
          addEdge(sender, target, 'viaAll', post.seq);
        }
      }
    }
  }

  const allMembersList = Array.from(memberMap.values());
  const visibleMembers = hideInactive
    ? allMembersList.filter((m) => {
        const status = normalizeStatus(m);
        if (status === 'killed' || status === 'stopped') {
          return false;
        }
        if (m.name === 'coordinator' && allMembersList.length > 0) {
          return activeMembers.has('coordinator') || status === 'working' || slicedPosts.length === 0;
        }
        return status === 'working' || activeMembers.has(m.name);
      })
    : allMembersList;

  const visibleSet = new Set(visibleMembers.map((m) => m.name));
  const edges = Array.from(edgeMap.values())
    .filter((e) => visibleSet.has(e.from) && visibleSet.has(e.to))
    .sort((a, b) => (a.from === b.from ? a.to.localeCompare(b.to) : a.from.localeCompare(b.from)));

  return {
    cursorSeq: effectiveSeq,
    minSeq,
    maxSeq,
    isLive,
    posts: slicedPosts,
    currentPost,
    edges,
    allBroadcastCounts,
    postCountsByAgent,
    activeMembers,
    visibleMembers,
  };
}

function computePillIntersection(
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  dx: number,
  dy: number,
  padding: number,
): { x: number; y: number } {
  const absDx = Math.abs(dx);
  const absDy = Math.abs(dy);
  if (absDx < 1e-6 && absDy < 1e-6) {
    return { x: cx, y: cy };
  }
  const w = halfW + padding;
  const h = halfH + padding;
  const tx = absDx > 1e-6 ? w / absDx : Number.POSITIVE_INFINITY;
  const ty = absDy > 1e-6 ? h / absDy : Number.POSITIVE_INFINITY;
  const t = Math.min(tx, ty);
  return {
    x: cx + dx * t,
    y: cy + dy * t,
  };
}

function estimatePillWidth(label: string, allCount: number): number {
  const labelWidth = Math.min(22, label.length) * 6.8;
  const allBadgeWidth = allCount > 0 ? 44 + String(allCount).length * 5.5 : 0;
  const raw = 34 + labelWidth + allBadgeWidth;
  return Math.max(112, Math.min(224, Math.round(raw)));
}

function roleSortWeight(member: GraphMemberInput): number {
  const role = (member.role ?? '').toLowerCase();
  if (member.name === 'coordinator' || role === 'coordinator') return 0;
  if (member.name === 'monitor' || role === 'monitor') return 1;
  if (member.name === 'narrator' || role === 'narrator') return 2;
  return 3;
}

/**
 * Pure helper: computes a 100% deterministic radial or layered SVG layout
 * with pill dimensions and weighted curved Bezier `@mention` edges.
 */
export function computeGraphLayout(
  members: readonly GraphMemberInput[],
  edges: readonly ComputedEdge[],
  options: GraphLayoutOptions = {},
): GraphLayoutResult {
  const mode = options.mode === 'layered' ? 'layered' : 'radial';
  const baseWidth = Math.max(360, options.width ?? 760);
  const baseHeight = Math.max(280, options.height ?? 480);
  const allCounts = options.allBroadcastCounts ?? {};
  const postCounts = options.postCountsByAgent ?? {};

  const uniqueMap = new Map<string, GraphMemberInput>();
  for (const m of members) {
    if (!m || typeof m.name !== 'string' || !m.name.trim()) continue;
    if (!uniqueMap.has(m.name)) {
      uniqueMap.set(m.name, m);
    }
  }

  const deduped = Array.from(uniqueMap.values()).sort((a, b) => {
    const wa = roleSortWeight(a);
    const wb = roleSortWeight(b);
    if (wa !== wb) return wa - wb;
    return a.name.localeCompare(b.name);
  });

  if (deduped.length === 0) {
    return { width: baseWidth, height: baseHeight, mode, nodes: [], edges: [] };
  }

  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const e of edges) {
    if (!uniqueMap.has(e.from) || !uniqueMap.has(e.to)) continue;
    outDeg.set(e.from, (outDeg.get(e.from) ?? 0) + e.count);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + e.count);
  }

  // Compute hierarchy layer from addedBy chain (0 = coordinator/root, 1 = direct workers, 2+ = sub-helpers)
  const parentOf = new Map<string, string | null>();
  for (const m of deduped) {
    const rawParent = m.addedBy ?? m.added_by ?? null;
    parentOf.set(m.name, rawParent && rawParent !== m.name && uniqueMap.has(rawParent) ? rawParent : null);
  }

  const rootName = uniqueMap.has('coordinator')
    ? 'coordinator'
    : deduped.reduce((best, cand) => {
        const bestDeg = (inDeg.get(best.name) ?? 0) + (outDeg.get(best.name) ?? 0);
        const candDeg = (inDeg.get(cand.name) ?? 0) + (outDeg.get(cand.name) ?? 0);
        return candDeg > bestDeg ? cand : best;
      }, deduped[0]).name;

  const layerOf = new Map<string, number>();
  const resolveLayer = (name: string, trail = new Set<string>()): number => {
    if (name === rootName) return 0;
    const cached = layerOf.get(name);
    if (cached !== undefined) return cached;
    if (trail.has(name)) return 1;
    trail.add(name);
    const parent = parentOf.get(name);
    const depth = !parent || parent === rootName ? 1 : Math.min(4, resolveLayer(parent, trail) + 1);
    layerOf.set(name, depth);
    return depth;
  };

  for (const m of deduped) {
    layerOf.set(m.name, resolveLayer(m.name));
  }

  const pillHeight = 36;
  const nodesByName = new Map<string, LayoutNode>();

  let width = baseWidth;
  let height = baseHeight;

  if (mode === 'radial') {
    const ring1 = deduped.filter((m) => (layerOf.get(m.name) ?? 1) === 1);
    const ringOuter = deduped.filter((m) => (layerOf.get(m.name) ?? 1) >= 2);

    // Ensure ring circumference accommodates all pills without collision
    const minRing1Circumference = ring1.length * 148;
    const computedR1 = Math.max(155, Math.ceil(minRing1Circumference / (2 * Math.PI)));
    const computedR2 = ringOuter.length > 0 ? computedR1 + 128 : 0;
    const neededRadius = ringOuter.length > 0 ? computedR2 : ring1.length > 0 ? computedR1 : 0;

    width = Math.max(baseWidth, (neededRadius + 135) * 2);
    height = Math.max(baseHeight, (neededRadius + 75) * 2);

    const cx = width / 2;
    const cy = height / 2;

    const rootMember = uniqueMap.get(rootName)!;
    const rootAll = allCounts[rootName] ?? 0;
    nodesByName.set(rootName, {
      id: rootName,
      label: rootName,
      role: rootMember.role ?? (rootName === 'coordinator' ? 'coordinator' : 'worker'),
      status: normalizeStatus(rootMember),
      addedBy: parentOf.get(rootName) ?? null,
      layer: 0,
      angle: -Math.PI / 2,
      x: roundCoord(cx),
      y: roundCoord(cy),
      width: estimatePillWidth(rootName, rootAll),
      height: pillHeight,
      allCount: rootAll,
      postCount: postCounts[rootName] ?? rootMember.postCount ?? 0,
      inDegree: inDeg.get(rootName) ?? 0,
      outDegree: outDeg.get(rootName) ?? 0,
      donePosted: Boolean(rootMember.donePosted),
    });

    const parentAngle = new Map<string, number>();
    const n1 = ring1.length;
    ring1.forEach((m, index) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * index) / Math.max(1, n1);
      parentAngle.set(m.name, angle);
      // Slight elliptical stretch horizontally so wide pills have generous horizontal breathing room
      const rx = computedR1 * 1.12;
      const ry = computedR1 * 0.92;
      const x = cx + Math.cos(angle) * rx;
      const y = cy + Math.sin(angle) * ry;
      const allCount = allCounts[m.name] ?? 0;
      nodesByName.set(m.name, {
        id: m.name,
        label: m.name,
        role: m.role ?? 'worker',
        status: normalizeStatus(m),
        addedBy: parentOf.get(m.name) ?? null,
        layer: 1,
        angle: roundCoord(angle),
        x: roundCoord(x),
        y: roundCoord(y),
        width: estimatePillWidth(m.name, allCount),
        height: pillHeight,
        allCount,
        postCount: postCounts[m.name] ?? m.postCount ?? 0,
        inDegree: inDeg.get(m.name) ?? 0,
        outDegree: outDeg.get(m.name) ?? 0,
        donePosted: Boolean(m.donePosted),
      });
    });

    if (ringOuter.length > 0) {
      // Sort outer helpers by their ancestor's angle so children sit right behind their parent worker
      const sortedOuter = [...ringOuter].sort((a, b) => {
        const pa = parentOf.get(a.name) ?? '';
        const pb = parentOf.get(b.name) ?? '';
        const aa = parentAngle.get(pa) ?? 0;
        const ab = parentAngle.get(pb) ?? 0;
        if (aa !== ab) return aa - ab;
        return a.name.localeCompare(b.name);
      });

      const minAngleSep = Math.min((2 * Math.PI) / sortedOuter.length, 0.42);
      const angles: number[] = [];
      sortedOuter.forEach((m, idx) => {
        const pName = parentOf.get(m.name) ?? '';
        let desired = parentAngle.get(pName);
        if (desired === undefined) {
          desired = -Math.PI / 2 + (2 * Math.PI * idx) / sortedOuter.length;
        }
        if (angles.length > 0 && desired - angles[angles.length - 1] < minAngleSep) {
          desired = angles[angles.length - 1] + minAngleSep;
        }
        angles.push(desired);
        parentAngle.set(m.name, desired);
      });

      sortedOuter.forEach((m, idx) => {
        const angle = angles[idx];
        const layer = layerOf.get(m.name) ?? 2;
        const radius = computedR2 + (layer - 2) * 96;
        const x = cx + Math.cos(angle) * (radius * 1.1);
        const y = cy + Math.sin(angle) * (radius * 0.92);
        const allCount = allCounts[m.name] ?? 0;
        nodesByName.set(m.name, {
          id: m.name,
          label: m.name,
          role: m.role ?? 'worker',
          status: normalizeStatus(m),
          addedBy: parentOf.get(m.name) ?? null,
          layer,
          angle: roundCoord(angle),
          x: roundCoord(x),
          y: roundCoord(y),
          width: estimatePillWidth(m.name, allCount),
          height: pillHeight,
          allCount,
          postCount: postCounts[m.name] ?? m.postCount ?? 0,
          inDegree: inDeg.get(m.name) ?? 0,
          outDegree: outDeg.get(m.name) ?? 0,
          donePosted: Boolean(m.donePosted),
        });
      });
    }
  } else {
    // Layered top-down hierarchy layout
    const layers = new Map<number, GraphMemberInput[]>();
    let maxLayer = 0;
    for (const m of deduped) {
      const l = layerOf.get(m.name) ?? 0;
      if (l > maxLayer) maxLayer = l;
      const bucket = layers.get(l) ?? [];
      bucket.push(m);
      layers.set(l, bucket);
    }

    let maxRowWidth = baseWidth;
    for (const bucket of layers.values()) {
      const rowWidth = bucket.length * 190 + 80;
      if (rowWidth > maxRowWidth) maxRowWidth = rowWidth;
    }
    width = maxRowWidth;
    height = Math.max(baseHeight, (maxLayer + 1) * 124 + 80);

    const verticalSpan = Math.max(1, maxLayer);
    const topMargin = 64;
    const bottomMargin = 64;
    const usableHeight = Math.max(0, height - topMargin - bottomMargin);

    for (let l = 0; l <= maxLayer; l += 1) {
      const bucket = layers.get(l) ?? [];
      if (bucket.length === 0) continue;
      const y = maxLayer === 0 ? height / 2 : topMargin + (usableHeight * l) / verticalSpan;
      bucket.forEach((m, idx) => {
        const x = (width * (idx + 1)) / (bucket.length + 1);
        const allCount = allCounts[m.name] ?? 0;
        nodesByName.set(m.name, {
          id: m.name,
          label: m.name,
          role: m.role ?? (m.name === 'coordinator' ? 'coordinator' : 'worker'),
          status: normalizeStatus(m),
          addedBy: parentOf.get(m.name) ?? null,
          layer: l,
          angle: 0,
          x: roundCoord(x),
          y: roundCoord(y),
          width: estimatePillWidth(m.name, allCount),
          height: pillHeight,
          allCount,
          postCount: postCounts[m.name] ?? m.postCount ?? 0,
          inDegree: inDeg.get(m.name) ?? 0,
          outDegree: outDeg.get(m.name) ?? 0,
          donePosted: Boolean(m.donePosted),
        });
      });
    }
  }

  const nodes = deduped
    .map((m) => nodesByName.get(m.name))
    .filter((n): n is LayoutNode => Boolean(n));

  const directedKeys = new Set<string>();
  const validEdges = edges.filter((e) => e.count > 0 && nodesByName.has(e.from) && nodesByName.has(e.to) && e.from !== e.to);
  for (const e of validEdges) {
    directedKeys.add(`${e.from}\u0000${e.to}`);
  }

  const layoutEdges: LayoutEdge[] = validEdges
    .slice()
    .sort((a, b) => (a.from === b.from ? a.to.localeCompare(b.to) : a.from.localeCompare(b.from)))
    .map((edge) => {
      const source = nodesByName.get(edge.from)!;
      const target = nodesByName.get(edge.to)!;
      const isBidirectional = directedKeys.has(`${edge.to}\u0000${edge.from}`);

      const rawDx = target.x - source.x;
      const rawDy = target.y - source.y;
      const dist = Math.hypot(rawDx, rawDy) || 1;
      const ux = rawDx / dist;
      const uy = rawDy / dist;
      // Unit normal perpendicular to chord (always bends to the right of directed vector -> bidirectional pairs separate cleanly!)
      const nx = -uy;
      const ny = ux;

      const curveOffset = isBidirectional
        ? Math.min(44, Math.max(22, dist * 0.16))
        : Math.min(24, Math.max(10, dist * 0.08));

      const midChordX = (source.x + target.x) / 2 + nx * curveOffset;
      const midChordY = (source.y + target.y) / 2 + ny * curveOffset;

      const start = computePillIntersection(
        source.x,
        source.y,
        source.width / 2,
        source.height / 2,
        midChordX - source.x,
        midChordY - source.y,
        3,
      );
      const end = computePillIntersection(
        target.x,
        target.y,
        target.width / 2,
        target.height / 2,
        midChordX - target.x,
        midChordY - target.y,
        7,
      );

      const ctrlX = roundCoord(midChordX);
      const ctrlY = roundCoord(midChordY);
      const sx = roundCoord(start.x);
      const sy = roundCoord(start.y);
      const ex = roundCoord(end.x);
      const ey = roundCoord(end.y);

      // Quadratic Bezier midpoint at t = 0.5: 0.25*P0 + 0.5*C + 0.25*P1
      const labelX = roundCoord(0.25 * sx + 0.5 * ctrlX + 0.25 * ex);
      const labelY = roundCoord(0.25 * sy + 0.5 * ctrlY + 0.25 * ey);
      const strokeWidth = roundCoord(Math.min(5.2, 1.45 + Math.log2(edge.count + 1) * 1.05));

      return {
        id: `${edge.from}->${edge.to}`,
        from: edge.from,
        to: edge.to,
        count: edge.count,
        direct: edge.direct,
        viaAll: edge.viaAll,
        lastSeq: edge.lastSeq,
        strokeWidth,
        path: `M ${sx} ${sy} Q ${ctrlX} ${ctrlY} ${ex} ${ey}`,
        labelX,
        labelY,
        isBidirectional,
      };
    });

  return {
    width,
    height,
    mode,
    nodes,
    edges: layoutEdges,
  };
}

interface NormalizedGraphSnapshot {
  hasSwarm: boolean;
  headSeq: number;
  members: GraphMemberInput[];
  posts: GraphPostInput[];
  precomputedEdges: ComputedEdge[];
  localeOverride?: GraphLocale;
}

function normalizeSnapshotForGraph(raw: any): NormalizedGraphSnapshot {
  if (!raw || typeof raw !== 'object') {
    return { hasSwarm: false, headSeq: 0, members: [], posts: [], precomputedEdges: [] };
  }

  const localeOverride: GraphLocale | undefined =
    raw.locale === 'ru' || raw.locale === 'en' ? raw.locale : undefined;

  const snap =
    raw.snapshot !== undefined
      ? raw.snapshot
      : raw.activeSwarm !== undefined
        ? raw.activeSwarm
        : raw.currentSwarm !== undefined
          ? raw.currentSwarm
          : raw;

  if (!snap || typeof snap !== 'object') {
    return { hasSwarm: false, headSeq: 0, members: [], posts: [], precomputedEdges: [], localeOverride };
  }

  const rawMembers = snap.members ?? raw.members;
  const members: GraphMemberInput[] = [];
  if (Array.isArray(rawMembers)) {
    for (const m of rawMembers) {
      if (m && typeof m.name === 'string') {
        members.push(m);
      }
    }
  } else if (rawMembers && typeof rawMembers === 'object') {
    for (const [name, val] of Object.entries(rawMembers)) {
      if (val && typeof val === 'object') {
        members.push({ name, ...(val as Record<string, unknown>) });
      }
    }
  }

  const rawPosts = snap.posts ?? snap.messages ?? snap.board ?? raw.posts ?? [];
  const posts: GraphPostInput[] = [];
  if (Array.isArray(rawPosts)) {
    for (const p of rawPosts) {
      if (!p || typeof p !== 'object') continue;
      const seq = typeof p.seq === 'number' ? p.seq : Number(p.seq);
      const agent = typeof p.agent === 'string' ? p.agent : typeof p.sender === 'string' ? p.sender : '';
      const text = typeof p.text === 'string' ? p.text : typeof p.content === 'string' ? p.content : '';
      if (Number.isFinite(seq) && agent) {
        posts.push({
          seq,
          agent,
          text,
          time: typeof p.time === 'string' ? p.time : undefined,
          channel: typeof p.channel === 'string' ? p.channel : 'main',
          kind: typeof p.kind === 'string' ? p.kind : null,
          mentions: Array.isArray(p.mentions) ? p.mentions : undefined,
          mentionsAll: Boolean(p.mentionsAll),
          isDone: Boolean(p.isDone),
          isStall: Boolean(p.isStall),
        });
      }
    }
  }

  const rawEdges = snap.edges ?? snap.mentionEdges ?? [];
  const precomputedEdges: ComputedEdge[] = [];
  if (Array.isArray(rawEdges)) {
    for (const e of rawEdges) {
      if (!e || typeof e.from !== 'string' || typeof e.to !== 'string') continue;
      const count = typeof e.count === 'number' ? e.count : 1;
      precomputedEdges.push({
        from: e.from,
        to: e.to,
        count,
        direct: typeof e.direct === 'number' ? e.direct : count,
        viaAll: typeof e.viaAll === 'number' ? e.viaAll : 0,
        lastSeq: typeof e.lastSeq === 'number' ? e.lastSeq : 0,
      });
    }
  }

  const headSeq =
    typeof snap.headSeq === 'number'
      ? snap.headSeq
      : typeof snap.head === 'number'
        ? snap.head
        : posts.length > 0
          ? Math.max(...posts.map((p) => p.seq))
          : 0;

  const hasSwarm = Boolean(snap.id || snap.title || members.length > 0 || posts.length > 0);
  return { hasSwarm, headSeq, members, posts, precomputedEdges, localeOverride };
}

function ensureGraphStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ELEMENT_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
.agy-graph-root {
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
.agy-graph-toolbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 10px;
  background: var(--orca-card);
  border-bottom: 1px solid var(--orca-border);
}
.agy-graph-toggles,
.agy-graph-stats {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.agy-graph-stats {
  font-size: 11px;
  font-family: var(--orca-font-mono, monospace);
  color: var(--orca-muted-foreground);
}
.agy-graph-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 25px;
  padding: 0 8px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border);
  background: var(--orca-secondary);
  color: var(--orca-foreground);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  user-select: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.agy-graph-btn:hover:not(:disabled) {
  background: var(--orca-accent);
  border-color: var(--orca-primary);
}
.agy-graph-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.agy-graph-btn[aria-pressed="true"] {
  background: color-mix(in srgb, var(--orca-primary) 18%, var(--orca-card));
  border-color: var(--orca-primary);
  color: var(--orca-primary);
}
.agy-graph-live-pill[aria-pressed="true"] {
  background: var(--orca-primary);
  border-color: var(--orca-primary);
  color: var(--orca-primary-foreground);
  font-weight: 600;
}
.agy-graph-canvas-wrap {
  flex: 1 1 auto;
  min-height: 220px;
  overflow: auto;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--orca-background);
}
.agy-graph-svg {
  width: 100%;
  height: 100%;
  min-height: 260px;
  display: block;
}
.agy-graph-empty {
  padding: 24px 14px;
  text-align: center;
  font-size: 12px;
  color: var(--orca-muted-foreground);
}
.agy-graph-edge-group {
  cursor: pointer;
}
.agy-graph-edge-path {
  fill: none;
  stroke: color-mix(in srgb, var(--orca-primary) 64%, var(--orca-border));
  stroke-linecap: round;
  opacity: 0.78;
  transition: opacity 120ms ease, stroke 120ms ease;
}
.agy-graph-edge-path.is-via-all {
  stroke: var(--orca-muted-foreground);
  stroke-dasharray: 5 4;
  opacity: 0.56;
}
.agy-graph-edge-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 14px;
}
.agy-graph-edge-badge {
  fill: var(--orca-card);
  stroke: var(--orca-border);
  stroke-width: 1px;
}
.agy-graph-edge-label {
  fill: var(--orca-muted-foreground);
  font-family: var(--orca-font-mono, monospace);
  font-size: 9.5px;
  text-anchor: middle;
  dominant-baseline: central;
  pointer-events: none;
}
.agy-graph-edge-group:hover .agy-graph-edge-path,
.agy-graph-edge-group.is-highlighted .agy-graph-edge-path {
  stroke: var(--orca-primary);
  opacity: 1;
}
.agy-graph-svg.has-focus .agy-graph-edge-group:not(.is-highlighted) {
  opacity: 0.22;
}
.agy-graph-svg.has-focus .agy-graph-node:not(.is-highlighted) {
  opacity: 0.45;
}
.agy-graph-node {
  cursor: pointer;
  transition: opacity 120ms ease;
}
.agy-graph-node:focus-visible .agy-graph-pill {
  stroke: var(--orca-ring);
  stroke-width: 2.2px;
}
.agy-graph-pill {
  fill: var(--orca-card);
  stroke: var(--orca-border);
  stroke-width: 1.25px;
  transition: stroke 120ms ease, fill 120ms ease;
}
.agy-graph-node.is-coordinator .agy-graph-pill {
  stroke: var(--orca-primary);
  fill: color-mix(in srgb, var(--orca-primary) 11%, var(--orca-card));
}
.agy-graph-node:hover .agy-graph-pill,
.agy-graph-node.is-selected .agy-graph-pill {
  stroke: var(--orca-primary);
  stroke-width: 1.85px;
  fill: var(--orca-accent);
}
.agy-graph-node-label {
  fill: var(--orca-foreground);
  font-family: var(--orca-font-sans, sans-serif);
  font-size: 11.5px;
  font-weight: 600;
  dominant-baseline: central;
  pointer-events: none;
}
.agy-graph-dot {
  stroke: var(--orca-card);
  stroke-width: 1.2px;
}
.agy-graph-dot.status-working {
  fill: var(--tone-ok, var(--orca-primary));
  animation: agy-graph-pulse 1.8s ease-in-out infinite;
}
.agy-graph-dot.status-waiting {
  fill: var(--orca-primary);
}
.agy-graph-dot.status-stopped,
.agy-graph-dot.status-killed {
  fill: var(--orca-muted-foreground);
}
.agy-graph-dot.status-error,
.agy-graph-dot.status-quota {
  fill: var(--orca-destructive);
}
.agy-graph-all-badge {
  fill: color-mix(in srgb, var(--orca-primary) 18%, var(--orca-secondary));
  stroke: color-mix(in srgb, var(--orca-primary) 45%, var(--orca-border));
  stroke-width: 1px;
}
.agy-graph-all-text {
  fill: var(--orca-primary);
  font-family: var(--orca-font-mono, monospace);
  font-size: 9.5px;
  font-weight: 600;
  text-anchor: middle;
  dominant-baseline: central;
  pointer-events: none;
}
.agy-graph-replay {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 10px;
  background: var(--orca-card);
  border-top: 1px solid var(--orca-border);
}
.agy-graph-replay-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.agy-graph-slider {
  flex: 1 1 130px;
  min-width: 90px;
  accent-color: var(--orca-primary);
  cursor: pointer;
}
.agy-graph-seq-readout {
  font-family: var(--orca-font-mono, monospace);
  font-size: 11px;
  color: var(--orca-muted-foreground);
  min-width: 66px;
  text-align: right;
}
.agy-graph-speed-group {
  display: inline-flex;
  border: 1px solid var(--orca-border);
  border-radius: var(--orca-radius, 6px);
  overflow: hidden;
  background: var(--orca-muted);
}
.agy-graph-speed-btn {
  border: 0;
  background: transparent;
  color: var(--orca-muted-foreground);
  font-family: var(--orca-font-mono, monospace);
  font-size: 10.5px;
  padding: 3px 6px;
  cursor: pointer;
}
.agy-graph-speed-btn[aria-pressed="true"] {
  background: var(--orca-primary);
  color: var(--orca-primary-foreground);
  font-weight: 600;
}
.agy-graph-preview {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 3px 7px;
  border-radius: var(--orca-radius, 6px);
  background: var(--orca-muted);
  border: 1px solid var(--orca-border);
  font-size: 11.5px;
}
.agy-graph-preview-seq {
  flex: 0 0 auto;
  border: 1px solid color-mix(in srgb, var(--orca-primary) 42%, var(--orca-border));
  background: color-mix(in srgb, var(--orca-primary) 14%, var(--orca-card));
  color: var(--orca-primary);
  border-radius: 999px;
  padding: 1px 7px;
  font-family: var(--orca-font-mono, monospace);
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}
.agy-graph-preview-agent {
  flex: 0 0 auto;
  font-weight: 600;
  color: var(--orca-foreground);
  cursor: pointer;
}
.agy-graph-preview-channel {
  flex: 0 0 auto;
  font-family: var(--orca-font-mono, monospace);
  font-size: 10.5px;
  color: var(--orca-muted-foreground);
}
.agy-graph-preview-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--orca-muted-foreground);
}
@keyframes agy-graph-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
@media (prefers-reduced-motion: reduce) {
  .agy-graph-dot.status-working {
    animation: none !important;
  }
  .agy-graph-btn,
  .agy-graph-edge-path,
  .agy-graph-node,
  .agy-graph-pill {
    transition: none !important;
  }
}
`;
  doc.head.appendChild(style);
}

function createSvgElement<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
): SVGElementTagNameMap[K] {
  return doc.createElementNS(SVG_NS, tag);
}

/**
 * Mounts the interactive SVG `@mention` graph + replay controller into `container`.
 */
export function renderGraphView(
  container: HTMLElement,
  snapshot: any,
  options: GraphViewOptions,
): GraphViewController {
  const doc = container.ownerDocument;
  ensureGraphStyles(doc);

  let destroyed = false;
  let currentData = normalizeSnapshotForGraph(snapshot);
  let hideInactive = false;
  let expandAll = false;
  let layoutMode: 'radial' | 'layered' = 'radial';
  let cursorSeq: number | null = null; // null = Live (#head)
  let isPlaying = false;
  let speed: 1 | 2 | 4 = 1;
  let selectedMember: string | null = null;
  let focusedMember: string | null = null;
  let playTimer: ReturnType<typeof setInterval> | null = null;

  const win = doc.defaultView;
  const reducedMotionQuery =
    win && typeof win.matchMedia === 'function'
      ? win.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

  const getCopy = () => {
    const lang: GraphLocale =
      currentData.localeOverride ?? (options.locale === 'ru' ? 'ru' : 'en');
    return COPY[lang];
  };

  // Clear host container safely
  container.replaceChildren();

  const root = doc.createElement('div');
  root.className = 'agy-graph-root';

  // Top toolbar
  const toolbar = doc.createElement('div');
  toolbar.className = 'agy-graph-toolbar';

  const togglesWrap = doc.createElement('div');
  togglesWrap.className = 'agy-graph-toggles';

  const hideInactiveBtn = doc.createElement('button');
  hideInactiveBtn.type = 'button';
  hideInactiveBtn.className = 'agy-graph-btn';

  const expandAllBtn = doc.createElement('button');
  expandAllBtn.type = 'button';
  expandAllBtn.className = 'agy-graph-btn';

  const layoutModeBtn = doc.createElement('button');
  layoutModeBtn.type = 'button';
  layoutModeBtn.className = 'agy-graph-btn';

  togglesWrap.append(hideInactiveBtn, expandAllBtn, layoutModeBtn);

  const statsEl = doc.createElement('div');
  statsEl.className = 'agy-graph-stats';

  toolbar.append(togglesWrap, statsEl);

  // Center SVG canvas wrapper
  const canvasWrap = doc.createElement('div');
  canvasWrap.className = 'agy-graph-canvas-wrap';

  // Bottom Replay bar
  const replayBar = doc.createElement('div');
  replayBar.className = 'agy-graph-replay';

  const replayControls = doc.createElement('div');
  replayControls.className = 'agy-graph-replay-controls';

  const stepBackBtn = doc.createElement('button');
  stepBackBtn.type = 'button';
  stepBackBtn.className = 'agy-graph-btn';
  stepBackBtn.textContent = '\u25C0\uFE0E';

  const playPauseBtn = doc.createElement('button');
  playPauseBtn.type = 'button';
  playPauseBtn.className = 'agy-graph-btn';

  const stepForwardBtn = doc.createElement('button');
  stepForwardBtn.type = 'button';
  stepForwardBtn.className = 'agy-graph-btn';
  stepForwardBtn.textContent = '\u25B6\uFE0E|';

  const slider = doc.createElement('input');
  slider.type = 'range';
  slider.className = 'agy-graph-slider';
  slider.min = '1';
  slider.max = '1';
  slider.value = '1';

  const seqReadout = doc.createElement('span');
  seqReadout.className = 'agy-graph-seq-readout';

  const speedGroup = doc.createElement('div');
  speedGroup.className = 'agy-graph-speed-group';
  const speedButtons = new Map<1 | 2 | 4, HTMLButtonElement>();
  for (const s of [1, 2, 4] as const) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'agy-graph-speed-btn';
    btn.textContent = `${s}x`;
    btn.addEventListener('click', () => {
      speed = s;
      if (isPlaying) {
        restartPlayTimer();
      }
      render();
    });
    speedButtons.set(s, btn);
    speedGroup.appendChild(btn);
  }

  const liveBtn = doc.createElement('button');
  liveBtn.type = 'button';
  liveBtn.className = 'agy-graph-btn agy-graph-live-pill';

  replayControls.append(
    stepBackBtn,
    playPauseBtn,
    stepForwardBtn,
    slider,
    seqReadout,
    speedGroup,
    liveBtn,
  );

  const previewBar = doc.createElement('div');
  previewBar.className = 'agy-graph-preview';

  replayBar.append(replayControls, previewBar);
  root.append(toolbar, canvasWrap, replayBar);
  container.appendChild(root);

  const stopPlayTimer = (): void => {
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
    isPlaying = false;
  };

  const getDistinctSeqs = (): number[] => {
    const seqs = Array.from(new Set(currentData.posts.map((p) => p.seq))).sort((a, b) => a - b);
    return seqs;
  };

  const stepReplayBy = (delta: -1 | 1): void => {
    const seqs = getDistinctSeqs();
    if (seqs.length === 0) {
      stopPlayTimer();
      return;
    }
    const maxSeq = seqs[seqs.length - 1];
    const effective = cursorSeq === null ? maxSeq : cursorSeq;

    if (delta < 0) {
      // Find largest seq strictly less than effective
      let prev = seqs[0];
      for (const s of seqs) {
        if (s < effective) prev = s;
        else break;
      }
      cursorSeq = prev >= maxSeq ? null : prev;
    } else {
      // Find smallest seq strictly greater than effective
      let next: number | null = null;
      for (const s of seqs) {
        if (s > effective) {
          next = s;
          break;
        }
      }
      if (next === null || next >= maxSeq) {
        cursorSeq = null;
        stopPlayTimer();
      } else {
        cursorSeq = next;
      }
    }
    render();
  };

  const restartPlayTimer = (): void => {
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
    if (!isPlaying) return;
    const baseMs = reducedMotionQuery?.matches ? 1000 : 880;
    const intervalMs = Math.max(180, Math.round(baseMs / speed));
    playTimer = setInterval(() => {
      if (destroyed) {
        stopPlayTimer();
        return;
      }
      stepReplayBy(1);
    }, intervalMs);
  };

  hideInactiveBtn.addEventListener('click', () => {
    hideInactive = !hideInactive;
    render();
  });

  expandAllBtn.addEventListener('click', () => {
    expandAll = !expandAll;
    render();
  });

  layoutModeBtn.addEventListener('click', () => {
    layoutMode = layoutMode === 'radial' ? 'layered' : 'radial';
    render();
  });

  stepBackBtn.addEventListener('click', () => {
    stopPlayTimer();
    stepReplayBy(-1);
  });

  stepForwardBtn.addEventListener('click', () => {
    stopPlayTimer();
    stepReplayBy(1);
  });

  playPauseBtn.addEventListener('click', () => {
    const seqs = getDistinctSeqs();
    if (seqs.length === 0) return;
    if (isPlaying) {
      stopPlayTimer();
      render();
      return;
    }
    // If already at live head, start replay from the first message
    if (cursorSeq === null || cursorSeq >= seqs[seqs.length - 1]) {
      cursorSeq = seqs[0];
    }
    isPlaying = true;
    restartPlayTimer();
    render();
  });

  slider.addEventListener('input', () => {
    stopPlayTimer();
    const maxSeq = currentData.posts.length > 0
      ? Math.max(...currentData.posts.map((p) => p.seq))
      : currentData.headSeq;
    const val = Number(slider.value);
    if (!Number.isFinite(val) || val >= maxSeq) {
      cursorSeq = null;
    } else {
      cursorSeq = Math.max(1, Math.floor(val));
    }
    render();
  });

  liveBtn.addEventListener('click', () => {
    stopPlayTimer();
    cursorSeq = null;
    render();
  });

  const render = (): void => {
    if (destroyed) return;
    const c = getCopy();

    hideInactiveBtn.textContent = c.hideInactive;
    hideInactiveBtn.setAttribute('aria-pressed', String(hideInactive));

    expandAllBtn.textContent = c.expandAll;
    expandAllBtn.setAttribute('aria-pressed', String(expandAll));

    layoutModeBtn.textContent = layoutMode === 'radial' ? c.layoutRadial : c.layoutLayered;
    layoutModeBtn.setAttribute('aria-pressed', String(layoutMode === 'layered'));

    stepBackBtn.title = c.stepBack;
    stepBackBtn.setAttribute('aria-label', c.stepBack);
    stepForwardBtn.title = c.stepForward;
    stepForwardBtn.setAttribute('aria-label', c.stepForward);

    playPauseBtn.textContent = isPlaying ? `\u23F8\uFE0E ${c.pause}` : `\u25B6\uFE0E ${c.play}`;
    playPauseBtn.setAttribute('aria-pressed', String(isPlaying));

    for (const [s, btn] of speedButtons.entries()) {
      btn.setAttribute('aria-pressed', String(speed === s));
    }

    const slice = computeReplaySlice(currentData.posts, currentData.members, cursorSeq, {
      expandAll,
      hideInactive,
    });

    // If snapshot supplied precomputed edges without full post history, honor them in Live mode
    const effectiveEdges =
      slice.posts.length === 0 && slice.isLive && currentData.precomputedEdges.length > 0
        ? currentData.precomputedEdges.filter((e) =>
            slice.visibleMembers.some((m) => m.name === e.from) &&
            slice.visibleMembers.some((m) => m.name === e.to),
          )
        : slice.edges;

    const layout = computeGraphLayout(slice.visibleMembers, effectiveEdges, {
      width: Math.max(620, canvasWrap.clientWidth || 740),
      height: Math.max(340, canvasWrap.clientHeight || 440),
      mode: layoutMode,
      allBroadcastCounts: slice.allBroadcastCounts,
      postCountsByAgent: slice.postCountsByAgent,
    });

    statsEl.textContent = `${layout.nodes.length} ${c.nodesLabel} · ${layout.edges.length} ${c.edgesLabel}`;

    const head = Math.max(slice.maxSeq, currentData.headSeq);
    const hasPosts = currentData.posts.length > 0;
    const minSlider = Math.max(1, slice.minSeq || 1);
    const maxSlider = Math.max(minSlider, head || 1);
    const shownSeq = slice.isLive ? head : slice.cursorSeq;

    slider.min = String(minSlider);
    slider.max = String(maxSlider);
    slider.value = String(Math.max(minSlider, Math.min(maxSlider, shownSeq || 1)));
    slider.disabled = !hasPosts || maxSlider <= minSlider;

    stepBackBtn.disabled = !hasPosts || (!slice.isLive && slice.cursorSeq <= slice.minSeq);
    stepForwardBtn.disabled = !hasPosts || slice.isLive;
    playPauseBtn.disabled = !hasPosts || slice.maxSeq <= slice.minSeq;

    seqReadout.textContent = head > 0 ? `#${shownSeq} / #${head}` : '#0';
    liveBtn.textContent = `\u25CF ${c.live}`;
    liveBtn.setAttribute('aria-pressed', String(slice.isLive));
    liveBtn.disabled = slice.isLive && !isPlaying;

    // Post preview bar
    previewBar.replaceChildren();
    if (slice.currentPost) {
      const post = slice.currentPost;
      const seqPill = doc.createElement('button');
      seqPill.type = 'button';
      seqPill.className = 'agy-graph-preview-seq';
      seqPill.textContent = `#${post.seq}`;
      seqPill.title = `${c.jumpToSeq} #${post.seq}`;
      seqPill.addEventListener('click', () => {
        options.onJumpSeq?.(post.seq);
      });

      const agentSpan = doc.createElement('span');
      agentSpan.className = 'agy-graph-preview-agent';
      agentSpan.textContent = `@${post.agent}`;
      agentSpan.addEventListener('click', () => {
        options.onSelectMember?.(post.agent);
      });

      previewBar.append(seqPill, agentSpan);

      if (post.channel && post.channel !== 'main') {
        const chSpan = doc.createElement('span');
        chSpan.className = 'agy-graph-preview-channel';
        chSpan.textContent = `#${post.channel}`;
        previewBar.appendChild(chSpan);
      }

      const textSpan = doc.createElement('span');
      textSpan.className = 'agy-graph-preview-text';
      const singleLine = post.text.replace(/\s+/g, ' ').trim();
      textSpan.textContent = singleLine.length > 180 ? `${singleLine.slice(0, 177)}…` : singleLine;
      textSpan.title = singleLine.slice(0, 400);
      previewBar.appendChild(textSpan);
    } else {
      const emptyPreview = doc.createElement('span');
      emptyPreview.className = 'agy-graph-preview-text';
      emptyPreview.textContent = c.noPosts;
      previewBar.appendChild(emptyPreview);
    }

    // SVG Canvas
    canvasWrap.replaceChildren();
    if (!currentData.hasSwarm) {
      const empty = doc.createElement('div');
      empty.className = 'agy-graph-empty';
      empty.textContent = c.emptyGraph;
      canvasWrap.appendChild(empty);
      return;
    }

    if (layout.nodes.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'agy-graph-empty';
      empty.textContent = c.allHidden;
      canvasWrap.appendChild(empty);
      return;
    }

    const svg = createSvgElement(doc, 'svg');
    svg.setAttribute('class', 'agy-graph-svg');
    svg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
    svg.setAttribute('role', 'img');

    const defs = createSvgElement(doc, 'defs');

    const makeMarker = (id: string, colorExpr: string) => {
      const marker = createSvgElement(doc, 'marker');
      marker.setAttribute('id', id);
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', '8.5');
      marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', '6');
      marker.setAttribute('markerHeight', '6');
      marker.setAttribute('orient', 'auto-start-reverse');
      const arrow = createSvgElement(doc, 'path');
      arrow.setAttribute('d', 'M 0 1.5 L 9 5 L 0 8.5 z');
      arrow.setAttribute('fill', colorExpr);
      marker.appendChild(arrow);
      return marker;
    };

    defs.append(
      makeMarker('agy-arrow-direct', 'var(--orca-primary)'),
      makeMarker('agy-arrow-all', 'var(--orca-muted-foreground)'),
    );
    svg.appendChild(defs);

    const edgesLayer = createSvgElement(doc, 'g');
    const nodesLayer = createSvgElement(doc, 'g');

    const edgeDomRefs: Array<{ edge: LayoutEdge; group: SVGGElement }> = [];
    const nodeDomRefs = new Map<string, SVGGElement>();

    const applyHighlight = (memberId: string | null) => {
      const activeId = memberId ?? selectedMember;
      if (!activeId) {
        svg.classList.remove('has-focus');
        for (const { group } of edgeDomRefs) group.classList.remove('is-highlighted');
        for (const g of nodeDomRefs.values()) g.classList.remove('is-highlighted');
        return;
      }
      svg.classList.add('has-focus');
      const neighbors = new Set<string>([activeId]);
      for (const { edge, group } of edgeDomRefs) {
        const incident = edge.from === activeId || edge.to === activeId;
        group.classList.toggle('is-highlighted', incident);
        if (incident) {
          neighbors.add(edge.from);
          neighbors.add(edge.to);
        }
      }
      for (const [id, g] of nodeDomRefs.entries()) {
        g.classList.toggle('is-highlighted', neighbors.has(id));
      }
    };

    for (const edge of layout.edges) {
      const g = createSvgElement(doc, 'g');
      g.setAttribute('class', 'agy-graph-edge-group');

      const isViaAllOnly = edge.direct === 0 && edge.viaAll > 0;
      const path = createSvgElement(doc, 'path');
      path.setAttribute(
        'class',
        isViaAllOnly ? 'agy-graph-edge-path is-via-all' : 'agy-graph-edge-path',
      );
      path.setAttribute('d', edge.path);
      path.setAttribute('stroke-width', String(edge.strokeWidth));
      path.setAttribute(
        'marker-end',
        isViaAllOnly ? 'url(#agy-arrow-all)' : 'url(#agy-arrow-direct)',
      );

      const hit = createSvgElement(doc, 'path');
      hit.setAttribute('class', 'agy-graph-edge-hit');
      hit.setAttribute('d', edge.path);

      const title = createSvgElement(doc, 'title');
      const parts = [`@${edge.from} → @${edge.to}: ${edge.count}`];
      if (edge.direct > 0) parts.push(`${edge.direct} ${c.directMentions}`);
      if (edge.viaAll > 0) parts.push(`${edge.viaAll} ${c.viaAllMentions}`);
      if (edge.lastSeq > 0) parts.push(`${c.lastPost} #${edge.lastSeq}`);
      title.textContent = parts.join(' · ');
      g.append(title, path, hit);

      if (edge.count > 1 || edge.lastSeq > 0) {
        const labelStr = edge.count > 1 ? `${edge.count}` : `#${edge.lastSeq}`;
        const bw = Math.max(20, labelStr.length * 6.5 + 8);
        const badge = createSvgElement(doc, 'rect');
        badge.setAttribute('class', 'agy-graph-edge-badge');
        badge.setAttribute('x', String(roundCoord(edge.labelX - bw / 2)));
        badge.setAttribute('y', String(roundCoord(edge.labelY - 8)));
        badge.setAttribute('width', String(roundCoord(bw)));
        badge.setAttribute('height', '16');
        badge.setAttribute('rx', '8');

        const label = createSvgElement(doc, 'text');
        label.setAttribute('class', 'agy-graph-edge-label');
        label.setAttribute('x', String(edge.labelX));
        label.setAttribute('y', String(edge.labelY));
        label.textContent = labelStr;
        g.append(badge, label);
      }

      if (edge.lastSeq > 0) {
        g.addEventListener('click', (ev) => {
          ev.stopPropagation();
          options.onJumpSeq?.(edge.lastSeq);
        });
      }

      edgeDomRefs.push({ edge, group: g });
      edgesLayer.appendChild(g);
    }

    const statusLabel = (s: NormalizedMemberStatus): string => {
      switch (s) {
        case 'working':
          return c.statusWorking;
        case 'stopped':
          return c.statusStopped;
        case 'killed':
          return c.statusKilled;
        case 'error':
          return c.statusError;
        case 'quota':
          return c.statusQuota;
        default:
          return c.statusWaiting;
      }
    };

    for (const node of layout.nodes) {
      const g = createSvgElement(doc, 'g');
      const classes = ['agy-graph-node'];
      if (node.id === 'coordinator' || node.role === 'coordinator') {
        classes.push('is-coordinator');
      }
      if (selectedMember === node.id) {
        classes.push('is-selected');
      }
      g.setAttribute('class', classes.join(' '));
      g.setAttribute('transform', `translate(${node.x}, ${node.y})`);
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      g.setAttribute('aria-label', `@${node.label} (${statusLabel(node.status)})`);

      const title = createSvgElement(doc, 'title');
      const tooltipParts = [`@${node.label}`, statusLabel(node.status)];
      if (node.postCount > 0) tooltipParts.push(`${c.postsCountLabel}: ${node.postCount}`);
      if (node.allCount > 0) tooltipParts.push(`${c.broadcastTitle}: ${node.allCount}`);
      title.textContent = tooltipParts.join(' · ');

      const halfW = node.width / 2;
      const halfH = node.height / 2;

      const pill = createSvgElement(doc, 'rect');
      pill.setAttribute('class', 'agy-graph-pill');
      pill.setAttribute('x', String(-halfW));
      pill.setAttribute('y', String(-halfH));
      pill.setAttribute('width', String(node.width));
      pill.setAttribute('height', String(node.height));
      pill.setAttribute('rx', String(halfH));

      const dot = createSvgElement(doc, 'circle');
      dot.setAttribute('class', `agy-graph-dot status-${node.status}`);
      dot.setAttribute('cx', String(-halfW + 14));
      dot.setAttribute('cy', '0');
      dot.setAttribute('r', '4.6');

      const badgeText = node.allCount > 0 ? `@all ${node.allCount}` : '';
      const badgeWidth = badgeText ? Math.max(40, badgeText.length * 5.8 + 10) : 0;
      const maxChars = Math.max(8, Math.floor((node.width - 28 - badgeWidth) / 6.7));
      const displayLabel =
        node.label.length > maxChars ? `${node.label.slice(0, maxChars - 1)}…` : node.label;

      const text = createSvgElement(doc, 'text');
      text.setAttribute('class', 'agy-graph-node-label');
      text.setAttribute('x', String(-halfW + 25));
      text.setAttribute('y', '0');
      text.textContent = displayLabel;

      g.append(title, pill, dot, text);

      if (badgeText) {
        const bx = halfW - badgeWidth - 6;
        const badgeRect = createSvgElement(doc, 'rect');
        badgeRect.setAttribute('class', 'agy-graph-all-badge');
        badgeRect.setAttribute('x', String(roundCoord(bx)));
        badgeRect.setAttribute('y', '-9');
        badgeRect.setAttribute('width', String(roundCoord(badgeWidth)));
        badgeRect.setAttribute('height', '18');
        badgeRect.setAttribute('rx', '9');

        const badgeLabel = createSvgElement(doc, 'text');
        badgeLabel.setAttribute('class', 'agy-graph-all-text');
        badgeLabel.setAttribute('x', String(roundCoord(bx + badgeWidth / 2)));
        badgeLabel.setAttribute('y', '0');
        badgeLabel.textContent = badgeText;

        g.append(badgeRect, badgeLabel);
      }

      const selectNode = () => {
        selectedMember = selectedMember === node.id ? null : node.id;
        applyHighlight(focusedMember);
        options.onSelectMember?.(node.id);
      };

      g.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectNode();
      });
      g.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          selectNode();
        }
      });
      g.addEventListener('mouseenter', () => {
        focusedMember = node.id;
        applyHighlight(node.id);
      });
      g.addEventListener('mouseleave', () => {
        focusedMember = null;
        applyHighlight(null);
      });
      g.addEventListener('focus', () => {
        focusedMember = node.id;
        applyHighlight(node.id);
      });
      g.addEventListener('blur', () => {
        focusedMember = null;
        applyHighlight(null);
      });

      nodeDomRefs.set(node.id, g);
      nodesLayer.appendChild(g);
    }

    svg.addEventListener('click', () => {
      if (selectedMember !== null) {
        selectedMember = null;
        applyHighlight(null);
      }
    });

    svg.append(edgesLayer, nodesLayer);
    applyHighlight(focusedMember);
    canvasWrap.appendChild(svg);
  };

  render();

  return {
    update(nextSnapshot: any): void {
      if (destroyed) return;
      currentData = normalizeSnapshotForGraph(nextSnapshot);
      // If user stepped back into history, preserve their replay cursor unless board shrank past it
      if (cursorSeq !== null && currentData.posts.length > 0) {
        const maxSeq = Math.max(...currentData.posts.map((p) => p.seq));
        if (cursorSeq >= maxSeq) {
          cursorSeq = null;
        }
      }
      render();
    },
    pause(): void {
      if (destroyed) return;
      if (isPlaying || playTimer !== null) {
        stopPlayTimer();
        render();
      }
    },
    isPlaying(): boolean {
      return !destroyed && isPlaying && playTimer !== null;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      stopPlayTimer();
      container.replaceChildren();
    },
  };
}
