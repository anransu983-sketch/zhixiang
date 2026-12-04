// 首页组装：按音源注册表渲染各音源的浏览区，尚未实现的块留在清单里。
// 本文件只做组装与界面接线，不放音源与播放逻辑。

import { addToQueueEnd, getCurrentState, next, onTimeUpdate, onTrackChange, playNext, playQueue, previous, runNeteaseProbe, runYtmUpstreamExperiment, seekTo, togglePlay } from './playback';
import { getPlaySessions } from './playback-history';
import { initResumeTracking, loadResume } from './resume';
import { openPlayerPage } from './player';
import { pushBackHandler } from './back-stack';
import { openFootprintPage } from './footprint';
import type { PlaybackState } from './playback';
import {
    POSTER_SECTIONS,
    POSTER_TTL_MS,
    friendlyPosterError,
    invalidatePosterCache,
    isPosterCacheExpired,
    posterFallbackBackground,
    posterHue
, loadPersistedPosters } from './posters';
import type { PosterSectionDefinition } from './posters';
import { destroyShelfLayer, renderShelfLayer } from './shelf';
import { clearLogs, copyPlainText, getLogEntries, getLogModules, getLogText, subscribeLogs, type LogEntry } from './logger';
import {
    applyPerfMode,
    applyTheme,
    clearCustomAccent,
    loadAccent,
    loadCustomAccent,
    loadPerfMode,
    loadThemeId,
    saveCustomAccent,
    THEMES,
} from './appearance';
import { loadVisualToggles, saveVisualToggles } from './visuals';
import navLocalIcon from './assets/nav/local.png';
import navNeteaseIcon from './assets/nav/netease.png';
import navYtmIcon from './assets/nav/ytm.png';
import navBilibiliIcon from './assets/nav/bilibili.png';
import navMeIcon from './assets/nav/me.png';
import { nearestTraditionalColor } from './traditional-colors';
import { SOURCES } from './sources/index';
import { BILI_CHART_ZONES, fetchBilibiliChart, fetchBilibiliChapters, fetchBilibiliPlaylistVideos, fetchBilibiliTopCommentSegments, fetchBilibiliVideoDurationSec, fetchBilibiliViewInfo, mergeBiliSegmentSources, parseBiliDescSegments } from './sources/bilibili';
import type { BiliChartZone } from './sources/bilibili';
import { checkAllFilesAccess, getLocalCoverDataUrl, getLocalCoverFromNetease, getLocalNotice, getLocalSidecarCoverDataUrl, localSource, requestAllFilesAccess, rescanLocalLibrary, saveFileToDownloads } from './sources/local';
import { addMyImportIds, loadMyImportIds, removeMyImportId } from './my-imports';
import { biliQrImageUrl, checkBiliQr, clearBiliSession, fetchBiliDailyTracks, fetchBiliFavFolders, fetchBiliFavTracks, fetchBiliQrKey, loadBiliSession, validateBiliSession, type BiliFavFolder } from './sources/bilibili-session';
import { addTrackToPlaylist, createPlaylist, deletePlaylist, loadPlaylists, removeTrackFromPlaylist, renamePlaylist, savePlaylistOrder, trackKey } from './playlists';
import { applyPlaylistImport, exportPlaylistsToDownloads, parsePlaylistExportFile, playlistSourceLabel, type PlaylistImportPreview } from './playlist-export';
import { addToStash, clearStash, groupStashBySource, isInStash, loadStash, removeFromStash, sourceLabel } from './stash';
import { loadSearchHistory, recordSearchHistory } from './search-history';
import { checkForUpdate, type UpdateCheckResult } from './update';
import { downloadUpdateApk, installUpdateApk, openInstallPermissionSettings } from './native/update-plugin';
import { runBatchWriteback } from './batch-writeback';
import { applyLyricsBackup, exportLyricsBackup, readLyricsBackupFile } from './lyrics-backup';
import type { ManualLyricsEntry } from './lyrics-backup';
import { hasManualLyricsKey } from './manual-lyrics';
import {
    ROAM_SCENE_NAMES,
    endRoaming,
    getRoamState,
    onRoamChange,
    startRoaming
} from './roaming';
import type { RoamScene } from './roaming';
import { fetchNeteaseDailySongs, fetchNeteasePlaylistTracks } from './sources/netease';
import { tryRecognizeLink } from './link-recognize';
import { initOfflineTracking, isOffline, onOfflineChange } from './offline';
import { loadPlaylistCache, savePlaylistCache } from './playlist-cache';
import { fetchNeteaseListeningRank, type NeteaseRankRange } from './sources/netease-rank';
import { loadNeteaseScrobbleEnabled, setNeteaseScrobbleEnabled } from './sources/netease-scrobble';
import { fetchYtmDailyTracks, probeYtmHome } from './sources/ytm';
import {
    checkQr,
    clearSession as clearNeteaseSession,
    fetchQrKey,
    loadSession as loadNeteaseSession,
    qrContentUrl,
    qrImageUrl,
    saveSession as saveNeteaseSession,
    validateStoredSession,
    type NeteaseSession
} from './sources/netease-session';
import { buildEapiCookieHeader, shortHash } from './sources/netease-eapi';
import { httpGet, httpPost } from './native/http';
import { openExternalUrl } from './native/external-open';
import { APP_VERSION } from './version';
import {
    clearYtmSession,
    loadYtmSession,
    signInYtm
} from './sources/ytm-session';
import type { AudioSource, Poster, Track } from './types';

// 第 8 块已接上：歌词动态壁纸与四项视觉都在播放页里，清单不再列它。

function formatDuration(durationMs?: number): string {
    if (!durationMs || durationMs <= 0) {
        return '';
    }
    const totalSeconds = Math.floor(durationMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function friendlyPlayError(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    if (/[\u4e00-\u9fff]/.test(message)) {
        return message;
    }
    return '播放失败，请确认文件仍在且已授予读取音频文件的权限。';
}

function friendlySearchError(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    if (/[\u4e00-\u9fff]/.test(message)) {
        return message;
    }
    return '搜索失败，请稍后重试。';
}

// 扫码轮询失败时把原因浓缩成一小段，贴在“正在重试”后面，下次截图就能定位。
function qrFailureReason(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    const http = /HTTP (\d+)/.exec(message);
    if (http) {
        return `HTTP ${http[1]}`;
    }
    if (message.includes('超时')) {
        return '请求超时';
    }
    if (message.includes('网络')) {
        return '网络异常';
    }
    if (message.includes('返回异常')) {
        return '返回异常';
    }
    const code = /code (\d+)/.exec(message);
    if (code) {
        return `状态码 ${code[1]}`;
    }
    return '未知原因';
}

// 首页 Tab 化（0.1.42）：底部四 Tab（本地／网易云／YTM／我的），一次只看一个源，
// 不再把所有模块沿长页摊开。每页懒挂载（首次进 Tab 时才建 DOM、才发海报与搜索请求），
// DOM 常驻、按 Tab 存 window.scrollY 恢复；上次 Tab 存在 localStorage。
// 迷你播放条全局常驻，不跟 Tab 走，位置在 Tab 栏上方（CSS 里算）。

type HomeTabId = 'local' | 'netease' | 'ytm' | 'bilibili' | 'me';

interface TabPage {
    page: HTMLElement;
}

export function renderHome(): HTMLElement {
    // 0.1.115 断点续听：启动即开始记队列与位置，只订阅一次。
    initResumeTracking();
    // 脱机模式（借鉴 NeriPlayer）：顶部一行小提示，远程区停发请求。
    initOfflineTracking();
    const section = document.createElement('section');
    section.className = 'home';
    const offlineBanner = document.createElement('div');
    offlineBanner.className = 'offline-banner';
    offlineBanner.textContent = '脱机中 · 本地歌、歌单与足迹仍可使用';
    offlineBanner.hidden = !isOffline();
    section.appendChild(offlineBanner);
    onOfflineChange((offlineNow) => {
        offlineBanner.hidden = !offlineNow;
    });

    // 花里胡哨的节流阀：减动效或低内存机器（deviceMemory<=4）直接进 lite，
    // CSS 里把光环/闪光/呼吸/入场动画一律关掉，只留静态辉光与渐变。
    const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (
        window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
        (deviceMemory !== undefined && deviceMemory <= 4)
    ) {
        document.documentElement.dataset.fx = 'lite';
    }

    // 涟漪：一次委托，点哪个按钮就把点击坐标写进该按钮的 --x/--y，
    // CSS 里 ::after 的径向渐变从该点晕开；海报卡与架子卡不走这套
    // （它们有自己的闪光/按压），免得两个 ::after 打架。
    document.addEventListener('pointerdown', (event) => {
        const target = event.target as HTMLElement | null;
        const button = target?.closest?.('button');
        if (!button) {
            return;
        }
        const rect = button.getBoundingClientRect();
        button.style.setProperty('--x', `${event.clientX - rect.left}px`);
        button.style.setProperty('--y', `${event.clientY - rect.top}px`);
    });

    const pagesWrap = document.createElement('div');
    pagesWrap.className = 'tab-pages';
    section.appendChild(pagesWrap);

    // 迷你播放条（0.1.44 单坞设计）：60px 一行，封面＋两行标题＋幽灵上一首／
    // 粉色播放圆＋幽灵下一首，顶部一条 2px 进度线（onTimeUpdate 驱动）；
    // 点标题区打开播放页，不再另放“打开播放页”按钮。空闲时 48px，只留文字＋禁用播放圆。
    const bar = document.createElement('div');
    bar.className = 'now-playing-bar';

    const progress = document.createElement('div');
    progress.className = 'np-progress';
    const progressFill = document.createElement('div');
    progressFill.className = 'np-progress-fill';
    progress.appendChild(progressFill);
    bar.appendChild(progress);

    const cover = document.createElement('img');
    cover.className = 'np-cover';
    cover.alt = '';
    // 0.1.106：B 站图床（hdslb）见非 B 站 Referer 直接 403，App 页源是
    // https://localhost，封面全灭；不带 Referer 则 200，故全部封面图禁 Referer。
    cover.referrerPolicy = 'no-referrer';
    cover.onerror = () => {
        cover.hidden = true;
        coverPlaceholder.hidden = false;
    };
    bar.appendChild(cover);
    const coverPlaceholder = document.createElement('span');
    coverPlaceholder.className = 'np-cover-placeholder';
    coverPlaceholder.textContent = '♪';
    bar.appendChild(coverPlaceholder);

    // 0.1.79 本地迷你条封面：content:// 不能直接塞 <img>（WebView 渲染不了），
    // 播放页同款按专辑 id 调原生转 data URL，取到后缓存复用，取不到仍占位。
    const miniLocalCoverCache = new Map<string, string>();
    let miniCoverTrackId: string | null = null;

    const info = document.createElement('button');
    info.type = 'button';
    info.className = 'np-info';
    const infoTitle = document.createElement('div');
    infoTitle.className = 'np-title';
    infoTitle.textContent = '还没播放任何歌曲。';
    // 副标题同时是播放消息的落点：播歌失败时这里显示原因，下次切歌即恢复歌手名。
    const status = document.createElement('div');
    status.className = 'np-artist';
    info.append(infoTitle, status);
    // 0.1.115 长按迷你条唤出队列唱片架（Mineradio 右键架子的手机版）：
    // 按住 600ms 且不滑动即开架子，随后的 click 要吞掉，免得又打开播放页。
    let longPressTimer: number | null = null;
    let longPressFired = false;
    let miniSwipeFired = false;
    info.addEventListener('pointerdown', (event) => {
        longPressFired = false;
        const startX = event.clientX;
        const startY = event.clientY;
        const cancel = (): void => {
            if (longPressTimer !== null) {
                window.clearTimeout(longPressTimer);
                longPressTimer = null;
            }
            info.removeEventListener('pointerup', cancel);
            info.removeEventListener('pointercancel', cancel);
            info.removeEventListener('pointermove', move);
        };
        const move = (moveEvent: PointerEvent): void => {
            if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 12) {
                cancel();
            }
        };
        longPressTimer = window.setTimeout(() => {
            longPressFired = true;
            cancel();
            openQueueShelf();
        }, 600);
        info.addEventListener('pointerup', cancel);
        info.addEventListener('pointercancel', cancel);
        info.addEventListener('pointermove', move);
    });
    info.addEventListener('click', () => {
        if (longPressFired) {
            longPressFired = false;
            return;
        }
        if (miniSwipeFired) {
            miniSwipeFired = false;
            return;
        }
        openPlayerPage();
    });
    bar.appendChild(info);

    const prevButton = document.createElement('button');
    prevButton.type = 'button';
    prevButton.className = 'np-btn';
    prevButton.textContent = '◀';
    prevButton.addEventListener('click', () => {
        void previous();
    });
    bar.appendChild(prevButton);

    const playPauseButton = document.createElement('button');
    playPauseButton.type = 'button';
    playPauseButton.className = 'np-btn np-play';
    playPauseButton.textContent = '▶';
    playPauseButton.addEventListener('click', () => {
        // 播放圆一击光圈：box-shadow 扩散 450ms，不用伪元素（涟漪已占 ::after）。
        playPauseButton.classList.remove('burst');
        void playPauseButton.offsetWidth;
        playPauseButton.classList.add('burst');
        window.setTimeout(() => {
            playPauseButton.classList.remove('burst');
        }, 450);
        void togglePlay();
    });
    bar.appendChild(playPauseButton);

    const nextButton = document.createElement('button');
    nextButton.type = 'button';
    nextButton.className = 'np-btn';
    nextButton.textContent = '▶';
    nextButton.addEventListener('click', () => {
        void next();
    });
    bar.appendChild(nextButton);
    section.appendChild(bar);
    // 迷你条横滑切歌（借鉴 NeriPlayer）：左滑下一首、右滑上一首，
    // 阈值 50px 且横向占优才触发；滑动开始即取消长按计时（长按的
    // pointermove 超过 12px 已取消），滑完吞掉随后的 click。
    let swipeStartX = 0;
    let swipeStartY = 0;
    let swipeTracking = false;
    bar.addEventListener('pointerdown', (event) => {
        if ((event.target as HTMLElement).closest('.np-btn')) {
            swipeTracking = false;
            return;
        }
        swipeTracking = true;
        swipeStartX = event.clientX;
        swipeStartY = event.clientY;
    });
    bar.addEventListener('pointerup', (event) => {
        if (!swipeTracking) {
            return;
        }
        swipeTracking = false;
        const dx = event.clientX - swipeStartX;
        const dy = event.clientY - swipeStartY;
        if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
            miniSwipeFired = true;
            if (dx < 0) {
                void next();
            } else {
                void previous();
            }
        }
    });
    bar.addEventListener('pointercancel', () => {
        swipeTracking = false;
    });

    const updateProgress = (state: PlaybackState): void => {
        // duration 是毫秒（audio.duration 秒 ×1000 或 durationMs），currentTime 是秒。
        const totalSeconds = state.duration > 0 ? state.duration / 1000 : 0;
        const percent = totalSeconds > 0 ? Math.min(100, (state.currentTime / totalSeconds) * 100) : 0;
        progressFill.style.width = `${percent}%`;
    };

    const refreshBar = (state: PlaybackState): void => {
        // 暂停态挂 body 上：均衡器、坞辉光呼吸等动画靠它停，不用各处再订阅。
        document.body.classList.toggle('is-paused', !state.playing);
        // 0.1.85：胶囊导航播放辉光——有曲目且播放中才亮脉动。
        document.querySelector('.tab-bar')?.classList.toggle(
            'is-playing',
            Boolean(state.track && state.playing)
        );
        if (state.track) {
            infoTitle.textContent = state.track.title;
            status.textContent = state.error ?? state.track.artist;
            // 坞辉光跟当前曲目走：id 哈希取色相，与海报占位同一口径。
            bar.style.setProperty('--hue', String(posterHue(state.track.id)));
            if (state.track.coverUrl) {
                const coverUrl = state.track.coverUrl;
                if (coverUrl.startsWith('content://')) {
                    miniCoverTrackId = state.track.id;
                    const cached = miniLocalCoverCache.get(state.track.id);
                    if (cached) {
                        cover.src = cached;
                        cover.hidden = false;
                        coverPlaceholder.hidden = true;
                    } else {
                        cover.hidden = true;
                        coverPlaceholder.hidden = false;
                        const last = coverUrl.split('/').pop() ?? '';
                        const albumId = Number(last);
                        if (Number.isInteger(albumId) && albumId > 0) {
                            // 0.1.106：sidecar 同名图优先；没有再走原有链
                            //（MediaStore 专辑图 → 网易云补源），原有体不动。
                            void getLocalSidecarCoverDataUrl(state.track)
                                .then((sidecar) => sidecar ?? getLocalCoverDataUrl(albumId))
                                .then((dataUrl) => {
                                if (miniCoverTrackId !== state.track?.id) {
                                    return;
                                }
                                if (!dataUrl) {
                                    // 0.1.85：MediaStore 无图时走网易云搜索匹配补封面。
                                    const track = state.track;
                                    if (!track) {
                                        return;
                                    }
                                    void getLocalCoverFromNetease(track).then((coverUrl) => {
                                        if (!coverUrl || miniCoverTrackId !== state.track?.id) {
                                            return;
                                        }
                                        miniLocalCoverCache.set(track.id, coverUrl);
                                        cover.src = coverUrl;
                                        cover.hidden = false;
                                        coverPlaceholder.hidden = true;
                                    });
                                    return;
                                }
                                miniLocalCoverCache.set(state.track.id, dataUrl);
                                cover.src = dataUrl;
                                cover.hidden = false;
                                coverPlaceholder.hidden = true;
                            });
                        }
                    }
                } else {
                    cover.src = coverUrl;
                    cover.hidden = false;
                    coverPlaceholder.hidden = true;
                }
            } else {
                cover.hidden = true;
                coverPlaceholder.hidden = false;
            }
            playPauseButton.textContent = state.playing ? '❚❚' : '▶';
            playPauseButton.disabled = false;
            bar.classList.remove('is-idle');
        } else {
            infoTitle.textContent = '还没播放任何歌曲。';
            status.textContent = state.error ?? '';
            cover.hidden = true;
            coverPlaceholder.hidden = false;
            playPauseButton.textContent = '▶';
            playPauseButton.disabled = true;
            bar.classList.add('is-idle');
        }
        updateProgress(state);
    };
    onTrackChange(refreshBar);
    onTimeUpdate(updateProgress);
    refreshBar(getCurrentState());

    // ---- 底部四 Tab 脚手架 ----
    const pages = new Map<HomeTabId, TabPage>();
    const scrollTops = new Map<HomeTabId, number>();
    const tabButtons = new Map<HomeTabId, HTMLButtonElement>();
    let currentTab: HomeTabId = 'local';

    // 0.1.163 统一搜索推荐块：全 App 只有一个，放在源页上方；顶部
    // 歌源签选源（与底部 Tab 同步），块内无查询显示该源每日推荐、
    // 有查询显示搜索结果。各源页自带的搜索推荐已删除。
    const unifiedBlock = document.createElement('div');
    unifiedBlock.className = 'unified-search';
    const unifiedChips = document.createElement('div');
    unifiedChips.className = 'unified-chips';
    unifiedBlock.appendChild(unifiedChips);
    const unifiedBody = document.createElement('div');
    unifiedBody.className = 'unified-body';
    unifiedBlock.appendChild(unifiedBody);
    section.insertBefore(unifiedBlock, pagesWrap);

    const unifiedChipButtons = new Map<HomeTabId, HTMLButtonElement>();
    const unifiedSections = new Map<HomeTabId, { block: HTMLElement; search: HTMLInputElement }>();
    const SOURCE_TABS: Array<{ id: HomeTabId; label: string }> = [
        { id: 'local', label: '本地' },
        { id: 'netease', label: '网易云' },
        { id: 'ytm', label: 'YTM' },
        { id: 'bilibili', label: 'B站' }
    ];
    for (const def of SOURCE_TABS) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'unified-chip';
        chip.textContent = def.label;
        chip.addEventListener('click', () => {
            switchTab(def.id);
        });
        unifiedChipButtons.set(def.id, chip);
        unifiedChips.appendChild(chip);
    }

    function dailyConfigFor(tabId: HomeTabId): DailyConfig | undefined {
        if (tabId === 'netease') {
            return {
                title: '今日乐荐',
                sub: '根据你的听歌口味，每日更新',
                fetchTracks: fetchNeteaseDailySongs,
                isLoggedIn: () => loadNeteaseSession() !== null,
                loginNotice: '登录网易云后可看今日乐荐'
            };
        }
        if (tabId === 'ytm') {
            return {
                title: '今日星荐',
                sub: '根据你的 YTM 收听，每日更新',
                fetchTracks: fetchYtmDailyTracks,
                isLoggedIn: () => loadYtmSession() !== null,
                loginNotice: '登录 YouTube Music 后可看今日星荐'
            };
        }
        if (tabId === 'bilibili') {
            return {
                title: '每日推荐',
                sub: '根据你的收藏与音乐榜单，每日更新',
                fetchTracks: fetchBiliDailyTracks,
                isLoggedIn: () => true,
                loginNotice: ''
            };
        }
        return undefined;
    }

    function ensureUnifiedSection(tabId: HomeTabId): void {
        if (unifiedSections.has(tabId)) {
            return;
        }
        const source = SOURCES.find((item) => item.id === tabId);
        if (!source) {
            return;
        }
        const created = renderSourceSection(source, status, (query) => {
            // 有查询时对应源页海报区收成细条，结果接管页面。
            pages.get(tabId)?.page.classList.toggle('has-query', query.trim().length > 0);
        }, dailyConfigFor(tabId));
        unifiedBody.appendChild(created.block);
        unifiedSections.set(tabId, created);
    }

    function updateUnified(tabId: HomeTabId): void {
        unifiedBlock.hidden = tabId === 'me';
        if (tabId === 'me') {
            return;
        }
        ensureUnifiedSection(tabId);
        for (const [id, chip] of unifiedChipButtons) {
            chip.classList.toggle('is-active', id === tabId);
        }
        for (const [id, created] of unifiedSections) {
            created.block.hidden = id !== tabId;
        }
    }

    function mountPage(tabId: HomeTabId): TabPage {
        if (tabId === 'me') {
            const page = document.createElement('div');
            page.className = 'tab-page';
            const heading = document.createElement('h2');
            heading.textContent = '我的';
            page.appendChild(heading);
            page.appendChild(renderLoginArea());
            page.appendChild(renderResumeSection());
            // 0.1.135 布局改版：原来 14 个模块在主页一条长滚到底，用户说
            // 滑得累。主页只留听歌钥匙＋继续播放＋六块瓷砖，其余模块按组
            // 搬进子页（openMineSubPage，内容按组缓存复用），主页一屏看完。
            page.appendChild(renderMineTileGrid());
            // 应用更新静默自查（0.1.133 起的行为不变）：进我的页本会话
            // 只查一次，结果走模块级共享状态——瓷砖副标题与更新子页
            // 读同一份，点进子页直接是查好的状态。
            triggerUpdateAutoCheck();
            const record: TabPage = { page };
            pages.set(tabId, record);
            pagesWrap.appendChild(page);
            return record;
        }
        const source = SOURCES.find((item) => item.id === tabId);
        const definition = POSTER_SECTIONS.find((item) => item.key === tabId);
        if (!source) {
            throw new Error(`未知 Tab：${tabId}`);
        }
        // 0.1.163：源页只剩所选源的榜单与专属区，页头标题去掉——
        // 统一推荐页顶部的歌源签已经标明当前源，不再各源一页头。
        const page = document.createElement('div');
        page.className = 'tab-page';

        if (definition) {
            page.appendChild(renderPosterModule(definition));
        }

        if (tabId === 'local') {
            page.appendChild(renderMyImportsSection());
            page.appendChild(renderWritebackSection());
        }

        if (tabId === 'bilibili') {
            // 0.1.113：登录框搬去听歌钥匙，B站页只剩发现区＋收藏夹区。
            page.appendChild(renderBilibiliDiscoverySection(status));
            page.appendChild(renderBiliPlaylistSection(status));
            page.appendChild(renderBiliFavSection());
        }

        // 0.1.163：每个源页不再自带搜索推荐，统一搜索推荐块在页外
        // （见 unifiedBlock），源页只留海报与本源专属区。
        const record: TabPage = { page };
        pages.set(tabId, record);
        pagesWrap.appendChild(page);
        return record;
    }

    function switchTab(tabId: HomeTabId): void {
        scrollTops.set(currentTab, window.scrollY);
        currentTab = tabId;
        localStorage.setItem('zx_home_tab_v1', tabId);
        let record = pages.get(tabId);
        if (!record) {
            record = mountPage(tabId);
        }
        for (const [id, other] of pages) {
            other.page.hidden = id !== tabId;
        }
        for (const [id, button] of tabButtons) {
            button.classList.toggle('is-active', id === tabId);
        }
        updateUnified(tabId);
        // 0.1.113：听歌钥匙里 B站登录／退出后，切回 B站页时刷一次收藏夹区。
        if (tabId === 'bilibili' && biliSessionDirty && biliFavRefresh) {
            biliSessionDirty = false;
            biliFavRefresh();
        }
        // 0.1.146：切到某页时复查该页海报／榜单是否已过期，过期才静默
        // 重拉（回调自己查时间戳），没过期什么都不做。
        const rechecks = tabRecheckCallbacks.get(tabId);
        if (rechecks) {
            for (const recheck of rechecks) {
                recheck();
            }
        }
        // 滑动指示条：按激活按钮实测位置走，不用 25% 估算（padding/gap 会偏）。
        const activeButton = tabButtons.get(tabId);
        if (activeButton && tabIndicator) {
            tabIndicator.style.width = `${activeButton.offsetWidth}px`;
            tabIndicator.style.transform = `translateX(${activeButton.offsetLeft}px)`;
        }
        window.scrollTo(0, scrollTops.get(tabId) ?? 0);
        // 切页后海报开关滑块也要重定位（页刚挂上时量不到宽）。
        requestAnimationFrame(() => {
            positionPosterThumbs();
        });
    }

    window.addEventListener('resize', () => {
        positionPosterThumbs();
    });

    const tabBar = document.createElement('nav');
    tabBar.className = 'tab-bar';
    const tabIndicator = document.createElement('div');
    tabIndicator.className = 'tab-indicator';
    tabBar.appendChild(tabIndicator);
    const TAB_DEFS: Array<{ id: HomeTabId; label: string; icon: string }> = [
        { id: 'local', label: '本地', icon: navLocalIcon },
        { id: 'netease', label: '网易云', icon: navNeteaseIcon },
        { id: 'ytm', label: 'YTM', icon: navYtmIcon },
        { id: 'bilibili', label: 'B站', icon: navBilibiliIcon },
        { id: 'me', label: '我的', icon: navMeIcon }
    ];
    for (const def of TAB_DEFS) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tab-btn';
        const icon = document.createElement('img');
        icon.className = 'tab-icon';
        icon.src = def.icon;
        icon.alt = '';
        icon.setAttribute('aria-hidden', 'true');
        button.appendChild(icon);
        const label = document.createElement('span');
        label.className = 'tab-label';
        label.textContent = def.label;
        button.appendChild(label);
        button.addEventListener('click', () => {
            // 0.1.85：胶囊导航点按轻震，不支持的设备静默跳过。
            try {
                navigator.vibrate?.(10);
            } catch {
                // 忽略震动不可用。
            }
            if (def.id === currentTab) {
                // 再点当前 Tab：回顶并聚焦搜索框（我的页没有搜索框，只回顶）。
                window.scrollTo({ top: 0, behavior: 'smooth' });
                unifiedSections.get(def.id)?.search.focus();
                return;
            }
            switchTab(def.id);
        });
        tabButtons.set(def.id, button);
        tabBar.appendChild(button);
    }
    section.appendChild(tabBar);

    // 初始 Tab：上次停留的页，没有则本地页；只挂载这一页，其余首次进入时再挂。
    const storedTab = localStorage.getItem('zx_home_tab_v1');
    const initialTab: HomeTabId =
        storedTab === 'netease' || storedTab === 'ytm' || storedTab === 'bilibili' || storedTab === 'me'
            ? storedTab
            : 'local';
    switchTab(initialTab);

    return section;
}

// 开发者区（首页最底部）：对齐 Folia 开发者页的控制台——CONSOLE 计数、
// COPY/CLEAR、搜索框、LEVEL 与 MODULE 过滤、时间戳＋模块标签的行。出问题
// 不用截图，筛好后点 COPY 直接发我。日志只存本机内存，重启后清空；
// 各音源失败提示本就不含凭证，复制出去也是安全的。
const EAPI_UA = 'NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)';

// 回显测试：把 eapi 的原样请求头经桥发到 httpbin.org/headers，看服务端
// 实际收到什么。测两次：第一次看原样头是否完整出网；第二次先让服务端
// 种一个 cookie（模拟 eapi 首响应下发 Set-Cookie），再看头是否被全局
// CookieHandler 覆盖。只记指纹与是否一致，不记 Cookie 原始值。
async function runEchoTest(button: HTMLButtonElement): Promise<void> {
    button.textContent = '回显中…';
    button.disabled = true;
    try {
        const checkEcho = (label: string, sent: string, body: string): void => {
            let echoedCookie = '';
            let echoedUa = '';
            try {
                const parsed = JSON.parse(body) as { headers?: Record<string, unknown> };
                const headers = parsed.headers ?? {};
                for (const [name, value] of Object.entries(headers)) {
                    if (name.toLowerCase() === 'cookie' && typeof value === 'string') {
                        echoedCookie = value;
                    }
                    if (name.toLowerCase() === 'user-agent' && typeof value === 'string') {
                        echoedUa = value;
                    }
                }
            } catch {
                // 解析失败也记一行，不中断第二次测试。
            }
            const cookieMatch = echoedCookie === sent;
            console.log(
                `[Netease] ${label}：Cookie${cookieMatch ? '一致' : '不一致'}（送出 ${shortHash(sent)}，回显 ${shortHash(echoedCookie)}），` +
                    `UA${echoedUa === EAPI_UA ? '一致' : '不一致'}，` +
                    `deviceId${echoedCookie.includes('deviceId=') ? '在' : '缺失'}，` +
                    `_ntes_nuid${echoedCookie.includes('_ntes_nuid=') ? '在' : '缺失'}`
            );
        };
        const sent = buildEapiCookieHeader();
        // 注意：httpbin 的 /headers 只接受 GET，用 POST 会回 405（0.1.19 的 bug）。
        const first = await httpGet('https://httpbin.org/headers', {
            'User-Agent': EAPI_UA,
            Cookie: sent
        });
        if (first.status !== 200) {
            throw new Error(`回显服务 HTTP ${first.status}`);
        }
        checkEcho('回显1', sent, first.body);
        // 让服务端种一个 cookie，再测一次：全局 handler 若存在，这次就会
        // 用存下的 cookie 覆盖我们设的头。
        await httpGet('https://httpbin.org/cookies/set?zx_probe=1');
        const second = await httpGet('https://httpbin.org/headers', {
            'User-Agent': EAPI_UA,
            Cookie: sent
        });
        if (second.status !== 200) {
            throw new Error(`回显服务 HTTP ${second.status}`);
        }
        checkEcho('回显2', sent, second.body);
    } catch (error) {
        console.error(`[Netease] 回声测试失败：${error instanceof Error ? error.message : '未知原因'}`);
    } finally {
        button.textContent = '回声测试';
        button.disabled = false;
    }
}

const LOG_UPLOAD_URL = 'http://38.59.249.99:18091/upload';
const LOG_UPLOAD_TOKEN = import.meta.env.VITE_ZHIXIANG_LOG_TOKEN as string | undefined;

async function runLogUpload(button: HTMLButtonElement): Promise<void> {
    if (!LOG_UPLOAD_TOKEN) {
        console.error('[app] 日志上传未配置（CI secret 未设），无法上传');
        return;
    }
    button.textContent = '上传中…';
    button.disabled = true;
    try {
        const text = getLogText();
        if (!text) {
            console.log('[app] 暂无日志可上传');
            return;
        }
        const response = await httpPost(
            LOG_UPLOAD_URL,
            JSON.stringify({ version: APP_VERSION, device: 'phone', entries: text }),
            {
                'Content-Type': 'application/json',
                'X-ZX-Token': LOG_UPLOAD_TOKEN
            }
        );
        if (response.status !== 200) {
            throw new Error(`服务端 HTTP ${response.status}`);
        }
        console.log(`[app] 日志已上传到 VPS（${text.split('\n').length} 行）`);
    } catch (error) {
        console.error(`[app] 日志上传失败：${error instanceof Error ? error.message : '未知原因'}`);
    } finally {
        button.textContent = '上传现场';
        button.disabled = false;
    }
}

function renderDeveloperSection(): HTMLElement {
    // 磁吸折叠卡（Folia 设置页式）：平时只露头行，点整行展开；
    // 状态持久化，默认收起——你是主要使用者，重开回到上次的状态。
    const DEV_OPEN_KEY = 'zx.dev.open';
    let devOpen = localStorage.getItem(DEV_OPEN_KEY) === '1';

    const section = document.createElement('section');
    section.className = 'developer mag-card dev-card';
    section.dataset.open = devOpen ? 'true' : 'false';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'mag-head';
    head.setAttribute('aria-expanded', devOpen ? 'true' : 'false');
    head.setAttribute('aria-controls', 'dev-body');

    const tile = document.createElement('span');
    tile.className = 'mag-tile';
    tile.textContent = '>_';
    head.appendChild(tile);

    const headTitles = document.createElement('span');
    headTitles.className = 'mag-titles';
    const title = document.createElement('span');
    title.className = 'mag-title';
    title.textContent = '调音台';
    const debugChip = document.createElement('span');
    debugChip.className = 'dev-debug-chip';
    debugChip.textContent = 'DEBUG';
    title.appendChild(debugChip);
    headTitles.appendChild(title);
    const sub = document.createElement('span');
    sub.className = 'mag-sub';
    sub.textContent = '运行日志与内存监控';
    headTitles.appendChild(sub);
    head.appendChild(headTitles);

    // 收起时头行右侧只露总数徽标；有 ERR 时染红（下面 render 里刷）。
    const countBadge = document.createElement('span');
    countBadge.className = 'dev-count-badge';
    countBadge.textContent = '0';
    head.appendChild(countBadge);

    const chevron = document.createElement('span');
    chevron.className = 'mag-chevron';
    chevron.textContent = '▾';
    head.appendChild(chevron);
    section.appendChild(head);

    const body = document.createElement('div');
    body.className = 'mag-body';
    body.id = 'dev-body';
    const inner = document.createElement('div');
    inner.className = 'mag-inner';
    body.appendChild(inner);
    section.appendChild(body);

    const hint = document.createElement('p');
    hint.className = 'developer-hint';
    hint.textContent = '运行日志存本机（重启后保留），并自动传到 VPS，不用再手动上传；筛好后点 复制 可把当前看到的日志发出来定位问题。';
    inner.appendChild(hint);

    // 展开后的顺序（Claude 稿，一个不少）：说明 → CONSOLE 行 → 三测试行 →
    // 搜索行 → LEVEL/MODULE 双列 → 日志盒。
    const consoleRow = document.createElement('div');
    consoleRow.className = 'dev-console-row';

    const consoleLabel = document.createElement('span');
    consoleLabel.className = 'dev-console-label';
    consoleRow.appendChild(consoleLabel);

    const copyButton = document.createElement('button');
    copyButton.className = 'login-btn';
    consoleRow.appendChild(copyButton);

    const clearButton = document.createElement('button');
    clearButton.className = 'login-btn login-btn-ghost';
    clearButton.textContent = '清空';
    clearButton.addEventListener('click', () => {
        clearLogs();
    });
    consoleRow.appendChild(clearButton);

    const exportLogButton = document.createElement('button');
    exportLogButton.className = 'login-btn';
    exportLogButton.textContent = '导出日志';
    exportLogButton.addEventListener('click', async () => {
        const lines = filtered().map((e) => `[${e.time}] ${e.level.toUpperCase()} ${e.text}`);
        if (lines.length === 0) {
            exportLogButton.textContent = '暂无日志';
            window.setTimeout(() => {
                exportLogButton.textContent = '导出日志';
            }, 2000);
            return;
        }
        const now = new Date();
        const stamp =
            `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}` +
            `-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
        const filename = `zhixiang-log-${stamp}.txt`;
        try {
            const bytes = new TextEncoder().encode(lines.join('\n'));
            let binary = '';
            const CHUNK = 0x8000;
            for (let i = 0; i < bytes.length; i += CHUNK) {
                binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
            }
            const result = await saveFileToDownloads(filename, btoa(binary));
            exportLogButton.textContent = `已导出 ${lines.length} 条`;
            console.log(`[Dev] 日志导出：${result.filename || filename} ${lines.length} 条`);
        } catch {
            exportLogButton.textContent = '导出失败';
        }
        window.setTimeout(() => {
            exportLogButton.textContent = '导出日志';
        }, 2500);
    });
    consoleRow.appendChild(exportLogButton);
    inner.appendChild(consoleRow);

    const testRow = document.createElement('div');
    testRow.className = 'dev-test-row';
    inner.appendChild(testRow);

    // 回显测试（Claude 2026-10-25 实验 1）：把 eapi 的原样请求头经桥发到
    // httpbin.org/headers，看服务端实际收到的是什么——先测一次原样头，
    // 再让服务端种一个 cookie 后测一次，看全局 CookieHandler 是否覆盖
    // 了我们设的 Cookie 头。日志里只记指纹与是否一致，不记任何原始值。
    const echoButton = document.createElement('button');
    echoButton.className = 'login-btn';
    echoButton.textContent = '回声测试';
    echoButton.addEventListener('click', () => {
        void runEchoTest(echoButton);
    });
    testRow.appendChild(echoButton);

    // 上传日志（VPS 直读）：把当前全部日志原文发到英国 9929 VPS 的接收服务，
    // 以后不用再 COPY 粘贴。口令由 CI secret 在构建时注入，不进公开仓库源码；
    // 本地构建（无 secret）时按钮只记一行提示，不发请求。
    const uploadButton = document.createElement('button');
    uploadButton.className = 'login-btn';
    uploadButton.textContent = '上传现场';
    uploadButton.addEventListener('click', () => {
        void runLogUpload(uploadButton);
    });
    testRow.appendChild(uploadButton);

    // 上游复现实验：同一 YTM 直链由代理原生取三段（0-1MiB、0-1MiB、
    // 1MiB-2MiB），区分双载伪影、重放被拒与后续窗口被拒。结果记日志。
    const experimentButton = document.createElement('button');
    experimentButton.className = 'login-btn';
    experimentButton.textContent = '上游复现';
    experimentButton.addEventListener('click', () => {
        experimentButton.disabled = true;
        experimentButton.textContent = '实验中…';
        void runYtmUpstreamExperiment().finally(() => {
            experimentButton.disabled = false;
            experimentButton.textContent = '上游复现';
        });
    });
    testRow.appendChild(experimentButton);

    // 网易云取流探针（0.1.74）：当前网易云曲目取新链后，原生 7 臂矩阵
    // 只变一个量，判 UA / Referer / Range / scheme / 重放哪一个翻 403。
    const neteaseProbeButton = document.createElement('button');
    neteaseProbeButton.className = 'login-btn';
    neteaseProbeButton.textContent = '取流探针';
    neteaseProbeButton.addEventListener('click', () => {
        neteaseProbeButton.disabled = true;
        neteaseProbeButton.textContent = '探针中…';
        void runNeteaseProbe().finally(() => {
            neteaseProbeButton.disabled = false;
            neteaseProbeButton.textContent = '取流探针';
        });
    });
    testRow.appendChild(neteaseProbeButton);

    // YTM 首页探针（0.1.82）：FEmusic_home 多臂分测，见 ytm.ts probeYtmHome。
    const ytmHomeProbeButton = document.createElement('button');
    ytmHomeProbeButton.className = 'login-btn';
    ytmHomeProbeButton.textContent = 'YTM 首页探针';
    ytmHomeProbeButton.addEventListener('click', () => {
        ytmHomeProbeButton.disabled = true;
        ytmHomeProbeButton.textContent = '探针中…';
        void probeYtmHome().finally(() => {
            ytmHomeProbeButton.disabled = false;
            ytmHomeProbeButton.textContent = 'YTM 首页探针';
        });
    });
    testRow.appendChild(ytmHomeProbeButton);

    const filters = document.createElement('div');
    filters.className = 'dev-filters';

    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'dev-search';
    search.placeholder = '搜索日志';
    filters.appendChild(search);

    const levelSelect = document.createElement('select');
    levelSelect.className = 'dev-select';
    for (const [value, label] of [
        ['ALL', 'LEVEL：全部'],
        ['log', 'LOG'],
        ['info', 'INFO'],
        ['warn', 'WARN'],
        ['error', 'ERROR']
    ] as const) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        levelSelect.appendChild(option);
    }
    filters.appendChild(levelSelect);

    const moduleSelect = document.createElement('select');
    moduleSelect.className = 'dev-select';
    filters.appendChild(moduleSelect);
    inner.appendChild(filters);

    const box = document.createElement('div');
    box.className = 'developer-log';
    inner.appendChild(box);

    let searchText = '';
    let levelFilter = 'ALL';
    let moduleFilter = 'ALL';

    const filtered = (): LogEntry[] => {
        const needle = searchText.trim().toLowerCase();
        return getLogEntries().filter((entry) => {
            if (levelFilter !== 'ALL' && entry.level !== levelFilter) {
                return false;
            }
            if (moduleFilter !== 'ALL' && entry.module !== moduleFilter) {
                return false;
            }
            if (needle && !entry.text.toLowerCase().includes(needle)) {
                return false;
            }
            return true;
        });
    };

    // 收起时不渲染日志 DOM（500 行），只刷头行徽标：总数＋有 ERR 染红；
    // 展开时再全量渲染——这是折叠卡真正的性能收益。
    const renderBadge = (all: LogEntry[]): void => {
        countBadge.textContent = String(all.length);
        countBadge.classList.toggle('has-err', all.some((entry) => entry.level === 'error'));
    };

    const render = (): void => {
        const all = getLogEntries();
        renderBadge(all);
        if (!devOpen) {
            return;
        }
        const shown = filtered();
        consoleLabel.textContent = `现场日志 (${all.length})`;
        copyButton.textContent = `复制 ${shown.length}`;

        // 模块下拉随日志里出现过的模块补齐，选中项还在就保留。
        const modules = getLogModules();
        const previous = moduleFilter;
        moduleSelect.replaceChildren();
        const allOption = document.createElement('option');
        allOption.value = 'ALL';
        allOption.textContent = 'MODULE：全部';
        moduleSelect.appendChild(allOption);
        for (const module of modules) {
            const option = document.createElement('option');
            option.value = module;
            option.textContent = module;
            moduleSelect.appendChild(option);
        }
        moduleFilter = modules.includes(previous) || previous === 'ALL' ? previous : 'ALL';
        moduleSelect.value = moduleFilter;

        const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
        box.replaceChildren();
        if (shown.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'dev-empty';
            empty.textContent = all.length === 0 ? '暂无日志' : '没有符合筛选的日志';
            box.appendChild(empty);
            return;
        }
        // 上限 10 万后 DOM 只渲染最近 1000 条，全量走导出/复制。
        const renderRows = shown.slice(-1000);
        if (shown.length > renderRows.length) {
            const note = document.createElement('p');
            note.className = 'dev-empty';
            note.textContent = `共 ${shown.length} 条，仅显示最近 1000 条，点导出日志拿全量`;
            box.appendChild(note);
        }
        for (const entry of renderRows) {
            const line = document.createElement('div');
            line.className = 'dev-line';
            const time = document.createElement('span');
            time.className = 'dev-time';
            time.textContent = entry.time;
            line.appendChild(time);
            const level = document.createElement('span');
            level.className = `dev-level dev-level-${entry.level}`;
            level.textContent = entry.level.toUpperCase();
            line.appendChild(level);
            const module = document.createElement('span');
            module.className = 'dev-module';
            module.textContent = `[${entry.module}]`;
            line.appendChild(module);
            const text = document.createElement('span');
            text.className = 'dev-text';
            // 模块已单独显示一遍，消息开头的 [Tag] 再显示就重复了，去掉。
            text.textContent = entry.text.replace(/^\[[^\]]+\]\s*/, '');
            line.appendChild(text);
            box.appendChild(line);
        }
        // 用户没往上翻时才跟到底，正在翻旧日志不抢滚动。
        if (nearBottom) {
            box.scrollTop = box.scrollHeight;
        }
    };

    search.addEventListener('input', () => {
        searchText = search.value;
        render();
    });
    levelSelect.addEventListener('change', () => {
        levelFilter = levelSelect.value;
        render();
    });
    moduleSelect.addEventListener('change', () => {
        moduleFilter = moduleSelect.value;
        render();
    });
    copyButton.addEventListener('click', async () => {
        const lines = filtered().map((e) => `[${e.time}] ${e.level.toUpperCase()} ${e.text}`);
        const ok = await copyPlainText(lines.join('\n') || '暂无日志');
        const base = `复制 ${filtered().length}`;
        copyButton.textContent = ok ? '已复制' : '复制失败，请长按日志手动复制';
        window.setTimeout(() => {
            copyButton.textContent = base;
        }, 2000);
    });

    head.addEventListener('click', () => {
        devOpen = !devOpen;
        localStorage.setItem(DEV_OPEN_KEY, devOpen ? '1' : '0');
        section.dataset.open = devOpen ? 'true' : 'false';
        head.setAttribute('aria-expanded', devOpen ? 'true' : 'false');
        if (devOpen) {
            render();
            // 展开后把卡顶滚到视口顶，免得日志盒被坞盖住。
            section.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
    });

    render();
    subscribeLogs(render);

    return section;
}

// 海报墙（第 6 块）：三路各自独立加载，任何一路失败或为空都只在该路
// 留一句中文提示，不影响其余路与整墙；点海报即 playQueue(该海报曲目, 0)。

// 登录区（网易云扫码 + YTM 原生登录）：两处入口放同一区，登录后显示账号标识
// 与退出登录；未登录时一切如旧，登录只影响对应音源。
// 音乐足迹入口（0.1.54）：放登录区与开发者区之间，点开足迹页。
function renderFootprintEntry(): HTMLElement {
    const entry = document.createElement('button');
    entry.type = 'button';
    entry.className = 'footprint-entry';
    const main = document.createElement('span');
    main.className = 'footprint-entry-main';
    const titleText = document.createElement('span');
    titleText.className = 'footprint-entry-title';
    titleText.textContent = '旋律手记';
    const sub = document.createElement('span');
    sub.className = 'footprint-entry-sub';
    sub.textContent = '收听时长 · 唱片墙 · TOP 歌曲';
    main.append(titleText, sub);
    const chev = document.createElement('span');
    chev.className = 'footprint-entry-chev';
    chev.textContent = '›';
    entry.append(main, chev);
    entry.addEventListener('click', () => {
        openFootprintPage();
    });
    return entry;
}

// 0.1.80 排布工坊（我的页单独做）：每个音源的海报排布单独选，
// 跟随全局 / 磁带馆 / 星卷 / 黑胶 / 巨幕五档，点选即时生效到已挂载
// 的海报模块，未挂载的页下次进页时按选择渲染。
// 0.1.82 版式配方（原排布工坊）：平时只露头行与当前配方，点开才见
// 预设 chips 与每音源的单选行。预设映射：混搭推荐=本地磁带馆+网易云
// 黑胶+YTM 星卷；其余三档是三源同版式全套。
function renderLayoutMixSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'layout-mix';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'layout-mix-head';
    const headTitle = document.createElement('span');
    headTitle.className = 'layout-mix-head-title';
    headTitle.textContent = '版式配方';
    const headCurrent = document.createElement('span');
    headCurrent.className = 'layout-mix-head-current';
    const headChev = document.createElement('span');
    headChev.className = 'layout-mix-head-chev';
    headChev.textContent = '▾';
    head.append(headTitle, headCurrent, headChev);
    section.appendChild(head);

    const body = document.createElement('div');
    body.className = 'layout-mix-body';
    body.hidden = true;
    section.appendChild(body);

    const presets: Array<{ id: string; label: string; mix: Record<string, PosterLayoutMixValue> }> = [
        { id: 'mix-rec', label: '混搭推荐', mix: { local: 'tape', netease: 'vinyl', ytm: 'scroll' } },
        { id: 'tape-all', label: '磁带馆全套', mix: { local: 'tape', netease: 'tape', ytm: 'tape' } },
        { id: 'vinyl-night', label: '黑胶之夜', mix: { local: 'vinyl', netease: 'vinyl', ytm: 'vinyl' } },
        { id: 'scroll-roam', label: '星卷漫游', mix: { local: 'scroll', netease: 'scroll', ytm: 'scroll' } },
    ];
    const currentPresetLabel = (): string => {
        for (const preset of presets) {
            const match = (['local', 'netease', 'ytm'] as const).every(
                (key) => (posterLayoutMix[key] ?? 'follow') === preset.mix[key]
            );
            if (match) {
                return preset.label;
            }
        }
        return '自定义混搭';
    };
    const presetButtons: HTMLButtonElement[] = [];
    const refreshPreset = (): void => {
        const label = currentPresetLabel();
        headCurrent.textContent = `当前：${label} · 点开换配方`;
        for (const [index, button] of presetButtons.entries()) {
            button.classList.toggle('is-active', presets[index]?.label === label);
        }
    };

    const presetRow = document.createElement('div');
    presetRow.className = 'layout-mix-presets';
    for (const preset of presets) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'layout-mix-preset-btn';
        button.textContent = preset.label;
        button.addEventListener('click', () => {
            for (const key of ['local', 'netease', 'ytm'] as const) {
                applyPosterLayoutMix(key, preset.mix[key] as PosterLayoutMixValue);
            }
            refreshMixRows();
            refreshPreset();
        });
        presetButtons.push(button);
        presetRow.appendChild(button);
    }
    body.appendChild(presetRow);

    const mixRows: Array<{ key: string; buttons: HTMLButtonElement[] }> = [];
    for (const definition of POSTER_SECTIONS) {
        const row = document.createElement('div');
        row.className = 'layout-mix-row';
        const label = document.createElement('span');
        label.className = 'layout-mix-label';
        label.textContent = definition.label;
        row.appendChild(label);

        const options: Array<{ id: PosterLayoutMixValue; label: string }> = [
            { id: 'follow', label: '跟随全局' },
            ...POSTER_LAYOUTS
        ];
        const buttons: HTMLButtonElement[] = [];
        for (const option of options) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'layout-mix-btn';
            button.textContent = option.label;
            const current = posterLayoutMix[definition.key] ?? 'follow';
            button.classList.toggle('is-active', current === option.id);
            button.addEventListener('click', () => {
                applyPosterLayoutMix(definition.key, option.id);
                for (const other of buttons) {
                    other.classList.toggle('is-active', other === button);
                }
                refreshPreset();
            });
            buttons.push(button);
            row.appendChild(button);
        }
        mixRows.push({ key: definition.key, buttons });
        body.appendChild(row);
    }
    const refreshMixRows = (): void => {
        for (const entry of mixRows) {
            const current = posterLayoutMix[entry.key] ?? 'follow';
            for (const button of entry.buttons) {
                const option = POSTER_LAYOUTS.find((layout) => layout.label === button.textContent);
                const id: PosterLayoutMixValue = button.textContent === '跟随全局'
                    ? 'follow'
                    : (option?.id ?? 'follow');
                button.classList.toggle('is-active', current === id);
            }
        }
    };
    refreshPreset();

    head.addEventListener('click', () => {
        body.hidden = !body.hidden;
        headChev.textContent = body.hidden ? '▾' : '▴';
    });
    return section;
}

function renderLoginArea(): HTMLElement {
    // 0.1.85：听歌钥匙改成一个收起模块（折叠写法同版式配方卡）——平时只露
    // 标题、副标题、一行真实登录状态与箭头，点标题展开后两行登录才在模块
    // 里面出现。默认收起。
    const area = document.createElement('section');
    area.className = 'login-area login-key-module';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'login-key-head';
    const headText = document.createElement('span');
    headText.className = 'login-key-head-text';
    const heading = document.createElement('span');
    heading.className = 'login-key-head-title';
    heading.textContent = '听歌钥匙';
    const loginSub = document.createElement('span');
    loginSub.className = 'login-area-sub';
    loginSub.textContent = '三源登录 · 一处管理';
    headText.append(heading, loginSub);
    const summary = document.createElement('span');
    summary.className = 'login-key-summary';
    const headChev = document.createElement('span');
    headChev.className = 'login-key-head-chev';
    headChev.textContent = '▾';
    head.append(headText, summary, headChev);
    area.appendChild(head);

    const body = document.createElement('div');
    body.className = 'login-key-body';
    body.hidden = true;
    area.appendChild(body);

    // 收起态状态行：三块各自回调真实登录态，这里只聚合展示，不碰登录逻辑。
    let neteaseLoggedIn = false;
    let ytmLoggedIn = false;
    let biliLoggedIn = false;
    const refreshSummary = (): void => {
        summary.replaceChildren();
        const build = (loggedIn: boolean, label: string): HTMLElement => {
            const item = document.createElement('span');
            item.className = 'login-key-summary-item';
            if (loggedIn) {
                const dot = document.createElement('span');
                dot.className = 'login-key-summary-dot';
                item.appendChild(dot);
            }
            item.append(document.createTextNode(loggedIn ? `${label}已登录` : `${label}未登录`));
            return item;
        };
        summary.append(
            build(neteaseLoggedIn, '网易云'),
            document.createTextNode(' · '),
            build(ytmLoggedIn, 'YouTube Music'),
            document.createTextNode(' · '),
            build(biliLoggedIn, 'B站')
        );
    };
    refreshSummary();
    body.appendChild(renderNeteaseLoginBlock((loggedIn) => {
        neteaseLoggedIn = loggedIn;
        refreshSummary();
    }));
    body.appendChild(renderYtmLoginBlock((loggedIn) => {
        ytmLoggedIn = loggedIn;
        refreshSummary();
    }));
    body.appendChild(renderBiliLoginBlock((loggedIn) => {
        biliLoggedIn = loggedIn;
        refreshSummary();
    }));

    head.addEventListener('click', () => {
        body.hidden = !body.hidden;
        headChev.textContent = body.hidden ? '▾' : '▴';
    });
    return area;
}

// 取色面板 HSV 换算（滑杆式取色器用，色值与滑杆双向同步）。
function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
    const hue = ((h % 360) + 360) % 360;
    const c = (v / 100) * (s / 100);
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = v / 100 - c;
    let r = 0;
    let g = 0;
    let b = 0;
    if (hue < 60) {
        r = c;
        g = x;
    } else if (hue < 120) {
        r = x;
        g = c;
    } else if (hue < 180) {
        g = c;
        b = x;
    } else if (hue < 240) {
        g = x;
        b = c;
    } else if (hue < 300) {
        r = x;
        b = c;
    } else {
        r = c;
        b = x;
    }
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
        if (max === rn) {
            h = 60 * (((gn - bn) / d) % 6);
        } else if (max === gn) {
            h = 60 * ((bn - rn) / d + 2);
        } else {
            h = 60 * ((rn - gn) / d + 4);
        }
    }
    if (h < 0) {
        h += 360;
    }
    const s = max === 0 ? 0 : (d / max) * 100;
    return [Math.round(h), Math.round(s), Math.round(max * 100)];
}

function hexByte(n: number): string {
    return Math.max(0, Math.min(255, Math.round(n)))
        .toString(16)
        .padStart(2, '0')
        .toUpperCase();
}

function parseHexColor(text: string): { h: number; s: number; v: number; a: number } | null {
    const m = /^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(text.trim());
    if (!m) {
        return null;
    }
    const part = m[1]!;
    const r = parseInt(part.slice(0, 2), 16);
    const g = parseInt(part.slice(2, 4), 16);
    const b = parseInt(part.slice(4, 6), 16);
    const a = m[2] ? Math.round((parseInt(m[2], 16) / 255) * 100) : 100;
    const [h, s, v] = rgbToHsv(r, g, b);
    return { h, s, v, a };
}

// 主题配色取色面板（滑杆式）：色相 / 饱和度 / 明度 / 透明度四条滑杆＋
// 色值输入框双向同步，顶部 ✕ 取消、✓ 确定；确定才存该主题的自选色
// （等于主题默认色时不存），取消/点遮罩恢复打开前的主色，恢复默认色清掉自选。
function openColorSheet(themeId: string, onDone: () => void): void {
    const theme = THEMES.find((item) => item.id === themeId) ?? THEMES[0]!;
    const previous = loadAccent(themeId);
    const start = parseHexColor(previous) ?? { h: 330, s: 100, v: 100, a: 100 };
    let h = start.h;
    let s = start.s;
    let v = start.v;
    let a = start.a;

    const backdrop = document.createElement('div');
    backdrop.className = 'zx-color-sheet-backdrop';
    const sheet = document.createElement('div');
    sheet.className = 'zx-color-sheet';
    const close = (): void => {
        backdrop.remove();
    };
    const restorePrevious = (): void => {
        document.body.style.setProperty('--theme-accent', previous);
    };

    const top = document.createElement('div');
    top.className = 'zx-color-sheet-top';
    const cancelTop = document.createElement('button');
    cancelTop.type = 'button';
    cancelTop.className = 'zx-color-sheet-top-btn';
    cancelTop.textContent = '✕';
    cancelTop.addEventListener('click', () => {
        restorePrevious();
        close();
    });
    const title = document.createElement('span');
    title.className = 'zx-color-sheet-title';
    title.textContent = '选择主题色';
    const confirmTop = document.createElement('button');
    confirmTop.type = 'button';
    confirmTop.className = 'zx-color-sheet-top-btn';
    confirmTop.textContent = '✓';
    top.append(cancelTop, title, confirmTop);
    sheet.appendChild(top);

    const preview = document.createElement('div');
    preview.className = 'zx-color-sheet-preview';
    sheet.appendChild(preview);

    const slider = (cls: string, max: number, value: number): HTMLInputElement => {
        const input = document.createElement('input');
        input.type = 'range';
        input.className = `zx-color-slider ${cls}`;
        input.min = '0';
        input.max = String(max);
        input.value = String(value);
        return input;
    };
    const hueSlider = slider('zx-color-slider-hue', 360, h);
    const satSlider = slider('zx-color-slider-sat', 100, s);
    const valSlider = slider('zx-color-slider-val', 100, v);
    const alphaSlider = slider('zx-color-slider-alpha', 100, a);

    const rgb = (hh: number, ss: number, vv: number): string => {
        const [r, g, b] = hsvToRgb(hh, ss, vv);
        return `rgb(${r}, ${g}, ${b})`;
    };
    const currentHex = (): string => {
        const [r, g, b] = hsvToRgb(h, s, v);
        const base = `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
        return a >= 100 ? base : base + hexByte((a / 100) * 255);
    };
    const hexInput = document.createElement('input');
    hexInput.type = 'text';
    hexInput.className = 'zx-color-sheet-hex-input';
    hexInput.setAttribute('aria-label', '主题色代码');
    const hexWrap = document.createElement('div');
    hexWrap.className = 'zx-color-sheet-hex-wrap';
    const hexLabel = document.createElement('span');
    hexLabel.className = 'zx-color-sheet-hex-label';
    hexLabel.textContent = '主题色代码';
    const nameLabel = document.createElement('span');
    nameLabel.className = 'zx-color-sheet-hex-label';
    hexWrap.append(hexLabel, hexInput, nameLabel);

    const sync = (previewOnly: boolean, keepInput = false): void => {
        const [r, g, b] = hsvToRgb(h, s, v);
        const alpha = a / 100;
        preview.style.background =
            `linear-gradient(rgba(${r}, ${g}, ${b}, ${alpha}), rgba(${r}, ${g}, ${b}, ${alpha})), ` +
            'repeating-conic-gradient(#c8c8c8 0% 25%, #ffffff 0% 50%) 0 0 / 16px 16px';
        satSlider.style.background = `linear-gradient(90deg, ${rgb(h, 0, v)}, ${rgb(h, 100, v)})`;
        valSlider.style.background = `linear-gradient(90deg, #000000, ${rgb(h, s, 100)})`;
        alphaSlider.style.background =
            `linear-gradient(90deg, rgba(${r}, ${g}, ${b}, 0), rgba(${r}, ${g}, ${b}, 1)), ` +
            'repeating-conic-gradient(#c8c8c8 0% 25%, #ffffff 0% 50%) 0 0 / 16px 16px';
        const hex = currentHex();
        if (!keepInput) {
            hexInput.value = hex;
        }
        nameLabel.textContent = `当前颜色：${nearestTraditionalColor(r, g, b)}`;
        if (!previewOnly) {
            document.body.style.setProperty('--theme-accent', hex);
        }
    };
    const bind = (el: HTMLInputElement, set: (n: number) => void): void => {
        el.addEventListener('input', () => {
            set(Number(el.value));
            sync(false);
        });
    };
    bind(hueSlider, (n) => {
        h = n;
    });
    bind(satSlider, (n) => {
        s = n;
    });
    bind(valSlider, (n) => {
        v = n;
    });
    bind(alphaSlider, (n) => {
        a = n;
    });
    const applyHexText = (text: string): boolean => {
        const parsed = parseHexColor(text);
        if (!parsed) {
            return false;
        }
        h = parsed.h;
        s = parsed.s;
        v = parsed.v;
        a = parsed.a;
        hueSlider.value = String(h);
        satSlider.value = String(s);
        valSlider.value = String(v);
        alphaSlider.value = String(a);
        return true;
    };
    // 边输边提示：输满合法色值就立刻换滑杆位置、预览条和 App 主色；
    // 没输完（非法）时不动，等继续输；输错提交时弹回当前色。
    hexInput.addEventListener('input', () => {
        if (applyHexText(hexInput.value)) {
            sync(false, true);
        }
    });
    hexInput.addEventListener('change', () => {
        if (!applyHexText(hexInput.value)) {
            hexInput.value = currentHex();
            return;
        }
        sync(false);
    });
    sheet.append(hueSlider, satSlider, valSlider, alphaSlider, hexWrap);

    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'zx-color-sheet-reset';
    reset.textContent = '恢复默认色';
    reset.addEventListener('click', () => {
        clearCustomAccent(themeId);
        document.body.style.setProperty('--theme-accent', theme.accent);
        onDone();
        close();
    });
    sheet.appendChild(reset);

    confirmTop.addEventListener('click', () => {
        const hex = currentHex();
        if (hex.toUpperCase() === theme.accent.toUpperCase()) {
            clearCustomAccent(themeId);
        } else {
            saveCustomAccent(themeId, hex);
        }
        onDone();
        close();
    });
    backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) {
            restorePrevious();
            close();
        }
    });
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    sync(true);
}

// 0.1.86 主题衣橱改成收起模块（同听歌钥匙）：外面只露模块头（标题＋副标题＋
// 当前主题＋箭头），点标题展开后三行主题与主题配色行才在模块里面出现。默认收起。
function renderThemeWardrobe(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'zx-appearance-card';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'zx-appearance-head';
    const headText = document.createElement('span');
    headText.className = 'zx-appearance-head-text';
    const heading = document.createElement('span');
    heading.className = 'zx-appearance-head-title';
    heading.textContent = '主题衣橱';
    const sub = document.createElement('span');
    sub.className = 'zx-appearance-sub';
    sub.textContent = '三套主题 · 一处换装';
    const summary = document.createElement('span');
    summary.className = 'zx-appearance-summary';
    headText.append(heading, sub, summary);
    const headChev = document.createElement('span');
    headChev.className = 'zx-appearance-head-chev';
    headChev.textContent = '▾';
    head.append(headText, headChev);
    section.appendChild(head);

    const body = document.createElement('div');
    body.className = 'zx-appearance-body';
    body.hidden = true;
    section.appendChild(body);

    const checks = new Map<string, HTMLElement>();
    const hexText = document.createElement('span');
    hexText.className = 'zx-theme-hex';
    const customMark = document.createElement('span');
    customMark.className = 'zx-theme-hex';
    const refresh = (): void => {
        const current = loadThemeId();
        for (const [id, check] of checks) {
            check.textContent = id === current ? '✓' : '';
            check.parentElement?.classList.toggle('is-active', id === current);
        }
        const theme = THEMES.find((item) => item.id === current) ?? THEMES[0]!;
        hexText.textContent = loadAccent(current);
        customMark.textContent = loadCustomAccent(current) ? ' · 已自定义' : '';
        summary.textContent = `当前：${theme.name}`;
    };
    for (const theme of THEMES) {
        const row = document.createElement('div');
        row.className = 'zx-appearance-row';
        const thumb = document.createElement('span');
        thumb.className = 'zx-theme-thumb';
        thumb.style.backgroundImage = `url("${theme.wallpaper}")`;
        row.appendChild(thumb);
        const text = document.createElement('span');
        text.className = 'zx-appearance-row-text';
        const name = document.createElement('b');
        name.textContent = theme.name;
        const desc = document.createElement('p');
        desc.textContent = theme.desc;
        text.append(name, desc);
        row.appendChild(text);
        const check = document.createElement('span');
        check.className = 'zx-appearance-check';
        checks.set(theme.id, check);
        row.appendChild(check);
        row.addEventListener('click', () => {
            applyTheme(theme.id);
            refresh();
        });
        body.appendChild(row);
    }
    const colorRow = document.createElement('div');
    colorRow.className = 'zx-appearance-row zx-theme-color-row';
    const colorText = document.createElement('span');
    colorText.className = 'zx-appearance-row-text';
    const colorName = document.createElement('b');
    colorName.textContent = '主题配色';
    const colorDesc = document.createElement('p');
    colorDesc.append(document.createTextNode('当前主题色：'), hexText, customMark);
    colorText.append(colorName, colorDesc);
    colorRow.appendChild(colorText);
    const palette = document.createElement('span');
    palette.className = 'zx-theme-palette';
    palette.textContent = '🎨';
    colorRow.appendChild(palette);
    colorRow.addEventListener('click', () => {
        openColorSheet(loadThemeId(), refresh);
    });
    body.appendChild(colorRow);
    head.addEventListener('click', () => {
        body.hidden = !body.hidden;
        headChev.textContent = body.hidden ? '▾' : '▴';
    });
    refresh();
    return section;
}


// 0.1.86 雨窗改成收起模块（同听歌钥匙）：外面只露模块头（标题＋副标题＋
// 当前档位＋箭头），点标题展开后三档才在模块里面出现。默认收起。
function renderRainWindow(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'zx-appearance-card';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'zx-appearance-head';
    const headText = document.createElement('span');
    headText.className = 'zx-appearance-head-text';
    const heading = document.createElement('span');
    heading.className = 'zx-appearance-head-title';
    heading.textContent = '雨窗';
    const sub = document.createElement('span');
    sub.className = 'zx-appearance-sub';
    sub.textContent = '水滴落在玻璃上 · 三档可选';
    const summary = document.createElement('span');
    summary.className = 'zx-appearance-summary';
    headText.append(heading, sub, summary);
    const headChev = document.createElement('span');
    headChev.className = 'zx-appearance-head-chev';
    headChev.textContent = '▾';
    head.append(headText, headChev);
    section.appendChild(head);

    const body = document.createElement('div');
    body.className = 'zx-appearance-body';
    body.hidden = true;
    section.appendChild(body);

    const modes: Array<{ mode: number; name: string; desc: string }> = [
        { mode: 0, name: '关', desc: '无效果，壁纸保持干净' },
        { mode: 1, name: '静态水滴', desc: '水滴贴在壁纸上不动，省电' },
        { mode: 2, name: '动态滑落', desc: '水滴会生长、滑落后重生，略费电' }
    ];
    const checks = new Map<number, HTMLElement>();
    const refresh = (): void => {
        const current = loadVisualToggles().rainMode;
        for (const [mode, check] of checks) {
            check.textContent = mode === current ? '✓' : '';
            check.parentElement?.classList.toggle('is-active', mode === current);
        }
        const currentMode = modes.find((item) => item.mode === current);
        summary.textContent = `当前：${currentMode ? currentMode.name : '动态滑落'}`;
    };
    for (const item of modes) {
        const row = document.createElement('div');
        row.className = 'zx-appearance-row';
        const icon = document.createElement('span');
        icon.className = 'zx-rain-icon';
        icon.textContent = item.mode === 0 ? '♡' : '💧';
        row.appendChild(icon);
        const text = document.createElement('span');
        text.className = 'zx-appearance-row-text';
        const name = document.createElement('b');
        name.textContent = item.name;
        const desc = document.createElement('p');
        desc.textContent = item.desc;
        text.append(name, desc);
        row.appendChild(text);
        const check = document.createElement('span');
        check.className = 'zx-appearance-check';
        checks.set(item.mode, check);
        row.appendChild(check);
        row.addEventListener('click', () => {
            saveVisualToggles({ ...loadVisualToggles(), rainMode: item.mode });
            refresh();
        });
        body.appendChild(row);
    }
    head.addEventListener('click', () => {
        body.hidden = !body.hidden;
        headChev.textContent = body.hidden ? '▾' : '▴';
    });
    refresh();
    return section;
}


// 0.1.85 轻装模式：一行性能开关，body 加 perf-mode 类。
// 私人漫游（0.1.101）：我的页卡片，熟悉/探索/拼图三场景；
// 漫游中显示场景与已播数，结束漫游回到原队列（见 roaming.ts）。
// 0.1.115 队列唱片架：长按迷你条唤出，当前队列排成 3D 架，点唱片切歌。
function openQueueShelf(): void {
    const state = getCurrentState();
    const overlay = document.createElement('div');
    overlay.className = 'queue-shelf-overlay';
    const head = document.createElement('div');
    head.className = 'queue-shelf-head';
    const title = document.createElement('h2');
    title.textContent = `队列唱片架（${state.queue.length} 首）`;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'queue-shelf-close';
    close.textContent = '✕';
    close.addEventListener('click', () => {
        overlay.remove();
    });
    head.append(title, close);
    overlay.appendChild(head);
    if (state.queue.length === 0) {
        const notice = document.createElement('p');
        notice.className = 'queue-shelf-note';
        notice.textContent = '队列是空的，先播一首歌。';
        overlay.appendChild(notice);
    } else {
        const scroll = document.createElement('div');
        scroll.className = 'queue-shelf-scroll';
        state.queue.forEach((track, index) => {
            const record = document.createElement('button');
            record.type = 'button';
            record.className = 'queue-shelf-record';
            if (index === state.index) {
                record.classList.add('is-current');
            }
            const coverEl = document.createElement('div');
            coverEl.className = 'queue-shelf-cover';
            if (track.coverUrl && !track.coverUrl.startsWith('content://')) {
                const img = document.createElement('img');
                img.src = track.coverUrl;
                img.referrerPolicy = 'no-referrer';
                img.alt = track.title;
                coverEl.appendChild(img);
            } else {
                coverEl.style.background = posterFallbackBackground(track.title);
                coverEl.textContent = '♪';
            }
            const name = document.createElement('div');
            name.className = 'queue-shelf-name';
            name.textContent = track.title;
            const singer = document.createElement('div');
            singer.className = 'queue-shelf-artist';
            singer.textContent = track.artist;
            const source = document.createElement('div');
            source.className = 'queue-shelf-source';
            source.textContent = sourceLabel(track.source);
            record.append(coverEl, name, singer, source);
            record.addEventListener('click', () => {
                void playQueue(state.queue, index);
                overlay.remove();
            });
            scroll.appendChild(record);
        });
        overlay.appendChild(scroll);
    }
    document.body.appendChild(overlay);
}

// 0.1.115 断点续听：读 resume.ts 存的上次队列，点一下恢复队列＋位置。
function renderResumeSection(): HTMLElement {
    const data = loadResume();
    if (!data) {
        return document.createElement('div');
    }
    const section = document.createElement('section');
    section.className = 'zx-appearance-card';
    const row = document.createElement('div');
    row.className = 'zx-appearance-row';
    const icon = document.createElement('span');
    icon.className = 'zx-rain-icon';
    icon.textContent = '↩';
    row.appendChild(icon);
    const text = document.createElement('span');
    text.className = 'zx-appearance-row-text';
    const name = document.createElement('b');
    name.textContent = '上次听到';
    const track = data.queue[data.index];
    const desc = document.createElement('p');
    desc.textContent = track
        ? `${track.title} · ${track.artist} · 播到 ${formatDuration(data.positionMs)}`
        : '上次的队列';
    text.append(name, desc);
    row.appendChild(text);
    section.appendChild(row);
    const status = document.createElement('p');
    status.className = 'resume-status';
    status.hidden = true;
    const playButton = document.createElement('button');
    playButton.type = 'button';
    playButton.className = 'login-btn';
    playButton.textContent = '▶ 继续播放';
    playButton.addEventListener('click', () => {
        void playQueue(data.queue, data.index)
            .then(() => {
                if (data.positionMs > 0) {
                    seekTo(data.positionMs / 1000);
                }
            })
            .catch(() => {
                status.textContent = '恢复失败，文件可能已删或已下线。';
                status.hidden = false;
            });
    });
    section.append(playButton, status);
    return section;
}

// 0.1.115 时段歌单（用户改动：不要天气定位版，改按一天时间拼）：
// 时段只看本地小时，不请求定位、不联网查天气；歌单从播放历史拼，
// 历史不够时补网易云每日推荐＋YTM 今日星荐，不新增音源。
function daypartForHour(hour: number): { label: string; title: string; desc: string } {
    if (hour >= 5 && hour < 9) {
        return { label: '清晨', title: '清晨漫游', desc: '天刚亮，听点清醒的' };
    }
    if (hour >= 9 && hour < 12) {
        return { label: '上午', title: '上午漫游', desc: '手头有事，歌垫在底下' };
    }
    if (hour >= 12 && hour < 17) {
        return { label: '午后', title: '午后漫游', desc: '阳光正好，慢慢听' };
    }
    if (hour >= 17 && hour < 20) {
        return { label: '傍晚', title: '傍晚漫游', desc: '天色转暗，歌也缓下来' };
    }
    return { label: '夜晚', title: '夜晚漫游', desc: '夜深了，听点安静的' };
}

function renderDaypartSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'zx-appearance-card';
    const slot = daypartForHour(new Date().getHours());
    const row = document.createElement('div');
    row.className = 'zx-appearance-row';
    const icon = document.createElement('span');
    icon.className = 'zx-rain-icon';
    icon.textContent = '◷';
    row.appendChild(icon);
    const text = document.createElement('span');
    text.className = 'zx-appearance-row-text';
    const name = document.createElement('b');
    name.textContent = '时段漫游';
    const desc = document.createElement('p');
    desc.textContent = `${slot.desc} · 现在是${slot.label}`;
    text.append(name, desc);
    row.appendChild(text);
    section.appendChild(row);
    const status = document.createElement('p');
    status.className = 'daypart-status';
    status.hidden = true;
    let builtQueue: Track[] | null = null;
    const playButton = document.createElement('button');
    playButton.type = 'button';
    playButton.className = 'login-btn';
    playButton.textContent = `▶ 播放${slot.title}`;
    playButton.hidden = true;
    playButton.addEventListener('click', () => {
        if (!builtQueue) {
            return;
        }
        void playQueue(builtQueue, 0);
        status.textContent = `已开播：${slot.title}（${builtQueue.length} 首）`;
        status.hidden = false;
    });
    const buildButton = document.createElement('button');
    buildButton.type = 'button';
    buildButton.className = 'login-btn';
    buildButton.textContent = '拼一队';
    buildButton.addEventListener('click', () => {
        status.textContent = '正在拼…';
        status.hidden = false;
        playButton.hidden = true;
        builtQueue = null;
        void (async () => {
            const seen = new Set<string>();
            const pool: Track[] = [];
            for (const session of getPlaySessions()) {
                if (seen.has(session.trackId)) {
                    continue;
                }
                seen.add(session.trackId);
                pool.push({
                    id: session.trackId,
                    title: session.title,
                    artist: session.artist,
                    source: session.source,
                    coverUrl: session.coverUrl
                });
            }
            if (pool.length < 5) {
                try {
                    if (loadNeteaseSession() !== null) {
                        for (const track of await fetchNeteaseDailySongs()) {
                            if (!seen.has(track.id)) {
                                seen.add(track.id);
                                pool.push(track);
                            }
                        }
                    }
                } catch {
                    // 每日推荐拿不到就只用历史拼。
                }
                try {
                    for (const track of await fetchYtmDailyTracks()) {
                        if (!seen.has(track.id)) {
                            seen.add(track.id);
                            pool.push(track);
                        }
                    }
                } catch {
                    // 同上。
                }
            }
            for (let i = pool.length - 1; i > 0; i -= 1) {
                const j = Math.floor(Math.random() * (i + 1));
                const tmp = pool[i] as Track;
                pool[i] = pool[j] as Track;
                pool[j] = tmp;
            }
            builtQueue = pool.slice(0, 20);
            if (builtQueue.length === 0) {
                status.textContent = '历史还不够，先多听几首。';
                return;
            }
            status.textContent = `已拼好：${slot.title}（${builtQueue.length} 首）`;
            playButton.hidden = false;
        })();
    });
    section.append(buildButton, playButton, status);
    return section;
}

function renderRoamingSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'zx-appearance-card';

    const row = document.createElement('div');
    row.className = 'zx-appearance-row';
    const icon = document.createElement('span');
    icon.className = 'zx-rain-icon';
    icon.textContent = '🧭';
    row.appendChild(icon);
    const text = document.createElement('span');
    text.className = 'zx-appearance-row-text';
    const name = document.createElement('b');
    name.textContent = '私人漫游';
    const desc = document.createElement('p');
    desc.textContent = '连续推荐着播，队尾自动续推，结束回到原队列';
    text.append(name, desc);
    row.appendChild(text);
    section.appendChild(row);

    const sceneRow = document.createElement('div');
    sceneRow.className = 'roam-scene-row';
    const sceneButtons: HTMLButtonElement[] = [];
    (['familiar', 'explore', 'puzzle'] as RoamScene[]).forEach((scene) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'roam-scene-btn';
        button.dataset.scene = scene;
        button.textContent = ROAM_SCENE_NAMES[scene];
        button.addEventListener('click', () => {
            status.textContent = '正在拼歌单…';
            void startRoaming(scene).then((result) => {
                if (!result.ok) {
                    status.textContent = result.note;
                }
                refresh();
            });
        });
        sceneButtons.push(button);
        sceneRow.appendChild(button);
    });
    section.appendChild(sceneRow);

    const statusRow = document.createElement('div');
    statusRow.className = 'roam-status-row';
    const status = document.createElement('span');
    status.className = 'roam-status';
    const endButton = document.createElement('button');
    endButton.type = 'button';
    endButton.className = 'roam-end-btn';
    endButton.textContent = '结束漫游';
    endButton.hidden = true;
    endButton.addEventListener('click', () => {
        status.textContent = '正在回到原队列…';
        void endRoaming().then(refresh);
    });
    statusRow.append(status, endButton);
    section.appendChild(statusRow);

    const refresh = (): void => {
        const state = getRoamState();
        if (state.active && state.scene) {
            status.textContent = `漫游中：${ROAM_SCENE_NAMES[state.scene]} · 已播 ${state.played} 首`;
            endButton.hidden = false;
            sceneButtons.forEach((button) => {
                button.classList.toggle('is-active', button.dataset.scene === state.scene);
            });
        } else {
            status.textContent = '选个场景开始漫游。';
            endButton.hidden = true;
            sceneButtons.forEach((button) => {
                button.classList.remove('is-active');
            });
        }
    };
    onRoamChange(refresh);
    refresh();
    return section;
}

function renderPerfModeSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'zx-appearance-card';

    const row = document.createElement('div');
    row.className = 'zx-appearance-row zx-perf-row';
    const icon = document.createElement('span');
    icon.className = 'zx-rain-icon';
    icon.textContent = '⏱';
    row.appendChild(icon);
    const text = document.createElement('span');
    text.className = 'zx-appearance-row-text';
    const name = document.createElement('b');
    name.textContent = '轻装模式';
    const desc = document.createElement('p');
    desc.textContent = '关毛玻璃模糊、卡片阴影与呼吸/入场动效，流畅省电优先';
    text.append(name, desc);
    row.appendChild(text);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'zx-switch';
    toggle.setAttribute('role', 'switch');
    const refresh = (): void => {
        const on = loadPerfMode();
        toggle.classList.toggle('on', on);
        toggle.setAttribute('aria-checked', String(on));
    };
    toggle.addEventListener('click', () => {
        applyPerfMode(!loadPerfMode());
        refresh();
    });
    row.appendChild(toggle);
    section.appendChild(row);
    refresh();
    return section;
}

// 网易云扫码轮询诊断（Claude 第十七轮）：在途检查全局只许一个；
// run 全局递增，日志里两个 run 交错出现即双链并跑；上次结算时刻
// 用来算检查间隔，盖住后台冻结造成的空档。
let neteaseQrRunCounter = 0;
let neteaseQrChecksInFlight = 0;
let neteaseQrCatchUpPending = false;
let neteaseQrLastCheckSettledAt = 0;

function renderNeteaseLoginBlock(onState?: (loggedIn: boolean) => void): HTMLElement {
    const box = document.createElement('div');
    box.className = 'login-block';

    const head = document.createElement('div');
    head.className = 'login-head';
    const tile = document.createElement('span');
    tile.className = 'login-tile';
    tile.textContent = '网';
    head.appendChild(tile);
    const title = document.createElement('h3');
    title.textContent = '网易云';
    head.appendChild(title);
    box.appendChild(head);

    const body = document.createElement('div');
    box.appendChild(body);

    let pollTimer: number | undefined;
    let currentKey = '';
    // 轮询代次令牌：每次 startQr 换一个新对象；stopPoll 置空。
    // 旧流程里已发出的请求回来时若令牌已换，一律丢弃——防止一次重复
    // 触发产生两个取码、旧 tick 杀掉新轮询器这类竞态（Claude 实验 2 的一类）。
    let qrToken: object | null = null;
    // 当前码生成时刻（毫秒）：801 状态里显示“码已生成 Xs”，让短命码
    // 在界面上就能看出来，不用翻日志算。
    let keyBornAt = 0;
    // 上次轮询完成时刻（毫秒）：回前台时若离上次轮询已久，说明切出
    // 去期间计时器被冻结，再约一次补查，盖住网络未恢复的空查。
    let lastPollDoneAt = 0;
    // 本次取码流程的编号（全局递增）：日志里两个 run 交错出现即双链并跑。
    let qrRunId = 0;
    let qrVisibilityHandler: (() => void) | null = null;
    const stopPoll = (): void => {
        if (pollTimer !== undefined) {
            window.clearTimeout(pollTimer);
            pollTimer = undefined;
        }
        if (qrVisibilityHandler) {
            document.removeEventListener('visibilitychange', qrVisibilityHandler);
            qrVisibilityHandler = null;
        }
        qrToken = null;
    };

    const renderLoggedOut = (notice?: string): void => {
        onState?.(false);
        stopPoll();
        body.replaceChildren();
        if (notice) {
            const note = document.createElement('p');
            note.className = 'login-notice';
            note.textContent = notice;
            body.appendChild(note);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'login-btn login-btn-primary';
        button.textContent = '登录网易云';
        button.addEventListener('click', () => {
            void startQr();
        });
        body.appendChild(button);
    };

    const renderLoggedIn = (session: NeteaseSession): void => {
        onState?.(true);
        stopPoll();
        body.replaceChildren();
        const row = document.createElement('div');
        row.className = 'login-row';
        if (session.avatarUrl) {
            const avatar = document.createElement('img');
            avatar.className = 'login-avatar';
            avatar.src = session.avatarUrl.replace(/^http:/, 'https:');
            avatar.alt = '';
            row.appendChild(avatar);
        }
        const dot = document.createElement('span');
        dot.className = 'login-status-dot';
        row.appendChild(dot);
        const name = document.createElement('span');
        name.textContent = session.nickname;
        row.appendChild(name);
        const logout = document.createElement('button');
        logout.type = 'button';
        logout.className = 'login-btn';
        logout.textContent = '退出登录';
        logout.addEventListener('click', () => {
            clearNeteaseSession();
            renderLoggedOut();
        });
        row.appendChild(logout);
        body.appendChild(row);
    };

    const startQr = async (auto = false, expiredNotice = false): Promise<void> => {
        stopPoll();
        const token = {};
        qrToken = token;
        qrRunId = ++neteaseQrRunCounter;
        body.replaceChildren();
        const status = document.createElement('p');
        status.className = 'login-notice';
        status.textContent = expiredNotice ? '二维码已过期，正在换新码…' : '正在获取二维码…';
        body.appendChild(status);
        let key: string;
        // 取码原因记下来：短命码死时若对得上另一次取码时间，就是被顶掉；
        // 对不上，顶掉说就不成立。
        console.log(`[Netease] 取码 run=${qrRunId} 原因=${auto ? (expiredNotice ? '过期自动' : '自动') : '手动'}`);
        try {
            key = await fetchQrKey();
        } catch {
            // 取码期间已有新流程开始时，旧流程不再碰界面（新流程已重建了 body）。
            if (token !== qrToken) {
                return;
            }
            status.textContent = '拿不到登录二维码，请稍后重试';
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'login-btn';
            retry.textContent = '重新获取';
            retry.addEventListener('click', () => {
                void startQr();
            });
            body.appendChild(retry);
            return;
        }
        if (token !== qrToken) {
            return;
        }
        currentKey = key;
        keyBornAt = Date.now();
        console.log('[Netease] 二维码已生成，等待扫码');
        status.textContent = '用网易云 App 扫码登录';
        // 在网易云 App 里打开确认（Claude 2026-10-25 绕过办法）：把二维码
        // 的链接直接发 ACTION_VIEW，系统若把该域名路由给网易云 App，
        // 就直接进 App 内确认页，不用相机、不用切屏，短命码也够用。
        // 自动换新码会重建整个 body，按钮每次都跟着新 key 重建。
        const makeOpenInAppButton = (): HTMLButtonElement => {
            const openInApp = document.createElement('button');
            openInApp.type = 'button';
            openInApp.className = 'login-btn';
            openInApp.textContent = '在网易云 App 里打开确认';
            openInApp.addEventListener('click', () => {
                openInApp.disabled = true;
                void (async () => {
                    try {
                        const handled = await openExternalUrl(qrContentUrl(key));
                        console.log(
                            handled
                                ? '[Netease] 已调起外部打开（网易云 App 或浏览器）'
                                : '[Netease] 无应用可处理该链接，只能扫码'
                        );
                    } catch {
                        console.log('[Netease] 无应用可处理该链接，只能扫码');
                    } finally {
                        openInApp.disabled = false;
                    }
                })();
            });
            return openInApp;
        };
        const qr = document.createElement('img');
        qr.className = 'login-qr';
        qr.src = qrImageUrl(key);
        qr.alt = '网易云登录二维码';
        qr.addEventListener('error', () => {
            if (token !== qrToken) {
                return;
            }
            stopPoll();
            status.textContent = '二维码图片加载失败，请检查网络后点刷新重试';
            body.appendChild(makeOpenInAppButton());
            const refresh = document.createElement('button');
            refresh.type = 'button';
            refresh.className = 'login-btn';
            refresh.textContent = '刷新二维码';
            refresh.addEventListener('click', () => {
                void startQr();
            });
            body.appendChild(refresh);
        });
        qr.addEventListener('load', () => {
            if (token !== qrToken) {
                return;
            }
            console.log(`[Netease] 二维码图已载入 图=${key.slice(0, 6)} 轮询=${currentKey.slice(0, 6)}`);
        });
        body.appendChild(qr);
        body.appendChild(makeOpenInAppButton());
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'login-btn';
        cancel.textContent = '取消';
        cancel.addEventListener('click', () => {
            renderLoggedOut();
        });
        body.appendChild(cancel);
        let lastPollCode = 0;
        const tick = async (source: string): Promise<void> => {
            // 旧流程的 tick（新流程已开始、或已停）直接丢弃，不碰状态；
            // 丢弃也要记一行，否则 802/803 被静默丢掉永远看不出来。
            if (token !== qrToken) {
                console.log(`[Netease] 检查 run=${qrRunId} 码=${currentKey.slice(0, 6)} 源=${source} 结果=未发 处理=丢弃`);
                return;
            }
            // 全局只许一个检查在途：回前台补查不跟定时检查抢跑，排队等。
            if (neteaseQrChecksInFlight > 0) {
                if (source !== '定时') {
                    neteaseQrCatchUpPending = true;
                }
                return;
            }
            const checkedKey = currentKey;
            const sentAt = Date.now();
            const gapMs = neteaseQrLastCheckSettledAt > 0 ? sentAt - neteaseQrLastCheckSettledAt : 0;
            const inFlightAtSend = neteaseQrChecksInFlight + 1;
            neteaseQrChecksInFlight += 1;
            let result;
            try {
                result = await checkQr(checkedKey);
            } catch (error) {
                // 网络/HTTP 失败才重试；8821 已是 checkQr 返回的终态，不走这里。
                const reason = qrFailureReason(error);
                console.log(`[Netease] 检查 run=${qrRunId} 码=${checkedKey.slice(0, 6)} 源=${source} 耗时=${Date.now() - sentAt}ms 距上次=${gapMs}ms 结果=异常(${reason}) 在途=${inFlightAtSend} 处理=${token !== qrToken ? '丢弃' : '正常'}`);
                if (token === qrToken) {
                    status.textContent = `查询失败（${reason}），正在重试…`;
                }
                return;
            } finally {
                neteaseQrChecksInFlight -= 1;
                neteaseQrLastCheckSettledAt = Date.now();
                lastPollDoneAt = Date.now();
                if (neteaseQrCatchUpPending) {
                    neteaseQrCatchUpPending = false;
                    void tick('补查');
                }
            }
            lastPollCode = result.code;
            // 每查必记一行：801 不记、丢弃不记，H1/H2/H3 根本分不出来。
            // 处理：正常；丢弃（过期/等待/拒绝且流程已换代）；旧已扫/旧确认
            // （802/803 永不丢：哪怕流程已换代，确认也不能丢）。
            const stale = token !== qrToken;
            let handling = '正常';
            if (stale) {
                if (result.code === 802) {
                    handling = '旧已扫';
                } else if (result.code === 803) {
                    handling = '旧确认';
                } else {
                    handling = '丢弃';
                }
            }
            console.log(`[Netease] 检查 run=${qrRunId} 码=${checkedKey.slice(0, 6)} 源=${source} 耗时=${Date.now() - sentAt}ms 距上次=${gapMs}ms 结果=${result.code} 在途=${inFlightAtSend} 处理=${handling}`);
            if (stale && result.code !== 802 && result.code !== 803) {
                return;
            }
            if (result.code === 801) {
                status.textContent = keyBornAt
                    ? `等待扫码（码已生成 ${Math.floor((Date.now() - keyBornAt) / 1000)}s）`
                    : '等待扫码';
            } else if (result.code === 802) {
                status.textContent = '已扫码，请在手机上确认';
            } else if (result.code === 800) {
                // 码过期就停，不再静默换新码（Folia 同款：过期只报过期，
                // 由用户手动重新获取）。静默换码会在用户正在 App 里确认
                // 旧码时把轮询切到新码：旧码的确认落了地（授权设备+1），
                // 新码却永远等不到 803，表现就是“扫码不成功但设备会加”。
                stopPoll();
                status.textContent = '二维码已过期，点按重新获取';
                const refresh = document.createElement('button');
                refresh.type = 'button';
                refresh.className = 'login-btn';
                refresh.textContent = '刷新二维码';
                refresh.addEventListener('click', () => {
                    void startQr();
                });
                body.appendChild(refresh);
            } else if (result.code === 8821) {
                // 这个码已被拒绝：停掉轮询（继续轮同一码只会一直 8821），
                // 给换新码按钮，不自动刷码以免无意义循环。
                stopPoll();
                status.textContent = '扫码被拒绝';
                const hint = document.createElement('p');
                hint.className = 'login-hint';
                hint.textContent = '这次扫码被网易云拒绝了，换个新码再扫一次。';
                body.appendChild(hint);
                const refresh = document.createElement('button');
                refresh.type = 'button';
                refresh.className = 'login-btn';
                refresh.textContent = '换新码重新扫';
                refresh.addEventListener('click', () => {
                    void startQr();
                });
                body.appendChild(refresh);
            } else if (result.code === 803) {
                stopPoll();
                if (result.session) {
                    saveNeteaseSession(result.session);
                    renderLoggedIn(result.session);
                } else {
                    status.textContent = '登录凭证不完整，请重新扫码';
                    const refresh = document.createElement('button');
                    refresh.type = 'button';
                    refresh.className = 'login-btn';
                    refresh.textContent = '刷新二维码';
                    refresh.addEventListener('click', () => {
                        void startQr();
                    });
                    body.appendChild(refresh);
                }
            }
        };
        // 从网易云 App 切回来时立刻查一次，不等 3 秒间隔：切出去期间
        // 计时器可能被系统节流，回来不补查就会错过 803、只剩过期。
        qrVisibilityHandler = () => {
            if (document.visibilityState === 'visible') {
                void tick('回前台');
                // 切出去期间计时器可能被系统冻结（00:54 授权成功却没
                // 拿到 803 就是这么错过的）：上次轮询是很久以前时，
                // 再约一次补查，盖住回前台瞬间网络还没恢复的那次空查。
                if (Date.now() - lastPollDoneAt > 20000) {
                    window.setTimeout(() => {
                        if (qrToken === token) {
                            void tick('补查');
                        }
                    }, 2000);
                }
            }
        };
        document.addEventListener('visibilitychange', qrVisibilityHandler);
        // 自调度链：Folia 同款 2 秒一查（802 已扫码待确认后 1.5 秒快查，
        // 抢在用户点确认后第一时间拿到 803）；上轮跑完才约下轮，不重叠。
        // 链的代次用本轮 token 守：新流程开始后旧链的 finally 看到令牌
        // 已换就不再续约，不会双链并跑。
        const armPoll = (): void => {
            pollTimer = window.setTimeout(() => {
                void tick('定时').finally(() => {
                    if (qrToken === token) {
                        armPoll();
                    }
                });
            }, lastPollCode === 802 ? 1500 : 2000);
        };
        armPoll();
    };

    const stored = loadNeteaseSession();
    if (stored) {
        // 先按已登录渲染，后台再校验；校验过期才清掉并提示重新登录，
        // 网络异常不断言，保留已登录视图。
        renderLoggedIn(stored);
        void validateStoredSession().then((validity) => {
            console.log(
                `[Netease] 会话校验：${validity === 'valid' ? '有效' : validity === 'expired' ? '已过期' : validity === 'none' ? '无会话' : '状态未知'}`
            );
            if (validity === 'expired' && loadNeteaseSession()?.cookie === stored.cookie) {
                renderLoggedOut('登录已过期，请重新登录');
            }
        });
    } else {
        renderLoggedOut();
    }
    return box;
}

function renderYtmLoginBlock(onState?: (loggedIn: boolean) => void): HTMLElement {
    const box = document.createElement('div');
    box.className = 'login-block';

    const head = document.createElement('div');
    head.className = 'login-head';
    const tile = document.createElement('span');
    tile.className = 'login-tile';
    tile.textContent = 'Y';
    head.appendChild(tile);
    const title = document.createElement('h3');
    title.textContent = 'YouTube Music';
    head.appendChild(title);
    box.appendChild(head);

    const body = document.createElement('div');
    box.appendChild(body);

    const renderLoggedOut = (notice?: string): void => {
        onState?.(false);
        body.replaceChildren();
        if (notice) {
            const note = document.createElement('p');
            note.className = 'login-notice';
            note.textContent = notice;
            body.appendChild(note);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'login-btn login-btn-primary';
        button.textContent = '登录 YouTube Music';
        button.addEventListener('click', () => {
            body.replaceChildren();
            const waiting = document.createElement('p');
            waiting.className = 'login-notice';
            waiting.textContent = '登录页已打开，完成或取消后自动返回…';
            body.appendChild(waiting);
            void signInYtm().then((result) => {
                if (result.ok) {
                    renderLoggedIn();
                } else if (result.cancelled) {
                    renderLoggedOut();
                } else {
                    renderLoggedOut(result.message ?? 'YTM 登录失败');
                }
            });
        });
        body.appendChild(button);
        const hint = document.createElement('p');
        hint.className = 'login-hint';
        hint.textContent = '用 YouTube 账号登录；不登录也能搜歌听歌。';
        body.appendChild(hint);
    };

    const renderLoggedIn = (): void => {
        onState?.(true);
        body.replaceChildren();
        const row = document.createElement('div');
        row.className = 'login-row';
        const dot = document.createElement('span');
        dot.className = 'login-status-dot';
        row.appendChild(dot);
        const name = document.createElement('span');
        // 账号名没有可验证的直连端点，不编名字，只标已登录态。
        name.textContent = '已登录 YouTube Music';
        row.appendChild(name);
        const logout = document.createElement('button');
        logout.type = 'button';
        logout.className = 'login-btn';
        logout.textContent = '退出登录';
        logout.addEventListener('click', () => {
            clearYtmSession();
            renderLoggedOut();
        });
        row.appendChild(logout);
        body.appendChild(row);
    };

    if (loadYtmSession()) {
        renderLoggedIn();
    } else {
        renderLoggedOut();
    }
    return box;
}

// 海报模块（0.1.42）：每源页只放本源那一组海报，不再三组摊开。
// 海报模式（海报墙／卡片／3D 架）是全局值，存在 zx_poster_layout_v1，
// 各页模块共用，任何一页切换都同步到已挂载的全部模块；切换只翻 data-layout，不重渲染。
// 颜色全部走 :root 变量，以后主题深浅切换只需换一套变量值，这里不用动。

// 0.1.80 海报四版全上（用户拍板“都要”）：旧海报墙/卡片/3D 架撤掉，
// 换成四版可切换布局，名字按用户要求起好听点，不再是直白的功能名。
// 磁带馆 = 玻璃磁带架，星卷 = 横向磁带卷轴，黑胶 = 黑胶唱片架，
// 巨幕 = 杂志大海报。切换仍只翻 data-layout，不重渲染。
type PosterLayout = 'tape' | 'scroll' | 'vinyl' | 'mag';

const POSTER_LAYOUT_KEY = 'zx_poster_layout_v1';

const POSTER_LAYOUTS: Array<{ id: PosterLayout; label: string }> = [
    { id: 'tape', label: '磁带馆' },
    { id: 'scroll', label: '星卷' },
    { id: 'vinyl', label: '黑胶' },
    { id: 'mag', label: '巨幕' }
];

function loadPosterLayout(): PosterLayout {
    const stored = localStorage.getItem(POSTER_LAYOUT_KEY);
    return stored === 'scroll' || stored === 'vinyl' || stored === 'mag' ? stored : 'tape';
}

let currentPosterLayout: PosterLayout = loadPosterLayout();
const posterModules = new Set<HTMLElement>();

// 0.1.80 排布工坊（我的页单独做）：每个音源的海报排布可以单独选，
// 混搭着用；没选或选“跟随全局”时，跟海报区顶部的全局开关走。
// 存 zx_poster_layout_mix_v1，形如 {"local":"vinyl","netease":"follow"}。
type PosterLayoutMixValue = PosterLayout | 'follow';
const POSTER_LAYOUT_MIX_KEY = 'zx_poster_layout_mix_v1';

function loadPosterLayoutMix(): Record<string, PosterLayoutMixValue> {
    try {
        const parsed = JSON.parse(localStorage.getItem(POSTER_LAYOUT_MIX_KEY) ?? '{}') as Record<
            string,
            unknown
        >;
        const mix: Record<string, PosterLayoutMixValue> = {};
        for (const [key, value] of Object.entries(parsed)) {
            if (value === 'follow' || value === 'tape' || value === 'scroll' || value === 'vinyl' || value === 'mag') {
                mix[key] = value;
            }
        }
        return mix;
    } catch {
        return {};
    }
}

let posterLayoutMix: Record<string, PosterLayoutMixValue> = loadPosterLayoutMix();

function resolvePosterLayout(sourceKey: string): PosterLayout {
    const picked = posterLayoutMix[sourceKey];
    return picked && picked !== 'follow' ? picked : currentPosterLayout;
}

function savePosterLayoutMix(): void {
    localStorage.setItem(POSTER_LAYOUT_MIX_KEY, JSON.stringify(posterLayoutMix));
}

function applyPosterLayoutMix(sourceKey: string, value: PosterLayoutMixValue): void {
    posterLayoutMix[sourceKey] = value;
    savePosterLayoutMix();
    for (const module of posterModules) {
        if (module.dataset.sourceKey === sourceKey) {
            module.dataset.layout = resolvePosterLayout(sourceKey);
        }
    }
}

// 海报三向开关的滑动滑块：每组开关一个，按激活按钮实测位置走；
// 页隐藏时量不到宽，跳过，等切页回来再定位。
function positionPosterThumbs(): void {
    for (const switchEl of document.querySelectorAll('.poster-layout-switch')) {
        const thumb = switchEl.querySelector('.poster-layout-thumb');
        const active = switchEl.querySelector('.poster-layout-btn.is-active');
        if (!(thumb instanceof HTMLElement) || !(active instanceof HTMLElement)) {
            continue;
        }
        if (active.offsetWidth === 0) {
            continue;
        }
        thumb.style.width = `${active.offsetWidth}px`;
        thumb.style.transform = `translateX(${active.offsetLeft}px)`;
    }
}

function renderPosterModule(definition: PosterSectionDefinition): HTMLElement {
    const module = document.createElement('section');
    module.className = 'poster-module enter';
    module.dataset.layout = resolvePosterLayout(definition.key);
    module.dataset.sourceKey = definition.key;
    posterModules.add(module);

    const head = document.createElement('div');
    head.className = 'poster-module-head';
    const label = document.createElement('h3');
    label.textContent = definition.label;
    head.appendChild(label);

    const layoutSwitch = document.createElement('div');
    layoutSwitch.className = 'poster-layout-switch';
    // 滑动滑块：垫在按钮下面，位置由 positionPosterThumbs 按激活按钮实测写。
    const layoutThumb = document.createElement('div');
    layoutThumb.className = 'poster-layout-thumb';
    layoutSwitch.appendChild(layoutThumb);
    for (const layout of POSTER_LAYOUTS) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'poster-layout-btn';
        button.dataset.layout = layout.id;
        button.textContent = layout.label;
        // 0.1.91：开关高亮跟本模块实际版式走（混搭钉住的模块不再谎报全局版式）。
        button.classList.toggle('is-active', layout.id === resolvePosterLayout(definition.key));
        button.addEventListener('click', () => {
            // 0.1.91：模块上的开关只改本模块（写本源混搭），不再只改全局——
            // 混搭钉住的模块以前点开关只动高亮、画面不动。
            applyPosterLayoutMix(definition.key, layout.id);
            for (const other of layoutSwitch.querySelectorAll('.poster-layout-btn')) {
                other.classList.toggle(
                    'is-active',
                    (other as HTMLElement).dataset.layout === layout.id
                );
            }
            requestAnimationFrame(() => {
                positionPosterThumbs();
            });
        });
        layoutSwitch.appendChild(button);
    }
    // 0.1.146：版式开关与刷新钮并成头部右侧动作组。刷新＝作废本路
    // 海报缓存后重拉（见下方 loadPosters 的 refresh 路径）。
    const headActions = document.createElement('div');
    headActions.className = 'poster-module-head-actions';
    headActions.appendChild(layoutSwitch);
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'poster-refresh-btn';
    refreshButton.textContent = '刷新';
    refreshButton.addEventListener('click', () => {
        invalidatePosterCache(definition.key);
        void loadPosters('refresh');
    });
    headActions.appendChild(refreshButton);
    head.appendChild(headActions);
    module.appendChild(head);

    const playNotice = document.createElement('p');
    playNotice.className = 'poster-notice';
    playNotice.hidden = true;
    module.appendChild(playNotice);

    const grid = document.createElement('div');
    grid.className = 'poster-grid';
    module.appendChild(grid);

    // 3D 架形态：同一路数据走共享缓存，与海报墙形态只发一次请求；
    // 层标题不画，由模块头统一展示。刷新时整体换层（旧层退订清理）。
    const shelfWrap = document.createElement('div');
    shelfWrap.className = 'poster-shelf-wrap';
    let shelfLayer = renderShelfLayer(definition, playNotice, false);
    shelfWrap.appendChild(shelfLayer);
    module.appendChild(shelfWrap);

    const notice = document.createElement('p');
    notice.className = 'poster-notice';
    notice.textContent = '正在加载…';
    module.appendChild(notice);

    const cards = new Map<string, HTMLElement>();
    const postersById = new Map<string, Poster>();
    const refreshHighlight = (state: PlaybackState): void => {
        // 简单高亮：当前曲目属于哪张海报，那张海报就高亮，不做复杂状态机。
        for (const [id, card] of cards) {
            const poster = postersById.get(id);
            const playing =
                state.track !== null &&
                poster !== undefined &&
                poster.tracks.some((track) => track.id === state.track?.id);
            card.classList.toggle('is-playing', playing);
        }
    };
    onTrackChange(refreshHighlight);
    refreshHighlight(getCurrentState());

    let hasData = false;
    let loading = false;

    // 一批海报数据落到界面上：海报墙按现行逻辑重建卡片；3D 架整体
    // 换新层（新层走同一份缓存自加载）。首次加载不换层——层与墙调
    // 的是同一次 load，层自己会画，没必要刚画好又换一层重画。
    const applyPosters = (posters: Poster[], replaceShelf: boolean): void => {
        postersById.clear();
        cards.clear();
        grid.replaceChildren();
        if (posters.length === 0) {
            hasData = false;
            notice.hidden = false;
            notice.textContent = definition.emptyNotice;
        } else {
            hasData = true;
            notice.hidden = true;
            for (const [index, poster] of posters.entries()) {
                postersById.set(poster.id, poster);
                const card = renderPosterCard(poster, playNotice);
                // 入场 rise 的 stagger：最多前 8 张，后面的不再加延迟。
                card.style.setProperty('--i', String(Math.min(index, 7)));
                cards.set(poster.id, card);
                grid.appendChild(card);
            }
        }
        refreshHighlight(getCurrentState());
        if (replaceShelf) {
            const nextLayer = renderShelfLayer(definition, playNotice, false);
            shelfWrap.replaceChildren(nextLayer);
            destroyShelfLayer(shelfLayer);
            shelfLayer = nextLayer;
        }
    };

    // 三种入口共用一条加载路：initial 首次、refresh 手动刷新（缓存已
    // 由按钮作废）、recheck 切页复查发现过期后的静默重拉。
    // 失败保留口径：已有数据时刷新／复查失败不清空旧海报，手动刷新
    // 在 notice 报原因、复查全程静默；没有旧数据（首次失败）走原
    // 路径，notice 直接报原因。
    const loadPosters = async (mode: 'initial' | 'refresh' | 'recheck'): Promise<void> => {
        if (loading) {
            return;
        }
        loading = true;
        if (mode === 'refresh') {
            refreshButton.disabled = true;
            refreshButton.textContent = '刷新中…';
        }
        if (isOffline() && definition.key !== 'local') {
            const persisted = loadPersistedPosters(definition.key);
            if (persisted && persisted.length > 0) {
                applyPosters(persisted, mode !== 'initial');
                notice.textContent = '脱机中 · 已显示上次缓存';
            } else {
                notice.textContent = '脱机中';
            }
            notice.hidden = false;
            loading = false;
            if (mode === 'refresh') {
                refreshButton.disabled = false;
                refreshButton.textContent = '刷新';
            }
            return;
        }
        // 冷启动先显上次持久化缓存，再后台刷新（借鉴 NeriPlayer
        // 歌单详情缓存）；刷新失败保留缓存并提示。
        if (mode === 'initial') {
            const persisted = loadPersistedPosters(definition.key);
            if (persisted && persisted.length > 0) {
                applyPosters(persisted, false);
                try {
                    const fresh = await definition.load();
                    if (fresh.length > 0) {
                        applyPosters(fresh, true);
                    }
                } catch {
                    notice.hidden = false;
                    notice.textContent = '已显示上次缓存';
                } finally {
                    loading = false;
                }
                return;
            }
        }
        try {
            const posters = await definition.load();
            applyPosters(posters, mode !== 'initial');
        } catch (error) {
            const reason = friendlyPosterError(definition, error);
            if (!hasData) {
                console.warn(`[Poster] ${definition.label} 加载失败：${reason}`);
                notice.hidden = false;
                notice.textContent = reason;
            } else if (mode === 'refresh') {
                notice.hidden = false;
                notice.textContent = '已显示上次缓存';
            }
            // recheck 失败：旧海报留着，什么都不显示，下次切页再试。
        } finally {
            loading = false;
            if (mode === 'refresh') {
                refreshButton.disabled = false;
                refreshButton.textContent = '刷新';
            }
        }
    };

    // 切页复查：definition.key 与 Tab id 同名（local/netease/ytm），
    // 切回本页时缓存已过期才静默重拉，没过期不发请求。
    registerTabRecheck(definition.key as HomeTabId, () => {
        if (isPosterCacheExpired(definition.key)) {
            void loadPosters('recheck');
        }
    });
    onOfflineChange((offlineNow) => {
        if (!offlineNow && definition.key !== 'local') {
            invalidatePosterCache(definition.key);
            void loadPosters('recheck');
        }
    });

    void loadPosters('initial');

    return module;
}

function renderPosterCard(poster: Poster, playNotice: HTMLElement): HTMLElement {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'poster-card';
    // 辉光取色：id 哈希色相，与占位渐变同一口径。
    card.style.setProperty('--hue', String(posterHue(poster.id)));

    const coverWrap = document.createElement('div');
    coverWrap.className = 'poster-cover-wrap';
    // 纯色占位在下层：封面缺失或加载失败时露出来，不贴图；
    // 颜色按海报 id 哈希（Folia 式），每张不同。
    const placeholder = document.createElement('div');
    placeholder.className = 'poster-cover-placeholder';
    placeholder.style.background = posterFallbackBackground(poster.id);
    coverWrap.appendChild(placeholder);
    if (poster.coverUrl) {
        // 特性位（海报墙首张）用的模糊背：同一张图放大模糊垫底，主图方形居中；
        // 其它形态下 CSS 把它藏起来，不额外发请求（同地址走缓存）。
        const blur = document.createElement('img');
        blur.className = 'poster-cover-blur';
        blur.referrerPolicy = 'no-referrer';
        blur.src = poster.coverUrl;
        blur.alt = '';
        blur.onerror = () => {
            blur.remove();
        };
        coverWrap.appendChild(blur);
        const cover = document.createElement('img');
        cover.className = 'poster-cover';
        cover.referrerPolicy = 'no-referrer';
        cover.src = poster.coverUrl;
        cover.alt = '';
        cover.onerror = () => {
            cover.remove();
            blur.remove();
        };
        coverWrap.appendChild(cover);
    }
    card.appendChild(coverWrap);

    // 标题区：海报墙小卡压在图底渐变上（absolute），特性位与卡片模式
    // 落在图下底栏里（static），形态切换只靠 CSS，不动 DOM。
    const overlay = document.createElement('div');
    overlay.className = 'poster-overlay';

    const text = document.createElement('div');
    text.className = 'poster-text';

    const title = document.createElement('div');
    title.className = 'poster-title';
    title.textContent = poster.title;
    text.appendChild(title);

    if (poster.subtitle) {
        const subtitle = document.createElement('div');
        subtitle.className = 'poster-subtitle';
        subtitle.textContent = poster.subtitle;
        text.appendChild(subtitle);
    }

    const count = document.createElement('span');
    count.className = 'poster-count';
    count.textContent = `${poster.tracks.length} 首`;
    text.appendChild(count);

    overlay.appendChild(text);

    // 卡片模式底栏里的幽灵播放圆（纯视觉，整卡点击即播放；海报墙形态不显示）。
    const playDot = document.createElement('span');
    playDot.className = 'poster-play';
    playDot.textContent = '▶';
    overlay.appendChild(playDot);

    card.appendChild(overlay);

    // 磁带馆形态的小窗：纯装饰，两轴 + 磁带条，只在磁带馆形态下显示。
    const tape = document.createElement('div');
    tape.className = 'poster-tape';
    tape.setAttribute('aria-hidden', 'true');
    const reelLeft = document.createElement('span');
    reelLeft.className = 'poster-reel';
    const tapeBar = document.createElement('span');
    tapeBar.className = 'poster-tape-bar';
    const reelRight = document.createElement('span');
    reelRight.className = 'poster-reel';
    tape.append(reelLeft, tapeBar, reelRight);
    card.appendChild(tape);

    // 第 2 项：网易云榜单转存——海报卡片右上角“存为歌单”，点后调歌单
    // 详情取全量曲目（海报本身只带前 20 首），再进整组加入歌单 sheet。
    // 只有网易云榜单海报（id 形如 netease-chart:<歌单 id>）才挂；卡片
    // 本身就是 <button>，这里用 span 做控件、点按阻止冒泡，免得触发播放。
    const chartId = poster.id.startsWith('netease-chart:')
        ? Number(poster.id.slice('netease-chart:'.length))
        : NaN;
    if (Number.isFinite(chartId) && chartId > 0) {
        const save = document.createElement('span');
        save.className = 'poster-save';
        save.setAttribute('role', 'button');
        save.textContent = '存为歌单';
        let saving = false;
        save.addEventListener('click', (event) => {
            event.stopPropagation();
            event.preventDefault();
            if (saving) {
                return;
            }
            saving = true;
            save.classList.add('is-busy');
            save.textContent = '转存中…';
            void (async () => {
                try {
                    const tracks = await fetchNeteasePlaylistTracks(chartId);
                    if (tracks.length === 0) {
                        playNotice.textContent = '这个榜单是空的';
                        playNotice.hidden = false;
                        return;
                    }
                    playNotice.hidden = true;
                    openPickPlaylistForTracks(tracks);
                } catch (error) {
                    playNotice.textContent =
                        error instanceof Error ? error.message : '网易云歌单暂时拿不到，请稍后重试';
                    playNotice.hidden = false;
                } finally {
                    saving = false;
                    save.classList.remove('is-busy');
                    save.textContent = '存为歌单';
                }
            })();
        });
        card.appendChild(save);
    }

    card.addEventListener('click', () => {
        void (async () => {
            try {
                await playQueue(poster.tracks, 0);
                playNotice.hidden = true;
            } catch (error) {
                playNotice.textContent = friendlyPlayError(error);
                playNotice.hidden = false;
            }
        })();
    });

    return card;
}

// 音源区（0.1.42）：页头由 Tab 页自己画，这里只出吸顶搜索＋提示＋歌曲行；
// onQuery 供 Tab 页在有查询时把海报区收成细条。返回搜索框给 Tab 再点回顶时聚焦。
// 0.1.87 私藏（原我的导入）：本地页在全量扫描之外另建的分组。用户从扫描结果里勾选
// 歌曲导进来，分组只显示自己挑的；删除只删芷湘的库记录，文件不动，可重新导入。
function renderMyImportsSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section';

    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '私藏';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = '亲手挑的歌 · 删除只删库记录不删文件';
    head.appendChild(sub);
    section.appendChild(head);

    const importButton = document.createElement('button');
    importButton.type = 'button';
    importButton.className = 'login-btn';
    importButton.textContent = '导入歌曲';
    section.appendChild(importButton);

    const playAll = document.createElement('button');
    playAll.type = 'button';
    playAll.className = 'login-btn';
    playAll.textContent = '▶ 播放全部';
    playAll.disabled = true;
    section.appendChild(playAll);

    const openPageButton = document.createElement('button');
    openPageButton.type = 'button';
    openPageButton.className = 'login-btn';
    openPageButton.textContent = '打开列表 ›';
    openPageButton.disabled = true;
    section.appendChild(openPageButton);

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.textContent = '正在加载…';
    section.appendChild(notice);

    let tracks: Track[] = [];
    const resolve = async (): Promise<Track[]> => {
        const ids = loadMyImportIds();
        if (ids.length === 0) {
            return [];
        }
        const scanned = await localSource.search('');
        const byId = new Map(scanned.map((track) => [track.id, track]));
        const resolved: Track[] = [];
        for (const id of ids) {
            const track = byId.get(id);
            if (track) {
                resolved.push(track);
            }
        }
        return resolved;
    };
    const refresh = async (): Promise<void> => {
        try {
            tracks = await resolve();
        } catch {
            notice.textContent = '私藏暂时加载不出来，请稍后再试';
            playAll.disabled = true;
            openPageButton.disabled = true;
            return;
        }
        if (tracks.length === 0) {
            notice.textContent = '还没有导入的歌，点导入歌曲从扫描结果里挑';
            playAll.disabled = true;
            openPageButton.disabled = true;
            return;
        }
        notice.textContent = `共 ${tracks.length} 首`;
        playAll.disabled = false;
        openPageButton.disabled = false;
    };
    const openPicker = (): void => {
        const page = document.createElement('div');
        page.className = 'daily-page';
        const pageHead = document.createElement('div');
        pageHead.className = 'daily-page-head';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'daily-page-back';
        back.textContent = '返回';
        back.addEventListener('click', () => {
            page.remove();
        });
        pageHead.appendChild(back);
        const pageTitle = document.createElement('h2');
        pageTitle.textContent = '导入歌曲';
        pageHead.appendChild(pageTitle);
        page.appendChild(pageHead);
        const pageSub = document.createElement('p');
        pageSub.className = 'daily-page-sub';
        pageSub.textContent = '从扫描结果里勾选，导入到私藏';
        page.appendChild(pageSub);
        const confirmButton = document.createElement('button');
        confirmButton.type = 'button';
        confirmButton.className = 'login-btn';
        confirmButton.textContent = '确认导入';
        confirmButton.disabled = true;
        page.appendChild(confirmButton);
        const pageNotice = document.createElement('p');
        pageNotice.className = 'source-notice';
        pageNotice.textContent = '正在扫描本地歌曲…';
        page.appendChild(pageNotice);
        const trackList = document.createElement('ul');
        trackList.className = 'track-list';
        page.appendChild(trackList);
        document.body.appendChild(page);
        void (async () => {
            let scanned: Track[];
            try {
                scanned = await localSource.search('');
            } catch {
                pageNotice.textContent = '扫描失败，请确认已授予读取音频文件的权限后重试';
                return;
            }
            if (scanned.length === 0) {
                pageNotice.textContent = '本地还没有扫描到歌曲';
                return;
            }
            pageNotice.textContent = `共 ${scanned.length} 首`;
            const imported = new Set(loadMyImportIds());
            const selected = new Set<string>();
            const updateConfirm = (): void => {
                confirmButton.disabled = selected.size === 0;
                confirmButton.textContent =
                    selected.size === 0 ? '确认导入' : `确认导入（${selected.size} 首）`;
            };
            for (const track of scanned) {
                const row = document.createElement('li');
                row.className = 'track-row';
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.checked = imported.has(track.id);
                box.disabled = imported.has(track.id);
                box.addEventListener('change', () => {
                    if (box.checked) {
                        selected.add(track.id);
                    } else {
                        selected.delete(track.id);
                    }
                    updateConfirm();
                });
                const text = document.createElement('span');
                text.className = 'track-row-text';
                text.textContent = imported.has(track.id)
                    ? `${track.title} — ${track.artist}（已导入）`
                    : `${track.title} — ${track.artist}`;
                row.append(box, text);
                trackList.appendChild(row);
            }
            confirmButton.addEventListener('click', () => {
                addMyImportIds([...selected]);
                page.remove();
                void refresh();
            });
        })();
    };
    const openListPage = (): void => {
        if (tracks.length === 0) {
            return;
        }
        const page = document.createElement('div');
        page.className = 'daily-page';
        const pageHead = document.createElement('div');
        pageHead.className = 'daily-page-head';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'daily-page-back';
        back.textContent = '返回';
        back.addEventListener('click', () => {
            page.remove();
        });
        pageHead.appendChild(back);
        const pageTitle = document.createElement('h2');
        pageTitle.textContent = '私藏';
        pageHead.appendChild(pageTitle);
        page.appendChild(pageHead);
        const pagePlayAll = document.createElement('button');
        pagePlayAll.type = 'button';
        pagePlayAll.className = 'login-btn';
        pagePlayAll.textContent = '▶ 播放全部';
        pagePlayAll.addEventListener('click', () => {
            void playQueue(tracks, 0);
        });
        page.appendChild(pagePlayAll);
        const pageNotice = document.createElement('p');
        pageNotice.className = 'source-notice';
        pageNotice.textContent = `共 ${tracks.length} 首`;
        page.appendChild(pageNotice);
        const trackList = document.createElement('ul');
        trackList.className = 'track-list';
        page.appendChild(trackList);
        const renderList = (): void => {
            trackList.replaceChildren();
            pageNotice.textContent = `共 ${tracks.length} 首`;
            tracks.forEach((track, index) => {
                const row = document.createElement('li');
                row.className = 'track-row';
                const text = document.createElement('span');
                text.className = 'track-row-text';
                text.textContent = `${track.title} — ${track.artist}`;
                text.addEventListener('click', () => {
                    void playQueue(tracks, index);
                });
                const del = document.createElement('button');
                del.type = 'button';
                del.className = 'login-btn';
                del.textContent = '✕ 删除';
                del.addEventListener('click', () => {
                    // 只删芷湘库记录，文件不动；删完列表与卡片计数同步刷新。
                    removeMyImportId(track.id);
                    tracks = tracks.filter((item) => item.id !== track.id);
                    renderList();
                    void refresh();
                });
                row.append(text, del);
                trackList.appendChild(row);
            });
        };
        renderList();
        document.body.appendChild(page);
    };
    importButton.addEventListener('click', openPicker);
    playAll.addEventListener('click', () => {
        if (tracks.length > 0) {
            void playQueue(tracks, 0);
        }
    });
    openPageButton.addEventListener('click', openListPage);
    void refresh();
    return section;
}

// 词图写回（0.1.106）：把联网匹配到的歌词和封面写到歌旁边（同目录
// 同名 .lrc/.jpg），不动原文件；已有文件的歌跳过不覆盖。写之前须授予
// 所有文件访问权限，没开时只提示、不写。
// 0.1.109 自建歌单：我的页里的卡片（建歌单／播整单／点行进详情）。
function renderPlaylistsSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section';

    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '我的歌单';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = '自己建的歌单 · 本地/网易云/YTM/B站都能放 · 删歌单不删歌';
    head.appendChild(sub);
    section.appendChild(head);

    const createButton = document.createElement('button');
    createButton.type = 'button';
    createButton.className = 'login-btn';
    createButton.textContent = '＋ 新建歌单';
    section.appendChild(createButton);

    const createRow = document.createElement('div');
    createRow.className = 'pl-create-row';
    createRow.hidden = true;
    const createInput = document.createElement('input');
    createInput.type = 'text';
    createInput.className = 'pl-create-input';
    createInput.placeholder = '歌单名字';
    createInput.maxLength = 40;
    const createOk = document.createElement('button');
    createOk.type = 'button';
    createOk.className = 'login-btn';
    createOk.textContent = '✓';
    const createCancel = document.createElement('button');
    createCancel.type = 'button';
    createCancel.className = 'login-btn';
    createCancel.textContent = '✕';
    createRow.append(createInput, createOk, createCancel);
    section.appendChild(createRow);

    // 第 5 项：自建歌单 JSON 导出／导入——导出全部歌单到下载目录；
    // 导入先解析校验、逐条标出问题再确认，确认前什么都不写。
    // 选文件走歌词备份同款隐藏 <input type=file>，不新要权限。
    const ioRow = document.createElement('div');
    ioRow.className = 'pl-io-row';
    const exportJsonButton = document.createElement('button');
    exportJsonButton.type = 'button';
    exportJsonButton.className = 'login-btn';
    exportJsonButton.textContent = '导出 JSON';
    const importJsonButton = document.createElement('button');
    importJsonButton.type = 'button';
    importJsonButton.className = 'login-btn';
    importJsonButton.textContent = '导入 JSON';
    ioRow.append(exportJsonButton, importJsonButton);
    section.appendChild(ioRow);

    const playlistFileInput = document.createElement('input');
    playlistFileInput.type = 'file';
    playlistFileInput.accept = '.json,application/json';
    playlistFileInput.hidden = true;
    section.appendChild(playlistFileInput);

    const ioNotice = document.createElement('p');
    ioNotice.className = 'source-notice';
    ioNotice.hidden = true;
    section.appendChild(ioNotice);

    const previewBox = document.createElement('div');
    previewBox.className = 'pl-import-preview';
    previewBox.hidden = true;
    section.appendChild(previewBox);

    let pendingImport: PlaylistImportPreview | null = null;
    const setIoBusy = (busy: boolean): void => {
        exportJsonButton.disabled = busy;
        importJsonButton.disabled = busy;
    };
    const closePreview = (): void => {
        pendingImport = null;
        previewBox.hidden = true;
    };
    const showIoNotice = (text: string): void => {
        ioNotice.textContent = text;
        ioNotice.hidden = false;
    };
    const renderImportPreview = (preview: PlaylistImportPreview): void => {
        previewBox.replaceChildren();
        const summary = document.createElement('p');
        summary.className = 'source-notice';
        const sourceParts = (Object.keys(preview.sourceCounts) as Array<keyof typeof preview.sourceCounts>)
            .filter((source) => preview.sourceCounts[source] > 0)
            .map((source) => `${playlistSourceLabel(source)} ${preview.sourceCounts[source]} 首`);
        summary.textContent =
            `文件里有 ${preview.filePlaylists} 个歌单、共 ${preview.totalTracks} 首：` +
            `可导入 ${preview.validTracks} 首` +
            (sourceParts.length > 0 ? `（${sourceParts.join(' · ')}）` : '') +
            `，${preview.invalid.length} 首有问题、${preview.duplicates.length} 首重复` +
            (preview.skippedPlaylists.length > 0 ? `，${preview.skippedPlaylists.length} 个歌单整单跳过` : '') +
            '。确认后按下面名字新建歌单导入。';
        previewBox.appendChild(summary);
        const targetLine = document.createElement('p');
        targetLine.className = 'source-notice';
        targetLine.textContent =
            '新建歌单：' +
            preview.targets
                .map((target) =>
                    target.targetName === target.sourceName
                        ? `「${target.targetName}」（${target.tracks.length} 首）`
                        : `「${target.sourceName}」→「${target.targetName}」（${target.tracks.length} 首，已有同名）`
                )
                .join('、');
        previewBox.appendChild(targetLine);
        const issueLines: string[] = [
            ...preview.invalid.map(
                (issue) => `「${issue.playlistName}」${issue.title}：${issue.reason}`
            ),
            ...preview.duplicates.map(
                (issue) => `「${issue.playlistName}」${issue.title}：${issue.reason}`
            ),
            ...preview.skippedPlaylists.map(
                (skipped) => `歌单「${skipped.name}」：${skipped.reason}`
            )
        ];
        if (issueLines.length > 0) {
            const issueList = document.createElement('ul');
            issueList.className = 'pl-import-list';
            for (const line of issueLines) {
                const item = document.createElement('li');
                item.textContent = line;
                issueList.appendChild(item);
            }
            previewBox.appendChild(issueList);
        }
        const actions = document.createElement('div');
        actions.className = 'pl-import-actions';
        const confirmButton = document.createElement('button');
        confirmButton.type = 'button';
        confirmButton.className = 'login-btn';
        confirmButton.textContent = '确认导入';
        confirmButton.disabled = preview.validTracks === 0;
        const cancelButton = document.createElement('button');
        cancelButton.type = 'button';
        cancelButton.className = 'login-btn login-btn-ghost';
        cancelButton.textContent = '取消';
        actions.append(confirmButton, cancelButton);
        previewBox.appendChild(actions);
        confirmButton.addEventListener('click', () => {
            if (!pendingImport) {
                return;
            }
            const result = applyPlaylistImport(pendingImport);
            closePreview();
            showIoNotice(
                `已导入 ${result.created} 个歌单，新加 ${result.added} 首` +
                    (result.exists > 0 ? `，${result.exists} 首已在里面` : '')
            );
            refresh();
        });
        cancelButton.addEventListener('click', () => {
            closePreview();
            showIoNotice('已取消导入，什么都没改');
        });
        previewBox.hidden = false;
    };

    exportJsonButton.addEventListener('click', () => {
        void (async () => {
            setIoBusy(true);
            try {
                const result = await exportPlaylistsToDownloads();
                showIoNotice(
                    `已导出 ${result.playlists} 个歌单、${result.tracks} 首到下载目录：${result.filename}`
                );
            } catch (error) {
                showIoNotice(error instanceof Error ? error.message : '导出失败，请稍后再试');
            } finally {
                setIoBusy(false);
            }
        })();
    });
    importJsonButton.addEventListener('click', () => {
        playlistFileInput.click();
    });
    playlistFileInput.addEventListener('change', () => {
        const file = playlistFileInput.files?.[0];
        playlistFileInput.value = '';
        if (!file) {
            return;
        }
        void (async () => {
            setIoBusy(true);
            try {
                const preview = await parsePlaylistExportFile(file);
                pendingImport = preview;
                ioNotice.hidden = true;
                renderImportPreview(preview);
            } catch (error) {
                closePreview();
                showIoNotice(error instanceof Error ? error.message : '歌单文件读不出来，换个文件再试');
            } finally {
                setIoBusy(false);
            }
        })();
    });

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    section.appendChild(notice);

    const list = document.createElement('div');
    list.className = 'pl-list';
    section.appendChild(list);

    const refresh = (): void => {
        const lists = loadPlaylists();
        list.replaceChildren();
        if (lists.length === 0) {
            notice.textContent = '还没有歌单，建一个，再到各页歌曲行点 ＋ 加歌';
            return;
        }
        notice.textContent = `共 ${lists.length} 个歌单`;
        for (const playlist of lists) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'pl-row';
            const cover = playlist.tracks.find((item) => item.coverUrl)?.coverUrl;
            if (cover) {
                const img = document.createElement('img');
                img.className = 'pl-cover';
                img.referrerPolicy = 'no-referrer';
                img.src = cover;
                img.alt = '';
                img.onerror = () => {
                    img.remove();
                };
                row.appendChild(img);
            } else {
                const glyph = document.createElement('span');
                glyph.className = 'pl-glyph';
                glyph.textContent = '♪';
                row.appendChild(glyph);
            }
            const info = document.createElement('span');
            info.className = 'pl-info';
            const name = document.createElement('span');
            name.className = 'pl-name';
            name.textContent = playlist.name;
            const count = document.createElement('span');
            count.className = 'pl-count';
            count.textContent = `${playlist.tracks.length} 首`;
            info.append(name, count);
            row.appendChild(info);
            const play = document.createElement('span');
            play.className = 'pl-play-btn';
            play.textContent = '▶';
            play.addEventListener('click', (event) => {
                event.stopPropagation();
                if (playlist.tracks.length > 0) {
                    void playQueue(playlist.tracks, 0);
                }
            });
            row.appendChild(play);
            row.addEventListener('click', () => {
                openPlaylistPage(playlist.id, refresh);
            });
            list.appendChild(row);
        }
    };

    createButton.addEventListener('click', () => {
        createRow.hidden = false;
        createInput.value = '';
        createInput.focus();
    });
    createCancel.addEventListener('click', () => {
        createRow.hidden = true;
    });
    const confirmCreate = (): void => {
        const name = createInput.value.trim();
        if (!name) {
            return;
        }
        createPlaylist(name);
        createRow.hidden = true;
        refresh();
    };
    createOk.addEventListener('click', confirmCreate);
    createInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            confirmCreate();
        } else if (event.key === 'Escape') {
            createRow.hidden = true;
        }
    });
    refresh();
    return section;
}

// 0.1.109 歌单详情页：点歌播本单，✕ 只从歌单里删，改名／删除在页脚。
function openPlaylistPage(id: string, onChanged: () => void): void {
    const playlist = loadPlaylists().find((item) => item.id === id);
    if (!playlist) {
        return;
    }
    const page = document.createElement('div');
    page.className = 'daily-page';
    const pageHead = document.createElement('div');
    pageHead.className = 'daily-page-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'daily-page-back';
    back.textContent = '返回';
    back.addEventListener('click', () => {
        page.remove();
        onChanged();
    });
    pageHead.appendChild(back);
    const pageTitle = document.createElement('h2');
    pageTitle.textContent = playlist.name;
    pageHead.appendChild(pageTitle);
    page.appendChild(pageHead);
    const pageSub = document.createElement('p');
    pageSub.className = 'daily-page-sub';
    page.appendChild(pageSub);
    // 歌单调序确认条（Folia 草稿口径）：上移/下移只改内存草稿，
    // 这里点「确认保存」才落盘，「取消」或离开页面即放弃草稿。
    const orderBar = document.createElement('div');
    orderBar.className = 'pl-order-bar';
    orderBar.hidden = true;
    const orderHint = document.createElement('span');
    orderHint.className = 'pl-order-hint';
    orderHint.textContent = '顺序已改，还没保存';
    const orderConfirm = document.createElement('button');
    orderConfirm.type = 'button';
    orderConfirm.className = 'login-btn';
    orderConfirm.textContent = '确认保存';
    const orderCancel = document.createElement('button');
    orderCancel.type = 'button';
    orderCancel.className = 'login-btn';
    orderCancel.textContent = '取消';
    orderBar.append(orderHint, orderConfirm, orderCancel);
    page.appendChild(orderBar);
    const trackList = document.createElement('ul');
    trackList.className = 'track-list';
    page.appendChild(trackList);

    // 调序草稿：null 表示没改过，改过后即为当前展示的顺序；
    // 只存在内存里，确认才经 savePlaylistOrder 落盘。
    let draft: Track[] | null = null;
    orderConfirm.addEventListener('click', () => {
        if (!draft) {
            return;
        }
        if (savePlaylistOrder(id, draft)) {
            draft = null;
            renderList();
        }
    });
    orderCancel.addEventListener('click', () => {
        draft = null;
        renderList();
    });

    const renderList = (): void => {
        const current = loadPlaylists().find((item) => item.id === id);
        if (!current) {
            page.remove();
            onChanged();
            return;
        }
        pageTitle.textContent = current.name;
        pageSub.textContent = `共 ${current.tracks.length} 首 · 点歌播本单，✕ 只从歌单里删，↑↓ 调顺序（确认后才保存）`;
        orderBar.hidden = draft === null;
        const tracks = draft ?? current.tracks;
        trackList.replaceChildren();
        tracks.forEach((track, index) => {
            const row = document.createElement('li');
            row.className = 'track-row';
            if (track.coverUrl) {
                const cover = document.createElement('img');
                cover.className = 'track-cover';
                cover.referrerPolicy = 'no-referrer';
                cover.src = track.coverUrl;
                cover.alt = '';
                cover.onerror = () => {
                    cover.remove();
                };
                row.appendChild(cover);
            } else {
                const glyph = document.createElement('span');
                glyph.className = 'track-glyph';
                glyph.textContent = '♪';
                row.appendChild(glyph);
            }
            const info = document.createElement('div');
            info.className = 'track-info';
            const name = document.createElement('div');
            name.className = 'track-title';
            name.textContent = track.title;
            info.appendChild(name);
            const meta = document.createElement('div');
            meta.className = 'track-meta';
            meta.textContent = track.artist;
            info.appendChild(meta);
            row.appendChild(info);
            // 调序：↑↓ 只改内存草稿（首次点按从当前保存顺序复制一份），
            // 不直接落盘；确认条出现后点「确认保存」才写，取消即放弃。
            const moveUp = document.createElement('button');
            moveUp.type = 'button';
            moveUp.className = 'track-add-btn pl-move-btn';
            moveUp.textContent = '↑';
            moveUp.setAttribute('aria-label', '上移');
            moveUp.disabled = index === 0;
            moveUp.addEventListener('click', (event) => {
                event.stopPropagation();
                if (index === 0) {
                    return;
                }
                if (!draft) {
                    draft = [...current.tracks];
                }
                const [moved] = draft.splice(index, 1);
                if (moved) {
                    draft.splice(index - 1, 0, moved);
                }
                renderList();
            });
            const moveDown = document.createElement('button');
            moveDown.type = 'button';
            moveDown.className = 'track-add-btn pl-move-btn';
            moveDown.textContent = '↓';
            moveDown.setAttribute('aria-label', '下移');
            moveDown.disabled = index === tracks.length - 1;
            moveDown.addEventListener('click', (event) => {
                event.stopPropagation();
                if (index >= tracks.length - 1) {
                    return;
                }
                if (!draft) {
                    draft = [...current.tracks];
                }
                const [moved] = draft.splice(index, 1);
                if (moved) {
                    draft.splice(index + 1, 0, moved);
                }
                renderList();
            });
            row.append(moveUp, moveDown);
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'track-add-btn';
            remove.textContent = '✕';
            remove.setAttribute('aria-label', '从歌单里删除');
            remove.addEventListener('click', (event) => {
                event.stopPropagation();
                if (draft) {
                    // 草稿期删歌只改草稿，确认时整单校验后一起落盘。
                    draft = draft.filter((item) => trackKey(item) !== trackKey(track));
                } else {
                    removeTrackFromPlaylist(id, trackKey(track));
                }
                renderList();
            });
            row.appendChild(remove);
            row.addEventListener('click', () => {
                void playQueue(tracks, index);
            });
            trackList.appendChild(row);
        });
    };

    const footer = document.createElement('div');
    footer.className = 'pl-footer';
    const renameButton = document.createElement('button');
    renameButton.type = 'button';
    renameButton.className = 'login-btn';
    renameButton.textContent = '改名';
    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'login-btn';
    deleteButton.textContent = '删除歌单';
    footer.append(renameButton, deleteButton);
    page.appendChild(footer);

    const renameRow = document.createElement('div');
    renameRow.className = 'pl-create-row';
    renameRow.hidden = true;
    const renameInput = document.createElement('input');
    renameInput.type = 'text';
    renameInput.className = 'pl-create-input';
    renameInput.maxLength = 40;
    const renameOk = document.createElement('button');
    renameOk.type = 'button';
    renameOk.className = 'login-btn';
    renameOk.textContent = '✓';
    const renameCancel = document.createElement('button');
    renameCancel.type = 'button';
    renameCancel.className = 'login-btn';
    renameCancel.textContent = '✕';
    renameRow.append(renameInput, renameOk, renameCancel);
    page.appendChild(renameRow);

    renameButton.addEventListener('click', () => {
        const current = loadPlaylists().find((item) => item.id === id);
        renameRow.hidden = false;
        renameInput.value = current ? current.name : '';
        renameInput.focus();
    });
    renameCancel.addEventListener('click', () => {
        renameRow.hidden = true;
    });
    const confirmRename = (): void => {
        const name = renameInput.value.trim();
        if (!name) {
            return;
        }
        renamePlaylist(id, name);
        renameRow.hidden = true;
        renderList();
    };
    renameOk.addEventListener('click', confirmRename);
    renameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            confirmRename();
        } else if (event.key === 'Escape') {
            renameRow.hidden = true;
        }
    });
    deleteButton.addEventListener('click', () => {
        const current = loadPlaylists().find((item) => item.id === id);
        const name = current ? current.name : '';
        if (window.confirm(`确定删除歌单“${name}”吗？歌只从歌单里删，文件和原曲不动。`)) {
            deletePlaylist(id);
            page.remove();
            onChanged();
        }
    });

    document.body.appendChild(page);
    renderList();
}

// 0.1.109 加入歌单 sheet：歌曲行点 ＋ 弹出，已在里面的歌单置灰，底部可直接新建并加入。
function openAddToPlaylistSheet(track: Track): void {
    const backdrop = document.createElement('div');
    backdrop.className = 'zx-color-sheet-backdrop';
    const sheet = document.createElement('div');
    sheet.className = 'zx-color-sheet';
    const close = (): void => {
        backdrop.remove();
    };
    backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) {
            close();
        }
    });

    const top = document.createElement('div');
    top.className = 'zx-color-sheet-top';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'zx-color-sheet-top-btn';
    cancel.textContent = '✕';
    cancel.addEventListener('click', close);
    top.appendChild(cancel);
    const title = document.createElement('span');
    title.className = 'zx-color-sheet-title';
    title.textContent = '加入歌单';
    top.appendChild(title);
    sheet.appendChild(top);

    // 0.1.132 快捷动作区：速记簿／下一首播放／加入队列都在 sheet 顶部，
    // 所有走这个 sheet 的歌曲行（包括搜索结果行）自动受益，不在行上
    // 再加按钮挤版面。点了不关 sheet，反馈写在下方 status 里看得见。
    const sheetStatus = document.createElement('p');
    sheetStatus.className = 'source-notice stash-sheet-status';
    sheetStatus.hidden = true;
    const showSheetStatus = (text: string): void => {
        sheetStatus.textContent = text;
        sheetStatus.hidden = false;
    };
    const quick = document.createElement('div');
    quick.className = 'pl-sheet-list stash-quick-actions';
    const stashButton = document.createElement('button');
    stashButton.type = 'button';
    stashButton.className = 'pl-sheet-row stash-sheet-btn';
    const stashName = document.createElement('span');
    const stashState = document.createElement('span');
    stashButton.append(stashName, stashState);
    const refreshStashButton = (): void => {
        const already = isInStash(track);
        stashName.textContent = '📌 加入速记簿';
        stashState.textContent = already ? '已速记' : '';
        stashButton.disabled = already;
    };
    refreshStashButton();
    stashButton.addEventListener('click', () => {
        const result = addToStash(track);
        refreshStashButton();
        showSheetStatus(result === 'added' ? '已加入速记簿，在「我的」页打开' : '已在速记簿里了');
    });
    quick.appendChild(stashButton);
    const nextButton = document.createElement('button');
    nextButton.type = 'button';
    nextButton.className = 'pl-sheet-row';
    const nextName = document.createElement('span');
    nextName.textContent = '下一首播放';
    const nextState = document.createElement('span');
    nextState.textContent = '插到当前歌后面';
    nextButton.append(nextName, nextState);
    nextButton.addEventListener('click', () => {
        const wasEmpty = getCurrentState().queue.length === 0;
        playNext([track]);
        showSheetStatus(wasEmpty ? '已加入队列（队列此前为空，未自动播放，点播时从它开始）' : '已设为下一首播放');
    });
    quick.appendChild(nextButton);
    const queueButton = document.createElement('button');
    queueButton.type = 'button';
    queueButton.className = 'pl-sheet-row';
    const queueName = document.createElement('span');
    queueName.textContent = '加入队列';
    const queueState = document.createElement('span');
    queueState.textContent = '排到队尾';
    queueButton.append(queueName, queueState);
    queueButton.addEventListener('click', () => {
        addToQueueEnd([track]);
        showSheetStatus('已加入队列末尾');
    });
    quick.appendChild(queueButton);
    sheet.appendChild(quick);
    sheet.appendChild(sheetStatus);

    const list = document.createElement('div');
    list.className = 'pl-sheet-list';
    sheet.appendChild(list);
    const renderSheetList = (): void => {
        list.replaceChildren();
        const lists = loadPlaylists();
        if (lists.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'source-notice';
            empty.textContent = '还没有歌单，先在下面建一个';
            list.appendChild(empty);
            return;
        }
        const key = trackKey(track);
        for (const playlist of lists) {
            const already = playlist.tracks.some((item) => trackKey(item) === key);
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'pl-sheet-row';
            row.disabled = already;
            const name = document.createElement('span');
            name.textContent = playlist.name;
            const state = document.createElement('span');
            state.textContent = already ? '已在里面' : `${playlist.tracks.length} 首`;
            row.append(name, state);
            row.addEventListener('click', () => {
                addTrackToPlaylist(playlist.id, track);
                close();
            });
            list.appendChild(row);
        }
    };

    const createRow = document.createElement('div');
    createRow.className = 'pl-create-row';
    const createInput = document.createElement('input');
    createInput.type = 'text';
    createInput.className = 'pl-create-input';
    createInput.placeholder = '新建歌单名字，建好直接加入';
    createInput.maxLength = 40;
    const createOk = document.createElement('button');
    createOk.type = 'button';
    createOk.className = 'login-btn';
    createOk.textContent = '✓';
    createRow.append(createInput, createOk);
    sheet.appendChild(createRow);
    createOk.addEventListener('click', () => {
        const name = createInput.value.trim();
        if (!name) {
            return;
        }
        const playlist = createPlaylist(name);
        addTrackToPlaylist(playlist.id, track);
        close();
    });
    createInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            createOk.click();
        }
    });

    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    renderSheetList();
}

// 第 2 项：转存可播源分流——自建歌单只收本机能播的四源；其它源的
// 曲目不静默丢弃，由调用方逐首列出。当前四源全覆盖，skipped 正常
// 为空；以后新源进来先走这里分流。
const PLAYABLE_SOURCES: ReadonlySet<Track['source']> = new Set([
    'local',
    'netease',
    'ytm',
    'bilibili'
]);

function partitionPlayableTracks(tracks: Track[]): { playable: Track[]; skipped: Track[] } {
    const playable: Track[] = [];
    const skipped: Track[] = [];
    for (const track of tracks) {
        (PLAYABLE_SOURCES.has(track.source) ? playable : skipped).push(track);
    }
    return { playable, skipped };
}

// 0.1.132 整组加入歌单 sheet：速记簿某一组（或全部）整组加进选定歌单。
// 已在歌单里的逐个跳过（addTrackToPlaylist 回 exists），结果写在
// sheet 内 status 里，不关 sheet 也看得见；底部可新建歌单并整组加入。
// 第 2 项：进 sheet 前先按可播源分流，只转 playable；skipped 逐首列在
// sheet 里，不静默丢。
function openPickPlaylistForTracks(tracks: Track[]): void {
    if (tracks.length === 0) {
        return;
    }
    const { playable, skipped } = partitionPlayableTracks(tracks);
    const backdrop = document.createElement('div');
    backdrop.className = 'zx-color-sheet-backdrop';
    const sheet = document.createElement('div');
    sheet.className = 'zx-color-sheet';
    const close = (): void => {
        backdrop.remove();
    };
    backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) {
            close();
        }
    });
    const top = document.createElement('div');
    top.className = 'zx-color-sheet-top';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'zx-color-sheet-top-btn';
    cancel.textContent = '✕';
    cancel.addEventListener('click', close);
    top.appendChild(cancel);
    const title = document.createElement('span');
    title.className = 'zx-color-sheet-title';
    title.textContent = `整组加入歌单（${playable.length} 首）`;
    top.appendChild(title);
    sheet.appendChild(top);
    const status = document.createElement('p');
    status.className = 'source-notice stash-sheet-status';
    status.hidden = true;
    sheet.appendChild(status);
    if (skipped.length > 0) {
        const skippedNotice = document.createElement('p');
        skippedNotice.className = 'source-notice stash-sheet-status';
        skippedNotice.textContent =
            `以下 ${skipped.length} 首本机播不了，未转入：` +
            skipped.map((track) => `${track.title}（${track.artist}）`).join('、');
        sheet.appendChild(skippedNotice);
    }
    const addAllTo = (playlistId: string, playlistName: string): void => {
        if (playable.length === 0) {
            status.textContent = '这组里没有能转存的歌';
            status.hidden = false;
            return;
        }
        let added = 0;
        let exists = 0;
        for (const track of playable) {
            const result = addTrackToPlaylist(playlistId, track);
            if (result === 'added') {
                added += 1;
            } else if (result === 'exists') {
                exists += 1;
            }
        }
        status.textContent =
            `已加入「${playlistName}」：新加 ${added} 首` + (exists > 0 ? `，${exists} 首已在里面` : '');
        status.hidden = false;
        renderList();
    };
    const list = document.createElement('div');
    list.className = 'pl-sheet-list';
    sheet.appendChild(list);
    const renderList = (): void => {
        list.replaceChildren();
        const lists = loadPlaylists();
        if (lists.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'source-notice';
            empty.textContent = '还没有歌单，先在下面建一个';
            list.appendChild(empty);
            return;
        }
        for (const playlist of lists) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'pl-sheet-row';
            const name = document.createElement('span');
            name.textContent = playlist.name;
            const state = document.createElement('span');
            state.textContent = `${playlist.tracks.length} 首`;
            row.append(name, state);
            row.addEventListener('click', () => {
                addAllTo(playlist.id, playlist.name);
            });
            list.appendChild(row);
        }
    };
    const createRow = document.createElement('div');
    createRow.className = 'pl-create-row';
    const createInput = document.createElement('input');
    createInput.type = 'text';
    createInput.className = 'pl-create-input';
    createInput.placeholder = '新建歌单名字，建好整组加入';
    createInput.maxLength = 40;
    const createOk = document.createElement('button');
    createOk.type = 'button';
    createOk.className = 'login-btn';
    createOk.textContent = '✓';
    createRow.append(createInput, createOk);
    sheet.appendChild(createRow);
    createOk.addEventListener('click', () => {
        const name = createInput.value.trim();
        if (!name) {
            return;
        }
        const playlist = createPlaylist(name);
        createInput.value = '';
        addAllTo(playlist.id, playlist.name);
    });
    createInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            createOk.click();
        }
    });
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    renderList();
}

// 0.1.132 速记簿详情页：按来源分组列歌，每组可整组播／整组加歌单／
// 整组加队列；点行以速记簿全量为队列点播，✕ 只删速记记录。
function openStashPage(onChanged: () => void): void {
    const page = document.createElement('div');
    page.className = 'daily-page';
    const pageHead = document.createElement('div');
    pageHead.className = 'daily-page-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'daily-page-back';
    back.textContent = '返回';
    // 关闭收敛成一条：点返回与系统返回都走 closePage，别留两份移除代码。
    let unregisterBack: (() => void) | null = null;
    const closePage = (): void => {
        unregisterBack?.();
        unregisterBack = null;
        page.remove();
        onChanged();
    };
    back.addEventListener('click', closePage);
    pageHead.appendChild(back);
    const pageTitle = document.createElement('h2');
    pageTitle.textContent = '速记簿';
    pageHead.appendChild(pageTitle);
    page.appendChild(pageHead);
    const pageSub = document.createElement('p');
    pageSub.className = 'daily-page-sub';
    page.appendChild(pageSub);
    const body = document.createElement('div');
    page.appendChild(body);
    const footer = document.createElement('div');
    footer.className = 'pl-footer stash-footer';
    const playAllButton = document.createElement('button');
    playAllButton.type = 'button';
    playAllButton.className = 'login-btn';
    playAllButton.textContent = '▶ 播放全部';
    const clearButton = document.createElement('button');
    clearButton.type = 'button';
    clearButton.className = 'login-btn';
    clearButton.textContent = '清空速记簿';
    footer.append(playAllButton, clearButton);
    page.appendChild(footer);
    playAllButton.addEventListener('click', () => {
        const tracks = loadStash();
        if (tracks.length > 0) {
            void playQueue(tracks, 0);
        }
    });
    clearButton.addEventListener('click', () => {
        if (window.confirm('确定清空速记簿吗？只清速记记录，歌本身不动。')) {
            clearStash();
            renderList();
            onChanged();
        }
    });
    const renderList = (): void => {
        const tracks = loadStash();
        body.replaceChildren();
        pageSub.textContent =
            tracks.length === 0
                ? '速记簿是空的'
                : `共 ${tracks.length} 首 · 点歌以速记簿全量为队列播，✕ 只删速记记录`;
        playAllButton.disabled = tracks.length === 0;
        clearButton.disabled = tracks.length === 0;
        if (tracks.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'source-notice';
            empty.textContent = '速记簿是空的，去各页歌曲行点 ＋，选「加入速记簿」收进来。';
            body.appendChild(empty);
            return;
        }
        for (const group of groupStashBySource(tracks)) {
            const groupBox = document.createElement('section');
            groupBox.className = 'stash-group';
            const groupHead = document.createElement('div');
            groupHead.className = 'stash-group-head';
            const groupTitle = document.createElement('h3');
            groupTitle.className = 'stash-group-title';
            groupTitle.textContent = `${sourceLabel(group.source)} · ${group.tracks.length} 首`;
            groupHead.appendChild(groupTitle);
            groupBox.appendChild(groupHead);
            const actions = document.createElement('div');
            actions.className = 'stash-group-actions';
            const groupPlay = document.createElement('button');
            groupPlay.type = 'button';
            groupPlay.className = 'login-btn';
            groupPlay.textContent = '播放本组';
            groupPlay.addEventListener('click', () => {
                void playQueue(group.tracks, 0);
            });
            const groupToPlaylist = document.createElement('button');
            groupToPlaylist.type = 'button';
            groupToPlaylist.className = 'login-btn';
            groupToPlaylist.textContent = '整组加入歌单';
            groupToPlaylist.addEventListener('click', () => {
                openPickPlaylistForTracks(group.tracks);
            });
            const groupToQueue = document.createElement('button');
            groupToQueue.type = 'button';
            groupToQueue.className = 'login-btn';
            groupToQueue.textContent = '整组加入队列';
            groupToQueue.addEventListener('click', () => {
                addToQueueEnd(group.tracks);
                groupToQueue.textContent = '已加入队列 ✓';
                window.setTimeout(() => {
                    groupToQueue.textContent = '整组加入队列';
                }, 2000);
            });
            actions.append(groupPlay, groupToPlaylist, groupToQueue);
            groupBox.appendChild(actions);
            const trackList = document.createElement('ul');
            trackList.className = 'track-list';
            for (const track of group.tracks) {
                const row = document.createElement('li');
                row.className = 'track-row';
                if (track.coverUrl) {
                    const cover = document.createElement('img');
                    cover.className = 'track-cover';
                    cover.referrerPolicy = 'no-referrer';
                    cover.src = track.coverUrl;
                    cover.alt = '';
                    cover.onerror = () => {
                        cover.remove();
                    };
                    row.appendChild(cover);
                } else {
                    const glyph = document.createElement('span');
                    glyph.className = 'track-glyph';
                    glyph.textContent = '♪';
                    row.appendChild(glyph);
                }
                const info = document.createElement('div');
                info.className = 'track-info';
                const name = document.createElement('div');
                name.className = 'track-title';
                name.textContent = track.title;
                const meta = document.createElement('div');
                meta.className = 'track-meta';
                meta.textContent = `${track.artist} · ${sourceLabel(track.source)}`;
                info.append(name, meta);
                row.appendChild(info);
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'track-add-btn';
                remove.textContent = '✕';
                remove.setAttribute('aria-label', '从速记簿删除');
                remove.addEventListener('click', (event) => {
                    event.stopPropagation();
                    removeFromStash(trackKey(track));
                    renderList();
                    onChanged();
                });
                row.appendChild(remove);
                row.addEventListener('click', () => {
                    const all = loadStash();
                    const index = all.findIndex((item) => trackKey(item) === trackKey(track));
                    void playQueue(all, index >= 0 ? index : 0);
                });
                trackList.appendChild(row);
            }
            groupBox.appendChild(trackList);
            body.appendChild(groupBox);
        }
    };
    document.body.appendChild(page);
    unregisterBack = pushBackHandler(closePage);
    renderList();
}

// 我的页子页（0.1.135）：仿速记簿详情页的全屏覆盖页写法（.daily-page
// 同一套类），给「我的」页瓷砖组当容器。内容按 key 缓存：第一次打开
// 才 build，之后打开直接把同一份 DOM 重新挂上——漫游／时段／主题这类
// 带状态或监听的模块不重复建、不重复注册监听；关闭只摘覆盖页，
// 内容留着下次再用。缓存的组：外观与主题、漫游电台、我的歌单、
// 应用更新、工具与数据（速记簿不走这里，它有自己的 openStashPage）。
const mineSubPageCache = new Map<string, HTMLElement>();

function openMineSubPage(
    key: string,
    title: string,
    build: (container: HTMLElement) => void,
    onClose?: () => void,
): void {
    const page = document.createElement('div');
    page.className = 'daily-page';
    const pageHead = document.createElement('div');
    pageHead.className = 'daily-page-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'daily-page-back';
    back.textContent = '返回';
    // 关闭收敛成一条：点返回与系统返回都走 closePage，别留两份移除代码。
    let unregisterBack: (() => void) | null = null;
    const closePage = (): void => {
        unregisterBack?.();
        unregisterBack = null;
        page.remove();
        onClose?.();
    };
    back.addEventListener('click', closePage);
    pageHead.appendChild(back);
    const pageTitle = document.createElement('h2');
    pageTitle.textContent = title;
    pageHead.appendChild(pageTitle);
    page.appendChild(pageHead);
    let content = mineSubPageCache.get(key);
    if (!content) {
        content = document.createElement('div');
        content.className = 'mine-sub-body';
        build(content);
        // 标题去重：内容自带的首个标题若与子页头同文（如歌单模块
        // 自带的 h2「我的歌单」），藏掉内容那个，免得一页两个大
        // 标题。只比内容里的第一个 h2/h3、只藏这一个，其他同名
        // 小节不动。
        const firstHeading = content.querySelector<HTMLElement>('h2, h3');
        if (firstHeading && firstHeading.textContent?.trim() === title) {
            firstHeading.style.display = 'none';
        }
        mineSubPageCache.set(key, content);
    }
    page.appendChild(content);
    document.body.appendChild(page);
    unregisterBack = pushBackHandler(closePage);
}

function renderWritebackSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section';

    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '词图写回';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = '把联网匹配到的歌词和封面写到歌旁边，不动原文件；需先开所有文件访问权限';
    head.appendChild(sub);
    section.appendChild(head);

    const checkButton = document.createElement('button');
    checkButton.type = 'button';
    checkButton.className = 'login-btn';
    checkButton.textContent = '检查权限';
    section.appendChild(checkButton);

    const startButton = document.createElement('button');
    startButton.type = 'button';
    startButton.className = 'login-btn';
    startButton.textContent = '开始写回';
    section.appendChild(startButton);

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.textContent = '还没开始';
    section.appendChild(notice);

    const setBusy = (busy: boolean): void => {
        checkButton.disabled = busy;
        startButton.disabled = busy;
    };

    checkButton.addEventListener('click', () => {
        void (async () => {
            setBusy(true);
            try {
                if (await checkAllFilesAccess()) {
                    notice.textContent = '已授予所有文件访问权限，可以开始写回';
                    return;
                }
                await requestAllFilesAccess();
                notice.textContent = '已打开设置页，开完权限回 App 再点检查';
            } catch {
                notice.textContent = '打不开设置页，请到系统设置里手动给芷湘开所有文件访问权限';
            } finally {
                setBusy(false);
            }
        })();
    });

    startButton.addEventListener('click', () => {
        void (async () => {
            setBusy(true);
            try {
                if (!(await checkAllFilesAccess())) {
                    notice.textContent = '请先点检查权限并授予所有文件访问权限';
                    return;
                }
                const result = await runBatchWriteback((progress) => {
                    notice.textContent =
                        `已处理 ${progress.done}/${progress.total}：成功 ${progress.ok} · ` +
                        `已有 ${progress.skipped} · 无匹配 ${progress.noMatch} · 失败 ${progress.failed}`;
                });
                notice.textContent =
                    `写回完成：成功 ${result.ok} · 已有 ${result.skipped} · ` +
                    `无匹配 ${result.noMatch} · 失败 ${result.failed}`;
            } catch (error) {
                notice.textContent =
                    error instanceof Error ? error.message : '写回失败，请稍后再试';
            } finally {
                setBusy(false);
            }
        })();
    });

    return section;
}

// 网易云听歌排行（Folia listeningRank 口径，网易云适配按公开
// /api/v1/play/record 实现）：「我的」页子页里的一块，周/全部两档，
// 点歌即播本榜。未登录给登录提示；接口拿不到给明确原因，不编数据。
// 子页内容按 key 缓存只建一次，重开时由瓷砖 onClick 调刷新函数
// 重进（有缓存直接显旧榜，点刷新才重拉）。
let refreshNeteaseRank: (() => void) | null = null;

function renderNeteaseRankSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section';
    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '网易云听歌排行';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = '按网易云账号的播放次数排';
    head.appendChild(sub);
    section.appendChild(head);

    const rangeRow = document.createElement('div');
    rangeRow.className = 'pl-footer';
    const weekButton = document.createElement('button');
    weekButton.type = 'button';
    weekButton.className = 'login-btn';
    weekButton.textContent = '本周';
    weekButton.disabled = true;
    const allButton = document.createElement('button');
    allButton.type = 'button';
    allButton.className = 'login-btn';
    allButton.textContent = '全部';
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'login-btn';
    refreshButton.textContent = '刷新';
    rangeRow.append(weekButton, allButton, refreshButton);
    section.appendChild(rangeRow);

    const syncRow = document.createElement('div');
    syncRow.className = 'netease-sync-row';
    const syncText = document.createElement('span');
    syncText.className = 'netease-sync-text';
    const syncName = document.createElement('b');
    syncName.textContent = '同步播放记录到网易云';
    const syncDesc = document.createElement('p');
    syncDesc.textContent = '听满 30 秒后同步到网易云的最近播放与听歌排行；关掉后只记本机足迹';
    syncText.append(syncName, syncDesc);
    syncRow.appendChild(syncText);
    const syncToggle = document.createElement('button');
    syncToggle.type = 'button';
    syncToggle.className = 'zx-switch';
    syncToggle.setAttribute('role', 'switch');
    syncToggle.setAttribute('aria-label', '同步播放记录到网易云');
    const refreshSyncToggle = (): void => {
        const on = loadNeteaseScrobbleEnabled();
        syncToggle.classList.toggle('on', on);
        syncToggle.setAttribute('aria-checked', String(on));
    };
    syncToggle.addEventListener('click', () => {
        setNeteaseScrobbleEnabled(!loadNeteaseScrobbleEnabled());
        refreshSyncToggle();
    });
    syncRow.appendChild(syncToggle);
    section.appendChild(syncRow);
    refreshSyncToggle();

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    section.appendChild(notice);
    const list = document.createElement('ul');
    list.className = 'track-list';
    section.appendChild(list);

    let range: NeteaseRankRange = 'week';
    let loading = false;
    let currentTracks: Track[] = [];
    const cache = new Map<NeteaseRankRange, { track: Track; playCount: number }[]>();
    const renderList = (
        entries: { track: Track; playCount: number }[]
    ): void => {
        currentTracks = entries.map((entry) => entry.track);
        list.replaceChildren();
        entries.forEach((entry, index) => {
            const row = document.createElement('li');
            row.className = 'track-row';
            const rank = document.createElement('span');
            rank.className = 'rank-num';
            rank.textContent = String(index + 1);
            row.appendChild(rank);
            if (entry.track.coverUrl) {
                const cover = document.createElement('img');
                cover.className = 'track-cover';
                cover.referrerPolicy = 'no-referrer';
                cover.src = entry.track.coverUrl;
                cover.alt = '';
                cover.onerror = () => {
                    cover.remove();
                };
                row.appendChild(cover);
            } else {
                const glyph = document.createElement('span');
                glyph.className = 'track-glyph';
                glyph.textContent = '♪';
                row.appendChild(glyph);
            }
            const info = document.createElement('div');
            info.className = 'track-info';
            const name = document.createElement('div');
            name.className = 'track-title';
            name.textContent = entry.track.title;
            info.appendChild(name);
            const meta = document.createElement('div');
            meta.className = 'track-meta';
            meta.textContent = `${entry.track.artist} · 播 ${entry.playCount} 次`;
            info.appendChild(meta);
            row.appendChild(info);
            row.addEventListener('click', () => {
                void playQueue(currentTracks, index);
            });
            list.appendChild(row);
        });
    };
    const load = async (force = false): Promise<void> => {
        if (loading) {
            return;
        }
        if (!loadNeteaseSession()) {
            notice.textContent = '还没登录网易云，去「我的」页听歌钥匙扫码登录后，再来看排行';
            notice.hidden = false;
            list.replaceChildren();
            return;
        }
        const cached = cache.get(range);
        if (!force && cached) {
            notice.hidden = true;
            renderList(cached);
            return;
        }
        loading = true;
        notice.textContent = '正在拉排行…';
        notice.hidden = false;
        try {
            const entries = await fetchNeteaseListeningRank(range);
            cache.set(range, entries);
            if (entries.length === 0) {
                notice.textContent = '这段时间还没有听歌记录';
            } else {
                notice.hidden = true;
            }
            renderList(entries);
        } catch (error) {
            notice.textContent =
                error instanceof Error ? error.message : '网易云听歌排行暂时拿不到，请稍后重试';
            notice.hidden = false;
        } finally {
            loading = false;
        }
    };
    const setRange = (next: NeteaseRankRange): void => {
        if (range === next) {
            return;
        }
        range = next;
        weekButton.disabled = range === 'week';
        allButton.disabled = range === 'all';
        void load();
    };
    weekButton.addEventListener('click', () => setRange('week'));
    allButton.addEventListener('click', () => setRange('all'));
    refreshButton.addEventListener('click', () => {
        cache.delete(range);
        void load(true);
    });
    refreshNeteaseRank = () => {
        void load();
    };
    void load();
    return section;
}

// 「我的」页瓷砖网格（0.1.135）：七块瓷砖把原来一条长滚的模块按组
// 收进子页，主页一屏看完。每块＝字形＋标题＋一行副标题，整块可点；
// 副标题里歌单数与更新状态是动态的，进子页改了数据回来会刷。
function renderMineTileGrid(): HTMLElement {
    const grid = document.createElement('div');
    grid.className = 'mine-tile-grid';

    const playlistSubText = (): string => {
        const count = loadPlaylists().length;
        return count > 0 ? `${count} 个歌单` : '自建与收藏';
    };
    const updateSubText = (): string => {
        if (sharedUpdateChecking) {
            return '正在检查…';
        }
        if (!sharedUpdateResult) {
            return '检查更新';
        }
        if (sharedUpdateResult.hasUpdate || sharedUpdateResult.reason === 'no-apk') {
            return `发现新版 v${sharedUpdateResult.latestVersion}`;
        }
        return `已是最新 v${APP_VERSION}`;
    };

    let playlistSub: HTMLElement | null = null;
    // 子页关掉／速记簿关掉时回来刷一遍动态副标题（歌单数会变）。
    const refreshDynamicSubs = (): void => {
        if (playlistSub) {
            playlistSub.textContent = playlistSubText();
        }
    };

    const makeTile = (
        glyph: string,
        title: string,
        subText: string,
        onClick: () => void,
    ): { tile: HTMLButtonElement; sub: HTMLElement } => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'mine-tile';
        const glyphEl = document.createElement('span');
        glyphEl.className = 'mine-tile-glyph';
        glyphEl.textContent = glyph;
        tile.appendChild(glyphEl);
        const textBox = document.createElement('span');
        textBox.className = 'mine-tile-text';
        const titleEl = document.createElement('span');
        titleEl.className = 'mine-tile-title';
        titleEl.textContent = title;
        const sub = document.createElement('span');
        sub.className = 'mine-tile-sub';
        sub.textContent = subText;
        textBox.append(titleEl, sub);
        tile.appendChild(textBox);
        tile.addEventListener('click', onClick);
        return { tile, sub };
    };

    const appearance = makeTile('✦', '外观与主题', '主题衣橱 · 雨窗 · 轻装 · 版式', () => {
        openMineSubPage(
            'appearance',
            '外观与主题',
            (box) => {
                box.appendChild(renderThemeWardrobe());
                box.appendChild(renderRainWindow());
                box.appendChild(renderPerfModeSection());
                box.appendChild(renderLayoutMixSection());
            },
            refreshDynamicSubs,
        );
    });
    grid.appendChild(appearance.tile);

    const radio = makeTile('◎', '漫游电台', '私人漫游 · 时段漫游', () => {
        openMineSubPage(
            'radio',
            '漫游电台',
            (box) => {
                box.appendChild(renderRoamingSection());
                box.appendChild(renderDaypartSection());
            },
            refreshDynamicSubs,
        );
    });
    grid.appendChild(radio.tile);

    const playlists = makeTile('♪', '我的歌单', playlistSubText(), () => {
        openMineSubPage(
            'playlists',
            '我的歌单',
            (box) => {
                box.appendChild(renderPlaylistsSection());
            },
            refreshDynamicSubs,
        );
    });
    playlistSub = playlists.sub;
    grid.appendChild(playlists.tile);

    const rank = makeTile('★', '听歌排行', '网易云本周／全部', () => {
        openMineSubPage(
            'netease-rank',
            '网易云听歌排行',
            (box) => {
                box.appendChild(renderNeteaseRankSection());
            },
            refreshDynamicSubs,
        );
        // 子页内容有缓存：重开时不重建，调刷新函数重进
        // （有缓存直接显旧榜；登录状态变了会重新拉）。
        refreshNeteaseRank?.();
    });
    grid.appendChild(rank.tile);

    const stash = makeTile('✎', '速记簿', '随手收的歌', () => {
        // 速记簿有自己的独立页（openStashPage，每次打开重渲染列表），
        // 不再包子页；refresh 沿 renderStashSection 的老调用方式传，
        // 关页回来刷一遍瓷砖副标题。
        openStashPage(refreshDynamicSubs);
    });
    grid.appendChild(stash.tile);

    const update = makeTile('↑', '应用更新', updateSubText(), () => {
        openMineSubPage(
            'update',
            '应用更新',
            (box) => {
                box.appendChild(renderUpdateSection());
            },
            refreshDynamicSubs,
        );
    });
    grid.appendChild(update.tile);
    // 检查状态一变（自查完成等）就刷副标题，与子页卡片读同一份共享结果。
    onUpdateStateChange(() => {
        update.sub.textContent = updateSubText();
    });

    const tools = makeTile('☰', '工具与数据', '歌词备份 · 旋律手记 · 调查台', () => {
        openMineSubPage(
            'tools',
            '工具与数据',
            (box) => {
                box.appendChild(renderLyricsBackupSection());
                box.appendChild(renderFootprintEntry());
                box.appendChild(renderDeveloperSection());
            },
            refreshDynamicSubs,
        );
    });
    grid.appendChild(tools.tile);

    return grid;
}

// 应用内更新（0.1.133）：检查 GitHub 最新 Release、下载 APK 并调起
// 系统安装器，全程不出 App。进我的页时本会话只静默自动查一次：
// 发现新版就把卡片刷成新版状态，不弹窗、不打断正在做的事；
// 自动查失败不报红，留在可手动检查的状态。
// 0.1.135：检查结果提成模块级共享状态——「我的」页主页的应用更新
// 瓷砖副标题与子页里的更新卡片读同一份结果：自查仍在进我的页时
// 触发（mountPage 的 'me' 分支调 triggerUpdateAutoCheck），卡片搬进
// 子页后第一次点开就是已查好的状态，不回到「还没查」的初始态。
// update.ts 的检查逻辑本身不动，这里只管结果的存放与分发。
let updateAutoChecked = false;
let sharedUpdateResult: UpdateCheckResult | null = null;
let sharedUpdateError = '';
let sharedUpdateChecking = false;
const updateStateListeners = new Set<() => void>();

function notifyUpdateState(): void {
    for (const listener of [...updateStateListeners]) {
        listener();
    }
}

function onUpdateStateChange(listener: () => void): void {
    updateStateListeners.add(listener);
}

// 跑一次共享检查。已有检查在跑时回 'busy'（完成时监听会把结果送到）；
// 失败回 'failed'，原因留在 sharedUpdateError，共享结果保持旧值。
async function runSharedUpdateCheck(): Promise<'done' | 'failed' | 'busy'> {
    if (sharedUpdateChecking) {
        return 'busy';
    }
    sharedUpdateChecking = true;
    sharedUpdateError = '';
    notifyUpdateState();
    try {
        sharedUpdateResult = await checkForUpdate();
        sharedUpdateChecking = false;
        notifyUpdateState();
        return 'done';
    } catch (error) {
        sharedUpdateChecking = false;
        sharedUpdateError = error instanceof Error ? error.message : '检查更新失败，请稍后重试';
        notifyUpdateState();
        return 'failed';
    }
}

// 进我的页时的静默自查：本会话只跑一次，失败不留痕（瓷砖与卡片
// 都回到未检查态，不把红字糊用户脸上）。
function triggerUpdateAutoCheck(): void {
    if (updateAutoChecked) {
        return;
    }
    updateAutoChecked = true;
    void runSharedUpdateCheck();
}

function renderUpdateSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section update-section';
    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '应用更新';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = `当前版本 v${APP_VERSION}`;
    head.appendChild(sub);
    section.appendChild(head);

    const status = document.createElement('p');
    status.className = 'source-notice update-status';
    section.appendChild(status);
    const notes = document.createElement('div');
    notes.className = 'update-notes';
    notes.hidden = true;
    section.appendChild(notes);
    const progressWrap = document.createElement('div');
    progressWrap.className = 'update-progress';
    progressWrap.hidden = true;
    const progressBar = document.createElement('div');
    progressBar.className = 'update-progress-bar';
    progressWrap.appendChild(progressBar);
    section.appendChild(progressWrap);
    const actions = document.createElement('div');
    actions.className = 'update-actions';
    section.appendChild(actions);

    type UpdateUiState =
        | 'idle'
        | 'checking'
        | 'latest'
        | 'no-apk'
        | 'available'
        | 'downloading'
        | 'need-permission'
        | 'install-launched'
        | 'error';
    let uiState: UpdateUiState = 'idle';
    let result: UpdateCheckResult | null = null;
    let downloadedPath = '';
    let errorText = '';
    // 失败后「重试」重复哪一步：检查／下载／安装各回各的入口。
    let failedStep: 'check' | 'download' | 'install' = 'check';
    let progressLoaded = 0;
    let progressTotal = 0;
    let progressPercent = -1;

    const formatMb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    const makeButton = (label: string, onClick: () => void): HTMLButtonElement => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'login-btn';
        button.textContent = label;
        button.addEventListener('click', onClick);
        return button;
    };

    const render = (): void => {
        actions.replaceChildren();
        notes.hidden = true;
        progressWrap.hidden = uiState !== 'downloading';
        status.classList.remove('is-error');
        if (uiState === 'idle') {
            status.textContent = '还没有检查过更新';
            actions.appendChild(makeButton('检查更新', () => void runCheck(false)));
        } else if (uiState === 'checking') {
            status.textContent = '正在检查更新…';
            const button = makeButton('检查中…', () => undefined);
            button.disabled = true;
            actions.appendChild(button);
        } else if (uiState === 'latest') {
            status.textContent = `已是最新版本 v${APP_VERSION}`;
            actions.appendChild(makeButton('检查更新', () => void runCheck(false)));
        } else if (uiState === 'no-apk') {
            status.textContent = `发现新版 v${result?.latestVersion ?? ''}，但该 Release 里还没有 APK，稍后再来看看`;
            actions.appendChild(makeButton('检查更新', () => void runCheck(false)));
        } else if (uiState === 'available' && result) {
            const sizeText = result.size > 0 ? ` · ${formatMb(result.size)}` : '';
            status.textContent = `发现新版 v${result.latestVersion}${sizeText}`;
            if (result.notes) {
                notes.textContent = result.notes;
                notes.hidden = false;
            }
            actions.appendChild(makeButton('下载并安装', () => void runDownload()));
        } else if (uiState === 'downloading') {
            status.textContent =
                progressPercent >= 0
                    ? `正在下载新版… ${progressPercent}%（${formatMb(progressLoaded)} / ${formatMb(progressTotal)}）`
                    : `正在下载新版… 已下载 ${formatMb(progressLoaded)}`;
            progressBar.style.width = progressPercent >= 0 ? `${progressPercent}%` : '100%';
        } else if (uiState === 'need-permission') {
            status.textContent =
                '安装包已下载好，但系统还没允许芷湘安装未知应用：先去开启权限，回来再点「继续安装」';
            actions.appendChild(
                makeButton('去开启安装权限', () => {
                    void openInstallPermissionSettings().catch((error: unknown) => {
                        failedStep = 'install';
                        errorText = error instanceof Error ? error.message : '打开安装权限设置失败';
                        uiState = 'error';
                        render();
                    });
                }),
            );
            actions.appendChild(makeButton('继续安装', () => void runInstall()));
        } else if (uiState === 'install-launched') {
            status.textContent = '已打开安装器，按系统提示完成安装';
            actions.appendChild(makeButton('检查更新', () => void runCheck(false)));
        } else if (uiState === 'error') {
            status.textContent = errorText || '更新失败，请稍后重试';
            status.classList.add('is-error');
            actions.appendChild(
                makeButton('重试', () => {
                    if (failedStep === 'download') {
                        void runDownload();
                    } else if (failedStep === 'install') {
                        void runInstall();
                    } else {
                        void runCheck(false);
                    }
                }),
            );
        }
    };

    const runCheck = async (auto: boolean): Promise<void> => {
        if (uiState === 'checking') {
            return;
        }
        uiState = 'checking';
        render();
        const outcome = await runSharedUpdateCheck();
        if (outcome === 'done' && sharedUpdateResult) {
            result = sharedUpdateResult;
            uiState = result.hasUpdate ? 'available' : result.reason === 'no-apk' ? 'no-apk' : 'latest';
        } else if (outcome === 'failed') {
            if (auto) {
                // 自动查是静默的：失败只回到初始态，不把红字糊用户脸上。
                uiState = 'idle';
            } else {
                failedStep = 'check';
                errorText = sharedUpdateError || '检查更新失败，请稍后重试';
                uiState = 'error';
            }
        }
        // 'busy'：已有检查在跑（多半是进我的页时的静默自查），保持
        // 检查中，完成时 syncFromShared 会把结果同步进来。
        render();
    };

    // 共享检查状态变了（自查完成等）时把卡片同步过去；下载／待授权／
    // 已调安装器／报错这几态是卡片自己的事，不让同步盖掉。
    const syncFromShared = (): void => {
        if (
            uiState === 'downloading' ||
            uiState === 'need-permission' ||
            uiState === 'install-launched' ||
            uiState === 'error'
        ) {
            return;
        }
        if (sharedUpdateChecking) {
            if (uiState !== 'checking') {
                uiState = 'checking';
                render();
            }
            return;
        }
        if (sharedUpdateResult) {
            result = sharedUpdateResult;
            uiState = result.hasUpdate ? 'available' : result.reason === 'no-apk' ? 'no-apk' : 'latest';
            render();
        } else if (uiState === 'checking') {
            // 静默自查失败：不留红字，回到未检查态。
            uiState = 'idle';
            render();
        }
    };

    const runDownload = async (): Promise<void> => {
        if (!result || !result.apkUrl) {
            return;
        }
        uiState = 'downloading';
        progressLoaded = 0;
        progressTotal = result.size;
        progressPercent = result.size > 0 ? 0 : -1;
        render();
        try {
            const downloaded = await downloadUpdateApk(result.apkUrl, result.latestVersion, (progress) => {
                progressLoaded = progress.loaded;
                progressTotal = progress.total > 0 ? progress.total : progressTotal;
                progressPercent = progress.percent;
                render();
            });
            downloadedPath = downloaded.path;
        } catch (error) {
            failedStep = 'download';
            errorText = error instanceof Error ? error.message : '下载失败，请稍后重试';
            uiState = 'error';
            render();
            return;
        }
        // 下完自动接安装，不让用户再多点一次。
        await runInstall();
    };

    const runInstall = async (): Promise<void> => {
        if (!downloadedPath) {
            failedStep = 'download';
            errorText = '安装包还没有下载好，请重新下载';
            uiState = 'error';
            render();
            return;
        }
        try {
            await installUpdateApk(downloadedPath);
            uiState = 'install-launched';
        } catch (error) {
            const code = (error as { code?: unknown } | null)?.code;
            if (code === 'NEED_INSTALL_PERMISSION') {
                uiState = 'need-permission';
            } else {
                failedStep = 'install';
                errorText = error instanceof Error ? error.message : '调起安装器失败，请稍后重试';
                uiState = 'error';
            }
        }
        render();
    };

    // 卡片在子页里第一次点开才建：先接上共享检查结果——进我的页时
    // 已查过就直接呈查好的状态，还在查就先挂「检查中」等同步。
    result = sharedUpdateResult;
    if (sharedUpdateChecking) {
        uiState = 'checking';
    } else if (result) {
        uiState = result.hasUpdate ? 'available' : result.reason === 'no-apk' ? 'no-apk' : 'latest';
    }
    // 卡片随子页内容一起缓存，整个会话只建一次，这个监听不会堆积。
    onUpdateStateChange(syncFromShared);
    render();
    return section;
}

// 歌词备份（0.1.131）：手动贴词一键导出 ZIP 到下载目录／从 ZIP 恢复。
// 放「我的」页这个全局位置——贴词是跨歌跨源的资产，不该埋在某一首歌的
// 播放页里。导入先解析校验、报条数，再让用户在区内按钮行里选覆盖／
// 保留（不用原生 confirm），选完才真正落盘。
function renderLyricsBackupSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section';

    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '歌词备份';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = '把手动贴词打包成 ZIP 存到下载目录，换机或清数据后可从 ZIP 恢复';
    head.appendChild(sub);
    section.appendChild(head);

    const exportButton = document.createElement('button');
    exportButton.type = 'button';
    exportButton.className = 'login-btn';
    exportButton.textContent = '导出备份';
    section.appendChild(exportButton);

    const importButton = document.createElement('button');
    importButton.type = 'button';
    importButton.className = 'login-btn';
    importButton.textContent = '导入恢复';
    section.appendChild(importButton);

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.zip,application/zip';
    fileInput.hidden = true;
    section.appendChild(fileInput);

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.textContent = '还没导出过';
    section.appendChild(notice);

    // 恢复方式选择行：解析出条目后才亮出来，选完即执行并收起。
    const choiceRow = document.createElement('div');
    choiceRow.hidden = true;
    const overwriteButton = document.createElement('button');
    overwriteButton.type = 'button';
    overwriteButton.className = 'login-btn';
    overwriteButton.textContent = '覆盖已有';
    const keepButton = document.createElement('button');
    keepButton.type = 'button';
    keepButton.className = 'login-btn';
    keepButton.textContent = '保留已有（跳过同歌）';
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'login-btn login-btn-ghost';
    cancelButton.textContent = '取消';
    choiceRow.append(overwriteButton, keepButton, cancelButton);
    section.appendChild(choiceRow);

    let pendingEntries: ManualLyricsEntry[] | null = null;
    const setBusy = (busy: boolean): void => {
        exportButton.disabled = busy;
        importButton.disabled = busy;
    };
    const closeChoice = (): void => {
        pendingEntries = null;
        choiceRow.hidden = true;
    };
    const runApply = (mode: 'overwrite' | 'keep'): void => {
        if (!pendingEntries) {
            return;
        }
        const result = applyLyricsBackup(pendingEntries, mode);
        notice.textContent =
            mode === 'overwrite'
                ? `恢复完成：写入 ${result.written} 条手动歌词`
                : `恢复完成：新写入 ${result.written} 条，跳过已有 ${result.skipped} 条`;
        closeChoice();
    };
    overwriteButton.addEventListener('click', () => {
        runApply('overwrite');
    });
    keepButton.addEventListener('click', () => {
        runApply('keep');
    });
    cancelButton.addEventListener('click', () => {
        closeChoice();
        notice.textContent = '已取消恢复，什么都没改';
    });

    exportButton.addEventListener('click', () => {
        void (async () => {
            setBusy(true);
            try {
                const result = await exportLyricsBackup();
                notice.textContent = `已导出 ${result.count} 条手动歌词到下载目录：${result.filename}`;
            } catch (error) {
                notice.textContent =
                    error instanceof Error ? error.message : '导出失败，请稍后再试';
            } finally {
                setBusy(false);
            }
        })();
    });
    importButton.addEventListener('click', () => {
        fileInput.click();
    });
    fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (!file) {
            return;
        }
        void (async () => {
            setBusy(true);
            try {
                const entries = await readLyricsBackupFile(file);
                pendingEntries = entries;
                const conflicts = entries.filter((entry) => hasManualLyricsKey(entry.key)).length;
                notice.textContent =
                    `备份包里有 ${entries.length} 条歌词，其中 ${conflicts} 条本机已有同歌贴词，选恢复方式：`;
                choiceRow.hidden = false;
            } catch (error) {
                closeChoice();
                notice.textContent =
                    error instanceof Error ? error.message : '备份包读不出来，换个文件再试';
            } finally {
                setBusy(false);
            }
        })();
    });

    return section;
}

// 0.1.105 B 站发现页（参考截图：今日推荐＋音乐排行榜四栏）：
// 今日推荐取全站音乐榜头条（个性化推荐要登录，v1 用榜单头条代替）；
// 排行榜四栏按栏懒加载、本页内缓存；点行即播整榜（复用 renderTracks）。
// 0.1.146：榜单缓存加 6 小时时效＋「刷新榜单」手动强刷＋切页复查，
// 过期／强刷都先顶旧榜、失败保留旧榜（见 renderZone）。
// 0.1.111 B 站登录＋收藏夹：B 站页顶的账号区（扫码登录／收藏夹歌单）。
// 0.1.113：B站登录从 B站页顶移到听歌钥匙——收藏夹区留在 B站页，
// 登录态变化时由这里通知它重渲染（切回 B站页时触发）。
let biliFavRefresh: (() => void) | null = null;
let biliSessionDirty = false;

// 切页复查登记（0.1.146）：与 biliFavRefresh 同模式（模块级回调＋
// switchTab 切页时触发）——海报模块与 B站榜单各自按 Tab 注册一个
// 复查回调，切到该页时若数据已超 6 小时就静默重拉，没过期不动。
const tabRecheckCallbacks = new Map<HomeTabId, Array<() => void>>();

function registerTabRecheck(tabId: HomeTabId, callback: () => void): void {
    const list = tabRecheckCallbacks.get(tabId) ?? [];
    list.push(callback);
    tabRecheckCallbacks.set(tabId, list);
}

// 0.1.113 听歌钥匙里的 B站登录块：与网易云／YTM 块同形（login-block），
// 三态全在块内切换（未登录／扫码中／已登录），登录成功与退出时通知外层
// 刷新收起态小结，并把脏标记交给切页钩子去刷 B站页收藏夹。
function renderBiliLoginBlock(onState?: (loggedIn: boolean) => void): HTMLElement {
    const box = document.createElement('div');
    box.className = 'login-block';

    const head = document.createElement('div');
    head.className = 'login-head';
    const tile = document.createElement('span');
    tile.className = 'login-tile';
    tile.textContent = 'B';
    head.appendChild(tile);
    const title = document.createElement('h3');
    title.textContent = 'B站';
    head.appendChild(title);
    box.appendChild(head);

    const body = document.createElement('div');
    box.appendChild(body);

    let pollTimer: number | null = null;
    const stopPoll = (): void => {
        if (pollTimer !== null) {
            window.clearInterval(pollTimer);
            pollTimer = null;
        }
    };

    const renderLoggedOut = (noticeText: string): void => {
        stopPoll();
        body.replaceChildren();
        if (noticeText) {
            const notice = document.createElement('p');
            notice.className = 'source-notice';
            notice.textContent = noticeText;
            body.appendChild(notice);
        }
        const loginButton = document.createElement('button');
        loginButton.type = 'button';
        loginButton.className = 'login-btn';
        loginButton.textContent = '扫码登录';
        loginButton.addEventListener('click', () => {
            void startQr();
        });
        body.appendChild(loginButton);
    };

    const startQr = async (): Promise<void> => {
        stopPoll();
        body.replaceChildren();
        const hint = document.createElement('p');
        hint.className = 'source-notice';
        hint.textContent = '用 B站 App 扫码';
        body.appendChild(hint);
        const status = document.createElement('p');
        status.className = 'source-notice';
        status.textContent = '正在取二维码…';
        body.appendChild(status);
        const qrWrap = document.createElement('div');
        qrWrap.className = 'pl-qr-wrap';
        body.appendChild(qrWrap);
        const actions = document.createElement('div');
        actions.className = 'pl-footer';
        const refreshButton = document.createElement('button');
        refreshButton.type = 'button';
        refreshButton.className = 'login-btn';
        refreshButton.textContent = '刷新二维码';
        const cancelButton = document.createElement('button');
        cancelButton.type = 'button';
        cancelButton.className = 'login-btn';
        cancelButton.textContent = '取消';
        actions.append(refreshButton, cancelButton);
        body.appendChild(actions);

        let qrcodeKey = '';
        let polls = 0;
        const fetchKey = async (): Promise<void> => {
            stopPoll();
            status.textContent = '正在取二维码…';
            try {
                const key = await fetchBiliQrKey();
                qrcodeKey = key.qrcodeKey;
                qrWrap.replaceChildren();
                const img = document.createElement('img');
                img.className = 'pl-qr-img';
                img.src = biliQrImageUrl(key.url);
                img.alt = 'B站扫码二维码';
                qrWrap.appendChild(img);
                status.textContent = '等待扫码';
                polls = 0;
                pollTimer = window.setInterval(() => {
                    void (async () => {
                        if (!qrcodeKey) {
                            return;
                        }
                        polls += 1;
                        if (polls > 90) {
                            stopPoll();
                            status.textContent = '二维码已过期，点刷新重取';
                            return;
                        }
                        try {
                            const result = await checkBiliQr(qrcodeKey);
                            if (result.code === 0) {
                                stopPoll();
                                if (result.session) {
                                    biliSessionDirty = true;
                                    onState?.(true);
                                    renderLoggedIn();
                                } else {
                                    status.textContent = result.message;
                                }
                                return;
                            }
                            status.textContent = result.message;
                            if (result.code === 86038) {
                                stopPoll();
                            }
                        } catch (error) {
                            stopPoll();
                            status.textContent =
                                error instanceof Error ? error.message : '扫码状态查不到';
                        }
                    })();
                }, 2000);
            } catch (error) {
                status.textContent = error instanceof Error ? error.message : '取码失败';
            }
        };
        refreshButton.addEventListener('click', () => {
            void fetchKey();
        });
        cancelButton.addEventListener('click', () => {
            renderLoggedOut('');
        });
        await fetchKey();
    };

    const renderLoggedIn = (): void => {
        stopPoll();
        const session = loadBiliSession();
        body.replaceChildren();
        const name = document.createElement('p');
        name.className = 'source-notice';
        name.textContent = session ? `B站已登录 · ${session.nickname}` : 'B站已登录';
        body.appendChild(name);
        const logoutButton = document.createElement('button');
        logoutButton.type = 'button';
        logoutButton.className = 'login-btn';
        logoutButton.textContent = '退出登录';
        logoutButton.addEventListener('click', () => {
            clearBiliSession();
            biliSessionDirty = true;
            onState?.(false);
            renderLoggedOut('已退出 B站登录');
        });
        body.appendChild(logoutButton);
    };

    const initNotice = document.createElement('p');
    initNotice.className = 'source-notice';
    initNotice.textContent = '正在确认 B站登录…';
    body.appendChild(initNotice);
    void (async () => {
        const validity = await validateBiliSession();
        if (validity === 'valid') {
            onState?.(true);
            renderLoggedIn();
        } else if (validity === 'expired') {
            onState?.(false);
            renderLoggedOut('B站登录已过期，请重新扫码');
        } else if (validity === 'unknown') {
            if (loadBiliSession()) {
                onState?.(true);
                renderLoggedIn();
            } else {
                onState?.(false);
                renderLoggedOut('');
            }
        } else {
            onState?.(false);
            renderLoggedOut('');
        }
    })();
    return box;
}

// 0.1.113 B站页收藏夹区：登录框已搬去听歌钥匙，这里只留夹子本身；
// 未登录时只留一行指路，不再放登录按钮。重渲染函数挂到模块变量上，
// 听歌钥匙里登录／退出后、切回 B站页时由 switchTab 触发。
function renderBiliFavSection(): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section';

    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '我的收藏夹';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = '点夹子播整夹，点行进详情';
    head.appendChild(sub);
    section.appendChild(head);

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.textContent = '正在加载收藏夹…';
    section.appendChild(notice);
    const list = document.createElement('div');
    list.className = 'pl-list';
    section.appendChild(list);

    const render = (): void => {
        list.replaceChildren();
        notice.textContent = '正在加载收藏夹…';
        void (async () => {
            const validity = await validateBiliSession();
            if (validity === 'expired' || (validity !== 'valid' && validity !== 'unknown')) {
                notice.textContent = 'B站收藏夹需登录，去我的页听歌钥匙扫码';
                return;
            }
            if (validity === 'unknown' && !loadBiliSession()) {
                notice.textContent = 'B站收藏夹需登录，去我的页听歌钥匙扫码';
                return;
            }
            try {
                const folders = await fetchBiliFavFolders();
                if (folders.length === 0) {
                    notice.textContent = '还没有收藏夹，先去 B站 App 收藏几个视频';
                    return;
                }
                notice.textContent = `共 ${folders.length} 个收藏夹`;
                for (const folder of folders) {
                    const row = document.createElement('button');
                    row.type = 'button';
                    row.className = 'pl-row';
                    const glyph = document.createElement('span');
                    glyph.className = 'pl-glyph';
                    glyph.textContent = '♪';
                    row.appendChild(glyph);
                    const info = document.createElement('span');
                    info.className = 'pl-info';
                    const name = document.createElement('span');
                    name.className = 'pl-name';
                    name.textContent = folder.title;
                    const count = document.createElement('span');
                    count.className = 'pl-count';
                    count.textContent = `${folder.mediaCount} 条`;
                    info.append(name, count);
                    row.appendChild(info);
                    const play = document.createElement('span');
                    play.className = 'pl-play-btn';
                    play.textContent = '▶';
                    play.addEventListener('click', (event) => {
                        event.stopPropagation();
                        void (async () => {
                            try {
                                const tracks = await fetchBiliFavTracks(folder.id);
                                if (tracks.length > 0) {
                                    await playQueue(tracks, 0);
                                } else {
                                    notice.textContent = '这个夹子是空的';
                                }
                            } catch (error) {
                                notice.textContent =
                                    error instanceof Error ? error.message : '播不了这个夹子';
                            }
                        })();
                    });
                    row.appendChild(play);
                    row.addEventListener('click', () => {
                        openBiliFavPage(folder);
                    });
                    list.appendChild(row);
                }
            } catch (error) {
                notice.textContent = error instanceof Error ? error.message : '收藏夹加载失败';
            }
        })();
    };
    biliFavRefresh = render;
    render();
    return section;
}

// 0.1.111 收藏夹详情页：点歌播本夹。
function openBiliFavPage(folder: BiliFavFolder): void {
    const page = document.createElement('div');
    page.className = 'daily-page';
    const pageHead = document.createElement('div');
    pageHead.className = 'daily-page-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'daily-page-back';
    back.textContent = '返回';
    back.addEventListener('click', () => {
        page.remove();
    });
    pageHead.appendChild(back);
    const pageTitle = document.createElement('h2');
    pageTitle.textContent = folder.title;
    pageHead.appendChild(pageTitle);
    page.appendChild(pageHead);
    const pageSub = document.createElement('p');
    pageSub.className = 'daily-page-sub';
    pageSub.textContent = '正在加载…';
    page.appendChild(pageSub);
    // 第 2 项：收藏夹转存——曲目由 fetchBiliFavTracks（bilibili-session.ts
    // 已有收藏夹详情取曲逻辑，x/v3/fav/resource/list）取回，整夹存为自建歌单。
    const saveButton = document.createElement('button');
    saveButton.type = 'button';
    saveButton.className = 'login-btn';
    saveButton.textContent = '存为我的歌单';
    saveButton.disabled = true;
    page.appendChild(saveButton);
    const trackList = document.createElement('ul');
    trackList.className = 'track-list';
    page.appendChild(trackList);
    document.body.appendChild(page);
    let loadedTracks: Track[] = [];
    saveButton.addEventListener('click', () => {
        if (loadedTracks.length > 0) {
            openPickPlaylistForTracks(loadedTracks);
        }
    });
    void (async () => {
        try {
            const tracks = await fetchBiliFavTracks(folder.id);
            if (tracks.length === 0) {
                pageSub.textContent = '这个夹子是空的';
                return;
            }
            loadedTracks = tracks;
            saveButton.disabled = false;
            pageSub.textContent = `共 ${tracks.length} 条 · 点歌播本夹`;
            tracks.forEach((track, index) => {
                const row = document.createElement('li');
                row.className = 'track-row';
                if (track.coverUrl) {
                    const cover = document.createElement('img');
                    cover.className = 'track-cover';
                    cover.referrerPolicy = 'no-referrer';
                    cover.src = track.coverUrl;
                    cover.alt = '';
                    cover.onerror = () => {
                        cover.remove();
                    };
                    row.appendChild(cover);
                } else {
                    const glyph = document.createElement('span');
                    glyph.className = 'track-glyph';
                    glyph.textContent = '♪';
                    row.appendChild(glyph);
                }
                const info = document.createElement('div');
                info.className = 'track-info';
                const name = document.createElement('div');
                name.className = 'track-title';
                name.textContent = track.title;
                info.appendChild(name);
                const meta = document.createElement('div');
                meta.className = 'track-meta';
                meta.textContent = track.artist;
                info.appendChild(meta);
                row.appendChild(info);
                const duration = document.createElement('span');
                duration.className = 'track-duration';
                duration.textContent = formatDuration(track.durationMs);
                row.appendChild(duration);
                row.addEventListener('click', () => {
                    void playQueue(tracks, index);
                });
                trackList.appendChild(row);
            });
        } catch (error) {
            pageSub.textContent = error instanceof Error ? error.message : '加载失败';
        }
    })();
}

function renderBilibiliDiscoverySection(status: HTMLElement): HTMLElement {
    const section = document.createElement('div');
    section.className = 'bili-discovery';

    const featuredHead = document.createElement('h2');
    featuredHead.textContent = '今日推荐';
    section.appendChild(featuredHead);

    const featured = document.createElement('div');
    featured.className = 'bili-featured';
    const featuredCover = document.createElement('img');
    featuredCover.className = 'bili-featured-cover';
    featuredCover.alt = '';
    featuredCover.referrerPolicy = 'no-referrer';
    featuredCover.hidden = true;
    featuredCover.onerror = () => {
        featuredCover.hidden = true;
    };
    const featuredInfo = document.createElement('div');
    featuredInfo.className = 'bili-featured-info';
    const featuredTitle = document.createElement('div');
    featuredTitle.className = 'bili-featured-title';
    featuredTitle.textContent = '加载中…';
    const featuredArtist = document.createElement('div');
    featuredArtist.className = 'bili-featured-artist';
    featuredInfo.append(featuredTitle, featuredArtist);
    const featuredPlay = document.createElement('button');
    featuredPlay.type = 'button';
    featuredPlay.className = 'bili-featured-play';
    featuredPlay.textContent = '▶ 立即播放';
    featuredPlay.disabled = true;
    featured.append(featuredCover, featuredInfo, featuredPlay);
    section.appendChild(featured);

    const chartHead = document.createElement('h2');
    chartHead.textContent = '音乐排行榜';
    section.appendChild(chartHead);

    const tabRow = document.createElement('div');
    tabRow.className = 'bili-chart-tabs';
    const tabButtons = new Map<string, HTMLButtonElement>();
    for (const zone of BILI_CHART_ZONES) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'bili-chart-tab';
        button.textContent = zone.label;
        button.addEventListener('click', () => {
            currentKey = zone.key;
            void renderZone(zone);
        });
        tabButtons.set(zone.key, button);
        tabRow.appendChild(button);
    }
    section.appendChild(tabRow);

    // 0.1.113：榜单不再铺开——卡片只留分区 pill＋播放／打开详情按钮＋条数，
    // 行进详情页（与每日推荐同形），分区切换仍在卡片上。
    const playAll = document.createElement('button');
    playAll.type = 'button';
    playAll.className = 'login-btn';
    playAll.textContent = '▶ 播放本榜';
    playAll.disabled = true;
    section.appendChild(playAll);

    const openPageButton = document.createElement('button');
    openPageButton.type = 'button';
    openPageButton.className = 'login-btn';
    openPageButton.textContent = '打开完整榜单 ›';
    openPageButton.disabled = true;
    section.appendChild(openPageButton);

    // 0.1.146：手动刷新当前分区（无视 6 小时时效强拉）。
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'login-btn';
    refreshButton.textContent = '刷新榜单';
    section.appendChild(refreshButton);

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.textContent = '加载中…';
    section.appendChild(notice);

    // 0.1.146：缓存条目带拉取时间，6 小时过期（与海报缓存共用
    // posters.ts 的 POSTER_TTL_MS 同一口径）；以前只存 Track[]、
    // 永不过期，用户才觉得榜单冻住不刷新。
    interface BiliChartCacheEntry {
        tracks: Track[];
        fetchedAt: number;
    }
    const cache = new Map<string, BiliChartCacheEntry>();
    let currentKey = BILI_CHART_ZONES[0]!.key;
    let currentZone = BILI_CHART_ZONES[0]!;
    let currentTracks: Track[] = [];
    let featuredTracks: Track[] = [];

    const applyTracks = (zone: BiliChartZone, tracks: Track[]): void => {
        currentZone = zone;
        currentTracks = tracks;
        notice.textContent = `共 ${tracks.length} 条`;
        notice.classList.remove('is-error');
        playAll.disabled = tracks.length === 0;
        openPageButton.disabled = tracks.length === 0;
        if (zone.key === BILI_CHART_ZONES[0]!.key && tracks.length > 0) {
            featuredTracks = tracks;
            const first = tracks[0]!;
            featuredTitle.textContent = first.title;
            featuredArtist.textContent = first.artist;
            if (first.coverUrl) {
                featuredCover.src = first.coverUrl;
                featuredCover.hidden = false;
            } else {
                featuredCover.hidden = true;
            }
            featuredPlay.disabled = false;
        }
    };

    const renderZone = async (zone: BiliChartZone, force = false): Promise<void> => {
        for (const [key, button] of tabButtons) {
            button.classList.toggle('is-active', key === zone.key);
        }
        const cached = cache.get(zone.key);
        if (!force && cached && Date.now() - cached.fetchedAt < POSTER_TTL_MS) {
            applyTracks(zone, cached.tracks);
            return;
        }
        // 有旧数据（过期重拉／手动刷新）：旧榜先顶着显示，不打回
        // 加载态、不清计数与按钮；完全没数据才走原来的加载中路径。
        const hasOld = cached !== undefined && cached.tracks.length > 0;
        if (hasOld) {
            applyTracks(zone, cached.tracks);
        } else {
            notice.textContent = '加载中…';
            notice.classList.remove('is-error');
            playAll.disabled = true;
            openPageButton.disabled = true;
        }
        try {
            const tracks = await fetchBilibiliChart(zone);
            cache.set(zone.key, { tracks, fetchedAt: Date.now() });
            if (currentKey !== zone.key) {
                return;
            }
            applyTracks(zone, tracks);
        } catch (error) {
            if (currentKey !== zone.key) {
                return;
            }
            // 失败保留旧榜：只在 notice 报错，不动已显示的数据与按钮态。
            notice.textContent = friendlySearchError(error);
            notice.classList.add('is-error');
        }
    };

    let chartRefreshing = false;
    refreshButton.addEventListener('click', () => {
        if (chartRefreshing) {
            return;
        }
        chartRefreshing = true;
        refreshButton.disabled = true;
        refreshButton.textContent = '刷新中…';
        void (async () => {
            try {
                await renderZone(currentZone, true);
            } finally {
                chartRefreshing = false;
                refreshButton.disabled = false;
                refreshButton.textContent = '刷新榜单';
            }
        })();
    });

    // 切页复查：切回 B站页时当前分区已过期才重拉（renderZone 的
    // 过期路径会先顶旧榜再换新），没过期什么都不做。
    registerTabRecheck('bilibili', () => {
        const cached = cache.get(currentZone.key);
        if (cached && Date.now() - cached.fetchedAt >= POSTER_TTL_MS) {
            void renderZone(currentZone);
        }
    });

    playAll.addEventListener('click', () => {
        if (currentTracks.length === 0) {
            return;
        }
        void (async () => {
            try {
                await playQueue(currentTracks, 0);
            } catch (error) {
                status.textContent = friendlyPlayError(error);
            }
        })();
    });
    openPageButton.addEventListener('click', () => {
        openBiliChartPage(currentZone, currentTracks);
    });

    featuredPlay.addEventListener('click', () => {
        if (featuredTracks.length === 0) {
            return;
        }
        void (async () => {
            try {
                await playQueue(featuredTracks, 0);
            } catch (error) {
                status.textContent = friendlyPlayError(error);
            }
        })();
    });

    void renderZone(BILI_CHART_ZONES[0]!);
    return section;
}

// 0.1.113 榜单详情页：与每日推荐详情页同形，行带 ＋ 加歌。
function openBiliChartPage(zone: BiliChartZone, tracks: Track[]): void {
    if (tracks.length === 0) {
        return;
    }
    const page = document.createElement('div');
    page.className = 'daily-page';
    const pageHead = document.createElement('div');
    pageHead.className = 'daily-page-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'daily-page-back';
    back.textContent = '返回';
    back.addEventListener('click', () => {
        page.remove();
    });
    pageHead.appendChild(back);
    const pageTitle = document.createElement('h2');
    pageTitle.textContent = zone.label;
    pageHead.appendChild(pageTitle);
    page.appendChild(pageHead);
    const pageSub = document.createElement('p');
    pageSub.className = 'daily-page-sub';
    pageSub.textContent = `共 ${tracks.length} 条 · 点歌播本榜`;
    page.appendChild(pageSub);
    const pagePlayAll = document.createElement('button');
    pagePlayAll.type = 'button';
    pagePlayAll.className = 'login-btn';
    pagePlayAll.textContent = '▶ 播放全部';
    pagePlayAll.addEventListener('click', () => {
        void playQueue(tracks, 0);
    });
    page.appendChild(pagePlayAll);
    // 第 2 项：榜单转存——本榜曲目已由 fetchBilibiliChart 取回，整榜存为自建歌单。
    const pageSaveButton = document.createElement('button');
    pageSaveButton.type = 'button';
    pageSaveButton.className = 'login-btn';
    pageSaveButton.textContent = '存为我的歌单';
    pageSaveButton.addEventListener('click', () => {
        openPickPlaylistForTracks(tracks);
    });
    page.appendChild(pageSaveButton);
    const pageNotice = document.createElement('p');
    pageNotice.className = 'source-notice';
    pageNotice.textContent = `共 ${tracks.length} 条`;
    page.appendChild(pageNotice);
    const trackList = document.createElement('ul');
    trackList.className = 'track-list';
    page.appendChild(trackList);
    renderTracks(trackList, tracks, pageNotice);
    document.body.appendChild(page);
}

// 歌单视频模块：收「一个长视频装一整张歌单」的视频，点开进详情页
// 按简介时间戳拆歌。列表缓存口径同 0.1.146：条目带 fetchedAt、共用
// posters.ts 的 POSTER_TTL_MS（6 小时），带手动刷新、切页复查，
// 刷新失败保留旧列表只报错，绝不再造永久缓存。
function renderBiliPlaylistSection(status: HTMLElement): HTMLElement {
    const section = document.createElement('section');
    section.className = 'daily-section';

    const head = document.createElement('div');
    head.className = 'daily-head';
    const heading = document.createElement('h2');
    heading.textContent = '歌单视频';
    head.appendChild(heading);
    const sub = document.createElement('span');
    sub.className = 'daily-sub';
    sub.textContent = '一个视频一整张歌单，点开按时间戳拆歌';
    head.appendChild(sub);
    section.appendChild(head);

    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'login-btn';
    refreshButton.textContent = '刷新列表';
    section.appendChild(refreshButton);

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.textContent = '加载中…';
    section.appendChild(notice);

    const list = document.createElement('ul');
    list.className = 'track-list';
    section.appendChild(list);

    let cacheEntry: { tracks: Track[]; fetchedAt: number } | null = null;
    let loading = false;

    const renderList = (tracks: Track[]): void => {
        list.replaceChildren();
        for (const track of tracks) {
            const item = document.createElement('li');
            item.className = 'track-row';
            item.style.setProperty('--hue', String(posterHue(track.id)));
            if (track.coverUrl) {
                const cover = document.createElement('img');
                cover.className = 'track-cover';
                cover.referrerPolicy = 'no-referrer';
                cover.src = track.coverUrl;
                cover.alt = '';
                cover.onerror = () => {
                    cover.remove();
                };
                item.appendChild(cover);
            } else {
                const glyph = document.createElement('span');
                glyph.className = 'track-glyph';
                glyph.textContent = '♪';
                item.appendChild(glyph);
            }
            const info = document.createElement('div');
            info.className = 'track-info';
            const name = document.createElement('div');
            name.className = 'track-title';
            name.textContent = track.title;
            info.appendChild(name);
            const meta = document.createElement('div');
            meta.className = 'track-meta';
            meta.textContent = track.artist;
            info.appendChild(meta);
            item.appendChild(info);
            const duration = document.createElement('span');
            duration.className = 'track-duration';
            duration.textContent = formatDuration(track.durationMs);
            item.appendChild(duration);
            // 点行进详情页拆歌，不在模块里直接起播。
            item.addEventListener('click', () => {
                openBiliPlaylistPage(track, status);
            });
            list.appendChild(item);
        }
    };

    const loadList = async (force = false): Promise<void> => {
        if (loading) {
            return;
        }
        if (!force && cacheEntry && Date.now() - cacheEntry.fetchedAt < POSTER_TTL_MS) {
            renderList(cacheEntry.tracks);
            notice.textContent = `共 ${cacheEntry.tracks.length} 条`;
            notice.classList.remove('is-error');
            return;
        }
        loading = true;
        refreshButton.disabled = true;
        refreshButton.textContent = '刷新中…';
        // 有旧列表时先顶着显示：过期重拉/强刷都不打回加载态、不清列表。
        const hasOld = cacheEntry !== null && cacheEntry.tracks.length > 0;
        if (!hasOld) {
            notice.textContent = '加载中…';
            notice.classList.remove('is-error');
        }
        try {
            const tracks = await fetchBilibiliPlaylistVideos();
            cacheEntry = { tracks, fetchedAt: Date.now() };
            renderList(tracks);
            notice.textContent =
                tracks.length > 0 ? `共 ${tracks.length} 条` : '没找到歌单视频，稍后再来看看';
            notice.classList.remove('is-error');
        } catch (error) {
            // 失败保留旧列表：只在 notice 报错，不动已显示的行。
            notice.textContent = friendlySearchError(error);
            notice.classList.add('is-error');
        } finally {
            loading = false;
            refreshButton.disabled = false;
            refreshButton.textContent = '刷新列表';
        }
    };

    refreshButton.addEventListener('click', () => {
        void loadList(true);
    });

    // 切页复查：切回 B站页时列表已过期才静默重拉，没过期什么都不做。
    registerTabRecheck('bilibili', () => {
        if (cacheEntry && Date.now() - cacheEntry.fetchedAt >= POSTER_TTL_MS) {
            void loadList();
        }
    });

    void loadList();
    return section;
}

// 歌单视频详情页：与榜单详情页同款整页机制（浮层＋返回钮摘页）。
// 进页异步三源拆歌（简介时间戳＋官方章节，置顶评论仅在前两源都不足
// 时门控拉取；条数多者胜）；三源都解析不出就明说没解析到、只留整
// 条播放，不假装有分段。
function openBiliPlaylistPage(video: Track, status: HTMLElement): void {
    const page = document.createElement('div');
    page.className = 'daily-page';
    const pageHead = document.createElement('div');
    pageHead.className = 'daily-page-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'daily-page-back';
    back.textContent = '返回';
    back.addEventListener('click', () => {
        page.remove();
    });
    pageHead.appendChild(back);
    const pageTitle = document.createElement('h2');
    pageTitle.textContent = '歌单视频';
    pageHead.appendChild(pageTitle);
    page.appendChild(pageHead);

    // 头图区复用发现区今日推荐的 bili-featured 形制（封面＋标题＋UP 主）。
    const featured = document.createElement('div');
    featured.className = 'bili-featured';
    if (video.coverUrl) {
        const cover = document.createElement('img');
        cover.className = 'bili-featured-cover';
        cover.alt = '';
        cover.referrerPolicy = 'no-referrer';
        cover.src = video.coverUrl;
        cover.onerror = () => {
            cover.hidden = true;
        };
        featured.appendChild(cover);
    }
    const info = document.createElement('div');
    info.className = 'bili-featured-info';
    const title = document.createElement('div');
    title.className = 'bili-featured-title';
    title.textContent = video.title;
    const artist = document.createElement('div');
    artist.className = 'bili-featured-artist';
    artist.textContent = video.artist;
    info.append(title, artist);
    featured.appendChild(info);
    page.appendChild(featured);

    const pageSub = document.createElement('p');
    pageSub.className = 'daily-page-sub';
    pageSub.textContent = `全长 ${formatDuration(video.durationMs)} · 点分段从那一首开始连播`;
    page.appendChild(pageSub);

    const reportPlayError = (error: unknown): void => {
        status.textContent = friendlyPlayError(error);
    };

    const playWhole = document.createElement('button');
    playWhole.type = 'button';
    playWhole.className = 'login-btn';
    playWhole.textContent = '▶ 整条播放';
    playWhole.addEventListener('click', () => {
        void playQueue([video], 0).catch(reportPlayError);
    });
    page.appendChild(playWhole);

    const playSplit = document.createElement('button');
    playSplit.type = 'button';
    playSplit.className = 'login-btn';
    playSplit.textContent = '▶ 拆歌播放全部';
    playSplit.disabled = true;
    page.appendChild(playSplit);

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.textContent = '正在解析时间戳歌单…';
    page.appendChild(notice);

    const segmentList = document.createElement('ul');
    segmentList.className = 'track-list';
    page.appendChild(segmentList);

    document.body.appendChild(page);

    void (async () => {
        const bvid = video.id.startsWith('bilibili:')
            ? video.id.slice('bilibili:'.length)
            : video.id;
        // 三源拉取：view 一次拿全（简介＋aid＋时长，带 buvid 指纹＋已
        // 登录时带会话 cookie）、官方章节、pagelist 总时长并行，谁都
        // 不等谁。
        const [view, chapters, durationSec] = await Promise.all([
            fetchBilibiliViewInfo(bvid, loadBiliSession()?.cookie),
            fetchBilibiliChapters(bvid),
            fetchBilibiliVideoDurationSec(bvid)
        ]);
        // 总时长优先 pagelist 的权威秒数，其次 view 自带时长，再拿不到
        // 用搜索自带的 durationMs；再拿不到而章节可用时，用最后一条
        // 章节的段尾兜底（章节自带 endSec，不该被总时长缺失整体拖废）。
        let totalSec =
            durationSec ??
            view.durationSec ??
            (video.durationMs ? Math.round(video.durationMs / 1000) : 0);
        const descSegs = view.desc ? parseBiliDescSegments(view.desc, totalSec) : [];
        // 评论源门控：章节＋简介都不足 3 条才拉置顶评论（解析器/章节
        // 函数的口径是 ≥3 条或为空，不足即为空），常见路径零额外
        // 请求；commentSegs 为 null 表示被门控跳过、未拉。
        let commentSegs: ReturnType<typeof parseBiliDescSegments> | null = null;
        if (descSegs.length < 3 && chapters.length < 3 && view.aid) {
            commentSegs = await fetchBilibiliTopCommentSegments(
                view.aid,
                totalSec,
                loadBiliSession()?.cookie
            );
        }
        const merged = mergeBiliSegmentSources(descSegs, chapters, commentSegs ?? []);
        if (totalSec <= 0 && chapters.length > 0) {
            totalSec = chapters[chapters.length - 1]!.endSec;
        }
        const commentPart = commentSegs === null ? '未拉' : `${commentSegs.length} 条`;
        console.log(
            merged.length > 0
                ? `[Bili] 拆歌 ${bvid}：章节 ${chapters.length} 条、简介 ${descSegs.length} 条、评论 ${commentPart}，采用 ${merged.length} 条`
                : `[Bili] 拆歌 ${bvid}：章节 ${chapters.length} 条、简介 ${descSegs.length} 条、评论 ${commentPart}，均无可用分段`
        );
        if (merged.length === 0 || totalSec <= 0) {
            notice.textContent = '这条没解析到时间戳歌单，只能整条播放';
            return;
        }
        // 分段曲：id 带 @startSec 后缀（取链时剥掉），时长与起止偏移
        // 都按段算；段尾优先章节自带的 endSec，简介源才按下一条
        // start／总时长推。隐含片头段把 implicit 标记传成
        // segmentImplicit，匹配侧据此跳过（列表/队列里仍是普通一段）。
        const segments: Track[] = merged.map((seg, index) => {
            const endSec =
                seg.endSec ??
                (index + 1 < merged.length ? merged[index + 1]!.startSec : totalSec);
            return {
                id: `bilibili:${bvid}@${seg.startSec}`,
                title: seg.title,
                artist: video.artist,
                durationMs: (endSec - seg.startSec) * 1000,
                coverUrl: video.coverUrl,
                source: 'bilibili',
                segmentStartMs: seg.startSec * 1000,
                segmentEndMs: endSec * 1000,
                segmentImplicit: seg.implicit ? true : undefined
            };
        });
        playSplit.disabled = false;
        playSplit.addEventListener('click', () => {
            void playQueue(segments, 0).catch(reportPlayError);
        });
        notice.textContent = `拆出 ${segments.length} 首 · 点一首从那首起连播`;
        for (const [index, segTrack] of segments.entries()) {
            const item = document.createElement('li');
            item.className = 'track-row';
            item.style.setProperty('--hue', String(posterHue(segTrack.id)));
            const segInfo = document.createElement('div');
            segInfo.className = 'track-info';
            const name = document.createElement('div');
            name.className = 'track-title';
            name.textContent = `${index + 1}. ${segTrack.title}`;
            segInfo.appendChild(name);
            const meta = document.createElement('div');
            meta.className = 'track-meta';
            meta.textContent = `从 ${formatDuration(segTrack.segmentStartMs)} 起`;
            segInfo.appendChild(meta);
            item.appendChild(segInfo);
            const duration = document.createElement('span');
            duration.className = 'track-duration';
            duration.textContent = formatDuration(segTrack.durationMs);
            item.appendChild(duration);
            item.addEventListener('click', () => {
                void playQueue(segments, index).catch(reportPlayError);
            });
            segmentList.appendChild(item);
        }
    })();
}

// 0.1.162 搜索与推荐合并：同一列表无查询时显示该源每日推荐，
// 有查询时显示搜索结果；本地源无推荐配置，列表即本地曲库。
interface DailyConfig {
    title: string;
    sub: string;
    fetchTracks: () => Promise<Track[]>;
    isLoggedIn: () => boolean;
    loginNotice: string;
}

function renderSourceSection(
    source: AudioSource,
    status: HTMLElement,
    onQuery: (query: string) => void,
    daily?: DailyConfig
): { block: HTMLElement; search: HTMLInputElement } {
    const block = document.createElement('div');
    block.className = 'source-section';

    const searchWrap = document.createElement('div');
    searchWrap.className = 'source-search-wrap';
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = `在${source.label}里搜索歌曲、歌手或专辑`;
    search.className = 'source-search';
    searchWrap.appendChild(search);
    const searchIcon = document.createElement('span');
    searchIcon.className = 'source-search-icon';
    searchIcon.textContent = '⌕';
    searchWrap.appendChild(searchIcon);
    // 搜索历史下拉：聚焦时按当前输入过滤展示，点选即重搜；
    // mousedown 里直接应用（先于 blur 触发，不会被失焦隐藏抢掉）。
    const historyBox = document.createElement('div');
    historyBox.className = 'search-history';
    historyBox.hidden = true;
    searchWrap.appendChild(historyBox);
    const renderHistory = (): void => {
        const query = search.value.trim().toLowerCase();
        const items = loadSearchHistory(source.id).filter(
            (item) => !query || item.toLowerCase().includes(query)
        );
        historyBox.replaceChildren();
        if (items.length === 0 || document.activeElement !== search) {
            historyBox.hidden = true;
            return;
        }
        for (const item of items) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'search-history-item';
            button.textContent = item;
            button.addEventListener('mousedown', (event) => {
                event.preventDefault();
                search.value = item;
                historyBox.hidden = true;
                recordSearchHistory(source.id, item);
                onQuery(item);
                void refresh(item);
            });
            historyBox.appendChild(button);
        }
        historyBox.hidden = false;
    };
    search.addEventListener('focus', renderHistory);
    search.addEventListener('blur', () => {
        window.setTimeout(() => {
            historyBox.hidden = true;
            if (search.value.trim()) {
                recordSearchHistory(source.id, search.value);
            }
        }, 120);
    });
    search.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && search.value.trim()) {
            recordSearchHistory(source.id, search.value);
            historyBox.hidden = true;
        }
    });
    block.appendChild(searchWrap);

    // 合并列表头：无查询时是推荐标题，有查询时切成搜索结果；播放全部
    // 永远播当前列表（推荐或搜索结果）。
    let listHeadTitle: HTMLElement | undefined;
    let listHeadSub: HTMLElement | undefined;
    let listPlayAll: HTMLButtonElement | undefined;
    if (daily) {
        const listHead = document.createElement('div');
        listHead.className = 'daily-head source-list-head';
        const heading = document.createElement('h2');
        heading.textContent = daily.title;
        listHead.appendChild(heading);
        listHeadTitle = heading;
        const sub = document.createElement('span');
        sub.className = 'daily-sub';
        sub.textContent = daily.sub;
        listHead.appendChild(sub);
        listHeadSub = sub;
        block.appendChild(listHead);
        const playAll = document.createElement('button');
        playAll.type = 'button';
        playAll.className = 'login-btn source-list-playall';
        playAll.textContent = '▶ 播放全部';
        playAll.disabled = true;
        playAll.addEventListener('click', () => {
            if (loadedTracks.length > 0) {
                void playQueue(loadedTracks, 0);
            }
        });
        block.appendChild(playAll);
        listPlayAll = playAll;
    }

    // 本地页歌曲列表默认隐藏（Folia 墙面模式：墙上只放海报，歌曲在海报里和搜索里）；
    // 开关持久化，默认藏；有查询时结果照常出现，不受开关影响。
    const tracksHiddenKey = 'zx_local_tracks_hidden_v1';
    const isLocalPage = source.id === 'local';
    const tracksHidden = (): boolean => isLocalPage && localStorage.getItem(tracksHiddenKey) !== '0';
    let toggleButton: HTMLButtonElement | undefined;
    let rescanButton: HTMLButtonElement | undefined;
    let artistButton: HTMLButtonElement | undefined;
    if (isLocalPage) {
        const toolbar = document.createElement('div');
        toolbar.className = 'track-list-toolbar';
        // 6. 手动重扫：进程内缓存只在首次扫一次，新拷进手机的歌在
        // App 重启前看不到；点按强制全量重扫并刷新列表，失败保留旧列表。
        // 点按逻辑挂在 refresh 定义后（要读 refresh/notice），这里只建按钮。
        rescanButton = document.createElement('button');
        rescanButton.type = 'button';
        rescanButton.className = 'track-list-toggle';
        rescanButton.textContent = '重新扫描';
        toolbar.appendChild(rescanButton);
        toggleButton = document.createElement('button');
        toggleButton.type = 'button';
        toggleButton.className = 'track-list-toggle';
        toggleButton.textContent = tracksHidden() ? '显示歌曲' : '隐藏歌曲';
        toggleButton.addEventListener('click', () => {
            const next = !tracksHidden();
            localStorage.setItem(tracksHiddenKey, next ? '1' : '0');
            toggleButton!.textContent = next ? '显示歌曲' : '隐藏歌曲';
            // 正在搜的时候先清查询、回默认视图，开关立即生效；否则只翻列表显隐。
            if (search.value.trim()) {
                search.value = '';
                onQuery('');
                void refresh('');
            } else {
                trackList.hidden = next;
                if (next) {
                    notice.hidden = true;
                    emptyIcon.hidden = true;
                    emptyHint.hidden = true;
                }
            }
        });
        toolbar.appendChild(toggleButton);
        // 本地歌手分类（借鉴 NeriPlayer 本地歌手分类）：按主歌手聚合，
        // 点歌手进其曲目页可播放全部。按钮逻辑挂在 refresh 定义后。
        artistButton = document.createElement('button');
        artistButton.type = 'button';
        artistButton.className = 'track-list-toggle';
        artistButton.textContent = '歌手';
        toolbar.appendChild(artistButton);
        block.appendChild(toolbar);
    }

    const notice = document.createElement('p');
    notice.className = 'source-notice';
    notice.hidden = true;
    block.appendChild(notice);

    // 空态装饰：同心圆环里的渐变音符，上下浮动；只在空态时出现，
    // 不跟提示文字抢——图标与提示、副提示同显同隐。
    const emptyIcon = document.createElement('div');
    emptyIcon.className = 'source-empty-icon';
    emptyIcon.textContent = '♪';
    emptyIcon.hidden = true;
    block.appendChild(emptyIcon);

    const emptyHint = document.createElement('p');
    emptyHint.className = 'source-empty-hint';
    emptyHint.hidden = true;
    block.appendChild(emptyHint);

    const trackList = document.createElement('ul');
    trackList.className = 'track-list';
    block.appendChild(trackList);

    const artistBox = document.createElement('div');
    artistBox.className = 'artist-box';
    artistBox.hidden = true;
    block.appendChild(artistBox);

    // 3. 搜索加载更多（只有实现 searchMore 的源才有按钮，目前仅网易云）：
    // 首屏与翻页走同一接口，offset＝已加载条数；新搜词时 refresh 重置状态。
    // 点按式翻页，不做无限滚动；点“加载更多”不记搜索历史（历史只在
    // 输入回车／失焦／点选下拉时记，这里不碰输入框）。
    const canPage = typeof source.searchMore === 'function';
    let loadedTracks: Track[] = [];
    let activeQuery = '';
    let hasMore = false;
    let loadingMore = false;
    const moreButton = document.createElement('button');
    moreButton.type = 'button';
    moreButton.className = 'search-more';
    moreButton.hidden = true;
    block.appendChild(moreButton);
    const updateMoreButton = (): void => {
        if (!canPage || !activeQuery.trim() || loadedTracks.length === 0) {
            moreButton.hidden = true;
            return;
        }
        moreButton.hidden = false;
        if (loadingMore) {
            moreButton.textContent = '加载中…';
            moreButton.disabled = true;
        } else if (hasMore) {
            moreButton.textContent = '加载更多';
            moreButton.disabled = false;
        } else {
            // 到底了：按钮留成“没有更多了”置灰，不直接消失，让用户
            // 看得出已经翻到底，而不是以为按钮丢了。
            moreButton.textContent = '没有更多了';
            moreButton.disabled = true;
        }
    };
    moreButton.addEventListener('click', () => {
        if (loadingMore || !hasMore || !canPage) {
            return;
        }
        loadingMore = true;
        updateMoreButton();
        const token = requestToken;
        const query = activeQuery;
        const offset = loadedTracks.length;
        void (async () => {
            try {
                const page = await source.searchMore!(query, offset);
                if (token !== requestToken) {
                    return;
                }
                // songCount 在页间会抖动，去重防重叠。
                const seen = new Set(loadedTracks.map((track) => track.id));
                loadedTracks = [
                    ...loadedTracks,
                    ...page.tracks.filter((track) => !seen.has(track.id))
                ];
                hasMore = page.hasMore;
                renderTracks(trackList, loadedTracks, status);
            } catch (error) {
                if (token !== requestToken) {
                    return;
                }
                // 翻页失败只提示原因，已有结果保留在列表里，不清空。
                notice.textContent = friendlySearchError(error);
                notice.classList.add('is-error');
                notice.hidden = false;
            } finally {
                loadingMore = false;
                if (token === requestToken) {
                    updateMoreButton();
                }
            }
        })();
    });

    let requestToken = 0;
    let lastLinkHandled = '';

    // 合并列表的推荐态：无查询时显示每日推荐（本页内缓存，拉过一次
    // 就不再重复请求）；登录门与失败口径与原每日推荐卡一致。
    let dailyTracks: Track[] | null = null;
    const syncListPlayAll = (): void => {
        if (listPlayAll) {
            listPlayAll.disabled = loadedTracks.length === 0;
        }
    };
    const showDaily = async (token: number): Promise<void> => {
        if (!daily || !listHeadTitle || !listHeadSub) {
            return;
        }
        listHeadTitle.textContent = daily.title;
        listHeadSub.textContent = daily.sub;
        const renderDaily = (tracks: Track[]): void => {
            loadedTracks = tracks;
            activeQuery = '';
            hasMore = false;
            updateMoreButton();
            renderTracks(trackList, tracks, status);
            trackList.hidden = false;
            syncListPlayAll();
            if (tracks.length === 0) {
                notice.textContent = `今天还没有${daily.title}`;
                notice.classList.remove('is-error');
                notice.hidden = false;
                emptyIcon.hidden = false;
                emptyHint.hidden = true;
            } else {
                notice.hidden = true;
                emptyIcon.hidden = true;
                emptyHint.hidden = true;
            }
        };
        if (!daily.isLoggedIn()) {
            renderDaily([]);
            notice.textContent = daily.loginNotice;
            notice.hidden = false;
            return;
        }
        if (dailyTracks) {
            renderDaily(dailyTracks);
            return;
        }
        notice.textContent = '正在加载…';
        notice.classList.remove('is-error');
        notice.hidden = false;
        emptyIcon.hidden = true;
        emptyHint.hidden = true;
        try {
            const tracks = await daily.fetchTracks();
            if (token !== requestToken) {
                return;
            }
            dailyTracks = tracks;
            renderDaily(tracks);
        } catch (error) {
            if (token !== requestToken) {
                return;
            }
            notice.textContent = error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
                ? error.message
                : '今日推荐暂时拿不到，请稍后再试';
            notice.hidden = false;
            emptyIcon.hidden = false;
            emptyHint.hidden = true;
            syncListPlayAll();
        }
    };
    const refresh = async (query: string): Promise<void> => {
        const token = ++requestToken;
        if (isOffline() && source.id !== 'local') {
            notice.textContent = '脱机中 · 本地歌、歌单与足迹仍可使用';
            notice.classList.remove('is-error');
            notice.hidden = false;
            emptyIcon.hidden = true;
            emptyHint.hidden = true;
            return;
        }
        // 合并列表：无查询时同一列表显示每日推荐，不走搜索。
        if (daily && query.trim() === '') {
            await showDaily(token);
            return;
        }
        if (daily && listHeadTitle && listHeadSub) {
            listHeadTitle.textContent = '搜索结果';
            listHeadSub.textContent = source.label;
        }
        // 链接识别（借鉴 NeriPlayer）：粘贴链接/分享文案先识别，
        // 成功直接打开曲目/歌单，识别不了回落普通搜索。
        if (query.trim() && query !== lastLinkHandled) {
            const link = await tryRecognizeLink(query);
            if (token !== requestToken) {
                return;
            }
            if (link) {
                lastLinkHandled = query;
                activeQuery = query;
                hasMore = false;
                notice.classList.remove('is-error');
                emptyIcon.hidden = true;
                emptyHint.hidden = true;
                trackList.hidden = false;
                if (link.kind === 'tracks') {
                    loadedTracks = link.tracks;
                    updateMoreButton();
                    syncListPlayAll();
                    renderTracks(trackList, link.tracks, status);
                    notice.textContent = link.label;
                    notice.hidden = false;
                    if (link.autoplay) {
                        void playQueue(link.tracks, 0);
                    }
                    return;
                }
                if (link.kind === 'playlist') {
                    const cached = loadPlaylistCache(link.cacheKey);
                    if (cached && cached.tracks.length > 0) {
                        loadedTracks = cached.tracks;
                        updateMoreButton();
                        syncListPlayAll();
                        renderTracks(trackList, cached.tracks, status);
                        notice.textContent = link.label;
                        notice.hidden = false;
                    }
                    try {
                        const fresh = await link.fetchFresh();
                        if (token !== requestToken) {
                            return;
                        }
                        savePlaylistCache(link.cacheKey, link.label, fresh);
                        loadedTracks = fresh;
                        updateMoreButton();
                        syncListPlayAll();
                        renderTracks(trackList, fresh, status);
                        notice.textContent = `${link.label} · 共 ${fresh.length} 首`;
                        notice.hidden = false;
                    } catch (error) {
                        if (token !== requestToken) {
                            return;
                        }
                        if (cached && cached.tracks.length > 0) {
                            notice.textContent = '已显示上次缓存';
                            notice.hidden = false;
                        } else {
                            notice.textContent = friendlySearchError(error);
                            notice.classList.add('is-error');
                            notice.hidden = false;
                        }
                    }
                    return;
                }
                notice.textContent = link.message;
                notice.classList.add('is-error');
                notice.hidden = false;
                return;
            }
        }
        let tracks: Track[];
        let pageHasMore = false;
        try {
            if (canPage) {
                // 可翻页的源：首屏也走 searchMore(offset 0)，拿到 hasMore。
                const page = await source.searchMore!(query, 0);
                tracks = page.tracks;
                pageHasMore = page.hasMore;
            } else {
                tracks = await source.search(query);
            }
        } catch (error) {
            // 网络音源搜索可能失败（断网、接口限流等）：不让异常悬空，
            // 用通用提示区展示中文原因，列表保持上一次的内容。
            if (token !== requestToken) {
                return;
            }
            notice.textContent = friendlySearchError(error);
            notice.classList.add('is-error');
            notice.hidden = false;
            emptyIcon.hidden = true;
            emptyHint.hidden = true;
            return;
        }
        if (token !== requestToken) {
            return;
        }
        notice.classList.remove('is-error');
        // 新搜一个词即新一页：offset 归零、结果清空重载，按钮状态跟着走。
        activeQuery = query;
        loadedTracks = tracks;
        hasMore = pageHasMore;
        updateMoreButton();
        renderTracks(trackList, tracks, status);
        syncListPlayAll();
        if (daily && listHeadSub) {
            listHeadSub.textContent =
                tracks.length > 0 ? `${source.label} · 共 ${tracks.length} 首` : source.label;
        }
        if (isLocalPage && artistMode !== 'off' && query.trim() === '') {
            renderArtistView();
            return;
        }
        // 本地默认藏歌：无查询且开关开时列表与空态提示都不出；有查询时结果照常。
        const hideLocalList = isLocalPage && query.trim() === '' && tracksHidden();
        trackList.hidden = hideLocalList;
        if (hideLocalList) {
            notice.hidden = true;
            emptyIcon.hidden = true;
            emptyHint.hidden = true;
        }
        const localNotice = source.id === 'local' ? getLocalNotice() : null;
        if (tracks.length === 0 && localNotice) {
            notice.textContent = localNotice;
            notice.hidden = false;
            emptyIcon.hidden = false;
            emptyHint.hidden = true;
        } else if (tracks.length === 0) {
            notice.textContent = query.trim() ? '没有匹配的曲目。' : '这里还没有歌曲。';
            notice.hidden = false;
            emptyIcon.hidden = false;
            // 副提示：没搜时指引搜，有搜无结果时指引换词；主句保持原样。
            emptyHint.textContent = query.trim()
                ? '换个关键词试试。'
                : '在上面搜一首歌，结果会出现在这里。';
            emptyHint.hidden = false;
        } else {
            notice.hidden = true;
            emptyIcon.hidden = true;
            emptyHint.hidden = true;
        }
    };

    // 本地歌手分类逻辑：主歌手＝去 feat 尾巴后按合作分隔符取第一位。
    let artistMode: 'off' | 'list' | 'detail' = 'off';
    let artistDetailName = '';
    const mainArtistOf = (artist: string): string => {
        const stripped = artist
            .replace(/\s*[（(][^）)]*(?:feat\.?|ft\.?|featuring)[^）)]*[）)]/gi, '')
            .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, '');
        const first = stripped.split(/[/、,，&;；]|\s+(?:with|和|与)\s+/i)[0]?.trim() ?? '';
        return first || '未知歌手';
    };
    const artistGroups = (): Map<string, Track[]> => {
        const groups = new Map<string, Track[]>();
        for (const track of loadedTracks) {
            const name = mainArtistOf(track.artist);
            const list = groups.get(name) ?? [];
            list.push(track);
            groups.set(name, list);
        }
        return groups;
    };
    const renderArtistView = (): void => {
        if (!isLocalPage || artistMode === 'off') {
            artistBox.hidden = true;
            return;
        }
        artistBox.hidden = false;
        notice.hidden = true;
        emptyIcon.hidden = true;
        emptyHint.hidden = true;
        artistBox.replaceChildren();
        const groups = artistGroups();
        if (artistMode === 'list') {
            trackList.hidden = true;
            const names = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'zh'));
            if (names.length === 0) {
                const empty = document.createElement('p');
                empty.className = 'source-notice';
                empty.textContent = '本地还没有歌曲。';
                artistBox.appendChild(empty);
                return;
            }
            for (const name of names) {
                const row = document.createElement('button');
                row.type = 'button';
                row.className = 'artist-row';
                const nameEl = document.createElement('span');
                nameEl.textContent = name;
                const countEl = document.createElement('span');
                countEl.className = 'artist-count';
                countEl.textContent = `${groups.get(name)!.length} 首`;
                row.append(nameEl, countEl);
                row.addEventListener('click', () => {
                    artistMode = 'detail';
                    artistDetailName = name;
                    renderArtistView();
                });
                artistBox.appendChild(row);
            }
            return;
        }
        const tracks = groups.get(artistDetailName) ?? [];
        const head = document.createElement('div');
        head.className = 'artist-detail-head';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'track-list-toggle';
        back.textContent = '‹ 歌手';
        back.addEventListener('click', () => {
            artistMode = 'list';
            renderArtistView();
        });
        const nameEl = document.createElement('span');
        nameEl.className = 'artist-detail-name';
        nameEl.textContent = `${artistDetailName} · ${tracks.length} 首`;
        const playAll = document.createElement('button');
        playAll.type = 'button';
        playAll.className = 'track-list-toggle';
        playAll.textContent = '▶ 播放全部';
        playAll.addEventListener('click', () => {
            if (tracks.length > 0) {
                void playQueue(tracks, 0);
            }
        });
        head.append(back, nameEl, playAll);
        artistBox.appendChild(head);
        trackList.hidden = false;
        renderTracks(trackList, tracks, status);
    };
    if (isLocalPage && artistButton) {
        const button = artistButton;
        button.addEventListener('click', () => {
            artistMode = artistMode === 'off' ? 'list' : 'off';
            button.textContent = artistMode === 'off' ? '歌手' : '歌曲';
            if (artistMode === 'off') {
                artistBox.hidden = true;
                void refresh(search.value);
            } else {
                renderArtistView();
            }
        });
    }

    onOfflineChange((offlineNow) => {
        if (!offlineNow && source.id !== 'local') {
            void refresh(search.value);
        }
    });
    search.addEventListener('input', () => {
        if (search.value.trim()) {
            artistMode = 'off';
            artistBox.hidden = true;
            if (artistButton) {
                artistButton.textContent = '歌手';
            }
        }
        onQuery(search.value);
        void refresh(search.value);
        renderHistory();
    });
    // 6. 手动重扫点按：rescan 已把新缓存写好（失败时缓存不动），
    // refresh 只读缓存、不重复扫；失败时列表仍是旧缓存，只补一句提示。
    if (isLocalPage && rescanButton) {
        const button = rescanButton;
        button.addEventListener('click', () => {
            if (button.disabled) {
                return;
            }
            button.disabled = true;
            button.textContent = '扫描中…';
            void (async () => {
                const result = await rescanLocalLibrary();
                await refresh(search.value);
                if (result.failed) {
                    notice.textContent =
                        getLocalNotice() ?? '重新扫描失败，已保留旧列表。';
                    notice.classList.add('is-error');
                    notice.hidden = false;
                    button.textContent = '重新扫描';
                } else {
                    notice.classList.remove('is-error');
                    button.textContent = result.changed
                        ? `已更新，共 ${result.tracks.length} 首`
                        : '没有变化';
                    window.setTimeout(() => {
                        button.textContent = '重新扫描';
                    }, 2500);
                }
                button.disabled = false;
            })();
        });
    }
    void refresh('');

    return { block, search };
}

function renderTracks(list: HTMLElement, tracks: Track[], status: HTMLElement): void {
    list.replaceChildren();
    const playingId = getCurrentState().track?.id;
    const makeEq = (): HTMLElement => {
        const eq = document.createElement('span');
        eq.className = 'track-eq';
        eq.setAttribute('aria-hidden', 'true');
        for (let i = 0; i < 3; i++) {
            eq.appendChild(document.createElement('i'));
        }
        return eq;
    };
    for (const [index, track] of tracks.entries()) {
        const item = document.createElement('li');
        item.className = 'track-row';
        // 正在播行的渐变与辉光取色：曲目 id 哈希，与海报同一口径。
        item.style.setProperty('--hue', String(posterHue(track.id)));
        if (track.id === playingId) {
            item.classList.add('is-playing');
        }

        if (track.coverUrl) {
            const cover = document.createElement('img');
            cover.className = 'track-cover';
            cover.referrerPolicy = 'no-referrer';
            cover.src = track.coverUrl;
            cover.alt = '';
            cover.onerror = () => {
                cover.remove();
            };
            item.appendChild(cover);
        } else {
            const glyph = document.createElement('span');
            glyph.className = 'track-glyph';
            glyph.textContent = '♪';
            item.appendChild(glyph);
        }

        const info = document.createElement('div');
        info.className = 'track-info';

        const name = document.createElement('div');
        name.className = 'track-title';
        name.textContent = track.title;
        info.appendChild(name);

        const meta = document.createElement('div');
        meta.className = 'track-meta';
        const albumPart = track.album ? ` · ${track.album}` : '';
        meta.textContent = `${track.artist}${albumPart}`;
        info.appendChild(meta);

        // 0.1.80 磁带小窗：纯装饰，两轴 + 磁带条，不参与点击。
        const tape = document.createElement('div');
        tape.className = 'track-tape';
        tape.setAttribute('aria-hidden', 'true');
        const reelLeft = document.createElement('span');
        reelLeft.className = 'track-reel';
        const tapeBar = document.createElement('span');
        tapeBar.className = 'track-tape-bar';
        const reelRight = document.createElement('span');
        reelRight.className = 'track-reel';
        tape.append(reelLeft, tapeBar, reelRight);
        info.appendChild(tape);
        item.appendChild(info);

        if (track.id === playingId) {
            item.appendChild(makeEq());
        }

        const duration = document.createElement('span');
        duration.className = 'track-duration';
        duration.textContent = formatDuration(track.durationMs);
        item.appendChild(duration);

        // 整行可点：此前只有右侧小按钮有点击，点行本身（封面/歌名/歌手）
        // 全无反应——2026-10-26 用户在 YTM 搜索里点晴天那行正是这样哑火，
        // 日志里连取链都没出现。行点击与按钮共用同一处理，按钮处阻止冒泡，
        // 免得一次点触发两次（0.1.36 的同队列去重本已兜底，这里再挡一层）。
        const playFromRow = (): void => {
            void (async () => {
                try {
                    await playQueue(tracks, index);
                    // 成功后刷新本列表的高亮：旧行去高亮与均衡器，点中行加上。
                    for (const row of list.querySelectorAll('.track-row.is-playing')) {
                        row.classList.remove('is-playing');
                        row.querySelector('.track-eq')?.remove();
                    }
                    item.classList.add('is-playing');
                    duration.before(makeEq());
                } catch (error) {
                    status.textContent = friendlyPlayError(error);
                }
            })();
        };
        item.addEventListener('click', playFromRow);

        const playButton = document.createElement('button');
        playButton.type = 'button';
        playButton.className = 'track-play';
        playButton.textContent = '▶';
        playButton.addEventListener('click', (event) => {
            event.stopPropagation();
            playFromRow();
        });
        item.appendChild(playButton);

        // 0.1.109 自建歌单：行尾 ＋，点开底部 sheet 选歌单加入（阻止冒泡，免得触发整行播放）。
        const addButton = document.createElement('button');
        addButton.type = 'button';
        addButton.className = 'track-add-btn';
        addButton.textContent = '＋';
        addButton.setAttribute('aria-label', '加入歌单');
        addButton.addEventListener('click', (event) => {
            event.stopPropagation();
            openAddToPlaylistSheet(track);
        });
        item.appendChild(addButton);

        list.appendChild(item);
    }
}
