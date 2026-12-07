function createDefaultFilter() {
    return {
        search: '',
        actress: '',
        collection: '',
        studio: '',
        min_rating: 0,
        folder_path: '',
        quality: '',
        sub_thai: '',
        uncensored: '',
        favorites: '',
        saved: '',
        history: '',
        playlist: '',
        sort: 'newest',
        page: 1,
        per_page: 25
    };
}

let currentFilter = createDefaultFilter();
let searchTimeout = null;
let actressSearchTimeout = null;
let movieFetchAbortController = null;
let folderFetchAbortController = null;
let actressHubAbortController = null;
let cmdPaletteAbortController = null;
let cmdPaletteDebounceTimer = null;
let cmdPaletteActiveIndex = -1;
let selectedProfileAvatarColor = '#e11d48';
let currentMoviesCache = [];
let currentParentFolderPath = null;
let foldersExpanded = false;
let currentFolderSort = 'newest';
let nasStatusTimer = null;
let scanPollerTimer = null;
let nasCheckInFlight = false;
let scanPollInFlight = false;

const RESCAN_BTN_IDLE_HTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M21 2v6h-6"/><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M3 22v-6h6"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/>
    </svg>
    <span>สแกน</span>
`;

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

    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('actress')) {
        currentFilter.actress = urlParams.get('actress');
        updateActiveActressBadge(currentFilter.actress);
    }
    if (urlParams.get('folder')) {
        currentFilter.folder_path = urlParams.get('folder');
        toggleFolderGridVisibility(true);
    }
    if (window.location.hash === '#folder-browser-section') {
        toggleFolderGridVisibility(true);
    }

    const initFilter = urlParams.get('filter');
    if (initFilter) {
        applyFilterFlags(initFilter);
        document.querySelectorAll('.filter-btn').forEach((t) => {
            t.classList.toggle('active', t.dataset.filter === initFilter);
        });
    }

    checkNasStatus();
    loadStats();
    loadContinueWatching();
    loadRecommendations();
    loadCollections();
    loadActresses();
    loadFolderExplorer(currentFilter.folder_path);
    loadMovies();
    setupEventListeners();
    initScrollTopButton();
    setupScanStatusPoller();

    nasStatusTimer = setInterval(() => {
        if (!document.hidden) checkNasStatus();
    }, 30000);

    window.addEventListener('pagehide', () => {
        if (nasStatusTimer) clearInterval(nasStatusTimer);
        if (scanPollerTimer) clearInterval(scanPollerTimer);
        if (cmdPaletteDebounceTimer) clearTimeout(cmdPaletteDebounceTimer);
        if (movieFetchAbortController) movieFetchAbortController.abort();
        if (folderFetchAbortController) folderFetchAbortController.abort();
        if (actressHubAbortController) actressHubAbortController.abort();
        if (cmdPaletteAbortController) cmdPaletteAbortController.abort();
    });
});

async function checkNasStatus() {
    const dot = $id('nas-status-dot');
    const text = $id('nas-status-text');
    const pill = $id('nas-pill');
    if (!dot || !text || nasCheckInFlight) return;
    nasCheckInFlight = true;

    try {
        const res = await fetch('/api/nas-status');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.status === 'online') {
            dot.className = 'status-indicator';
            text.innerText = `${data.ping_ms ?? 0}ms`;
            if (pill) {
                pill.title = `Synology NAS Connected (${data.synology_url || ''}) | Path: ${data.media_path || ''}`;
            }
        } else {
            dot.className = 'status-indicator offline';
            text.innerText = 'OFFLINE';
        }
    } catch (e) {
        dot.className = 'status-indicator offline';
        text.innerText = 'ERR';
    } finally {
        nasCheckInFlight = false;
    }
}

async function loadStats() {
    try {
        const res = await fetch('/api/stats');
        if (!res.ok) return;
        const data = await res.json();
        setText('stat-total-movies', (data.total_movies || 0).toLocaleString());
        setText('stat-total-storage', data.total_gb > 1000 ? `${data.total_tb} TB` : `${data.total_gb || 0} GB`);
        setText('stat-actresses', (data.total_actresses || 0).toLocaleString());
        setText('stat-subthai', (data.total_sub_thai || 0).toLocaleString());
        setText('stat-uncensored', (data.total_uncensored || 0).toLocaleString());
        setText('stat-saved', (data.total_saved || 0).toLocaleString());

        const badgeSaved = $id('filter-saved-count');
        if (badgeSaved) {
            const savedCount = data.total_saved || 0;
            badgeSaved.innerText = savedCount;
            badgeSaved.style.display = savedCount > 0 ? 'inline-block' : 'none';
        }
    } catch (e) {
        console.error('Failed to load stats:', e);
    }
}

async function loadCollections() {
    const sel = $id('collection-select');
    if (!sel) return;
    try {
        const res = await fetch('/api/collections');
        if (!res.ok) return;
        const data = await res.json();
        let html = '<option value="">ทุกหมวดหมู่ (All Sets)</option>';
        (data.collections || []).forEach((c) => {
            html += `<option value="${escapeHtml(c.collection)}">${escapeHtml(c.collection)} (${Number(c.count) || 0})</option>`;
        });
        sel.innerHTML = html;

        const studioSel = $id('studio-select');
        if (studioSel) {
            let sHtml = '<option value="">ทุกค่ายหนัง (All Studios)</option>';
            (data.studios || []).forEach((s) => {
                sHtml += `<option value="${escapeHtml(s.studio)}">${escapeHtml(s.studio)} (${Number(s.count) || 0})</option>`;
            });
            studioSel.innerHTML = sHtml;
        }
    } catch (e) {}
}

async function loadActresses() {
    const container = $id('actress-list');
    if (!container) return;
    try {
        const res = await fetch('/api/actresses');
        if (!res.ok) return;
        const data = await res.json();
        if (!data.actresses || data.actresses.length === 0) {
            container.innerHTML = '';
            return;
        }

        let html = `
            <div class="actress-pill ${currentFilter.actress === '' ? 'active' : ''}" onclick="filterByActress('')">
                <span class="actress-pill-name" style="padding-left:6px;">ทั้งหมด</span>
            </div>
        `;

        data.actresses.forEach((a) => {
            const active = currentFilter.actress === a.actress ? 'active' : '';
            const count = a.movie_count ?? a.count ?? 0;
            html += `
                <div class="actress-pill ${active}" onclick="filterByActress('${escapeJs(a.actress)}')">
                    <img class="actress-thumb" src="/poster/${encodeURIComponent(a.sample_movie_id || '')}" loading="lazy" decoding="async" alt="${escapeHtml(a.actress)}">
                    <span class="actress-pill-name">${escapeHtml(a.actress)}</span>
                    <span class="actress-pill-count">${Number(count) || 0}</span>
                </div>
            `;
        });
        container.innerHTML = html;
    } catch (e) {
        console.error('Failed to load actresses:', e);
    }
}

function updateActiveActressBadge(actressName) {
    const badge = $id('active-actress-badge');
    const txt = $id('active-actress-text');
    if (!badge || !txt) return;
    if (actressName) {
        badge.style.display = 'inline-flex';
        txt.innerText = actressName;
        badge.title = `นางเอก: ${actressName}`;
    } else {
        badge.style.display = 'none';
    }
}

function filterByActress(actressName) {
    currentFilter.actress = actressName || '';
    currentFilter.page = 1;
    updateActiveActressBadge(currentFilter.actress);
    loadActresses();
    loadMovies();
}

// ==================== NAS FOLDER EXPLORER ====================

async function loadFolderExplorer(path = '') {
    const grid = $id('folders-grid');
    const crumbsEl = $id('folder-breadcrumbs');
    const upBtn = $id('btn-folder-up');
    const summaryEl = $id('folder-summary-stat');
    const activeBadge = $id('active-folder-badge');
    const activeText = $id('active-folder-text');

    if (!grid) return;

    if (activeBadge && activeText) {
        if (path) {
            activeBadge.style.display = 'inline-flex';
            activeText.innerText = path.split('/').pop() || path;
            activeBadge.title = `โฟลเดอร์: ${path}`;
        } else {
            activeBadge.style.display = 'none';
        }
    }

    if (folderFetchAbortController) folderFetchAbortController.abort();
    const controller = new AbortController();
    folderFetchAbortController = controller;

    try {
        const res = await fetch(
            `/api/folders?path=${encodeURIComponent(path)}&sort=${encodeURIComponent(currentFolderSort)}`,
            { signal: controller.signal }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (controller.signal.aborted) return;

        currentParentFolderPath = data.parent_path;

        if (upBtn) {
            upBtn.style.display = data.current_path ? 'inline-flex' : 'none';
        }

        if (crumbsEl && Array.isArray(data.breadcrumbs)) {
            crumbsEl.innerHTML = data.breadcrumbs.map((b, idx) => {
                const isLast = idx === data.breadcrumbs.length - 1;
                const sep = idx > 0 ? '<span class="crumb-sep">›</span>' : '';
                return `
                    ${sep}
                    <button type="button" class="crumb-item ${isLast ? 'active' : ''}" onclick="selectFolder('${escapeJs(b.path)}')" title="${escapeHtml(b.name)}">
                        <span>${escapeHtml(b.name)}</span>
                    </button>
                `;
            }).join('');
        }

        const subfolders = data.subfolders || [];
        if (summaryEl) {
            const totalInTree = Number(data.total_movies_in_tree || 0).toLocaleString();
            summaryEl.innerText = `${subfolders.length} โฟลเดอร์ย่อย • รวม ${totalInTree} เรื่อง (${data.total_size_fmt || '0 B'})`;
        }

        const jumpSelect = $id('folder-jump-select');
        if (jumpSelect) {
            let opts = '<option value="">-- ไปยังโฟลเดอร์... --</option>';
            subfolders.forEach((sf) => {
                const isSel = sf.path === path ? 'selected' : '';
                opts += `<option value="${escapeHtml(sf.path)}" ${isSel}>📁 ${escapeHtml(sf.name)} (${Number(sf.movie_count) || 0} เรื่อง)</option>`;
            });
            jumpSelect.innerHTML = opts;
        }

        if (subfolders.length === 0) {
            const leafName = (data.current_path || '').split('/').pop() || 'Root';
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; padding: 14px 16px; background: var(--bg-body); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; color: var(--text-secondary); font-size: 13px;">
                    <span>โฟลเดอร์ <strong>${escapeHtml(leafName)}</strong> เป็นโฟลเดอร์ระดับสุดท้าย (แสดงรายการหนังทั้ง ${Number(data.total_movies_in_tree || 0)} เรื่องด้านล่าง)</span>
                    <button type="button" class="btn btn-sm" onclick="navigateFolderUp()">ย้อนกลับโฟลเดอร์ก่อนหน้า</button>
                </div>
            `;
            return;
        }

        grid.innerHTML = subfolders.map((f) => renderFolderCard(f)).join('');
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        console.error('Failed to load folders:', e);
    }
}

function renderFolderCard(f) {
    const samples = f.sample_ids || [];
    let previewHtml = '';

    if (samples.length >= 4) {
        previewHtml = `
            <div class="folder-collage-4">
                ${samples.slice(0, 4).map((sid) => `<img src="/poster/${encodeURIComponent(sid)}" loading="lazy" decoding="async" alt="">`).join('')}
            </div>
        `;
    } else if (samples.length >= 2) {
        previewHtml = `
            <div class="folder-collage-2">
                ${samples.slice(0, 2).map((sid) => `<img src="/poster/${encodeURIComponent(sid)}" loading="lazy" decoding="async" alt="">`).join('')}
            </div>
        `;
    } else if (samples.length === 1) {
        previewHtml = `<img class="folder-single-img" src="/poster/${encodeURIComponent(samples[0])}" loading="lazy" decoding="async" alt="">`;
    } else {
        previewHtml = '<div style="width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:var(--text-muted);">Folder</div>';
    }

    const folderIconSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';
    const subDirBadge = f.subfolder_count > 0
        ? `<span class="folder-type-pill">${folderIconSvg} ${Number(f.subfolder_count)} โฟลเดอร์</span>`
        : `<span class="folder-type-pill">${folderIconSvg} Folder</span>`;

    const overlayHtml = f.single_movie
        ? `
            <div class="folder-quick-play">
                <a href="/player/${encodeURIComponent(f.single_movie.id)}" class="btn btn-sm btn-primary" onclick="event.stopPropagation();">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
                    <span>เล่นทันที</span>
                </a>
                <button type="button" class="btn btn-sm" onclick="event.stopPropagation(); selectFolder('${escapeJs(f.path)}')">เปิดโฟลเดอร์</button>
            </div>
        `
        : `
            <div class="folder-quick-play">
                <span class="btn btn-sm btn-primary">เปิดโฟลเดอร์ (${Number(f.movie_count) || 0} เรื่อง)</span>
            </div>
        `;

    const extraBadges = [];
    if (f.has_sub_thai_count > 0) extraBadges.push(`<span style="color:var(--info);">ซับไทย ${Number(f.has_sub_thai_count)}</span>`);
    if (f.uncensored_count > 0) extraBadges.push(`<span style="color:var(--accent);">ไร้เซ็น ${Number(f.uncensored_count)}</span>`);
    const dateLabel = f.latest_date ? String(f.latest_date).slice(0, 10) : '';

    return `
        <div class="folder-card" onclick="selectFolder('${escapeJs(f.path)}')" title="${escapeHtml(f.name)} (อัปเดตล่าสุด: ${escapeHtml(f.latest_date || '-')})">
            <div class="folder-preview">
                ${previewHtml}
                <div class="folder-preview-badges">
                    ${subDirBadge}
                    <span class="folder-count-pill">${Number(f.movie_count) || 0} เรื่อง</span>
                </div>
                ${overlayHtml}
            </div>
            <div class="folder-body">
                <div class="folder-name">${escapeHtml(f.name)}</div>
                <div class="folder-meta">
                    <span>${escapeHtml(f.size_fmt || '')}${dateLabel ? ` • ${escapeHtml(dateLabel)}` : ''}</span>
                    <div style="display:flex; gap:6px; font-weight:500;">
                        ${extraBadges.join(' • ')}
                    </div>
                </div>
            </div>
        </div>
    `;
}

function changeFolderSort(sortVal) {
    currentFolderSort = sortVal || 'newest';
    loadFolderExplorer(currentFilter.folder_path);
}

function selectFolder(path) {
    currentFilter.folder_path = path || '';
    currentFilter.page = 1;
    toggleFolderGridVisibility(true);
    loadFolderExplorer(currentFilter.folder_path);
    loadMovies();
}

function navigateFolderUp() {
    if (currentParentFolderPath !== null && currentParentFolderPath !== undefined) {
        selectFolder(currentParentFolderPath);
    } else {
        selectFolder('');
    }
}

function toggleFolderGridVisibility(forceState = null) {
    const wrapper = $id('folders-grid-wrapper');
    const panel = $id('folder-browser-section');
    const label = $id('toggle-folders-label');
    const icon = $id('folder-toggle-icon');
    const headChevron = $id('folder-chevron-head');

    if (forceState === true) foldersExpanded = true;
    else if (forceState === false) foldersExpanded = false;
    else foldersExpanded = !foldersExpanded;

    if (wrapper) wrapper.style.display = foldersExpanded ? 'block' : 'none';
    if (panel) panel.classList.toggle('is-expanded', foldersExpanded);
    if (icon) icon.style.transform = foldersExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    if (headChevron) headChevron.style.transform = foldersExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    if (label) label.innerText = foldersExpanded ? 'ย่อเก็บโฟลเดอร์' : 'เปิดดูโฟลเดอร์';
}

function scrollToFolderSection(btn) {
    document.querySelectorAll('.mob-nav-item').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    toggleFolderGridVisibility(true);
    const el = $id('folder-browser-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
}

// ==================== MOVIES CATALOG ====================

function renderMovieSkeletons(count = 10) {
    let html = '';
    for (let i = 0; i < count; i++) {
        html += `
            <div class="skeleton-card" aria-hidden="true">
                <div class="skeleton-thumb"></div>
                <div class="skeleton-body">
                    <div class="skeleton-line short"></div>
                    <div class="skeleton-line title"></div>
                    <div class="skeleton-line medium"></div>
                </div>
            </div>
        `;
    }
    return html;
}

async function loadMovies(isRetry = false) {
    if (movieFetchAbortController) {
        movieFetchAbortController.abort();
    }
    const controller = new AbortController();
    movieFetchAbortController = controller;

    const grid = $id('movies-grid');
    const loadingState = $id('loading-indicator');
    const paginationEl = $id('pagination-container');
    if (!grid) return;

    if (loadingState) loadingState.style.display = 'none';
    const skelCount = window.innerWidth <= 640 ? 6 : 10;
    grid.innerHTML = renderMovieSkeletons(skelCount);

    const params = new URLSearchParams();
    if (currentFilter.search) params.set('search', currentFilter.search);
    if (currentFilter.actress) params.set('actress', currentFilter.actress);
    if (currentFilter.collection) params.set('collection', currentFilter.collection);
    if (currentFilter.studio) params.set('studio', currentFilter.studio);
    if (currentFilter.min_rating > 0) params.set('min_rating', currentFilter.min_rating);
    if (currentFilter.folder_path) params.set('folder_path', currentFilter.folder_path);
    if (currentFilter.quality) params.set('quality', currentFilter.quality);
    if (currentFilter.sub_thai) params.set('sub_thai', currentFilter.sub_thai);
    if (currentFilter.uncensored) params.set('uncensored', currentFilter.uncensored);
    if (currentFilter.favorites) params.set('favorites', currentFilter.favorites);
    if (currentFilter.saved) params.set('saved', currentFilter.saved);
    if (currentFilter.history) params.set('history', currentFilter.history);
    if (currentFilter.playlist) params.set('playlist', currentFilter.playlist);
    params.set('sort', currentFilter.sort);
    params.set('page', currentFilter.page);
    params.set('per_page', currentFilter.per_page);

    try {
        const res = await fetch(`/api/movies?${params.toString()}`, { signal: controller.signal });
        if (res.status === 401) {
            window.location.href = `/pin?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
            return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (controller.signal.aborted) return;

        if (data.pin_required) {
            window.location.href = `/pin?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
            return;
        }
        if (loadingState) loadingState.style.display = 'none';
        currentMoviesCache = data.movies || [];

        if (!isRetry && currentMoviesCache.length === 0 && currentFilter.page > 1 && data.total_pages > 0 && currentFilter.page > data.total_pages) {
            currentFilter.page = data.total_pages;
            return loadMovies(true);
        }

        if (currentMoviesCache.length === 0) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 64px 20px; background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius-md);">
                    <div style="font-size: 15px; font-weight: 600; margin-bottom: 6px;">ไม่พบรายการที่ตรงกับตัวกรอง</div>
                    <div style="color: var(--text-muted); font-size: 13px; margin-bottom: 16px;">ลองเปลี่ยนโฟลเดอร์ คำค้นหา หรือล้างตัวกรองเพื่อดูรายการทั้งหมด</div>
                    <button type="button" class="btn btn-primary" onclick="resetFilters()">แสดงรายการทั้งหมด</button>
                </div>
            `;
            if (paginationEl) paginationEl.innerHTML = '';
            return;
        }

        const heroEl = $id('hero-banner');
        if (heroEl && !heroEl.dataset.loaded && currentMoviesCache.length > 0) {
            renderHero(currentMoviesCache[0]);
            heroEl.dataset.loaded = 'true';
        }

        grid.innerHTML = currentMoviesCache.map((m) => renderMovieCard(m)).join('');
        renderPagination(data.page, data.total_pages, data.total);
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        if (loadingState) loadingState.style.display = 'none';
        grid.innerHTML = `<div style="grid-column: 1 / -1; color: var(--accent); text-align: center; padding: 40px;">ไม่สามารถดึงรายการได้: ${escapeHtml(e.message)}</div>`;
    }
}

function renderMovieCard(m) {
    const safeIdUrl = encodeURIComponent(m.id);
    const safeIdJs = escapeJs(m.id);
    const codeTag = m.code ? `<span class="tag tag-code">${escapeHtml(m.code)}</span>` : '';
    const subTag = m.has_sub_thai ? '<span class="tag tag-sub">SUB TH</span>' : '';
    const uncenTag = m.is_uncensored ? '<span class="tag tag-uncen">UNCEN</span>' : '';
    const qualShort = (m.quality || '').replace(' Ultra HD', '').replace(' FHD', '').replace(' HD', '');
    const qualTag = qualShort ? `<span class="tag tag-quality">${escapeHtml(qualShort)}</span>` : '';
    const isFav = m.is_favorite ? 'active' : '';
    const favFill = m.is_favorite ? 'currentColor' : 'none';
    const isSaved = m.is_saved ? 'active' : '';
    const saveFill = m.is_saved ? '#f59e0b' : 'none';
    const saveColor = m.is_saved ? 'color:#f59e0b;' : '';
    const progressPct = Math.min(100, Math.max(0, Number(m.watch_percent) || 0));
    const progressBar = progressPct > 1
        ? `<div class="watch-progress-bar"><div class="watch-progress-fill" style="width:${progressPct}%"></div></div>`
        : '';

    const shortDate = m.file_date ? String(m.file_date).slice(0, 10) : '';
    const nowSec = Date.now() / 1000;
    const isNew = Boolean(m.file_mtime && (nowSec - m.file_mtime <= 14 * 86400));
    const newBadge = isNew ? '<span class="tag" style="background:rgba(16,185,129,0.9); color:#fff;">NEW</span>' : '';
    const versionCount = Number(m.version_count) || 0;
    const versionBadge = versionCount > 1
        ? `<span class="tag tag-versions" title="เรื่องนี้มี ${versionCount} ไฟล์/เวอร์ชันให้เลือก"><svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="vertical-align:-1px;"><rect x="2" y="2" width="20" height="8" rx="2" ry="2"></rect><rect x="2" y="14" width="20" height="8" rx="2" ry="2"></rect></svg>${versionCount} ไฟล์</span>`
        : '';
    const extLabel = escapeHtml((m.extension || '').replace('.', '').toUpperCase());

    return `
        <article class="movie-card">
            <a href="/player/${safeIdUrl}" class="card-media">
                <img class="card-poster" src="/poster/${safeIdUrl}" loading="lazy" decoding="async" alt="${escapeHtml(m.title)}">
                <div class="card-badges-top">
                    <div class="badge-row">
                        ${newBadge}
                        ${codeTag}
                        ${subTag}
                        ${uncenTag}
                    </div>
                    <div style="display:flex; align-items:center; gap:4px;">
                        ${versionBadge}
                        ${qualTag}
                    </div>
                </div>
                <div class="card-overlay">
                    <div class="play-trigger">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
                    </div>
                </div>
                ${progressBar}
            </a>

            <div class="card-body">
                <div class="card-subline">
                    <a href="javascript:void(0)" class="card-actress-link" onclick="filterByActress('${escapeJs(m.actress)}')">${escapeHtml(m.actress)}</a>
                    <span>${escapeHtml(m.collection)}</span>
                </div>
                <a href="/player/${safeIdUrl}" class="card-title-link" title="${escapeHtml(m.title)}">${escapeHtml(m.title)}</a>

                <div class="card-footer">
                    <span title="วันที่ไฟล์บน NAS: ${escapeHtml(m.file_date || '-')}">${escapeHtml(m.size_fmt || '')} • ${extLabel}${shortDate ? ` • ${escapeHtml(shortDate)}` : ''}</span>
                    <div style="display:flex; align-items:center; gap:6px;">
                        ${currentFilter.history === '1' ? `
                        <button type="button" class="icon-btn" title="ลบออกจากประวัติการดู" onclick="deleteHistoryItem('${safeIdJs}', event)" style="color:var(--text-muted);">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        </button>` : ''}
                        <button type="button" class="icon-btn ${isSaved}" title="บันทึกไว้ดูทีหลัง (Save like IG)" onclick="toggleSaveClip(event, '${safeIdJs}', this)" style="${saveColor}">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="${saveFill}" stroke="currentColor" stroke-width="2">
                                <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
                            </svg>
                        </button>
                        <button type="button" class="icon-btn ${isFav}" title="รายการโปรด" onclick="toggleFavorite(event, '${safeIdJs}', this)">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="${favFill}" stroke="currentColor" stroke-width="2">
                                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
                            </svg>
                        </button>
                    </div>
                </div>
            </div>
        </article>
    `;
}

function renderHero(movie) {
    const hero = $id('hero-banner');
    if (!hero || !movie) return;
    const safeId = encodeURIComponent(movie.id);
    hero.style.backgroundImage = `url('/poster/${safeId}')`;
    setText('hero-badge-code', movie.code || 'FEATURED');
    setText('hero-badge-actress', movie.actress || '');
    setText('hero-badge-quality', movie.quality || '');
    setText('hero-title', movie.title || '');
    setText(
        'hero-desc',
        `นักแสดง: ${movie.actress || '-'} • หมวดหมู่: ${movie.collection || '-'} • ขนาดไฟล์ ${movie.size_fmt || '-'} (${(movie.extension || '').toUpperCase()})`
    );
    const playBtn = $id('hero-play-btn');
    if (playBtn) playBtn.href = `/player/${safeId}`;
}

function pickRandomHero() {
    if (currentMoviesCache.length > 0) {
        const rand = currentMoviesCache[Math.floor(Math.random() * currentMoviesCache.length)];
        renderHero(rand);
    }
}

function renderPagination(currentPage, totalPages, totalItems) {
    const container = $id('pagination-container');
    if (!container) return;

    const total = Number(totalItems) || 0;
    if (totalPages <= 1) {
        container.innerHTML = `<div style="color:var(--text-muted); font-size:12.5px;">แสดงทั้งหมด ${total.toLocaleString()} รายการ</div><div></div>`;
        return;
    }

    let pagesHtml = `
        <button type="button" class="page-btn" ${currentPage <= 1 ? 'disabled' : ''} onclick="goToPage(${currentPage - 1})">ก่อนหน้า</button>
    `;

    const startPage = Math.max(1, currentPage - 2);
    const endPage = Math.min(totalPages, currentPage + 2);

    if (startPage > 1) {
        pagesHtml += '<button type="button" class="page-btn" onclick="goToPage(1)">1</button>';
        if (startPage > 2) pagesHtml += '<span style="color:var(--text-muted); padding:0 4px;">...</span>';
    }

    for (let p = startPage; p <= endPage; p++) {
        pagesHtml += `<button type="button" class="page-btn ${p === currentPage ? 'active' : ''}" onclick="goToPage(${p})">${p}</button>`;
    }

    if (endPage < totalPages) {
        if (endPage < totalPages - 1) pagesHtml += '<span style="color:var(--text-muted); padding:0 4px;">...</span>';
        pagesHtml += `<button type="button" class="page-btn" onclick="goToPage(${totalPages})">${totalPages}</button>`;
    }

    pagesHtml += `
        <button type="button" class="page-btn" ${currentPage >= totalPages ? 'disabled' : ''} onclick="goToPage(${currentPage + 1})">ถัดไป</button>
    `;

    container.innerHTML = `
        <div style="color:var(--text-muted); font-size:12.5px;">หน้า ${currentPage} จาก ${totalPages} (ทั้งหมด ${total.toLocaleString()} เรื่อง)</div>
        <div class="page-numbers">${pagesHtml}</div>
    `;
}

function goToPage(page) {
    currentFilter.page = Math.max(1, Number(page) || 1);
    loadMovies();
    const el = $id('movies-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
}

async function toggleFavorite(e, movieId, btn) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    if (!btn || btn.dataset.busy === '1') return;
    btn.dataset.busy = '1';
    try {
        const res = await fetch('/api/favorite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: movieId })
        });
        if (!res.ok) return;
        const data = await res.json();
        const svg = btn.querySelector('svg');
        if (data.is_favorite) {
            btn.classList.add('active');
            if (svg) svg.setAttribute('fill', 'currentColor');
        } else {
            btn.classList.remove('active');
            if (svg) svg.setAttribute('fill', 'none');
            if (currentFilter.favorites === '1') loadMovies();
        }
    } catch (err) {
    } finally {
        delete btn.dataset.busy;
    }
}

async function toggleSaveClip(e, movieId, btn) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    if (!btn || btn.dataset.busy === '1') return;
    btn.dataset.busy = '1';
    try {
        const res = await fetch('/api/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: movieId })
        });
        if (!res.ok) return;
        const data = await res.json();
        const svg = btn.querySelector('svg');
        if (data.is_saved) {
            btn.classList.add('active');
            btn.style.color = '#f59e0b';
            if (svg) svg.setAttribute('fill', '#f59e0b');
            showToast('🔖 บันทึกไว้ดูทีหลังแล้ว (Saved to Watch Later)');
        } else {
            btn.classList.remove('active');
            btn.style.color = '';
            if (svg) svg.setAttribute('fill', 'none');
            showToast('ลบออกจากรายการไว้ดูทีหลังแล้ว');
        }

        if (data.total_saved !== undefined) {
            setText('stat-saved', Number(data.total_saved).toLocaleString());
            const badgeSaved = $id('filter-saved-count');
            if (badgeSaved) {
                badgeSaved.innerText = data.total_saved;
                badgeSaved.style.display = data.total_saved > 0 ? 'inline-block' : 'none';
            }
        }

        if (!data.is_saved && currentFilter.saved === '1') {
            loadMovies();
        }
    } catch (err) {
    } finally {
        delete btn.dataset.busy;
    }
}

async function triggerRescan() {
    const btn = $id('btn-rescan');
    if (!btn) return;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> <span>กำลังสแกน...</span>';
    try {
        const res = await fetch('/api/scan', { method: 'POST' });
        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `HTTP ${res.status}`);
        }
        showToast('เริ่มสแกนคลังภาพยนตร์จาก Synology NAS แล้ว');
    } catch (e) {
        showToast(e.message || 'ไม่สามารถเริ่มสแกนได้', true);
        btn.disabled = false;
        btn.innerHTML = RESCAN_BTN_IDLE_HTML;
    }
}

function setupScanStatusPoller() {
    if (!$id('btn-rescan')) return;
    scanPollerTimer = setInterval(async () => {
        if (document.hidden || scanPollInFlight) return;
        const btn = $id('btn-rescan');
        if (!btn) return;
        scanPollInFlight = true;
        try {
            const res = await fetch('/api/scan-status');
            if (!res.ok) return;
            const data = await res.json();
            if (data.is_scanning) {
                btn.disabled = true;
                btn.innerHTML = `<span class="spinner"></span> <span>${Number(data.progress_percent) || 0}%</span>`;
            } else if (btn.disabled) {
                btn.disabled = false;
                btn.innerHTML = RESCAN_BTN_IDLE_HTML;
                showToast(`สแกนเสร็จสมบูรณ์ (${Number(data.total_found) || 0} เรื่อง)`);
                loadStats();
                loadActresses();
                loadFolderExplorer(currentFilter.folder_path);
                loadMovies();
            }
        } catch (e) {
        } finally {
            scanPollInFlight = false;
        }
    }, 2500);
}

function applyFilterFlags(filterType) {
    currentFilter.sub_thai = '';
    currentFilter.uncensored = '';
    currentFilter.quality = '';
    currentFilter.favorites = '';
    currentFilter.saved = '';
    currentFilter.history = '';
    currentFilter.playlist = '';
    currentFilter.page = 1;

    const clearHistBtn = $id('btn-clear-history');
    if (clearHistBtn) {
        clearHistBtn.style.display = filterType === 'history' ? 'inline-flex' : 'none';
    }
    const playlistBadge = $id('active-playlist-badge');
    if (playlistBadge) playlistBadge.style.display = 'none';

    if (filterType === 'sub_thai') currentFilter.sub_thai = '1';
    else if (filterType === 'uncensored') currentFilter.uncensored = '1';
    else if (filterType === '4k') currentFilter.quality = '4K';
    else if (filterType === '1080p') currentFilter.quality = '1080p';
    else if (filterType === '720p') currentFilter.quality = '720p';
    else if (filterType === 'favorites') currentFilter.favorites = '1';
    else if (filterType === 'saved') currentFilter.saved = '1';
    else if (filterType === 'history') currentFilter.history = '1';
}

function applyTabFilter(filterType) {
    if (filterType === 'playlists') {
        openPlaylistsModal();
        return;
    }
    applyFilterFlags(filterType);
    loadMovies();
}

function quickMobileNav(filterType, btn) {
    document.querySelectorAll('.mob-nav-item').forEach((b) => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    document.querySelectorAll('.filter-btn').forEach((t) => {
        t.classList.toggle('active', t.dataset.filter === filterType);
    });
    applyTabFilter(filterType);
}

function setupEventListeners() {
    const searchInput = $id('search-input');
    const clearBtn = $id('search-clear');

    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            const val = e.target.value.trim();
            if (clearBtn) clearBtn.style.display = val ? 'block' : 'none';
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => {
                currentFilter.search = val;
                currentFilter.page = 1;
                loadMovies();
            }, 300);
        });
    }

    if (clearBtn && searchInput) {
        clearBtn.addEventListener('click', () => {
            searchInput.value = '';
            clearBtn.style.display = 'none';
            currentFilter.search = '';
            currentFilter.page = 1;
            loadMovies();
        });
    }

    document.querySelectorAll('.filter-btn').forEach((tab) => {
        tab.addEventListener('click', () => {
            if (tab.dataset.filter !== 'playlists') {
                document.querySelectorAll('.filter-btn').forEach((t) => t.classList.remove('active'));
                tab.classList.add('active');
            }
            applyTabFilter(tab.dataset.filter);
        });
    });

    const bindSelect = (id, key, transform = (v) => v) => {
        const el = $id(id);
        if (!el) return;
        el.addEventListener('change', (e) => {
            currentFilter[key] = transform(e.target.value);
            currentFilter.page = 1;
            loadMovies();
        });
    };

    bindSelect('collection-select', 'collection');
    bindSelect('studio-select', 'studio');
    bindSelect('rating-select', 'min_rating', (v) => parseInt(v || '0', 10) || 0);
    bindSelect('sort-select', 'sort');

    // Global shortcuts: ⌘K / Ctrl+K Spotlight Command Palette & Escape to close modals
    window.addEventListener('keydown', (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            const palette = $id('cmd-palette-modal');
            if (palette && (palette.classList.contains('open') || palette.classList.contains('is-active'))) {
                closeCommandPalette();
            } else {
                openCommandPalette();
            }
            return;
        }
        if (e.key !== 'Escape') return;
        closeCommandPalette();
        closeProfileModal();
        closeLoginModal();
        closeActressHubModal();
        closePlaylistsModal();
    });

    // Spotlight Command Palette input, backdrop & delegated result clicks
    const cmdModal = $id('cmd-palette-modal');
    const cmdInput = $id('cmd-palette-input');
    const cmdResults = $id('cmd-palette-results');
    if (cmdModal) {
        cmdModal.addEventListener('click', (e) => {
            if (e.target === cmdModal) closeCommandPalette();
        });
    }
    if (cmdInput) {
        cmdInput.addEventListener('input', (e) => {
            const q = e.target.value.trim();
            clearTimeout(cmdPaletteDebounceTimer);
            cmdPaletteDebounceTimer = setTimeout(() => {
                fetchCommandPaletteSuggestions(q);
            }, 160);
        });
        cmdInput.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                moveCmdPaletteSelection(1);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                moveCmdPaletteSelection(-1);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                executeCmdPaletteSelection();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                closeCommandPalette();
            }
        });
    }
    if (cmdResults) {
        cmdResults.addEventListener('click', (e) => {
            const item = e.target && e.target.closest ? e.target.closest('.cmd-item') : null;
            if (!item || item.tagName === 'A') return;
            e.preventDefault();
            handleCommandPaletteAction(item);
        });
    }

    // Profile modal backdrop click & color swatch fallback click delegation
    const profileModal = $id('profile-modal');
    if (profileModal) {
        profileModal.addEventListener('click', (e) => {
            if (e.target === profileModal) closeProfileModal();
        });
    }
    const swatchContainer = $id('profile-color-swatches');
    if (swatchContainer) {
        swatchContainer.addEventListener('click', (e) => {
            const sw = e.target && e.target.closest ? e.target.closest('.color-swatch') : null;
            if (!sw) return;
            const color = sw.dataset.color || sw.getAttribute('data-color');
            if (color) selectAvatarColor(color, sw);
        });
    }
}

function resetFilters() {
    currentFilter = createDefaultFilter();
    const searchInput = $id('search-input');
    if (searchInput) searchInput.value = '';
    const clearBtn = $id('search-clear');
    if (clearBtn) clearBtn.style.display = 'none';

    const resetVal = (id, val) => {
        const el = $id(id);
        if (el) el.value = val;
    };
    resetVal('collection-select', '');
    resetVal('studio-select', '');
    resetVal('rating-select', '0');
    resetVal('sort-select', 'newest');

    const playlistBadge = $id('active-playlist-badge');
    if (playlistBadge) playlistBadge.style.display = 'none';
    const clearHistBtn = $id('btn-clear-history');
    if (clearHistBtn) clearHistBtn.style.display = 'none';

    updateActiveActressBadge('');
    document.querySelectorAll('.filter-btn').forEach((t) => t.classList.remove('active'));
    const allTab = document.querySelector('.filter-btn[data-filter="all"]');
    if (allTab) allTab.classList.add('active');

    loadActresses();
    toggleFolderGridVisibility(false);
    loadFolderExplorer('');
    loadMovies();
}

function showToast(msg, isError = false) {
    let toast = $id('toast-notification');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'toast-notification';
        toast.style.cssText = `
            position: fixed;
            bottom: 24px;
            right: 24px;
            z-index: 1200;
            padding: 11px 16px;
            border-radius: 14px;
            background: rgba(24, 26, 36, 0.88);
            backdrop-filter: saturate(180%) blur(20px);
            -webkit-backdrop-filter: saturate(180%) blur(20px);
            color: #f8fafc;
            border: 1px solid rgba(255, 255, 255, 0.12);
            box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
            font-size: 13px;
            font-weight: 500;
            max-width: min(360px, calc(100vw - 32px));
            opacity: 0;
            transform: translateY(10px);
            transition: opacity 0.22s ease, transform 0.26s cubic-bezier(0.22, 1, 0.36, 1);
            pointer-events: none;
        `;
        document.body.appendChild(toast);
    }
    toast.style.bottom = window.innerWidth <= 768 ? '78px' : '24px';
    toast.style.borderLeft = isError ? '3px solid #f43f5e' : '3px solid #10b981';
    toast.innerText = msg;
    toast.style.display = 'block';
    requestAnimationFrame(() => {
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
    });

    clearTimeout(toast.hideTimer);
    clearTimeout(toast.cleanupTimer);
    toast.hideTimer = setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(8px)';
        toast.cleanupTimer = setTimeout(() => {
            toast.style.display = 'none';
        }, 260);
    }, 3400);
}

// ==================== CONTINUE WATCHING ====================

async function loadContinueWatching() {
    const sec = $id('continue-watching-section');
    const container = $id('continue-watching-container');
    const badge = $id('continue-count-badge');
    if (!sec || !container) return;

    try {
        const res = await fetch('/api/continue-watching');
        if (!res.ok) return;
        const data = await res.json();
        const list = data.continue_watching || [];

        if (list.length === 0) {
            sec.style.display = 'none';
            return;
        }

        sec.style.display = 'block';
        if (badge) badge.innerText = list.length;

        container.innerHTML = list.map((item) => {
            const safeIdUrl = encodeURIComponent(item.id);
            const safeIdJs = escapeJs(item.id);
            const safeIdAttr = escapeHtml(item.id);
            const pct = Math.min(100, Math.max(0, Number(item.percent) || 0));
            return `
                <div class="continue-card" id="cont-card-${safeIdAttr}">
                    <button type="button" class="continue-dismiss-btn" onclick="dismissContinueWatching(event, '${safeIdJs}')" title="ลบออกจากประวัติกำลังดู">✕</button>
                    <a href="/player/${safeIdUrl}" class="continue-media">
                        <img class="continue-poster" src="/poster/${safeIdUrl}" loading="lazy" decoding="async" alt="${escapeHtml(item.title)}">
                        <div class="continue-overlay">
                            <div class="continue-play-circle">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"></polygon></svg>
                            </div>
                        </div>
                        <span class="continue-badge-rem">${escapeHtml(item.remaining_fmt)}</span>
                        <div class="watch-progress-bar"><div class="watch-progress-fill" style="width:${pct}%"></div></div>
                    </a>
                    <div class="continue-body">
                        <a href="/player/${safeIdUrl}" class="continue-title" title="${escapeHtml(item.title)}">
                            ${item.code ? `<span style="color:var(--accent); font-family:'JetBrains Mono',monospace;">${escapeHtml(item.code)}</span> ` : ''}
                            <span>${escapeHtml(item.title)}</span>
                        </a>
                        <div class="continue-meta">
                            <span>${escapeHtml(item.actress)}</span>
                            <span>ดูถึง ${escapeHtml(item.current_fmt)} (${Math.round(pct)}%)</span>
                        </div>
                    </div>
                </div>
            `;
        }).join('');
    } catch (e) {
        console.warn('Failed to load continue watching:', e);
    }
}

async function dismissContinueWatching(e, movieId) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    try {
        const res = await fetch(`/api/continue-watching/${encodeURIComponent(movieId)}`, { method: 'DELETE' });
        if (!res.ok) return;
        const card = $id(`cont-card-${movieId}`);
        if (card) card.remove();
        const remaining = document.querySelectorAll('.continue-card').length;
        const badge = $id('continue-count-badge');
        if (badge) badge.innerText = remaining;
        if (remaining === 0) {
            const sec = $id('continue-watching-section');
            if (sec) sec.style.display = 'none';
        }
    } catch (err) {}
}

// ==================== RECOMMENDED FOR YOU ====================

async function loadRecommendations() {
    const sec = $id('recommended-section');
    const grid = $id('recommended-grid');
    if (!sec || !grid) return;

    try {
        const res = await fetch('/api/recommendations');
        if (!res.ok) return;
        const data = await res.json();
        const list = data.recommendations || data.movies || [];

        if (!Array.isArray(list) || list.length === 0) {
            sec.style.display = 'none';
            return;
        }

        sec.style.display = 'block';
        grid.innerHTML = list.map((m) => {
            const safeIdUrl = encodeURIComponent(m.id);
            const qualShort = (m.quality || '').replace(' Ultra HD', '').replace(' FHD', '').replace(' HD', '');
            const reasonPill = m.reason
                ? `<span class="rec-reason-pill">${escapeHtml(m.reason)}</span>`
                : '';
            const codeBadge = m.code
                ? `<span class="tag tag-code rec-code">${escapeHtml(m.code)}</span>`
                : '';
            const qualBadge = qualShort
                ? `<span class="tag tag-quality rec-quality">${escapeHtml(qualShort)}</span>`
                : '';

            return `
                <a href="/player/${safeIdUrl}" class="rec-card" title="${escapeHtml(m.title)}">
                    <div class="rec-media">
                        <img class="rec-poster" src="/poster/${safeIdUrl}" loading="lazy" decoding="async" alt="${escapeHtml(m.title)}">
                        <div class="rec-badges-top">
                            ${codeBadge}
                            ${qualBadge}
                        </div>
                        ${reasonPill}
                    </div>
                    <div class="rec-body">
                        <div class="rec-title">${escapeHtml(m.title)}</div>
                        <div class="rec-meta">
                            <span class="rec-actress">${escapeHtml(m.actress || '-')}</span>
                            ${qualShort ? `<span class="rec-qual-text">${escapeHtml(qualShort)}</span>` : ''}
                        </div>
                    </div>
                </a>
            `;
        }).join('');
    } catch (e) {
        console.warn('Failed to load recommendations:', e);
    }
}

// ==================== LOGIN MODAL ====================

function openLoginModal(e) {
    if (e) e.preventDefault();
    const modal = $id('login-modal');
    if (modal) {
        modal.classList.add('is-active');
        const userInp = $id('modal-username');
        if (userInp) setTimeout(() => userInp.focus(), 150);
    }
}

function closeLoginModal() {
    const modal = $id('login-modal');
    if (modal) modal.classList.remove('is-active');
}

function closeLoginModalOnBackdrop(e) {
    if (e && e.target && e.target.id === 'login-modal') {
        closeLoginModal();
    }
}

async function submitModalLogin(e) {
    e.preventDefault();
    const userEl = $id('modal-username');
    const passEl = $id('modal-password');
    const alertBox = $id('modal-login-alert');
    const btn = $id('modal-login-btn');
    if (!userEl || !passEl || !btn) return;

    const user = userEl.value.trim();
    const pass = passEl.value;

    if (alertBox) alertBox.style.display = 'none';
    btn.disabled = true;
    btn.innerHTML = '<span>กำลังตรวจสอบ...</span>';

    try {
        const res = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: user, password: pass })
        });
        const data = await res.json();
        if (data.success) {
            window.location.reload();
        } else {
            if (alertBox) {
                alertBox.innerText = data.error || 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง';
                alertBox.style.display = 'block';
            }
            btn.disabled = false;
            btn.innerHTML = '<span>เข้าสู่ระบบ</span>';
        }
    } catch (err) {
        if (alertBox) {
            alertBox.innerText = 'เกิดข้อผิดพลาดในการเชื่อมต่อ';
            alertBox.style.display = 'block';
        }
        btn.disabled = false;
        btn.innerHTML = '<span>เข้าสู่ระบบ</span>';
    }
}

// ==================== HISTORY MANAGEMENT ====================

async function confirmClearAllHistory() {
    if (!confirm('ต้องการล้างประวัติการรับชมทั้งหมดหรือไม่?')) return;
    try {
        const res = await fetch('/api/history', { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            showToast('ล้างประวัติการรับชมทั้งหมดเรียบร้อย');
            loadMovies();
            loadContinueWatching();
        } else {
            showToast(data.error || 'ไม่สามารถล้างประวัติได้', true);
        }
    } catch (e) {
        showToast('เกิดข้อผิดพลาดในการล้างประวัติ', true);
    }
}

async function deleteHistoryItem(movieId, event) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    try {
        const res = await fetch(`/api/history/${encodeURIComponent(movieId)}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            showToast('ลบรายการออกจากประวัติแล้ว');
            loadMovies();
            loadContinueWatching();
        }
    } catch (e) {}
}

// ==================== ACTRESS HUB MODAL ====================

function openActressHubModal() {
    const modal = $id('actress-hub-modal');
    if (modal) {
        modal.classList.add('is-active');
        loadActressHubData(1);
    }
}

function closeActressHubModal() {
    const modal = $id('actress-hub-modal');
    if (modal) modal.classList.remove('is-active');
}

function closeActressHubModalOnBackdrop(e) {
    if (e && e.target && e.target.id === 'actress-hub-modal') closeActressHubModal();
}

function debounceActressSearch() {
    clearTimeout(actressSearchTimeout);
    actressSearchTimeout = setTimeout(() => {
        loadActressHubData(1);
    }, 280);
}

async function loadActressHubData(page = 1) {
    const container = $id('actress-hub-grid');
    const pagination = $id('actress-hub-pagination');
    const searchEl = $id('actress-search-input');
    const sortEl = $id('actress-sort-select');
    const searchVal = searchEl ? searchEl.value.trim() : '';
    const sortVal = sortEl ? sortEl.value : 'count';

    if (!container) return;

    if (actressHubAbortController) actressHubAbortController.abort();
    const controller = new AbortController();
    actressHubAbortController = controller;

    container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:30px;"><span class="spinner"></span></div>';

    try {
        const params = new URLSearchParams({
            search: searchVal,
            sort: sortVal,
            page: page,
            per_page: 36
        });
        const res = await fetch(`/api/actresses?${params.toString()}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (controller.signal.aborted) return;

        if (!data.actresses || data.actresses.length === 0) {
            container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text-muted);">ไม่พบรายชื่อนักแสดงที่ตรงกับคำค้นหา</div>';
            if (pagination) pagination.innerHTML = '';
            return;
        }

        container.innerHTML = data.actresses.map((a) => {
            const count = a.movie_count ?? a.count ?? 0;
            return `
                <div class="actress-hub-card" onclick="filterByActress('${escapeJs(a.actress)}'); closeActressHubModal();">
                    <img class="actress-hub-avatar" src="/poster/${encodeURIComponent(a.sample_movie_id || '')}" loading="lazy" decoding="async" alt="${escapeHtml(a.actress)}">
                    <div class="actress-hub-name">${escapeHtml(a.actress)}</div>
                    ${a.jp_name ? `<div style="font-size:11px; color:var(--text-muted);">${escapeHtml(a.jp_name)}</div>` : ''}
                    <div class="actress-hub-count">${Number(count) || 0} ผลงาน</div>
                </div>
            `;
        }).join('');

        if (pagination && data.total_pages > 1) {
            pagination.innerHTML = `
                <div style="font-size:12px; color:var(--text-muted);">หน้า ${data.page} จาก ${data.total_pages} (${Number(data.total) || 0} คน)</div>
                <div class="page-numbers">
                    <button type="button" class="page-btn" ${data.page <= 1 ? 'disabled' : ''} onclick="loadActressHubData(${data.page - 1})">ก่อนหน้า</button>
                    <button type="button" class="page-btn" ${data.page >= data.total_pages ? 'disabled' : ''} onclick="loadActressHubData(${data.page + 1})">ถัดไป</button>
                </div>
            `;
        } else if (pagination) {
            pagination.innerHTML = `<div style="font-size:12px; color:var(--text-muted); text-align:center; width:100%;">รวมทั้งหมด ${Number(data.total) || 0} คน</div>`;
        }
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        container.innerHTML = `<div style="grid-column:1/-1; text-align:center; color:var(--accent);">ดึงข้อมูลไม่สำเร็จ: ${escapeHtml(e.message)}</div>`;
    }
}

// ==================== PLAYLISTS LOGIC ====================

function openPlaylistsModal() {
    const modal = $id('playlists-modal');
    if (modal) {
        modal.classList.add('is-active');
        loadPlaylists();
    }
}

function closePlaylistsModal() {
    const modal = $id('playlists-modal');
    if (modal) modal.classList.remove('is-active');
}

function closePlaylistsModalOnBackdrop(e) {
    if (e && e.target && e.target.id === 'playlists-modal') closePlaylistsModal();
}

async function loadPlaylists() {
    const container = $id('playlists-list-container');
    const countEl = $id('playlists-total-count');
    if (!container) return;
    container.innerHTML = '<div style="text-align:center; padding:30px;"><span class="spinner"></span></div>';

    try {
        const res = await fetch('/api/playlists');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const playlists = data.playlists || [];

        if (countEl) countEl.innerText = `${playlists.length} เพลย์ลิสต์`;

        if (playlists.length === 0) {
            container.innerHTML = `
                <div style="text-align:center; padding:36px 16px; background:var(--bg-body); border-radius:var(--radius-sm); border:1px dashed var(--border-subtle);">
                    <div style="font-size:14px; font-weight:600; margin-bottom:4px;">ยังไม่มีเพลย์ลิสต์ส่วนตัว</div>
                    <div style="font-size:12px; color:var(--text-muted); margin-bottom:14px;">สร้างเพลย์ลิสต์แรกของคุณเพื่อจัดหมวดหมู่ภาพยนตร์ที่ชอบ</div>
                    <button type="button" class="btn btn-sm btn-primary" onclick="openCreatePlaylistPrompt()">+ สร้างเพลย์ลิสต์แรก</button>
                </div>
            `;
            return;
        }

        container.innerHTML = playlists.map((p) => {
            const safePid = escapeJs(p.id);
            const safeTitleJs = escapeJs(p.title);
            return `
                <div class="playlist-card-item">
                    <div style="display:flex; align-items:center; gap:12px; min-width:0; flex:1; cursor:pointer;" onclick="selectPlaylistFilter('${safePid}', '${safeTitleJs}')">
                        <div style="width:44px; height:44px; border-radius:var(--radius-sm); background:var(--accent-soft); display:flex; align-items:center; justify-content:center; font-size:20px; flex-shrink:0;">
                            📋
                        </div>
                        <div style="min-width:0;">
                            <div style="font-weight:600; font-size:13.5px; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(p.title)}</div>
                            <div style="font-size:11.5px; color:var(--text-muted);">${Number(p.movie_count) || 0} เรื่อง ${p.description ? `• ${escapeHtml(p.description)}` : ''}</div>
                        </div>
                    </div>
                    <div style="display:flex; align-items:center; gap:6px;">
                        <button type="button" class="btn btn-sm" onclick="selectPlaylistFilter('${safePid}', '${safeTitleJs}')" style="font-size:11.5px; padding:3px 8px;">ดูหนัง</button>
                        <button type="button" class="icon-btn" onclick="deletePlaylist('${safePid}')" title="ลบเพลย์ลิสต์" style="color:var(--text-muted);">
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                        </button>
                    </div>
                </div>
            `;
        }).join('');
    } catch (e) {
        container.innerHTML = '<div style="color:var(--accent); text-align:center;">โหลดเพลย์ลิสต์ไม่สำเร็จ</div>';
    }
}

async function openCreatePlaylistPrompt() {
    const title = prompt('กรุณาตั้งชื่อเพลย์ลิสต์ใหม่:');
    if (!title || !title.trim()) return;
    const desc = prompt('คำอธิบายสั้นๆ (ถ้ามี):') || '';
    try {
        const res = await fetch('/api/playlists', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: title.trim(), description: desc.trim() })
        });
        const data = await res.json();
        if (data.success) {
            showToast(`สร้างเพลย์ลิสต์ "${title.trim()}" สำเร็จ`);
            loadPlaylists();
        } else {
            showToast(data.error || 'ไม่สามารถสร้างเพลย์ลิสต์ได้', true);
        }
    } catch (e) {
        showToast('เกิดข้อผิดพลาดในการเชื่อมต่อ', true);
    }
}

async function deletePlaylist(pid) {
    if (!confirm('ต้องการลบเพลย์ลิสต์นี้ใช่หรือไม่? (ไฟล์หนังใน NAS จะไม่ถูกลบ)')) return;
    try {
        const res = await fetch(`/api/playlists/${encodeURIComponent(pid)}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            showToast('ลบเพลย์ลิสต์แล้ว');
            loadPlaylists();
            if (String(currentFilter.playlist) === String(pid)) {
                resetPlaylistFilter();
            }
        } else {
            showToast(data.error || 'ลบเพลย์ลิสต์ไม่สำเร็จ', true);
        }
    } catch (e) {
        showToast('เกิดข้อผิดพลาดในการลบเพลย์ลิสต์', true);
    }
}

function selectPlaylistFilter(pid, title) {
    closePlaylistsModal();
    applyFilterFlags('playlist');
    currentFilter.playlist = pid;

    document.querySelectorAll('.filter-btn').forEach((t) => t.classList.remove('active'));
    const badge = $id('active-playlist-badge');
    const badgeText = $id('active-playlist-text');
    if (badge && badgeText) {
        badgeText.innerText = `เพลย์ลิสต์: ${title}`;
        badge.style.display = 'inline-flex';
    }

    loadMovies();
    const el = $id('movies-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
}

function resetPlaylistFilter() {
    currentFilter.playlist = '';
    currentFilter.page = 1;
    const badge = $id('active-playlist-badge');
    if (badge) badge.style.display = 'none';
    const allTab = document.querySelector('.filter-btn[data-filter="all"]');
    if (allTab) {
        document.querySelectorAll('.filter-btn').forEach((t) => t.classList.remove('active'));
        allTab.classList.add('active');
    }
    loadMovies();
}

async function pickRandomMovie() {
    try {
        const params = new URLSearchParams();
        if (currentFilter.actress && currentFilter.actress !== 'All') params.set('actress', currentFilter.actress);
        if (currentFilter.sub_thai) params.set('sub_thai', '1');
        if (currentFilter.uncensored) params.set('uncensored', '1');
        const res = await fetch('/api/movies/random?' + params.toString());
        const data = await res.json();
        if (data.success && data.movie && data.movie.id) {
            showToast(`🎲 สุ่มได้เรื่อง ${data.movie.code || ''} กำลังเปิด...`);
            window.location.href = `/player/${encodeURIComponent(data.movie.id)}`;
        } else {
            showToast(data.error || 'ไม่พบภาพยนตร์', true);
        }
    } catch (e) {
        showToast('ไม่สามารถสุ่มเรื่องได้ในขณะนี้', true);
    }
}

// ==================== SPOTLIGHT COMMAND PALETTE (⌘K / Ctrl+K) ====================

function openCommandPalette() {
    const modal = $id('cmd-palette-modal');
    if (!modal) return;
    modal.classList.add('open', 'is-active');
    cmdPaletteActiveIndex = -1;
    const input = $id('cmd-palette-input');
    if (input) {
        setTimeout(() => {
            input.focus();
            input.select();
        }, 40);
        fetchCommandPaletteSuggestions(input.value.trim());
    } else {
        fetchCommandPaletteSuggestions('');
    }
}

function closeCommandPalette() {
    const modal = $id('cmd-palette-modal');
    if (modal) modal.classList.remove('open', 'is-active');
    clearTimeout(cmdPaletteDebounceTimer);
    if (cmdPaletteAbortController) {
        cmdPaletteAbortController.abort();
        cmdPaletteAbortController = null;
    }
    cmdPaletteActiveIndex = -1;
}

function closeCommandPaletteOnBackdrop(e) {
    if (e && e.target && e.target.id === 'cmd-palette-modal') {
        closeCommandPalette();
    }
}

function activateFilterTab(filterType) {
    document.querySelectorAll('.filter-btn').forEach((t) => {
        t.classList.toggle('active', t.dataset.filter === filterType);
    });
    applyTabFilter(filterType);
    const el = $id('movies-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
}

function getCommandPaletteQuickActions(query) {
    const actions = [
        { id: 'random', icon: '🎲', title: 'สุ่มหนัง 1 เรื่อง (Random Pick)', sub: 'เลือกเรื่องแบบสุ่มแล้วเปิดเล่นทันที', keywords: 'random pick สุ่ม เรื่อง หนัง' },
        { id: 'favorites', icon: '❤️', title: 'รายการโปรด (Favorites)', sub: 'กรองเฉพาะภาพยนตร์ที่กดถูกใจไว้', keywords: 'favorites fav รายการโปรด ถูกใจ' },
        { id: 'history', icon: '🕒', title: 'ประวัติการดู / ดูต่อจากเดิม (History)', sub: 'ดูรายการที่รับชมล่าสุด', keywords: 'history ประวัติ ดูต่อ ล่าสุด' }
    ];
    if (!query) return actions;
    const q = query.toLowerCase();
    return actions.filter((a) => a.title.toLowerCase().includes(q) || a.keywords.includes(q));
}

async function fetchCommandPaletteSuggestions(query = '') {
    const resultsEl = $id('cmd-palette-results');
    if (!resultsEl) return;

    if (cmdPaletteAbortController) cmdPaletteAbortController.abort();
    const controller = new AbortController();
    cmdPaletteAbortController = controller;

    resultsEl.innerHTML = '<div class="cmd-empty"><span class="spinner"></span></div>';

    try {
        const res = await fetch(`/api/search/suggest?q=${encodeURIComponent(query)}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (controller.signal.aborted) return;
        renderCommandPaletteResults(data, query);
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        renderCommandPaletteResults({ movies: [], actresses: [], playlists: [] }, query);
    }
}

function renderCommandPaletteResults(data, query = '') {
    const resultsEl = $id('cmd-palette-results');
    if (!resultsEl) return;

    const movies = Array.isArray(data.movies) ? data.movies : [];
    const actresses = Array.isArray(data.actresses) ? data.actresses : [];
    const playlists = Array.isArray(data.playlists) ? data.playlists : [];
    const quickActions = getCommandPaletteQuickActions(query);

    let html = '';

    if (movies.length > 0) {
        html += `<div class="cmd-group-title">${query ? 'ภาพยนตร์ที่ตรงกัน' : 'ภาพยนตร์แนะนำ / ล่าสุด'}</div>`;
        html += movies.map((m) => {
            const safeIdUrl = encodeURIComponent(m.id);
            const codeBadge = m.code ? `<span class="tag tag-code" style="font-size:10px; padding:1px 6px;">${escapeHtml(m.code)}</span>` : '';
            const qualBadge = m.quality ? `<span class="tag tag-quality" style="font-size:10px; padding:1px 6px;">${escapeHtml(m.quality)}</span>` : '';
            return `
                <a class="cmd-item" href="/player/${safeIdUrl}">
                    <img class="cmd-item-thumb" src="/poster/${safeIdUrl}" loading="lazy" decoding="async" alt="">
                    <div class="cmd-item-meta">
                        <div style="font-weight:600; font-size:13px; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(m.title)}</div>
                        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-top:3px; font-size:11.5px; color:var(--text-muted);">
                            ${codeBadge}
                            <span>${escapeHtml(m.actress || '-')}</span>
                            ${qualBadge}
                        </div>
                    </div>
                </a>
            `;
        }).join('');
    }

    if (actresses.length > 0) {
        html += '<div class="cmd-group-title">นักแสดง (Actresses)</div>';
        html += actresses.map((a) => {
            const name = a.name || a.actress || '';
            const count = Number(a.count ?? a.movie_count ?? 0) || 0;
            return `
                <button type="button" class="cmd-item" data-cmd-type="actress" data-cmd-val="${escapeHtml(name)}">
                    <div class="cmd-item-thumb" style="display:flex; align-items:center; justify-content:center; font-size:16px; background:var(--accent-soft);">🌟</div>
                    <div class="cmd-item-meta">
                        <div style="font-weight:600; font-size:13px; color:#fff;">${escapeHtml(name)}</div>
                        <div style="font-size:11.5px; color:var(--text-muted);">${count} ผลงาน</div>
                    </div>
                </button>
            `;
        }).join('');
    }

    if (playlists.length > 0) {
        html += '<div class="cmd-group-title">เพลย์ลิสต์ (Playlists)</div>';
        html += playlists.map((p) => `
            <button type="button" class="cmd-item" data-cmd-type="playlist" data-cmd-id="${escapeHtml(p.id)}" data-cmd-title="${escapeHtml(p.title)}">
                <div class="cmd-item-thumb" style="display:flex; align-items:center; justify-content:center; font-size:16px; background:var(--accent-soft);">📋</div>
                <div class="cmd-item-meta">
                    <div style="font-weight:600; font-size:13px; color:#fff;">${escapeHtml(p.title)}</div>
                    <div style="font-size:11.5px; color:var(--text-muted);">เปิดดูเพลย์ลิสต์</div>
                </div>
            </button>
        `).join('');
    }

    if (quickActions.length > 0) {
        html += '<div class="cmd-group-title">คำสั่งด่วน (Quick Actions)</div>';
        html += quickActions.map((act) => `
            <button type="button" class="cmd-item" data-cmd-type="action" data-cmd-val="${escapeHtml(act.id)}">
                <div class="cmd-item-thumb" style="display:flex; align-items:center; justify-content:center; font-size:16px; background:rgba(255,255,255,0.06);">${act.icon}</div>
                <div class="cmd-item-meta">
                    <div style="font-weight:600; font-size:13px; color:#fff;">${escapeHtml(act.title)}</div>
                    <div style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(act.sub)}</div>
                </div>
            </button>
        `).join('');
    }

    if (!html) {
        html = `<div class="cmd-empty">ไม่พบผลลัพธ์สำหรับ "${escapeHtml(query)}"</div>`;
    }

    resultsEl.innerHTML = html;
    cmdPaletteActiveIndex = -1;
    const items = resultsEl.querySelectorAll('.cmd-item');
    if (items.length > 0) {
        cmdPaletteActiveIndex = 0;
        items[0].classList.add('active');
    }
}

function moveCmdPaletteSelection(delta) {
    const resultsEl = $id('cmd-palette-results');
    if (!resultsEl) return;
    const items = resultsEl.querySelectorAll('.cmd-item');
    if (!items.length) return;

    if (cmdPaletteActiveIndex >= 0 && cmdPaletteActiveIndex < items.length) {
        items[cmdPaletteActiveIndex].classList.remove('active');
    }
    cmdPaletteActiveIndex = (cmdPaletteActiveIndex + delta + items.length) % items.length;
    const nextItem = items[cmdPaletteActiveIndex];
    nextItem.classList.add('active');
    nextItem.scrollIntoView({ block: 'nearest' });
}

function executeCmdPaletteSelection() {
    const resultsEl = $id('cmd-palette-results');
    if (!resultsEl) return;
    const items = resultsEl.querySelectorAll('.cmd-item');
    if (!items.length) return;
    const idx = cmdPaletteActiveIndex >= 0 && cmdPaletteActiveIndex < items.length ? cmdPaletteActiveIndex : 0;
    const item = items[idx];
    if (!item) return;
    if (item.tagName === 'A' && item.href) {
        closeCommandPalette();
        window.location.href = item.href;
    } else {
        handleCommandPaletteAction(item);
    }
}

function handleCommandPaletteAction(item) {
    const type = item.dataset.cmdType;
    if (type === 'actress') {
        const name = item.dataset.cmdVal || '';
        closeCommandPalette();
        filterByActress(name);
    } else if (type === 'playlist') {
        const pid = item.dataset.cmdId || '';
        const title = item.dataset.cmdTitle || '';
        closeCommandPalette();
        selectPlaylistFilter(pid, title);
    } else if (type === 'action') {
        const act = item.dataset.cmdVal;
        closeCommandPalette();
        if (act === 'random') pickRandomMovie();
        else if (act === 'favorites') activateFilterTab('favorites');
        else if (act === 'history') activateFilterTab('history');
    }
}

// ==================== USER PROFILE & PASSWORD MODAL ====================

function safeProfileHexColor(color, fallback = '#e11d48') {
    const s = String(color || '').trim();
    return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
}

function updateProfileModalAvatarPreview(displayName, color) {
    const preview = $id('profile-modal-avatar-preview');
    if (!preview) return;
    if (color) preview.style.background = safeProfileHexColor(color, '#e11d48');
    if (displayName) preview.innerText = String(displayName).trim().charAt(0).toUpperCase() || 'U';
}

async function loadProfileStats() {
    if (!$id('pstat-watched') && !$id('pstat-hours') && !$id('pstat-favs') && !$id('pstat-top-actress')) return;
    try {
        const res = await fetch('/api/auth/stats');
        if (!res.ok) return;
        const data = await res.json();
        const stats = data.stats || data || {};
        setText('pstat-watched', Number(stats.total_watched || 0).toLocaleString());
        setText('pstat-hours', `${Number(stats.watch_hours || 0).toFixed(1)} ชม.`);
        setText('pstat-favs', Number(stats.favorites_count || 0).toLocaleString());
        const topActress = (stats.top_actress && String(stats.top_actress).trim())
            ? String(stats.top_actress).trim()
            : '-';
        setText('pstat-top-actress', topActress);
    } catch (e) {
        console.warn('Failed to load profile stats:', e);
    }
}

async function openProfileModal() {
    const modal = $id('profile-modal');
    if (!modal) return;
    modal.classList.add('open', 'is-active');
    loadProfileStats();

    ['profile-cur-pass', 'profile-new-pass', 'profile-confirm-pass'].forEach((id) => {
        const el = $id(id);
        if (el) el.value = '';
    });

    const pill = document.querySelector('.user-profile-pill');
    const nameInput = $id('profile-display-name');
    if (pill) {
        const initName = pill.dataset.displayName || '';
        const initColor = pill.dataset.avatarColor || '#e11d48';
        if (nameInput && initName && !nameInput.value) nameInput.value = initName;
        selectAvatarColor(initColor);
        updateProfileModalAvatarPreview(initName || (nameInput ? nameInput.value : 'U'), initColor);
    }

    try {
        const res = await fetch('/api/auth/profile');
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && data.profile) {
            const name = data.profile.display_name || data.profile.username || '';
            const color = data.profile.avatar_color || '#e11d48';
            if (nameInput) nameInput.value = name;
            selectAvatarColor(color);
            updateProfileModalAvatarPreview(name, color);
        }
    } catch (e) {}
}

function closeProfileModal() {
    const modal = $id('profile-modal');
    if (modal) modal.classList.remove('open', 'is-active');
}

function closeProfileModalOnBackdrop(e) {
    if (e && e.target && e.target.id === 'profile-modal') {
        closeProfileModal();
    }
}

function selectAvatarColor(color, btnEl = null) {
    const safeColor = safeProfileHexColor(color, '#e11d48');
    selectedProfileAvatarColor = safeColor;
    const nameInput = $id('profile-display-name');
    updateProfileModalAvatarPreview(nameInput ? nameInput.value : '', safeColor);
    const container = $id('profile-color-swatches');
    if (!container) return;
    container.querySelectorAll('.color-swatch').forEach((sw) => {
        const swColor = (sw.dataset.color || sw.getAttribute('data-color') || '').trim().toLowerCase();
        const isMatch = btnEl ? (sw === btnEl) : (swColor === safeColor.toLowerCase());
        sw.classList.toggle('selected', isMatch);
        sw.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
    });
}

async function saveUserProfile() {
    const nameEl = $id('profile-display-name');
    const displayName = nameEl ? nameEl.value.trim() : '';
    if (!displayName) {
        showToast('กรุณากรอกชื่อที่แสดง (Display Name)', true);
        return;
    }

    try {
        const res = await fetch('/api/auth/profile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                display_name: displayName,
                avatar_color: selectedProfileAvatarColor
            })
        });
        const data = await res.json();
        if (res.ok && data.success) {
            const finalName = data.display_name || displayName;
            const finalColor = safeProfileHexColor(data.avatar_color || selectedProfileAvatarColor);

            // Live update header avatar badge, display name & data attributes
            const avatarBadge = $id('header-avatar-badge') || document.querySelector('.user-profile-pill .profile-avatar-badge');
            if (avatarBadge) {
                avatarBadge.style.background = finalColor;
                avatarBadge.innerText = finalName.charAt(0).toUpperCase();
            }
            const nameSpan = $id('header-display-name') || document.querySelector('.user-profile-pill .hide-below-md');
            if (nameSpan) {
                nameSpan.innerText = finalName;
            }
            const pill = document.querySelector('.user-profile-pill');
            if (pill) {
                pill.dataset.displayName = finalName;
                pill.dataset.avatarColor = finalColor;
            }
            updateProfileModalAvatarPreview(finalName, finalColor);

            showToast('บันทึกข้อมูลโปรไฟล์เรียบร้อยแล้ว');
            closeProfileModal();
        } else {
            showToast(data.error || 'ไม่สามารถบันทึกโปรไฟล์ได้', true);
        }
    } catch (e) {
        showToast('เกิดข้อผิดพลาดในการเชื่อมต่อ', true);
    }
}

async function changeUserPassword() {
    const curEl = $id('profile-cur-pass');
    const newEl = $id('profile-new-pass');
    const confirmEl = $id('profile-confirm-pass');
    const curPass = curEl ? curEl.value : '';
    const newPass = newEl ? newEl.value : '';
    const confirmPass = confirmEl ? confirmEl.value : '';

    if (!curPass || !newPass || !confirmPass) {
        showToast('กรุณากรอกรหัสผ่านให้ครบทุกช่อง', true);
        return;
    }
    if (newPass.length < 6 || newPass.length > 128) {
        showToast('รหัสผ่านใหม่ต้องมีความยาว 6–128 ตัวอักษร', true);
        return;
    }
    if (newPass !== confirmPass) {
        showToast('รหัสผ่านใหม่และยืนยันรหัสผ่านไม่ตรงกัน', true);
        return;
    }

    try {
        const res = await fetch('/api/auth/change-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                current_password: curPass,
                new_password: newPass
            })
        });
        const data = await res.json();
        if (res.ok && data.success) {
            if (curEl) curEl.value = '';
            if (newEl) newEl.value = '';
            if (confirmEl) confirmEl.value = '';
            showToast(data.message || 'เปลี่ยนรหัสผ่านเรียบร้อยแล้ว');
        } else {
            showToast(data.error || 'ไม่สามารถเปลี่ยนรหัสผ่านได้', true);
        }
    } catch (e) {
        showToast('เกิดข้อผิดพลาดในการเชื่อมต่อ', true);
    }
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
