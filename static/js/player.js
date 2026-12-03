let video = null;
let saveProgressInterval = null;
let movieId = null;
let movieExt = '';
let hlsInstance = null;
let resumeApplied = false;

// Active stream state & time offset (for HLS seek / Live Remux seek)
let currentActiveMode = 'direct'; // 'direct' | 'hls' | 'remux'
let streamTimeOffset = 0;
let pendingInitialSeek = null;

// A-B Loop state
let loopA = null;
let loopB = null;

// Web Audio Boost state
let audioCtx = null;
let gainNode = null;

// Video fit states
const fitModes = ['contain', 'cover', 'fill'];
const fitLabels = ['สัดส่วน: ปกติ', 'สัดส่วน: เต็มกรอบ (Crop)', 'สัดส่วน: ยืดเต็มจอ'];
let currentFitIndex = 0;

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

    video = document.getElementById('cinema-video');
    if (!video) return;
    movieId = video.dataset.movieId;
    movieExt = (video.dataset.extension || '').toLowerCase();

    // Restore persistent volume & playback rate
    const savedVol = localStorage.getItem('player_volume');
    if (savedVol !== null && !isNaN(parseFloat(savedVol))) {
        video.volume = parseFloat(savedVol);
    }
    const savedMuted = localStorage.getItem('player_muted');
    if (savedMuted !== null) {
        video.muted = (savedMuted === 'true');
    }
    const savedSpeed = localStorage.getItem('player_playback_rate');
    if (savedSpeed !== null && !isNaN(parseFloat(savedSpeed))) {
        video.playbackRate = parseFloat(savedSpeed);
        const speedSelect = document.getElementById('speed-select');
        if (speedSelect) speedSelect.value = savedSpeed;
    }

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

    // Restore user preferred stream mode & auto-play next
    const userPrefMode = localStorage.getItem('preferred_stream_mode');
    const streamSelect = document.getElementById('stream-mode-select');
    if (userPrefMode && streamSelect) {
        streamSelect.value = userPrefMode;
    }
    const autoNextToggle = document.getElementById('autoplay-next-toggle');
    if (autoNextToggle) {
        autoNextToggle.checked = (localStorage.getItem('player_autoplay_next') === 'true');
    }
    initMediaSession();

    initVideoStream();
    setupPlayerEvents();
    setupKeyboardShortcuts();
    loadMovieDetailsAndRelated();
    initVideoBufferMonitor();
    checkAndShowResumeBanner();
    initYouTubePlayerControls();
    initYouTubeScrubPreview();
    if (localStorage.getItem('jav_lights_off') === '1') {
        applyLightsOffState(true, true);
    }
    updateProDeckSummary();
});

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
    if (!video) return;
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
                  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);

    const streamSelect = document.getElementById('stream-mode-select');
    // Check user's locked preference in localStorage
    const userPref = localStorage.getItem('preferred_stream_mode');
    
    // Determine target mode:
    // 1. If user explicitly chose a preference ('direct' | 'hls' | 'remux'), LOCK ONTO IT 100%!
    // 2. Otherwise default: for iOS or MKV files, default to HLS; otherwise direct
    const ext = (video && video.dataset.extension ? video.dataset.extension : '').toLowerCase();
    let modeToUse = 'direct';

    if (userPref && ['direct', 'hls', 'remux'].includes(userPref)) {
        modeToUse = userPref;
    } else if (streamSelect && ['direct', 'hls', 'remux'].includes(streamSelect.value)) {
        modeToUse = streamSelect.value;
    } else {
        // Auto default when user hasn't explicitly chosen:
        modeToUse = (isIOS || isSafari || ext === '.mkv') ? 'hls' : 'direct';
    }

    currentActiveMode = modeToUse;
    syncStreamModeButtons(modeToUse);

    const badgeEl = document.getElementById('active-stream-badge');

    if (hlsInstance) {
        try {
            hlsInstance.destroy();
        } catch (e) {}
        hlsInstance = null;
    }

    streamTimeOffset = Math.max(0, Math.floor(startOffsetSec || 0));

    const hlsUrl = `/hls/${movieId}/master.m3u8` + (streamTimeOffset > 0 ? `?start=${streamTimeOffset}` : '');
    const directUrl = `/stream/${movieId}`;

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
        const speedEl = document.getElementById('speed-select');
        const rate = speedEl ? parseFloat(speedEl.value || '1') : parseFloat(localStorage.getItem('player_playback_rate') || '1');
        if (video && !isNaN(rate) && rate > 0) {
            video.playbackRate = rate;
        }
    };
    const startOrKeepPaused = () => {
        applySavedPlaybackRate();
        if (shouldPlay) tryAutoplayOrShowOverlay();
        else video.pause();
    };

    if (modeToUse === 'remux') {
        const hh = String(Math.floor(streamTimeOffset / 3600)).padStart(2, '0');
        const mm = String(Math.floor((streamTimeOffset % 3600) / 60)).padStart(2, '0');
        const ss = String(Math.floor(streamTimeOffset % 60)).padStart(2, '0');
        video.src = `/stream/${movieId}?remux=1&start=${hh}:${mm}:${ss}`;
        video.load();
        startOrKeepPaused();
    } else if (modeToUse === 'hls') {
        if (window.Hls && Hls.isSupported()) {
            const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
            hlsInstance = new Hls({
                maxBufferLength: 900,
                maxMaxBufferLength: 1080,
                backBufferLength: 60,
                maxBufferSize: (isMobileDevice ? 250 : 750) * 1024 * 1024,
                maxBufferHole: 0.5,
                highBufferWatchdogPeriod: 2,
                enableWorker: true,
                startFragPrefetch: true
            });
            hlsInstance.loadSource(hlsUrl);
            hlsInstance.attachMedia(video);
            hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
                startOrKeepPaused();
                renderBufferedBar();
            });
            hlsInstance.on(Hls.Events.FRAG_LOADED, (event, data) => {
                renderBufferedBar();
                try {
                    const stats = data && data.frag && data.frag.stats;
                    const speedBadge = document.getElementById('buffer-speed');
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
            hlsInstance.on(Hls.Events.BUFFER_APPENDED, () => {
                renderBufferedBar();
            });
            hlsInstance.on(Hls.Events.ERROR, (event, data) => {
                if (data.fatal) {
                    console.warn('HLS stream fatal error:', data.details);
                    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                        hlsInstance.startLoad();
                    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                        hlsInstance.recoverMediaError();
                    } else {
                        // Keep current mode, do NEVER bounce back to direct!
                        showPlayerNotice('HLS สตรีมกำลังเชื่อมต่อใหม่...');
                        try { hlsInstance.destroy(); } catch (e) {}
                        hlsInstance = null;
                        setTimeout(() => {
                            if (currentActiveMode === 'hls') {
                                initVideoStream(getEffectiveCurrentTime(), !video.paused);
                            }
                        }, 1500);
                    }
                }
            });
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            // Native HLS for iOS Safari
            video.src = hlsUrl;
            startOrKeepPaused();
        } else {
            // Fallback for browsers with no HLS support
            video.src = directUrl;
            startOrKeepPaused();
        }
    } else {
        // Direct HTTP 206 Range Stream
        streamTimeOffset = 0;
        video.src = directUrl;
        if (startOffsetSec > 1) {
            pendingInitialSeek = startOffsetSec;
        }
        startOrKeepPaused();
    }

    // Ensure subtitle tracks respect user toggle state
    setTimeout(() => {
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
    const btnDirect = document.getElementById('mode-direct');
    const btnHls = document.getElementById('mode-hls');
    const btnRemux = document.getElementById('mode-remux');
    const streamSelect = document.getElementById('stream-mode-select');

    if (btnDirect) btnDirect.classList.toggle('btn-primary', activeMode === 'direct');
    if (btnHls) btnHls.classList.toggle('btn-primary', activeMode === 'hls');
    if (btnRemux) btnRemux.classList.toggle('btn-primary', activeMode === 'remux');

    if (streamSelect && streamSelect.value !== activeMode) {
        streamSelect.value = activeMode;
    }
}

function tryAutoplayOrShowOverlay() {
    if (!video) return;
    const overlay = document.getElementById('tap-to-play-overlay');
    const playPromise = video.play();
    if (playPromise !== undefined) {
        playPromise.then(() => {
            if (overlay) overlay.classList.add('hidden');
        }).catch(() => {
            if (video.paused && overlay) {
                overlay.classList.remove('hidden');
            }
        });
    }
}

function startMobilePlayback() {
    if (!video) return;
    const overlay = document.getElementById('tap-to-play-overlay');
    if (overlay) overlay.classList.add('hidden');
    video.play().catch(() => {
        showPlayerNotice('กำลังโหลดสตรีม...');
    });
}

function switchStreamMode(mode) {
    if (!video) return;
    const curTime = getEffectiveCurrentTime();

    // Persist user selection permanently in localStorage so it never bounces back
    localStorage.setItem('preferred_stream_mode', mode);

    const streamSelect = document.getElementById('stream-mode-select');
    if (streamSelect && streamSelect.value !== mode) {
        streamSelect.value = mode;
    }

    initVideoStream(curTime > 2 ? curTime : 0);

    const modeNames = {
        'auto': 'อัตโนมัติ',
        'direct': 'สตรีมตรง (Direct HTTP 206)',
        'hls': 'HLS (มือถือ / MKV)',
        'remux': 'Live Remux (แก้เสียง MKV)'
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
        initVideoStream(clampedSec, !video.paused);
        return;
    }

    if (currentActiveMode === 'hls') {
        const localTarget = clampedSec - streamTimeOffset;
        let bufferedHlsDur = (isFinite(video.duration) && video.duration > 0) ? video.duration : 0;
        if (bufferedHlsDur <= 0 && video.buffered && video.buffered.length > 0) {
            bufferedHlsDur = video.buffered.end(video.buffered.length - 1);
        }
        // If target is within already-generated/buffered HLS range, seek natively inside buffer
        if (localTarget >= 0 && bufferedHlsDur > 4 && localTarget <= bufferedHlsDur - 1.5) {
            try {
                video.currentTime = localTarget;
            } catch (e) {}
        } else {
            // Seek FFmpeg to new timestamp immediately
            showPlayerNotice(`กำลังข้ามไปที่ ${formatSeconds(clampedSec)}...`);
            initVideoStream(clampedSec, !video.paused);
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
            try {
                video.currentTime = target;
            } catch (e) {}
        }
        applyResumeTime();
    });

    video.addEventListener('playing', () => {
        const overlay = document.getElementById('tap-to-play-overlay');
        if (overlay) overlay.classList.add('hidden');
    });

    video.addEventListener('error', () => {
        console.warn("Video element error:", video.error);
        const userPref = localStorage.getItem('preferred_stream_mode');

        // If user manually chose a stream mode, HONOR IT 100% and NEVER bounce automatically!
        if (userPref && ['direct', 'hls', 'remux'].includes(userPref)) {
            const overlay = document.getElementById('tap-to-play-overlay');
            if (overlay && video.paused) overlay.classList.remove('hidden');
            if (video.error && video.error.code === 4) { // MEDIA_ERR_SRC_NOT_SUPPORTED
                showPlayerNotice(`เบราว์เซอร์ไม่รองรับไฟล์นี้ในโหมด ${userPref.toUpperCase()} (แนะนำให้เลือกโหมด HLS หรือ Live Remux)`);
            }
            return;
        }

        // Only auto-fallback if user has NOT locked a preference ('auto' mode)
        // IMPORTANT: Never call switchStreamMode here so user preference is NEVER overwritten!
        if (currentActiveMode === 'direct') {
            const cur = getEffectiveCurrentTime();
            showPlayerNotice('ไฟล์นี้ไม่รองรับสตรีมตรง กำลังเล่นผ่าน HLS ชั่วคราว...');
            currentActiveMode = 'hls';
            syncStreamModeButtons('hls');
            initVideoStream(cur);
        } else {
            const overlay = document.getElementById('tap-to-play-overlay');
            if (overlay) overlay.classList.remove('hidden');
        }
    });

    // Check A-B Loop & ensure overlay is hidden when playing
    video.addEventListener('timeupdate', () => {
        if (!video.paused && video.currentTime > 0) {
            const overlay = document.getElementById('tap-to-play-overlay');
            if (overlay && !overlay.classList.contains('hidden')) {
                overlay.classList.add('hidden');
            }
        }
        const cur = getEffectiveCurrentTime();
        if (loopA !== null && loopB !== null && cur >= loopB) {
            const nowMs = Date.now();
            if (!window._lastLoopSeekMs || nowMs - window._lastLoopSeekMs > 1200) {
                window._lastLoopSeekMs = nowMs;
                seekToTime(loopA);
            }
        }
    });

    video.addEventListener('play', () => {
        const overlay = document.getElementById('tap-to-play-overlay');
        if (overlay) overlay.classList.add('hidden');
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
    });

    video.addEventListener('ended', () => {
        saveWatchProgress();
        if (saveProgressInterval) {
            clearInterval(saveProgressInterval);
            saveProgressInterval = null;
        }
        triggerAutoPlayNextCountdown();
    });

    // Clean up HLS session when leaving page
    window.addEventListener('pagehide', () => {
        if (movieId) {
            try {
                navigator.sendBeacon(`/api/hls/stop/${movieId}`);
            } catch (e) {}
        }
    });
}

function checkAndShowResumeBanner() {
    const savedTime = parseFloat(video.dataset.resumeTime || 0);
    const banner = document.getElementById('resume-banner');
    const bannerText = document.getElementById('resume-banner-text');
    if (!banner || isNaN(savedTime) || savedTime < 10) return;

    const dur = getEffectiveDuration();
    if (dur > 0 && savedTime >= dur - 15) return;

    if (bannerText) {
        bannerText.innerText = `คุณดูค้างไว้ที่นาที ${formatSeconds(savedTime)}`;
    }
    banner.style.display = 'flex';
}

function confirmResumePlayback() {
    const savedTime = parseFloat(video.dataset.resumeTime || 0);
    const banner = document.getElementById('resume-banner');
    if (banner) banner.style.display = 'none';
    if (!isNaN(savedTime) && savedTime > 0) {
        resumeApplied = true;
        seekToTime(savedTime);
        video.play().catch(() => {});
        showPlayerNotice(`กำลังเล่นต่อจาก ${formatSeconds(savedTime)}`);
    }
}

function dismissResumeBanner() {
    const banner = document.getElementById('resume-banner');
    if (banner) banner.style.display = 'none';
    resumeApplied = true;
    seekToTime(0);
    video.play().catch(() => {});
}

function applyResumeTime() {
    if (resumeApplied) return;
    // Handled explicitly via Resume Banner so user can choose
}

// ==================== SMART VIDEO BUFFER MONITOR & 15-MIN PRELOADER ====================

const BUFFER_TARGET_SEC = 900; // Target: 15 minutes (900s) lookahead buffer
let activePreloadAbort = null;
let lastPreloadOffset = -1;
let nextPreloadByte = -1;
let isPreloading = false;
let detectedFileSizeBytes = 0;
const preloadedBuckets = new Set();
let preloadedTimeRanges = [];
let lastBufferedBarHtml = '';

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
    const rangesContainer = document.getElementById('yt-buffered-ranges');
    const bufferedBar = document.getElementById('yt-progress-buffered');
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
        ? mergeTimeSegments(preloadedTimeRanges.map(r => ({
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
    const pill = document.getElementById('buffer-indicator');
    const txt = document.getElementById('buffer-text');
    const speedBadge = document.getElementById('buffer-speed');
    const dot = pill ? pill.querySelector('.buffer-dot') : null;
    if (!pill || !txt) return;

    if (video) {
        video.preload = 'auto';
    }

    // Listen to native media buffering & progress events (including while paused!)
    video.addEventListener('waiting', () => {
        txt.innerText = 'Buffer: กำลังโหลด...';
        if (dot) {
            dot.className = 'buffer-dot buffering';
        }
        renderBufferedBar();
    });

    video.addEventListener('seeked', () => {
        // Re-align sequential preloader to new seek position if outside cached ranges
        const cur = video.currentTime || 0;
        const inCached = preloadedTimeRanges.some(r => cur >= r.start - 2 && cur <= r.end);
        if (!inCached) {
            nextPreloadByte = -1;
        }
        renderBufferedBar();
        updateBufferStatus();
    });

    ['progress', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'playing'].forEach(evt => {
        video.addEventListener(evt, () => {
            renderBufferedBar();
            updateBufferStatus();
        });
    });

    function getBufferedAheadSec() {
        if (!video || !video.buffered || video.buffered.length === 0) return 0;
        const cur = video.currentTime || 0;
        let aheadSec = 0;
        for (let i = 0; i < video.buffered.length; i++) {
            const start = video.buffered.start(i);
            const end = video.buffered.end(i);
            if (cur >= start - 1.5 && cur <= end) {
                aheadSec = Math.max(0, end - cur);
                break;
            }
        }
        return aheadSec;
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

    function updateBufferStatus() {
        if (!video) return;
        const nativeAhead = getBufferedAheadSec();
        const totalAhead = getTotalLookaheadSec();
        const dur = getEffectiveDuration();
        const cur = getEffectiveCurrentTime();
        const remaining = dur > 0 ? Math.max(0, dur - cur) : BUFFER_TARGET_SEC;
        const effectiveGoal = Math.min(BUFFER_TARGET_SEC, remaining);

        if (totalAhead >= effectiveGoal - 3 && effectiveGoal > 10) {
            txt.innerText = `Buffer: +${formatBufferTime(totalAhead)} (ครบเป้า 15m ✓)`;
            if (dot) {
                dot.className = 'buffer-dot';
                dot.style.background = '#10b981';
                dot.style.boxShadow = '0 0 10px #10b981';
            }
        } else if (totalAhead >= 60) {
            txt.innerText = `Buffer: +${formatBufferTime(totalAhead)} / 15m`;
            if (dot) {
                dot.className = 'buffer-dot';
                dot.style.background = '#10b981';
                dot.style.boxShadow = '0 0 10px #10b981';
            }
        } else if (nativeAhead >= 8 || totalAhead >= 15) {
            txt.innerText = `Buffer: +${formatBufferTime(totalAhead)} / 15m`;
            if (dot) {
                dot.className = 'buffer-dot';
                dot.style.background = '#38bdf8';
                dot.style.boxShadow = '0 0 8px #38bdf8';
            }
        } else if (nativeAhead > 0.5) {
            txt.innerText = `Buffer: +${Math.round(nativeAhead)}s (กำลังแคช)`;
            if (dot) {
                dot.className = 'buffer-dot buffering';
                dot.style.background = '#f59e0b';
                dot.style.boxShadow = '0 0 8px #f59e0b';
            }
        } else {
            if (video.paused && video.currentTime === 0) {
                txt.innerText = 'Buffer: พร้อมเล่น (เป้า 15m)';
            } else {
                txt.innerText = 'Buffer: กำลังโหลด...';
            }
            if (dot) {
                dot.className = 'buffer-dot buffering';
                dot.style.background = '#f59e0b';
                dot.style.boxShadow = '0 0 8px #f59e0b';
            }
        }
    }

    // Active Preload Worker: sequentially fetches 8MB HTTP 206 chunks into browser cache
    // up to 15 minutes (900s) ahead of current playback position.
    async function triggerActivePreloader() {
        if (currentActiveMode !== 'direct' || !video || video.ended || video.readyState < 1) {
            return;
        }

        const dur = getEffectiveDuration();
        const cur = video.currentTime || 0;
        if (dur <= 0) return;

        const nativeAhead = getBufferedAheadSec();
        // Yield bandwidth to native <video> if immediate playback buffer is low
        if (nativeAhead < 8 && !video.paused) return;

        const totalAhead = getTotalLookaheadSec();
        if (totalAhead >= BUFFER_TARGET_SEC || cur + totalAhead >= dur - 1 || isPreloading) {
            return;
        }

        const estBytesPerSec = (detectedFileSizeBytes > 0 && dur > 0)
            ? (detectedFileSizeBytes / dur)
            : (2.5 * 1024 * 1024);

        const chunkBytes = 8 * 1024 * 1024; // 8MB sequential chunk (matches streamer.py max chunk)
        let startByte;
        if (nextPreloadByte >= 0) {
            startByte = nextPreloadByte;
        } else {
            const targetSec = Math.min(dur, cur + Math.max(nativeAhead, 2));
            startByte = Math.floor((targetSec * estBytesPerSec) / (512 * 1024)) * (512 * 1024);
        }

        if (detectedFileSizeBytes > 0 && startByte >= detectedFileSizeBytes) {
            return;
        }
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
        if (activePreloadAbort) {
            try { activePreloadAbort.abort(); } catch (e) {}
        }
        activePreloadAbort = new AbortController();

        const tStart = performance.now();
        try {
            const res = await fetch(`/stream/${movieId}`, {
                headers: { 'Range': `bytes=${startByte}-${endByte}` },
                cache: 'force-cache',
                signal: activePreloadAbort.signal
            });
            if (res.ok || res.status === 206) {
                const cr = res.headers.get('Content-Range');
                if (cr) {
                    const m = cr.match(/\/(\d+)$/);
                    if (m) detectedFileSizeBytes = parseInt(m[1], 10);
                }
                const buf = await res.arrayBuffer();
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

                // Chain next chunk smoothly if still below 15-min goal
                if ((segEndSec - (video.currentTime || 0)) < BUFFER_TARGET_SEC && segEndSec < dur - 1) {
                    setTimeout(() => {
                        if (!isPreloading) triggerActivePreloader();
                    }, 120);
                }
            }
        } catch (e) {
            preloadedBuckets.delete(bucketKey);
        } finally {
            isPreloading = false;
            renderBufferedBar();
        }
    }

    // Periodic check every 900ms
    setInterval(() => {
        renderBufferedBar();
        updateBufferStatus();
        triggerActivePreloader();
    }, 900);
}

// ==================== JAV METADATA FETCHER ====================

async function fetchMovieMetadata(mId) {
    const btn = document.getElementById('btn-fetch-meta');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner" style="width:12px; height:12px;"></span> <span>กำลังค้นหา...</span>`;
    }

    try {
        const res = await fetch(`/api/admin/metadata/fetch/${mId}`, { method: 'POST' });
        const data = await res.json();

        if (data.success && data.metadata) {
            const m = data.metadata;
            if (m.studio) document.getElementById('meta-studio').innerText = m.studio;
            if (m.release_date) document.getElementById('meta-date').innerText = m.release_date;
            if (m.director) document.getElementById('meta-director').innerText = m.director;
            if (m.series) document.getElementById('meta-series').innerText = m.series;
            if (m.description) document.getElementById('meta-desc').innerText = m.description;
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
    if (isNaN(dur) || dur <= 0 || cur <= 0) return;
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
    seekToTime(sec);
    video.play().catch(() => {});
    showPlayerNotice(`ข้ามไปที่ ${formatSeconds(sec)}`);
}

function setPlaybackSpeed(rate) {
    if (!video) return;
    video.playbackRate = parseFloat(rate);
    updateProDeckSummary();
    showPlayerNotice(`ความเร็วการเล่น ${rate}x`);
}

function setAudioBoost(multiplier) {
    if (!video) return;
    const gainVal = parseFloat(multiplier);
    try {
        if (!audioCtx) {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            audioCtx = new AudioContextClass();
            const source = audioCtx.createMediaElementSource(video);
            gainNode = audioCtx.createGain();
            source.connect(gainNode);
            gainNode.connect(audioCtx.destination);
        }
        if (audioCtx.state === 'suspended') {
            audioCtx.resume();
        }
        gainNode.gain.value = gainVal;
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
    document.getElementById('fit-label').innerText = fitLabels[currentFitIndex];
    showPlayerNotice(fitLabels[currentFitIndex]);
}

async function togglePiP() {
    if (!video) return;
    try {
        if (document.pictureInPictureElement) {
            await document.exitPictureInPicture();
        } else {
            await video.requestPictureInPicture();
        }
    } catch (e) {
        showPlayerNotice('ไม่รองรับโหมด Picture-in-Picture');
    }
}

function toggleTheaterMode() {
    const container = document.getElementById('main-player-container');
    if (container) container.classList.toggle('theater-expanded');
    showPlayerNotice('สลับขนาดหน้าจอโรงภาพยนตร์');
}

function applyLightsOffState(isOff, silent = false) {
    document.body.classList.toggle('lights-off', isOff);
    const btn = document.getElementById('btn-lights-off');
    const lbl = document.getElementById('lights-off-label');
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
    if (point === 'A') {
        loopA = cur;
        document.getElementById('btn-loop-a').innerText = `A: ${formatSeconds(loopA)}`;
        document.getElementById('btn-loop-a').classList.add('btn-primary');
        document.getElementById('btn-loop-clear').style.display = 'inline-flex';
        showPlayerNotice(`ตั้งจุดเริ่ม A ที่ ${formatSeconds(loopA)}`);
    } else if (point === 'B') {
        if (loopA === null) {
            loopA = Math.max(0, cur - 10);
            document.getElementById('btn-loop-a').innerText = `A: ${formatSeconds(loopA)}`;
            document.getElementById('btn-loop-a').classList.add('btn-primary');
        }
        if (cur <= loopA) {
            showPlayerNotice('จุด B ต้องอยู่หลังจุด A');
            return;
        }
        loopB = cur;
        document.getElementById('btn-loop-b').innerText = `B: ${formatSeconds(loopB)}`;
        document.getElementById('btn-loop-b').classList.add('btn-primary');
        document.getElementById('btn-loop-clear').style.display = 'inline-flex';
        showPlayerNotice(`เล่นวนซ้ำ ${formatSeconds(loopA)} - ${formatSeconds(loopB)}`);
    }
}

function clearLoop() {
    loopA = null;
    loopB = null;
    const btnA = document.getElementById('btn-loop-a');
    const btnB = document.getElementById('btn-loop-b');
    if (btnA) {
        btnA.innerText = 'จุด A';
        btnA.classList.remove('btn-primary');
    }
    if (btnB) {
        btnB.innerText = 'จุด B';
        btnB.classList.remove('btn-primary');
    }
    const btnClear = document.getElementById('btn-loop-clear');
    if (btnClear) btnClear.style.display = 'none';
    showPlayerNotice('ยกเลิกการเล่นวนซ้ำแล้ว');
}

// ==================== SCENE MARKERS ====================

function renderMarkers(markers) {
    const container = document.getElementById('markers-list');
    if (!container) return;
    if (!markers || markers.length === 0) {
        container.innerHTML = `<span style="font-size:12px; color:var(--text-muted);">กด "ปักหมุดฉากนี้" เพื่อบันทึกนาทีสำคัญ</span>`;
        return;
    }

    container.innerHTML = markers.map(m => `
        <div class="marker-chip" onclick="seekToExact(${m.time_sec})">
            <span style="font-family:'JetBrains Mono',monospace; font-weight:600; color:var(--accent);">${formatSeconds(m.time_sec)}</span>
            <span>${escapeHtml(m.label)}</span>
            <span class="del-marker" title="ลบหมุดนี้" onclick="deleteMarker(event, ${m.id})">✕</span>
        </div>
    `).join('');
}

async function addSceneMarker() {
    if (!video || !movieId) return;
    const t = Math.floor(getEffectiveCurrentTime());
    const label = `ฉาก ${formatSeconds(t)}`;
    try {
        const res = await fetch(`/api/markers/${movieId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ time_sec: t, label })
        });
        const data = await res.json();
        if (data.markers) {
            renderMarkers(data.markers);
            showPlayerNotice(`ปักหมุดที่ ${formatSeconds(t)} แล้ว`);
        }
    } catch (e) {}
}

async function deleteMarker(e, markerId) {
    e.stopPropagation();
    try {
        const res = await fetch(`/api/markers/${movieId}?marker_id=${markerId}`, { method: 'DELETE' });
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
        const res = await fetch(`/api/movie/${movieId}/capture-poster`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timestamp_sec: ts })
        });
        const data = await res.json();
        if (data.success) {
            video.poster = `/poster/${movieId}?t=${Date.now()}`;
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
    const targetId = id || movieId;
    const btn = document.getElementById('fav-btn-player');
    try {
        const res = await fetch('/api/favorite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: targetId })
        });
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
    const targetId = id || movieId;
    const btn = document.getElementById('save-btn-player');
    const lbl = document.getElementById('save-btn-label');
    const ytBtn = document.getElementById('yt-btn-bookmark');

    try {
        const res = await fetch('/api/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: targetId })
        });
        const data = await res.json();

        if (btn) {
            btn.classList.toggle('btn-primary', data.is_saved);
            const svg = btn.querySelector('svg');
            if (svg) svg.setAttribute('fill', data.is_saved ? 'currentColor' : 'none');
        }
        if (lbl) lbl.innerText = data.is_saved ? 'บันทึกแล้ว' : 'ไว้ดูทีหลัง';

        if (ytBtn) {
            ytBtn.classList.toggle('active', data.is_saved);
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

function setupKeyboardShortcuts() {
    window.addEventListener('keydown', (e) => {
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;

        switch (e.code) {
            case 'Escape':
                if (document.body.classList.contains('lights-off')) {
                    toggleLightsOff(false);
                }
                break;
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
            case 'ArrowUp':
                e.preventDefault();
                setPlayerVolume(Math.min(1, (video.volume || 0) + 0.1));
                const sliderUp = document.getElementById('yt-volume-slider');
                if (sliderUp) sliderUp.value = video.volume;
                showPlayerNotice(`🔊 ระดับเสียง ${Math.round(video.volume * 100)}%`);
                break;
            case 'ArrowDown':
                e.preventDefault();
                setPlayerVolume(Math.max(0, (video.volume || 0) - 0.1));
                const sliderDown = document.getElementById('yt-volume-slider');
                if (sliderDown) sliderDown.value = video.volume;
                showPlayerNotice(`🔉 ระดับเสียง ${Math.round(video.volume * 100)}%`);
                break;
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
                if (e.shiftKey) { // '?' key
                    e.preventDefault();
                    toggleHotkeysModal();
                }
                break;
            case 'Period':
                if (e.shiftKey) { // '>' key
                    e.preventDefault();
                    if (video) {
                        video.playbackRate = Math.min(2.5, Math.round((video.playbackRate + 0.25) * 100) / 100);
                        showPlayerNotice(`⚡ ความเร็ว ${video.playbackRate}x`);
                        updateProDeckSummary();
                    }
                }
                break;
            case 'Comma':
                if (e.shiftKey) { // '<' key
                    e.preventDefault();
                    if (video) {
                        video.playbackRate = Math.max(0.25, Math.round((video.playbackRate - 0.25) * 100) / 100);
                        showPlayerNotice(`⚡ ความเร็ว ${video.playbackRate}x`);
                        updateProDeckSummary();
                    }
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
                const pct = parseInt(e.code.replace('Digit', '')) / 10;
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
    const ccBtn = document.getElementById('yt-btn-cc');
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
    // Snapshot cues array before mutating startTime/endTime so live TextTrackCueList re-sorting doesn't skip/double-shift
    const cuesSnapshot = Array.from(track.cues);
    for (let i = 0; i < cuesSnapshot.length; i++) {
        const cue = cuesSnapshot[i];
        cue.startTime = Math.max(0, cue.startTime + delta);
        cue.endTime = Math.max(cue.startTime + 0.2, cue.endTime + delta);
    }
    subtitleOffsetSec = Math.round((subtitleOffsetSec + delta) * 10) / 10;
    const badge = document.getElementById('sub-offset-badge');
    if (badge) {
        badge.innerText = `${subtitleOffsetSec > 0 ? '+' : ''}${subtitleOffsetSec.toFixed(1)}s`;
    }
    showPlayerNotice(`จูนเวลาซับไตเติล: ${subtitleOffsetSec > 0 ? '+' : ''}${subtitleOffsetSec.toFixed(1)} วินาที`);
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
    const overlay = document.getElementById('autoplay-countdown-overlay');
    if (overlay) overlay.style.display = 'none';
}

function triggerAutoPlayNextCountdown() {
    if (localStorage.getItem('player_autoplay_next') !== 'true') return;
    const list = (relatedDataCache[currentRelatedTab] && relatedDataCache[currentRelatedTab].length > 0)
        ? relatedDataCache[currentRelatedTab]
        : (relatedDataCache.all || []);
    const nextMovie = list.find(m => String(m.id) !== String(movieId));
    if (!nextMovie) return;

    const overlay = document.getElementById('autoplay-countdown-overlay');
    const secEl = document.getElementById('autoplay-countdown-sec');
    const titleEl = document.getElementById('autoplay-next-title');
    const playNowBtn = document.getElementById('autoplay-play-now-btn');
    if (!overlay || !secEl || !titleEl) return;

    const nextUrl = `/player/${nextMovie.id}`;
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
                { src: `/poster/${movieId}`, sizes: '512x512', type: 'image/jpeg' }
            ]
        });
        navigator.mediaSession.setActionHandler('play', () => video.play().catch(() => {}));
        navigator.mediaSession.setActionHandler('pause', () => video.pause());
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
    try {
        const res = await fetch(`/api/movie/${movieId}`);
        const data = await res.json();
        if (data.movie && data.movie.duration_sec > 0 && video) {
            video.dataset.duration = data.movie.duration_sec;
            const timeDur = document.getElementById('yt-duration');
            if (timeDur) timeDur.innerText = formatSeconds(getEffectiveDuration());
        }
        renderMarkers(data.markers || []);
        if (data.variants) {
            renderVariants(data.variants);
        }

        // Cache related pools
        relatedDataCache.actress = data.actress_movies || [];
        relatedDataCache.collection = data.collection_movies || [];
        relatedDataCache.all = data.related || [];

        // Setup Actress Profile Banner
        const showcaseCard = document.getElementById('actress-showcase-card');
        const actressInfo = data.actress_info;
        const movieActress = data.movie ? data.movie.actress : '';

        if (showcaseCard && actressInfo && movieActress && movieActress !== 'Unknown Actress') {
            showcaseCard.style.display = 'flex';
            const nameEl = document.getElementById('actress-name-title');
            const badgeEl = document.getElementById('actress-stat-badge');
            const linkEl = document.getElementById('actress-all-link');
            const avatarEl = document.getElementById('actress-avatar');
            const tabLabel = document.getElementById('tab-label-actress');

            if (nameEl) nameEl.innerText = actressInfo.name;
            if (badgeEl) badgeEl.innerText = `${actressInfo.movie_count} เรื่องในคลัง (${actressInfo.total_size_fmt})`;
            if (linkEl) linkEl.href = `/?actress=${encodeURIComponent(actressInfo.name)}`;
            if (avatarEl) avatarEl.src = `/poster/${movieId}`;
            if (tabLabel) tabLabel.innerText = `${actressInfo.name} (${relatedDataCache.actress.length})`;
        } else if (showcaseCard) {
            showcaseCard.style.display = 'none';
        }

        // Render initial tab
        if (relatedDataCache.actress.length > 0) {
            switchRelatedTab('actress');
        } else if (relatedDataCache.collection.length > 0) {
            switchRelatedTab('collection');
        } else {
            switchRelatedTab('all');
        }
    } catch (e) {
        console.error("Error loading movie details & related:", e);
    }
}

function switchRelatedTab(tab) {
    currentRelatedTab = tab;
    document.querySelectorAll('.related-tab-btn').forEach(btn => btn.classList.remove('active'));
    const activeBtn = document.getElementById(`tab-btn-${tab}`);
    if (activeBtn) activeBtn.classList.add('active');

    const relatedGrid = document.getElementById('related-grid');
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

    relatedGrid.innerHTML = list.map(m => `
        <article class="related-card-item">
            <a href="/player/${m.id}" class="related-card-thumb">
                <img src="/poster/${m.id}" loading="lazy" class="related-card-img" alt="${escapeHtml(m.title)}">
                ${m.code ? `<span class="tag tag-code" style="position:absolute; top:4px; left:4px; font-size:9.5px; padding:1px 4px;">${escapeHtml(m.code)}</span>` : ''}
                ${m.has_sub_thai ? `<span class="tag tag-sub" style="position:absolute; bottom:4px; right:4px; font-size:9px; padding:1px 4px;">ซับไทย</span>` : ''}
            </a>
            <div class="related-card-details">
                <div>
                    <a href="/?actress=${encodeURIComponent(m.actress)}" class="related-card-actress">${escapeHtml(m.actress)}</a>
                    <a href="/player/${m.id}" class="related-card-title">${escapeHtml(m.title)}</a>
                </div>
                <div class="related-card-sub">
                    <span>${m.size_fmt || ''}</span>
                    <span>${(m.quality || '').replace(' FHD','').replace(' Ultra HD','')}</span>
                </div>
            </div>
        </article>
    `).join('');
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
    let el = document.getElementById('player-osd');
    if (!el) {
        el = document.createElement('div');
        el.id = 'player-osd';
        el.style.cssText = `
            position: absolute;
            top: 16px;
            left: 50%;
            transform: translateX(-50%);
            background: rgba(15, 17, 26, 0.88);
            color: #fff;
            border: 1px solid rgba(255, 255, 255, 0.14);
            padding: 6px 14px;
            border-radius: 6px;
            font-size: 12.5px;
            font-weight: 500;
            pointer-events: none;
            z-index: 40;
            backdrop-filter: blur(8px);
            transition: opacity 0.2s ease;
        `;
        const stage = document.getElementById('player-frame');
        if (stage) stage.appendChild(el);
    }
    el.innerText = msg;
    el.style.opacity = '1';
    clearTimeout(el.fadeTimeout);
    el.fadeTimeout = setTimeout(() => { el.style.opacity = '0'; }, 1400);
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/[&<>'"]/g, 
        tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
    );
}

// ==================== YOUTUBE-STYLE CUSTOM PLAYER & SCRUB PREVIEW ====================

let previewFrameCache = new Map();
let isScrubbing = false;
let scrubTargetSec = 0;
let controlsHideTimer = null;
let isFetchingPreviewFrame = false;
let pendingPreviewBucket = null;

function initYouTubePlayerControls() {
    const stage = document.getElementById('player-frame');
    const timeline = document.getElementById('yt-timeline-container');
    const controlsBar = stage ? stage.querySelector('.yt-controls-bar') : null;
    const iconPlay = document.getElementById('yt-icon-play');
    const iconPause = document.getElementById('yt-icon-pause');
    const timeCur = document.getElementById('yt-current-time');
    const timeDur = document.getElementById('yt-duration');
    const playedBar = document.getElementById('yt-progress-played');
    const bufferedBar = document.getElementById('yt-progress-buffered');

    if (!stage || !video) return;

    // Initial duration render if already in dataset
    const initDur = getEffectiveDuration();
    if (timeDur && initDur > 0) {
        timeDur.innerText = formatSeconds(initDur);
    }

    // Single click: play/pause (or reveal controls on touch), Double click: fullscreen
    // Mobile Touch: Double-tap left edge (-10s), Double-tap right edge (+10s), cumulative like YouTube
    let clickTimeout = null;
    let controlsWereHiddenOnTouch = false;
    let lastTouchEndMs = 0;
    let touchStartX = 0;
    let touchStartY = 0;
    let lastTapTime = 0;
    let lastTapZone = null; // 'left' | 'center' | 'right'
    let singleTapTimer = null;
    let dtAccumSec = 0;
    let dtActiveDir = null; // 'left' | 'right'
    let dtHideTimer = null;

    function triggerDoubleTapSeek(dir) {
        const step = dir === 'left' ? -10 : 10;
        if (dtActiveDir !== dir) {
            dtAccumSec = 0;
        }
        dtActiveDir = dir;
        dtAccumSec += step;
        seekRelative(step);

        const leftEl = document.getElementById('dt-seek-left');
        const rightEl = document.getElementById('dt-seek-right');
        const leftLbl = document.getElementById('dt-seek-left-label');
        const rightLbl = document.getElementById('dt-seek-right-label');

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
        if (e.touches && e.touches.length === 1) {
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
        }
    }, { passive: true });

    video.addEventListener('touchend', (e) => {
        if (!e.changedTouches || e.changedTouches.length !== 1) return;
        const t = e.changedTouches[0];
        if (Math.abs(t.clientX - touchStartX) > 16 || Math.abs(t.clientY - touchStartY) > 16) {
            return; // Ignore drags/swipes
        }
        lastTouchEndMs = Date.now();
        e.preventDefault(); // Prevent ghost click delay

        const rect = video.getBoundingClientRect();
        const relX = rect.width > 0 ? (t.clientX - rect.left) / rect.width : 0.5;
        const zone = relX <= 0.36 ? 'left' : (relX >= 0.64 ? 'right' : 'center');
        const now = Date.now();

        // If user is already in rapid double-tap seek streak on same side, keep seeking immediately!
        if (dtActiveDir && dtActiveDir === zone && (now - lastTapTime) <= 650) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
            lastTapTime = now;
            lastTapZone = zone;
            triggerDoubleTapSeek(zone);
            return;
        }

        if (lastTapZone === zone && (now - lastTapTime) <= 300) {
            // Double tap detected!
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

        // First tap: wait briefly to see if a second tap arrives
        lastTapTime = now;
        lastTapZone = zone;
        clearTimeout(singleTapTimer);
        singleTapTimer = setTimeout(() => {
            singleTapTimer = null;
            if (controlsWereHiddenOnTouch) {
                controlsWereHiddenOnTouch = false;
                resetControlsHideTimer();
            } else if (stage.classList.contains('hide-controls')) {
                resetControlsHideTimer();
            } else {
                togglePlayPause();
            }
        }, 260);
    }, { passive: false });

    video.addEventListener('click', () => {
        if (Date.now() - lastTouchEndMs < 450) return; // Handled by touch handler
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
    stage.addEventListener('touchstart', () => {
        controlsWereHiddenOnTouch = stage.classList.contains('hide-controls');
        resetControlsHideTimer();
    }, { passive: true });
    stage.addEventListener('mouseleave', () => {
        if (!video.paused && !video.ended && !isScrubbing) {
            stage.classList.add('hide-controls');
        }
    });

    const volSlider = document.getElementById('yt-volume-slider');
    if (volSlider) {
        volSlider.value = video.volume;
        updateVolumeIcon(video.volume, video.muted);
    }
}

function initYouTubeScrubPreview() {
    const timeline = document.getElementById('yt-timeline-container');
    const progressBar = document.getElementById('yt-progress-bar');
    const playedBar = document.getElementById('yt-progress-played');
    const hoverBar = document.getElementById('yt-progress-hover');
    const tooltip = document.getElementById('yt-preview-tooltip');
    const timeBadge = document.getElementById('yt-preview-time');
    const canvas = document.getElementById('yt-preview-canvas');
    const spinner = document.getElementById('yt-preview-spinner');
    const playerFrame = document.getElementById('player-frame');
    const timeCur = document.getElementById('yt-current-time');

    if (!timeline || !progressBar || !tooltip || !canvas || !video) return;

    const ctx = canvas.getContext('2d');

    // Draw initial poster onto preview canvas
    const posterImg = new Image();
    posterImg.crossOrigin = 'anonymous';
    posterImg.src = video.poster || `/poster/${movieId}`;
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

        const img = new Image();
        img.onload = () => {
            isFetchingPreviewFrame = false;
            if (spinner) spinner.style.display = 'none';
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
            if (pendingPreviewBucket !== null && pendingPreviewBucket !== bucket) {
                const nextBucket = pendingPreviewBucket;
                pendingPreviewBucket = null;
                requestPreviewFrame(nextBucket);
            }
        };
        img.src = `/api/preview-frame/${movieId}?t=${bucket}`;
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

    // Smooth Scrub Dragging (commits seek on release so NAS is not spammed during drag)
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
        if (isScrubbing) {
            handleScrubMove(e.clientX);
        }
    });

    window.addEventListener('mouseup', () => {
        if (isScrubbing) {
            handleScrubEnd();
        }
    });

    // Touch Support for Mobile / Tablet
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
        if (isScrubbing) {
            handleScrubEnd();
        }
    });
}

// ==================== PLAYER CONTROL ACTIONS ====================

function togglePlayPause() {
    if (!video) return;
    const overlay = document.getElementById('tap-to-play-overlay');
    if (video.paused || video.ended) {
        if (overlay) overlay.classList.add('hidden');
        video.play().catch(() => {});
        showPlayerNotice('▶ เล่น');
    } else {
        video.pause();
        showPlayerNotice('⏸ พัก');
    }
}

function toggleMute() {
    if (!video) return;
    video.muted = !video.muted;
    const volSlider = document.getElementById('yt-volume-slider');
    if (volSlider) volSlider.value = video.muted ? 0 : video.volume;
    updateVolumeIcon(video.volume, video.muted);
    showPlayerNotice(video.muted ? '🔇 ปิดเสียง' : `🔊 เสียง ${Math.round(video.volume * 100)}%`);
}

function setPlayerVolume(val) {
    if (!video) return;
    video.volume = Math.max(0, Math.min(1, parseFloat(val)));
    video.muted = (video.volume <= 0);
    updateVolumeIcon(video.volume, video.muted);
}

function updateVolumeIcon(vol, isMuted) {
    const iconVol = document.getElementById('yt-icon-volume');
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
    const stage = document.getElementById('player-frame');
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
    const body = document.getElementById('player-control-deck-body');
    const container = body ? body.closest('.player-deck-container') : null;
    const label = document.getElementById('deck-toggle-text');
    const chevron = document.getElementById('deck-toggle-chevron');

    if (forceState === true) {
        proDeckExpanded = true;
    } else if (forceState === false) {
        proDeckExpanded = false;
    } else {
        proDeckExpanded = !proDeckExpanded;
    }

    if (body) {
        body.style.display = proDeckExpanded ? 'flex' : 'none';
    }
    if (container) {
        container.classList.toggle('is-expanded', proDeckExpanded);
    }
    if (chevron) {
        chevron.style.transform = proDeckExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    }
    if (label) {
        label.innerText = proDeckExpanded ? 'ย่อเก็บ' : 'เปิดเครื่องมือ';
    }
}

function updateProDeckSummary() {
    const summaryEl = document.getElementById('deck-live-summary');
    if (!summaryEl) return;
    const speedEl = document.getElementById('speed-select');
    const boostEl = document.getElementById('boost-select');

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
    const container = document.getElementById('movie-variants-bar');
    const listEl = document.getElementById('variants-list');
    const countNum = document.getElementById('variants-count-num');
    if (!container || !listEl) return;

    if (!variants || variants.length <= 1) {
        container.style.display = 'none';
        return;
    }

    container.style.display = 'flex';
    if (countNum) countNum.innerText = variants.length;

    listEl.innerHTML = variants.map(v => {
        const isCurrent = (v.id === movieId || v.is_current);
        return `
            <button class="variant-pill-btn ${isCurrent ? 'active' : ''}" 
                    data-variant-id="${escapeHtml(v.id)}"
                    data-variant-part="${escapeHtml(v.part || '')}"
                    onclick="switchMovieVariant('${escapeHtml(v.id)}')">
                ${isCurrent ? '<span class="variant-pill-check">✓</span>' : ''}
                <span class="variant-pill-name">${escapeHtml(v.label)}</span>
            </button>
        `;
    }).join('');
}

function getActiveVariantsList() {
    if (currentVariantsList.length === 0) {
        document.querySelectorAll('.variant-pill-btn').forEach(p => {
            currentVariantsList.push({
                id: p.getAttribute('data-variant-id'),
                part: p.getAttribute('data-variant-part') || '',
                label: p.querySelector('.variant-pill-name') ? p.querySelector('.variant-pill-name').innerText : '',
                is_current: p.classList.contains('active')
            });
        });
    }
    return currentVariantsList;
}

async function switchMovieVariant(newMovieId) {
    if (!newMovieId || newMovieId === movieId) return;

    const list = getActiveVariantsList();
    const oldVariant = list.find(v => v.id === movieId);
    const newVariant = list.find(v => v.id === newMovieId);
    const isDifferentPart = (oldVariant && newVariant && oldVariant.part && newVariant.part && oldVariant.part !== newVariant.part);

    const currentTime = isDifferentPart ? 0 : (video ? (video.currentTime || 0) : 0);
    const wasPlaying = video ? !video.paused : false;

    movieId = newMovieId;
    if (activePreloadAbort) {
        try { activePreloadAbort.abort(); } catch (e) {}
    }
    preloadedBuckets.clear();
    preloadedTimeRanges = [];
    detectedFileSizeBytes = 0;
    lastPreloadOffset = -1;
    nextPreloadByte = -1;
    isPreloading = false;
    if (video) {
        video.dataset.movieId = newMovieId;
    }
    renderBufferedBar();
    window.history.replaceState({ movieId: newMovieId }, '', `/player/${newMovieId}`);

    // Update active pill styling immediately
    document.querySelectorAll('.variant-pill-btn').forEach(btn => {
        const isThis = btn.getAttribute('data-variant-id') === newMovieId;
        btn.classList.toggle('active', isThis);
        const check = btn.querySelector('.variant-pill-check');
        if (check) check.remove();
        if (isThis) {
            btn.insertAdjacentHTML('afterbegin', '<span class="variant-pill-check">✓</span>');
        }
    });

    try {
        const res = await fetch(`/api/movie/${newMovieId}`);
        const data = await res.json();
        if (data.movie) {
            const m = data.movie;
            document.title = `เล่น: ${m.code || ''} ${m.title || ''} - Japan AV Cinema`;
            const titleEl = document.querySelector('.player-movie-title');
            if (titleEl) titleEl.innerText = m.title;

            const dlLink = document.querySelector('a[href^="/download/"]');
            if (dlLink) dlLink.href = `/download/${newMovieId}`;

            if (video) {
                video.poster = `/poster/${newMovieId}`;
                video.dataset.extension = m.extension || '';
                video.dataset.duration = m.duration_sec || 0;
            }

            // Update Save & Favorite UI states for new movie
            const saveBtn = document.getElementById('save-btn-player');
            const saveLbl = document.getElementById('save-btn-label');
            const ytBookmark = document.getElementById('yt-btn-bookmark');
            const favBtn = document.getElementById('fav-btn-player');

            if (saveBtn) {
                saveBtn.classList.toggle('btn-primary', !!m.is_saved);
                const svg = saveBtn.querySelector('svg');
                if (svg) svg.setAttribute('fill', m.is_saved ? 'currentColor' : 'none');
            }
            if (saveLbl) saveLbl.innerText = m.is_saved ? 'บันทึกแล้ว' : 'ไว้ดูทีหลัง';
            if (ytBookmark) {
                ytBookmark.classList.toggle('active', !!m.is_saved);
                const ytSvg = ytBookmark.querySelector('svg');
                if (ytSvg) {
                    ytSvg.setAttribute('fill', m.is_saved ? '#f59e0b' : 'none');
                    ytSvg.style.color = m.is_saved ? '#f59e0b' : '';
                }
            }
            if (favBtn) {
                favBtn.classList.toggle('btn-primary', !!m.is_favorite);
                const favSvg = favBtn.querySelector('svg');
                if (favSvg) favSvg.setAttribute('fill', m.is_favorite ? 'currentColor' : 'none');
            }

            if (data.variants) {
                renderVariants(data.variants);
            }
        }
    } catch (e) {
        console.error("Error updating variant details:", e);
    }

    // Reset A-B loop & subtitle track/offset for new variant
    if (typeof clearLoop === 'function') clearLoop();
    subtitleOffsetSec = 0;
    const subOffsetBadge = document.getElementById('sub-offset-badge');
    if (subOffsetBadge) subOffsetBadge.innerText = '0.0s';
    const subTrackEl = document.getElementById('subtitle-track');
    if (subTrackEl) {
        subTrackEl.src = `/subtitle/${newMovieId}`;
    }

    // Switch video stream to new file, preserving playback position if same movie
    initVideoStream(currentTime, wasPlaying);
    initMediaSession();

    const targetLabel = newVariant ? (newVariant.short_label || newVariant.label) : 'ไฟล์ใหม่';
    showPlayerNotice(`สลับไฟล์เป็น: ${targetLabel}`);
}

// ==================== STAR RATING & PRIVATE NOTES ====================

async function setUserRating(movieId, ratingVal) {
    const starBox = document.getElementById('star-rating-widget');
    const label = document.getElementById('rating-label-text');
    const hint = document.getElementById('rating-status-hint');

    if (starBox) {
        starBox.querySelectorAll('.star-item').forEach(st => {
            const val = parseInt(st.dataset.value);
            st.classList.toggle('active', val <= ratingVal);
        });
    }
    if (label) label.innerText = `${ratingVal} / 5 ดาว`;
    if (hint) hint.innerText = 'กำลังบันทึกคะแนน...';

    try {
        const res = await fetch(`/api/movie/${movieId}/user-rating-note`, {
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

async function clearUserRating(movieId) {
    setUserRating(movieId, 0);
}

async function saveUserNote(movieId) {
    const noteEl = document.getElementById('user-private-notes');
    const hint = document.getElementById('rating-status-hint');
    if (!noteEl) return;
    const noteVal = noteEl.value.trim();

    if (hint) hint.innerText = 'กำลังบันทึกโน้ต...';
    try {
        const res = await fetch(`/api/movie/${movieId}/user-rating-note`, {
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
    const m = document.getElementById('hotkeys-modal');
    if (m) m.classList.add('is-active');
}

function closeHotkeysModal() {
    const m = document.getElementById('hotkeys-modal');
    if (m) m.classList.remove('is-active');
}

function closeHotkeysModalOnBackdrop(e) {
    if (e.target.id === 'hotkeys-modal') closeHotkeysModal();
}

function toggleHotkeysModal() {
    const m = document.getElementById('hotkeys-modal');
    if (m) {
        if (m.classList.contains('is-active')) closeHotkeysModal();
        else openHotkeysModal();
    }
}

// ==================== PLAYER PLAYLIST PICKER MODAL ====================

function openPlayerPlaylistModal(mId) {
    const m = document.getElementById('player-playlist-modal');
    if (m) {
        m.classList.add('is-active');
        loadPlayerPlaylists(mId || movieId);
    }
}

function closePlayerPlaylistModal() {
    const m = document.getElementById('player-playlist-modal');
    if (m) m.classList.remove('is-active');
}

function closePlayerPlaylistModalOnBackdrop(e) {
    if (e.target.id === 'player-playlist-modal') closePlayerPlaylistModal();
}

async function loadPlayerPlaylists(mId) {
    const container = document.getElementById('player-playlists-list');
    if (!container) return;
    container.innerHTML = '<div style="text-align:center; padding:20px;"><span class="spinner"></span></div>';

    try {
        const res = await fetch(`/api/movie/${mId}/playlists`);
        const data = await res.json();
        const playlists = data.playlists || [];

        if (playlists.length === 0) {
            container.innerHTML = '<div style="text-align:center; padding:16px; color:var(--text-muted); font-size:12.5px;">ยังไม่มีเพลย์ลิสต์ สามารถพิมพ์ชื่อด้านล่างเพื่อสร้างเพลย์ลิสต์แรกได้ทันที</div>';
            return;
        }

        container.innerHTML = playlists.map(p => `
            <div style="display:flex; align-items:center; justify-content:space-between; padding:8px 10px; border-bottom:1px solid var(--border-subtle); gap:10px;">
                <div style="min-width:0;">
                    <div style="font-weight:600; font-size:13px; color:#fff;">${escapeHtml(p.title)}</div>
                    <div style="font-size:11px; color:var(--text-muted);">${p.total_movies} เรื่อง</div>
                </div>
                <button class="btn btn-sm ${p.has_movie ? 'btn-primary' : ''}" onclick="toggleMovieInPlaylist('${p.id}', '${mId}', this)" style="font-size:11.5px; padding:3px 10px;">
                    ${p.has_movie ? '✓ อยู่ในนี้' : '+ เพิ่ม'}
                </button>
            </div>
        `).join('');
    } catch (e) {
        container.innerHTML = '<div style="color:var(--accent); text-align:center; padding:10px;">ไม่สามารถโหลดเพลย์ลิสต์ได้</div>';
    }
}

async function toggleMovieInPlaylist(pid, mId, btn) {
    btn.disabled = true;
    try {
        const res = await fetch(`/api/playlists/${pid}/toggle-movie`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: mId })
        });
        const data = await res.json();
        btn.disabled = false;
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
        btn.disabled = false;
    }
}

async function createNewPlaylistFromPlayer(mId) {
    const input = document.getElementById('new-playlist-title-input');
    if (!input || !input.value.trim()) {
        alert('กรุณากรอกชื่อเพลย์ลิสต์');
        return;
    }
    const title = input.value.trim();
    try {
        const res = await fetch('/api/playlists', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: title })
        });
        const data = await res.json();
        if (data.success && data.playlist) {
            input.value = '';
            // Auto add current movie into newly created playlist
            await fetch(`/api/playlists/${data.playlist.id}/toggle-movie`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ movie_id: mId })
            });
            showPlayerNotice(`สร้างและเพิ่มลง "${title}" แล้ว`);
            loadPlayerPlaylists(mId);
        }
    } catch (e) {
        alert('เกิดข้อผิดพลาดในการสร้างเพลย์ลิสต์');
    }
}

// ==================== MOBILE VERTICAL SWIPE (BRIGHTNESS / VOLUME) ====================
(function initMobileSwipeGestures() {
    const stage = document.getElementById('yt-player-container') || document.querySelector('.video-stage');
    const video = document.getElementById('main-player');
    const hud = document.getElementById('yt-swipe-hud');
    if (!stage || !video || !hud) return;

    let startX = 0;
    let startY = 0;
    let activeSide = null; // 'left' | 'right'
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
        if (!e.touches || e.touches.length !== 1) return;
        if (e.target && e.target.closest('.yt-controls-overlay')) return;
        const rect = stage.getBoundingClientRect();
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        const relX = startX - rect.left;
        activeSide = relX < rect.width * 0.45 ? 'left' : (relX > rect.width * 0.55 ? 'right' : null);
        startVal = activeSide === 'left' ? currentBrightness : (video.muted ? 0 : video.volume);
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
        if (!activeSide || !e.touches || e.touches.length !== 1) return;
        const dy = startY - e.touches[0].clientY;
        const dx = Math.abs(e.touches[0].clientX - startX);
        if (Math.abs(dy) < 14 || dx > Math.abs(dy)) return;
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
            const slider = document.getElementById('yt-volume-slider');
            if (slider) slider.value = newVol.toFixed(2);
            showHud(`🔊 เสียง ${Math.round(newVol * 100)}%`);
        }
    }, { passive: true });

    stage.addEventListener('touchend', () => {
        activeSide = null;
    }, { passive: true });
})();
