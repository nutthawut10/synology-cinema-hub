let currentFilter = {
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

let searchTimeout = null;
let movieFetchAbortController = null;
let currentMoviesCache = [];
let currentParentFolderPath = null;
let foldersExpanded = false;
let currentFolderSort = 'newest';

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
        if (initFilter === 'sub_thai') currentFilter.sub_thai = '1';
        else if (initFilter === 'uncensored') currentFilter.uncensored = '1';
        else if (initFilter === '4k') currentFilter.quality = '4K';
        else if (initFilter === '1080p') currentFilter.quality = '1080p';
        else if (initFilter === '720p') currentFilter.quality = '720p';
        else if (initFilter === 'favorites') currentFilter.favorites = '1';
        else if (initFilter === 'saved') currentFilter.saved = '1';
        else if (initFilter === 'history') {
            currentFilter.history = '1';
            const clearHistBtn = document.getElementById('btn-clear-history');
            if (clearHistBtn) clearHistBtn.style.display = 'inline-flex';
        }

        document.querySelectorAll('.filter-btn').forEach(t => {
            t.classList.toggle('active', t.dataset.filter === initFilter);
        });
    }

    checkNasStatus();
    loadStats();
    loadContinueWatching();
    loadCollections();
    loadActresses();
    loadFolderExplorer(currentFilter.folder_path);
    loadMovies();
    setupEventListeners();
    setupScanStatusPoller();
    
    setInterval(checkNasStatus, 30000);
});

async function checkNasStatus() {
    const dot = document.getElementById('nas-status-dot');
    const text = document.getElementById('nas-status-text');
    const pill = document.getElementById('nas-pill');
    if (!dot || !text) return;

    try {
        const res = await fetch('/api/nas-status');
        const data = await res.json();
        if (data.status === 'online') {
            dot.className = 'status-indicator';
            text.innerText = `${data.ping_ms}ms`;
            pill.title = `Synology NAS Connected (${data.synology_url}) | Path: ${data.media_path}`;
        } else {
            dot.className = 'status-indicator offline';
            text.innerText = 'OFFLINE';
        }
    } catch (e) {
        dot.className = 'status-indicator offline';
        text.innerText = 'ERR';
    }
}

async function loadStats() {
    try {
        const res = await fetch('/api/stats');
        const data = await res.json();
        document.getElementById('stat-total-movies').innerText = (data.total_movies || 0).toLocaleString();
        document.getElementById('stat-total-storage').innerText = data.total_gb > 1000 ? `${data.total_tb} TB` : `${data.total_gb} GB`;
        document.getElementById('stat-actresses').innerText = data.total_actresses || 0;
        document.getElementById('stat-subthai').innerText = (data.total_sub_thai || 0).toLocaleString();
        document.getElementById('stat-uncensored').innerText = (data.total_uncensored || 0).toLocaleString();
        const statSaved = document.getElementById('stat-saved');
        if (statSaved) statSaved.innerText = (data.total_saved || 0).toLocaleString();
        const badgeSaved = document.getElementById('filter-saved-count');
        if (badgeSaved) {
            badgeSaved.innerText = data.total_saved || 0;
            badgeSaved.style.display = (data.total_saved && data.total_saved > 0) ? 'inline-block' : 'none';
        }
    } catch (e) {
        console.error(e);
    }
}

async function loadCollections() {
    const sel = document.getElementById('collection-select');
    if (!sel) return;
    try {
        const res = await fetch('/api/collections');
        const data = await res.json();
        let html = `<option value="">ทุกหมวดหมู่ (All Sets)</option>`;
        (data.collections || []).forEach(c => {
            html += `<option value="${escapeHtml(c.collection)}">${escapeHtml(c.collection)} (${c.count})</option>`;
        });
        sel.innerHTML = html;
        const studioSel = document.getElementById('studio-select');
        if (studioSel) {
            let sHtml = `<option value="">ทุกค่ายหนัง (All Studios)</option>`;
            (data.studios || []).forEach(s => {
                sHtml += `<option value="${escapeHtml(s.studio)}">${escapeHtml(s.studio)} (${s.count})</option>`;
            });
            studioSel.innerHTML = sHtml;
        }
    } catch (e) {}
}

async function loadActresses() {
    const container = document.getElementById('actress-list');
    if (!container) return;
    try {
        const res = await fetch('/api/actresses');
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

        data.actresses.forEach(a => {
            const active = currentFilter.actress === a.actress ? 'active' : '';
            html += `
                <div class="actress-pill ${active}" onclick="filterByActress('${escapeJs(a.actress)}')">
                    <img class="actress-thumb" src="/poster/${a.sample_movie_id}" loading="lazy" decoding="async" alt="${escapeHtml(a.actress)}">
                    <span class="actress-pill-name">${escapeHtml(a.actress)}</span>
                    <span class="actress-pill-count">${a.movie_count ?? a.count ?? 0}</span>
                </div>
            `;
        });
        container.innerHTML = html;
    } catch (e) {
        console.error(e);
    }
}

function updateActiveActressBadge(actressName) {
    const badge = document.getElementById('active-actress-badge');
    const txt = document.getElementById('active-actress-text');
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
    currentFilter.actress = actressName;
    currentFilter.page = 1;
    updateActiveActressBadge(actressName);
    loadActresses();
    loadMovies();
}

// ==================== NAS FOLDER EXPLORER ====================

async function loadFolderExplorer(path = '') {
    const grid = document.getElementById('folders-grid');
    const crumbsEl = document.getElementById('folder-breadcrumbs');
    const upBtn = document.getElementById('btn-folder-up');
    const summaryEl = document.getElementById('folder-summary-stat');
    const activeBadge = document.getElementById('active-folder-badge');
    const activeText = document.getElementById('active-folder-text');

    if (!grid) return;

    // Update active folder chip in catalog toolbar
    if (path) {
        activeBadge.style.display = 'inline-flex';
        activeText.innerText = path.split('/').pop();
        activeBadge.title = `โฟลเดอร์: ${path}`;
    } else {
        activeBadge.style.display = 'none';
    }

    try {
        const res = await fetch(`/api/folders?path=${encodeURIComponent(path)}&sort=${encodeURIComponent(currentFolderSort)}`);
        const data = await res.json();
        currentParentFolderPath = data.parent_path;

        // Up button visibility
        if (upBtn) {
            upBtn.style.display = data.current_path ? 'inline-flex' : 'none';
        }

        // Render breadcrumbs
        if (crumbsEl && data.breadcrumbs) {
            crumbsEl.innerHTML = data.breadcrumbs.map((b, idx) => {
                const isLast = idx === data.breadcrumbs.length - 1;
                const sep = idx > 0 ? `<span class="crumb-sep">›</span>` : '';
                return `
                    ${sep}
                    <button class="crumb-item ${isLast ? 'active' : ''}" onclick="selectFolder('${escapeJs(b.path)}')" title="${escapeHtml(b.name)}">
                        <span>${escapeHtml(b.name)}</span>
                    </button>
                `;
            }).join('');
        }

        // Summary text
        const subCount = (data.subfolders || []).length;
        if (summaryEl) {
            summaryEl.innerText = `${subCount} โฟลเดอร์ย่อย • รวม ${data.total_movies_in_tree.toLocaleString()} เรื่อง (${data.total_size_fmt})`;
        }

        // Populate quick jump dropdown
        const jumpSelect = document.getElementById('folder-jump-select');
        if (jumpSelect && data.subfolders) {
            let opts = '<option value="">-- ไปยังโฟลเดอร์... --</option>';
            data.subfolders.forEach(sf => {
                const isSel = sf.path === path ? 'selected' : '';
                opts += `<option value="${escapeHtml(sf.path)}" ${isSel}>📁 ${escapeHtml(sf.name)} (${sf.movie_count} เรื่อง)</option>`;
            });
            jumpSelect.innerHTML = opts;
        }

        if (!data.subfolders || data.subfolders.length === 0) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; padding: 14px 16px; background: var(--bg-body); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); display:flex; align-items:center; justify-content:space-between; color: var(--text-secondary); font-size: 13px;">
                    <span>โฟลเดอร์ <strong>${escapeHtml(data.current_path.split('/').pop())}</strong> เป็นโฟลเดอร์ระดับสุดท้าย (แสดงรายการหนังทั้ง ${data.total_movies_in_tree} เรื่องด้านล่าง)</span>
                    <button class="btn btn-sm" onclick="navigateFolderUp()">ย้อนกลับโฟลเดอร์ก่อนหน้า</button>
                </div>
            `;
            return;
        }

        grid.innerHTML = data.subfolders.map(f => renderFolderCard(f)).join('');
    } catch (e) {
        console.error('Failed to load folders:', e);
    }
}

function renderFolderCard(f) {
    const samples = f.sample_ids || [];
    let previewHtml = '';

    if (samples.length >= 4) {
        previewHtml = `
            <div class="folder-collage-4">
                <img src="/poster/${samples[0]}" loading="lazy" decoding="async" alt="">
                <img src="/poster/${samples[1]}" loading="lazy" decoding="async" alt="">
                <img src="/poster/${samples[2]}" loading="lazy" decoding="async" alt="">
                <img src="/poster/${samples[3]}" loading="lazy" decoding="async" alt="">
            </div>
        `;
    } else if (samples.length >= 2) {
        previewHtml = `
            <div class="folder-collage-2">
                <img src="/poster/${samples[0]}" loading="lazy" decoding="async" alt="">
                <img src="/poster/${samples[1]}" loading="lazy" decoding="async" alt="">
            </div>
        `;
    } else if (samples.length === 1) {
        previewHtml = `<img class="folder-single-img" src="/poster/${samples[0]}" loading="lazy" decoding="async" alt="">`;
    } else {
        previewHtml = `<div style="width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:var(--text-muted);">Folder</div>`;
    }

    const subDirBadge = f.subfolder_count > 0
        ? `<span class="folder-type-pill">
             <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
             ${f.subfolder_count} โฟลเดอร์
           </span>`
        : `<span class="folder-type-pill">
             <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
             Folder
           </span>`;

    // If this folder contains just 1 movie, offer direct Play button overlay + open folder
    let overlayHtml = '';
    if (f.single_movie) {
        overlayHtml = `
            <div class="folder-quick-play">
                <a href="/player/${f.single_movie.id}" class="btn btn-sm btn-primary" onclick="event.stopPropagation();">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
                    <span>เล่นทันที</span>
                </a>
                <button class="btn btn-sm" onclick="event.stopPropagation(); selectFolder('${escapeJs(f.path)}')">เปิดโฟลเดอร์</button>
            </div>
        `;
    } else {
        overlayHtml = `
            <div class="folder-quick-play">
                <span class="btn btn-sm btn-primary">เปิดโฟลเดอร์ (${f.movie_count} เรื่อง)</span>
            </div>
        `;
    }

    const extraBadges = [];
    if (f.has_sub_thai_count > 0) extraBadges.push(`<span style="color:var(--info);">ซับไทย ${f.has_sub_thai_count}</span>`);
    if (f.uncensored_count > 0) extraBadges.push(`<span style="color:var(--accent);">ไร้เซ็น ${f.uncensored_count}</span>`);
    const dateLabel = f.latest_date ? f.latest_date.slice(0, 10) : '';

    return `
        <div class="folder-card" onclick="selectFolder('${escapeJs(f.path)}')" title="${escapeHtml(f.name)} (อัปเดตล่าสุด: ${escapeHtml(f.latest_date || '-')})">
            <div class="folder-preview">
                ${previewHtml}
                <div class="folder-preview-badges">
                    ${subDirBadge}
                    <span class="folder-count-pill">${f.movie_count} เรื่อง</span>
                </div>
                ${overlayHtml}
            </div>
            <div class="folder-body">
                <div class="folder-name">${escapeHtml(f.name)}</div>
                <div class="folder-meta">
                    <span>${f.size_fmt}${dateLabel ? ` • ${dateLabel}` : ''}</span>
                    <div style="display:flex; gap:6px; font-weight:500;">
                        ${extraBadges.join(' • ')}
                    </div>
                </div>
            </div>
        </div>
    `;
}

function changeFolderSort(sortVal) {
    currentFolderSort = sortVal;
    loadFolderExplorer(currentFilter.folder_path);
}

function selectFolder(path) {
    currentFilter.folder_path = path;
    currentFilter.page = 1;
    toggleFolderGridVisibility(true);
    loadFolderExplorer(path);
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
    const wrapper = document.getElementById('folders-grid-wrapper');
    const panel = document.getElementById('folder-browser-section');
    const label = document.getElementById('toggle-folders-label');
    const icon = document.getElementById('folder-toggle-icon');
    const headChevron = document.getElementById('folder-chevron-head');

    if (forceState === true) {
        foldersExpanded = true;
    } else if (forceState === false) {
        foldersExpanded = false;
    } else {
        foldersExpanded = !foldersExpanded;
    }

    if (wrapper) wrapper.style.display = foldersExpanded ? 'block' : 'none';
    if (panel) panel.classList.toggle('is-expanded', foldersExpanded);
    if (icon) icon.style.transform = foldersExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    if (headChevron) headChevron.style.transform = foldersExpanded ? 'rotate(180deg)' : 'rotate(0deg)';
    if (label) label.innerText = foldersExpanded ? 'ย่อเก็บโฟลเดอร์' : 'เปิดดูโฟลเดอร์';
}

function scrollToFolderSection(btn) {
    document.querySelectorAll('.mob-nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    toggleFolderGridVisibility(true);
    const el = document.getElementById('folder-browser-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
}

// ==================== MOVIES CATALOG ====================

async function loadMovies() {
    if (movieFetchAbortController) {
        movieFetchAbortController.abort();
    }
    movieFetchAbortController = new AbortController();

    const grid = document.getElementById('movies-grid');
    const loadingState = document.getElementById('loading-indicator');
    grid.innerHTML = '';
    loadingState.style.display = 'block';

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
        const res = await fetch(`/api/movies?${params.toString()}`, { signal: movieFetchAbortController.signal });
        if (res.status === 401) {
            window.location.href = `/pin?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
            return;
        }
        const data = await res.json();
        if (data.pin_required) {
            window.location.href = `/pin?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
            return;
        }
        loadingState.style.display = 'none';
        currentMoviesCache = data.movies || [];

        if (currentMoviesCache.length === 0 && currentFilter.page > 1 && data.total_pages > 0 && currentFilter.page > data.total_pages) {
            currentFilter.page = data.total_pages;
            return loadMovies();
        }

        if (!data.movies || data.movies.length === 0) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 64px 20px; background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius-md);">
                    <div style="font-size: 15px; font-weight: 600; margin-bottom: 6px;">ไม่พบรายการที่ตรงกับตัวกรอง</div>
                    <div style="color: var(--text-muted); font-size: 13px; margin-bottom: 16px;">ลองเปลี่ยนโฟลเดอร์ คำค้นหา หรือล้างตัวกรองเพื่อดูรายการทั้งหมด</div>
                    <button class="btn btn-primary" onclick="resetFilters()">แสดงรายการทั้งหมด</button>
                </div>
            `;
            document.getElementById('pagination-container').innerHTML = '';
            return;
        }

        const heroEl = document.getElementById('hero-banner');
        if (heroEl && !heroEl.dataset.loaded && data.movies.length > 0) {
            renderHero(data.movies[0]);
            heroEl.dataset.loaded = 'true';
        }

        grid.innerHTML = data.movies.map(m => renderMovieCard(m)).join('');
        renderPagination(data.page, data.total_pages, data.total);
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        loadingState.style.display = 'none';
        grid.innerHTML = `<div style="grid-column: 1 / -1; color: var(--accent); text-align: center; padding: 40px;">ไม่สามารถดึงรายการได้: ${escapeHtml(e.message)}</div>`;
    }
}

function renderMovieCard(m) {
    const codeTag = m.code ? `<span class="tag tag-code">${escapeHtml(m.code)}</span>` : '';
    const subTag = m.has_sub_thai ? `<span class="tag tag-sub">SUB TH</span>` : '';
    const uncenTag = m.is_uncensored ? `<span class="tag tag-uncen">UNCEN</span>` : '';
    const qualShort = (m.quality || '').replace(' Ultra HD', '').replace(' FHD', '').replace(' HD', '');
    const qualTag = `<span class="tag tag-quality">${escapeHtml(qualShort)}</span>`;
    const isFav = m.is_favorite ? 'active' : '';
    const favFill = m.is_favorite ? 'currentColor' : 'none';
    const isSaved = m.is_saved ? 'active' : '';
    const saveFill = m.is_saved ? '#f59e0b' : 'none';
    const saveColor = m.is_saved ? 'color:#f59e0b;' : '';
    const progressBar = (m.watch_percent && m.watch_percent > 1)
        ? `<div class="watch-progress-bar"><div class="watch-progress-fill" style="width:${Math.min(100, m.watch_percent)}%"></div></div>`
        : '';

    const shortDate = m.file_date ? m.file_date.slice(0, 10) : '';
    const nowSec = Date.now() / 1000;
    const isNew = (m.file_mtime && (nowSec - m.file_mtime <= 14 * 86400)) || shortDate.startsWith('2026-11');
    const newBadge = isNew ? `<span class="tag" style="background:rgba(16,185,129,0.9); color:#fff;">NEW</span>` : '';
    const versionBadge = (m.version_count && m.version_count > 1) 
        ? `<span class="tag tag-versions" title="เรื่องนี้มี ${m.version_count} ไฟล์/เวอร์ชันให้เลือก"><svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="vertical-align:-1px;"><rect x="2" y="2" width="20" height="8" rx="2" ry="2"></rect><rect x="2" y="14" width="20" height="8" rx="2" ry="2"></rect></svg>${m.version_count} ไฟล์</span>`
        : '';

    return `
        <article class="movie-card">
            <a href="/player/${m.id}" class="card-media">
                <img class="card-poster" src="/poster/${m.id}" loading="lazy" decoding="async" alt="${escapeHtml(m.title)}">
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
                <a href="/player/${m.id}" class="card-title-link" title="${escapeHtml(m.title)}">${escapeHtml(m.title)}</a>

                <div class="card-footer">
                    <span title="วันที่ไฟล์บน NAS: ${escapeHtml(m.file_date || '-')}">${m.size_fmt} • ${(m.extension || '').replace('.', '').toUpperCase()}${shortDate ? ` • ${shortDate}` : ''}</span>
                    <div style="display:flex; align-items:center; gap:6px;">
                        ${(currentFilter.history === '1') ? `
                        <button class="icon-btn" title="ลบออกจากประวัติการดู" onclick="deleteHistoryItem('${m.id}', event)" style="color:var(--text-muted);">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        </button>` : ''}
                        <button class="icon-btn ${isSaved}" title="บันทึกไว้ดูทีหลัง (Save like IG)" onclick="toggleSaveClip(event, '${m.id}', this)" style="${saveColor}">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="${saveFill}" stroke="currentColor" stroke-width="2">
                                <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path>
                            </svg>
                        </button>
                        <button class="icon-btn ${isFav}" title="รายการโปรด" onclick="toggleFavorite(event, '${m.id}', this)">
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
    const hero = document.getElementById('hero-banner');
    if (!hero || !movie) return;
    hero.style.backgroundImage = `url('/poster/${movie.id}')`;
    document.getElementById('hero-badge-code').innerText = movie.code || 'FEATURED';
    document.getElementById('hero-badge-actress').innerText = movie.actress;
    document.getElementById('hero-badge-quality').innerText = movie.quality;
    document.getElementById('hero-title').innerText = movie.title;
    document.getElementById('hero-desc').innerText = `นักแสดง: ${movie.actress} • หมวดหมู่: ${movie.collection} • ขนาดไฟล์ ${movie.size_fmt} (${(movie.extension || '').toUpperCase()})`;
    document.getElementById('hero-play-btn').href = `/player/${movie.id}`;
}

function pickRandomHero() {
    if (currentMoviesCache.length > 0) {
        const rand = currentMoviesCache[Math.floor(Math.random() * currentMoviesCache.length)];
        renderHero(rand);
    }
}

function renderPagination(currentPage, totalPages, totalItems) {
    const container = document.getElementById('pagination-container');
    if (totalPages <= 1) {
        container.innerHTML = `<div style="color:var(--text-muted); font-size:12.5px;">แสดงทั้งหมด ${totalItems.toLocaleString()} รายการ</div><div></div>`;
        return;
    }

    let pagesHtml = `
        <button class="page-btn" ${currentPage === 1 ? 'disabled' : ''} onclick="goToPage(${currentPage - 1})">ก่อนหน้า</button>
    `;

    let startPage = Math.max(1, currentPage - 2);
    let endPage = Math.min(totalPages, currentPage + 2);

    if (startPage > 1) {
        pagesHtml += `<button class="page-btn" onclick="goToPage(1)">1</button>`;
        if (startPage > 2) pagesHtml += `<span style="color:var(--text-muted); padding:0 4px;">...</span>`;
    }

    for (let p = startPage; p <= endPage; p++) {
        pagesHtml += `<button class="page-btn ${p === currentPage ? 'active' : ''}" onclick="goToPage(${p})">${p}</button>`;
    }

    if (endPage < totalPages) {
        if (endPage < totalPages - 1) pagesHtml += `<span style="color:var(--text-muted); padding:0 4px;">...</span>`;
        pagesHtml += `<button class="page-btn" onclick="goToPage(${totalPages})">${totalPages}</button>`;
    }

    pagesHtml += `
        <button class="page-btn" ${currentPage === totalPages ? 'disabled' : ''} onclick="goToPage(${currentPage + 1})">ถัดไป</button>
    `;

    container.innerHTML = `
        <div style="color:var(--text-muted); font-size:12.5px;">หน้า ${currentPage} จาก ${totalPages} (ทั้งหมด ${totalItems.toLocaleString()} เรื่อง)</div>
        <div class="page-numbers">${pagesHtml}</div>
    `;
}

function goToPage(page) {
    currentFilter.page = page;
    loadMovies();
    const el = document.getElementById('movies-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
}

async function toggleFavorite(e, movieId, btn) {
    e.preventDefault();
    e.stopPropagation();
    try {
        const res = await fetch('/api/favorite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: movieId })
        });
        const data = await res.json();
        const svg = btn.querySelector('svg');
        if (data.is_favorite) {
            btn.classList.add('active');
            svg.setAttribute('fill', 'currentColor');
        } else {
            btn.classList.remove('active');
            svg.setAttribute('fill', 'none');
        }
    } catch (err) {}
}

async function toggleSaveClip(e, movieId, btn) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    try {
        const res = await fetch('/api/save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ movie_id: movieId })
        });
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

        // Update counts
        const statSaved = document.getElementById('stat-saved');
        const badgeSaved = document.getElementById('filter-saved-count');
        if (statSaved && data.total_saved !== undefined) statSaved.innerText = data.total_saved;
        if (badgeSaved && data.total_saved !== undefined) {
            badgeSaved.innerText = data.total_saved;
            badgeSaved.style.display = data.total_saved > 0 ? 'inline-block' : 'none';
        }

        // If currently filtering on saved tab and removed, refresh list
        if (!data.is_saved && currentFilter.saved === '1') {
            loadMovies();
        }
    } catch (err) {}
}

async function triggerRescan() {
    const btn = document.getElementById('btn-rescan');
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> <span>กำลังสแกน...</span>`;
    try {
        const res = await fetch('/api/scan', { method: 'POST' });
        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `HTTP ${res.status}`);
        }
        showToast('เริ่มสแกนคลังภาพยนตร์จาก Synology NAS แล้ว');
    } catch (e) {
        showToast(e.message || 'ไม่สามารถเริ่มสแกนได้', 'error');
        btn.disabled = false;
        btn.innerHTML = `<span>สแกน</span>`;
    }
}

function setupScanStatusPoller() {
    setInterval(async () => {
        try {
            const res = await fetch('/api/scan-status');
            const data = await res.json();
            const btn = document.getElementById('btn-rescan');
            if (!btn) return;
            if (data.is_scanning) {
                btn.disabled = true;
                btn.innerHTML = `<span class="spinner"></span> <span>${data.progress_percent}%</span>`;
            } else if (btn.disabled) {
                btn.disabled = false;
                btn.innerHTML = `
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M21 2v6h-6"/><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M3 22v-6h6"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/>
                    </svg>
                    <span>สแกน</span>
                `;
                showToast(`สแกนเสร็จสมบูรณ์ (${data.total_found} เรื่อง)`);
                loadStats();
                loadActresses();
                loadFolderExplorer(currentFilter.folder_path);
                loadMovies();
            }
        } catch (e) {}
    }, 2500);
}

function applyTabFilter(filterType) {
    if (filterType === 'playlists') {
        openPlaylistsModal();
        return;
    }

    currentFilter.sub_thai = '';
    currentFilter.uncensored = '';
    currentFilter.quality = '';
    currentFilter.favorites = '';
    currentFilter.saved = '';
    currentFilter.history = '';
    currentFilter.playlist = '';
    currentFilter.page = 1;

    const clearHistBtn = document.getElementById('btn-clear-history');
    if (clearHistBtn) {
        clearHistBtn.style.display = (filterType === 'history') ? 'inline-flex' : 'none';
    }

    const playlistBadge = document.getElementById('active-playlist-badge');
    if (playlistBadge) playlistBadge.style.display = 'none';

    if (filterType === 'sub_thai') currentFilter.sub_thai = '1';
    else if (filterType === 'uncensored') currentFilter.uncensored = '1';
    else if (filterType === '4k') currentFilter.quality = '4K';
    else if (filterType === '1080p') currentFilter.quality = '1080p';
    else if (filterType === '720p') currentFilter.quality = '720p';
    else if (filterType === 'favorites') currentFilter.favorites = '1';
    else if (filterType === 'saved') currentFilter.saved = '1';
    else if (filterType === 'history') currentFilter.history = '1';

    loadMovies();
}

function quickMobileNav(filterType, btn) {
    document.querySelectorAll('.mob-nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.filter-btn').forEach(t => {
        t.classList.toggle('active', t.dataset.filter === filterType);
    });
    applyTabFilter(filterType);
}

function setupEventListeners() {
    const searchInput = document.getElementById('search-input');
    const clearBtn = document.getElementById('search-clear');

    searchInput.addEventListener('input', (e) => {
        const val = e.target.value.trim();
        clearBtn.style.display = val ? 'block' : 'none';
        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
            currentFilter.search = val;
            currentFilter.page = 1;
            loadMovies();
        }, 300);
    });

    clearBtn.addEventListener('click', () => {
        searchInput.value = '';
        clearBtn.style.display = 'none';
        currentFilter.search = '';
        currentFilter.page = 1;
        loadMovies();
    });

    document.querySelectorAll('.filter-btn').forEach(tab => {
        tab.addEventListener('click', () => {
            document.querySelectorAll('.filter-btn').forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            applyTabFilter(tab.dataset.filter);
        });
    });

    const collSelect = document.getElementById('collection-select');
    if (collSelect) {
        collSelect.addEventListener('change', (e) => {
            currentFilter.collection = e.target.value;
            currentFilter.page = 1;
            loadMovies();
        });
    }

    const studioSelect = document.getElementById('studio-select');
    if (studioSelect) {
        studioSelect.addEventListener('change', (e) => {
            currentFilter.studio = e.target.value;
            currentFilter.page = 1;
            loadMovies();
        });
    }

    const ratingSelect = document.getElementById('rating-select');
    if (ratingSelect) {
        ratingSelect.addEventListener('change', (e) => {
            currentFilter.min_rating = parseInt(e.target.value || '0', 10) || 0;
            currentFilter.page = 1;
            loadMovies();
        });
    }

    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) {
        sortSelect.addEventListener('change', (e) => {
            currentFilter.sort = e.target.value;
            currentFilter.page = 1;
            loadMovies();
        });
    }
}

function resetFilters() {
    currentFilter = {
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
    document.getElementById('search-input').value = '';
    document.getElementById('search-clear').style.display = 'none';
    const collSelect = document.getElementById('collection-select');
    if (collSelect) collSelect.value = '';
    const studioSelect = document.getElementById('studio-select');
    if (studioSelect) studioSelect.value = '';
    const ratingSelect = document.getElementById('rating-select');
    if (ratingSelect) ratingSelect.value = '0';
    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) sortSelect.value = 'newest';
    const playlistBadge = document.getElementById('active-playlist-badge');
    if (playlistBadge) playlistBadge.style.display = 'none';
    const clearHistBtn = document.getElementById('btn-clear-history');
    if (clearHistBtn) clearHistBtn.style.display = 'none';
    updateActiveActressBadge('');
    document.querySelectorAll('.filter-btn').forEach(t => t.classList.remove('active'));
    document.querySelector('.filter-btn[data-filter="all"]').classList.add('active');
    loadActresses();
    toggleFolderGridVisibility(false);
    loadFolderExplorer('');
    loadMovies();
}

function showToast(msg, isError = false) {
    let toast = document.getElementById('toast-notification');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'toast-notification';
        toast.style.cssText = `
            position: fixed;
            bottom: 24px;
            right: 24px;
            z-index: 999;
            padding: 10px 16px;
            border-radius: 8px;
            background: #171a24;
            color: #f1f5f9;
            border: 1px solid #2e3446;
            box-shadow: 0 10px 30px rgba(0,0,0,0.6);
            font-size: 13px;
            font-weight: 500;
        `;
        document.body.appendChild(toast);
    }
    toast.style.bottom = window.innerWidth <= 768 ? '70px' : '24px';
    toast.style.borderLeft = isError ? '3px solid #e11d48' : '3px solid #10b981';
    toast.innerText = msg;
    toast.style.display = 'block';
    clearTimeout(toast.hideTimer);
    toast.hideTimer = setTimeout(() => { toast.style.display = 'none'; }, 3500);
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/[&<>'"]/g, 
        tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
    );
}

function escapeJs(str) {
    if (!str) return '';
    return String(str)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '&quot;')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
}

// ==================== CONTINUE WATCHING ====================

async function loadContinueWatching() {
    const sec = document.getElementById('continue-watching-section');
    const container = document.getElementById('continue-watching-container');
    const badge = document.getElementById('continue-count-badge');
    if (!sec || !container) return;

    try {
        const res = await fetch('/api/continue-watching');
        const data = await res.json();
        const list = data.continue_watching || [];

        if (list.length === 0) {
            sec.style.display = 'none';
            return;
        }

        sec.style.display = 'block';
        if (badge) badge.innerText = list.length;

        container.innerHTML = list.map(item => `
            <div class="continue-card" id="cont-card-${item.id}">
                <button class="continue-dismiss-btn" onclick="dismissContinueWatching(event, '${item.id}')" title="ลบออกจากประวัติกำลังดู">✕</button>
                <a href="/player/${item.id}" class="continue-media">
                    <img class="continue-poster" src="/poster/${item.id}" loading="lazy" decoding="async" alt="${escapeHtml(item.title)}">
                    <div class="continue-overlay">
                        <div class="continue-play-circle">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"></polygon></svg>
                        </div>
                    </div>
                    <span class="continue-badge-rem">${escapeHtml(item.remaining_fmt)}</span>
                    <div class="watch-progress-bar"><div class="watch-progress-fill" style="width:${Math.min(100, item.percent)}%"></div></div>
                </a>
                <div class="continue-body">
                    <a href="/player/${item.id}" class="continue-title" title="${escapeHtml(item.title)}">
                        ${item.code ? `<span style="color:var(--accent); font-family:'JetBrains Mono',monospace;">${escapeHtml(item.code)}</span> ` : ''}
                        <span>${escapeHtml(item.title)}</span>
                    </a>
                    <div class="continue-meta">
                        <span>${escapeHtml(item.actress)}</span>
                        <span>ดูถึง ${item.current_fmt} (${Math.round(item.percent)}%)</span>
                    </div>
                </div>
            </div>
        `).join('');
    } catch (e) {
        console.warn('Failed to load continue watching:', e);
    }
}

async function dismissContinueWatching(e, movieId) {
    if (e) e.stopPropagation();
    try {
        await fetch(`/api/continue-watching/${movieId}`, { method: 'DELETE' });
        const card = document.getElementById(`cont-card-${movieId}`);
        if (card) {
            card.remove();
        }
        const remaining = document.querySelectorAll('.continue-card').length;
        const badge = document.getElementById('continue-count-badge');
        if (badge) badge.innerText = remaining;
        if (remaining === 0) {
            const sec = document.getElementById('continue-watching-section');
            if (sec) sec.style.display = 'none';
        }
    } catch (err) {}
}

// ==================== LOGIN MODAL ====================

function openLoginModal(e) {
    if (e) e.preventDefault();
    const modal = document.getElementById('login-modal');
    if (modal) {
        modal.classList.add('is-active');
        const userInp = document.getElementById('modal-username');
        if (userInp) setTimeout(() => userInp.focus(), 150);
    }
}

function closeLoginModal() {
    const modal = document.getElementById('login-modal');
    if (modal) modal.classList.remove('is-active');
}

function closeLoginModalOnBackdrop(e) {
    if (e.target.id === 'login-modal') {
        closeLoginModal();
    }
}

async function submitModalLogin(e) {
    e.preventDefault();
    const user = document.getElementById('modal-username').value.trim();
    const pass = document.getElementById('modal-password').value;
    const alertBox = document.getElementById('modal-login-alert');
    const btn = document.getElementById('modal-login-btn');

    alertBox.style.display = 'none';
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
            alertBox.innerText = data.error || 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง';
            alertBox.style.display = 'block';
            btn.disabled = false;
            btn.innerHTML = '<span>เข้าสู่ระบบ</span>';
        }
    } catch (err) {
        alertBox.innerText = 'เกิดข้อผิดพลาดในการเชื่อมต่อ';
        alertBox.style.display = 'block';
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
        }
    } catch (e) {
        showToast('เกิดข้อผิดพลาดในการล้างประวัติ');
    }
}

async function deleteHistoryItem(movieId, event) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    try {
        const res = await fetch(`/api/history/${movieId}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            showToast('ลบรายการออกจากประวัติแล้ว');
            loadMovies();
            loadContinueWatching();
        }
    } catch (e) {}
}

// ==================== ACTRESS HUB MODAL ====================

let actressSearchTimeout = null;

function openActressHubModal() {
    const modal = document.getElementById('actress-hub-modal');
    if (modal) {
        modal.classList.add('is-active');
        loadActressHubData(1);
    }
}

function closeActressHubModal() {
    const modal = document.getElementById('actress-hub-modal');
    if (modal) modal.classList.remove('is-active');
}

function closeActressHubModalOnBackdrop(e) {
    if (e.target.id === 'actress-hub-modal') closeActressHubModal();
}

function debounceActressSearch(val) {
    clearTimeout(actressSearchTimeout);
    actressSearchTimeout = setTimeout(() => {
        loadActressHubData(1);
    }, 280);
}

async function loadActressHubData(page = 1) {
    const container = document.getElementById('actress-hub-grid');
    const pagination = document.getElementById('actress-hub-pagination');
    const searchVal = document.getElementById('actress-search-input') ? document.getElementById('actress-search-input').value.trim() : '';
    const sortVal = document.getElementById('actress-sort-select') ? document.getElementById('actress-sort-select').value : 'count';

    if (!container) return;
    container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:30px;"><span class="spinner"></span></div>';

    try {
        const params = new URLSearchParams({
            search: searchVal,
            sort: sortVal,
            page: page,
            per_page: 36
        });
        const res = await fetch(`/api/actresses?${params.toString()}`);
        const data = await res.json();

        if (!data.actresses || data.actresses.length === 0) {
            container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:40px; color:var(--text-muted);">ไม่พบรายชื่อนักแสดงที่ตรงกับคำค้นหา</div>';
            if (pagination) pagination.innerHTML = '';
            return;
        }

        container.innerHTML = data.actresses.map(a => `
            <div class="actress-hub-card" onclick="filterByActress('${escapeJs(a.actress)}'); closeActressHubModal();">
                <img class="actress-hub-avatar" src="/poster/${a.sample_movie_id}" loading="lazy" decoding="async" alt="${escapeHtml(a.actress)}">
                <div class="actress-hub-name">${escapeHtml(a.actress)}</div>
                ${a.jp_name ? `<div style="font-size:11px; color:var(--text-muted);">${escapeHtml(a.jp_name)}</div>` : ''}
                <div class="actress-hub-count">${a.movie_count} ผลงาน</div>
            </div>
        `).join('');

        if (pagination && data.total_pages > 1) {
            pagination.innerHTML = `
                <div style="font-size:12px; color:var(--text-muted);">หน้า ${data.page} จาก ${data.total_pages} (${data.total} คน)</div>
                <div class="page-numbers">
                    <button class="page-btn" ${data.page <= 1 ? 'disabled' : ''} onclick="loadActressHubData(${data.page - 1})">ก่อนหน้า</button>
                    <button class="page-btn" ${data.page >= data.total_pages ? 'disabled' : ''} onclick="loadActressHubData(${data.page + 1})">ถัดไป</button>
                </div>
            `;
        } else if (pagination) {
            pagination.innerHTML = `<div style="font-size:12px; color:var(--text-muted); text-align:center; width:100%;">รวมทั้งหมด ${data.total} คน</div>`;
        }
    } catch (e) {
        container.innerHTML = `<div style="grid-column:1/-1; text-align:center; color:var(--accent);">ดึงข้อมูลไม่สำเร็จ: ${escapeHtml(e.message)}</div>`;
    }
}

// ==================== PLAYLISTS LOGIC ====================

function openPlaylistsModal() {
    const modal = document.getElementById('playlists-modal');
    if (modal) {
        modal.classList.add('is-active');
        loadPlaylists();
    }
}

function closePlaylistsModal() {
    const modal = document.getElementById('playlists-modal');
    if (modal) modal.classList.remove('is-active');
}

function closePlaylistsModalOnBackdrop(e) {
    if (e.target.id === 'playlists-modal') closePlaylistsModal();
}

async function loadPlaylists() {
    const container = document.getElementById('playlists-list-container');
    const countEl = document.getElementById('playlists-total-count');
    if (!container) return;
    container.innerHTML = '<div style="text-align:center; padding:30px;"><span class="spinner"></span></div>';

    try {
        const res = await fetch('/api/playlists');
        const data = await res.json();
        const playlists = data.playlists || [];

        if (countEl) countEl.innerText = `${playlists.length} เพลย์ลิสต์`;

        if (playlists.length === 0) {
            container.innerHTML = `
                <div style="text-align:center; padding:36px 16px; background:var(--bg-body); border-radius:var(--radius-sm); border:1px dashed var(--border-subtle);">
                    <div style="font-size:14px; font-weight:600; margin-bottom:4px;">ยังไม่มีเพลย์ลิสต์ส่วนตัว</div>
                    <div style="font-size:12px; color:var(--text-muted); margin-bottom:14px;">สร้างเพลย์ลิสต์แรกของคุณเพื่อจัดหมวดหมู่ภาพยนตร์ที่ชอบ</div>
                    <button class="btn btn-sm btn-primary" onclick="openCreatePlaylistPrompt()">+ สร้างเพลย์ลิสต์แรก</button>
                </div>
            `;
            return;
        }

        container.innerHTML = playlists.map(p => `
            <div class="playlist-card-item">
                <div style="display:flex; align-items:center; gap:12px; min-width:0; flex:1; cursor:pointer;" onclick="selectPlaylistFilter('${p.id}', '${escapeJs(p.title)}')">
                    <div style="width:44px; height:44px; border-radius:var(--radius-sm); background:var(--accent-soft); display:flex; align-items:center; justify-content:center; font-size:20px; flex-shrink:0;">
                        📋
                    </div>
                    <div style="min-width:0;">
                        <div style="font-weight:600; font-size:13.5px; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(p.title)}</div>
                        <div style="font-size:11.5px; color:var(--text-muted);">${p.movie_count} เรื่อง ${p.description ? `• ${escapeHtml(p.description)}` : ''}</div>
                    </div>
                </div>
                <div style="display:flex; align-items:center; gap:6px;">
                    <button class="btn btn-sm" onclick="selectPlaylistFilter('${p.id}', '${escapeJs(p.title)}')" style="font-size:11.5px; padding:3px 8px;">ดูหนัง</button>
                    <button class="icon-btn" onclick="deletePlaylist('${p.id}')" title="ลบเพลย์ลิสต์" style="color:var(--text-muted);">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                    </button>
                </div>
            </div>
        `).join('');
    } catch (e) {
        container.innerHTML = `<div style="color:var(--accent); text-align:center;">โหลดเพลย์ลิสต์ไม่สำเร็จ</div>`;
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
            showToast(`สร้างเพลย์ลิสต์ "${title}" สำเร็จ`);
            loadPlaylists();
        } else {
            alert(data.error || 'ไม่สามารถสร้างเพลย์ลิสต์ได้');
        }
    } catch (e) {
        alert('เกิดข้อผิดพลาดในการเชื่อมต่อ');
    }
}

async function deletePlaylist(pid) {
    if (!confirm('ต้องการลบเพลย์ลิสต์นี้ใช่หรือไม่? (ไฟล์หนังใน NAS จะไม่ถูกลบ)')) return;
    try {
        const res = await fetch(`/api/playlists/${pid}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            showToast('ลบเพลย์ลิสต์แล้ว');
            loadPlaylists();
            if (currentFilter.playlist === pid) {
                resetPlaylistFilter();
            }
        }
    } catch (e) {}
}

function selectPlaylistFilter(pid, title) {
    closePlaylistsModal();
    currentFilter.sub_thai = '';
    currentFilter.uncensored = '';
    currentFilter.quality = '';
    currentFilter.favorites = '';
    currentFilter.saved = '';
    currentFilter.history = '';
    currentFilter.playlist = pid;
    currentFilter.page = 1;

    const clearHistBtn = document.getElementById('btn-clear-history');
    if (clearHistBtn) clearHistBtn.style.display = 'none';

    document.querySelectorAll('.filter-btn').forEach(t => t.classList.remove('active'));
    const badge = document.getElementById('active-playlist-badge');
    const badgeText = document.getElementById('active-playlist-text');
    if (badge && badgeText) {
        badgeText.innerText = `เพลย์ลิสต์: ${title}`;
        badge.style.display = 'inline-flex';
    }

    loadMovies();
    const el = document.getElementById('movies-section');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
}

function resetPlaylistFilter() {
    currentFilter.playlist = '';
    currentFilter.page = 1;
    const badge = document.getElementById('active-playlist-badge');
    if (badge) badge.style.display = 'none';
    const allTab = document.querySelector('.filter-btn[data-filter="all"]');
    if (allTab) {
        document.querySelectorAll('.filter-btn').forEach(t => t.classList.remove('active'));
        allTab.classList.add('active');
    }
    loadMovies();
}

async function pickRandomMovie() {
    try {
        const params = new URLSearchParams();
        if (typeof currentFilter !== 'undefined') {
            if (currentFilter.actress && currentFilter.actress !== 'All') params.set('actress', currentFilter.actress);
            if (currentFilter.sub_thai) params.set('sub_thai', '1');
            if (currentFilter.uncensored) params.set('uncensored', '1');
        }
        const res = await fetch('/api/movies/random?' + params.toString());
        const data = await res.json();
        if (data.success && data.movie && data.movie.id) {
            if (typeof showToast === 'function') {
                showToast(`🎲 สุ่มได้เรื่อง ${data.movie.code || ''} กำลังเปิด...`);
            }
            window.location.href = `/player/${data.movie.id}`;
        } else {
            if (typeof showToast === 'function') showToast(data.error || 'ไม่พบภาพยนตร์', true);
        }
    } catch (e) {
        if (typeof showToast === 'function') showToast('ไม่สามารถสุ่มเรื่องได้ในขณะนี้', true);
    }
}
