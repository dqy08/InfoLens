/**
 * Attention 扫掠的纯函数：因果 scan 前缀、beat 带、queryHeat、按时刻采样。
 * RAF 播放器见 {@link runAttentionPlayback}；DAG 组计划见 genAttributeDagAttentionPlayback。
 */

export type AttentionRoundPlan = {
    /** Query token：本 round 视角；scanIds 末位 */
    queryTokenId: string;
    scanIds: string[];
};

export type AttentionPlaybackPlan =
    | { kind: 'prefill'; rounds: AttentionRoundPlan[] }
    | { kind: 'decode'; round: AttentionRoundPlan };

/** prefill 中间轮：`plain` 文序逐轮顺序扫；`random` 快速乱序 prefill（乱扫 + 末轮顺序扫）。 */
export type PrefillStyle = 'plain' | 'random';

/** 不超过此 prefill 轮数时用 {@link PrefillStyle} `plain`；更长用 `random` 压缩时长。 */
export const PLAIN_PREFILL_MAX_ROUNDS = 12;

/** 按 uncached / prefill 轮数选样式（成片与回放共用）。 */
export function prefillStyleForRoundCount(roundCount: number): PrefillStyle {
    if (roundCount <= 1) return 'plain';
    return roundCount <= PLAIN_PREFILL_MAX_ROUNDS ? 'plain' : 'random';
}

export type AttentionPlaybackConfig = {
    attendMs: number;
    /** dwell ratio：新 gen 前后 FFN 停留 = 此值 × attendMs（代码内亦称 ffnRatio）。 */
    ffnRatio: number;
    /** plain / gen scan：每 attend beat 并行扫过的 token 数；random 段内每 query 随机高亮数。 */
    attendBurst?: number;
    /** random prefill：每帧并行建立的 query 数。 */
    queryBurst?: number;
    prefillStyle?: PrefillStyle;
};

/** `attendOnly` = 仅扫上下文；`gen` = attend 后 FFN 前延迟 → 出现 → FFN 后延迟。 */
export type RoundDwellMode = 'attendOnly' | 'gen';

export type AttentionPlaybackHighlight = {
    queryTokenId: string | null;
    /** random queryBurst>1：本帧并行的 active query（fill 高亮）。 */
    queryTokenIds?: readonly string[];
    litIds: readonly string[];
    phase: 'attend' | 'ffn';
    /** prefill 已完成、K/V 已建立的 query：持久外框；gen 出现前一帧清掉。 */
    kvEstablishedQueryIds?: readonly string[];
    /**
     * 目标 query 的汇聚热度 [0,1]：随 attend 扫掠连续上升；
     * UI 将 fill 从常规色插到 `*-fill-heat` 终点（向白抬亮）。
     * 缺省（如 random prefill / dwell0）不驱动热度。
     */
    queryHeat?: number;
} | null;

export const ATTEND_BURST_MIN = 1;
export const ATTEND_BURST_MAX = 256;
export const ATTEND_BURST_DEFAULT = 1;
export const QUERY_BURST_DEFAULT = 3;

export function clampAttendBurst(n: number): number {
    if (!Number.isFinite(n)) return ATTEND_BURST_DEFAULT;
    return Math.max(ATTEND_BURST_MIN, Math.min(ATTEND_BURST_MAX, Math.round(n)));
}

/** random prefill：从因果前缀有放回抽 burst 个；前缀不足 burst 则全亮。 */
export function randomPrefillLitIds(
    scanIds: readonly string[],
    burst: number,
    random: () => number = Math.random,
): string[] {
    if (scanIds.length === 0) return [];
    const b = clampAttendBurst(burst);
    if (scanIds.length <= b) return [...scanIds];
    const lit: string[] = [];
    for (let i = 0; i < b; i++) {
        lit.push(scanIds[Math.floor(random() * scanIds.length)]!);
    }
    return lit;
}

/** Fisher–Yates；返回同一数组引用。 */
export function shuffleInPlace<T>(arr: T[], random: () => number = Math.random): T[] {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [arr[i], arr[j]] = [arr[j]!, arr[i]!];
    }
    return arr;
}

/** 因果 mask：原理 Q_i → K/V[0…i]；实现为 context 中至 query（含）的前缀。 */
export function scanIdsForQueryInContext(
    contextIds: readonly string[],
    queryTokenId: string,
): string[] {
    const idx = contextIds.indexOf(queryTokenId);
    if (idx < 0) return [];
    return contextIds.slice(0, idx + 1);
}

/**
 * 多 query 轮：每轮 query 取自 candidates；scan = context 中至该 query 的前缀。
 */
export function buildPrefillRounds(
    queryCandidates: readonly string[],
    contextIds: readonly string[],
): AttentionRoundPlan[] {
    return queryCandidates.map((queryTokenId) => ({
        queryTokenId,
        scanIds: scanIdsForQueryInContext(contextIds, queryTokenId),
    }));
}

/** 单轮：scan 为 context 中至 query（含）的前缀。 */
export function buildAttentionRound(
    queryTokenId: string,
    contextIds: readonly string[],
): AttentionRoundPlan {
    return {
        queryTokenId,
        scanIds: scanIdsForQueryInContext(contextIds, queryTokenId),
    };
}

/** @deprecated 使用 {@link buildAttentionRound}；保留别名便于阅读 decode 路径。 */
export function buildDecodeRound(contextIds: readonly string[]): AttentionRoundPlan | null {
    if (contextIds.length === 0) return null;
    return buildAttentionRound(contextIds[contextIds.length - 1]!, contextIds);
}

export function attendBeatCount(tokenCount: number, burst: number): number {
    if (tokenCount <= 0) return 0;
    const b = clampAttendBurst(burst);
    return Math.ceil(tokenCount / b);
}

export function attentionRoundMs(
    round: AttentionRoundPlan,
    cfg: AttentionPlaybackConfig,
    dwellMode: RoundDwellMode = 'gen',
): number {
    const burst = clampAttendBurst(cfg.attendBurst ?? ATTEND_BURST_DEFAULT);
    const attendBeats = attendBeatCount(round.scanIds.length, burst);
    const attend = attendBeats * cfg.attendMs;
    const ffn = cfg.ffnRatio * cfg.attendMs;
    if (dwellMode === 'attendOnly') return attend;
    return attend + 2 * ffn;
}

/** 单次 FFN dwell = UI「Dwell × attend」（`ffnRatio × attendMs`）。 */
export function attentionFfnDwellMs(cfg: AttentionPlaybackConfig): number {
    return cfg.ffnRatio * cfg.attendMs;
}

/** 准备阶段开头 dwell 第 0 帧时长（见 {@link runAttentionPlayback}）；与 FFN dwell 同长；整场回放仅一次。 */
export function attendDwell0Ms(cfg: AttentionPlaybackConfig): number {
    return attentionFfnDwellMs(cfg);
}

export function attendLitIdsForBand(
    scanIds: readonly string[],
    fromExclusiveEnd: number,
    toExclusiveEnd: number,
    beatFromExclusive?: number,
): string[] {
    if (toExclusiveEnd <= 0) return [];
    if (fromExclusiveEnd < toExclusiveEnd) {
        return scanIds.slice(fromExclusiveEnd, toExclusiveEnd);
    }
    const holdFrom =
        beatFromExclusive != null
            ? beatFromExclusive
            : Math.max(0, toExclusiveEnd - 1);
    return scanIds.slice(holdFrom, toExclusiveEnd);
}

/** attend 扫掠进度 → queryHeat；beat 内按 elapsed/attendMs 连续插值。 */
export function attendQueryHeat(
    tokenCount: number,
    beatFromExclusive: number,
    sweptExclusiveEnd: number,
    elapsedInBeat: number,
    attendMs: number,
): number {
    if (tokenCount <= 0) return 1;
    const span = Math.max(0, sweptExclusiveEnd - beatFromExclusive);
    const t = attendMs > 0 ? Math.min(1, Math.max(0, elapsedInBeat / attendMs)) : 1;
    return Math.min(1, (beatFromExclusive + t * span) / tokenCount);
}

/** attend 扫掠前的第 0 帧：进入注意力视觉态，但无一 token fill / query 描边。 */
export function attendDwell0Highlight(
    kvEstablishedQueryIds?: readonly string[],
): AttentionPlaybackHighlight {
    return {
        queryTokenId: null,
        litIds: [],
        phase: 'attend',
        kvEstablishedQueryIds:
            kvEstablishedQueryIds != null && kvEstablishedQueryIds.length > 0
                ? kvEstablishedQueryIds
                : undefined,
    };
}

export function attentionRoundSpanMs(
    round: AttentionRoundPlan,
    config: AttentionPlaybackConfig,
    opts?: { dwellMode?: RoundDwellMode; includeDwell0?: boolean },
): number {
    const dwellMode = opts?.dwellMode ?? 'attendOnly';
    const includeDwell0 = opts?.includeDwell0 !== false;
    return (includeDwell0 ? attendDwell0Ms(config) : 0) + attentionRoundMs(round, config, dwellMode);
}

/**
 * 把 RAF 播放器在某时刻的 attend 态收成纯函数（seek(t) / 成片）。
 * 采样的是 beat 内 hold 带（不含边界那一帧「只亮新 token」的闪）。
 * `elapsedMs` 从该 round 开始计（含可选 dwell0）。
 * attendOnly：扫完返回 `null`（滑过阶段结束）。
 */
export function sampleAttentionRoundAtMs(opts: {
    round: AttentionRoundPlan;
    config: AttentionPlaybackConfig;
    elapsedMs: number;
    dwellMode?: RoundDwellMode;
    includeDwell0?: boolean;
}): AttentionPlaybackHighlight {
    const { round, config, elapsedMs } = opts;
    const dwellMode = opts.dwellMode ?? 'attendOnly';
    const includeDwell0 = opts.includeDwell0 !== false;
    const attendMs = config.attendMs;
    const burst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
    const tokenCount = round.scanIds.length;
    const dwell0 = includeDwell0 ? attendDwell0Ms(config) : 0;
    if (elapsedMs < dwell0) return attendDwell0Highlight();

    const t = elapsedMs - dwell0;
    if (tokenCount <= 0) {
        if (dwellMode === 'attendOnly') return null;
        return {
            queryTokenId: round.queryTokenId,
            litIds: [round.queryTokenId],
            phase: 'ffn',
            queryHeat: 1,
        };
    }

    const beats = attendBeatCount(tokenCount, burst);
    const attendTotal = beats * attendMs;
    if (t >= attendTotal) {
        if (dwellMode === 'attendOnly') return null;
        const ffnMs = attentionFfnDwellMs(config);
        if (t < attendTotal + ffnMs) {
            return {
                queryTokenId: round.queryTokenId,
                litIds: [round.queryTokenId],
                phase: 'ffn',
                queryHeat: 1,
            };
        }
        return null;
    }

    const beat = Math.min(beats - 1, Math.floor(t / attendMs));
    const elapsedInBeat = t - beat * attendMs;
    const beatFromExclusive = beat * burst;
    const sweptExclusiveEnd = Math.min(beatFromExclusive + burst, tokenCount);
    return {
        queryTokenId: round.queryTokenId,
        litIds: attendLitIdsForBand(
            round.scanIds,
            beatFromExclusive,
            sweptExclusiveEnd,
            beatFromExclusive,
        ),
        phase: 'attend',
        queryHeat: attendQueryHeat(
            tokenCount,
            beatFromExclusive,
            sweptExclusiveEnd,
            elapsedInBeat,
            attendMs,
        ),
    };
}

/** 成片 / seek：可复现的 seeded PRNG（Mulberry32）。 */
export function createSeededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export type TargetAttentionPrefillPlan = {
    prefillRounds: readonly AttentionRoundPlan[];
    finalRound: AttentionRoundPlan;
};

/** random prefill（乱序中间 query）+ 末轮 plain 顺序扫；与 {@link runRandomPrefillThenGen} 同结构。 */
export function buildTargetAttentionPrefillPlan(
    contextIds: readonly string[],
    targetQueryId: string,
    randomSeed: number,
): TargetAttentionPrefillPlan {
    const idx = contextIds.indexOf(targetQueryId);
    if (idx < 0) {
        throw new Error(`targetQueryId ${targetQueryId} not in context`);
    }
    const candidates = contextIds.slice(0, idx + 1);
    const rounds = buildPrefillRounds(candidates, contextIds);
    if (rounds.length <= 1) {
        return {
            prefillRounds: [],
            finalRound: rounds[0] ?? buildAttentionRound(targetQueryId, contextIds),
        };
    }
    const prefillRounds = shuffleInPlace(
        rounds.slice(0, -1),
        createSeededRandom(randomSeed),
    );
    return { prefillRounds, finalRound: rounds[rounds.length - 1]! };
}

function randomPrefillFrameCount(
    prefillRoundCount: number,
    config: Pick<AttentionPlaybackConfig, 'queryBurst'>,
): number {
    if (prefillRoundCount <= 0) return 0;
    const queryBurst = clampAttendBurst(config.queryBurst ?? QUERY_BURST_DEFAULT);
    return attendBeatCount(prefillRoundCount, queryBurst);
}

/** 目标词注意力准备阶段总时长（dwell0 + 乱扫 + 桥接 dwell + 顺序扫；末轮 attendOnly）。 */
export function targetAttentionPrepSpanMs(
    plan: TargetAttentionPrefillPlan,
    config: AttentionPlaybackConfig,
): number {
    const attendMs = config.attendMs;
    const ffnMs = attentionFfnDwellMs(config);
    const randomFrames = randomPrefillFrameCount(plan.prefillRounds.length, config);
    if (plan.prefillRounds.length === 0) {
        return attentionRoundSpanMs(plan.finalRound, config, {
            dwellMode: 'attendOnly',
            includeDwell0: true,
        });
    }
    const burst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
    const finalBeats = attendBeatCount(plan.finalRound.scanIds.length, burst);
    return ffnMs + randomFrames * attendMs + ffnMs + finalBeats * attendMs;
}

/** 在预算墙钟内反解 attendMs（保持 ffnRatio / burst 不变）。 */
export function attendMsForTargetPrepBudget(
    budgetMs: number,
    plan: TargetAttentionPrefillPlan,
    config: Omit<AttentionPlaybackConfig, 'attendMs'>,
): number {
    const ffnRatio = config.ffnRatio;
    const randomFrames = randomPrefillFrameCount(plan.prefillRounds.length, config);
    if (plan.prefillRounds.length === 0) {
        const burst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
        const beats = attendBeatCount(plan.finalRound.scanIds.length, burst);
        const denom = ffnRatio + beats;
        return Math.max(1, Math.floor(budgetMs / Math.max(1, denom)));
    }
    const burst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
    const finalBeats = attendBeatCount(plan.finalRound.scanIds.length, burst);
    const denom = 2 * ffnRatio + randomFrames + finalBeats;
    return Math.max(1, Math.floor(budgetMs / Math.max(1, denom)));
}

/** random prefill 第 `frameNumber` 帧（0-based）开始前在 rounds 上的游标；与 {@link runRandomPrefillThenGen} 的 frameIndex 一致。 */
function randomPrefillCursorBeforeFrame(
    frameNumber: number,
    prefillLength: number,
    queryBurst: number,
): number {
    let cursor = 0;
    for (let f = 0; f < frameNumber; f++) {
        cursor = Math.min(cursor + queryBurst, prefillLength);
    }
    return cursor;
}

function randomPrefillHighlightAtFrame(
    prefillRounds: readonly AttentionRoundPlan[],
    frameIndex: number,
    config: AttentionPlaybackConfig,
    random: () => number,
): AttentionPlaybackHighlight {
    const queryBurst = clampAttendBurst(config.queryBurst ?? QUERY_BURST_DEFAULT);
    const attendBurst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
    const cursor = randomPrefillCursorBeforeFrame(
        frameIndex,
        prefillRounds.length,
        queryBurst,
    );
    const batchEnd = Math.min(cursor + queryBurst, prefillRounds.length);
    const batch = prefillRounds.slice(cursor, batchEnd);
    const kvEstablished = prefillRounds.slice(0, batchEnd).map((r) => r.queryTokenId);
    return {
        queryTokenId: batch.length === 1 ? batch[0]!.queryTokenId : null,
        queryTokenIds: batch.length > 1 ? batch.map((r) => r.queryTokenId) : undefined,
        litIds: batch.flatMap((r) => randomPrefillLitIds(r.scanIds, attendBurst, random)),
        phase: 'attend',
        kvEstablishedQueryIds: kvEstablished.length > 0 ? [...kvEstablished] : undefined,
    };
}

function consumeRandomPrefillFrameRandom(
    prefillRounds: readonly AttentionRoundPlan[],
    frameIndex: number,
    config: AttentionPlaybackConfig,
    random: () => number,
): void {
    const queryBurst = clampAttendBurst(config.queryBurst ?? QUERY_BURST_DEFAULT);
    const attendBurst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
    const cursor = randomPrefillCursorBeforeFrame(
        frameIndex,
        prefillRounds.length,
        queryBurst,
    );
    const batchEnd = Math.min(cursor + queryBurst, prefillRounds.length);
    const batch = prefillRounds.slice(cursor, batchEnd);
    batch.flatMap((r) => randomPrefillLitIds(r.scanIds, attendBurst, random));
}

/**
 * 目标词 reveal 前的完整注意力：dwell0 → 乱扫 prefill → 桥接 dwell → 顺序扫至 target。
 * `elapsedMs` 从阶段起点计；扫完返回 `null`。
 */
export function sampleTargetAttentionPrepAtMs(opts: {
    plan: TargetAttentionPrefillPlan;
    config: AttentionPlaybackConfig;
    elapsedMs: number;
    randomSeed?: number;
}): AttentionPlaybackHighlight | null {
    const { plan, config, elapsedMs } = opts;
    const randomSeed = opts.randomSeed ?? 1;
    const attendMs = config.attendMs;
    const dwell0 = attendDwell0Ms(config);
    const bridgeMs = attentionFfnDwellMs(config);

    if (plan.prefillRounds.length === 0) {
        return sampleAttentionRoundAtMs({
            round: plan.finalRound,
            config,
            elapsedMs,
            dwellMode: 'attendOnly',
            includeDwell0: true,
        });
    }

    if (elapsedMs < dwell0) {
        return attendDwell0Highlight();
    }

    const randomFrames = randomPrefillFrameCount(plan.prefillRounds.length, config);
    const randomTotal = randomFrames * attendMs;
    const tRandom = elapsedMs - dwell0;

    if (tRandom < randomTotal) {
        const frame = Math.min(randomFrames - 1, Math.floor(tRandom / attendMs));
        const rng = createSeededRandom(randomSeed);
        for (let f = 0; f < frame; f++) {
            consumeRandomPrefillFrameRandom(plan.prefillRounds, f, config, rng);
        }
        return randomPrefillHighlightAtFrame(plan.prefillRounds, frame, config, rng);
    }

    const tBridge = tRandom - randomTotal;
    const kvAll = plan.prefillRounds.map((r) => r.queryTokenId);
    if (tBridge < bridgeMs) {
        return {
            queryTokenId: null,
            litIds: [],
            phase: 'attend',
            kvEstablishedQueryIds: kvAll,
        };
    }

    const tFinal = tBridge - bridgeMs;
    const final = sampleAttentionRoundAtMs({
        round: plan.finalRound,
        config,
        elapsedMs: tFinal,
        dwellMode: 'attendOnly',
        includeDwell0: false,
    });
    if (final == null) return null;
    return {
        ...final,
        kvEstablishedQueryIds:
            final.kvEstablishedQueryIds != null && final.kvEstablishedQueryIds.length > 0
                ? final.kvEstablishedQueryIds
                : kvAll,
    };
}

/** 末轮顺序扫中已完全扫过、可定格为最终 block 高亮的 token 前缀（不含当前 beat 内正在扫的带）。 */
function sequentialSweepRevealedExclusiveEnd(
    round: AttentionRoundPlan,
    config: AttentionPlaybackConfig,
    elapsedInRoundMs: number,
): number {
    const burst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
    const tokenCount = round.scanIds.length;
    if (tokenCount <= 0 || elapsedInRoundMs <= 0) return 0;
    const beats = attendBeatCount(tokenCount, burst);
    const attendTotal = beats * config.attendMs;
    if (elapsedInRoundMs >= attendTotal) return tokenCount;
    const beat = Math.min(beats - 1, Math.floor(elapsedInRoundMs / config.attendMs));
    return beat * burst;
}

/**
 * {@link sampleTargetAttentionPrepAtMs} 末段顺序扫：已扫完 token id 前缀。
 * 乱扫 / 桥接 / dwell0 返回空；扫完返回 finalRound 全长。
 */
export function targetPrepSequentialRevealedIdsAtMs(opts: {
    plan: TargetAttentionPrefillPlan;
    config: AttentionPlaybackConfig;
    elapsedMs: number;
}): readonly string[] {
    const { plan, config, elapsedMs } = opts;
    const dwell0 = attendDwell0Ms(config);
    const bridgeMs = attentionFfnDwellMs(config);

    if (plan.prefillRounds.length === 0) {
        if (elapsedMs < dwell0) return [];
        const end = sequentialSweepRevealedExclusiveEnd(
            plan.finalRound,
            config,
            elapsedMs - dwell0,
        );
        return plan.finalRound.scanIds.slice(0, end);
    }

    if (elapsedMs < dwell0) return [];
    const randomFrames = randomPrefillFrameCount(plan.prefillRounds.length, config);
    const randomTotal = randomFrames * config.attendMs;
    const tRandom = elapsedMs - dwell0;
    if (tRandom < randomTotal + bridgeMs) return [];

    const end = sequentialSweepRevealedExclusiveEnd(
        plan.finalRound,
        config,
        tRandom - randomTotal - bridgeMs,
    );
    return plan.finalRound.scanIds.slice(0, end);
}

/** random 乱扫段时长（dwell0 + 帧序列），不含桥接 dwell 与末轮顺序扫。 */
export function randomPrefillAttentionSpanMs(
    prefillRoundCount: number,
    config: AttentionPlaybackConfig,
    opts?: { includeDwell0?: boolean },
): number {
    const includeDwell0 = opts?.includeDwell0 !== false;
    const dwell0 = includeDwell0 ? attendDwell0Ms(config) : 0;
    const randomFrames = randomPrefillFrameCount(prefillRoundCount, config);
    return dwell0 + randomFrames * config.attendMs;
}

/**
 * 仅 random prefill 乱扫（dwell0 → 乱序帧）；结束返回 `null`。
 * 不含 {@link sampleTargetAttentionPrepAtMs} 的桥接 dwell 与末轮顺序扫。
 */
export function sampleRandomPrefillAttentionAtMs(opts: {
    prefillRounds: readonly AttentionRoundPlan[];
    config: AttentionPlaybackConfig;
    elapsedMs: number;
    randomSeed?: number;
    includeDwell0?: boolean;
}): AttentionPlaybackHighlight | null {
    const { prefillRounds, config, elapsedMs } = opts;
    if (prefillRounds.length === 0) return null;

    const randomSeed = opts.randomSeed ?? 1;
    const includeDwell0 = opts?.includeDwell0 !== false;
    const attendMs = config.attendMs;
    const dwell0 = includeDwell0 ? attendDwell0Ms(config) : 0;

    if (elapsedMs < dwell0) {
        return attendDwell0Highlight();
    }

    const randomFrames = randomPrefillFrameCount(prefillRounds.length, config);
    const randomTotal = randomFrames * attendMs;
    const tRandom = elapsedMs - dwell0;
    if (tRandom >= randomTotal) return null;

    const frame = Math.min(randomFrames - 1, Math.floor(tRandom / attendMs));
    const rng = createSeededRandom(randomSeed);
    for (let f = 0; f < frame; f++) {
        consumeRandomPrefillFrameRandom(prefillRounds, f, config, rng);
    }
    return randomPrefillHighlightAtFrame(prefillRounds, frame, config, rng);
}

/** 文序 prefill：与 {@link runPrefillRounds} 同结构（每轮 attendOnly 顺序扫，无 random）。 */
export function buildPlainPrefillRounds(
    contextIds: readonly string[],
    targetQueryId: string,
): AttentionRoundPlan[] {
    const idx = contextIds.indexOf(targetQueryId);
    if (idx < 0) {
        throw new Error(`targetQueryId ${targetQueryId} not in context`);
    }
    const candidates = contextIds.slice(0, idx + 1);
    return buildPrefillRounds(candidates, contextIds);
}

/** dwell0 + 每轮 attendOnly 顺序扫。 */
export function plainPrefillPrepSpanMs(
    rounds: readonly AttentionRoundPlan[],
    config: AttentionPlaybackConfig,
): number {
    if (rounds.length === 0) return 0;
    const dwell0 = attendDwell0Ms(config);
    const roundsMs = rounds.reduce(
        (sum, round) => sum + attentionRoundMs(round, config, 'attendOnly'),
        0,
    );
    return dwell0 + roundsMs;
}

export function attendMsForPlainPrefillBudget(
    budgetMs: number,
    rounds: readonly AttentionRoundPlan[],
    config: Omit<AttentionPlaybackConfig, 'attendMs'>,
): number {
    const ffnRatio = config.ffnRatio;
    const burst = clampAttendBurst(config.attendBurst ?? ATTEND_BURST_DEFAULT);
    const beatSum = rounds.reduce(
        (sum, round) => sum + attendBeatCount(round.scanIds.length, burst),
        0,
    );
    const denom = ffnRatio + beatSum;
    return Math.max(1, Math.floor(budgetMs / Math.max(1, denom)));
}

/**
 * plain prefill 全程：dwell0 → 文序每轮顺序扫至 target（成片 attendOnly，无 FFN gen）。
 */
export function samplePlainPrefillPrepAtMs(opts: {
    rounds: readonly AttentionRoundPlan[];
    config: AttentionPlaybackConfig;
    elapsedMs: number;
}): AttentionPlaybackHighlight | null {
    const { rounds, config, elapsedMs } = opts;
    if (rounds.length === 0) return null;

    const dwell0 = attendDwell0Ms(config);
    if (elapsedMs < dwell0) {
        return attendDwell0Highlight();
    }

    let t = elapsedMs - dwell0;
    const kvEstablished: string[] = [];
    for (const round of rounds) {
        const roundMs = attentionRoundMs(round, config, 'attendOnly');
        if (t >= roundMs) {
            t -= roundMs;
            kvEstablished.push(round.queryTokenId);
            continue;
        }
        const sample = sampleAttentionRoundAtMs({
            round,
            config,
            elapsedMs: t,
            dwellMode: 'attendOnly',
            includeDwell0: false,
        });
        if (sample == null) {
            return null;
        }
        return {
            ...sample,
            kvEstablishedQueryIds: kvEstablished.length > 0 ? [...kvEstablished] : undefined,
        };
    }
    return null;
}
