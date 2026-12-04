// 播放引擎（第 5 块）：队列 + 淡入淡出 + 后台保活接线。
//
// 对外契约（保持不变 / 新增最小集）：
// - playQueue(tracks, index)：点一首即把该区当前列表作为队列，从点中的那首起播。
// - next() / previous() / togglePlay() / pause() / stop()：最小队列控制。
// - onTrackChange / onTimeUpdate / getCurrentState：供第 8 块壁纸与视觉订阅状态。
// - getAnalyser()：有 Web Audio 图时返回 AnalyserNode，供第 8 块节奏脉动取频谱；
//   图建不起来（见下）时返回 null，脉动只能降级，调用方必须判空。
//
// 淡入淡出常量（全部集中在这里，改动只改此处）：
// - CROSSFADE_MS = 3000：切歌重叠时长。旧首在这 3 秒内淡出，新首同时淡入，
//   两首重叠 3 秒，不是旧首停干净了新首才起。
// - FADE_IN_MS = 800：首次播放 / 队列自然续播时的短淡入（旧首已播完，无重叠可言）。
// - FADE_OUT_MS = 500：暂停 / 停止时的短淡出，淡完才真正 pause，避免戛然而止。
// - FADE_RESUME_MS = 500：暂停后恢复时的短淡入。
// - FADE_STEP_MS = 50：不用 Web Audio 图时的 volume 渐变步进（见下）。
//
// 淡入淡出实现方式：优先 Web Audio 图。
// 两个 audio 元素轮换（双槽），各接自己的 GainNode，两路 GainNode 都汇入同一个
// AnalyserNode 再到 destination。淡入淡出就是 GainNode 的 linearRamp，与音量
// 属性渐变相比更平滑，且 AnalyserNode 能同时看到混音后的频谱。
// 图建不起来时（浏览器预览里远程直连、或 AudioContext 不可用）退回双 audio
// 元素的 volume 渐变：同一套淡入淡出时序不变，只是没有 AnalyserNode，
// getAnalyser() 返回 null，第 8 块节奏脉动只能降级（例如跟随播放状态做固定
// 呼吸动画，而非跟随真实频谱）。安卓目标路径上一律走图，不走这条退路。
//
// 有界 Range 与跨域（承接第 4 块约束，必做）：
// - 路线选择：原生小 HTTP 代理服务（StreamProxyServer.java），不用 MSE。
//   选代理不选 MSE 的理由：audio 元素原生支持 Range 续播 / 快进与元数据，
//   不用自己实现分块缓冲、解码与 seek 换块；代理只做一件事——把 audio 发来的
//   无界 Range 翻成 1MiB 有界上游请求，改动面最小，出问题也最容易定位。
//   MSE 备选被放弃：要自己管 SourceBuffer 追加、驱逐与 seek，工作量与风险都
//   远大于代理，且对音频并无额外收益。
// - Web 层把远程流地址交给代理：http://127.0.0.1:<端口>/proxy?u=<编码后目标>，
//   audio 元素的 src 只填这条代理地址，googlevideo 地址绝不直出给 audio 元素。
//   代理把每个上游请求限定为 1MiB 窗口分段回 206（见 StreamProxyServer 注释）。
// - 代理响应带 Access-Control-Allow-Origin: *，且代理地址的 audio 元素设
//   crossOrigin="anonymous"，这样 Web Audio 图读到的数据不被跨域污染，
//   AnalyserNode 才能正常出频谱；否则图会静默输出全零。
// - 本地文件仍走 convertFileSrc 直播，不经过代理：本地是同源地址，图可直接读，
//   也不需要有界 Range 转换；本地 audio 元素不设 crossOrigin（同源不需要，
//   设了反而可能因本地服务不回跨域头而失败）。
// - 安卓上远程流（网易云与 YTM）一律走代理：代理起不来就抛错，不直连降级。
//   浏览器预览不是交付目标：YTM 在浏览器里同样抛错（不直出 googlevideo）；
//   网易云在浏览器里允许直连降级（volume 渐变、无 Analyser），只为调试方便。
//
// 保活：播放成功起前台服务（PlaybackPlugin.start，通知只有应用名 + 当前歌名，
// 无控制按钮，点通知回应用）；暂停不断服务（恢复时不用重起）；停止 / 队列播完
// 才停服务与代理。原生侧失败不中断播放（见 playback-plugin.ts 约定）。

import { Capacitor } from '@capacitor/core';
import { getSource } from './sources/index';
import { findBilibiliFallback, findLocalFallback } from './sources/fallback';
import { NETEASE_MINT_UA } from './sources/netease';
import { BILIBILI_MINT_UA } from './sources/bilibili';
import { eapiRequest } from './sources/netease-eapi';
import { clearYtmGateBackoff, isYtmGateError, resolveYtmStream } from './sources/ytm';
import {
    ensureStreamProxy,
    startPlaybackService,
    stopPlaybackService,
    stopStreamProxy
} from './native/playback-plugin';
import {
    AUTOMIX_SAMPLE_MS,
    automixGainTarget,
    automixWindowMs,
    BeatTracker,
    loadAutoMixEnabled,
    measureRms
} from './automix';
import { isBiliSegmentTrack, resolveBiliSegmentMatch } from './bili-segment-match';
import { getLongResumeMs } from './long-resume';
import { getSkipIntervals, onSkipChange, type BiliSkipInterval } from './bili-skip';
import { clearBilibiliStreamCache, resolveBiliSkipKey } from './sources/bilibili';
import type { Track } from './types';

// ---- 淡入淡出常量（集中一处，见文件头注释） ----
const CROSSFADE_MS = 3000;
const FADE_IN_MS = 800;
const FADE_OUT_MS = 500;
const FADE_RESUME_MS = 500;
const FADE_STEP_MS = 50;

export interface PlaybackState {
    track: Track | null;
    playing: boolean;
    // 已停止（stop/队列播完/全失败）：系统卡据此 clear，不复活暂停态服务。
    stopped: boolean;
    currentTime: number;
    duration: number;
    queue: Track[];
    index: number;
    error: string | null;
}

// 循环模式（播放页底排用，只影响自然播完与队尾手动下一首，不动淡入淡出）：
// off = 不循环，queue = 列表循环，one = 单曲循环，shuffle = 随机播放
// （同一轮不重复、不连播当前曲，「上一首」按真实播放历史回退，见下）。
// 存在 localStorage。
export type RepeatMode = 'off' | 'queue' | 'one' | 'shuffle';

const REPEAT_KEY = 'zx_repeat_mode_v1';

export function getRepeatMode(): RepeatMode {
    try {
        const raw = localStorage.getItem(REPEAT_KEY);
        if (raw === 'queue' || raw === 'one' || raw === 'shuffle') {
            return raw;
        }
    } catch {
        // 存取失败时按默认。
    }
    return 'off';
}

export function setRepeatMode(mode: RepeatMode): void {
    try {
        localStorage.setItem(REPEAT_KEY, mode);
    } catch {
        // 存不下只影响下次打开的默认值。
    }
}

// ---- 随机播放的真实历史栈 ----
// 随机模式下光靠队列下标算不出「上一首」：真实顺序只存在于实际播出
// 的序列里。故每次成功起播都把 queueIndex 压进历史栈（相邻重复去重、
// 上限 100 条）；随机「上一首」沿栈回退、「下一首」先沿栈前进（redo），
// 走完历史才再掷随机。历史持久化时带队列指纹（各曲 source:id 拼接的
// 简单哈希）：playQueue 设新队列时指纹一致才恢复，不一致清栈重记，
// 免得把上一个队列的下标错套到新队列上。
const HISTORY_KEY = 'zx.playback.history.v1';
const HISTORY_LIMIT = 100;
let playHistory: number[] = [];
let historyCursor = -1;
let historyFingerprint = '';
let shufflePlayed = new Set<number>();
// 历史内移动（随机上下首的回退/redo）时置真：那次起播不压栈，只移游标。
let historySuppress = false;

function queueFingerprintOf(tracks: Track[]): string {
    const raw = tracks.map((t) => `${t.source}:${t.id}`).join('|');
    let hash = 5381;
    for (let i = 0; i < raw.length; i++) {
        hash = ((hash << 5) + hash + raw.charCodeAt(i)) >>> 0;
    }
    return `${tracks.length}:${hash.toString(16)}`;
}

function persistHistory(): void {
    try {
        localStorage.setItem(
            HISTORY_KEY,
            JSON.stringify({ fp: historyFingerprint, stack: playHistory })
        );
    } catch {
        // 存不下只影响重启后的历史恢复，本次会话内的栈照常工作。
    }
}

function setupHistoryForQueue(tracks: Track[]): void {
    historyFingerprint = queueFingerprintOf(tracks);
    shufflePlayed = new Set<number>();
    playHistory = [];
    historyCursor = -1;
    try {
        const raw = localStorage.getItem(HISTORY_KEY);
        const parsed = raw ? (JSON.parse(raw) as { fp?: unknown; stack?: unknown }) : null;
        if (parsed && parsed.fp === historyFingerprint && Array.isArray(parsed.stack)) {
            playHistory = parsed.stack
                .filter(
                    (i): i is number =>
                        typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < tracks.length
                )
                .slice(-HISTORY_LIMIT);
            historyCursor = playHistory.length - 1;
            for (const i of playHistory) {
                shufflePlayed.add(i);
            }
        }
    } catch {
        // 存档损坏按新队列清栈处理。
    }
}

function recordHistory(index: number): void {
    shufflePlayed.add(index);
    if (historySuppress) {
        return;
    }
    if (playHistory[historyCursor] === index) {
        return;
    }
    // redo 尾巴上下一首正好是它：只移游标，不重复压栈。
    if (historyCursor < playHistory.length - 1 && playHistory[historyCursor + 1] === index) {
        historyCursor += 1;
        persistHistory();
        return;
    }
    playHistory = playHistory.slice(0, historyCursor + 1);
    playHistory.push(index);
    if (playHistory.length > HISTORY_LIMIT) {
        playHistory.shift();
    }
    historyCursor = playHistory.length - 1;
    persistHistory();
}

// 随机选一首的起点：优先没在本轮播过的、且不是当前曲；本轮播满
// （或只剩当前曲）时重置本轮集合（保留当前曲在集合里，仍不连播）。
function pickShuffleStart(): number {
    if (queue.length <= 1) {
        return 0;
    }
    let candidates: number[] = [];
    for (let i = 0; i < queue.length; i++) {
        if (i !== queueIndex && !shufflePlayed.has(i)) {
            candidates.push(i);
        }
    }
    if (candidates.length === 0) {
        shufflePlayed = new Set<number>([queueIndex]);
        candidates = [];
        for (let i = 0; i < queue.length; i++) {
            if (i !== queueIndex) {
                candidates.push(i);
            }
        }
    }
    return candidates[Math.floor(Math.random() * candidates.length)] ?? 0;
}

type StateListener = (state: PlaybackState) => void;

interface PlayerSlot {
    audio: HTMLAudioElement;
    gain: GainNode | null;
    sourceNode: MediaElementAudioSourceNode | null;
    graphAvailable: boolean;
    fadeTimer: ReturnType<typeof setTimeout> | null;
    volumeTimer: ReturnType<typeof setInterval> | null;
    generation: number;
}

let audioContext: AudioContext | null = null;
let analyser: AnalyserNode | null = null;

let queue: Track[] = [];
let queueIndex = 0;
let currentTrack: Track | null = null;
let playing = false;
let stopped = true;
let lastError: string | null = null;
let currentTime = 0;
let currentDuration = 0;

const trackListeners = new Set<StateListener>();
const timeListeners = new Set<StateListener>();

function makeAudio(): HTMLAudioElement {
    const audio = document.createElement('audio');
    audio.preload = 'auto';
    return audio;
}

function makeSlot(): PlayerSlot {
    const slot: PlayerSlot = {
        audio: makeAudio(),
        gain: null,
        sourceNode: null,
        graphAvailable: false,
        fadeTimer: null,
        volumeTimer: null,
        generation: 0
    };
    bindAudioEvents(slot, slot.audio);
    return slot;
}

// 双槽轮换：切歌时旧槽淡出、新槽淡入，两个槽永远不共用同一个 audio 元素。
const slotA = makeSlot();
const slotB = makeSlot();
let activeSlot: PlayerSlot | null = null;

function otherSlot(slot: PlayerSlot | null): PlayerSlot {
    return slot === slotA ? slotB : slotA;
}

function getCurrentState(): PlaybackState {
    return {
        track: currentTrack,
        playing,
        stopped,
        currentTime,
        duration: currentDuration,
        queue: [...queue],
        index: queueIndex,
        error: lastError
    };
}

function emit(listeners: Set<StateListener>): void {
    const state = getCurrentState();
    for (const listener of listeners) {
        try {
            listener(state);
        } catch {
            // 订阅方异常不中断播放。
        }
    }
}

function emitTrackChange(): void {
    emit(trackListeners);
}

function emitTimeUpdate(): void {
    emit(timeListeners);
}

export function onTrackChange(listener: StateListener): () => void {
    trackListeners.add(listener);
    return () => {
        trackListeners.delete(listener);
    };
}

export function onTimeUpdate(listener: StateListener): () => void {
    timeListeners.add(listener);
    return () => {
        timeListeners.delete(listener);
    };
}

export function getAnalyser(): AnalyserNode | null {
    return analyser;
}

function ensureAudioContext(): AudioContext | null {
    if (audioContext) {
        if (audioContext.state === 'suspended') {
            void resumeAudioContext();
        }
        return audioContext;
    }
    const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) {
        return null;
    }
    try {
        audioContext = new AudioCtor();
        analyser = audioContext.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.8;
        analyser.connect(audioContext.destination);
        // 0.1.160：上下文被系统挂起时双槽都会静默无声而逻辑状态仍是
        // 播放中。状态变化记日志，播放中被挂起立即尝试恢复。
        audioContext.addEventListener('statechange', () => {
            console.log(
                `[Playback] ctx statechange to=${audioContext?.state ?? 'none'} playing=${playing}`
            );
            if (audioContext?.state === 'suspended' && playing) {
                void resumeAudioContext();
            }
        });
    } catch {
        audioContext = null;
        analyser = null;
        return null;
    }
    return audioContext;
}

// 恢复 AudioContext 并等结果（2 秒封顶）：只发 resume 不等结果时，
// 上下文没真正跑起来也会继续淡入，表现为有进度无声音。
async function resumeAudioContext(): Promise<boolean> {
    const context = ensureAudioContext();
    if (!context) {
        return false;
    }
    if (context.state === 'running') {
        return true;
    }
    try {
        await Promise.race([
            context.resume(),
            new Promise<void>((resolve) => {
                setTimeout(resolve, 2000);
            })
        ]);
    } catch (error) {
        console.log(
            `[Playback] ctx resume 失败：${error instanceof Error ? error.message : String(error)}`
        );
        return false;
    }
    const running = (context.state as string) === 'running';
    console.log(`[Playback] ctx resume result=${running ? 'running' : context.state}`);
    return running;
}

// 起保活服务：5 秒封顶并记成败。失败不中断播放，但必须留日志，
// 否则保活失效时无从分流（0.1.160 前失败全被空 catch 吞掉）。
async function startServiceLogged(title: string, artist: string): Promise<void> {
    const startedAt = Date.now();
    try {
        await Promise.race([
            startPlaybackService(title, artist),
            new Promise<never>((_, reject) => {
                setTimeout(() => reject(new Error('timeout')), 5000);
            })
        ]);
        console.log(`[Playback] FGS start ok ms=${Date.now() - startedAt}`);
    } catch (error) {
        console.log(
            `[Playback] FGS start fail ms=${Date.now() - startedAt} err=${error instanceof Error ? error.message : String(error)}`
        );
    }
}

// ---- B 站拆歌分段曲 ----
// 分段曲（segmentStartMs 有值）的时间口径与普通曲不同：状态里的时间
// 一律相对段首、时长只报段长，audio 元素的绝对时间只在本节换算。
// 普通曲不进本节任何分支，行为与改前逐行等价。
function segmentRangeOf(track: Track | null): { startSec: number; endSec: number } | null {
    if (!track || typeof track.segmentStartMs !== 'number') {
        return null;
    }
    const startSec = track.segmentStartMs / 1000;
    const endSec =
        typeof track.segmentEndMs === 'number'
            ? track.segmentEndMs / 1000
            : startSec + (track.durationMs ?? 0) / 1000;
    return endSec > startSec ? { startSec, endSec } : null;
}

// 分段结束推进已为哪首曲触发过（仿 AutoMix 的 automixFiredLoad）：
// timeupdate 会反复命中段尾、ended 兜底也可能随后到，两路都靠它
// 防双重推进；新曲在 startTrack 接管时清零（含单曲循环重播同一首）。
let segmentAdvanceFiredFor: Track | null = null;

// B 站自定义跳过区间（借鉴 NeriPlayer）：当前曲的区间在起播后按
// BVID+CID 异步解析，面板改动经 onSkipChange 刷新。
let currentSkipKey: string | null = null;
let currentSkipIntervals: BiliSkipInterval[] = [];
onSkipChange(() => {
    currentSkipIntervals = currentSkipKey ? getSkipIntervals(currentSkipKey) : [];
});

// 播放中途 audio 错误的推进计数：同一首第一次出错按播完推进；
// 同一首再出错（单曲循环重播同一坏流）就停，不无限打转。
let errorAdvanceTrack: Track | null = null;
let errorAdvanceCount = 0;

// ---- 0.1.160 播放对账与同曲恢复 ----
// 逻辑状态 playing 与真实 audio 元素可能脱钩：元素被系统暂停、卡住、
// 上下文挂起、直链过期时，旧代码既不恢复也不留日志。这里补齐：
// 事件对账 + 进度看门狗 + 同曲重新取链续播 + 判因心跳日志。
let loadInFlight = 0;
let pendingPause = false;
let activeProxyPort: number | null = null;
let recoveryTrack: Track | null = null;
let recoveryCount = 0;
let recoveryInFlight = false;
let lastProgressPos = -1;
let lastProgressAt = 0;
let lastHeartbeatAt = 0;
let reconcileHooksInstalled = false;

function currentRelativePos(): number {
    const audio = activeSlot?.audio;
    if (!audio || !currentTrack) {
        return 0;
    }
    const segment = segmentRangeOf(currentTrack);
    if (segment) {
        return Math.min(Math.max(audio.currentTime - segment.startSec, 0), segment.endSec - segment.startSec);
    }
    return Math.max(audio.currentTime, 0);
}

function cleanupStaleSlot(slot: PlayerSlot): void {
    try {
        slot.audio.pause();
        slot.audio.removeAttribute('src');
        slot.audio.load();
    } catch {
        // 清理失败不影响新 load。
    }
}

// 同曲恢复：重新取链并从原位置续播。直链过期、代理换端口、网络抖动
// 断流时先走这里，恢复失败才按旧路推进下一首。每首最多恢复 2 次，
// 成功推进进度后计数清零（见 timeupdate）。
async function recoverCurrentTrack(reason: string): Promise<boolean> {
    const track = currentTrack;
    if (!track || recoveryInFlight) {
        return false;
    }
    if (recoveryTrack !== track) {
        recoveryTrack = track;
        recoveryCount = 0;
    }
    if (recoveryCount >= 2) {
        console.log(`[Playback] 同曲恢复已达上限 reason=${reason} ${track.title}`);
        return false;
    }
    recoveryCount += 1;
    recoveryInFlight = true;
    const pos = currentRelativePos();
    console.log(
        `[Playback] 同曲恢复 attempt=${recoveryCount} reason=${reason} pos=${pos.toFixed(1)} ${track.title}`
    );
    try {
        if (track.source === 'bilibili') {
            clearBilibiliStreamCache();
        }
        const result = await startTrack(track, false, pos);
        if (result === 'ok') {
            console.log(`[Playback] 同曲恢复成功 pos=${pos.toFixed(1)}`);
            return true;
        }
        return false;
    } catch (error) {
        console.log(
            `[Playback] 同曲恢复失败：${error instanceof Error ? error.message : String(error)}`
        );
        return false;
    } finally {
        recoveryInFlight = false;
    }
}

function installReconcileHooks(): void {
    if (reconcileHooksInstalled) {
        return;
    }
    reconcileHooksInstalled = true;
    document.addEventListener('visibilitychange', () => {
        console.log(
            `[Playback] visibility=${document.visibilityState} playing=${playing} ctx=${audioContext?.state ?? 'none'}`
        );
        if (document.visibilityState === 'visible' && playing && activeSlot && currentTrack) {
            void (async () => {
                await resumeAudioContext();
                const audio = activeSlot?.audio;
                if (audio && audio.paused && !audio.ended && playing) {
                    console.log('[Playback] 回前台发现元素已暂停，尝试恢复');
                    const ok = await recoverCurrentTrack('visibility');
                    if (!ok && playing) {
                        void advanceAfterEnded();
                    }
                }
            })();
        }
    });
    setInterval(() => {
        if (!playing || !activeSlot || !currentTrack) {
            return;
        }
        const audio = activeSlot.audio;
        const now = Date.now();
        if (now - lastHeartbeatAt >= 30000) {
            lastHeartbeatAt = now;
            console.log(
                `[Playback] 心跳 pos=${audio.currentTime.toFixed(1)} paused=${audio.paused} readyState=${audio.readyState} networkState=${audio.networkState} ctx=${audioContext?.state ?? 'none'} hidden=${document.hidden} proxyPort=${activeProxyPort ?? 'none'}`
            );
        }
        if (audio.paused && !audio.ended) {
            console.log('[Playback] 看门狗：逻辑播放中但元素已暂停');
            void recoverCurrentTrack('watchdog-paused').then((ok) => {
                if (!ok && playing) {
                    void advanceAfterEnded();
                }
            });
            return;
        }
        if (
            lastProgressAt > 0 &&
            now - lastProgressAt >= 15000 &&
            Math.abs(audio.currentTime - lastProgressPos) < 0.5 &&
            !audio.ended
        ) {
            console.log(
                `[Playback] 看门狗：进度停滞 pos=${audio.currentTime.toFixed(1)} readyState=${audio.readyState}`
            );
            lastProgressAt = now;
            void recoverCurrentTrack('watchdog-stall').then((ok) => {
                if (!ok && playing) {
                    void advanceAfterEnded();
                }
            });
        }
    }, 5000);
}

function bindAudioEvents(slot: PlayerSlot, audio: HTMLAudioElement): void {
    audio.addEventListener('timeupdate', () => {
        if (activeSlot !== slot || !currentTrack) {
            return;
        }
        // 进度真推进时清错误/恢复计数：旧错误不与新错误累计。
        if (Math.abs(audio.currentTime - lastProgressPos) >= 1) {
            lastProgressPos = audio.currentTime;
            lastProgressAt = Date.now();
            errorAdvanceCount = 0;
            if (recoveryTrack === currentTrack) {
                recoveryCount = 0;
            }
        }
        // 自定义跳过区间：进度进入区间直接跳到区间尾（绝对时间口径，
        // 分段曲同样适用；跳过段尾时分段推进在下一拍自然触发）。
        for (const interval of currentSkipIntervals) {
            if (
                audio.currentTime >= interval.startSec &&
                audio.currentTime < interval.endSec - 0.3
            ) {
                try {
                    audio.currentTime = interval.endSec;
                    console.log(
                        `[Playback] B站跳过区间：${Math.floor(interval.startSec)}s–${Math.floor(interval.endSec)}s`
                    );
                } catch {
                    // 流不支持跳转时保持原位。
                }
                return;
            }
        }
        const segment = segmentRangeOf(currentTrack);
        if (segment) {
            const segLenSec = segment.endSec - segment.startSec;
            currentTime = Math.min(
                Math.max(audio.currentTime - segment.startSec, 0),
                segLenSec
            );
            currentDuration = Math.round(segLenSec * 1000);
            emitTimeUpdate();
            // 到段尾按自然播完推进：守卫同 ended 分支（在播、AutoMix
            // 在途不抢），且每首只触发一次——推进会换 load，旧曲后续
            // 的 timeupdate 不得再触发第二次。
            if (
                audio.currentTime >= segment.endSec &&
                playing &&
                !automixInFlight &&
                segmentAdvanceFiredFor !== currentTrack
            ) {
                segmentAdvanceFiredFor = currentTrack;
                console.log(
                    `[Playback] 分段播完：${currentTrack.title}（${segment.startSec}s–${segment.endSec}s）`
                );
                void advanceAfterEnded();
            }
            return;
        }
        currentTime = audio.currentTime;
        const metaDuration = audio.duration;
        currentDuration =
            Number.isFinite(metaDuration) && metaDuration > 0
                ? metaDuration * 1000
                : (currentTrack.durationMs ?? 0);
        emitTimeUpdate();
    });
    audio.addEventListener('ended', () => {
        // 只有当前槽的自然播完才续播；切歌时被淡出的旧槽不在此列。
        if (activeSlot !== slot || !playing) {
            return;
        }
        // AutoMix 已提前推进且还在途时，本 ended 是同一首的兜底信号，
        // 不能再推进一次（双重推进会把新歌的 load 杀掉）。
        if (automixInFlight) {
            console.log('[Playback] AutoMix 推进在途，ended 兜底忽略');
            return;
        }
        // 分段推进已先行触发（段尾即流尾时 ended 紧随其后）同理忽略；
        // 流在段中提前结束时标记未触发，ended 照旧兜底推进。
        if (segmentAdvanceFiredFor !== null && segmentAdvanceFiredFor === currentTrack) {
            console.log('[Playback] 分段推进已触发，ended 兜底忽略');
            return;
        }
        void advanceAfterEnded();
    });
    audio.addEventListener('error', () => {
        if (activeSlot !== slot) {
            return;
        }
        console.log(
            `[Playback] audio 元素错误：code=${audio.error?.code ?? 'none'}` +
                (audio.error?.message ? ` ${audio.error.message}` : '')
        );
        // 播放中途读流失败（code=2 PIPELINE_ERROR_READ 一类，含流尾
        // 读不到尾以错误代替 ended 的情形）：按播完推进下一首，不停死
        // （2026-11-27 真机日志两处：Snowman、湖中少女都在曲尾读错误
        // 后整单停住）。分段推进已触发时推进已在途，不再抢；同一首
        // 第二次出错才停（防单曲循环重播同一坏流无限打转）。暂停中
        // 出错不推进，照旧停下报错。AutoMix 在途时也照常推进：新推进
        // 会 ++playIntent 让在途那次变 stale，不会双重推进。
        if (!playing) {
            playing = false;
            lastError = '播放失败，请换一首试试';
            emitTrackChange();
            return;
        }
        if (segmentAdvanceFiredFor !== null && segmentAdvanceFiredFor === currentTrack) {
            console.log('[Playback] 分段推进已触发，error 兜底忽略');
            return;
        }
        if (currentTrack && errorAdvanceTrack === currentTrack) {
            errorAdvanceCount += 1;
        } else {
            errorAdvanceTrack = currentTrack;
            errorAdvanceCount = 1;
        }
        if (errorAdvanceCount >= 2) {
            playing = false;
            lastError = '播放失败，请换一首试试';
            emitTrackChange();
            return;
        }
        // 0.1.160：中途断流先同曲恢复（重新取链续原位置），
        // 接近曲尾的读错误按播完推进，恢复失败才推进。
        const remainingSec =
            Number.isFinite(audio.duration) && audio.duration > 0
                ? audio.duration - audio.currentTime
                : Number.POSITIVE_INFINITY;
        if (remainingSec > 3) {
            void recoverCurrentTrack('audio-error').then((ok) => {
                if (!ok && playing) {
                    console.log('[Playback] 同曲恢复失败，推进下一首');
                    void advanceAfterEnded();
                }
            });
            return;
        }
        console.log('[Playback] 播放中途出错，推进下一首');
        void advanceAfterEnded();
    });
    // 0.1.160 对账事件：元素被系统暂停/卡住时逻辑状态仍是播放中，
    // 旧代码对此零监听、零日志，表现为听着听着断了。
    audio.addEventListener('pause', () => {
        if (activeSlot !== slot || !playing || audio.ended) {
            return;
        }
        console.log(
            `[Playback] audio event=pause pos=${audio.currentTime.toFixed(1)} readyState=${audio.readyState} ctx=${audioContext?.state ?? 'none'} hidden=${document.hidden}`
        );
        void (async () => {
            await resumeAudioContext();
            if (activeSlot === slot && playing && audio.paused && !audio.ended) {
                const ok = await recoverCurrentTrack('audio-pause');
                if (!ok && playing) {
                    void advanceAfterEnded();
                }
            }
        })();
    });
    audio.addEventListener('waiting', () => {
        if (activeSlot !== slot) {
            return;
        }
        console.log(
            `[Playback] audio event=waiting pos=${audio.currentTime.toFixed(1)} readyState=${audio.readyState} networkState=${audio.networkState}`
        );
    });
    audio.addEventListener('stalled', () => {
        if (activeSlot !== slot) {
            return;
        }
        console.log(
            `[Playback] audio event=stalled pos=${audio.currentTime.toFixed(1)} readyState=${audio.readyState} networkState=${audio.networkState}`
        );
    });
    audio.addEventListener('playing', () => {
        if (activeSlot !== slot) {
            return;
        }
        lastProgressPos = audio.currentTime;
        lastProgressAt = Date.now();
        console.log(
            `[Playback] audio event=playing pos=${audio.currentTime.toFixed(1)} ctx=${audioContext?.state ?? 'none'}`
        );
    });
}

function clearFadeTimers(slot: PlayerSlot): void {
    if (slot.fadeTimer !== null) {
        clearTimeout(slot.fadeTimer);
        slot.fadeTimer = null;
    }
    if (slot.volumeTimer !== null) {
        clearInterval(slot.volumeTimer);
        slot.volumeTimer = null;
    }
    // 世代号递增：已排队的淡出后 pause 一律失效，防止旧槽被复用后误停新歌。
    slot.generation += 1;
}

function fadeGraphGain(slot: PlayerSlot, target: number, durationMs: number): void {
    if (!audioContext || !slot.gain) {
        return;
    }
    const gain = slot.gain.gain;
    const now = audioContext.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(target, now + durationMs / 1000);
}

function fadeVolume(slot: PlayerSlot, target: number, durationMs: number): void {
    if (slot.volumeTimer !== null) {
        clearInterval(slot.volumeTimer);
        slot.volumeTimer = null;
    }
    const audio = slot.audio;
    const start = audio.volume;
    if (durationMs <= 0 || start === target) {
        audio.volume = target;
        return;
    }
    const steps = Math.max(1, Math.round(durationMs / FADE_STEP_MS));
    let step = 0;
    slot.volumeTimer = setInterval(() => {
        step += 1;
        if (step >= steps) {
            audio.volume = target;
            if (slot.volumeTimer !== null) {
                clearInterval(slot.volumeTimer);
                slot.volumeTimer = null;
            }
            return;
        }
        audio.volume = start + (target - start) * (step / steps);
    }, FADE_STEP_MS);
}

function fadeSlotTo(slot: PlayerSlot, target: number, durationMs: number): void {
    if (slot.graphAvailable && slot.gain) {
        fadeGraphGain(slot, target, durationMs);
    } else {
        fadeVolume(slot, target, durationMs);
    }
}

function fadeOutAndPause(slot: PlayerSlot, durationMs: number): void {
    clearFadeTimers(slot);
    fadeSlotTo(slot, 0, durationMs);
    const generation = slot.generation;
    slot.fadeTimer = setTimeout(() => {
        // 槽已被复用（世代号变了）时不碰它，新歌不受旧淡出牵连。
        if (slot.generation !== generation) {
            return;
        }
        slot.fadeTimer = null;
        slot.audio.pause();
    }, durationMs);
}

// needsGraph 为真时给槽接 Web Audio 图；为假（浏览器直连降级）时，若该槽
// 已接过图则换一个全新 audio 元素——接过图的旧元素无法脱图，直连会因跨域
// 污染而静默无声，换元素是唯一干净的退路。
function ensureSlotGraph(slot: PlayerSlot, needsGraph: boolean): void {
    if (!needsGraph) {
        if (slot.sourceNode !== null) {
            slot.audio.pause();
            slot.audio.removeAttribute('src');
            slot.audio.load();
            if (slot.gain) {
                try {
                    slot.gain.disconnect();
                } catch {
                    // 断开失败不影响新元素。
                }
            }
            if (slot.sourceNode) {
                try {
                    slot.sourceNode.disconnect();
                } catch {
                    // 同上。
                }
            }
            slot.audio = makeAudio();
            bindAudioEvents(slot, slot.audio);
            slot.gain = null;
            slot.sourceNode = null;
        }
        slot.graphAvailable = false;
        return;
    }
    const context = ensureAudioContext();
    if (!context || !analyser) {
        slot.graphAvailable = false;
        return;
    }
    if (slot.sourceNode === null) {
        try {
            const sourceNode = context.createMediaElementSource(slot.audio);
            const gain = context.createGain();
            gain.gain.value = 0;
            sourceNode.connect(gain);
            gain.connect(analyser);
            slot.sourceNode = sourceNode;
            slot.gain = gain;
            slot.graphAvailable = true;
        } catch {
            slot.sourceNode = null;
            slot.gain = null;
            slot.graphAvailable = false;
        }
    } else {
        slot.graphAvailable = true;
    }
}

function setSlotSilent(slot: PlayerSlot): void {
    if (slot.graphAvailable && slot.gain && audioContext) {
        slot.gain.gain.cancelScheduledValues(audioContext.currentTime);
        slot.gain.gain.value = 0;
    } else {
        slot.audio.volume = 0;
    }
}

interface ResolvedPlay {
    url: string;
    needsGraph: boolean;
    viaProxy: boolean;
    // 代理取流时要复用的铸链 UA（仅 YTM 有）；代理端口供失败时拉 /last 诊断用。
    proxyUserAgent?: string;
    proxyPort?: number;
}

// 回环连通探针：只记端口与成败，不记地址。失败时记错误名与 message
//（明文被拦时 WebView 只给 TypeError: Failed to fetch），供日志分流用。
async function probeProxy(port: number): Promise<void> {
    try {
        const probe = new AbortController();
        setTimeout(() => probe.abort(), 2000);
        const res = await fetch(`http://127.0.0.1:${port}/ping`, { signal: probe.signal });
        const text = (await res.text()).trim();
        console.log(`[Playback] 代理探针：port=${port} ${text === 'ok' ? 'ok' : `unexpected:${res.status}`}`);
    } catch (error) {
        console.log(
            `[Playback] 代理探针失败：port=${port} ${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`
        );
    }
}

async function resolvePlayUrl(track: Track): Promise<ResolvedPlay> {
    if (track.source === 'local') {
        const source = getSource(track.source);
        if (!source) {
            throw new Error('该音源尚未接上');
        }
        // 本地同源直连，不经过代理，也不设 crossOrigin。
        return { url: await source.resolveStream(track), needsGraph: true, viaProxy: false };
    }
    const isAndroid = Capacitor.getPlatform() === 'android';
    if (isAndroid) {
        // 安卓目标路径：远程流一律走本机代理，代理起不来就抛错，绝不直连。
        const port = await ensureStreamProxy();
        // 播歌前先探一次回环：探针失败只记日志不拦播放，留作分流证据
        //（WebView 到不了代理 vs 代理到了但上游拒了）。
        await probeProxy(port);
        let target: string;
        let proxyUserAgent: string | undefined;
        let proxyReferer: string | undefined;
        if (track.source === 'ytm') {
            const stream = await resolveYtmStream(track);
            target = stream.url;
            lastYtmStream = { url: target, userAgent: stream.userAgent };
            // 铸链 UA 交给代理复用：代理上游 UA 与铸链时不一致会被 googlevideo 拒。
            proxyUserAgent = stream.userAgent;
        } else {
            const source = getSource(track.source);
            if (!source) {
                throw new Error('该音源尚未接上');
            }
            target = await source.resolveStream(track);
            if (track.source === 'bilibili') {
                // 0.1.108：B 站音频 CDN（upos）无 Referer 直接 403，带
                // https://www.bilibili.com 则 206（同地址实测 3/3）；
                // 代理上游只带 Range 与 UA，故把 Referer 当参数带给代理。
                proxyReferer = 'https://www.bilibili.com';
                // 0.1.124：CDN 现在还查 UA 平台——代理默认用元素（WebView）
                // UA 是安卓串，照样 403（错误页 548 字节，与真机日志逐字
                // 对上）；须与 YTM 同路，把铸链桌面 UA 一并交给代理复用。
                proxyUserAgent = BILIBILI_MINT_UA;
            }
            if (track.source === 'netease' && target.includes('authSecret')) {
                // 0.1.75：带签名曲才记为探针目标。当前曲目会随自动跳歌/
                // 循环回到可播曲（如我们的晴天），探针若只认当前曲目，
                // 永远探不到真正失败的带签名地址。
                lastSignedNeteaseTrack = track;
            }
        }
        let proxyUrl = `http://127.0.0.1:${port}/proxy?u=${encodeURIComponent(target)}`;
        if (proxyUserAgent) {
            proxyUrl += `&ua=${encodeURIComponent(proxyUserAgent)}`;
        }
        if (proxyReferer) {
            proxyUrl += `&referer=${encodeURIComponent(proxyReferer)}`;
        }
        return {
            url: proxyUrl,
            needsGraph: true,
            viaProxy: true,
            proxyUserAgent,
            proxyPort: port
        };
    }
    // 浏览器预览（非交付目标）：YTM 仍不直出 googlevideo，直接抛错；
    // 其余远程流允许直连降级（volume 渐变、无 Analyser）。
    if (track.source === 'ytm') {
        throw new Error('YTM 播放请在安卓 App 内打开，浏览器预览播不了');
    }
    const source = getSource(track.source);
    if (!source) {
        throw new Error('该音源尚未接上');
    }
    return { url: await source.resolveStream(track), needsGraph: false, viaProxy: false };
}

// 每次起歌的 load 编号：代理按 lid 记取流记录，失败时只认本 load 的行，
// 连续/并发尝试互相覆盖的 /last 竞态才杀得掉。
let loadCounter = 0;
// 最近一次 YTM 取链结果（目标与铸链 UA），供开发者区原生复现实验用。
let lastYtmStream: { url: string; userAgent?: string } | null = null;
// 最近一次带 authSecret 的网易云曲目（播放时 resolvePlayUrl 记下），
// 供探针用：探针目标必须是它，不能是当前曲目。
let lastSignedNeteaseTrack: Track | null = null;

// 播放意图：每次新起歌（点播／上下首／播完自动推进／停止）都加一。
// 旧的起歌与跳歌循环凭它认出自己已过时，直接退出而不跳歌——2026-10-26
// 四季予你连锁失败的根因：重叠的两次起歌共用同一槽，后一次设地址打断
// 前一次待决的 play()，而前一次的失败又触发跳歌再起新 load，循环打断。
let playIntent = 0;

// ---- 预缓冲起播 ----
// 远程流在 play() 之前先攒一段缓冲：audio 元素刚设 src 就 play()，
// 浏览器会边下边播，网络头几秒抖动就直接反映成开头顿挫。先靠
// preload='auto' 的自然缓冲等到前方缓冲 ≥10 秒（或已缓冲到结尾、
// 或 canplaythrough），起播点就有一段余量垫着。硬超时 5000ms：
// 到点不等了，照常 play()，不许把起播拖成无限等待。本地曲（同源
// 直读、无网络抖动）跳过等待；等待期间 loadId 过时立即放弃，
// 走既有 stale 路径；audio 出 error 也不死等，退出等待交给
// play() 失败路径统一处理（错误细节在那边记）。
const PREBUFFER_TARGET_SECONDS = 10;
const PREBUFFER_TIMEOUT_MS = 5000;
const PREBUFFER_POLL_MS = 100;

async function waitPrebuffer(
    audio: HTMLAudioElement,
    loadId: number,
    isLocal: boolean
): Promise<void> {
    if (isLocal) {
        console.log(`[Playback] 预缓冲 lid=${loadId} 跳过（本地曲）`);
        return;
    }
    const startedAt = Date.now();
    let ahead = 0;
    let reason = '超时照常起播';
    for (;;) {
        if (loadId !== loadCounter) {
            console.log(`[Playback] 预缓冲 lid=${loadId} 放弃（已被新起歌取代）`);
            return;
        }
        if (audio.error) {
            reason = '等待中出错误，交给起播失败路径';
            break;
        }
        try {
            if (audio.buffered.length > 0) {
                // 取包含当前播放点（起播点恒为 0）的那段缓冲算前方量；
                // 没有包含 0 的段时退到最后一段的末端。
                let end = 0;
                for (let i = 0; i < audio.buffered.length; i++) {
                    const rangeEnd = audio.buffered.end(i);
                    if (audio.buffered.start(i) <= audio.currentTime) {
                        end = Math.max(end, rangeEnd);
                    }
                }
                if (end === 0) {
                    end = audio.buffered.end(audio.buffered.length - 1);
                }
                ahead = Math.max(0, end - audio.currentTime);
                const duration = audio.duration;
                if (Number.isFinite(duration) && duration > 0 && end >= duration - 0.5) {
                    reason = '已缓冲到结尾';
                    break;
                }
            }
        } catch {
            // buffered 读取异常不拦起播，按已攒量继续判断。
        }
        if (ahead >= PREBUFFER_TARGET_SECONDS || audio.readyState >= 4) {
            reason = ahead >= PREBUFFER_TARGET_SECONDS ? '攒够目标缓冲' : 'canplaythrough';
            break;
        }
        if (Date.now() - startedAt >= PREBUFFER_TIMEOUT_MS) {
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, PREBUFFER_POLL_MS));
    }
    console.log(
        `[Playback] 预缓冲 lid=${loadId} 前方=${ahead.toFixed(1)}s 用时=${Date.now() - startedAt}ms（${reason}）`
    );
}

// ---- AutoMix 节拍过渡 ----
// 开关开时（默认关，持久化在 automix.ts）只作用于自然播完推进：
// 播放中用 analyser 的低频通量采样估节拍（BeatTracker），当前曲
// 剩余时间进入混合窗（估出节拍的整数倍拍长、钳 4–8 秒；节拍未知
// 固定 6 秒）时提前触发一次推进，推进带 crossfade 把新旧两首叠上；
// 触发前先测当前 RMS，给新槽一个 0.7–1.0 的起始增益目标（响度
// 匹配，走既有 fade 机制，不另起音量体系）。手动 next/prev 不经
// 此路；'ended' 保留作兜底——提前触发没赶上（或估计/推进失败）时
// 原逻辑照走，且靠 automixInFlight + 每曲一次的 fired 标记防双重
// 推进。选哪首仍归推进逻辑（顺序/随机/循环），AutoMix 只管何时
// 触发与怎么混。无 analyser（浏览器降级）时不采样、不触发，
// ended 兜底就是全部。
const beatTracker = new BeatTracker();
let automixTimer: ReturnType<typeof setInterval> | null = null;
let automixFiredLoad = 0;
let automixInFlight = false;
// 下一首起播要用的淡入目标（AutoMix 触发时按 RMS 设，起播成功即消费）。
let pendingFadeTarget = 1;

function stopAutoMixSampler(): void {
    if (automixTimer !== null) {
        clearInterval(automixTimer);
        automixTimer = null;
    }
}

function startAutoMixSampler(loadId: number): void {
    stopAutoMixSampler();
    beatTracker.reset();
    if (!loadAutoMixEnabled() || !analyser) {
        return;
    }
    let freqBuf: Uint8Array<ArrayBuffer> | null = null;
    automixTimer = setInterval(() => {
        if (loadId !== loadCounter || !playing || !activeSlot) {
            stopAutoMixSampler();
            return;
        }
        const currentAnalyser = analyser;
        if (!currentAnalyser) {
            stopAutoMixSampler();
            return;
        }
        if (!freqBuf || freqBuf.length !== currentAnalyser.frequencyBinCount) {
            freqBuf = new Uint8Array(currentAnalyser.frequencyBinCount);
        }
        currentAnalyser.getByteFrequencyData(freqBuf);
        beatTracker.sample(freqBuf);
        // 单曲循环不提前混自己，ended 原路重播。
        if (getRepeatMode() === 'one' || automixFiredLoad === loadId) {
            return;
        }
        const audio = activeSlot.audio;
        const duration = audio.duration;
        if (!Number.isFinite(duration) || duration <= 0) {
            return;
        }
        const remaining = duration - audio.currentTime;
        const estimate = beatTracker.estimate();
        const windowMs = automixWindowMs(estimate);
        if (remaining > 0.5 && remaining * 1000 <= windowMs) {
            automixFiredLoad = loadId;
            stopAutoMixSampler();
            const rms = measureRms(currentAnalyser);
            pendingFadeTarget = automixGainTarget(rms);
            automixInFlight = true;
            console.log(
                `[Playback] AutoMix 触发：剩余=${remaining.toFixed(1)}s 窗=${windowMs}ms ` +
                    `节拍=${estimate ? `${estimate.bpm}BPM` : '未知'} 增益目标=${pendingFadeTarget.toFixed(2)}`
            );
            void advanceAfterEnded({ crossfade: true, automix: true });
        }
    }, AUTOMIX_SAMPLE_MS);
}

// 播放页切 AutoMix 开关时调用：开则对当前在播曲立即起采样，
// 关则停采样（已触发在途的推进不撤）。
export function refreshAutoMix(): void {
    if (loadAutoMixEnabled() && playing && activeSlot && currentTrack) {
        startAutoMixSampler(loadCounter);
    } else {
        stopAutoMixSampler();
    }
}

// 起歌结果：'ok'＝已接管当前槽；'stale'＝取链／播放期间已有更新的起歌，
// 本尝试已过时——调用方不得把它当失败跳歌，也不得动播放状态。
async function startTrack(
    track: Track,
    crossfade: boolean,
    startAtSec?: number
): Promise<'ok' | 'stale'> {
    const loadId = ++loadCounter;
    loadInFlight += 1;
    try {
        return await startTrackInner(track, crossfade, loadId, startAtSec);
    } finally {
        loadInFlight -= 1;
    }
}

async function startTrackInner(
    track: Track,
    crossfade: boolean,
    loadId: number,
    startAtSec?: number
): Promise<'ok' | 'stale'> {
    const oldSlot = activeSlot;
    const resolved = await resolvePlayUrl(track);
    // 取链期间已有更新的起歌：连槽都不碰，直接过时退出。
    if (loadId !== loadCounter) {
        console.log(`[Playback] 起歌已过时 lid=${loadId}（取链期间被新起歌取代）`);
        return 'stale';
    }
    // 槽必须在 await 之后才选：await 之前选的槽是旧 activeSlot 的对面，
    // 重叠的两起歌会算出同一个槽，后一次设地址即打断前一次的 play()。
    const newSlot = otherSlot(activeSlot);
    if (resolved.viaProxy) {
        resolved.url += `&lid=${loadId}`;
    }
    console.log(`[Playback] 起歌 lid=${loadId} 槽=${newSlot === slotA ? 'A' : 'B'} ${track.title}`);
    clearFadeTimers(newSlot);
    ensureSlotGraph(newSlot, resolved.needsGraph);
    const audio = newSlot.audio;
    if (resolved.viaProxy) {
        audio.crossOrigin = 'anonymous';
    } else {
        audio.removeAttribute('crossorigin');
    }
    audio.src = resolved.url;
    setSlotSilent(newSlot);
    // 预缓冲：远程流先攒一段再起播（见 waitPrebuffer）；等完再核一次
    // loadId，过时就按 stale 退出，不抢新 load 的槽。
    await waitPrebuffer(audio, loadId, track.source === 'local');
    if (loadId !== loadCounter) {
        console.log(`[Playback] 起歌已过时 lid=${loadId}（预缓冲期间被新起歌取代）`);
        cleanupStaleSlot(newSlot);
        return 'stale';
    }
    await resumeAudioContext();
    try {
        await audio.play();
    } catch (error) {
        // 被更新的起歌打断：不是真失败，不拉 /last、不跳歌，让新 load 赢。
        if (loadId !== loadCounter) {
            console.log(`[Playback] 起歌已过时 lid=${loadId}（播放被新 load 打断）`);
            return 'stale';
        }
        // 新歌起不来时旧歌不受影响：旧槽还没淡出，状态保持原样。
        console.log(
            `[Playback] audio.play 失败：${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`
        );
        // 代理取流失败时顺手拉代理的 /last 诊断（只含状态/类型/长度，不含地址），
        // 下次看日志就能分流是代理没被打到、上游拒了，还是回包格式问题。
        if (resolved.viaProxy && resolved.proxyPort) {
            try {
                const probe = new AbortController();
                setTimeout(() => probe.abort(), 2000);
                const res = await fetch(`http://127.0.0.1:${resolved.proxyPort}/last`, {
                    signal: probe.signal
                });
                const text = (await res.text()).trim();
                // 只认本 load 的记录行；没有本 load 行时原样记下，供判断
                // 是本 load 没打到代理、还是记录被后续尝试顶掉。
                const matched = text
                    .split('\n')
                    .filter((line) => line.includes(`lid=${loadId}`));
                if (matched.length > 0) {
                    for (const line of matched) {
                        console.log(`[Playback] 代理上次取流：${line}`);
                    }
                } else if (text) {
                    console.log(`[Playback] 代理上次取流：无 lid=${loadId} 记录，原始：${text}`);
                }
            } catch (probeError) {
                // 0.1.33 曾静默吞掉这里，导致 15 次失败零诊断日志：
                // 诊断拉取本身失败也要记错误名与 message，否则分不了流。
                console.log(
                    `[Playback] 代理诊断拉取失败：${probeError instanceof Error ? `${probeError.name} ${probeError.message}` : String(probeError)}`
                );
            }
        }
        throw new Error('播放失败，请换一首试试');
    }
    // play 成功后又被更新的起歌抢先：不接管 activeSlot，让新 load 赢。
    if (loadId !== loadCounter) {
        console.log(`[Playback] 起歌已过时 lid=${loadId}（play 成功后被新起歌取代）`);
        cleanupStaleSlot(newSlot);
        return 'stale';
    }
    // 分段曲：赶在淡入开始前把落点跳到段首；状态时间保持相对量
    //（初值 0，见下方 currentTime 重置），由 timeupdate 按段换算回写。
    // 流不支持跳转时静默从头播，不抛错打断起播。
    const segment = segmentRangeOf(track);
    let resumeSec = 0;
    if (typeof startAtSec === 'number' && startAtSec > 0) {
        // 同曲恢复：跳回断流位置（分段曲入参是相对段首的秒数）。
        try {
            audio.currentTime = segment ? segment.startSec + startAtSec : startAtSec;
            resumeSec = startAtSec;
        } catch {
            // 流不支持跳转时从头播。
        }
    } else if (segment) {
        try {
            audio.currentTime = segment.startSec;
        } catch {
            // 保持原位。
        }
    } else {
        // 长音频单曲进度记忆（借鉴 NeriPlayer）：有记忆位置就续上；
        // 分段曲走上面的显式段首，不进这里。
        const resumeMs = getLongResumeMs(track);
        if (resumeMs !== null) {
            try {
                audio.currentTime = resumeMs / 1000;
                resumeSec = resumeMs / 1000;
                console.log(
                    `[Playback] 长音频续播：${track.title} 从 ${Math.floor(resumeSec)}s 继续`
                );
            } catch {
                // 流不支持跳转时从头播。
            }
        }
    }
    const previousTrack = currentTrack;
    const wasPlaying = playing;
    activeSlot = newSlot;
    currentTrack = track;
    // 新曲接管：上一首的分段推进标记作废（含单曲循环重播同一首，
    // 否则重播到段尾时标记挡住第二次推进）。
    segmentAdvanceFiredFor = null;
    currentSkipKey = null;
    currentSkipIntervals = [];
    if (track.source === 'bilibili') {
        void resolveBiliSkipKey(track).then((key) => {
            if (currentTrack === track) {
                currentSkipKey = key;
                currentSkipIntervals = key ? getSkipIntervals(key) : [];
            }
        });
    }
    playing = true;
    stopped = false;
    lastError = null;
    currentTime = resumeSec;
    currentDuration = track.durationMs ?? 0;
    errorAdvanceCount = 0;
    activeProxyPort = resolved.proxyPort ?? null;
    lastProgressPos = audio.currentTime;
    lastProgressAt = Date.now();
    installReconcileHooks();
    emitTrackChange();
    // AutoMix 的响度增益目标只对紧接着的这一次起播生效，消费即复原。
    const fadeTarget = pendingFadeTarget;
    pendingFadeTarget = 1;
    if (oldSlot && oldSlot !== newSlot) {
        if (crossfade && wasPlaying && previousTrack) {
            // 重叠淡入淡出：旧首 3 秒淡出，新首同时 3 秒淡入。
            fadeOutAndPause(oldSlot, CROSSFADE_MS);
            fadeSlotTo(newSlot, fadeTarget, CROSSFADE_MS);
        } else {
            oldSlot.audio.pause();
            fadeSlotTo(newSlot, fadeTarget, crossfade ? CROSSFADE_MS : FADE_IN_MS);
        }
    } else {
        fadeSlotTo(newSlot, fadeTarget, FADE_IN_MS);
    }
    // 保活：先淡入再起前台服务（服务启动慢/失败不再挡声音），
    // 成败都记日志（startServiceLogged 内部封顶 5 秒）。
    void startServiceLogged(track.title, track.artist);
    if (pendingPause) {
        pendingPause = false;
        console.log('[Playback] 加载期暂停意图生效，接管后立即暂停');
        pause();
        return 'ok';
    }
    // 新曲接管：AutoMix 采样按本 load 重新起（开关关或无图时内部空转退出）。
    startAutoMixSampler(loadId);
    // B站拆歌分段曲：起播后异步匹配网易云同名版本，命中就把封面换成
    // 本歌自己的（段原来顶的是整个视频的合集封面）。队列与 currentTrack
    // 是同一对象引用（playQueue 只浅拷数组），改 track.coverUrl 后发一次
    // track change，队列行/迷你条/播放页随之刷新；回来时已切歌则不碰。
    // 匹配是增值：未命中、命中但无封面都保持原封面不动，绝不换占位图。
    if (isBiliSegmentTrack(track)) {
        void resolveBiliSegmentMatch(track)
            .then((match) => {
                if (!match || !match.coverUrl) {
                    return;
                }
                if (currentTrack !== track || track.coverUrl === match.coverUrl) {
                    return;
                }
                track.coverUrl = match.coverUrl;
                emitTrackChange();
            })
            .catch(() => {
                // 匹配内部已兜错，这里只防万一，不影响播放。
            });
    }
    return 'ok';
}

// 队列内跳过失败曲目：从 startIdx 沿 step 方向逐首试 startTrack，直到播出
// 或走完队尾。成功时把 queueIndex 落到播出那首；全部失败时 queueIndex 不动
// （调用方仍可重试），只返回失败数。淡入淡出语义由 startTrack 内部处理，不变。
// 系统性失败（例如取流全被拒）时连跳整单只刷屏不解决问题：连续失败达上限即停。
const MAX_CONSECUTIVE_SKIPS = 3;
async function tryPlayFrom(
    startIdx: number,
    crossfade: boolean,
    step: 1 | -1
): Promise<{ played: boolean; failed: number; stale: boolean }> {
    // 跳歌循环也认意图：循环期间有新起歌，立即停，不再起新 load
    // （否则旧循环的起歌会用 ++loadCounter 杀掉合法那首的 play）。
    const intent = playIntent;
    let failed = 0;
    for (let i = startIdx; step === 1 ? i < queue.length : i >= 0; i += step) {
        if (intent !== playIntent) {
            return { played: false, failed, stale: true };
        }
        const track = queue[i];
        if (!track) {
            continue;
        }
        try {
            const result = await startTrack(track, crossfade);
            if (result === 'stale') {
                return { played: false, failed, stale: true };
            }
            queueIndex = i;
            recordHistory(i);
            return { played: true, failed, stale: false };
        } catch (error) {
            // 0.1.105：网易云曲目起不来时，先试 B 站兜底（歌名歌手时长评分）；
            // 兜底成功则把队列里这首换成 B 站版继续播，不计入失败跳歌。
            if (track.source === 'netease' && intent === playIntent) {
                // 借鉴 NeriPlayer：先查本地同名文件（严格匹配），
                // 本地没有再走 B 站评分兜底。
                const fallbacks: Track[] = [];
                const localFallback = await findLocalFallback(track);
                if (localFallback) {
                    fallbacks.push(localFallback);
                }
                if (intent === playIntent) {
                    const biliFallback = await findBilibiliFallback(track);
                    if (biliFallback) {
                        fallbacks.push(biliFallback);
                    }
                }
                for (const fallback of fallbacks) {
                    if (intent !== playIntent) {
                        return { played: false, failed, stale: true };
                    }
                    try {
                        const fbResult = await startTrack(fallback, crossfade);
                        if (fbResult === 'stale') {
                            return { played: false, failed, stale: true };
                        }
                        queue[i] = fallback;
                        queueIndex = i;
                        recordHistory(i);
                        return { played: true, failed, stale: false };
                    } catch {
                        // 这一路兜底也失败：继续试下一路，都不行按原路计失败。
                    }
                }
            }
            failed += 1;
            console.log(
                `[Playback] 跳过 ${track.title}：${error instanceof Error ? error.message : '未知原因'}`
            );
            // 登录门：立即停跳，不再连跳整单续门（Claude 第十五轮）。
            if (isYtmGateError(error)) {
                console.log('[Playback] 撞登录门，停止自动跳歌');
                break;
            }
            if (failed >= MAX_CONSECUTIVE_SKIPS) {
                console.log(`[Playback] 连续失败 ${failed} 首，停止自动跳歌`);
                break;
            }
        }
    }
    return { played: false, failed, stale: false };
}

// 随机推进：先从随机起点顺序试（沿用 tryPlayFrom 的失败上限语义），
// 起点之后全失败时再从队首兜底一轮（可能重试起点之后的失败曲，
// 由失败上限封顶，不会整单无限刷）。成功落点由 recordHistory 记栈。
async function tryPlayShuffle(
    crossfade: boolean
): Promise<{ played: boolean; failed: number; stale: boolean }> {
    const start = pickShuffleStart();
    const first = await tryPlayFrom(start, crossfade, 1);
    if (first.played || first.stale || start === 0) {
        return first;
    }
    const wrap = await tryPlayFrom(0, crossfade, 1);
    if (wrap.stale) {
        return wrap;
    }
    return {
        played: wrap.played,
        failed: first.failed + wrap.failed,
        stale: false
    };
}

// 随机「下一首」：先沿历史前进（redo），走完历史才掷随机。
// redo 命中目标时只移游标；因失败落到别的下标时，把落点当新分支压栈。
async function playNextShuffle(
    crossfade: boolean
): Promise<{ played: boolean; failed: number; stale: boolean }> {
    if (historyCursor < playHistory.length - 1) {
        const target = playHistory[historyCursor + 1]!;
        historySuppress = true;
        try {
            const result = await tryPlayFrom(target, crossfade, 1);
            if (result.played) {
                if (queueIndex === target) {
                    historyCursor += 1;
                    persistHistory();
                } else {
                    historySuppress = false;
                    recordHistory(queueIndex);
                }
            }
            return result;
        } finally {
            historySuppress = false;
        }
    }
    return tryPlayShuffle(crossfade);
}

// 随机「上一首」：沿真实历史回退一格。无历史可退时回 null，
// 调用方走既有口径（回开头/队列上一首）。
async function playPrevShuffle(
    crossfade: boolean
): Promise<{ played: boolean; failed: number; stale: boolean } | null> {
    if (historyCursor <= 0) {
        return null;
    }
    const target = playHistory[historyCursor - 1]!;
    historySuppress = true;
    try {
        const result = await tryPlayFrom(target, crossfade, -1);
        if (result.played) {
            if (queueIndex === target) {
                historyCursor -= 1;
                persistHistory();
            } else {
                historySuppress = false;
                recordHistory(queueIndex);
            }
        }
        return result;
    } finally {
        historySuppress = false;
    }
}

// 全部失败时的提示：单首失败保留旧文案，多首才注明跳过了几首。
function skipAllMessage(failed: number): string {
    if (failed > 0) {
        console.log(`[Playback] 队列全部失败：跳过 ${failed} 首`);
    }
    if (failed <= 1) {
        return '播放失败，请换一首试试';
    }
    return `跳过了 ${failed} 首，还是播不了，请换一首试试`;
}

// 自然播完推进。opts.crossfade 由 AutoMix 提前触发时带上（新旧重叠
// 混音）；ended 兜底调用不带 opts、维持旧口径（无重叠、短淡入）。
// automix 标记用于收尾清在途旗与未消费的增益目标，防双重推进。
async function advanceAfterEnded(opts?: { crossfade?: boolean; automix?: boolean }): Promise<void> {
    try {
        await advanceAfterEndedInner(opts);
    } finally {
        if (opts?.automix) {
            automixInFlight = false;
            pendingFadeTarget = 1;
        }
    }
}

async function advanceAfterEndedInner(opts?: { crossfade?: boolean; automix?: boolean }): Promise<void> {
    const mixCrossfade = opts?.crossfade ?? false;
    ++playIntent;
    const mode = getRepeatMode();
    // 单曲循环：重播当前这首（自然播完，无重叠，短淡入）；重播失败直接停，不往后跳。
    if (mode === 'one' && currentTrack) {
        try {
            const result = await startTrack(currentTrack, false);
            if (result === 'stale') {
                return;
            }
            return;
        } catch {
            playing = false;
            stopped = true;
            lastError = '播放失败，请换一首试试';
            emitTrackChange();
            try {
                await stopPlaybackService();
            } catch {
                // 忽略。
            }
            try {
                await stopStreamProxy();
            } catch {
                // 忽略。
            }
            return;
        }
    }
    // 随机模式：与队列位置无关，沿历史 redo 或掷随机；全失败按播完停。
    if (mode === 'shuffle' && queue.length > 0) {
        const shuffleResult = await playNextShuffle(mixCrossfade);
        if (shuffleResult.stale) {
            return;
        }
        if (shuffleResult.played) {
            return;
        }
        playing = false;
        stopped = true;
        lastError = skipAllMessage(shuffleResult.failed);
        emitTrackChange();
        try {
            await stopPlaybackService();
        } catch {
            // 忽略。
        }
        try {
            await stopStreamProxy();
        } catch {
            // 忽略。
        }
        return;
    }
    if (queueIndex >= queue.length - 1) {
        // 列表循环：队尾播完回到队首；队首起全播不了时按播完处理并提示。
        if (mode === 'queue' && queue.length > 0) {
            const result = await tryPlayFrom(0, mixCrossfade, 1);
            if (result.stale) {
                return;
            }
            if (result.played) {
                return;
            }
            lastError = skipAllMessage(result.failed);
        }
        // 队列播完：停前台服务与代理，状态回到未播放。
        playing = false;
        stopped = true;
        emitTrackChange();
        try {
            await stopPlaybackService();
        } catch {
            // 忽略。
        }
        try {
            await stopStreamProxy();
        } catch {
            // 忽略。
        }
        return;
    }
    // ended 兜底：旧首已自然播完，无重叠可言，新首用短淡入；
    // AutoMix 提前触发时带 crossfade，新首与旧首尾巴重叠混音。
    // 中途失败自动往后跳。
    const result = await tryPlayFrom(queueIndex + 1, mixCrossfade, 1);
    if (result.stale) {
        return;
    }
    if (!result.played) {
        // 剩余曲目全播不了：按播完处理，停前台服务与代理。
        playing = false;
        stopped = true;
        lastError = skipAllMessage(result.failed);
        emitTrackChange();
        try {
            await stopPlaybackService();
        } catch {
            // 忽略。
        }
        try {
            await stopStreamProxy();
        } catch {
            // 忽略。
        }
    }
}


// 正在进行的点播键（同队列同起点）：移动端连点两次会同时起两个
// playQueue，两个槽各载同一 URL，表现为一首歌两次探针＋两次取链，
// 第二次取流还可能被上游当重放拒掉。同一键在途时后一次直接忽略。
let inFlightPlayKey: string | null = null;

export async function playQueue(tracks: Track[], startIndex: number): Promise<void> {
    if (tracks.length === 0) {
        throw new Error('歌单是空的，播不了');
    }
    const clamped = Math.min(Math.max(0, startIndex), tracks.length - 1);
    const target = tracks[clamped];
    if (!target) {
        throw new Error('歌单是空的，播不了');
    }
    const playKey = tracks.map((t) => `${t.source}:${t.id}`).join(',') + '@' + clamped;
    if (inFlightPlayKey === playKey) {
        console.log('[Playback] 重复点播已忽略（同队列同起点在途）');
        return;
    }
    inFlightPlayKey = playKey;
    try {
        // 意图加一必须在去重之后：被忽略的重 tap 不能杀掉在途那首。
        ++playIntent;
        // 0.1.125：用户手动点播清 YTM 登录门退避（换节点回来点歌立即重试，
        // 不必等 10 分钟或重启 App）；自动推进不走 playQueue，不受影响。
        clearYtmGateBackoff();
        const crossfade = playing && activeSlot !== null && currentTrack !== null;
        queue = [...tracks];
        queueIndex = clamped;
        // 新队列定版：指纹一致恢复历史栈，不一致清栈（见历史栈注释）。
        setupHistoryForQueue(queue);
        // 从起始下标向前逐首试：中途失败自动往后跳，全部失败才抛错。
        const result = await tryPlayFrom(clamped, crossfade, 1);
        if (result.stale) {
            // 已被更新的起歌取代：静默退出，不抛错、不提示。
            return;
        }
        if (!result.played) {
            throw new Error(skipAllMessage(result.failed));
        }
    } finally {
        if (inFlightPlayKey === playKey) {
            inFlightPlayKey = null;
        }
    }
}

// 原生三段复现实验（开发者区按钮触发）：同一 YTM 直链，不经 WebView
// 与 audio 元素，由代理原生依次取 0-1MiB、0-1MiB、1MiB-2MiB。
// 206/206/206=双载伪影，206/403/x=重放被拒，206/206/403=后续窗口被拒。
export async function runYtmUpstreamExperiment(): Promise<void> {
    if (!lastYtmStream) {
        console.log('[Playback] 上游复现实验：还没有 YTM 取链结果，先播一首 YTM 再试');
        return;
    }
    try {
        const port = await ensureStreamProxy();
        const url = `http://127.0.0.1:${port}/experiment?u=${encodeURIComponent(lastYtmStream.url)}` +
            (lastYtmStream.userAgent ? `&ua=${encodeURIComponent(lastYtmStream.userAgent)}` : '');
        const res = await fetch(url);
        const text = (await res.text()).trim();
        for (const line of text.split('\n')) {
            if (line) {
                console.log(`[Playback] 上游复现实验：${line}`);
            }
        }
    } catch (error) {
        console.log(
            `[Playback] 上游复现实验失败：${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`
        );
    }
}

export async function runNeteaseProbe(): Promise<void> {
    // 0.1.75：优先用最近一次带签名曲，当前曲目只作回落。
    // 之前两次探针都撞上我们的晴天，就是因为当前曲目在失败后循环回了
    // 可播曲，探针根本没探到失败类地址。
    const probeTrack = lastSignedNeteaseTrack
        ?? (currentTrack && currentTrack.source === 'netease' ? currentTrack : null);
    if (!probeTrack) {
        console.log('[Playback] 网易云取流探针：还没有带签名网易云曲目记录，先播一首带签名曲（宝船等）让它失败一次再试');
        return;
    }
    console.log(`[Playback] 网易云探针：曲目=${probeTrack.title}${lastSignedNeteaseTrack ? '（最近一次带签名曲）' : '（当前网易云曲目，无签名记录）'}`);
    try {
        // 探针取新链：不经 audio 播放，令牌在 7 臂里第一次被用的是第 1 臂，
        // 第 7 臂复用同一地址，验的就是重放。
        const source = getSource('netease');
        if (!source) {
            console.log('[Playback] 网易云取流探针：网易云音源尚未接上');
            return;
        }
        const httpsUrl = await source.resolveStream(probeTrack);
        const port = await ensureStreamProxy();
        const url = `http://127.0.0.1:${port}/netease-probe?u=${encodeURIComponent(httpsUrl)}` +
            `&mintUa=${encodeURIComponent(NETEASE_MINT_UA)}`;
        const res = await fetch(url);
        const text = (await res.text()).trim();
        for (const line of text.split('\n')) {
            if (line) {
                console.log(`[Playback] 网易云探针：${line}`);
            }
        }
        // 0.1.76 v1 对比：同一首歌用 eapi v1 再取一次链（Folia 同款
        // /api/song/enhance/player/url/v1，level=exhigh, encodeType=flac），
        // 对 v1 地址也跑同一套探针臂。老接口全 403 时，v1 通就是端点问题，
        // v1 也 403 就不是端点问题。只记码/host/协议/长度/参数名，不记地址。
        try {
            const songId = probeTrack.id.startsWith('netease:')
                ? probeTrack.id.slice('netease:'.length)
                : probeTrack.id;
            const v1 = await eapiRequest('/api/song/enhance/player/url/v1', {
                ids: `[${songId}]`,
                level: 'exhigh',
                encodeType: 'flac'
            });
            let v1Url: string | null = null;
            let v1Code: unknown = null;
            try {
                const parsed = JSON.parse(v1.body) as { code?: unknown; data?: unknown };
                v1Code = parsed.code;
                const first = Array.isArray(parsed.data) ? (parsed.data[0] as { url?: unknown } | undefined) : undefined;
                v1Url = typeof first?.url === 'string' && first.url ? first.url : null;
            } catch {
                console.log(`[Playback] 网易云探针 v1：返回不是 JSON，HTTP=${v1.status}`);
            }
            if (v1Url) {
                const origProtocol = v1Url.startsWith('https:') ? 'https:' : v1Url.startsWith('http:') ? 'http:' : '?';
                const v1Https = v1Url.replace(/^http:/, 'https:');
                try {
                    const parsedUrl = new URL(v1Https);
                    const paramNames = [...new URLSearchParams(parsedUrl.search).keys()].join(',');
                    console.log(
                        `[Playback] 网易云探针 v1：取链码=${v1Code} host=${parsedUrl.hostname} 原协议=${origProtocol} 长度=${v1Https.length} 参数=[${paramNames}]`
                    );
                } catch {
                    console.log(`[Playback] 网易云探针 v1：取链码=${v1Code} 地址解析失败`);
                }
                const v1ProbeUrl = `http://127.0.0.1:${port}/netease-probe?u=${encodeURIComponent(v1Https)}` +
                    `&mintUa=${encodeURIComponent(NETEASE_MINT_UA)}`;
                const v1Res = await fetch(v1ProbeUrl);
                const v1Text = (await v1Res.text()).trim();
                for (const line of v1Text.split('\n')) {
                    if (line) {
                        console.log(`[Playback] 网易云探针 v1：${line}`);
                    }
                }
            } else {
                console.log(`[Playback] 网易云探针 v1：取链码=${v1Code} 无地址，HTTP=${v1.status}`);
            }
        } catch (error) {
            console.log(
                `[Playback] 网易云探针 v1 失败：${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`
            );
        }
    } catch (error) {
        console.log(
            `[Playback] 网易云取流探针失败：${error instanceof Error ? `${error.name} ${error.message}` : String(error)}`
        );
    }
}

export async function next(): Promise<void> {
    if (queue.length === 0 || !currentTrack) {
        return;
    }
    ++playIntent;
    // 随机模式：与队列位置无关，先 redo 再掷随机。
    if (getRepeatMode() === 'shuffle') {
        const shuffleResult = await playNextShuffle(playing);
        if (shuffleResult.stale) {
            return;
        }
        if (!shuffleResult.played) {
            playing = false;
            lastError = skipAllMessage(shuffleResult.failed);
            emitTrackChange();
        }
        return;
    }
    if (queueIndex >= queue.length - 1) {
        // 队尾手动下一首：列表循环回队首，单曲循环重播当前，其它模式不动。
        const mode = getRepeatMode();
        if (mode === 'queue') {
            const result = await tryPlayFrom(0, playing, 1);
            if (result.stale) {
                return;
            }
            if (!result.played) {
                playing = false;
                lastError = skipAllMessage(result.failed);
                emitTrackChange();
            }
            return;
        }
        if (mode === 'one') {
            try {
                const result = await startTrack(currentTrack, playing);
                if (result === 'stale') {
                    return;
                }
            } catch {
                playing = false;
                lastError = '播放失败，请换一首试试';
                emitTrackChange();
            }
            return;
        }
        return;
    }
    const result = await tryPlayFrom(queueIndex + 1, playing, 1);
    if (result.stale) {
        return;
    }
    if (!result.played) {
        // 全部失败：下标不前移（仍可重试），只停播放并提示。
        playing = false;
        stopped = true;
        lastError = skipAllMessage(result.failed);
        emitTrackChange();
    }
}

export async function previous(): Promise<void> {
    if (!activeSlot || !currentTrack) {
        return;
    }
    // 随机模式：先按真实历史回退；无历史可退才落回既有口径。
    if (getRepeatMode() === 'shuffle') {
        ++playIntent;
        const shuffleResult = await playPrevShuffle(playing);
        if (shuffleResult !== null) {
            if (shuffleResult.stale) {
                return;
            }
            if (!shuffleResult.played) {
                playing = false;
                lastError = skipAllMessage(shuffleResult.failed);
                emitTrackChange();
            }
            return;
        }
        // playIntent 已在上面加过，下面既有路径不要重复加：
        if (queueIndex <= 0) {
            activeSlot.audio.currentTime = 0;
            if (!playing) {
                await resume();
            }
            return;
        }
        const fallbackResult = await tryPlayFrom(queueIndex - 1, playing, -1);
        if (fallbackResult.stale) {
            return;
        }
        if (!fallbackResult.played) {
            playing = false;
            lastError = skipAllMessage(fallbackResult.failed);
            emitTrackChange();
        }
        return;
    }
    if (queueIndex <= 0) {
        // 已是第一首：回到开头重播。
        activeSlot.audio.currentTime = 0;
        if (!playing) {
            await resume();
        }
        return;
    }
    ++playIntent;
    const result = await tryPlayFrom(queueIndex - 1, playing, -1);
    if (result.stale) {
        return;
    }
    if (!result.played) {
        // 全部失败：下标不动（仍可重试），只停播放并提示。
        playing = false;
        stopped = true;
        lastError = skipAllMessage(result.failed);
        emitTrackChange();
    }
}

export function pause(): void {
    if (!playing) {
        // 加载期按暂停：记下意图，接管时立即暂停，不再加载完照样起播。
        if (loadInFlight > 0) {
            pendingPause = true;
            console.log('[Playback] 加载期收到暂停，记为待生效意图');
        }
        return;
    }
    if (!activeSlot) {
        return;
    }
    stopAutoMixSampler();
    // 暂停不断前台服务：恢复时不用重起，后台切回也能继续。
    fadeOutAndPause(activeSlot, FADE_OUT_MS);
    playing = false;
    emitTrackChange();
}

// 跳转（0.1.101 歌单架高潮试听用）：只动当前发声槽的 audio.currentTime，
// 进度状态由已有的 timeupdate 回写，不另维护。无正在播的槽、
// 秒数非法或流不支持跳转时静默（保持原位播，不抛错打断试听）。
// 入参一律是相对当前曲的秒数：分段曲先加段首偏移再钳进本段范围，
// 普通曲行为不变。
export function seekTo(seconds: number): void {
    const audio = activeSlot?.audio;
    if (!audio || !Number.isFinite(seconds) || seconds < 0) {
        return;
    }
    const segment = segmentRangeOf(currentTrack);
    const target = segment
        ? Math.min(Math.max(segment.startSec + seconds, segment.startSec), segment.endSec)
        : seconds;
    try {
        audio.currentTime = target;
    } catch {
        // 流不支持跳转时保持原位。
    }
}

// 队尾续推（0.1.101 私人漫游用）：把一批曲目追加到当前队列尾，
// 不动当前播放位置与当前曲；调用方负责去重。
// 0.1.132：去掉「队列为空时不追加」的限制——跨源队列补强后，队列
// 为空时也要能先入队（例如速记簿整组加入队列、歌曲行「加入队列」），
// 入队只攒队列、不自动起播。漫游的队尾续推语义不变：漫游只在已有
// 队列时才续推（调用方自己的队头校验仍在），空队列入队不会让漫游
// 在无队列时误续。
export function appendToQueue(tracks: Track[]): void {
    if (tracks.length === 0) {
        return;
    }
    queue.push(...tracks);
}

// 加入队列末尾（0.1.132）：appendToQueue 的语义别名，供歌曲行／
// 速记簿等「加入队列」入口直接用；队列为空时同样能入队，不起播。
export function addToQueueEnd(tracks: Track[]): void {
    appendToQueue(tracks);
}

// 下一首播放（0.1.132）：把歌插到当前播放位置的下一首，不打断
// 当前播放，也不改 queueIndex 指向（当前曲下标不变，插完它仍指向
// 同一首）。队列为空时没有「下一首」的位置，等同加入队列末尾
// （只入队、不自动起播，等用户点播或点播放键）。
export function playNext(tracks: Track[]): void {
    if (tracks.length === 0) {
        return;
    }
    if (queue.length === 0) {
        queue.push(...tracks);
        return;
    }
    const insertAt = Math.min(queueIndex + 1, queue.length);
    queue.splice(insertAt, 0, ...tracks);
}

export async function resume(): Promise<void> {
    if (!activeSlot || !currentTrack || playing) {
        return;
    }
    // 先清掉暂停时排队的淡出后 pause，避免恢复后被旧计时器误停。
    clearFadeTimers(activeSlot);
    await resumeAudioContext();
    // 代理已停/换端口时旧 src 指向死端口：重新取链续原位置，
    // 不再对旧元素硬 play（0.1.160 前恢复必然失败或无声）。
    if (currentTrack.source !== 'local' && activeProxyPort !== null) {
        try {
            const port = await ensureStreamProxy();
            if (port !== activeProxyPort) {
                console.log(
                    `[Playback] 恢复时代理端口已变 ${activeProxyPort}→${port}，重新取链`
                );
                const ok = await recoverCurrentTrack('resume-proxy-changed');
                if (!ok) {
                    lastError = '播放失败，请换一首试试';
                    emitTrackChange();
                }
                return;
            }
        } catch {
            const ok = await recoverCurrentTrack('resume-proxy-fail');
            if (!ok) {
                lastError = '播放失败，请换一首试试';
                emitTrackChange();
            }
            return;
        }
    }
    try {
        await activeSlot.audio.play();
    } catch {
        const ok = await recoverCurrentTrack('resume-play-fail');
        if (!ok) {
            lastError = '播放失败，请换一首试试';
            emitTrackChange();
        }
        return;
    }
    playing = true;
    stopped = false;
    lastError = null;
    lastProgressPos = activeSlot.audio.currentTime;
    lastProgressAt = Date.now();
    emitTrackChange();
    fadeSlotTo(activeSlot, 1, FADE_RESUME_MS);
    void startServiceLogged(currentTrack.title, currentTrack.artist);
    // 恢复播放后 AutoMix 采样跟着回来（当前曲的 load 不变）。
    startAutoMixSampler(loadCounter);
}

export async function togglePlay(): Promise<void> {
    if (playing) {
        pause();
        return;
    }
    if (currentTrack) {
        await resume();
        return;
    }
    if (queue.length > 0) {
        const target = queue[queueIndex];
        if (target) {
            ++playIntent;
            try {
                const result = await startTrack(target, false);
                if (result === 'stale') {
                    return;
                }
                recordHistory(queueIndex);
            } catch (error) {
                lastError = error instanceof Error ? error.message : '播放失败，请换一首试试';
                emitTrackChange();
            }
        }
    }
}

export async function stop(): Promise<void> {
    // 停止也是新意图：在途的起歌与跳歌循环凭它过时退出，不再起新 load。
    // 同时 bump loadCounter：在途 startTrack 的过时判断只看它，
    // 不 bump 时停止发生在取链期间仍会被起歌接管（0.1.160 修）。
    ++playIntent;
    ++loadCounter;
    pendingPause = false;
    stopAutoMixSampler();
    if (activeSlot) {
        fadeOutAndPause(activeSlot, FADE_OUT_MS);
    }
    playing = false;
    stopped = true;
    // 停后清当前曲：媒体同步据此 clear 系统卡，不再把暂停态服务拉回来。
    currentTrack = null;
    activeProxyPort = null;
    emitTrackChange();
    try {
        await stopPlaybackService();
    } catch {
        // 忽略。
    }
    try {
        await stopStreamProxy();
    } catch {
        // 忽略。
    }
}

export { getCurrentState };
