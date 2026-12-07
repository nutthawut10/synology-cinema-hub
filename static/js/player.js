let video = null;
let saveProgressInterval = null;
let bufferMonitorInterval = null;
let movieId = null;
let movieExt = '';
let hlsInstance = null;
let hlsReconnectTimer = null;
let subtitleInitTimer = null;
let resumeApplied = false;
let variantAbortController = null;

// Active stream state & time offset (for HLS seek / Live Remux seek)
let currentActiveMode = 'direct'; // 'direct' | 'hls' | 'remux'
let streamTimeOffset = 0;
let pendingInitialSeek = null;

// A-B Loop state
let loopA = null;
let loopB = null;
let lastLoopSeekMs = 0;

// Web Audio Boost state (lazy-attached ONLY when gain > 1.0x)
let audioCtx = null;
let gainNode = null;

// Playback intent, Stall Watchdog & Fold 7 Interrupt Recovery state
let userIntendedPlay = false;
let explicitUserPause = false;
let lastPauseReason = '-';
let lastViewportChangeMs = 0;
let viewportResumeTimer = null;
let watchdogInterval = null;
let recoveryReconnectTimer = null;
let stallWaitingSinceMs = 0;
let pausedLowReadySinceMs = 0;
let lastProgressTime = -1;
let lastProgressWallMs = 0;
let recoveryAttempts = 0;
let lastRecoveryMs = 0;
let lastMediaSessionPosUpdateMs = 0;
let pauseAutoResumeTimestamps = [];
let watchdogAutoResumeTimestamps = [];
let hlsDirectFallbackUsed = false;
const MAX_RECOVERY_ATTEMPTS = 5;

// Native Player Mode & Diagnostics HUD state
let nativePlayerMode = false;
let debugHudVisible = false;
let debugHudInterval = null;
const diagEvents = [];

// Screen Wake Lock sentinel
let wakeLockSentinel = null;

// Sleep Timer state
let sleepTimerInterval = null;
let sleepTimerEndMs = 0;
let sleepTimerMode = ''; // '' | 'countdown' | 'end'

// Shared touch-gesture coordination (prevents swipe/scrub from accidentally triggering taps)
let isVerticalSwiping = false;
let lastSwipeEndMs = 0;

// Video fit states
const fitModes = ['contain', 'cover', 'fill'];
const fitLabels = ['สัดส่วน: ปกติ', 'สัดส่วน: เต็มกรอบ (Crop)', 'สัดส่วน: ยืดเต็มจอ'];
let currentFitIndex = 0;

function $id(id) {
    return document.getElementById(id);
}

function setText(id, val) {
    const el = $id(id);
    if (el) el.innerText = val;
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>'"]/g,
        (tag) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
    );
}

function escapeJs(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '&quot;')
        .replace(/</g, '\\x3c')
        .replace(/>/g, '\\x3e')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
}

document.addEventListener('DOMContentLoaded', () => {
    // Lock Mobile Pinch-to-Zoom & Browser Page Zoom (Native iOS / Android App Feel)
    document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
    document.addEventListener('gesturechange', (e) => e.preventDefault(), { passive: false });
    document.addEventListener('gestureend', (e) => e.preventDefault(), { passive: false });
    document.addEventListener('touchmove', (e) => {
        if (e.touches && e.touches.length > 1) e.preventDefault();
    }, { passive: false });
    window.addEventListener('wheel', (e) => {
        if (e.ctrlKey) e.preventDefault();
    }, { passive: false });

    // Register PWA Service Worker
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    }

    initScrollTopButton();

    video = $id('cinema-video');
    if (!video) return;
    movieId = video.dataset.movieId;
    movieExt = (video.dataset.extension || '').toLowerCase();

    // Restore persistent volume & playback rate
    try {
        const savedVol = localStorage.getItem('player_volume');
        if (savedVol !== null && !isNaN(parseFloat(savedVol))) {
            video.volume = Math.max(0, Math.min(1, parseFloat(savedVol)));
        }
        const savedMuted = localStorage.getItem('player_muted');
        if (savedMuted !== null) {
            video.muted = (savedMuted === 'true');
        }
        const savedSpeed = localStorage.getItem('player_playback_rate');
        if (savedSpeed !== null && !isNaN(parseFloat(savedSpeed))) {
            const rate = Math.max(0.25, Math.min(2.5, parseFloat(savedSpeed)));
            video.playbackRate = rate;
            const speedSelect = $id('speed-select');
            if (speedSelect) speedSelect.value = String(rate);
        }
        const userPrefMode = localStorage.getItem('preferred_stream_mode');
        const streamSelect = $id('stream-mode-select');
        if (userPrefMode && streamSelect) {
            streamSelect.value = userPrefMode;
        }
        const autoNextToggle = $id('autoplay-next-toggle');
        if (autoNextToggle) {
            autoNextToggle.checked = (localStorage.getItem('player_autoplay_next') === 'true');
        }
        if (localStorage.getItem('jav_lights_off') === '1') {
            applyLightsOffState(true, true);
        }
        if (localStorage.getItem('player_native_mode') === '1') {
            applyNativePlayerMode(true, true);
        }
        if (localStorage.getItem('player_debug_hud') === '1') {
            togglePlayerDebugHud(true, true);
        }
    } catch (e) {}

    video.addEventListener('volumechange', () => {
        try {
            localStorage.setItem('player_volume', video.volume);
            localStorage.setItem('player_muted', video.muted);
        } catch (e) {}
    });
    video.addEventListener('ratechange', () => {
        try {
            localStorage.setItem('player_playback_rate', video.playbackRate);
        } catch (e) {}
    });

    initMediaSession();
    initVideoStream();
    setupPlayerEvents();
    initPlaybackWatchdog();
    setupKeyboardShortcuts();
    loadMovieDetailsAndRelated();
    initVideoBufferMonitor();
    checkAndShowResumeBanner();
    initYouTubePlayerControls();
    initYouTubeScrubPreview();
    initMobileSwipeGestures();
    updateProDeckSummary();
});

// ==================== PLAYER DIAGNOSTICS HUD & NATIVE PLAYER MODE ====================

function logPlayerDiag(tag, detail = '') {
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    const cur = video ? (video.currentTime || 0).toFixed(1) : '-';
    const rs = video ? video.readyState : '-';
    const ns = video ? video.networkState : '-';
    const line = `${ts} [${tag}] t=${cur}s rs=${rs} ns=${ns}${detail ? ' | ' + detail : ''}`;
    try {
        console.info('[PlayerDiag]', line);
    } catch (e) {}
    diagEvents.unshift(line);
    if (diagEvents.length > 14) diagEvents.length = 14;
    if (debugHudVisible) renderDebugHud();
}

function getNativeBufferedAheadQuick() {
    if (!video || !video.buffered || video.buffered.length === 0) return 0;
    const cur = video.currentTime || 0;
    for (let i = 0; i < video.buffered.length; i++) {
        const s = video.buffered.start(i);
        const e = video.buffered.end(i);
        if (cur >= s - 1.5 && cur <= e) return Math.max(0, e - cur);
    }
    return 0;
}

function renderDebugHud() {
    if (!debugHudVisible) return;
    const statsEl = $id('debug-hud-stats');
    const logEl = $id('debug-hud-log');
    if (statsEl && video) {
        const ahead = getNativeBufferedAheadQuick().toFixed(1);
        const effCur = getEffectiveCurrentTime().toFixed(1);
        const effDur = getEffectiveDuration().toFixed(0);
        const errCode = video.error ? video.error.code : 0;
        statsEl.textContent =
            `mode=${currentActiveMode}${nativePlayerMode ? '+native' : ''} | state=${video.paused ? 'PAUSED' : 'PLAYING'}${video.ended ? '(END)' : ''}\n` +
            `time=${effCur}s / ${effDur}s | buf=+${ahead}s | rs=${video.readyState} ns=${video.networkState} err=${errCode}\n` +
            `intent=${userIntendedPlay ? 1 : 0} recov=${recoveryAttempts}/${MAX_RECOVERY_ATTEMPTS} lastPause=${lastPauseReason}`;
    }
    if (logEl) {
        logEl.innerHTML = diagEvents.map((l) => `<div>${escapeHtml(l)}</div>`).join('');
    }
}

function togglePlayerDebugHud(forceState = null, silent = false) {
    const hud = $id('player-debug-hud');
    const btn = $id('btn-debug-hud');
    debugHudVisible = typeof forceState === 'boolean' ? forceState : !debugHudVisible;
    if (hud) hud.style.display = debugHudVisible ? 'block' : 'none';
    if (btn) btn.classList.toggle('btn-primary', debugHudVisible);
    try { localStorage.setItem('player_debug_hud', debugHudVisible ? '1' : '0'); } catch (e) {}

    if (debugHudInterval) {
        clearInterval(debugHudInterval);
        debugHudInterval = null;
    }
    if (debugHudVisible) {
        renderDebugHud();
        debugHudInterval = setInterval(renderDebugHud, 1000);
    }
    if (!silent) {
        showPlayerNotice(debugHudVisible ? '🐞 เปิด Player Debug HUD แล้ว' : 'ปิด Player Debug HUD');
    }
}

function applyNativePlayerMode(enabled, silent = false) {
    nativePlayerMode = Boolean(enabled);
    const ytControls = $id('yt-player-controls');
    const stage = $id('player-frame');
    const btn = $id('btn-native-controls');
    const toggleEl = $id('native-player-toggle');

    if (video) {
        video.controls = nativePlayerMode;
    }
    if (ytControls) {
        ytControls.style.display = nativePlayerMode ? 'none' : '';
    }
    if (stage) {
        stage.classList.toggle('native-player-mode', nativePlayerMode);
        if (nativePlayerMode) stage.classList.remove('hide-controls');
    }
    if (btn) {
        btn.classList.toggle('btn-primary', nativePlayerMode);
    }
    if (toggleEl && toggleEl.checked !== nativePlayerMode) {
        toggleEl.checked = nativePlayerMode;
    }
    try { localStorage.setItem('player_native_mode', nativePlayerMode ? '1' : '0'); } catch (e) {}
    logPlayerDiag('native-mode', nativePlayerMode ? 'ON' : 'OFF');
    if (!silent) {
        showPlayerNotice(nativePlayerMode
            ? '📱 เปิดโหมด Native Player (ใช้แถบควบคุมมาตรฐานเบราว์เซอร์)'
            : 'ปิดโหมด Native Player (ใช้แถบควบคุม YouTube)');
    }
}

function toggleNativePlayerMode(forceState = null) {
    const target = typeof forceState === 'boolean' ? forceState : !nativePlayerMode;
    applyNativePlayerMode(target, false);
}

function safeAutoPlay(reason = 'autoplay') {
    if (!video) return Promise.resolve();
    const overlay = $id('tap-to-play-overlay');
    resumeAudioContextIfNeeded();
    let playPromise;
    try {
        playPromise = video.play();
    } catch (e) {
        logPlayerDiag('play-throw', `${reason}: ${e && e.name ? e.name : e}`);
        if (overlay && video.paused) overlay.classList.remove('hidden');
        return Promise.resolve();
    }
    if (playPromise && typeof playPromise.then === 'function') {
        return playPromise.then(() => {
            userIntendedPlay = true;
            explicitUserPause = false;
            pausedLowReadySinceMs = 0;
            if (overlay) overlay.classList.add('hidden');
        }).catch((err) => {
            const errName = (err && err.name) ? err.name : 'PlayRejected';
            logPlayerDiag('play-rejected', `${reason}: ${errName}`);
            if (errName === 'NotAllowedError' || (video && video.paused)) {
                if (overlay) overlay.classList.remove('hidden');
            }
        });
    }
    return Promise.resolve();
}

function fallbackHlsToDirect(noticeMsg) {
    if (!video || !movieId) return;
    const cur = getEffectiveCurrentTime();
    hlsDirectFallbackUsed = true;
    logPlayerDiag('hls-fallback-direct', `at ${cur.toFixed(1)}s`);
    if (noticeMsg) showPlayerNotice(noticeMsg);
    if (hlsInstance) {
        try { hlsInstance.destroy(); } catch (e) {}
        hlsInstance = null;
    }
    currentActiveMode = 'direct';
    syncStreamModeButtons('direct');
    streamTimeOffset = 0;
    video.src = `/stream/${encodeURIComponent(movieId)}`;
    video.load();
    if (cur > 0.2) {
        pendingInitialSeek = cur;
    }
    safeAutoPlay('hls-fallback-direct');
    updateProDeckSummary();
}

// ==================== DURATION & TIME HELPERS ====================

function getEffectiveDuration() {
    if (!video) return 0;
    const dbDur = parseFloat(video.dataset.duration || 0);
    const vidDur = (isFinite(video.duration) && video.duration > 0) ? (streamTimeOffset + video.duration) : 0;
    if (currentActiveMode === 'hls' || currentActiveMode === 'remux') {
        return dbDur > 0 ? Math.max(dbDur, vidDur) : vidDur;
    }
    return vidDur > 0 ? vidDur : dbDur;
}

function getEffectiveCurrentTime() {
    if (!video) return 0;
    return streamTimeOffset + (video.currentTime || 0);
}

// ==================== STREAM INITIALIZATION & SWITCHING ====================

let subtitleUserDisabled = false;

function initVideoStream(startOffsetSec = 0, shouldPlay = true) {
    if (!video || !movieId) return;

    if (hlsReconnectTimer) {
        clearTimeout(hlsReconnectTimer);
        hlsReconnectTimer = null;
    }
    if (subtitleInitTimer) {
        clearTimeout(subtitleInitTimer);
        subtitleInitTimer = null;
    }

    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
                  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

    const streamSelect = $id('stream-mode-select');
    let userPref = null;
    try { userPref = localStorage.getItem('preferred_stream_mode'); } catch (e) {}

    const ext = (video.dataset.extension || '').toLowerCase();
    let modeToUse = 'direct';

    if (userPref && ['direct', 'hls', 'remux'].includes(userPref)) {
        modeToUse = userPref;
    } else if (streamSelect && ['direct', 'hls', 'remux'].includes(streamSelect.value)) {
        modeToUse = streamSelect.value;
    } else {
        modeToUse = (isIOS || isSafari || ext === '.mkv') ? 'hls' : 'direct';
    }

    currentActiveMode = modeToUse;
    syncStreamModeButtons(modeToUse);

    if (modeToUse !== 'direct') {
        abortActivePreloader(0);
    }
    if (recoveryReconnectTimer) {
        clearTimeout(recoveryReconnectTimer);
        recoveryReconnectTimer = null;
    }

    const badgeEl = $id('active-stream-badge');

    if (hlsInstance) {
        try { hlsInstance.destroy(); } catch (e) {}
        hlsInstance = null;
    }

    streamTimeOffset = Math.max(0, Math.floor(startOffsetSec || 0));

    const safeId = encodeURIComponent(movieId);
    const hlsUrl = `/hls/${safeId}/master.m3u8` + (streamTimeOffset > 0 ? `?start=${streamTimeOffset}` : '');
    const directUrl = `/stream/${safeId}`;

    if (badgeEl) {
        if (modeToUse === 'hls') {
            badgeEl.innerText = isIOS ? 'โหมด: iOS Native HLS' : 'โหมด: HLS (รองรับมือถือ/MKV)';
            badgeEl.style.color = '#38bdf8';
        } else if (modeToUse === 'remux') {
            badgeEl.innerText = 'โหมด: Live Remux (แก้เสียง)';
            badgeEl.style.color = '#f59e0b';
        } else {
            badgeEl.innerText = 'โหมด: สตรีมตรง (HTTP 206)';
            badgeEl.style.color = '#4ade80';
        }
    }

    const applySavedPlaybackRate = () => {
        const speedEl = $id('speed-select');
        let rate = speedEl ? parseFloat(speedEl.value || '1') : 1;
        if (isNaN(rate) || rate <= 0) {
            try { rate = parseFloat(localStorage.getItem('player_playback_rate') || '1'); } catch (e) { rate = 1; }
        }
        if (video && !isNaN(rate) && rate > 0) {
            video.playbackRate = rate;
        }
    };

    const startOrKeepPaused = () => {
        applySavedPlaybackRate();
        if (shouldPlay) tryAutoplayOrShowOverlay();
        else {
            lastPauseReason = 'init-keep-paused';
            explicitUserPause = true;
            video.pause();
        }
    };

    if (modeToUse === 'remux') {
        const hh = String(Math.floor(streamTimeOffset / 3600)).padStart(2, '0');
        const mm = String(Math.floor((streamTimeOffset % 3600) / 60)).padStart(2, '0');
        const ss = String(Math.floor(streamTimeOffset % 60)).padStart(2, '0');
        video.src = `/stream/${safeId}?remux=1&start=${hh}:${mm}:${ss}`;
        video.load();
        startOrKeepPaused();
    } else if (modeToUse === 'hls') {
        if (window.Hls && Hls.isSupported()) {
            const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
            let hlsNetworkRetries = 0;
            let hlsMediaRetries = 0;
            let hlsNonFatalStallCount = 0;
            let lastHlsRecoverMs = 0;

            hlsInstance = new Hls({
                startPosition: 0,
                maxBufferLength: isMobileDevice ? 45 : 300,
                maxMaxBufferLength: isMobileDevice ? 90 : 600,
                backBufferLength: isMobileDevice ? 15 : 60,
                maxBufferSize: (isMobileDevice ? 35 : 300) * 1024 * 1024,
                liveSyncDurationCount: 3,
                maxBufferHole: 0.5,
                highBufferWatchdogPeriod: 2,
                nudgeOffset: 0.15,
                nudgeMaxRetry: 8,
                enableWorker: true,
                startFragPrefetch: !isMobileDevice
            });
            const localHls = hlsInstance;
            localHls.loadSource(hlsUrl);
            localHls.attachMedia(video);
            localHls.on(Hls.Events.MANIFEST_PARSED, () => {
                if (hlsInstance !== localHls) return;
                logPlayerDiag('hls-manifest', `offset=${streamTimeOffset}s`);
                startOrKeepPaused();
                renderBufferedBar();
            });
            localHls.on(Hls.Events.FRAG_LOADED, (event, data) => {
                if (hlsInstance !== localHls) return;
                hlsNetworkRetries = 0;
                hlsMediaRetries = 0;
                hlsNonFatalStallCount = 0;
                renderBufferedBar();
                try {
                    const stats = data && data.frag && data.frag.stats;
                    const speedBadge = $id('buffer-speed');
                    if (stats && stats.loaded > 0 && stats.loading && speedBadge) {
                        const ms = (stats.loading.end || performance.now()) - (stats.loading.start || 0);
                        if (ms > 5) {
                            const mbps = ((stats.loaded * 8) / (ms / 1000) / (1024 * 1024)).toFixed(1);
                            speedBadge.innerText = `${mbps} Mbps`;
                            speedBadge.style.display = 'inline-block';
                        }
                    }
                } catch (e) {}
            });
            localHls.on(Hls.Events.BUFFER_APPENDED, () => {
                if (hlsInstance !== localHls) return;
                renderBufferedBar();
            });
            localHls.on(Hls.Events.ERROR, (event, data) => {
                if (hlsInstance !== localHls || !data) return;
                const details = data.details || 'unknown';
                const curPos = Math.max(0, video ? (video.currentTime || 0) : 0);

                // Handle non-fatal MSE / buffer errors that can silently freeze Android Chrome
                if (!data.fatal) {
                    logPlayerDiag('hls-nonfatal', details);
                    const nowMs = Date.now();
                    if (
                        details === Hls.ErrorDetails.BUFFER_FULL_ERROR ||
                        details === Hls.ErrorDetails.BUFFER_APPEND_ERROR ||
                        details === Hls.ErrorDetails.FRAG_PARSING_ERROR
                    ) {
                        if (nowMs - lastHlsRecoverMs > 3000) {
                            lastHlsRecoverMs = nowMs;
                            hlsMediaRetries += 1;
                            if (hlsMediaRetries <= 3) {
                                localHls.recoverMediaError();
                            } else if (movieExt === '.mp4' && !hlsDirectFallbackUsed) {
                                fallbackHlsToDirect('HLS บัฟเฟอร์สะดุด สลับไปสตรีมตรง (MP4)...');
                            }
                        }
                    } else if (details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
                        hlsNonFatalStallCount += 1;
                        if (userIntendedPlay && video && !video.ended && nowMs - lastHlsRecoverMs > 2500) {
                            if (hlsNonFatalStallCount === 3) {
                                lastHlsRecoverMs = nowMs;
                                try {
                                    if (video.readyState >= 1) video.currentTime = curPos + 0.15;
                                    localHls.startLoad(curPos);
                                    safeAutoPlay('hls-nonfatal-nudge');
                                } catch (e) {}
                            } else if (hlsNonFatalStallCount >= 6) {
                                lastHlsRecoverMs = nowMs;
                                hlsNonFatalStallCount = 0;
                                if (hlsMediaRetries < 3) {
                                    hlsMediaRetries += 1;
                                    localHls.recoverMediaError();
                                } else if (movieExt === '.mp4' && !hlsDirectFallbackUsed) {
                                    fallbackHlsToDirect('HLS สะดุดซ้ำ สลับไปสตรีมตรง (MP4)...');
                                }
                            }
                        }
                    }
                    return;
                }

                console.warn('HLS stream fatal error:', details);
                logPlayerDiag('hls-fatal', `${data.type}:${details}`);
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR && hlsNetworkRetries < 4) {
                    hlsNetworkRetries += 1;
                    localHls.startLoad(curPos);
                } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsMediaRetries < 3) {
                    hlsMediaRetries += 1;
                    localHls.recoverMediaError();
                } else if (movieExt === '.mp4' && !hlsDirectFallbackUsed) {
                    fallbackHlsToDirect('HLS ไม่เสถียร กำลังสลับไปสตรีมตรง (Direct MP4)...');
                } else {
                    showPlayerNotice('HLS สตรีมกำลังเชื่อมต่อใหม่...');
                    try { localHls.destroy(); } catch (e) {}
                    if (hlsInstance === localHls) hlsInstance = null;
                    hlsReconnectTimer = setTimeout(() => {
                        hlsReconnectTimer = null;
                        if (currentActiveMode === 'hls') {
                            initVideoStream(getEffectiveCurrentTime(), userIntendedPlay || (video ? !video.paused : false));
                        }
                    }, 1800);
                }
            });
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = hlsUrl;
            video.load();
            startOrKeepPaused();
        } else {
            video.src = directUrl;
            video.load();
            startOrKeepPaused();
        }
    } else {
        // Direct HTTP 206 Range Stream
        streamTimeOffset = 0;
        video.src = directUrl;
        video.load();
        if (startOffsetSec > 0.2) {
            pendingInitialSeek = startOffsetSec;
        }
        startOrKeepPaused();
    }

    // Ensure subtitle tracks respect user toggle state
    subtitleInitTimer = setTimeout(() => {
        subtitleInitTimer = null;
        try {
            if (video && video.textTracks && video.textTracks.length > 0) {
                const subTrack = video.textTracks[0];
                if (subTrack && subTrack.mode !== 'disabled') {
                    subTrack.mode = subtitleUserDisabled ? 'hidden' : 'showing';
                }
            }
        } catch (e) {}
    }, 400);

    updateProDeckSummary();
}

function syncStreamModeButtons(activeMode) {
    const btnDirect = $id('mode-direct');
    const btnHls = $id('mode-hls');
    const btnRemux = $id('mode-remux');
    const streamSelect = $id('stream-mode-select');

    if (btnDirect) btnDirect.classList.toggle('btn-primary', activeMode === 'direct');
    if (btnHls) btnHls.classList.toggle('btn-primary', activeMode === 'hls');
    if (btnRemux) btnRemux.classList.toggle('btn-primary', activeMode === 'remux');

    if (streamSelect && streamSelect.value !== activeMode) {
        streamSelect.value = activeMode;
    }
}

function tryAutoplayOrShowOverlay() {
    if (!video) return;
    safeAutoPlay('try-autoplay');
}

function startMobilePlayback() {
    if (!video) return;
    const overlay = $id('tap-to-play-overlay');
    if (overlay) overlay.classList.add('hidden');
    userIntendedPlay = true;
    explicitUserPause = false;
    recoveryAttempts = 0;
    pausedLowReadySinceMs = 0;
    logPlayerDiag('user-tap-play', 'overlay');
    safeAutoPlay('tap-to-play').then(() => {
        if (video && video.paused) {
            showPlayerNotice('กำลังโหลดสตรีม...');
        }
    });
}

function switchStreamMode(mode) {
    if (!video) return;
    const curTime = getEffectiveCurrentTime();
    hlsDirectFallbackUsed = false;
    userIntendedPlay = true;
    explicitUserPause = false;
    logPlayerDiag('switch-mode', `${currentActiveMode}->${mode}`);

    try { localStorage.setItem('preferred_stream_mode', mode); } catch (e) {}

    const streamSelect = $id('stream-mode-select');
    if (streamSelect && streamSelect.value !== mode) {
        streamSelect.value = mode;
    }

    initVideoStream(curTime > 2 ? curTime : 0, true);

    const modeNames = {
        auto: 'อัตโนมัติ',
        direct: 'สตรีมตรง (Direct HTTP 206)',
        hls: 'HLS (มือถือ / MKV)',
        remux: 'Live Remux (แก้เสียง MKV)'
    };
    showPlayerNotice(`คงโหมดสตรีม: ${modeNames[mode] || mode}`);
}

function setStreamMode(mode) {
    switchStreamMode(mode);
}

// ==================== SEEKING & PLAYER EVENTS ====================

function seekToTime(targetSec) {
    if (!video) return;
    const dur = getEffectiveDuration();
    const clampedSec = Math.max(0, dur > 0 ? Math.min(dur - 0.5, targetSec) : targetSec);

    if (currentActiveMode === 'remux') {
        initVideoStream(clampedSec, userIntendedPlay || !video.paused);
        return;
    }

    if (currentActiveMode === 'hls') {
        const localTarget = clampedSec - streamTimeOffset;
        let bufferedHlsDur = (isFinite(video.duration) && video.duration > 0) ? video.duration : 0;
        if (bufferedHlsDur <= 0 && video.buffered && video.buffered.length > 0) {
            bufferedHlsDur = video.buffered.end(video.buffered.length - 1);
        }
        if (localTarget >= 0 && bufferedHlsDur > 4 && localTarget <= bufferedHlsDur - 1.5) {
            try { video.currentTime = localTarget; } catch (e) {}
        } else {
            showPlayerNotice(`กำลังข้ามไปที่ ${formatSeconds(clampedSec)}...`);
            initVideoStream(clampedSec, userIntendedPlay || !video.paused);
        }
        return;
    }

    // Direct Stream (HTTP 206 Range)
    streamTimeOffset = 0;
    if (video.readyState >= 1) {
        try {
            video.currentTime = clampedSec;
        } catch (e) {
            pendingInitialSeek = clampedSec;
        }
    } else {
        pendingInitialSeek = clampedSec;
    }
}

function setupPlayerEvents() {
    video.addEventListener('loadedmetadata', () => {
        if (pendingInitialSeek !== null && currentActiveMode === 'direct') {
            const target = pendingInitialSeek;
            pendingInitialSeek = null;
            try { video.currentTime = target; } catch (e) {}
        }
        applyResumeTime();
        updateMediaSessionPosition(true);
    });

    video.addEventListener('playing', () => {
        const overlay = $id('tap-to-play-overlay');
        if (overlay) overlay.classList.add('hidden');
        stallWaitingSinceMs = 0;
        pausedLowReadySinceMs = 0;
        lastProgressTime = video.currentTime || 0;
        lastProgressWallMs = Date.now();
        resumeAudioContextIfNeeded();
        requestWakeLock();
        updateMediaSessionState('playing');
        updateMediaSessionPosition(true);
        logPlayerDiag('playing', currentActiveMode);
    });

    video.addEventListener('canplay', () => {
        stallWaitingSinceMs = 0;
        pausedLowReadySinceMs = 0;
    });

    video.addEventListener('waiting', () => {
        abortActivePreloader(6000);
        if (userIntendedPlay && !video.paused && !video.ended && !stallWaitingSinceMs) {
            stallWaitingSinceMs = Date.now();
        }
        logPlayerDiag('waiting', currentActiveMode);
    });

    video.addEventListener('stalled', () => {
        abortActivePreloader(6000);
        if (userIntendedPlay && !video.paused && !video.ended && !stallWaitingSinceMs) {
            stallWaitingSinceMs = Date.now();
        }
        logPlayerDiag('stalled', currentActiveMode);
    });

    video.addEventListener('seeking', () => {
        abortActivePreloader(3000);
        stallWaitingSinceMs = 0;
        pausedLowReadySinceMs = 0;
        lastProgressWallMs = Date.now();
    });

    video.addEventListener('seeked', () => {
        stallWaitingSinceMs = 0;
        pausedLowReadySinceMs = 0;
        lastProgressTime = video.currentTime || 0;
        lastProgressWallMs = Date.now();
        recoveryAttempts = 0;
        updateMediaSessionPosition(true);
    });

    video.addEventListener('error', () => {
        const errCode = video.error ? video.error.code : 0;
        console.warn('Video element error:', video.error);
        logPlayerDiag('video-error', `code=${errCode} mode=${currentActiveMode}`);
        abortActivePreloader(8000);

        // Attempt clean reconnect on transient network error (MEDIA_ERR_NETWORK = 2)
        if (video.error && video.error.code === 2 && userIntendedPlay && recoveryAttempts < MAX_RECOVERY_ATTEMPTS) {
            scheduleStreamReconnect('เครือข่ายสะดุด กำลังเชื่อมต่อสตรีมใหม่...');
            return;
        }

        let userPref = null;
        try { userPref = localStorage.getItem('preferred_stream_mode'); } catch (e) {}

        if (userPref && ['direct', 'hls', 'remux'].includes(userPref)) {
            const overlay = $id('tap-to-play-overlay');
            if (overlay && video.paused) overlay.classList.remove('hidden');
            if (video.error && video.error.code === 4) {
                showPlayerNotice(`เบราว์เซอร์ไม่รองรับไฟล์นี้ในโหมด ${userPref.toUpperCase()} (แนะนำให้เลือกโหมด HLS หรือ Live Remux)`);
            }
            return;
        }

        if (currentActiveMode === 'direct') {
            const cur = getEffectiveCurrentTime();
            showPlayerNotice('ไฟล์นี้ไม่รองรับสตรีมตรง กำลังเล่นผ่าน HLS ชั่วคราว...');
            currentActiveMode = 'hls';
            syncStreamModeButtons('hls');
            initVideoStream(cur, userIntendedPlay || true);
        } else {
            const overlay = $id('tap-to-play-overlay');
            if (overlay) overlay.classList.remove('hidden');
        }
    });

    video.addEventListener('timeupdate', () => {
        const rawCur = video.currentTime || 0;
        if (!video.paused && rawCur > 0) {
            const overlay = $id('tap-to-play-overlay');
            if (overlay && !overlay.classList.contains('hidden')) {
                overlay.classList.add('hidden');
            }
            if (Math.abs(rawCur - lastProgressTime) >= 0.05) {
                lastProgressTime = rawCur;
                lastProgressWallMs = Date.now();
                stallWaitingSinceMs = 0;
                if (recoveryAttempts > 0 && (Date.now() - lastRecoveryMs) > 5000) {
                    recoveryAttempts = 0;
                }
            }
            updateMediaSessionPosition(false);
        }
        const cur = getEffectiveCurrentTime();
        if (loopA !== null && loopB !== null && cur >= loopB) {
            const nowMs = Date.now();
            if (nowMs - lastLoopSeekMs > 1200) {
                lastLoopSeekMs = nowMs;
                seekToTime(loopA);
            }
        }
    });

    video.addEventListener('play', () => {
        const overlay = $id('tap-to-play-overlay');
        if (overlay) overlay.classList.add('hidden');
        userIntendedPlay = true;
        explicitUserPause = false;
        stallWaitingSinceMs = 0;
        lastProgressTime = video.currentTime || 0;
        lastProgressWallMs = Date.now();
        resumeAudioContextIfNeeded();
        requestWakeLock();
        updateMediaSessionState('playing');
        if (!saveProgressInterval) {
            saveProgressInterval = setInterval(saveWatchProgress, 5000);
        }
    });

    video.addEventListener('pause', () => {
        saveWatchProgress();
        if (saveProgressInterval) {
            clearInterval(saveProgressInterval);
            saveProgressInterval = null;
        }
        abortActivePreloader(1500);
        releaseWakeLock();
        updateMediaSessionState('paused');

        const nowMs = Date.now();
        let reason = 'os-or-browser-pause';
        if (explicitUserPause) {
            reason = lastPauseReason || 'explicit-user-pause';
        } else if (video.ended) {
            reason = 'ended';
        } else if (document.hidden) {
            reason = 'document-hidden';
        } else if (nativePlayerMode && video.readyState >= 2 && (nowMs - lastViewportChangeMs) >= 1200) {
            reason = 'native-controls-pause';
        } else if (video.readyState < 2) {
            reason = 'low-readyState-pause';
        } else if ((nowMs - lastViewportChangeMs) < 1200) {
            reason = 'viewport-fold-transition';
        }
        lastPauseReason = reason;
        logPlayerDiag('pause', `reason=${reason} intent=${userIntendedPlay ? 1 : 0}`);

        if (explicitUserPause || video.ended || reason === 'native-controls-pause') {
            userIntendedPlay = false;
            explicitUserPause = false;
            pausedLowReadySinceMs = 0;
            return;
        }

        // Auto-resume ANY unintended OS/Fold/HLS pause while user still intends playback
        if (userIntendedPlay && !document.hidden) {
            pauseAutoResumeTimestamps = pauseAutoResumeTimestamps.filter((t) => nowMs - t < 15000);
            if (pauseAutoResumeTimestamps.length < 4) {
                pauseAutoResumeTimestamps.push(nowMs);
                scheduleFoldAutoResume(300);
            } else {
                logPlayerDiag('pause-autoresume-cap', '4/15s reached');
            }
        }
    });

    video.addEventListener('ended', () => {
        userIntendedPlay = false;
        explicitUserPause = false;
        stallWaitingSinceMs = 0;
        pausedLowReadySinceMs = 0;
        lastPauseReason = 'ended';
        logPlayerDiag('ended', currentActiveMode);
        saveWatchProgress();
        if (saveProgressInterval) {
            clearInterval(saveProgressInterval);
            saveProgressInterval = null;
        }
        abortActivePreloader(0);
        releaseWakeLock();
        updateMediaSessionState('none');
        if (sleepTimerMode === 'end') {
            clearSleepTimerState(true);
            explicitUserPause = true;
            userIntendedPlay = false;
            lastPauseReason = 'sleep-timer-end';
            logPlayerDiag('sleep-timer', 'end-of-video -> stopped');
            showPlayerNotice('🌙 จบเรื่องนี้แล้ว — หยุดเล่นตาม Sleep Timer');
            return;
        }
        triggerAutoPlayNextCountdown();
    });

    window.addEventListener('pagehide', () => {
        if (saveProgressInterval) clearInterval(saveProgressInterval);
        if (bufferMonitorInterval) clearInterval(bufferMonitorInterval);
        if (watchdogInterval) clearInterval(watchdogInterval);
        if (debugHudInterval) clearInterval(debugHudInterval);
        if (sleepTimerInterval) clearInterval(sleepTimerInterval);
        if (hlsReconnectTimer) clearTimeout(hlsReconnectTimer);
        if (recoveryReconnectTimer) clearTimeout(recoveryReconnectTimer);
        if (viewportResumeTimer) clearTimeout(viewportResumeTimer);
        if (subtitleInitTimer) clearTimeout(subtitleInitTimer);
        abortActivePreloader(0);
        releaseWakeLock();
        if (movieId && video) {
            const dur = getEffectiveDuration();
            const cur = getEffectiveCurrentTime();
            if (isFinite(dur) && dur > 0 && cur > 3) {
                try {
                    const blob = new Blob(
                        [JSON.stringify({ movie_id: movieId, current_time: cur, duration: dur })],
                        { type: 'application/json' }
                    );
                    navigator.sendBeacon('/api/history', blob);
                } catch (e) {}
            }
            try {
                navigator.sendBeacon(`/api/hls/stop/${encodeURIComponent(movieId)}`);
            } catch (e) {}
        }
    });
}

// ==================== SCREEN WAKE LOCK, AUDIO RESUME & STALL / FOLD 7 WATCHDOG ====================

function resumeAudioContextIfNeeded() {
    if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
        audioCtx.resume().catch(() => {});
    }
}

async function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.hidden || !video || video.paused || video.ended) return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;
    try {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
        wakeLockSentinel.addEventListener('release', () => {
            wakeLockSentinel = null;
        });
    } catch (e) {}
}

function releaseWakeLock() {
    if (!wakeLockSentinel) return;
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    try {
        sentinel.release().catch(() => {});
    } catch (e) {}
}

function scheduleFoldAutoResume(delayMs = 260) {
    if (viewportResumeTimer) clearTimeout(viewportResumeTimer);
    viewportResumeTimer = setTimeout(() => {
        viewportResumeTimer = null;
        if (!video || document.hidden || !userIntendedPlay || explicitUserPause || video.ended) return;
        resumeAudioContextIfNeeded();
        if (video.paused) {
            safeAutoPlay('fold-auto-resume').then(() => {
                if (video && !video.paused) requestWakeLock();
            });
        }
    }, delayMs);
}

function scheduleStreamReconnect(noticeMsg) {
    if (!video || !movieId || recoveryReconnectTimer) return;
    recoveryAttempts += 1;
    lastRecoveryMs = Date.now();
    const backoffMs = Math.min(12000, Math.round(1200 * Math.pow(1.6, Math.max(0, recoveryAttempts - 1))));
    const exactTime = getEffectiveCurrentTime();
    abortActivePreloader(backoffMs + 5000);
    logPlayerDiag('schedule-reconnect', `attempt=${recoveryAttempts} in=${backoffMs}ms at=${exactTime.toFixed(1)}s`);
    if (noticeMsg) showPlayerNotice(noticeMsg);

    recoveryReconnectTimer = setTimeout(() => {
        recoveryReconnectTimer = null;
        if (!video || !movieId || !userIntendedPlay || video.ended || document.hidden) return;
        stallWaitingSinceMs = 0;
        pausedLowReadySinceMs = 0;
        lastProgressWallMs = Date.now();
        if (currentActiveMode === 'hls' && movieExt === '.mp4' && recoveryAttempts >= 3 && !hlsDirectFallbackUsed) {
            fallbackHlsToDirect('HLS ไม่ตอบสนอง สลับไปสตรีมตรง (Direct MP4)...');
            return;
        }
        initVideoStream(exactTime, true);
    }, backoffMs);
}

function initPlaybackWatchdog() {
    if (!video) return;

    const handleViewportTransition = () => {
        lastViewportChangeMs = Date.now();
        renderBufferedBar();
        if (!document.hidden && userIntendedPlay && !explicitUserPause && video && !video.ended) {
            resumeAudioContextIfNeeded();
            if (video.paused) {
                scheduleFoldAutoResume(280);
            }
        }
    };

    window.addEventListener('resize', handleViewportTransition, { passive: true });
    window.addEventListener('orientationchange', handleViewportTransition, { passive: true });
    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', handleViewportTransition, { passive: true });
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            abortActivePreloader(2000);
            releaseWakeLock();
            return;
        }
        lastViewportChangeMs = Date.now();
        resumeAudioContextIfNeeded();
        if (userIntendedPlay && !explicitUserPause && video && !video.ended) {
            if (video.paused) {
                scheduleFoldAutoResume(250);
            } else {
                requestWakeLock();
            }
        }
    });

    if (watchdogInterval) clearInterval(watchdogInterval);
    watchdogInterval = setInterval(() => {
        if (!video || !movieId || document.hidden || isScrubbing) return;
        if (!userIntendedPlay || explicitUserPause || video.ended) {
            pausedLowReadySinceMs = 0;
            return;
        }

        const now = Date.now();
        const curRaw = video.currentTime || 0;
        let stuckPausedLowReady = false;

        // Recover if OS/Fold/browser silently paused video while user still intends play
        if (video.paused) {
            if (video.readyState >= 2) {
                pausedLowReadySinceMs = 0;
                watchdogAutoResumeTimestamps = watchdogAutoResumeTimestamps.filter((t) => now - t < 15000);
                if (watchdogAutoResumeTimestamps.length < 4) {
                    watchdogAutoResumeTimestamps.push(now);
                    logPlayerDiag('watchdog-resume', 'paused+readyState>=2');
                    safeAutoPlay('watchdog-resume');
                }
                return;
            }
            // CRITICAL FIX: Do NOT deadlock forever when video.paused && video.readyState < 2!
            if (!pausedLowReadySinceMs) {
                pausedLowReadySinceMs = now;
                logPlayerDiag('watchdog-low-ready', 'paused+readyState<2');
                return;
            }
            if ((now - pausedLowReadySinceMs) < 6000) {
                return;
            }
            stuckPausedLowReady = true;
        } else {
            pausedLowReadySinceMs = 0;
        }

        const waitingTooLong = stallWaitingSinceMs > 0 && (now - stallWaitingSinceMs) > 5500;
        const frozenTooLong = !video.paused && lastProgressWallMs > 0 && (now - lastProgressWallMs) > 6500 && Math.abs(curRaw - lastProgressTime) < 0.05;

        if (!stuckPausedLowReady && !waitingTooLong && !frozenTooLong) return;

        const minGap = Math.min(20000, Math.round(3500 * Math.pow(1.6, Math.max(0, recoveryAttempts - 1))));
        if (lastRecoveryMs > 0 && (now - lastRecoveryMs) < minGap) return;

        if (recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
            if ((now - lastRecoveryMs) < minGap + 3000) {
                showPlayerNotice('เครือข่ายช้าหรือขาดการเชื่อมต่อ — แตะเล่นเพื่อลองใหม่');
                const overlay = $id('tap-to-play-overlay');
                if (overlay && video.paused) overlay.classList.remove('hidden');
                lastRecoveryMs = now + 60000;
            }
            return;
        }

        abortActivePreloader(8000);
        resumeAudioContextIfNeeded();
        const triggerTag = stuckPausedLowReady ? 'paused-low-ready' : (waitingTooLong ? 'waiting-too-long' : 'frozen-too-long');
        logPlayerDiag('watchdog-recover', `${triggerTag} attempt=${recoveryAttempts + 1}`);

        // Attempt 1: Gentle seek nudge (+0.05s) + explicit startLoad(curRaw) without reloading the stream
        if (recoveryAttempts === 0) {
            recoveryAttempts = 1;
            lastRecoveryMs = now;
            stallWaitingSinceMs = now;
            pausedLowReadySinceMs = now;
            lastProgressWallMs = now;
            const dur = getEffectiveDuration();
            try {
                if (currentActiveMode === 'hls' && hlsInstance) {
                    hlsInstance.startLoad(Math.max(0, curRaw));
                }
                if (video.readyState >= 1) {
                    const nudgeTarget = dur > 1 ? Math.min(dur - 0.5, curRaw + 0.05) : (curRaw + 0.05);
                    video.currentTime = nudgeTarget;
                }
                safeAutoPlay('watchdog-nudge');
            } catch (e) {}
            showPlayerNotice('กำลังกู้คืนการเล่นอัตโนมัติ...');
            return;
        }

        // Attempt 2+: Clean source reconnect at exact currentTime with exponential backoff
        scheduleStreamReconnect(`กำลังเชื่อมต่อสตรีมใหม่ (${recoveryAttempts + 1}/${MAX_RECOVERY_ATTEMPTS})...`);
    }, 1500);
}

function checkAndShowResumeBanner() {
    if (!video) return;
    const savedTime = parseFloat(video.dataset.resumeTime || 0);
    const banner = $id('resume-banner');
    const bannerText = $id('resume-banner-text');
    if (!banner || isNaN(savedTime) || savedTime < 10) return;

    const dur = getEffectiveDuration();
    if (dur > 0 && savedTime >= dur - 15) return;

    if (bannerText) {
        bannerText.innerText = `คุณดูค้างไว้ที่นาที ${formatSeconds(savedTime)}`;
    }
    banner.style.display = 'flex';
}

function confirmResumePlayback() {
    if (!video) return;
    const savedTime = parseFloat(video.dataset.resumeTime || 0);
    const banner = $id('resume-banner');
    if (banner) banner.style.display = 'none';
    if (!isNaN(savedTime) && savedTime > 0) {
        resumeApplied = true;
        userIntendedPlay = true;
        explicitUserPause = false;
        pausedLowReadySinceMs = 0;
        logPlayerDiag('resume-confirm', `to=${savedTime.toFixed(1)}s`);
        resumeAudioContextIfNeeded();
        seekToTime(savedTime);
        safeAutoPlay('resume-confirm');
        showPlayerNotice(`กำลังเล่นต่อจาก ${formatSeconds(savedTime)}`);
    }
}

function dismissResumeBanner() {
    const banner = $id('resume-banner');
    if (banner) banner.style.display = 'none';
    resumeApplied = true;
    userIntendedPlay = true;
    explicitUserPause = false;
    pausedLowReadySinceMs = 0;
    resumeAudioContextIfNeeded();
    seekToTime(0);
    safeAutoPlay('resume-dismiss');
}

function applyResumeTime() {
    if (resumeApplied) return;
}

// ==================== SMART VIDEO BUFFER MONITOR & 15-MIN PRELOADER ====================

const BUFFER_TARGET_SEC = 900; // Target: 15 minutes (900s) lookahead buffer
let activePreloadAbort = null;
let preloaderChainTimer = null;
let preloaderYieldUntilMs = 0;
let preloaderBackoffMs = 1500;
let lastPreloadOffset = -1;
let nextPreloadByte = -1;
let isPreloading = false;
let detectedFileSizeBytes = 0;
const preloadedBuckets = new Set();
let preloadedTimeRanges = [];
let lastBufferedBarHtml = '';

function abortActivePreloader(yieldMs = 0) {
    if (preloaderChainTimer) {
        clearTimeout(preloaderChainTimer);
        preloaderChainTimer = null;
    }
    if (activePreloadAbort) {
        try { activePreloadAbort.abort(); } catch (e) {}
        activePreloadAbort = null;
    }
    isPreloading = false;
    if (yieldMs > 0) {
        preloaderYieldUntilMs = Math.max(preloaderYieldUntilMs, Date.now() + yieldMs);
    }
}

function mergeTimeSegments(list, gap = 0.8) {
    if (!list.length) return [];
    const sorted = list.slice().sort((a, b) => a.start - b.start);
    const out = [{ start: sorted[0].start, end: sorted[0].end }];
    for (let i = 1; i < sorted.length; i++) {
        const prev = out[out.length - 1];
        if (sorted[i].start <= prev.end + gap) {
            prev.end = Math.max(prev.end, sorted[i].end);
        } else {
            out.push({ start: sorted[i].start, end: sorted[i].end });
        }
    }
    return out;
}

function formatBufferTime(sec) {
    const s = Math.max(0, Math.round(sec));
    if (s >= 60) {
        const m = Math.floor(s / 60);
        const rem = s % 60;
        return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
    }
    return `${s}s`;
}

function renderBufferedBar() {
    if (!video) return;
    const dur = getEffectiveDuration();
    const rangesContainer = $id('yt-buffered-ranges');
    const bufferedBar = $id('yt-progress-buffered');
    if (dur <= 0 || !video.buffered) return;

    const nativeSegments = [];
    const len = video.buffered.length;
    for (let i = 0; i < len; i++) {
        const s = Math.max(0, Math.min(dur, streamTimeOffset + video.buffered.start(i)));
        const e = Math.max(0, Math.min(dur, streamTimeOffset + video.buffered.end(i)));
        if (e > s) nativeSegments.push({ start: s, end: e });
    }
    const mergedNative = mergeTimeSegments(nativeSegments, 0.6);
    const mergedPreload = currentActiveMode === 'direct'
        ? mergeTimeSegments(preloadedTimeRanges.map((r) => ({
            start: Math.max(0, Math.min(dur, r.start)),
            end: Math.max(0, Math.min(dur, r.end))
        })), 1.0)
        : [];

    if (mergedNative.length === 0 && mergedPreload.length === 0) {
        if (rangesContainer && lastBufferedBarHtml !== '') {
            rangesContainer.innerHTML = '';
            lastBufferedBarHtml = '';
        }
        if (bufferedBar) bufferedBar.style.width = '0%';
        return;
    }

    if (rangesContainer) {
        if (bufferedBar) bufferedBar.style.width = '0%';
        let html = '';
        for (const seg of mergedPreload) {
            const leftPct = (seg.start / dur) * 100;
            const widthPct = ((seg.end - seg.start) / dur) * 100;
            html += `<div class="yt-buffer-segment preload-cached" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;"></div>`;
        }
        for (const seg of mergedNative) {
            const leftPct = (seg.start / dur) * 100;
            const widthPct = ((seg.end - seg.start) / dur) * 100;
            html += `<div class="yt-buffer-segment" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;"></div>`;
        }
        if (html !== lastBufferedBarHtml) {
            rangesContainer.innerHTML = html;
            lastBufferedBarHtml = html;
        }
    } else if (bufferedBar) {
        let endBuf = 0;
        const cur = getEffectiveCurrentTime();
        for (const seg of [...mergedNative, ...mergedPreload]) {
            if (seg.start <= cur + 1.5) endBuf = Math.max(endBuf, seg.end);
        }
        bufferedBar.style.width = `${Math.min(100, (endBuf / dur) * 100)}%`;
    }
}

function initVideoBufferMonitor() {
    const pill = $id('buffer-indicator');
    const txt = $id('buffer-text');
    const speedBadge = $id('buffer-speed');
    const dot = pill ? pill.querySelector('.buffer-dot') : null;
    if (!pill || !txt || !video) return;

    video.preload = 'auto';

    video.addEventListener('waiting', () => {
        txt.innerText = 'Buffer: กำลังโหลด...';
        if (dot) dot.className = 'buffer-dot buffering';
        renderBufferedBar();
    });

    video.addEventListener('seeked', () => {
        const cur = video.currentTime || 0;
        const inCached = preloadedTimeRanges.some((r) => cur >= r.start - 2 && cur <= r.end);
        if (!inCached) {
            nextPreloadByte = -1;
        }
        renderBufferedBar();
        updateBufferStatus();
    });

    ['progress', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'playing'].forEach((evt) => {
        video.addEventListener(evt, () => {
            renderBufferedBar();
            updateBufferStatus();
        });
    });

    function getBufferedAheadSec() {
        if (!video || !video.buffered || video.buffered.length === 0) return 0;
        const cur = video.currentTime || 0;
        for (let i = 0; i < video.buffered.length; i++) {
            const start = video.buffered.start(i);
            const end = video.buffered.end(i);
            if (cur >= start - 1.5 && cur <= end) {
                return Math.max(0, end - cur);
            }
        }
        return 0;
    }

    function getTotalLookaheadSec() {
        const nativeAhead = getBufferedAheadSec();
        if (currentActiveMode !== 'direct' || !preloadedTimeRanges.length) return nativeAhead;
        const cur = video.currentTime || 0;
        const merged = mergeTimeSegments(preloadedTimeRanges, 1.5);
        let cachedAhead = 0;
        for (const seg of merged) {
            if (cur >= seg.start - 2 && cur <= seg.end) {
                cachedAhead = Math.max(cachedAhead, seg.end - cur);
            } else if (seg.start <= cur + nativeAhead + 2 && seg.end > cur) {
                cachedAhead = Math.max(cachedAhead, seg.end - cur);
            }
        }
        return Math.max(nativeAhead, cachedAhead);
    }

    function setDotStyle(cls, color, glow) {
        if (!dot) return;
        dot.className = cls;
        dot.style.background = color;
        dot.style.boxShadow = glow;
    }

    const isMobilePreload = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

    function updateBufferStatus() {
        if (!video) return;
        const nativeAhead = getBufferedAheadSec();
        const totalAhead = isMobilePreload ? nativeAhead : getTotalLookaheadSec();
        const dur = getEffectiveDuration();
        const cur = getEffectiveCurrentTime();
        const remaining = dur > 0 ? Math.max(0, dur - cur) : BUFFER_TARGET_SEC;
        const effectiveGoal = Math.min(BUFFER_TARGET_SEC, remaining);

        if (isMobilePreload) {
            if (nativeAhead >= 15) {
                txt.innerText = `Buffer: +${formatBufferTime(nativeAhead)} (พร้อมเล่น ✓)`;
                setDotStyle('buffer-dot', '#10b981', '0 0 10px #10b981');
            } else if (nativeAhead >= 5) {
                txt.innerText = `Buffer: +${formatBufferTime(nativeAhead)}`;
                setDotStyle('buffer-dot', '#38bdf8', '0 0 8px #38bdf8');
            } else if (nativeAhead > 0.5) {
                txt.innerText = `Buffer: +${Math.round(nativeAhead)}s (กำลังโหลด)`;
                setDotStyle('buffer-dot buffering', '#f59e0b', '0 0 8px #f59e0b');
            } else {
                txt.innerText = (video.paused && video.currentTime === 0)
                    ? 'Buffer: พร้อมเล่น'
                    : 'Buffer: กำลังโหลด...';
                setDotStyle('buffer-dot buffering', '#f59e0b', '0 0 8px #f59e0b');
            }
            return;
        }

        if (totalAhead >= effectiveGoal - 3 && effectiveGoal > 10) {
            txt.innerText = `Buffer: +${formatBufferTime(totalAhead)} (ครบเป้า 15m ✓)`;
            setDotStyle('buffer-dot', '#10b981', '0 0 10px #10b981');
        } else if (totalAhead >= 60) {
            txt.innerText = `Buffer: +${formatBufferTime(totalAhead)} / 15m`;
            setDotStyle('buffer-dot', '#10b981', '0 0 10px #10b981');
        } else if (nativeAhead >= 8 || totalAhead >= 15) {
            txt.innerText = `Buffer: +${formatBufferTime(totalAhead)} / 15m`;
            setDotStyle('buffer-dot', '#38bdf8', '0 0 8px #38bdf8');
        } else if (nativeAhead > 0.5) {
            txt.innerText = `Buffer: +${Math.round(nativeAhead)}s (กำลังแคช)`;
            setDotStyle('buffer-dot buffering', '#f59e0b', '0 0 8px #f59e0b');
        } else {
            txt.innerText = (video.paused && video.currentTime === 0)
                ? 'Buffer: พร้อมเล่น (เป้า 15m)'
                : 'Buffer: กำลังโหลด...';
            setDotStyle('buffer-dot buffering', '#f59e0b', '0 0 8px #f59e0b');
        }
    }

    async function triggerActivePreloader() {
        // Never run background fetch preloader on mobile/Android Chrome so <video> owns 100% bandwidth & connections
        if (isMobilePreload) return;
        // Never compete with <video> while hidden, non-direct, paused, ended, seeking, buffering (readyState < 3), or yielding
        if (
            document.hidden ||
            currentActiveMode !== 'direct' ||
            !video ||
            !movieId ||
            video.paused ||
            video.ended ||
            video.seeking ||
            video.readyState < 3 ||
            isScrubbing ||
            isPreloading ||
            Date.now() < preloaderYieldUntilMs
        ) {
            return;
        }

        const dur = getEffectiveDuration();
        const cur = video.currentTime || 0;
        if (dur <= 0) return;

        // Require healthy native <video> buffer ahead (>= 15s) before gentle background preloading
        const nativeAhead = getBufferedAheadSec();
        if (nativeAhead < 15) return;

        const totalAhead = getTotalLookaheadSec();
        if (totalAhead >= BUFFER_TARGET_SEC || cur + totalAhead >= dur - 1) {
            return;
        }

        const estBytesPerSec = (detectedFileSizeBytes > 0 && dur > 0)
            ? (detectedFileSizeBytes / dur)
            : (2.5 * 1024 * 1024);

        // Gentle chunk size (4MB mobile / 6MB desktop) to avoid saturating Android Chrome's 6-connection pool
        const chunkBytes = (isMobilePreload ? 4 : 6) * 1024 * 1024;
        let startByte;
        if (nextPreloadByte >= 0) {
            startByte = nextPreloadByte;
        } else {
            const targetSec = Math.min(dur, cur + Math.max(nativeAhead, 2));
            startByte = Math.floor((targetSec * estBytesPerSec) / (512 * 1024)) * (512 * 1024);
        }

        if (detectedFileSizeBytes > 0 && startByte >= detectedFileSizeBytes) return;
        const endByte = detectedFileSizeBytes > 0
            ? Math.min(detectedFileSizeBytes - 1, startByte + chunkBytes - 1)
            : (startByte + chunkBytes - 1);

        if (endByte <= startByte) return;
        const bucketKey = `${startByte}-${endByte}`;
        if (preloadedBuckets.has(bucketKey)) {
            nextPreloadByte = endByte + 1;
            return;
        }

        lastPreloadOffset = startByte;
        preloadedBuckets.add(bucketKey);
        isPreloading = true;

        if (preloaderChainTimer) {
            clearTimeout(preloaderChainTimer);
            preloaderChainTimer = null;
        }
        if (activePreloadAbort) {
            try { activePreloadAbort.abort(); } catch (e) {}
        }
        const reqController = new AbortController();
        activePreloadAbort = reqController;
        const reqMovieId = movieId;

        const tStart = performance.now();
        try {
            const res = await fetch(`/stream/${encodeURIComponent(reqMovieId)}`, {
                headers: { Range: `bytes=${startByte}-${endByte}` },
                cache: 'force-cache',
                priority: 'low',
                signal: reqController.signal
            });

            // Only consume HTTP 206 Partial Content; abort immediately if server sent 200 full file
            if (res.status !== 206) {
                reqController.abort();
                preloadedBuckets.delete(bucketKey);
                preloaderBackoffMs = Math.min(30000, preloaderBackoffMs * 2);
                preloaderYieldUntilMs = Math.max(preloaderYieldUntilMs, Date.now() + preloaderBackoffMs);
                return;
            }

            const cr = res.headers.get('Content-Range');
            if (cr) {
                const m = cr.match(/\/(\d+)$/);
                if (m) detectedFileSizeBytes = parseInt(m[1], 10);
            }

            const buf = await res.arrayBuffer();
            if (reqController.signal.aborted || reqMovieId !== movieId || currentActiveMode !== 'direct') {
                return;
            }

            // Successful sequential fetch: reset backoff
            preloaderBackoffMs = 1500;

            const elapsed = (performance.now() - tStart) / 1000;
            if (elapsed > 0.02 && buf.byteLength > 0 && speedBadge) {
                const mbps = ((buf.byteLength * 8) / elapsed / (1024 * 1024)).toFixed(1);
                speedBadge.innerText = `${mbps} Mbps`;
                speedBadge.style.display = 'inline-block';
            }

            const bps = (detectedFileSizeBytes > 0 && dur > 0)
                ? (detectedFileSizeBytes / dur)
                : estBytesPerSec;
            const segStartSec = startByte / bps;
            const segEndSec = Math.min(dur, (startByte + buf.byteLength) / bps);
            preloadedTimeRanges.push({ start: segStartSec, end: segEndSec });
            preloadedTimeRanges = mergeTimeSegments(preloadedTimeRanges, 1.0);
            nextPreloadByte = startByte + buf.byteLength;

            renderBufferedBar();
            updateBufferStatus();

            // Pace next sequential chunk gently so <video> always has priority
            const paceDelayMs = isMobilePreload ? 1200 : 500;
            if (
                !video.paused &&
                video.readyState >= 3 &&
                !video.seeking &&
                (segEndSec - (video.currentTime || 0)) < BUFFER_TARGET_SEC &&
                segEndSec < dur - 1
            ) {
                preloaderChainTimer = setTimeout(() => {
                    preloaderChainTimer = null;
                    if (!isPreloading && reqMovieId === movieId && currentActiveMode === 'direct') {
                        triggerActivePreloader();
                    }
                }, paceDelayMs);
            }
        } catch (e) {
            preloadedBuckets.delete(bucketKey);
            if (!reqController.signal.aborted) {
                preloaderBackoffMs = Math.min(30000, preloaderBackoffMs * 2);
                preloaderYieldUntilMs = Math.max(preloaderYieldUntilMs, Date.now() + preloaderBackoffMs);
            }
        } finally {
            if (activePreloadAbort === reqController) {
                activePreloadAbort = null;
                isPreloading = false;
            }
            renderBufferedBar();
        }
    }

    bufferMonitorInterval = setInterval(() => {
        if (document.hidden) return;
        renderBufferedBar();
        updateBufferStatus();
        triggerActivePreloader();
    }, 1500);
}

// ==================== JAV METADATA FETCHER ====================

async function fetchMovieMetadata(mId) {
    const targetId = movieId || mId;
    if (!targetId) return;
    const btn = $id('btn-fetch-meta');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner" style="width:12px; height:12px;"></span> <span>กำลังค้นหา...</span>';
    }

    try {
        const res = await fetch(`/api/admin/metadata/fetch/${encodeURIComponent(targetId)}`, { method: 'POST' });
        const data = await res.json();

        if (data.success && data.metadata) {
            const m = data.metadata;
            if (m.studio) setText('meta-studio', m.studio);
            if (m.release_date) setText('meta-date', m.release_date);
            if (m.director) setText('meta-director', m.director);
            if (m.series) setText('meta-series', m.series);
            if (m.description) setText('meta-desc', m.description);
            showPlayerNotice(`ดึงข้อมูลสำเร็จ! (${m.studio || 'JAV Network'})`);
        } else {
            showPlayerNotice(`ไม่พบข้อมูลเพิ่มเติม: ${data.error || data.message || 'ไม่มีในฐานข้อมูล'}`);
        }
    } catch (e) {
        showPlayerNotice(`เกิดข้อผิดพลาดในการดึงข้อมูล: ${e.message}`);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
                <span>ดึงข้อมูลจากเน็ต (JavDB/JavGuru)</span>
            `;
        }
    }
}

let lastSavedProgressTime = -1;

async function saveWatchProgress() {
    if (!video || !movieId) return;
    const dur = getEffectiveDuration();
    const cur = getEffectiveCurrentTime();
    if (!isFinite(dur) || dur <= 0 || cur <= 0) return;
    if (Math.abs(cur - lastSavedProgressTime) < 3.0) return;
    lastSavedProgressTime = cur;
    try {
        await fetch('/api/history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                movie_id: movieId,
                current_time: cur,
                duration: dur
            })
        });
    } catch (e) {}
}

// ==================== PRO PLAYER CONTROLS ====================

function seekRelative(seconds) {
    if (!video) return;
    const cur = getEffectiveCurrentTime();
    const dur = getEffectiveDuration() || 999999;
    const target = Math.max(0, Math.min(dur, cur + seconds));
    seekToTime(target);
    const sign = seconds > 0 ? `+${seconds}s` : `${seconds}s`;
    showPlayerNotice(`${sign} (${formatSeconds(target)})`);
}

function seekToExact(sec) {
    if (!video) return;
    userIntendedPlay = true;
    explicitUserPause = false;
    resumeAudioContextIfNeeded();
    seekToTime(sec);
    video.play().catch(() => {});
    showPlayerNotice(`ข้ามไปที่ ${formatSeconds(sec)}`);
}

function setPlaybackSpeed(rate) {
    if (!video) return;
    const parsed = parseFloat(rate);
    if (isNaN(parsed) || parsed <= 0) return;
    video.playbackRate = parsed;
    updateMediaSessionPosition(true);
    updateProDeckSummary();
    showPlayerNotice(`ความเร็วการเล่น ${parsed}x`);
}

function setAudioBoost(multiplier) {
    if (!video) return;
    const gainVal = parseFloat(multiplier);
    if (isNaN(gainVal) || gainVal < 0 || gainVal > 4) return;
    try {
        // Lazy Web Audio attachment: NEVER hijack <video> native audio pipeline at default <= 1.0x
        if (!audioCtx && gainVal <= 1.0) {
            updateProDeckSummary();
            showPlayerNotice(`ระดับขยายเสียง ${Math.round(gainVal * 100)}% (ปกติ)`);
            return;
        }
        if (!audioCtx) {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass) throw new Error('Web Audio API unsupported');
            audioCtx = new AudioContextClass();
            const source = audioCtx.createMediaElementSource(video);
            gainNode = audioCtx.createGain();
            source.connect(gainNode);
            gainNode.connect(audioCtx.destination);
        }
        resumeAudioContextIfNeeded();
        if (gainNode) {
            gainNode.gain.value = gainVal;
        }
        updateProDeckSummary();
        showPlayerNotice(`ระดับขยายเสียง ${Math.round(gainVal * 100)}%`);
    } catch (e) {
        showPlayerNotice('เบราว์เซอร์ไม่รองรับการบูสต์เสียงในโหมดนี้');
    }
}

function cycleVideoFit() {
    if (!video) return;
    currentFitIndex = (currentFitIndex + 1) % fitModes.length;
    video.classList.remove('fit-cover', 'fit-fill');
    if (fitModes[currentFitIndex] === 'cover') video.classList.add('fit-cover');
    if (fitModes[currentFitIndex] === 'fill') video.classList.add('fit-fill');
    setText('fit-label', fitLabels[currentFitIndex]);
    showPlayerNotice(fitLabels[currentFitIndex]);
}

async function togglePiP() {
    if (!video) return;
    try {
        if (document.pictureInPictureElement) {
            await document.exitPictureInPicture();
        } else if (typeof video.requestPictureInPicture === 'function') {
            await video.requestPictureInPicture();
        } else {
            throw new Error('PiP unsupported');
        }
    } catch (e) {
        showPlayerNotice('ไม่รองรับโหมด Picture-in-Picture');
    }
}

function toggleTheaterMode() {
    const container = $id('main-player-container');
    if (container) container.classList.toggle('theater-expanded');
    showPlayerNotice('สลับขนาดหน้าจอโรงภาพยนตร์');
}

function applyLightsOffState(isOff, silent = false) {
    document.body.classList.toggle('lights-off', isOff);
    const btn = $id('btn-lights-off');
    const lbl = $id('lights-off-label');
    if (btn) btn.classList.toggle('is-lights-off', isOff);
    if (lbl) lbl.innerText = isOff ? 'เปิดไฟ' : 'โหมดมืด';
    try { localStorage.setItem('jav_lights_off', isOff ? '1' : '0'); } catch (e) {}
    if (!silent) {
        showPlayerNotice(isOff ? '🌙 เปิดโหมดมืดโรงภาพยนตร์ (แตะพื้นที่มืดหรือกด D / Esc เพื่อเปิดไฟ)' : '💡 ปิดโหมดมืดแล้ว');
    }
}

function toggleLightsOff(forceState) {
    const target = typeof forceState === 'boolean'
        ? forceState
        : !document.body.classList.contains('lights-off');
    applyLightsOffState(target, false);
}

// ==================== A-B LOOP ====================

function setLoopPoint(point) {
    if (!video) return;
    const cur = getEffectiveCurrentTime();
    const btnA = $id('btn-loop-a');
    const btnB = $id('btn-loop-b');
    const btnClear = $id('btn-loop-clear');

    if (point === 'A') {
        loopA = cur;
        if (btnA) {
            btnA.innerText = `A: ${formatSeconds(loopA)}`;
            btnA.classList.add('btn-primary');
        }
        if (btnClear) btnClear.style.display = 'inline-flex';
        showPlayerNotice(`ตั้งจุดเริ่ม A ที่ ${formatSeconds(loopA)}`);
    } else if (point === 'B') {
        if (loopA === null) {
            loopA = Math.max(0, cur - 10);
            if (btnA) {
                btnA.innerText = `A: ${formatSeconds(loopA)}`;
                btnA.classList.add('btn-primary');
            }
        }
        if (cur <= loopA) {
            showPlayerNotice('จุด B ต้องอยู่หลังจุด A');
            return;
        }
        loopB = cur;
        if (btnB) {
            btnB.innerText = `B: ${formatSeconds(loopB)}`;
            btnB.classList.add('btn-primary');
        }
        if (btnClear) btnClear.style.display = 'inline-flex';
        showPlayerNotice(`เล่นวนซ้ำ ${formatSeconds(loopA)} - ${formatSeconds(loopB)}`);
    }
}

function clearLoop(silent = false) {
    loopA = null;
    loopB = null;
    const btnA = $id('btn-loop-a');
    const btnB = $id('btn-loop-b');
    const btnClear = $id('btn-loop-clear');
    if (btnA) {
        btnA.innerText = 'จุด A';
        btnA.classList.remove('btn-primary');
    }
    if (btnB) {
        btnB.innerText = 'จุด B';
        btnB.classList.remove('btn-primary');
    }
    if (btnClear) btnClear.style.display = 'none';
    if (!silent) showPlayerNotice('ยกเลิกการเล่นวนซ้ำแล้ว');
}

// ==================== SCENE MARKERS ====================

function renderMarkers(markers) {
    const container = $id('markers-list');
    if (!container) return;
    if (!markers || markers.length === 0) {
        container.innerHTML = '<span style="font-size:12px; color:var(--text-muted);">กด "ปักหมุดฉากนี้" เพื่อบันทึกนาทีสำคัญ</span>';
        return;
    }

    container.innerHTML = markers.map((m) => {
        const sec = Number(m.time_sec) || 0;
        const mId = Number(m.id) || 0;
        return `
            <div class="marker-chip" onclick="seekToExact(${sec})">
                <span style="font-family:'JetBrains Mono',monospace; font-weight:600; color:var(--accent);">${formatSeconds(sec)}</span>
                <span>${escapeHtml(m.label)}</span>
                <span class="del-marker" title="ลบหมุดนี้" onclick="deleteMarker(event, ${mId})">✕</span>
            </div>
        `;
    }).join('');
}

async function addSceneMarker() {
    if (!video || !movieId) return;
    const t = Math.floor(getEffectiveCurrentTime());
    const label = `ฉาก ${formatSeconds(t)}`;
    try {
        const res = await fetch(`/api/markers/${encodeURIComponent(movieId)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ time_sec: t, label })
        });
        if (!res.ok) return;
        const data = await res.json();
        if (data.markers) {
            renderMarkers(data.markers);
            showPlayerNotice(`ปักหมุดที่ ${formatSeconds(t)} แล้ว`);
        }
    } catch (e) {}
}

async function deleteMarker(e, markerId) {
    if (e) e.stopPropagation();
    if (!movieId) return;
    try {
        const res = await fetch(`/api/markers/${encodeURIComponent(movieId)}?marker_id=${encodeURIComponent(markerId)}`, { method: 'DELETE' });
        if (!res.ok) return;
        const data = await res.json();
        if (data.markers) renderMarkers(data.markers);
    } catch (err) {}
}

// ==================== SCREENSHOT & CAPTURE POSTER ====================

function captureScreenshot() {
    if (!video || video.videoWidth === 0) {
        showPlayerNotice('กรุณารอให้วิดีโอเริ่มแสดงภาพก่อน');
        return;
    }
    try {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
        const a = document.createElement('a');
        a.href = dataUrl;
        a.download = `capture_${movieId}_${Math.floor(getEffectiveCurrentTime())}s.jpg`;
        a.click();
        showPlayerNotice('ดาวน์โหลดภาพหน้าจอเรียบร้อย');
    } catch (e) {
        showPlayerNotice('ไม่สามารถแคปหน้าจอได้');
    }
}

async function setCurrentFrameAsPoster() {
    if (!video || !movieId) return;
    const ts = Math.floor(getEffectiveCurrentTime() || 120);
    showPlayerNotice('กำลังบันทึกฉากนี้เป็นรูปปก...');
    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(movieId)}/capture-poster`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timestamp_sec: ts })
        });
        const data = await res.json();
        if (data.success) {
            video.poster = `/poster/${encodeURIComponent(movieId)}?t=${Date.now()}`;
            showPlayerNotice('ตั้งเป็นรูปปกเรื่องนี้เรียบร้อยแล้ว');
        } else {
            showPlayerNotice('เกิดข้อผิดพลาด: ' + (data.error || ''));
        }
    } catch (e) {
        showPlayerNotice('ไม่สามารถตั้งเป็นปกได้');
    }
}

// ==================== FAVORITE & SAVE CLIP ====================

async function togglePlayerFavorite(id) {
    const targetId = movieId || id;
    if (!targetId) return;
    const btn = $id('fav-btn-player');
    try {
        const res = await fetch('/api/favorite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: targetId })
        });
        if (!res.ok) return;
        const data = await res.json();
        const svg = btn ? btn.querySelector('svg') : null;
        if (data.is_favorite) {
            if (btn) btn.classList.add('btn-primary');
            if (svg) svg.setAttribute('fill', 'currentColor');
            showPlayerNotice('เพิ่มในรายการโปรดแล้ว');
        } else {
            if (btn) btn.classList.remove('btn-primary');
            if (svg) svg.setAttribute('fill', 'none');
            showPlayerNotice('นำออกจากรายการโปรดแล้ว');
        }
    } catch (e) {}
}

async function togglePlayerSaveClip(id) {
    const targetId = movieId || id;
    if (!targetId) return;
    const btn = $id('save-btn-player');
    const lbl = $id('save-btn-label');
    const ytBtn = $id('yt-btn-bookmark');

    try {
        const res = await fetch('/api/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: targetId })
        });
        if (!res.ok) return;
        const data = await res.json();

        if (btn) {
            btn.classList.toggle('btn-primary', Boolean(data.is_saved));
            const svg = btn.querySelector('svg');
            if (svg) svg.setAttribute('fill', data.is_saved ? 'currentColor' : 'none');
        }
        if (lbl) lbl.innerText = data.is_saved ? 'บันทึกแล้ว' : 'ไว้ดูทีหลัง';

        if (ytBtn) {
            ytBtn.classList.toggle('active', Boolean(data.is_saved));
            const ytSvg = ytBtn.querySelector('svg');
            if (ytSvg) {
                ytSvg.setAttribute('fill', data.is_saved ? '#f59e0b' : 'none');
                ytSvg.style.color = data.is_saved ? '#f59e0b' : '';
            }
        }

        showPlayerNotice(data.is_saved ? 'บันทึกคลิปไว้ดูทีหลังแล้ว' : 'ยกเลิกการบันทึกแล้ว');
    } catch (e) {}
}

// ==================== KEYBOARD SHORTCUTS ====================

function isAnyPlayerModalOpen() {
    const hotkeys = $id('hotkeys-modal');
    const pl = $id('player-playlist-modal');
    return Boolean((hotkeys && hotkeys.classList.contains('is-active')) || (pl && pl.classList.contains('is-active')));
}

function setupKeyboardShortcuts() {
    window.addEventListener('keydown', (e) => {
        const active = document.activeElement;
        if (active && (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable)) {
            if (e.code === 'Escape') {
                closeHotkeysModal();
                closePlayerPlaylistModal();
            }
            return;
        }

        if (e.code === 'Escape') {
            if (isAnyPlayerModalOpen()) {
                closeHotkeysModal();
                closePlayerPlaylistModal();
            } else if (document.body.classList.contains('lights-off')) {
                toggleLightsOff(false);
            }
            return;
        }

        // Ignore browser shortcuts (Ctrl/Cmd/Alt) and pause playback hotkeys while a modal is open
        if (e.ctrlKey || e.metaKey || e.altKey || isAnyPlayerModalOpen()) return;
        if (!video) return;

        switch (e.code) {
            case 'KeyD':
                e.preventDefault();
                toggleLightsOff();
                break;
            case 'Space':
            case 'KeyK':
                e.preventDefault();
                togglePlayPause();
                break;
            case 'ArrowLeft':
            case 'KeyJ':
                e.preventDefault();
                seekRelative(-10);
                break;
            case 'ArrowRight':
            case 'KeyL':
                e.preventDefault();
                seekRelative(10);
                break;
            case 'ArrowUp': {
                e.preventDefault();
                setPlayerVolume(Math.min(1, (video.volume || 0) + 0.1));
                const sliderUp = $id('yt-volume-slider');
                if (sliderUp) sliderUp.value = video.volume;
                showPlayerNotice(`🔊 ระดับเสียง ${Math.round(video.volume * 100)}%`);
                break;
            }
            case 'ArrowDown': {
                e.preventDefault();
                setPlayerVolume(Math.max(0, (video.volume || 0) - 0.1));
                const sliderDown = $id('yt-volume-slider');
                if (sliderDown) sliderDown.value = video.volume;
                showPlayerNotice(`🔉 ระดับเสียง ${Math.round(video.volume * 100)}%`);
                break;
            }
            case 'KeyF':
                e.preventDefault();
                toggleFullscreen();
                break;
            case 'KeyM':
                e.preventDefault();
                toggleMute();
                break;
            case 'KeyB':
                e.preventDefault();
                addSceneMarker();
                break;
            case 'KeyC':
                e.preventDefault();
                toggleSubtitles();
                break;
            case 'Slash':
                if (e.shiftKey) {
                    e.preventDefault();
                    toggleHotkeysModal();
                }
                break;
            case 'Period':
                if (e.shiftKey) {
                    e.preventDefault();
                    video.playbackRate = Math.min(2.5, Math.round((video.playbackRate + 0.25) * 100) / 100);
                    const sp = $id('speed-select');
                    if (sp) sp.value = String(video.playbackRate);
                    showPlayerNotice(`⚡ ความเร็ว ${video.playbackRate}x`);
                    updateProDeckSummary();
                }
                break;
            case 'Comma':
                if (e.shiftKey) {
                    e.preventDefault();
                    video.playbackRate = Math.max(0.25, Math.round((video.playbackRate - 0.25) * 100) / 100);
                    const sp = $id('speed-select');
                    if (sp) sp.value = String(video.playbackRate);
                    showPlayerNotice(`⚡ ความเร็ว ${video.playbackRate}x`);
                    updateProDeckSummary();
                }
                break;
            case 'Digit0':
            case 'Digit1':
            case 'Digit2':
            case 'Digit3':
            case 'Digit4':
            case 'Digit5':
            case 'Digit6':
            case 'Digit7':
            case 'Digit8':
            case 'Digit9': {
                const pct = parseInt(e.code.replace('Digit', ''), 10) / 10;
                const dur = getEffectiveDuration();
                if (dur > 0) {
                    seekToTime(dur * pct);
                    showPlayerNotice(`ข้ามไปที่ ${Math.round(pct * 100)}%`);
                }
                break;
            }
        }
    });
}

function toggleSubtitles() {
    if (!video || !video.textTracks || video.textTracks.length === 0) {
        showPlayerNotice('ไม่มีซับไตเติลสำหรับเรื่องนี้');
        return;
    }
    const track = video.textTracks[0];
    const ccBtn = $id('yt-btn-cc');
    if (track.mode === 'showing') {
        track.mode = 'hidden';
        subtitleUserDisabled = true;
        if (ccBtn) {
            ccBtn.classList.remove('active');
            ccBtn.style.color = 'rgba(255,255,255,0.45)';
        }
        showPlayerNotice('ปิดซับไตเติล (Subtitles OFF)');
    } else {
        track.mode = 'showing';
        subtitleUserDisabled = false;
        if (ccBtn) {
            ccBtn.classList.add('active');
            ccBtn.style.color = 'var(--info)';
        }
        showPlayerNotice('เปิดซับไตเติล (Subtitles ON)');
    }
}

let subtitleOffsetSec = 0;

function shiftSubtitleOffset(delta) {
    if (!video || !video.textTracks || video.textTracks.length === 0) {
        showPlayerNotice('ไม่มีซับไตเติลสำหรับเรื่องนี้');
        return;
    }
    const track = video.textTracks[0];
    if (!track.cues || track.cues.length === 0) {
        showPlayerNotice('ซับไตเติลยังโหลดไม่เสร็จ');
        return;
    }
    const cuesSnapshot = Array.from(track.cues);
    for (let i = 0; i < cuesSnapshot.length; i++) {
        const cue = cuesSnapshot[i];
        cue.startTime = Math.max(0, cue.startTime + delta);
        cue.endTime = Math.max(cue.startTime + 0.2, cue.endTime + delta);
    }
    subtitleOffsetSec = Math.round((subtitleOffsetSec + delta) * 10) / 10;
    const signStr = `${subtitleOffsetSec > 0 ? '+' : ''}${subtitleOffsetSec.toFixed(1)}`;
    setText('sub-offset-badge', `${signStr}s`);
    showPlayerNotice(`จูนเวลาซับไตเติล: ${signStr} วินาที`);
}

let autoPlayTimer = null;

function toggleAutoPlayNext(enabled) {
    try { localStorage.setItem('player_autoplay_next', enabled ? 'true' : 'false'); } catch (e) {}
    showPlayerNotice(enabled ? 'เปิดเล่นเรื่องถัดไปอัตโนมัติแล้ว' : 'ปิดเล่นเรื่องถัดไปอัตโนมัติ');
}

function cancelAutoPlayNext() {
    if (autoPlayTimer) {
        clearInterval(autoPlayTimer);
        autoPlayTimer = null;
    }
    const overlay = $id('autoplay-countdown-overlay');
    if (overlay) overlay.style.display = 'none';
}

function clearSleepTimerState(resetSelect = false) {
    if (sleepTimerInterval) {
        clearInterval(sleepTimerInterval);
        sleepTimerInterval = null;
    }
    sleepTimerEndMs = 0;
    sleepTimerMode = '';
    const badge = $id('sleep-timer-badge');
    if (badge) {
        badge.style.display = 'none';
        badge.innerText = '';
    }
    if (resetSelect) {
        const sel = $id('sleep-timer-select');
        if (sel) sel.value = '';
    }
}

function updateSleepTimerBadge() {
    const badge = $id('sleep-timer-badge');
    if (!badge) return;

    if (sleepTimerMode === 'end') {
        badge.innerText = '🌙 จบเรื่องนี้';
        badge.style.display = 'inline-flex';
        return;
    }

    if (sleepTimerMode === 'countdown' && sleepTimerEndMs > 0) {
        const remSec = Math.max(0, Math.ceil((sleepTimerEndMs - Date.now()) / 1000));
        if (remSec <= 0) {
            clearSleepTimerState(true);
            explicitUserPause = true;
            userIntendedPlay = false;
            lastPauseReason = 'sleep-timer';
            if (video && !video.paused) {
                video.pause();
            }
            logPlayerDiag('sleep-timer', 'expired -> paused');
            showPlayerNotice('🌙 ครบเวลา Sleep Timer แล้ว — หยุดเล่นอัตโนมัติ');
            return;
        }
        const mins = Math.floor(remSec / 60);
        const secs = remSec % 60;
        const mm = String(mins).padStart(2, '0');
        const ss = String(secs).padStart(2, '0');
        badge.innerText = `🌙 ${mm}:${ss}`;
        badge.style.display = 'inline-flex';
        return;
    }

    badge.style.display = 'none';
}

function setSleepTimer(val) {
    const raw = (val === null || val === undefined) ? '' : String(val).trim();
    clearSleepTimerState(false);

    const sel = $id('sleep-timer-select');
    if (sel && sel.value !== raw) {
        sel.value = raw;
    }

    if (!raw || raw === '0' || raw === 'off') {
        if (sel) sel.value = '';
        logPlayerDiag('sleep-timer', 'OFF');
        showPlayerNotice('ปิด Sleep Timer แล้ว');
        return;
    }

    if (raw === 'end') {
        sleepTimerMode = 'end';
        updateSleepTimerBadge();
        logPlayerDiag('sleep-timer', 'ON (end-of-video)');
        showPlayerNotice('🌙 ตั้ง Sleep Timer: หยุดเมื่อจบเรื่องนี้');
        return;
    }

    const mins = parseInt(raw, 10);
    if (!isFinite(mins) || mins <= 0) {
        if (sel) sel.value = '';
        return;
    }

    sleepTimerMode = 'countdown';
    sleepTimerEndMs = Date.now() + (mins * 60 * 1000);
    updateSleepTimerBadge();
    sleepTimerInterval = setInterval(updateSleepTimerBadge, 1000);
    logPlayerDiag('sleep-timer', `ON (${mins}m)`);
    showPlayerNotice(`🌙 ตั้ง Sleep Timer: ${mins} นาที`);
}

function triggerAutoPlayNextCountdown() {
    if (sleepTimerMode === 'end') return;
    let enabled = false;
    try { enabled = localStorage.getItem('player_autoplay_next') === 'true'; } catch (e) {}
    if (!enabled) return;

    const list = (relatedDataCache[currentRelatedTab] && relatedDataCache[currentRelatedTab].length > 0)
        ? relatedDataCache[currentRelatedTab]
        : (relatedDataCache.all || []);
    const nextMovie = list.find((m) => String(m.id) !== String(movieId));
    if (!nextMovie) return;

    const overlay = $id('autoplay-countdown-overlay');
    const secEl = $id('autoplay-countdown-sec');
    const titleEl = $id('autoplay-next-title');
    const playNowBtn = $id('autoplay-play-now-btn');
    if (!overlay || !secEl || !titleEl) return;

    const nextUrl = `/player/${encodeURIComponent(nextMovie.id)}`;
    titleEl.innerText = `${nextMovie.code ? nextMovie.code + ' — ' : ''}${nextMovie.title || ''}`;
    if (playNowBtn) playNowBtn.onclick = () => { window.location.href = nextUrl; };

    let rem = 5;
    secEl.innerText = rem;
    overlay.style.display = 'flex';
    if (autoPlayTimer) clearInterval(autoPlayTimer);
    autoPlayTimer = setInterval(() => {
        rem -= 1;
        secEl.innerText = Math.max(0, rem);
        if (rem <= 0) {
            clearInterval(autoPlayTimer);
            autoPlayTimer = null;
            window.location.href = nextUrl;
        }
    }, 1000);
}

function updateMediaSessionState(state) {
    if (!('mediaSession' in navigator)) return;
    try {
        navigator.mediaSession.playbackState = state;
    } catch (e) {}
}

function updateMediaSessionPosition(force = false) {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function' || !video) return;
    const now = Date.now();
    if (!force && (now - lastMediaSessionPosUpdateMs) < 5000) return;
    const dur = getEffectiveDuration();
    const pos = getEffectiveCurrentTime();
    if (!isFinite(dur) || dur <= 0 || !isFinite(pos) || pos < 0) return;
    lastMediaSessionPosUpdateMs = now;
    try {
        navigator.mediaSession.setPositionState({
            duration: dur,
            playbackRate: video.playbackRate || 1,
            position: Math.min(dur, Math.max(0, pos))
        });
    } catch (e) {}
}

function initMediaSession() {
    if (!('mediaSession' in navigator) || !video) return;
    const title = video.dataset.title || 'JAV Studio Player';
    const code = video.dataset.code || '';
    const actress = video.dataset.actress || '';
    const studio = video.dataset.studio || 'JAV Studio Hub';
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: code ? `${code} — ${title}` : title,
            artist: actress || 'Unknown Actress',
            album: studio,
            artwork: [
                { src: `/poster/${encodeURIComponent(movieId)}`, sizes: '512x512', type: 'image/jpeg' }
            ]
        });
        navigator.mediaSession.setActionHandler('play', () => {
            userIntendedPlay = true;
            explicitUserPause = false;
            recoveryAttempts = 0;
            pausedLowReadySinceMs = 0;
            logPlayerDiag('media-session', 'play');
            safeAutoPlay('media-session-play');
        });
        navigator.mediaSession.setActionHandler('pause', () => {
            lastPauseReason = 'media-session-pause';
            explicitUserPause = true;
            userIntendedPlay = false;
            video.pause();
        });
        navigator.mediaSession.setActionHandler('seekbackward', () => seekRelative(-10));
        navigator.mediaSession.setActionHandler('seekforward', () => seekRelative(10));
        navigator.mediaSession.setActionHandler('seekto', (details) => {
            if (details && typeof details.seekTime === 'number') seekToTime(details.seekTime);
        });
    } catch (e) {}
}

// ==================== LOAD DETAILS & RELATED ACTRESS WORK ====================

let relatedDataCache = {
    actress: [],
    collection: [],
    all: []
};
let currentRelatedTab = 'actress';

async function loadMovieDetailsAndRelated() {
    if (!movieId) return;
    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(movieId)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.movie && data.movie.duration_sec > 0 && video) {
            video.dataset.duration = data.movie.duration_sec;
            setText('yt-duration', formatSeconds(getEffectiveDuration()));
        }
        renderMarkers(data.markers || []);
        if (data.variants) {
            renderVariants(data.variants);
        }

        relatedDataCache.actress = data.actress_movies || [];
        relatedDataCache.collection = data.collection_movies || [];
        relatedDataCache.all = data.related || [];

        const showcaseCard = $id('actress-showcase-card');
        const actressInfo = data.actress_info;
        const movieActress = data.movie ? data.movie.actress : '';

        if (showcaseCard && actressInfo && movieActress && movieActress !== 'Unknown Actress') {
            showcaseCard.style.display = 'flex';
            setText('actress-name-title', actressInfo.name);
            setText('actress-stat-badge', `${actressInfo.movie_count} เรื่องในคลัง (${actressInfo.total_size_fmt})`);
            const linkEl = $id('actress-all-link');
            if (linkEl) linkEl.href = `/?actress=${encodeURIComponent(actressInfo.name)}`;
            const avatarEl = $id('actress-avatar');
            if (avatarEl) avatarEl.src = `/poster/${encodeURIComponent(movieId)}`;
            setText('tab-label-actress', `${actressInfo.name} (${relatedDataCache.actress.length})`);
        } else if (showcaseCard) {
            showcaseCard.style.display = 'none';
        }

        if (relatedDataCache.actress.length > 0) switchRelatedTab('actress');
        else if (relatedDataCache.collection.length > 0) switchRelatedTab('collection');
        else switchRelatedTab('all');
    } catch (e) {
        console.error('Error loading movie details & related:', e);
    }
}

function switchRelatedTab(tab) {
    currentRelatedTab = tab;
    document.querySelectorAll('.related-tab-btn').forEach((btn) => btn.classList.remove('active'));
    const activeBtn = $id(`tab-btn-${tab}`);
    if (activeBtn) activeBtn.classList.add('active');

    const relatedGrid = $id('related-grid');
    if (!relatedGrid) return;

    const list = relatedDataCache[tab] || [];
    if (list.length === 0) {
        const labels = {
            actress: 'ไม่พบผลงานอื่นของนางเอกคนนี้ในคลัง',
            collection: 'ไม่พบผลงานอื่นในหมวดหมู่นี้',
            all: 'ไม่มีผลงานแนะนำเพิ่มเติม'
        };
        relatedGrid.innerHTML = `<div style="text-align:center; padding:24px; color:var(--text-muted); font-size:12.5px;">${labels[tab] || 'ไม่มีรายการ'}</div>`;
        return;
    }

    relatedGrid.innerHTML = list.map((m) => {
        const safeIdUrl = encodeURIComponent(m.id);
        const qualShort = (m.quality || '').replace(' FHD', '').replace(' Ultra HD', '');
        return `
            <article class="related-card-item">
                <a href="/player/${safeIdUrl}" class="related-card-thumb">
                    <img src="/poster/${safeIdUrl}" loading="lazy" decoding="async" class="related-card-img" alt="${escapeHtml(m.title)}">
                    ${m.code ? `<span class="tag tag-code" style="position:absolute; top:4px; left:4px; font-size:9.5px; padding:1px 4px;">${escapeHtml(m.code)}</span>` : ''}
                    ${m.has_sub_thai ? '<span class="tag tag-sub" style="position:absolute; bottom:4px; right:4px; font-size:9px; padding:1px 4px;">ซับไทย</span>' : ''}
                </a>
                <div class="related-card-details">
                    <div>
                        <a href="/?actress=${encodeURIComponent(m.actress || '')}" class="related-card-actress">${escapeHtml(m.actress)}</a>
                        <a href="/player/${safeIdUrl}" class="related-card-title">${escapeHtml(m.title)}</a>
                    </div>
                    <div class="related-card-sub">
                        <span>${escapeHtml(m.size_fmt || '')}</span>
                        <span>${escapeHtml(qualShort)}</span>
                    </div>
                </div>
            </article>
        `;
    }).join('');
}

function formatSeconds(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) {
        return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${m}:${String(s).padStart(2, '0')}`;
}

function showPlayerNotice(msg) {
    let el = $id('player-osd');
    if (!el) {
        el = document.createElement('div');
        el.id = 'player-osd';
        el.style.cssText = `
            position: absolute;
            top: 16px;
            left: 50%;
            transform: translateX(-50%);
            background: rgba(18, 20, 30, 0.84);
            color: #fff;
            border: 1px solid rgba(255, 255, 255, 0.16);
            padding: 7px 15px;
            border-radius: 999px;
            font-size: 12.5px;
            font-weight: 500;
            pointer-events: none;
            z-index: 40;
            backdrop-filter: saturate(180%) blur(16px);
            -webkit-backdrop-filter: saturate(180%) blur(16px);
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
            transition: opacity 0.2s ease;
            max-width: calc(100% - 32px);
            text-align: center;
        `;
        const stage = $id('player-frame');
        if (stage) stage.appendChild(el);
        else return;
    }
    el.innerText = msg;
    el.style.opacity = '1';
    clearTimeout(el.fadeTimeout);
    el.fadeTimeout = setTimeout(() => { el.style.opacity = '0'; }, 1400);
}

// ==================== YOUTUBE-STYLE CUSTOM PLAYER & SCRUB PREVIEW ====================

const previewFrameCache = new Map();
let isScrubbing = false;
let scrubTargetSec = 0;
let controlsHideTimer = null;
let isFetchingPreviewFrame = false;
let pendingPreviewBucket = null;

function initYouTubePlayerControls() {
    const stage = $id('player-frame');
    const timeline = $id('yt-timeline-container');
    const controlsBar = stage ? stage.querySelector('.yt-controls-bar') : null;
    const iconPlay = $id('yt-icon-play');
    const iconPause = $id('yt-icon-pause');
    const timeCur = $id('yt-current-time');
    const timeDur = $id('yt-duration');
    const playedBar = $id('yt-progress-played');

    if (!stage || !video) return;

    const initDur = getEffectiveDuration();
    if (timeDur && initDur > 0) {
        timeDur.innerText = formatSeconds(initDur);
    }

    let clickTimeout = null;
    let controlsWereHiddenOnTouch = false;
    let lastTouchEndMs = 0;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchMovedBeyondThreshold = false;
    let lastTapTime = 0;
    let lastTapZone = null;
    let singleTapTimer = null;
    let dtAccumSec = 0;
    let dtActiveDir = null;
    let dtHideTimer = null;

    function triggerDoubleTapSeek(dir) {
        const step = dir === 'left' ? -10 : 10;
        if (dtActiveDir !== dir) dtAccumSec = 0;
        dtActiveDir = dir;
        dtAccumSec += step;
        seekRelative(step);

        const leftEl = $id('dt-seek-left');
        const rightEl = $id('dt-seek-right');
        const leftLbl = $id('dt-seek-left-label');
        const rightLbl = $id('dt-seek-right-label');

        if (dir === 'left' && leftEl) {
            if (rightEl) rightEl.classList.remove('active');
            if (leftLbl) leftLbl.innerText = `${dtAccumSec} วินาที`;
            leftEl.classList.add('active');
        } else if (dir === 'right' && rightEl) {
            if (leftEl) leftEl.classList.remove('active');
            if (rightLbl) rightLbl.innerText = `+${dtAccumSec} วินาที`;
            rightEl.classList.add('active');
        }

        clearTimeout(dtHideTimer);
        dtHideTimer = setTimeout(() => {
            if (leftEl) leftEl.classList.remove('active');
            if (rightEl) rightEl.classList.remove('active');
            dtAccumSec = 0;
            dtActiveDir = null;
        }, 700);
    }

    video.addEventListener('touchstart', (e) => {
        if (nativePlayerMode) return;
        if (!e.touches || e.touches.length !== 1) {
            touchMovedBeyondThreshold = true;
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            return;
        }
        touchMovedBeyondThreshold = false;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
    }, { passive: true });

    video.addEventListener('touchmove', (e) => {
        if (nativePlayerMode) return;
        if (!e.touches || e.touches.length !== 1) {
            touchMovedBeyondThreshold = true;
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            return;
        }
        const dx = Math.abs(e.touches[0].clientX - touchStartX);
        const dy = Math.abs(e.touches[0].clientY - touchStartY);
        if (dx > 12 || dy > 12 || isVerticalSwiping || isScrubbing) {
            touchMovedBeyondThreshold = true;
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
        }
    }, { passive: true });

    video.addEventListener('touchcancel', () => {
        if (nativePlayerMode) return;
        touchMovedBeyondThreshold = true;
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
    }, { passive: true });

    video.addEventListener('touchend', (e) => {
        if (nativePlayerMode) return;
        if (!e.changedTouches || e.changedTouches.length !== 1) return;
        const now = Date.now();
        lastTouchEndMs = now;

        // Never treat a vertical swipe, scrub, multi-touch, or drag gesture as a tap
        if (touchMovedBeyondThreshold || isVerticalSwiping || isScrubbing || (now - lastSwipeEndMs) < 350) {
            touchMovedBeyondThreshold = false;
            return;
        }

        const t = e.changedTouches[0];
        if (Math.abs(t.clientX - touchStartX) > 12 || Math.abs(t.clientY - touchStartY) > 12) {
            return;
        }
        e.preventDefault();

        const rect = video.getBoundingClientRect();
        const relX = rect.width > 0 ? (t.clientX - rect.left) / rect.width : 0.5;
        const zone = relX <= 0.35 ? 'left' : (relX >= 0.65 ? 'right' : 'center');

        if (dtActiveDir && dtActiveDir === zone && (now - lastTapTime) <= 650) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            lastTapTime = now;
            lastTapZone = zone;
            triggerDoubleTapSeek(zone);
            return;
        }

        if (lastTapZone === zone && (now - lastTapTime) <= 300) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            lastTapTime = now;
            if (zone === 'left' || zone === 'right') {
                triggerDoubleTapSeek(zone);
            } else {
                toggleFullscreen();
            }
            return;
        }

        lastTapTime = now;
        lastTapZone = zone;
        clearTimeout(singleTapTimer);
        singleTapTimer = setTimeout(() => {
            singleTapTimer = null;
            if (isVerticalSwiping || isScrubbing) return;
            // On touch devices (Fold 7 / mobile): single-tap toggles controls overlay ONLY — NEVER pauses video!
            if (controlsWereHiddenOnTouch || stage.classList.contains('hide-controls')) {
                controlsWereHiddenOnTouch = false;
                resetControlsHideTimer();
            } else if (!video.paused && !video.ended) {
                clearTimeout(controlsHideTimer);
                stage.classList.add('hide-controls');
            } else {
                resetControlsHideTimer();
            }
        }, 260);
    }, { passive: false });

    video.addEventListener('click', () => {
        if (nativePlayerMode) return;
        // Guard coarse touch pointers (Fold 7 / Android Chrome) so delayed synthetic clicks NEVER pause playback
        if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;
        if (Date.now() - lastTouchEndMs < 650) return;
        if (controlsWereHiddenOnTouch) {
            controlsWereHiddenOnTouch = false;
            resetControlsHideTimer();
            return;
        }
        if (stage.classList.contains('hide-controls') && ('ontouchstart' in window)) {
            resetControlsHideTimer();
            return;
        }
        if (clickTimeout) {
            clearTimeout(clickTimeout);
            clickTimeout = null;
            toggleFullscreen();
        } else {
            clickTimeout = setTimeout(() => {
                clickTimeout = null;
                togglePlayPause();
            }, 220);
        }
    });

    function syncPlayState() {
        const isPaused = video.paused || video.ended;
        if (iconPlay) iconPlay.style.display = isPaused ? 'block' : 'none';
        if (iconPause) iconPause.style.display = isPaused ? 'none' : 'block';
        if (isPaused) {
            stage.classList.remove('hide-controls');
            clearTimeout(controlsHideTimer);
        } else {
            resetControlsHideTimer();
        }
    }

    video.addEventListener('play', syncPlayState);
    video.addEventListener('pause', syncPlayState);
    video.addEventListener('ended', syncPlayState);

    video.addEventListener('timeupdate', () => {
        if (isScrubbing) return;
        const cur = getEffectiveCurrentTime();
        const dur = getEffectiveDuration();

        if (timeCur) timeCur.innerText = formatSeconds(cur);
        if (timeDur && dur > 0) timeDur.innerText = formatSeconds(dur);

        if (dur > 0 && playedBar) {
            const pct = Math.min(100, Math.max(0, (cur / dur) * 100));
            playedBar.style.width = `${pct}%`;
        }

        renderBufferedBar();
    });

    video.addEventListener('loadedmetadata', () => {
        const dur = getEffectiveDuration();
        if (timeDur && dur > 0) {
            timeDur.innerText = formatSeconds(dur);
        }
    });

    function resetControlsHideTimer() {
        stage.classList.remove('hide-controls');
        clearTimeout(controlsHideTimer);
        if (!video.paused && !video.ended) {
            controlsHideTimer = setTimeout(() => {
                const hoveringControls = (timeline && timeline.matches(':hover')) ||
                                         (controlsBar && controlsBar.matches(':hover'));
                if (!isScrubbing && !hoveringControls) {
                    stage.classList.add('hide-controls');
                }
            }, 2800);
        }
    }

    stage.addEventListener('mousemove', resetControlsHideTimer);
    stage.addEventListener('mouseenter', resetControlsHideTimer);
    stage.addEventListener('touchstart', (e) => {
        if (nativePlayerMode) return;
        if (e.target && e.target.closest('.yt-controls-overlay, .yt-controls-bar, .yt-timeline-container, #player-debug-hud, button, input, select, a')) {
            controlsWereHiddenOnTouch = false;
            resetControlsHideTimer();
            return;
        }
        controlsWereHiddenOnTouch = stage.classList.contains('hide-controls');
        resetControlsHideTimer();
    }, { passive: true });
    stage.addEventListener('mouseleave', () => {
        if (!video.paused && !video.ended && !isScrubbing) {
            stage.classList.add('hide-controls');
        }
    });

    const volSlider = $id('yt-volume-slider');
    if (volSlider) {
        volSlider.value = video.muted ? 0 : video.volume;
        updateVolumeIcon(video.volume, video.muted);
    }
}

function initYouTubeScrubPreview() {
    const timeline = $id('yt-timeline-container');
    const progressBar = $id('yt-progress-bar');
    const playedBar = $id('yt-progress-played');
    const hoverBar = $id('yt-progress-hover');
    const tooltip = $id('yt-preview-tooltip');
    const timeBadge = $id('yt-preview-time');
    const canvas = $id('yt-preview-canvas');
    const spinner = $id('yt-preview-spinner');
    const playerFrame = $id('player-frame');
    const timeCur = $id('yt-current-time');

    if (!timeline || !progressBar || !tooltip || !canvas || !video || !playerFrame) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const posterImg = new Image();
    posterImg.crossOrigin = 'anonymous';
    posterImg.src = video.poster || `/poster/${encodeURIComponent(movieId)}`;
    posterImg.onload = () => {
        try { ctx.drawImage(posterImg, 0, 0, canvas.width, canvas.height); } catch (e) {}
    };

    function requestPreviewFrame(targetSec) {
        const bucket = Math.max(0, Math.floor(targetSec / 5) * 5);

        if (previewFrameCache.has(bucket)) {
            const cachedImg = previewFrameCache.get(bucket);
            try { ctx.drawImage(cachedImg, 0, 0, canvas.width, canvas.height); } catch (e) {}
            if (spinner) spinner.style.display = 'none';
            return;
        }

        if (spinner) spinner.style.display = 'flex';

        if (isFetchingPreviewFrame) {
            pendingPreviewBucket = bucket;
            return;
        }

        isFetchingPreviewFrame = true;
        pendingPreviewBucket = null;
        const reqMovieId = movieId;

        const img = new Image();
        img.onload = () => {
            isFetchingPreviewFrame = false;
            if (spinner) spinner.style.display = 'none';
            if (reqMovieId !== movieId) return;
            try {
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                if (previewFrameCache.size > 150) {
                    const oldestKey = previewFrameCache.keys().next().value;
                    previewFrameCache.delete(oldestKey);
                }
                previewFrameCache.set(bucket, img);
            } catch (e) {}

            if (pendingPreviewBucket !== null && pendingPreviewBucket !== bucket) {
                const nextBucket = pendingPreviewBucket;
                pendingPreviewBucket = null;
                requestPreviewFrame(nextBucket);
            }
        };
        img.onerror = () => {
            isFetchingPreviewFrame = false;
            if (spinner) spinner.style.display = 'none';
            if (reqMovieId === movieId && pendingPreviewBucket !== null && pendingPreviewBucket !== bucket) {
                const nextBucket = pendingPreviewBucket;
                pendingPreviewBucket = null;
                requestPreviewFrame(nextBucket);
            }
        };
        img.src = `/api/preview-frame/${encodeURIComponent(reqMovieId)}?t=${bucket}`;
    }

    function updateHoverAndTooltip(clientX) {
        const rect = progressBar.getBoundingClientRect();
        const stageRect = playerFrame.getBoundingClientRect();
        const rawX = clientX - rect.left;
        const clampedX = Math.max(0, Math.min(rect.width, rawX));
        const pct = rect.width > 0 ? (clampedX / rect.width) : 0;
        const dur = getEffectiveDuration();
        const hoverSec = pct * dur;

        if (hoverBar) hoverBar.style.width = `${pct * 100}%`;

        tooltip.style.display = 'block';
        const tooltipHalfWidth = (tooltip.offsetWidth / 2) || (window.innerWidth <= 480 ? 74 : 98);
        const stageX = clientX - stageRect.left;
        const minX = tooltipHalfWidth + 6;
        const maxX = Math.max(minX, stageRect.width - tooltipHalfWidth - 6);
        const clampedTooltipX = Math.max(minX, Math.min(maxX, stageX));

        tooltip.style.left = `${clampedTooltipX}px`;

        if (timeBadge) timeBadge.innerText = formatSeconds(hoverSec);
        if (dur > 0) {
            requestPreviewFrame(hoverSec);
        }

        return { pct, hoverSec };
    }

    timeline.addEventListener('mousemove', (e) => {
        updateHoverAndTooltip(e.clientX);
    });

    timeline.addEventListener('mouseenter', (e) => {
        tooltip.style.opacity = '1';
        updateHoverAndTooltip(e.clientX);
    });

    timeline.addEventListener('mouseleave', () => {
        if (!isScrubbing) {
            tooltip.style.display = 'none';
            if (hoverBar) hoverBar.style.width = '0%';
        }
    });

    let wasPlayingBeforeScrub = false;

    function handleScrubStart(clientX) {
        isScrubbing = true;
        timeline.classList.add('is-scrubbing');
        wasPlayingBeforeScrub = !video.paused;
        const { pct, hoverSec } = updateHoverAndTooltip(clientX);
        scrubTargetSec = hoverSec;
        if (playedBar) playedBar.style.width = `${pct * 100}%`;
        if (timeCur) timeCur.innerText = formatSeconds(hoverSec);
    }

    function handleScrubMove(clientX) {
        if (!isScrubbing) return;
        const { pct, hoverSec } = updateHoverAndTooltip(clientX);
        scrubTargetSec = hoverSec;
        if (playedBar) playedBar.style.width = `${pct * 100}%`;
        if (timeCur) timeCur.innerText = formatSeconds(hoverSec);
    }

    function handleScrubEnd() {
        if (!isScrubbing) return;
        isScrubbing = false;
        timeline.classList.remove('is-scrubbing');
        tooltip.style.display = 'none';
        if (hoverBar) hoverBar.style.width = '0%';
        seekToTime(scrubTargetSec);
        if (wasPlayingBeforeScrub) {
            video.play().catch(() => {});
        }
    }

    timeline.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        handleScrubStart(e.clientX);
    });

    window.addEventListener('mousemove', (e) => {
        if (isScrubbing) handleScrubMove(e.clientX);
    });

    window.addEventListener('mouseup', () => {
        if (isScrubbing) handleScrubEnd();
    });

    timeline.addEventListener('touchstart', (e) => {
        if (e.touches.length > 0) {
            e.preventDefault();
            handleScrubStart(e.touches[0].clientX);
        }
    }, { passive: false });

    window.addEventListener('touchmove', (e) => {
        if (isScrubbing && e.touches.length > 0) {
            e.preventDefault();
            handleScrubMove(e.touches[0].clientX);
        }
    }, { passive: false });

    window.addEventListener('touchend', () => {
        if (isScrubbing) handleScrubEnd();
    });

    window.addEventListener('touchcancel', () => {
        if (isScrubbing) handleScrubEnd();
    });
}

// ==================== PLAYER CONTROL ACTIONS ====================

function togglePlayPause() {
    if (!video) return;
    const overlay = $id('tap-to-play-overlay');
    if (video.paused || video.ended) {
        if (overlay) overlay.classList.add('hidden');
        userIntendedPlay = true;
        explicitUserPause = false;
        recoveryAttempts = 0;
        pausedLowReadySinceMs = 0;
        logPlayerDiag('user-toggle', 'play');
        safeAutoPlay('user-toggle-play');
        showPlayerNotice('▶ เล่น');
    } else {
        lastPauseReason = 'user-toggle';
        explicitUserPause = true;
        userIntendedPlay = false;
        video.pause();
        showPlayerNotice('⏸ พัก');
    }
}

function toggleMute() {
    if (!video) return;
    video.muted = !video.muted;
    const volSlider = $id('yt-volume-slider');
    if (volSlider) volSlider.value = video.muted ? 0 : video.volume;
    updateVolumeIcon(video.volume, video.muted);
    showPlayerNotice(video.muted ? '🔇 ปิดเสียง' : `🔊 เสียง ${Math.round(video.volume * 100)}%`);
}

function setPlayerVolume(val) {
    if (!video) return;
    const parsed = parseFloat(val);
    if (isNaN(parsed)) return;
    video.volume = Math.max(0, Math.min(1, parsed));
    video.muted = (video.volume <= 0);
    updateVolumeIcon(video.volume, video.muted);
}

function updateVolumeIcon(vol, isMuted) {
    const iconVol = $id('yt-icon-volume');
    if (!iconVol) return;
    if (isMuted || vol <= 0) {
        iconVol.innerHTML = `
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
            <line x1="23" y1="9" x2="17" y2="15"></line>
            <line x1="17" y1="9" x2="23" y2="15"></line>
        `;
    } else if (vol < 0.5) {
        iconVol.innerHTML = `
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
            <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
        `;
    } else {
        iconVol.innerHTML = `
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path>
        `;
    }
}

function toggleFullscreen() {
    const stage = $id('player-frame');
    if (!stage) return;
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
        if (stage.requestFullscreen) {
            stage.requestFullscreen().catch(() => {});
        } else if (stage.webkitRequestFullscreen) {
            stage.webkitRequestFullscreen();
        } else if (video && video.webkitEnterFullscreen) {
            video.webkitEnterFullscreen();
        }
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
        } else if (document.webkitExitFullscreen) {
            document.webkitExitFullscreen();
        }
    }
}

// ==================== COLLAPSIBLE PRO CONTROL DECK (Default: Closed) ====================

let proDeckExpanded = false;

function toggleProDeck(forceState = null) {
    const body = $id('player-control-deck-body');
    const container = body ? body.closest('.player-deck-container') : null;
    const label = $id('deck-toggle-text');
    const chevron = $id('deck-toggle-chevron');

    if (forceState === true) proDeckExpanded = true;
    else if (forceState === false) proDeckExpanded = false;
    else proDeckExpanded = !proDeckExpanded;

    if (body) body.style.display = proDeckExpanded ? 'flex' : 'none';
    if (container) container.classList.toggle('is-expanded', proDeckExpanded);
    if (chevron) chevron.style.transform = proDeckExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    if (label) label.innerText = proDeckExpanded ? 'ย่อเก็บ' : 'เปิดเครื่องมือ';
}

function updateProDeckSummary() {
    const summaryEl = $id('deck-live-summary');
    if (!summaryEl) return;
    const speedEl = $id('speed-select');
    const boostEl = $id('boost-select');

    const speed = speedEl ? speedEl.value : '1';
    const boost = boostEl ? boostEl.value : '1';

    let streamText = 'สตรีมตรง';
    if (currentActiveMode === 'hls') streamText = 'HLS';
    else if (currentActiveMode === 'remux') streamText = 'Live Remux';

    const boostText = boost === '1' ? 'เสียงปกติ' : `เร่งเสียง ${Math.round(parseFloat(boost) * 100)}%`;
    const speedText = speed === '1' ? '1.0x' : `${speed}x`;

    summaryEl.innerText = `(${streamText} • ${speedText} • ${boostText})`;
}

// ==================== MOVIE VARIANTS & QUALITY SWITCHER ====================

let currentVariantsList = [];

function renderVariants(variants) {
    currentVariantsList = variants || [];
    const container = $id('movie-variants-bar');
    const listEl = $id('variants-list');
    const countNum = $id('variants-count-num');
    if (!container || !listEl) return;

    if (!variants || variants.length <= 1) {
        container.style.display = 'none';
        return;
    }

    container.style.display = 'flex';
    if (countNum) countNum.innerText = variants.length;

    listEl.innerHTML = variants.map((v) => {
        const isCurrent = (String(v.id) === String(movieId) || v.is_current);
        return `
            <button type="button" class="variant-pill-btn ${isCurrent ? 'active' : ''}"
                    data-variant-id="${escapeHtml(v.id)}"
                    data-variant-part="${escapeHtml(v.part || '')}"
                    onclick="switchMovieVariant('${escapeJs(v.id)}')">
                ${isCurrent ? '<span class="variant-pill-check">✓</span>' : ''}
                <span class="variant-pill-name">${escapeHtml(v.label)}</span>
            </button>
        `;
    }).join('');
}

function getActiveVariantsList() {
    if (currentVariantsList.length === 0) {
        document.querySelectorAll('.variant-pill-btn').forEach((p) => {
            const nameEl = p.querySelector('.variant-pill-name');
            currentVariantsList.push({
                id: p.getAttribute('data-variant-id'),
                part: p.getAttribute('data-variant-part') || '',
                label: nameEl ? nameEl.innerText : '',
                is_current: p.classList.contains('active')
            });
        });
    }
    return currentVariantsList;
}

async function switchMovieVariant(newMovieId) {
    if (!newMovieId || String(newMovieId) === String(movieId)) return;

    const list = getActiveVariantsList();
    const oldVariant = list.find((v) => String(v.id) === String(movieId));
    const newVariant = list.find((v) => String(v.id) === String(newMovieId));
    const isDifferentPart = Boolean(oldVariant && newVariant && oldVariant.part && newVariant.part && oldVariant.part !== newVariant.part);

    const currentTime = isDifferentPart ? 0 : getEffectiveCurrentTime();
    const wasPlaying = video ? !video.paused : false;

    movieId = newMovieId;
    lastSavedProgressTime = -1;
    previewFrameCache.clear();
    pendingPreviewBucket = null;

    abortActivePreloader(0);
    if (recoveryReconnectTimer) {
        clearTimeout(recoveryReconnectTimer);
        recoveryReconnectTimer = null;
    }
    recoveryAttempts = 0;
    stallWaitingSinceMs = 0;
    pausedLowReadySinceMs = 0;
    hlsDirectFallbackUsed = false;
    preloadedBuckets.clear();
    preloadedTimeRanges = [];
    detectedFileSizeBytes = 0;
    lastPreloadOffset = -1;
    nextPreloadByte = -1;
    preloaderBackoffMs = 1500;
    preloaderYieldUntilMs = 0;

    if (video) {
        video.dataset.movieId = newMovieId;
    }
    renderBufferedBar();
    window.history.replaceState({ movieId: newMovieId }, '', `/player/${encodeURIComponent(newMovieId)}`);

    document.querySelectorAll('.variant-pill-btn').forEach((btn) => {
        const isThis = btn.getAttribute('data-variant-id') === String(newMovieId);
        btn.classList.toggle('active', isThis);
        const check = btn.querySelector('.variant-pill-check');
        if (check) check.remove();
        if (isThis) {
            btn.insertAdjacentHTML('afterbegin', '<span class="variant-pill-check">✓</span>');
        }
    });

    if (variantAbortController) variantAbortController.abort();
    const controller = new AbortController();
    variantAbortController = controller;

    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(newMovieId)}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (controller.signal.aborted) return;

        if (data.movie) {
            const m = data.movie;
            document.title = `${m.code || m.title || ''} — JAV Studio Player`;
            const titleEl = document.querySelector('.player-movie-title');
            if (titleEl) titleEl.innerText = m.title || '';

            const dlLink = document.querySelector('a[href^="/download/"]');
            if (dlLink) dlLink.href = `/download/${encodeURIComponent(newMovieId)}`;

            if (video) {
                video.poster = `/poster/${encodeURIComponent(newMovieId)}`;
                video.dataset.extension = m.extension || '';
                movieExt = (m.extension || '').toLowerCase();
                video.dataset.duration = m.duration_sec || 0;
                video.dataset.title = m.title || '';
                video.dataset.code = m.code || '';
                video.dataset.actress = m.actress || '';
                video.dataset.studio = m.studio || '';
            }

            setText('meta-studio', m.studio || '-');
            setText('meta-date', m.release_date || '-');
            setText('meta-director', m.director || '-');
            setText('meta-series', m.series || '-');
            setText('meta-desc', m.description || 'ยังไม่มีข้อมูลเรื่องย่อ (กด "ดึงข้อมูลจากเน็ต" เพื่อค้นหาอัตโนมัติจากฐานข้อมูล JAV)');

            const saveBtn = $id('save-btn-player');
            const saveLbl = $id('save-btn-label');
            const ytBookmark = $id('yt-btn-bookmark');
            const favBtn = $id('fav-btn-player');

            if (saveBtn) {
                saveBtn.classList.toggle('btn-primary', Boolean(m.is_saved));
                const svg = saveBtn.querySelector('svg');
                if (svg) svg.setAttribute('fill', m.is_saved ? 'currentColor' : 'none');
            }
            if (saveLbl) saveLbl.innerText = m.is_saved ? 'บันทึกแล้ว' : 'ไว้ดูทีหลัง';
            if (ytBookmark) {
                ytBookmark.classList.toggle('active', Boolean(m.is_saved));
                const ytSvg = ytBookmark.querySelector('svg');
                if (ytSvg) {
                    ytSvg.setAttribute('fill', m.is_saved ? '#f59e0b' : 'none');
                    ytSvg.style.color = m.is_saved ? '#f59e0b' : '';
                }
            }
            if (favBtn) {
                favBtn.classList.toggle('btn-primary', Boolean(m.is_favorite));
                const favSvg = favBtn.querySelector('svg');
                if (favSvg) favSvg.setAttribute('fill', m.is_favorite ? 'currentColor' : 'none');
            }

            if (data.markers) renderMarkers(data.markers);
            if (data.variants) renderVariants(data.variants);
        }
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        console.error('Error updating variant details:', e);
    }

    clearLoop(true);
    subtitleOffsetSec = 0;
    setText('sub-offset-badge', '0.0s');
    const subTrackEl = $id('subtitle-track');
    if (subTrackEl) {
        subTrackEl.src = `/subtitle/${encodeURIComponent(newMovieId)}`;
    }

    initVideoStream(currentTime, wasPlaying);
    initMediaSession();

    const targetLabel = newVariant ? (newVariant.short_label || newVariant.label) : 'ไฟล์ใหม่';
    showPlayerNotice(`สลับไฟล์เป็น: ${targetLabel}`);
}

// ==================== STAR RATING & PRIVATE NOTES ====================

async function setUserRating(mId, ratingVal) {
    const targetId = movieId || mId;
    if (!targetId) return;
    const starBox = $id('star-rating-widget');
    const label = $id('rating-label-text');
    const hint = $id('rating-status-hint');

    if (starBox) {
        starBox.querySelectorAll('.star-item').forEach((st) => {
            const val = parseInt(st.dataset.value, 10);
            st.classList.toggle('active', val <= ratingVal);
        });
    }
    if (label) label.innerText = `${ratingVal} / 5 ดาว`;
    if (hint) hint.innerText = 'กำลังบันทึกคะแนน...';

    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(targetId)}/user-rating-note`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rating: ratingVal })
        });
        const data = await res.json();
        if (data.success && hint) {
            hint.innerText = '✓ บันทึกคะแนนสำเร็จ';
            setTimeout(() => { if (hint) hint.innerText = 'คลิกดาวเพื่อเปลี่ยนคะแนน'; }, 2000);
        }
    } catch (e) {
        if (hint) hint.innerText = 'บันทึกคะแนนไม่สำเร็จ';
    }
}

async function clearUserRating(mId) {
    return setUserRating(mId, 0);
}

async function saveUserNote(mId) {
    const targetId = movieId || mId;
    const noteEl = $id('user-private-notes');
    const hint = $id('rating-status-hint');
    if (!noteEl || !targetId) return;
    const noteVal = noteEl.value.trim();

    if (hint) hint.innerText = 'กำลังบันทึกโน้ต...';
    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(targetId)}/user-rating-note`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ notes: noteVal })
        });
        const data = await res.json();
        if (data.success && hint) {
            hint.innerText = '✓ บันทึกโน้ตแล้ว';
            setTimeout(() => { if (hint) hint.innerText = 'คลิกดาวเพื่อให้คะแนน'; }, 2000);
        }
    } catch (e) {
        if (hint) hint.innerText = 'บันทึกโน้ตไม่สำเร็จ';
    }
}

// ==================== HOTKEYS GUIDE MODAL ====================

function openHotkeysModal() {
    const m = $id('hotkeys-modal');
    if (m) m.classList.add('is-active');
}

function closeHotkeysModal() {
    const m = $id('hotkeys-modal');
    if (m) m.classList.remove('is-active');
}

function closeHotkeysModalOnBackdrop(e) {
    if (e && e.target && e.target.id === 'hotkeys-modal') closeHotkeysModal();
}

function toggleHotkeysModal() {
    const m = $id('hotkeys-modal');
    if (m) {
        if (m.classList.contains('is-active')) closeHotkeysModal();
        else openHotkeysModal();
    }
}

// ==================== PLAYER PLAYLIST PICKER MODAL ====================

function openPlayerPlaylistModal(mId) {
    const m = $id('player-playlist-modal');
    if (m) {
        m.classList.add('is-active');
        loadPlayerPlaylists(movieId || mId);
    }
}

function closePlayerPlaylistModal() {
    const m = $id('player-playlist-modal');
    if (m) m.classList.remove('is-active');
}

function closePlayerPlaylistModalOnBackdrop(e) {
    if (e && e.target && e.target.id === 'player-playlist-modal') closePlayerPlaylistModal();
}

async function loadPlayerPlaylists(mId) {
    const targetId = movieId || mId;
    const container = $id('player-playlists-list');
    if (!container || !targetId) return;
    container.innerHTML = '<div style="text-align:center; padding:20px;"><span class="spinner"></span></div>';

    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(targetId)}/playlists`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const playlists = data.playlists || [];

        if (playlists.length === 0) {
            container.innerHTML = '<div style="text-align:center; padding:16px; color:var(--text-muted); font-size:12.5px;">ยังไม่มีเพลย์ลิสต์ สามารถพิมพ์ชื่อด้านล่างเพื่อสร้างเพลย์ลิสต์แรกได้ทันที</div>';
            return;
        }

        container.innerHTML = playlists.map((p) => `
            <div style="display:flex; align-items:center; justify-content:space-between; padding:8px 10px; border-bottom:1px solid var(--border-subtle); gap:10px;">
                <div style="min-width:0;">
                    <div style="font-weight:600; font-size:13px; color:#fff;">${escapeHtml(p.title)}</div>
                    <div style="font-size:11px; color:var(--text-muted);">${Number(p.total_movies) || 0} เรื่อง</div>
                </div>
                <button type="button" class="btn btn-sm ${p.has_movie ? 'btn-primary' : ''}" onclick="toggleMovieInPlaylist('${escapeJs(p.id)}', '${escapeJs(targetId)}', this)" style="font-size:11.5px; padding:3px 10px;">
                    ${p.has_movie ? '✓ อยู่ในนี้' : '+ เพิ่ม'}
                </button>
            </div>
        `).join('');
    } catch (e) {
        container.innerHTML = '<div style="color:var(--accent); text-align:center; padding:10px;">ไม่สามารถโหลดเพลย์ลิสต์ได้</div>';
    }
}

async function toggleMovieInPlaylist(pid, mId, btn) {
    const targetId = movieId || mId;
    if (!btn || !targetId) return;
    btn.disabled = true;
    try {
        const res = await fetch(`/api/playlists/${encodeURIComponent(pid)}/toggle-movie`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: targetId })
        });
        const data = await res.json();
        if (data.success) {
            if (data.is_in_playlist) {
                btn.classList.add('btn-primary');
                btn.innerText = '✓ อยู่ในนี้';
                showPlayerNotice(data.message || 'เพิ่มลงเพลย์ลิสต์แล้ว');
            } else {
                btn.classList.remove('btn-primary');
                btn.innerText = '+ เพิ่ม';
                showPlayerNotice(data.message || 'นำออกจากเพลย์ลิสต์แล้ว');
            }
        }
    } catch (e) {
    } finally {
        btn.disabled = false;
    }
}

async function createNewPlaylistFromPlayer(mId) {
    const targetId = movieId || mId;
    const input = $id('new-playlist-title-input');
    if (!input || !input.value.trim()) {
        showPlayerNotice('กรุณากรอกชื่อเพลย์ลิสต์');
        return;
    }
    const title = input.value.trim();
    try {
        const res = await fetch('/api/playlists', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title })
        });
        const data = await res.json();
        if (data.success && data.playlist) {
            input.value = '';
            await fetch(`/api/playlists/${encodeURIComponent(data.playlist.id)}/toggle-movie`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ movie_id: targetId })
            });
            showPlayerNotice(`สร้างและเพิ่มลง "${title}" แล้ว`);
            loadPlayerPlaylists(targetId);
        } else {
            showPlayerNotice(data.error || 'ไม่สามารถสร้างเพลย์ลิสต์ได้');
        }
    } catch (e) {
        showPlayerNotice('เกิดข้อผิดพลาดในการสร้างเพลย์ลิสต์');
    }
}

// ==================== MOBILE VERTICAL SWIPE (BRIGHTNESS / VOLUME) ====================

function initMobileSwipeGestures() {
    const stage = $id('player-frame') || document.querySelector('.video-stage');
    const hud = $id('yt-swipe-hud');
    if (!stage || !video || !hud) return;

    let startX = 0;
    let startY = 0;
    let activeSide = null; // 'left' | 'right'
    let swipeLocked = false;
    let startVal = 1;
    let currentBrightness = 1;
    let hudTimer = null;

    function showHud(text) {
        hud.textContent = text;
        hud.style.display = 'flex';
        clearTimeout(hudTimer);
        hudTimer = setTimeout(() => {
            hud.style.display = 'none';
        }, 900);
    }

    stage.addEventListener('touchstart', (e) => {
        if (nativePlayerMode || !e.touches || e.touches.length !== 1 || isScrubbing) {
            activeSide = null;
            swipeLocked = false;
            return;
        }
        if (e.target && e.target.closest('.yt-controls-overlay, .yt-controls-bar, .yt-timeline-container, button, input, select, a, #tap-to-play-overlay, #autoplay-countdown-overlay, #buffer-indicator, #player-debug-hud')) {
            activeSide = null;
            swipeLocked = false;
            return;
        }
        const rect = stage.getBoundingClientRect();
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        swipeLocked = false;
        const relX = startX - rect.left;
        // Leave comfortable 30% center zone on wide Fold 7 inner screen
        activeSide = relX < rect.width * 0.35 ? 'left' : (relX > rect.width * 0.65 ? 'right' : null);
        startVal = activeSide === 'left' ? currentBrightness : (video.muted ? 0 : video.volume);
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
        if (!activeSide || !e.touches || e.touches.length !== 1 || isScrubbing) return;
        const dy = startY - e.touches[0].clientY;
        const dx = Math.abs(e.touches[0].clientX - startX);
        if (!swipeLocked) {
            if (Math.abs(dy) < 18) return;
            if (dx * 1.35 > Math.abs(dy)) {
                activeSide = null;
                return;
            }
            swipeLocked = true;
            isVerticalSwiping = true;
        }
        e.preventDefault();

        const rect = stage.getBoundingClientRect();
        const delta = dy / Math.max(120, rect.height * 0.6);

        if (activeSide === 'left') {
            currentBrightness = Math.max(0.35, Math.min(1.4, startVal + delta));
            video.style.filter = `brightness(${currentBrightness.toFixed(2)})`;
            showHud(`☀️ ความสว่าง ${Math.round(currentBrightness * 100)}%`);
        } else if (activeSide === 'right') {
            const newVol = Math.max(0, Math.min(1, startVal + delta));
            video.muted = newVol === 0;
            video.volume = newVol;
            updateVolumeIcon(video.volume, video.muted);
            const slider = $id('yt-volume-slider');
            if (slider) slider.value = newVol.toFixed(2);
            showHud(`🔊 เสียง ${Math.round(newVol * 100)}%`);
        }
    }, { passive: false });

    const resetSwipe = () => {
        if (isVerticalSwiping || swipeLocked) {
            lastSwipeEndMs = Date.now();
        }
        activeSide = null;
        swipeLocked = false;
        isVerticalSwiping = false;
    };
    stage.addEventListener('touchend', resetSwipe, { passive: true });
    stage.addEventListener('touchcancel', resetSwipe, { passive: true });
}

// ==================== BACK-TO-TOP SMOOTH SCROLL ====================

function scrollToTopSmooth() {
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function initScrollTopButton() {
    const btn = $id('btn-scroll-top');
    if (!btn) return;
    let ticking = false;
    const updateVisibility = () => {
        ticking = false;
        const y = window.scrollY || document.documentElement.scrollTop || 0;
        btn.classList.toggle('visible', y > 360);
    };
    window.addEventListener('scroll', () => {
        if (!ticking) {
            ticking = true;
            requestAnimationFrame(updateVisibility);
        }
    }, { passive: true });
    updateVisibility();
}
