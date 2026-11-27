import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeGraphLayout,
  computeReplaySlice,
  type GraphMemberInput,
  type GraphPostInput,
} from '../src/panel/graph.ts';

import {
  IFRAME_RATE_LIMIT_MS,
  IFRAME_SOURCE_BURST_LIMIT,
  MAX_IFRAME_PAYLOAD_BYTES,
  NARRATOR_IFRAME_CSP,
  NARRATOR_IFRAME_SANDBOX,
  buildHardenedNarratorSrcdoc,
  createIframeMessageGate,
  formatNarratorFeedback,
  sanitizeNarratorView,
  validateNarratorAction,
} from '../src/panel/narrator-frame.ts';

describe('computeReplaySlice', () => {
  const sampleMembers: GraphMemberInput[] = [
    { name: 'coordinator', role: 'coordinator', addedBy: null, status: 'waiting' },
    { name: 'panel-shell', role: 'worker', addedBy: 'coordinator', status: 'working' },
    { name: 'panel-viz', role: 'worker', addedBy: 'coordinator', status: 'working' },
    { name: 'rev-ui', role: 'worker', addedBy: 'coordinator', status: 'waiting' },
    { name: 'old-helper', role: 'worker', addedBy: 'panel-viz', status: 'killed', killed: true },
    { name: 'silent-worker', role: 'worker', addedBy: 'coordinator', status: 'waiting' },
  ];

  const samplePosts: GraphPostInput[] = [
    { seq: 1, agent: 'coordinator', text: '@panel-shell @panel-viz build the UI slices' },
    { seq: 2, agent: 'coordinator', text: '@all follow shared workspace inherit rules!' },
    { seq: 3, agent: 'panel-viz', text: 'Ready for review @rev-ui (ignores email user@rev-ui.dev)' },
    { seq: 4, agent: 'rev-ui', text: '@panel-viz looks great, approved! @coordinator' },
  ];

  it('computes live slice by default with @all badge counts and unexpanded @all edges', () => {
    const slice = computeReplaySlice(samplePosts, sampleMembers, null, {
      expandAll: false,
      hideInactive: false,
    });

    assert.equal(slice.isLive, true);
    assert.equal(slice.minSeq, 1);
    assert.equal(slice.maxSeq, 4);
    assert.equal(slice.cursorSeq, 4);
    assert.equal(slice.currentPost?.seq, 4);
    assert.equal(slice.allBroadcastCounts['coordinator'], 1);

    const coordToViz = slice.edges.find((e) => e.from === 'coordinator' && e.to === 'panel-viz');
    assert.ok(coordToViz);
    if (!coordToViz) throw new Error('expected coordToViz');
    assert.equal(coordToViz.direct, 1);
    assert.equal(coordToViz.viaAll, 0);
    assert.equal(coordToViz.count, 1);

    // Without expandAll, coordinator -> rev-ui should NOT exist because seq #2 was @all only
    const coordToRev = slice.edges.find((e) => e.from === 'coordinator' && e.to === 'rev-ui');
    assert.equal(coordToRev, undefined);
  });

  it('expands @all into viaAll edges when expandAll is enabled', () => {
    const slice = computeReplaySlice(samplePosts, sampleMembers, null, {
      expandAll: true,
      hideInactive: false,
    });

    const coordToRev = slice.edges.find((e) => e.from === 'coordinator' && e.to === 'rev-ui');
    assert.ok(coordToRev);
    if (!coordToRev) throw new Error('expected coordToRev');
    assert.equal(coordToRev.direct, 0);
    assert.equal(coordToRev.viaAll, 1);
    assert.equal(coordToRev.lastSeq, 2);

    const coordToViz = slice.edges.find((e) => e.from === 'coordinator' && e.to === 'panel-viz');
    assert.ok(coordToViz);
    if (!coordToViz) throw new Error('expected coordToViz');
    assert.equal(coordToViz.direct, 1);
    assert.equal(coordToViz.viaAll, 1);
    assert.equal(coordToViz.count, 2);
  });

  it('slices history accurately at an intermediate replay cursorSeq', () => {
    const sliceAt2 = computeReplaySlice(samplePosts, sampleMembers, 2);
    assert.equal(sliceAt2.isLive, false);
    assert.equal(sliceAt2.cursorSeq, 2);
    assert.equal(sliceAt2.posts.length, 2);
    assert.equal(sliceAt2.currentPost?.seq, 2);
    assert.equal(
      sliceAt2.edges.find((e) => e.from === 'panel-viz' && e.to === 'rev-ui'),
      undefined,
    );
  });

  it('filters out killed and uninvolved idle members when hideInactive is enabled', () => {
    const slice = computeReplaySlice(samplePosts, sampleMembers, 4, {
      hideInactive: true,
      expandAll: false,
    });
    const visibleNames = slice.visibleMembers.map((m) => m.name);
    assert.ok(visibleNames.includes('coordinator'));
    assert.ok(visibleNames.includes('panel-shell'));
    assert.ok(visibleNames.includes('panel-viz'));
    assert.ok(visibleNames.includes('rev-ui'));
    assert.ok(!visibleNames.includes('old-helper'));
    assert.ok(!visibleNames.includes('silent-worker'));
  });
});

describe('computeGraphLayout', () => {
  const members: GraphMemberInput[] = [
    { name: 'coordinator', role: 'coordinator', addedBy: null, status: 'waiting' },
    { name: 'worker-a', role: 'worker', addedBy: 'coordinator', status: 'working' },
    { name: 'worker-b', role: 'worker', addedBy: 'coordinator', status: 'waiting' },
    { name: 'sub-helper', role: 'worker', addedBy: 'worker-a', status: 'working' },
  ];

  const edges = [
    { from: 'coordinator', to: 'worker-a', count: 3, direct: 3, viaAll: 0, lastSeq: 5 },
    { from: 'worker-a', to: 'coordinator', count: 1, direct: 1, viaAll: 0, lastSeq: 6 },
    { from: 'worker-a', to: 'sub-helper', count: 2, direct: 2, viaAll: 0, lastSeq: 7 },
  ];

  it('produces 100% deterministic radial coordinates and separated bidirectional Bezier paths', () => {
    const layout1 = computeGraphLayout(members, edges, {
      width: 800,
      height: 500,
      mode: 'radial',
      allBroadcastCounts: { coordinator: 2 },
    });
    const layout2 = computeGraphLayout([...members].reverse(), [...edges].reverse(), {
      width: 800,
      height: 500,
      mode: 'radial',
      allBroadcastCounts: { coordinator: 2 },
    });

    assert.deepEqual(layout1, layout2);
    assert.equal(layout1.nodes.length, 4);
    assert.equal(layout1.edges.length, 3);

    const coord = layout1.nodes.find((n) => n.id === 'coordinator')!;
    const workerA = layout1.nodes.find((n) => n.id === 'worker-a')!;
    const subHelper = layout1.nodes.find((n) => n.id === 'sub-helper')!;

    assert.equal(coord.layer, 0);
    assert.equal(coord.allCount, 2);
    assert.equal(workerA.layer, 1);
    assert.equal(subHelper.layer, 2);

    // Bidirectional edges must bend to opposite sides so their midpoints do not collide
    const ab = layout1.edges.find((e) => e.from === 'coordinator' && e.to === 'worker-a')!;
    const ba = layout1.edges.find((e) => e.from === 'worker-a' && e.to === 'coordinator')!;
    assert.equal(ab.isBidirectional, true);
    assert.equal(ba.isBidirectional, true);
    assert.ok(ab.path.startsWith('M '));
    assert.ok(ab.strokeWidth > ba.strokeWidth);
    assert.notDeepEqual(
      { x: ab.labelX, y: ab.labelY },
      { x: ba.labelX, y: ba.labelY },
    );
  });

  it('supports deterministic layered hierarchy mode', () => {
    const layered = computeGraphLayout(members, edges, { mode: 'layered', width: 760, height: 480 });
    const coord = layered.nodes.find((n) => n.id === 'coordinator')!;
    const workerA = layered.nodes.find((n) => n.id === 'worker-a')!;
    const subHelper = layered.nodes.find((n) => n.id === 'sub-helper')!;

    assert.ok(coord.y < workerA.y);
    assert.ok(workerA.y < subHelper.y);
  });
});

describe('sanitizeNarratorView & narrator sandbox hardening', () => {
  const roster = new Set(['coordinator', 'panel-viz', 'rev-ui']);

  it('ranks attention items, enforces roster & headSeq bounds, and drops unsafe actions', () => {
    const rawView = {
      version: 1,
      as_of_seq: 999, // clamped to headSeq (20)
      headline: 'UI slices under review\u0000',
      phase: { label: 'Review', index: 5, total: 3 },
      goal: { title: 'Ship AGY Swarm Bridge', line: 'All slices passing tests' },
      attention: [
        {
          id: 'att-fyi',
          kind: 'fyi',
          severity: 'low',
          title: 'FYI note',
          why: 'Minor update',
          refs: [{ seq: 5 }],
        },
        {
          id: 'att-quota',
          kind: 'quota',
          severity: 'high',
          title: 'Worker hit 429',
          why: 'Switch model needed',
          refs: [{ seq: 12 }, { seq: 999 }, { member: 'panel-viz' }, { member: 'intruder' }],
          actions: [
            { type: 'open_conv', target: 'panel-viz', label: 'Open worker' },
            { type: 'open_conv', target: 'intruder', label: 'Spoofed worker' },
            { type: 'board_post', target: 12 },
            { type: 'board_post', target: 42 },
            { type: 'url', target: 'javascript:alert(1)' },
            { type: 'url', target: 'https://github.com/Jozoko/orca-plugin-agy' },
            { type: 'file', target: 'C:/Users/Alice/.gemini/antigravity/brain/abc/plan.json' },
            { type: 'file', target: 'C:/Users/Alice/.gemini/antigravity/brain/abc/../../secret.txt' },
            { type: 'exec_shell', target: 'rm -rf /' },
          ],
        },
        {
          id: 'Invalid ID <script>',
          kind: 'decision',
          severity: 'med',
          title: 'Confirm merge order',
          why: 'Blocks final commit',
          refs: [{ seq: 10 }],
        },
      ],
      workstreams: [
        {
          id: 'ws-viz',
          title: 'Panel visualization',
          owners: ['panel-viz', 'ghost-agent'],
          state: 'active',
          note: 'Tests green',
          progress: { done: 3, total: 3 },
          refs: [{ seq: 15 }],
        },
      ],
      feedback_ack: { through_seq: 18, text: 'Switched to compact cards.' },
      now: {
        'panel-viz': 'Running tests',
        'ghost-agent': 'Should be stripped',
      },
    };

    const clean = sanitizeNarratorView(rawView, roster, 20);
    assert.ok(clean);
    if (!clean) throw new Error('expected clean');
    assert.equal(clean.as_of_seq, 20);
    assert.equal(clean.headline, 'UI slices under review');
    assert.deepEqual(clean.phase, { label: 'Review', index: 3, total: 3 });

    // Ranked: decision > quota > fyi
    assert.deepEqual(
      clean.attention.map((a) => a.kind),
      ['decision', 'quota', 'fyi'],
    );
    assert.match(clean.attention[0].id, /^[a-z0-9-]{1,40}$/);

    const quotaItem = clean.attention[1];
    assert.deepEqual(quotaItem.refs, [{ seq: 12 }, { member: 'panel-viz' }]);
    assert.deepEqual(
      quotaItem.actions.map((a) => `${a.type}:${a.target}`),
      [
        'open_conv:panel-viz',
        'board_post:12',
        'url:https://github.com/Jozoko/orca-plugin-agy',
        'file:C:/Users/Alice/.gemini/antigravity/brain/abc/plan.json',
      ],
    );

    assert.deepEqual(clean.workstreams[0].owners, ['panel-viz']);
    assert.deepEqual(clean.now, { 'panel-viz': 'Running tests' });
    assert.deepEqual(clean.feedback_ack, { through_seq: 18, text: 'Switched to compact cards.' });
  });

  it('rejects malformed JSON strings and payloads exceeding 64KB', () => {
    assert.equal(sanitizeNarratorView('{bad json', roster, 10), null);
    const huge = JSON.stringify({ headline: 'x'.repeat(70_000) });
    assert.equal(sanitizeNarratorView(huge, roster, 10), null);
  });

  it('enforces sandbox="allow-scripts" (never allow-same-origin) and strict srcdoc CSP', () => {
    assert.equal(NARRATOR_IFRAME_SANDBOX, 'allow-scripts');
    assert.ok(!NARRATOR_IFRAME_SANDBOX.includes('allow-same-origin'));
    assert.equal(
      NARRATOR_IFRAME_CSP,
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'",
    );

    const srcdoc = buildHardenedNarratorSrcdoc(
      '<base href="https://evil.example"><div id="root">Overview</div>',
      { colorScheme: 'dark' },
    );
    assert.ok(srcdoc);
    if (!srcdoc) throw new Error('expected srcdoc');
    assert.ok(srcdoc.includes(NARRATOR_IFRAME_CSP));
    assert.ok(!srcdoc.includes('<base'));
  });

  it('enforces iframe event.source check, <=8KB payload cap, and >=250ms rate limit', () => {
    const fakeIframeWindow = { id: 'sandbox-win' };
    let clock = 1_000;

    const gate = createIframeMessageGate({
      getExpectedSource: () => fakeIframeWindow,
      getRosterNames: () => roster,
      getHeadSeq: () => 25,
      now: () => clock,
    });

    // Wrong event.source -> rejected
    assert.equal(
      gate({
        source: { id: 'other-window' },
        origin: 'null',
        data: { source: 'agy-narrator', type: 'READY' },
      }),
      null,
    );

    // Valid READY + immediate RENDERED handshake allowed cleanly
    assert.deepEqual(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: { source: 'agy-narrator', type: 'READY' },
      }),
      { kind: 'READY' },
    );
    clock += 10;
    assert.deepEqual(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: { source: 'agy-narrator', type: 'RENDERED' },
      }),
      { kind: 'RENDERED' },
    );

    // Valid NAVIGATE
    clock += 10;
    assert.deepEqual(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'NAVIGATE',
          action: { type: 'board_post', target: '14' },
        },
      }),
      { kind: 'NAVIGATE', action: { type: 'board_post', target: '14', label: undefined } },
    );

    // Rate-limited NAVIGATE arriving < 250ms later -> rejected
    clock += IFRAME_RATE_LIMIT_MS - 50;
    assert.equal(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'NAVIGATE',
          action: { type: 'open_conv', target: 'rev-ui' },
        },
      }),
      null,
    );

    // After >= 250ms -> accepted
    clock += IFRAME_RATE_LIMIT_MS;
    assert.deepEqual(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'NAVIGATE',
          action: { type: 'open_conv', target: 'rev-ui' },
        },
      }),
      { kind: 'NAVIGATE', action: { type: 'open_conv', target: 'rev-ui', label: undefined } },
    );

    // Oversized > 8KB payload -> rejected
    clock += IFRAME_RATE_LIMIT_MS + 10;
    assert.equal(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'ERROR',
          message: 'A'.repeat(MAX_IFRAME_PAYLOAD_BYTES + 200),
        },
      }),
      null,
    );
  });

  it('formats @narrator user feedback: bar messages accurately', () => {
    assert.equal(
      formatNarratorFeedback('Group cards by channel', false),
      '@narrator user feedback: Group cards by channel',
    );
    assert.equal(
      formatNarratorFeedback('Use a compact kanban', true),
      '@narrator user feedback (default): Use a compact kanban',
    );
    assert.equal(validateNarratorAction({ type: 'url', target: 'http://insecure.example' }, roster, 5), null);
  });

  it('accepts CoreNarratorView camelCase fields from SwarmStore adapters seamlessly', () => {
    const coreView = {
      version: 1,
      headline: 'Integration pass running',
      phase: 'integration',
      summary: 'Reconciling all 8 slices',
      updatedAt: '2026-11-28T00:25:00Z',
      headSeq: 18,
      attention: [
        {
          id: 'blk-1',
          severity: 'high',
          kind: 'blocker',
          title: 'Waiting on verification',
          detail: 'Run full Orca plugin test suite',
          member: 'panel-viz',
          seq: 17,
        },
      ],
      workstreams: [
        {
          id: 'ws-core',
          title: 'Core & UI integration',
          status: 'active',
          summary: 'Wiring narrator schema parity',
          members: ['panel-viz', 'rev-ui', 'unknown-agent'],
          progress: 90,
          seq: 18,
        },
      ],
      milestones: [{ title: 'All slices approved', status: 'done', seq: 18, owner: 'coordinator' }],
      risks: [
        {
          severity: 'medium',
          title: 'Schema drift',
          detail: 'Covered by adapter regression tests',
          member: 'panel-viz',
          seq: 16,
        },
      ],
      feedbackAck: { seq: 18, text: 'Applied user layout feedback', updatedAt: '2026-11-28T00:25:00Z' },
    };

    const clean = sanitizeNarratorView(coreView, roster, 20);
    assert.ok(clean);
    if (!clean) throw new Error('expected clean CoreNarratorView');
    assert.equal(clean.as_of_seq, 18);
    assert.equal(clean.updated_at, '2026-11-28T00:25:00Z');
    assert.equal(clean.running_summary, 'Reconciling all 8 slices');
    assert.equal(clean.attention[0].kind, 'stuck');
    assert.equal(clean.attention[0].why, 'Run full Orca plugin test suite');
    assert.deepEqual(clean.workstreams[0].owners, ['panel-viz', 'rev-ui']);
    assert.equal(clean.risks[0].mitigation, 'Covered by adapter regression tests');
    assert.deepEqual(clean.feedback_ack, { through_seq: 18, text: 'Applied user layout feedback' });
  });

  it('applies cheap pre-parse source-wide flood rate check and never calls JSON.stringify on rejected or deep objects', () => {
    const fakeIframeWindow = { id: 'sandbox-flood-win' };
    let clock = 5_000;

    const gate = createIframeMessageGate({
      getExpectedSource: () => fakeIframeWindow,
      getRosterNames: () => roster,
      getHeadSeq: () => 25,
      now: () => clock,
    });

    // 1. Deep / circular / getter-trap object must NEVER be walked or stringified
    let deepTrapTouched = false;
    const nestedTrap = {};
    Object.defineProperty(nestedTrap, 'bomb', {
      enumerable: true,
      get() {
        deepTrapTouched = true;
        throw new Error('deep getter must never be evaluated');
      },
    });
    const circular: Record<string, unknown> = {
      source: 'agy-narrator',
      type: 'ERROR',
      message: nestedTrap,
    };
    circular.self = circular;

    assert.equal(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: circular,
      }),
      null,
    );
    assert.equal(deepTrapTouched, false);

    // 2. Top-level getter trap on event.data must be rejected without invoking getter
    let topGetterInvoked = false;
    const getterPayload = {};
    Object.defineProperty(getterPayload, 'source', {
      enumerable: true,
      get() {
        topGetterInvoked = true;
        return 'agy-narrator';
      },
    });
    assert.equal(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: getterPayload,
      }),
      null,
    );
    assert.equal(topGetterInvoked, false);

    // 3. Exhaust remaining burst slots in current 250ms window, then prove event.data isn't even read!
    clock = 6_000;
    for (let i = 0; i < IFRAME_SOURCE_BURST_LIMIT; i += 1) {
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: { source: 'agy-narrator', type: 'UNKNOWN_SPAM' },
      });
    }

    let floodDataAccessed = false;
    const floodEvent = {
      source: fakeIframeWindow,
      origin: 'null',
      get data() {
        floodDataAccessed = true;
        return { source: 'agy-narrator', type: 'READY' };
      },
    };
    assert.equal(gate(floodEvent), null);
    assert.equal(floodDataAccessed, false);

    // After rate window elapses, valid messages resume normally
    clock += IFRAME_RATE_LIMIT_MS + 5;
    assert.deepEqual(
      gate({
        source: fakeIframeWindow,
        origin: 'null',
        data: {
          source: 'agy-narrator',
          type: 'FEEDBACK_INTENT',
          text: 'Highlight blocked tasks',
          saveAsDefault: true,
        },
      }),
      {
        kind: 'FEEDBACK_INTENT',
        text: 'Highlight blocked tasks',
        saveAsDefault: true,
      },
    );
  });

  it('requires event.source === window.parent in inline narrator bootstrap script', () => {
    const srcdoc = buildHardenedNarratorSrcdoc('<div id="custom">Hello</div>', {
      colorScheme: 'dark',
    });
    assert.ok(srcdoc);
    if (!srcdoc) throw new Error('expected srcdoc');

    const scriptMatch = srcdoc.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);
    const scriptBody = scriptMatch[1];

    const parentWindow = { postMessage: (_payload: unknown) => {} };
    const messageHandlers: Array<(ev: unknown) => void> = [];
    const appliedRootProps = new Map<string, string>();
    const fakeRootEl = {
      style: {
        colorScheme: '',
        setProperty(k: string, v: string) {
          appliedRootProps.set(k, v);
        },
      },
      setAttribute(_k: string, _v: string) {},
    };
    const fakeChildWindow: Record<string, unknown> = {
      parent: parentWindow,
      document: { documentElement: fakeRootEl },
      addEventListener(type: string, cb: (ev: unknown) => void) {
        if (type === 'message') messageHandlers.push(cb);
      },
    };

    const runner = new Function('window', 'parent', 'document', scriptBody);
    runner(fakeChildWindow, parentWindow, fakeChildWindow.document);

    assert.equal(messageHandlers.length, 1);
    const narratorApi = fakeChildWindow.narrator as {
      onData: (cb: (view: unknown) => void) => void;
    };
    const receivedViews: unknown[] = [];
    narratorApi.onData((v) => receivedViews.push(v));

    // Spoofed message from same window (ev.source !== window.parent) -> MUST be ignored!
    messageHandlers[0]({
      source: fakeChildWindow,
      data: {
        source: 'agy-narrator-host',
        type: 'DATA',
        view: { headline: 'spoofed' },
        theme: { colorScheme: 'light', primary: 'rgb(255, 0, 0)' },
      },
    });
    assert.equal(receivedViews.length, 0);
    assert.equal(appliedRootProps.size, 0);

    // Authentic message from window.parent -> accepted for both THEME and DATA_UPDATE!
    messageHandlers[0]({
      source: parentWindow,
      data: {
        source: 'agy-narrator-host',
        type: 'THEME',
        theme: { colorScheme: 'light', primary: 'rgb(9, 105, 218)' },
      },
    });
    assert.equal(appliedRootProps.get('--primary'), 'rgb(9, 105, 218)');

    messageHandlers[0]({
      source: parentWindow,
      data: {
        source: 'agy-narrator-host',
        type: 'DATA_UPDATE',
        view: { headline: 'authentic' },
      },
    });
    assert.deepEqual(receivedViews, [{ headline: 'authentic' }]);
  });
});
