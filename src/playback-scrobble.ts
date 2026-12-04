// 网易云播放记录同步的收听判定：只数真实播放时长，听满 30 秒
// 才上报一次（与足迹的计数口径一致）。
//
// 判定方式：订阅 onTrackChange + onTimeUpdate（与足迹同款入口，
// 不改 playback.ts）。一段收听按「曲目 + 队列位置」认：
// - 播放中的墙钟时间累进，暂停不算；暂停跨段累加，同一段收听
//   只上报一次（暂停时已满 30 秒就先报，恢复后不再重复报）。
// - 切歌/换队列位置：上一段结算（满 30 秒且未报过才报）。
// - 自然播完（位置到曲尾后停下）：结算。
// - 单曲循环绕回开头：上一圈结算，开新一段。
// 上报走串行队列：两次上报至少间隔 5 秒、一小时最多 60 次，
// 超出的丢弃只记日志——宁可少报一条，不拿账号去撞风控。
// 开关关着或未登录时不上报，排队中的在发送前再查一次开关。

import { getCurrentState, onTimeUpdate, onTrackChange } from './playback';
import type { PlaybackState } from './playback';
import {
    loadNeteaseScrobbleEnabled,
    parseNeteaseSongId,
    reportNeteasePlay
} from './sources/netease-scrobble';

const REPORT_THRESHOLD_MS = 30_000;
const MIN_REPORT_GAP_MS = 5_000;
const MAX_REPORTS_PER_HOUR = 60;
const HOUR_MS = 60 * 60 * 1000;

interface Listen {
    trackId: string;
    songId: string;
    queueIndex: number;
    accumulatedMs: number;
    segmentStartedAt: number | null;
    lastPositionSec: number;
    reported: boolean;
}

let current: Listen | null = null;
let started = false;

const reportQueue: { songId: string; seconds: number }[] = [];
let reportRunning = false;
let lastReportAt = 0;
let recentReportTimes: number[] = [];

function enqueueReport(songId: string, accumulatedMs: number): void {
    const seconds = Math.round(accumulatedMs / 1000);
    if (seconds <= 0) {
        return;
    }
    reportQueue.push({ songId, seconds });
    void drainReports();
}

async function drainReports(): Promise<void> {
    if (reportRunning) {
        return;
    }
    reportRunning = true;
    try {
        while (reportQueue.length > 0) {
            const item = reportQueue.shift();
            if (!item) {
                break;
            }
            if (!loadNeteaseScrobbleEnabled()) {
                console.log('[Netease] 同步开关已关，排队中的播放记录不上报');
                continue;
            }
            const now = Date.now();
            recentReportTimes = recentReportTimes.filter((time) => now - time < HOUR_MS);
            if (recentReportTimes.length >= MAX_REPORTS_PER_HOUR) {
                console.warn('[Netease] 一小时内上报已达上限，这条播放记录不上报');
                continue;
            }
            const gap = MIN_REPORT_GAP_MS - (now - lastReportAt);
            if (lastReportAt > 0 && gap > 0) {
                await new Promise((resolve) => window.setTimeout(resolve, gap));
            }
            lastReportAt = Date.now();
            recentReportTimes.push(lastReportAt);
            await reportNeteasePlay(item.songId, item.seconds);
        }
    } finally {
        reportRunning = false;
    }
}

function accumulateSegment(): void {
    if (!current || current.segmentStartedAt === null) {
        return;
    }
    current.accumulatedMs += Date.now() - current.segmentStartedAt;
    current.segmentStartedAt = null;
}

function reportIfEligible(): void {
    if (!current || current.reported) {
        return;
    }
    if (current.accumulatedMs >= REPORT_THRESHOLD_MS) {
        current.reported = true;
        enqueueReport(current.songId, current.accumulatedMs);
    }
}

function settleCurrent(): void {
    if (!current) {
        return;
    }
    accumulateSegment();
    reportIfEligible();
    current = null;
}

function startListen(state: PlaybackState): void {
    const track = state.track;
    if (!track || track.source !== 'netease') {
        return;
    }
    const songId = parseNeteaseSongId(track.id);
    if (!songId) {
        return;
    }
    current = {
        trackId: track.id,
        songId,
        queueIndex: state.index,
        accumulatedMs: 0,
        segmentStartedAt: state.playing ? Date.now() : null,
        lastPositionSec: state.currentTime,
        reported: false
    };
}

function syncFromState(state: PlaybackState): void {
    const track = state.track;
    if (current) {
        const sameListen =
            track !== null && track.id === current.trackId && state.index === current.queueIndex;
        if (!sameListen) {
            settleCurrent();
        } else {
            // 单曲循环绕回：上一圈位置在曲尾、这一刻回到开头，
            // 上一圈结算后开新一段（位置大跳回但没到过曲尾是
            // 手动拖动，不算新收听）。
            const durationSec = state.duration > 0 ? state.duration / 1000 : 0;
            const wrapped =
                durationSec > 0 &&
                current.lastPositionSec >= durationSec - 3 &&
                state.currentTime < current.lastPositionSec - 5;
            if (wrapped) {
                settleCurrent();
            }
        }
    }
    if (!current) {
        startListen(state);
        return;
    }
    if (state.playing && current.segmentStartedAt === null) {
        current.segmentStartedAt = Date.now();
    }
    if (!state.playing && current.segmentStartedAt !== null) {
        accumulateSegment();
        const durationSec = state.duration > 0 ? state.duration / 1000 : 0;
        const ended = durationSec > 0 && state.currentTime >= durationSec - 2;
        if (ended) {
            settleCurrent();
            return;
        }
        // 暂停：满 30 秒就先上报，恢复后同一段不再重复报。
        reportIfEligible();
    }
    current.lastPositionSec = state.currentTime;
}

export function initNeteaseScrobbleTracker(): void {
    if (started) {
        return;
    }
    started = true;
    onTrackChange((state) => {
        syncFromState(state);
    });
    onTimeUpdate((state) => {
        syncFromState(state);
    });
    // 启动时若已在播（恢复播放），从当前状态开一段。
    syncFromState(getCurrentState());
}
