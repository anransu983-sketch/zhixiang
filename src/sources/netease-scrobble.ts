// 网易云播放记录同步（听歌打卡）：把在芷湘里真实听过的网易云歌曲
// 同步回网易云账号的「最近播放」与「听歌排行」。
//
// 通道口径（2026-12-04 核实）：旧的 weapi /feedback/weblog 接口
// 仍回 code 200，但网易云已不再统计它上报的播放（听歌数、排行、
// 最近播放都不更新）。现行通道是桌面端走的 clientlog 域名 eapi：
// POST https://clientlog.music.163.com/eapi/feedback/weblog，
// 加密 uri 仍是 /api/feedback/weblog，先发 action=startplay
// （进最近播放），再发 action=play（累计听歌排行计数）。
// 请求身份按桌面端（osx）组 header，与扫码登录的手机端 eapi
// 身份分开；设备标识复用本机稳定值，账号凭证只取当前登录会话
// 里的 MUSIC_U，不另存一份。
//
// 边界：只上报网易云源的歌曲；来源歌单 id 芷湘没有记录，统一
// 按 0 上报（不凑假来源）；失败只记日志，绝不影响播放。

import { httpPost } from '../native/http';
import { eapiEncrypt, getEapiDeviceId } from './netease-eapi';
import { loadSession } from './netease-session';

const CLIENTLOG_URL = 'https://clientlog.music.163.com/eapi/feedback/weblog';
const WEBLOG_URI = '/api/feedback/weblog';
const DESKTOP_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const ENABLED_KEY = 'zx_netease_scrobble_v1';

/** 同步开关：默认开（登录网易云后听歌即同步），关掉后只记本机足迹。 */
export function loadNeteaseScrobbleEnabled(): boolean {
    try {
        return localStorage.getItem(ENABLED_KEY) !== '0';
    } catch {
        return true;
    }
}

export function setNeteaseScrobbleEnabled(enabled: boolean): void {
    try {
        localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
    } catch {
        // 存不下只影响下次打开的默认值，本次会话内开关仍按点击走。
    }
}

/** 从芷湘曲目 id（netease:<数字>）取网易云歌曲 id，取不到回 null。 */
export function parseNeteaseSongId(trackId: string): string | null {
    const match = /^netease:(\d+)$/.exec(trackId);
    if (!match || !match[1] || Number(match[1]) <= 0) {
        return null;
    }
    return match[1];
}

function cookieValue(cookie: string, name: string): string {
    for (const part of cookie.split(';')) {
        const pair = part.trim();
        const eq = pair.indexOf('=');
        if (eq <= 0) {
            continue;
        }
        if (pair.slice(0, eq).trim() === name) {
            return pair.slice(eq + 1).trim();
        }
    }
    return '';
}

function buildDesktopHeader(cookie: string): Record<string, string> | null {
    const musicU = cookieValue(cookie, 'MUSIC_U');
    if (!musicU) {
        return null;
    }
    const now = Date.now();
    const header: Record<string, string> = {
        osver: '15.5',
        deviceId: getEapiDeviceId(),
        os: 'osx',
        appver: '3.1.10.5100',
        versioncode: '140',
        mobilename: '',
        buildver: String(now).slice(0, 10),
        resolution: '1920x1080',
        __csrf: cookieValue(cookie, '__csrf'),
        channel: 'netease',
        requestId: `${now}_${String(Math.floor(Math.random() * 1000)).padStart(4, '0')}`,
        MUSIC_U: musicU
    };
    return header;
}

function formatCookieHeader(header: Record<string, string>): string {
    return Object.entries(header)
        .filter(([, value]) => value !== '')
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join('; ');
}

async function sendLog(
    action: 'startplay' | 'play',
    json: Record<string, unknown>,
    header: Record<string, string>
): Promise<number> {
    const data = {
        logs: JSON.stringify([{ action, json }]),
        e_r: false,
        header
    };
    const params = await eapiEncrypt(WEBLOG_URI, data);
    const response = await httpPost(CLIENTLOG_URL, `params=${encodeURIComponent(params)}`, {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': DESKTOP_UA,
        Cookie: formatCookieHeader(header)
    });
    if (response.status !== 200) {
        return response.status;
    }
    try {
        const parsed = JSON.parse(response.body) as { code?: unknown };
        const code = Number(parsed.code);
        return Number.isFinite(code) ? code : -1;
    } catch {
        return -1;
    }
}

/**
 * 上报一次真实收听：先 startplay 后 play，两条都回 code 200 才算
 * 同步成功。未登录、开关关、id 不合法时直接回 false，不发请求。
 * listenedSeconds 是实际听了多久（秒），由调用方按真实播放时长算。
 */
export async function reportNeteasePlay(songId: string, listenedSeconds: number): Promise<boolean> {
    if (!/^\d+$/.test(songId) || Number(songId) <= 0) {
        return false;
    }
    if (!loadNeteaseScrobbleEnabled()) {
        return false;
    }
    const session = loadSession();
    if (!session) {
        return false;
    }
    const header = buildDesktopHeader(session.cookie);
    if (!header) {
        return false;
    }
    const time = Math.max(0, Math.round(listenedSeconds));
    const base: Record<string, unknown> = {
        id: songId,
        type: 'song',
        mainsite: '1',
        mainsiteWeb: '1',
        content: 'id=0'
    };
    try {
        const startCode = await sendLog('startplay', { ...base }, header);
        const playCode = await sendLog(
            'play',
            {
                ...base,
                download: 0,
                end: 'playend',
                sourceId: '0',
                time,
                wifi: 0,
                source: 'list'
            },
            header
        );
        if (startCode === 200 && playCode === 200) {
            console.log(`[Netease] 播放记录已同步 id=${songId} time=${time}s`);
            return true;
        }
        console.warn(
            `[Netease] 播放记录同步未成功 id=${songId} startplay=${startCode} play=${playCode}`
        );
        return false;
    } catch (error) {
        console.warn(
            `[Netease] 播放记录同步失败 id=${songId}：${error instanceof Error ? error.message : '未知错误'}`
        );
        return false;
    }
}
