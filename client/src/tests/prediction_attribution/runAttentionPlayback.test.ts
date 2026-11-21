/**
 * runAttentionPlayback RAF 状态机
 * 运行: cd client/src && npx tsx tests/prediction_attribution/runAttentionPlayback.test.ts
 */
import {
    attendQueryHeat,
    runAttentionPlayback,
} from '../../shared/prediction_attribution/causal_flow/runAttentionPlayback';
import {
    prefillStyleForRoundCount,
    PLAIN_PREFILL_MAX_ROUNDS,
    attendMsForTargetPrepBudget,
    buildAttentionRound,
    buildPlainPrefillRounds,
    buildTargetAttentionPrefillPlan,
    plainPrefillPrepSpanMs,
    attendMsForPlainPrefillBudget,
    samplePlainPrefillPrepAtMs,
    sampleAttentionRoundAtMs,
    sampleTargetAttentionPrepAtMs,
    targetAttentionPrepSpanMs,
    targetPrepSequentialRevealedIdsAtMs,
    randomPrefillAttentionSpanMs,
    sampleRandomPrefillAttentionAtMs,
} from '../../shared/prediction_attribution/causal_flow/attentionPlaybackCore';

let passed = 0;
let failed = 0;

function assert(label: string, cond: boolean): void {
    if (cond) {
        passed++;
        console.log(`  ✓ ${label}`);
    } else {
        failed++;
        console.log(`  ✗ ${label}`);
    }
}

function assertEq<T>(label: string, actual: T, expected: T): void {
    assert(label, actual === expected);
}

type RafFrame = { cb: FrameRequestCallback; id: number };
let rafQueue: RafFrame[] = [];
let nextRafId = 1;
let mockNow = 0;
const FRAME_MS = 16;

const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;

function installMockRaf(): void {
    rafQueue = [];
    mockNow = 0;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
        const id = nextRafId++;
        rafQueue.push({ cb, id });
        return id;
    };
    globalThis.cancelAnimationFrame = (id: number): void => {
        rafQueue = rafQueue.filter((f) => f.id !== id);
    };
}

function restoreMockRaf(): void {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancel;
}

/** 推进 mock 时间并执行当前排队的 rAF（每帧 FRAME_MS）。 */
function flushRafFrames(maxFrames: number): void {
    for (let i = 0; i < maxFrames && rafQueue.length > 0; i++) {
        mockNow += FRAME_MS;
        const frame = rafQueue.shift()!;
        frame.cb(mockNow);
    }
}

console.log('0. dwell0：首帧空 litIds，dwell 后才开始扫');
{
    installMockRaf();
    try {
        const highlights: Array<{ lit: string; query: string | null }> = [];
        runAttentionPlayback({
            plan: { kind: 'decode', round: { queryTokenId: 'q', scanIds: ['a', 'q'] } },
            getConfig: () => ({ attendMs: 10, ffnRatio: 2, attendBurst: 1 }),
            setHighlight: (s) => {
                if (s) highlights.push({ lit: s.litIds.join(','), query: s.queryTokenId });
            },
            onDone: () => {},
        });
        assertEq('dwell0 frame first', highlights[0]?.lit, '');
        assertEq('dwell0 no query stroke', highlights[0]?.query, null);
        flushRafFrames(1);
        assertEq('still dwell0 before ffn dwell elapses', highlights.length, 1);
        flushRafFrames(2);
        assertEq('sweep starts after dwell0 (ffnRatio×attendMs)', highlights.some((h) => h.lit === 'a'), true);
    } finally {
        restoreMockRaf();
    }
}

console.log('0b. skipLeadDwell0：无 dwell0 首帧，直接扫');
{
    installMockRaf();
    try {
        const highlights: Array<{ lit: string; query: string | null }> = [];
        runAttentionPlayback({
            plan: { kind: 'decode', round: { queryTokenId: 'q', scanIds: ['a', 'q'] } },
            getConfig: () => ({ attendMs: 10, ffnRatio: 2, attendBurst: 1 }),
            skipLeadDwell0: true,
            setHighlight: (s) => {
                if (s) highlights.push({ lit: s.litIds.join(','), query: s.queryTokenId });
            },
            onDone: () => {},
        });
        assertEq('first frame already sweeping', highlights[0]?.lit, 'a');
    } finally {
        restoreMockRaf();
    }
}

console.log('1. gen 单 token：onGenAppear 在 onDone 之前，且 onDone 会触发');
{
    installMockRaf();
    try {
        let appeared = false;
        let done = false;
        runAttentionPlayback({
            plan: { kind: 'decode', round: { queryTokenId: 'q', scanIds: ['q'] } },
            getConfig: () => ({ attendMs: 10, ffnRatio: 2 }),
            setHighlight: () => {},
            onGenAppear: () => {
                appeared = true;
            },
            onDone: () => {
                done = true;
            },
        });
        flushRafFrames(20);
        assert('onGenAppear fired', appeared);
        assert('onDone fired after post-FFN', done);
        assert('no pending rAF after complete', rafQueue.length === 0);
    } finally {
        restoreMockRaf();
    }
}

console.log('2. attendOnly：attend 结束后 onDone，不经 FFN');
{
    installMockRaf();
    try {
        let done = false;
        runAttentionPlayback({
            plan: {
                kind: 'prefill',
                rounds: [{ queryTokenId: 'a', scanIds: ['a', 'b'] }],
            },
            getConfig: () => ({ attendMs: 10, ffnRatio: 2 }),
            setHighlight: () => {},
            onDone: () => {
                done = true;
            },
        });
        flushRafFrames(20);
        assert('prefill single attendOnly round completes', done);
    } finally {
        restoreMockRaf();
    }
}

console.log('3. random prefill playback');
{
    installMockRaf();
    try {
        const highlights: Array<{ kv?: readonly string[]; lit: string; query: string | null }> = [];
        let done = false;
        let appeared = false;
        runAttentionPlayback({
            plan: {
                kind: 'prefill',
                rounds: [
                    { queryTokenId: 'a', scanIds: ['a', 'b'] },
                    { queryTokenId: 'b', scanIds: ['a', 'b'] },
                    { queryTokenId: 'c', scanIds: ['a', 'b', 'c'] },
                ],
            },
            getConfig: () => ({ attendMs: 10, ffnRatio: 2, attendBurst: 1, queryBurst: 1, prefillStyle: 'random' as const }),
            setHighlight: (s) => {
                if (s) highlights.push({ kv: s.kvEstablishedQueryIds, lit: s.litIds.join(','), query: s.queryTokenId });
            },
            onGenAppear: () => {
                appeared = true;
            },
            onDone: () => {
                done = true;
            },
        });
        flushRafFrames(200);
        assert('completes', done);
        assert('two prefill frames', highlights.length >= 2);
        assert(
            'post-random dwell: kv only, no active query',
            highlights.some((h) => h.query === null && (h.kv?.length ?? 0) === 2),
        );
        const ffnBefore = highlights.filter((h) => h.query === 'c' && (h.kv?.length ?? 0) > 0);
        assert('kv kept during round c attend/ffn-before', ffnBefore.length > 0);
        assert('onGenAppear fires after pre-gen ffn', appeared);
    } finally {
        restoreMockRaf();
    }
}

console.log('3b. random prefill query burst batches');
{
    installMockRaf();
    try {
        const highlights: Array<{ kv?: readonly string[]; query: string | null; queries?: readonly string[] }> = [];
        runAttentionPlayback({
            plan: {
                kind: 'prefill',
                rounds: [
                    { queryTokenId: 'a', scanIds: ['a', 'b'] },
                    { queryTokenId: 'b', scanIds: ['a', 'b'] },
                    { queryTokenId: 'c', scanIds: ['a', 'b', 'c'] },
                ],
            },
            getConfig: () => ({ attendMs: 10, ffnRatio: 2, attendBurst: 1, queryBurst: 2, prefillStyle: 'random' as const }),
            setHighlight: (s) => {
                if (s) {
                    highlights.push({
                        kv: s.kvEstablishedQueryIds,
                        query: s.queryTokenId,
                        queries: s.queryTokenIds,
                    });
                }
            },
            onDone: () => {},
        });
        flushRafFrames(200);
        const batched = highlights.find(
            (h) =>
                h.query === null &&
                h.queries != null &&
                h.kv != null &&
                h.kv.includes('a') &&
                h.kv.includes('b'),
        );
        assert('one batch frame establishes a,b with null query', batched != null);
        assert(
            'batch exposes active queryTokenIds',
            batched != null &&
                new Set(batched.queries).size === 2 &&
                batched.queries.includes('a') &&
                batched.queries.includes('b'),
        );
    } finally {
        restoreMockRaf();
    }
}

console.log('4. plain prefill accumulates kv outlines');
{
    installMockRaf();
    try {
        const highlights: Array<{ kv?: readonly string[]; query: string | null; phase: string }> = [];
        let appeared = false;
        runAttentionPlayback({
            plan: {
                kind: 'prefill',
                rounds: [
                    { queryTokenId: 'a', scanIds: ['a'] },
                    { queryTokenId: 'b', scanIds: ['a', 'b'] },
                    { queryTokenId: 'c', scanIds: ['a', 'b', 'c'] },
                ],
            },
            getConfig: () => ({ attendMs: 10, ffnRatio: 2, attendBurst: 10, prefillStyle: 'plain' as const }),
            setHighlight: (s) => {
                if (s) highlights.push({ kv: s.kvEstablishedQueryIds, query: s.queryTokenId, phase: s.phase });
            },
            onGenAppear: () => {
                appeared = true;
            },
            onDone: () => {},
        });
        flushRafFrames(200);
        const roundB = highlights.find((h) => h.query === 'b' && h.phase === 'attend');
        assert('round b sees kv a', roundB?.kv?.join(',') === 'a');
        const roundCAttend = highlights.filter((h) => h.query === 'c' && h.phase === 'attend');
        assert('round c attend has kv a,b', roundCAttend.some((h) => h.kv?.join(',') === 'a,b'));
        const preGenFfn = highlights.filter(
            (h) => h.query === 'c' && h.phase === 'ffn' && (h.kv?.length ?? 0) > 0,
        );
        assert('pre-gen ffn dwell keeps kv', preGenFfn.length > 0);
        assert('onGenAppear fires after pre-gen ffn', appeared);
    } finally {
        restoreMockRaf();
    }
}

console.log('5. queryHeat：随 attend 扫掠从 0 升到 1，ffn 保持 1');
{
    installMockRaf();
    try {
        const heats: number[] = [];
        runAttentionPlayback({
            plan: { kind: 'decode', round: { queryTokenId: 'q', scanIds: ['a', 'b', 'q'] } },
            getConfig: () => ({ attendMs: 48, ffnRatio: 1, attendBurst: 1 }),
            skipLeadDwell0: true,
            setHighlight: (s) => {
                if (s?.queryHeat != null) heats.push(s.queryHeat);
            },
            onDone: () => {},
        });
        assertEq('first frame heat ~0', heats[0], 0);
        flushRafFrames(3);
        assert('heat rises during first beat', heats.some((h) => h > 0 && h < 1 / 3));
        flushRafFrames(80);
        assert('reaches heat 1 before/at ffn', heats.some((h) => h === 1));
        assert('heat never exceeds 1', heats.every((h) => h <= 1));
        assert('heat never negative', heats.every((h) => h >= 0));
    } finally {
        restoreMockRaf();
    }
}

console.log('5b. attendQueryHeat 纯函数');
{
    assertEq('empty scan → 1', attendQueryHeat(0, 0, 0, 0, 10), 1);
    assertEq('beat start', attendQueryHeat(4, 0, 1, 0, 10), 0);
    assertEq('beat mid', attendQueryHeat(4, 0, 1, 5, 10), 0.125);
    assertEq('beat end', attendQueryHeat(4, 0, 1, 10, 10), 0.25);
    assertEq('last beat end', attendQueryHeat(4, 3, 4, 10, 10), 1);
}

console.log('6. sampleAttentionRoundAtMs：dwell0 → 上下文带 → 目标词 → 结束');
{
    const ids = ['a', 'b', 'q'];
    const round = buildAttentionRound('q', ids);
    const cfg = { attendMs: 10, ffnRatio: 2, attendBurst: 1 };
    const d0 = sampleAttentionRoundAtMs({ round, config: cfg, elapsedMs: 0 });
    assertEq('dwell0 empty lit', d0?.litIds.join(','), '');
    assertEq('dwell0 no query stroke', d0?.queryTokenId, null);
    const first = sampleAttentionRoundAtMs({ round, config: cfg, elapsedMs: 20 });
    assertEq('first beat lits context a', first?.litIds.join(','), 'a');
    assertEq('query outlined during scan', first?.queryTokenId, 'q');
    const last = sampleAttentionRoundAtMs({ round, config: cfg, elapsedMs: 20 + 20 });
    assertEq('last beat lits query', last?.litIds.join(','), 'q');
    assertEq('last beat still query', last?.queryTokenId, 'q');
    const done = sampleAttentionRoundAtMs({ round, config: cfg, elapsedMs: 20 + 30 });
    assertEq('attendOnly ends after last beat', done, null);
}

console.log('7. sampleTargetAttentionPrepAtMs：dwell0 → 乱扫 → 桥 → 顺序扫');
{
    const ids = ['0', '1', '2', '3', 'q'];
    const plan = buildTargetAttentionPrefillPlan(ids, 'q', 99);
    const cfg = { attendMs: 10, ffnRatio: 2, attendBurst: 1, queryBurst: 2 };
    const span = targetAttentionPrepSpanMs(plan, cfg);
    assertEq('span matches budget formula', span, 20 + 2 * 10 + 20 + 50);
    const d0 = sampleTargetAttentionPrepAtMs({ plan, config: cfg, elapsedMs: 0, randomSeed: 99 });
    assertEq('dwell0', d0?.litIds.join(','), '');
    const random = sampleTargetAttentionPrepAtMs({ plan, config: cfg, elapsedMs: 25, randomSeed: 99 });
    assertEq('random phase attend', random?.phase, 'attend');
    assertEq('random has lits', (random?.litIds.length ?? 0) > 0, true);
    const bridge = sampleTargetAttentionPrepAtMs({ plan, config: cfg, elapsedMs: 20 + 20 + 5, randomSeed: 99 });
    assertEq('bridge empty lit', bridge?.litIds.join(','), '');
    assertEq('bridge keeps kv', (bridge?.kvEstablishedQueryIds?.length ?? 0) > 0, true);
    const sweep = sampleTargetAttentionPrepAtMs({ plan, config: cfg, elapsedMs: 20 + 20 + 20 + 15, randomSeed: 99 });
    assertEq('final sweep query', sweep?.queryTokenId, 'q');
    assertEq('final sweep heat', (sweep?.queryHeat ?? 0) > 0, true);
    const end = sampleTargetAttentionPrepAtMs({ plan, config: cfg, elapsedMs: span + 1, randomSeed: 99 });
    assertEq('done null', end, null);
    const solved = attendMsForTargetPrepBudget(span, plan, { ffnRatio: 2, attendBurst: 1, queryBurst: 2 });
    assertEq('budget solves attendMs', solved, 10);
    const finalStart = 20 + 20 + 20;
    const rev0 = targetPrepSequentialRevealedIdsAtMs({ plan, config: cfg, elapsedMs: finalStart });
    assertEq('final sweep start empty revealed', rev0.join(','), '');
    const revMid = targetPrepSequentialRevealedIdsAtMs({ plan, config: cfg, elapsedMs: finalStart + 15 });
    assertEq('after one beat prefix', revMid.join(','), '0');
    const revDone = targetPrepSequentialRevealedIdsAtMs({ plan, config: cfg, elapsedMs: span });
    assertEq('sweep done all ids', revDone.join(','), ids.join(','));
}

console.log('7b. sampleRandomPrefillAttentionAtMs 末帧 kv 覆盖全部 prefill');
{
    const ids = Array.from({ length: 10 }, (_, i) => String(i));
    const plan = buildTargetAttentionPrefillPlan(ids, '9', 42);
    const cfg = { attendMs: 33, ffnRatio: 3, attendBurst: 1, queryBurst: 3, prefillStyle: 'random' as const };
    const span = randomPrefillAttentionSpanMs(plan.prefillRounds.length, cfg);
    const last = sampleRandomPrefillAttentionAtMs({
        prefillRounds: plan.prefillRounds,
        config: cfg,
        elapsedMs: span - 1,
        randomSeed: 42,
    });
    assertEq(
        'last random frame kv count',
        last?.kvEstablishedQueryIds?.length ?? 0,
        plan.prefillRounds.length,
    );
}

console.log('8. samplePlainPrefillPrepAtMs：dwell0 → 文序逐轮扫');
{
    const ids = ['0', '1', '2', 'q'];
    const rounds = buildPlainPrefillRounds(ids, 'q');
    assertEq('round count', rounds.length, 4);
    const cfg = { attendMs: 10, ffnRatio: 2, attendBurst: 1 };
    const span = plainPrefillPrepSpanMs(rounds, cfg);
    assertEq('span', span, 20 + 10 + 20 + 30 + 40);
    const mid = samplePlainPrefillPrepAtMs({ rounds, config: cfg, elapsedMs: 20 + 15 });
    assertEq('round1 query', mid?.queryTokenId, '1');
    assertEq('round1 kv has 0', mid?.kvEstablishedQueryIds?.join(','), '0');
    const end = samplePlainPrefillPrepAtMs({ rounds, config: cfg, elapsedMs: span + 1 });
    assertEq('done', end, null);
}

console.log('9. prefillStyleForRoundCount');
{
    assertEq('single round plain', prefillStyleForRoundCount(1), 'plain');
    assertEq('short plain', prefillStyleForRoundCount(PLAIN_PREFILL_MAX_ROUNDS), 'plain');
    assertEq('long random', prefillStyleForRoundCount(PLAIN_PREFILL_MAX_ROUNDS + 1), 'random');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
