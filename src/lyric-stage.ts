// 歌词舞台（借鉴 Salam Player 的 SuperDeep 沉浸歌词机制全新写）：
// 只借「主歌平面、副歌立体」「竖卷幕布」「每句一个镜头」这三条
// 舞台机制，Web 层用 CSS 透视与变换重新实现，不搬其原生渲染代码。
// 本模块只放纯计算与开关存取（与 lyric-blur.ts 同分工），DOM 赋值
// 全在 player.ts。
//
// 三个开关全部默认关（只有存过明确的 '1' 才开），关时播放页不挂
// 任何舞台类、不写任何舞台变换，与旧观感零差异。存取键沿用播放页
// 既有风格（zx.player.* 点分小字段）。

import type { ChorusRange } from './lyrics';

const STAGE_CHORUS_KEY = 'zx.player.stageChorus';
const STAGE_CURTAIN_KEY = 'zx.player.stageCurtain';
const STAGE_CAMERA_KEY = 'zx.player.stageCamera';

function loadStageToggle(key: string): boolean {
    try {
        return localStorage.getItem(key) === '1';
    } catch {
        return false;
    }
}

function saveStageToggle(key: string, enabled: boolean): void {
    try {
        localStorage.setItem(key, enabled ? '1' : '0');
    } catch {
        // 存不进只影响下次打开的默认值。
    }
}

export function loadStageChorusEnabled(): boolean {
    return loadStageToggle(STAGE_CHORUS_KEY);
}

export function saveStageChorusEnabled(enabled: boolean): void {
    saveStageToggle(STAGE_CHORUS_KEY, enabled);
}

export function loadStageCurtainEnabled(): boolean {
    return loadStageToggle(STAGE_CURTAIN_KEY);
}

export function saveStageCurtainEnabled(enabled: boolean): void {
    saveStageToggle(STAGE_CURTAIN_KEY, enabled);
}

export function loadStageCameraEnabled(): boolean {
    return loadStageToggle(STAGE_CAMERA_KEY);
}

export function saveStageCameraEnabled(enabled: boolean): void {
    saveStageToggle(STAGE_CAMERA_KEY, enabled);
}

// 当前秒是否落在任一真副歌区间内（区间来自 fetchLyrics 的
// chorusRanges，只有网易云给）。没有区间一律回 false——智能转场
// 绝不估算副歌，无区间的源永远保持平面。
export function isInChorusRange(ranges: readonly ChorusRange[], positionSec: number): boolean {
    if (!Number.isFinite(positionSec) || ranges.length === 0) {
        return false;
    }
    return ranges.some(
        (range) =>
            Number.isFinite(range.startSec) &&
            Number.isFinite(range.endSec) &&
            positionSec >= range.startSec &&
            positionSec < range.endSec
    );
}

// 确定性伪随机（整数哈希）：同一行号永远同值，seek 回来镜头一致，
// 不用 Math.random（每次调用都变会抖）。输出 0..1。
function hash01(seed: number): number {
    let h = Math.imul(seed + 1, 2654435761) >>> 0;
    h ^= h >>> 15;
    h = Math.imul(h, 2246822519) >>> 0;
    h ^= h >>> 13;
    return (h >>> 0) / 4294967296;
}

// 逐行镜头 lite：按行号定缩放 1.00–1.06、旋转 ±1.2°、小幅平移。
// boosted 为真（智能转场开启且正在副歌）时幅度加大到约 1.8 倍。
// 变换挂在歌词盒上（舞台镜头），行间过渡由 CSS 的 600ms 过渡完成。
export function cameraTransformForLine(index: number, boosted: boolean): string {
    if (index < 0) {
        return '';
    }
    const amp = boosted ? 1.8 : 1;
    const scale = 1 + hash01(index * 4 + 1) * 0.06 * amp;
    const rotate = (hash01(index * 4 + 2) * 2 - 1) * 1.2 * amp;
    const tx = (hash01(index * 4 + 3) * 2 - 1) * 6 * amp;
    const ty = (hash01(index * 4 + 4) * 2 - 1) * 4 * amp;
    return `scale(${scale.toFixed(3)}) rotate(${rotate.toFixed(2)}deg) translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px)`;
}

// 单行舞台变换：offset = 行下标 - 焦点行下标（与 lyric-blur.ts 同
// 口径，负=已唱、正=待唱），钳制 ±4，远行不再继续加深。
// - 幕布开：按行距给 rotateY 与 translateZ，行像挂在竖卷幕布上
//   向两侧退开；当前行居中清晰、只轻放大。
// - 副歌立体：按行距给 rotateX 与 translateZ 做景深，当前行放大
//   一档；与幕布同开时两组角度叠加、景深相加。
// 两者都关回空串（清掉内联变换，恢复现状）。
export function stageLineTransform(offset: number, chorus3d: boolean, curtain: boolean): string {
    if (!chorus3d && !curtain) {
        return '';
    }
    const o = Math.max(-4, Math.min(4, offset));
    const depth = Math.abs(o);
    const parts: string[] = [];
    let z = 0;
    if (curtain) {
        parts.push(`rotateY(${(-o * 13).toFixed(1)}deg)`);
        z -= depth * 34;
    }
    if (chorus3d) {
        parts.push(`rotateX(${(o * 4.5).toFixed(1)}deg)`);
        z -= depth * 22;
    }
    if (z !== 0) {
        parts.push(`translateZ(${z}px)`);
    }
    if (o === 0) {
        parts.push(`scale(${chorus3d ? '1.06' : '1.04'})`);
    }
    return parts.join(' ');
}
