let admCurrentPage = 1;
let admMoviesCache = {};
const selectedMovieIds = new Set();
let currentNasSubpath = '';

let admMoviesAbortController = null;
let nasBrowseAbortController = null;
let adminScanPollTimer = null;
let autoScanPollTimer = null;
let metadataPollTimer = null;
let adminScanPollInFlight = false;
let autoScanPollInFlight = false;
let metadataPollInFlight = false;

const ADM_SCAN_BTN_IDLE_HTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M21 2v6h-6"/><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M3 22v-6h6"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/>
    </svg>
    <span>สแกนไฟล์จาก NAS</span>
`;

function $id(id) {
    return document.getElementById(id);
}

function setText(id, val) {
    const el = $id(id);
    if (el) el.innerText = val;
}

function setVal(id, val) {
    const el = $id(id);
    if (el) el.value = val;
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>'"]/g,
        (tag) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
    );
}
const escHtmlAdm = escapeHtml;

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

function safeCssColor(color, fallback = '#e11d48') {
    const s = String(color || '').trim();
    return /^(#[0-9a-fA-F]{3,8}|rgb\([\d\s,.%]+\)|hsl\([\d\s,.%deg]+\))$/.test(s) ? s : fallback;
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

    loadOverviewData();
    loadPrivacyPinStatus();
    loadAdminMovies(1);
    loadNasConfig();
    loadAdminActresses();
    loadAutoScanConfig();

    const searchInput = $id('adm-movie-search');
    if (searchInput) {
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') loadAdminMovies(1);
        });
    }

    const cfgEnabled = $id('cfg-autoscan-enabled');
    if (cfgEnabled) cfgEnabled.addEventListener('change', () => { cfgEnabled.dataset.userEdited = 'true'; });
    const cfgInterval = $id('cfg-autoscan-interval');
    if (cfgInterval) cfgInterval.addEventListener('change', () => { cfgInterval.dataset.userEdited = 'true'; });

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeEditModal();
    });

    adminScanPollTimer = setInterval(pollAdminScanStatus, 2500);
    autoScanPollTimer = setInterval(pollAutoScanStatus, 4000);
    pollMetadataStatus();

    window.addEventListener('pagehide', () => {
        if (adminScanPollTimer) clearInterval(adminScanPollTimer);
        if (autoScanPollTimer) clearInterval(autoScanPollTimer);
        if (metadataPollTimer) clearInterval(metadataPollTimer);
        if (admMoviesAbortController) admMoviesAbortController.abort();
        if (nasBrowseAbortController) nasBrowseAbortController.abort();
    });
});

async function safeJson(res) {
    if (res.status === 401) {
        window.location.href = '/login?next=/admin';
        throw new Error('กรุณาเข้าสู่ระบบแอดมินใหม่');
    }
    if (res.status === 403) {
        throw new Error('บัญชีของคุณไม่มีสิทธิ์ผู้ดูแลระบบ (Admin Required)');
    }
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch (err) {
        throw new Error(`เซิร์ฟเวอร์ตอบกลับผิดรูปแบบ (HTTP ${res.status})`);
    }
}

function switchAdminTab(tabId, btn) {
    document.querySelectorAll('.adm-tab-pane').forEach((p) => { p.style.display = 'none'; });
    document.querySelectorAll('.admin-tab').forEach((t) => t.classList.remove('active'));
    const pane = $id(tabId);
    if (pane) pane.style.display = 'block';
    if (btn) {
        btn.classList.add('active');
    } else {
        const matchingTopTab = document.querySelector(`.admin-tab[data-tab="${tabId}"]`);
        if (matchingTopTab) matchingTopTab.classList.add('active');
    }

    document.querySelectorAll('.mobile-bottom-nav .mob-nav-item[data-mob-tab]').forEach((item) => {
        item.classList.toggle('active', item.getAttribute('data-mob-tab') === tabId);
    });

    if (tabId === 'tab-overview') loadOverviewData();
    else if (tabId === 'tab-movies') loadAdminMovies(admCurrentPage);
    else if (tabId === 'tab-explorer') browseNasPath(currentNasSubpath);
    else if (tabId === 'tab-nas-config') { loadNasConfig(); loadAutoScanConfig(); }
    else if (tabId === 'tab-actresses') loadAdminActresses();
    else if (tabId === 'tab-metadata') pollMetadataStatus();
    else if (tabId === 'tab-health') runHealthAudit();
    else if (tabId === 'tab-users') { loadAdminUsers(); loadSecurityAuditLogs(); }
}

function switchAdminMobileTab(tabId) {
    const topBtn = document.querySelector(`.admin-tab[data-tab="${tabId}"]`);
    switchAdminTab(tabId, topBtn);
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ==================== TAB 1: OVERVIEW & NAS HEALTH ====================

async function loadOverviewData() {
    try {
        const [nasRes, statsRes] = await Promise.all([
            fetch('/api/nas-status'),
            fetch('/api/stats')
        ]);
        const [nas, stats] = await Promise.all([safeJson(nasRes), safeJson(statsRes)]);

        const dot = $id('adm-nas-dot');
        const badge = $id('ov-nas-badge');
        if (nas.status === 'online') {
            if (dot) dot.className = 'status-indicator';
            if (badge) { badge.className = 'tag tag-sub'; badge.innerText = 'ONLINE'; }
        } else {
            if (dot) dot.className = 'status-indicator offline';
            if (badge) { badge.className = 'tag tag-uncen'; badge.innerText = 'OFFLINE'; }
        }

        const nasUrlEl = $id('ov-nas-url');
        if (nasUrlEl && nas.synology_url) {
            nasUrlEl.href = nas.synology_url;
            nasUrlEl.innerText = nas.synology_url;
        }
        const httpEl = $id('ov-http-status');
        if (httpEl) {
            httpEl.innerHTML = nas.http_connected
                ? `<span style="color:var(--success);">เชื่อมต่อสำเร็จ (${nas.webapi_ready ? 'WebAPI พร้อมใช้งาน' : 'DSM Online'})</span>`
                : '<span style="color:var(--text-muted);">ไม่ได้เชื่อมต่อ</span>';
        }
        const smbEl = $id('ov-smb-status');
        if (smbEl) {
            smbEl.innerHTML = nas.smb_connected
                ? '<span style="color:var(--success);">Mounted พร้อมใช้งาน</span>'
                : '<span style="color:var(--accent);">ไม่พบไดรฟ์</span>';
        }
        setText('ov-ping', `${nas.ping_ms ?? 0} ms`);
        setText('ov-media-path', nas.media_path || '-');

        if (nas.storage && nas.storage.available) {
            const pct = Math.max(0, Math.min(100, Number(nas.storage.percent_used) || 0));
            setText('ov-storage-pct', `ใช้งาน ${pct}%`);
            const bar = $id('ov-storage-bar');
            if (bar) bar.style.width = `${pct}%`;
            setText('ov-disk-total', `${nas.storage.total_tb} TB`);
            setText('ov-disk-used', `${nas.storage.used_tb} TB`);
            setText('ov-disk-free', `${nas.storage.free_tb} TB`);
        } else {
            setText('ov-storage-pct', 'N/A');
        }

        setText('ov-lib-size', `${stats.total_tb || 0} TB (${(stats.total_movies || 0).toLocaleString()} เรื่อง)`);
        setText('ov-last-scan', stats.last_scan || '-');
    } catch (e) {
        console.error('Failed to load overview:', e);
    }
}

async function runMaintenance(taskName) {
    try {
        showAdminToast('กำลังดำเนินการ...');
        const res = await fetch('/api/admin/maintenance', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ task: taskName })
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(data.message || 'ดำเนินการเสร็จสิ้น');
            loadOverviewData();
        } else {
            showAdminToast(data.error || 'เกิดข้อผิดพลาด', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function adminTriggerScan() {
    const btn = $id('adm-btn-scan');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner"></span> <span>กำลังสแกน...</span>';
    }
    try {
        const res = await fetch('/api/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        await safeJson(res);
        showAdminToast('เริ่มการสแกนไฟล์ภาพยนตร์บน Synology NAS แล้ว');
    } catch (e) {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = ADM_SCAN_BTN_IDLE_HTML;
        }
        showAdminToast(e.message, true);
    }
}

async function pollAdminScanStatus() {
    if (document.hidden || adminScanPollInFlight) return;
    const btn = $id('adm-btn-scan');
    if (!btn) return;
    adminScanPollInFlight = true;
    try {
        const res = await fetch('/api/scan-status');
        if (!res.ok) return;
        const data = await res.json();
        if (data.is_scanning) {
            btn.disabled = true;
            btn.innerHTML = `<span class="spinner"></span> <span>สแกน ${Number(data.progress_percent) || 0}%</span>`;
        } else if (btn.disabled) {
            btn.disabled = false;
            btn.innerHTML = ADM_SCAN_BTN_IDLE_HTML;
            showAdminToast(`สแกนเสร็จสิ้น พบทั้งหมด ${Number(data.total_found) || 0} เรื่อง`);
            loadOverviewData();
            loadAdminMovies(admCurrentPage);
        }
    } catch (e) {
    } finally {
        adminScanPollInFlight = false;
    }
}

// ==================== TAB 2: MOVIE & METADATA MANAGER ====================

async function loadAdminMovies(page = 1) {
    const tbody = $id('adm-movies-tbody');
    if (!tbody) return;

    admCurrentPage = Math.max(1, Number(page) || 1);
    const searchEl = $id('adm-movie-search');
    const filterEl = $id('adm-movie-filter');
    const sortEl = $id('adm-movie-sort');
    const search = searchEl ? searchEl.value.trim() : '';
    const filter = filterEl ? filterEl.value : '';
    const sort = sortEl ? sortEl.value : 'newest';

    const params = new URLSearchParams({
        page: admCurrentPage,
        per_page: 25,
        include_hidden: '1',
        sort
    });
    if (search) params.set('search', search);
    if (filter === 'sub_thai') params.set('sub_thai', '1');
    if (filter === 'uncensored') params.set('uncensored', '1');

    if (admMoviesAbortController) admMoviesAbortController.abort();
    const controller = new AbortController();
    admMoviesAbortController = controller;

    try {
        const res = await fetch(`/api/movies?${params.toString()}`, { signal: controller.signal });
        const data = await safeJson(res);
        if (controller.signal.aborted) return;

        admMoviesCache = {};
        selectedMovieIds.clear();
        updateBatchBar();
        const checkAll = $id('adm-check-all');
        if (checkAll) checkAll.checked = false;

        const pag = $id('adm-movies-pagination');
        if (!data.movies || data.movies.length === 0) {
            tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:32px; color:var(--text-muted);">ไม่พบข้อมูลภาพยนตร์</td></tr>';
            if (pag) pag.innerHTML = '';
            return;
        }

        tbody.innerHTML = data.movies.map((m) => {
            admMoviesCache[m.id] = m;
            const safeIdUrl = encodeURIComponent(m.id);
            const safeIdJs = escapeJs(m.id);
            const safeIdAttr = escapeHtml(m.id);
            return `
                <tr style="${m.is_hidden ? 'opacity:0.45;' : ''}">
                    <td>
                        <input type="checkbox" class="adm-row-check" value="${safeIdAttr}" onchange="toggleMovieSelection('${safeIdJs}', this.checked)">
                    </td>
                    <td>
                        <a href="/player/${safeIdUrl}" target="_blank">
                            <img src="/poster/${safeIdUrl}" loading="lazy" decoding="async" style="width:68px; height:42px; object-fit:cover; border-radius:4px; background:#0d0f17; display:block;" alt="">
                        </a>
                    </td>
                    <td>
                        <div style="font-weight:600; color:#fff;">
                            ${m.code ? `<span class="tag tag-code" style="margin-right:6px;">${escapeHtml(m.code)}</span>` : ''}
                            <span>${escapeHtml(m.title)}</span>
                        </div>
                        <div style="font-size:11px; color:var(--text-muted); font-family:'JetBrains Mono',monospace; margin-top:2px;">${escapeHtml(m.file_name)}</div>
                    </td>
                    <td>${escapeHtml(m.actress)}</td>
                    <td>
                        <div>${escapeHtml(m.collection)}</div>
                        <div style="font-size:11px; color:var(--text-muted); font-family:'JetBrains Mono',monospace;">${escapeHtml((m.file_date || '').slice(0, 16))}</div>
                    </td>
                    <td>
                        <div>${escapeHtml(m.size_fmt || '')}</div>
                        <div style="font-size:11px; color:var(--text-muted);">${escapeHtml(m.quality)}</div>
                    </td>
                    <td>
                        <div style="display:flex; gap:4px; flex-wrap:wrap;">
                            ${m.has_sub_thai ? '<span class="tag tag-sub">ซับไทย</span>' : ''}
                            ${m.is_uncensored ? '<span class="tag tag-uncen">ไร้เซ็น</span>' : ''}
                            ${m.is_hidden ? '<span class="tag tag-quality">ซ่อน</span>' : ''}
                        </div>
                    </td>
                    <td style="text-align:right; white-space:nowrap;">
                        <a href="/player/${safeIdUrl}" target="_blank" class="btn btn-sm">เล่น</a>
                        <button type="button" class="btn btn-sm" onclick="openEditModal('${safeIdJs}')">แก้ไข</button>
                    </td>
                </tr>
            `;
        }).join('');

        if (pag) {
            pag.innerHTML = `
                <div style="font-size:12.5px; color:var(--text-muted);">หน้า ${data.page} / ${data.total_pages} (รวม ${(Number(data.total) || 0).toLocaleString()} เรื่อง)</div>
                <div class="page-numbers">
                    <button type="button" class="page-btn" ${data.page <= 1 ? 'disabled' : ''} onclick="loadAdminMovies(${data.page - 1})">ก่อนหน้า</button>
                    <button type="button" class="page-btn" ${data.page >= data.total_pages ? 'disabled' : ''} onclick="loadAdminMovies(${data.page + 1})">ถัดไป</button>
                </div>
            `;
        }
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        console.error('Failed to load admin movies:', e);
    }
}

function toggleSelectAllMovies(checked) {
    document.querySelectorAll('.adm-row-check').forEach((cb) => {
        cb.checked = checked;
        if (checked) selectedMovieIds.add(cb.value);
        else selectedMovieIds.delete(cb.value);
    });
    updateBatchBar();
}

function toggleMovieSelection(id, checked) {
    if (checked) selectedMovieIds.add(id);
    else selectedMovieIds.delete(id);
    updateBatchBar();
}

function updateBatchBar() {
    const bar = $id('batch-bar');
    const countEl = $id('batch-count');
    if (!bar) return;
    if (selectedMovieIds.size > 0) {
        bar.style.display = 'flex';
        if (countEl) countEl.innerText = `เลือก ${selectedMovieIds.size} รายการ`;
    } else {
        bar.style.display = 'none';
    }
}

async function batchPromptActress() {
    const newActress = prompt('ระบุชื่อนางเอกสำหรับรายการที่เลือกทั้งหมด:');
    if (!newActress || !newActress.trim()) return;
    await executeBatchAction('set_actress', newActress.trim());
}

async function batchSetFlag(action, val) {
    await executeBatchAction(action, val);
}

async function batchDeleteSelected() {
    if (!confirm(`ยืนยันการลบรายการที่เลือกจำนวน ${selectedMovieIds.size} รายการออกจากฐานข้อมูล? (ไม่ลบไฟล์จริงบน NAS)`)) return;
    await executeBatchAction('delete_db', true);
}

async function executeBatchAction(action, value) {
    if (selectedMovieIds.size === 0) return;
    try {
        const res = await fetch('/api/admin/movies/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                movie_ids: Array.from(selectedMovieIds),
                action,
                value
            })
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(`อัปเดตสำเร็จ ${data.affected} รายการ`);
            loadAdminMovies(admCurrentPage);
        } else {
            showAdminToast(data.error || 'ดำเนินการไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

function openEditModal(id) {
    const m = admMoviesCache[id];
    const modal = $id('edit-movie-modal');
    if (!m || !modal) return;
    setVal('edit-movie-id', m.id);
    setVal('edit-code', m.code || '');
    setVal('edit-actress', m.actress || '');
    setVal('edit-title', m.title || '');
    setVal('edit-collection', m.collection || '');
    setVal('edit-quality', m.quality || '1080p FHD');
    setVal('edit-tags', m.tags || '');
    setVal('edit-description', m.description || '');

    const subEl = $id('edit-sub-thai');
    if (subEl) subEl.checked = Boolean(m.has_sub_thai);
    const uncenEl = $id('edit-uncensored');
    if (uncenEl) uncenEl.checked = Boolean(m.is_uncensored);
    const hiddenEl = $id('edit-hidden');
    if (hiddenEl) hiddenEl.checked = Boolean(m.is_hidden);
    const preview = $id('edit-poster-preview');
    if (preview) preview.src = `/poster/${encodeURIComponent(m.id)}?t=${Date.now()}`;

    modal.classList.add('open', 'is-active');
}

function closeEditModal() {
    const modal = $id('edit-movie-modal');
    if (modal) modal.classList.remove('open', 'is-active');
}

async function adminFetchSingleMovieMeta() {
    const idEl = $id('edit-movie-id');
    const id = idEl ? idEl.value : '';
    const btn = $id('btn-edit-fetch-meta');
    if (!id) return;
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'กำลังค้นหา...';
    }
    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(id)}/fetch-metadata`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        const data = await safeJson(res);
        if (data.success && data.metadata) {
            const meta = data.metadata;
            if (meta.title) setVal('edit-title', meta.title);
            if (meta.tags) setVal('edit-tags', meta.tags);
            const actressEl = $id('edit-actress');
            if (actressEl && meta.actress && (!actressEl.value || actressEl.value === 'Unknown Actress')) {
                actressEl.value = meta.actress;
            }
            if (meta.description) setVal('edit-description', meta.description);
            showAdminToast(`ดึงข้อมูล ${meta.code || ''} สำเร็จ`);
            loadAdminMovies(admCurrentPage);
        } else {
            showAdminToast(data.error || 'ไม่พบข้อมูลบนอินเทอร์เน็ตสำหรับรหัสนี้', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = '🌐 ดึงเรื่องย่อ & ข้อมูลจากเน็ต';
        }
    }
}

async function saveMovieEdits() {
    const idEl = $id('edit-movie-id');
    const id = idEl ? idEl.value : '';
    if (!id) return;
    const descEl = $id('edit-description');
    const payload = {
        code: ($id('edit-code') || {}).value || '',
        actress: ($id('edit-actress') || {}).value || '',
        title: ($id('edit-title') || {}).value || '',
        collection: ($id('edit-collection') || {}).value || '',
        quality: ($id('edit-quality') || {}).value || '',
        tags: ($id('edit-tags') || {}).value || '',
        description: descEl ? descEl.value : undefined,
        has_sub_thai: Boolean(($id('edit-sub-thai') || {}).checked),
        is_uncensored: Boolean(($id('edit-uncensored') || {}).checked),
        is_hidden: Boolean(($id('edit-hidden') || {}).checked)
    };

    try {
        const res = await fetch(`/api/admin/movie/${encodeURIComponent(id)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast('บันทึกการแก้ไขเรียบร้อยแล้ว');
            closeEditModal();
            loadAdminMovies(admCurrentPage);
        } else {
            showAdminToast(data.error || 'เกิดข้อผิดพลาด', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function adminCapturePosterAtSec() {
    const id = ($id('edit-movie-id') || {}).value || '';
    if (!id) return;
    const sec = parseFloat(($id('edit-capture-sec') || {}).value || 180);
    showAdminToast('กำลังดึงภาพปกด้วย FFmpeg...');
    try {
        const res = await fetch(`/api/movie/${encodeURIComponent(id)}/capture-poster`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timestamp_sec: isNaN(sec) ? 180 : sec })
        });
        const data = await safeJson(res);
        if (data.success) {
            const preview = $id('edit-poster-preview');
            if (preview) preview.src = `/poster/${encodeURIComponent(id)}?t=${Date.now()}`;
            showAdminToast('อัปเดตรูปปกสำเร็จ');
        } else {
            showAdminToast(data.error || 'ไม่สามารถดึงปกได้', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

function adminUploadCustomPoster(input) {
    if (!input || !input.files || !input.files[0]) return;
    const id = ($id('edit-movie-id') || {}).value || '';
    if (!id) return;
    const file = input.files[0];
    const reader = new FileReader();
    reader.onload = async (e) => {
        try {
            const res = await fetch(`/api/movie/${encodeURIComponent(id)}/capture-poster`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ image_base64: e.target.result })
            });
            const data = await safeJson(res);
            if (data.success) {
                const preview = $id('edit-poster-preview');
                if (preview) preview.src = `/poster/${encodeURIComponent(id)}?t=${Date.now()}`;
                showAdminToast('อัปโหลดรูปปกสำเร็จ');
            } else {
                showAdminToast(data.error || 'อัปโหลดล้มเหลว', true);
            }
        } catch (err) {
            showAdminToast(err.message || 'อัปโหลดล้มเหลว', true);
        } finally {
            input.value = '';
        }
    };
    reader.readAsDataURL(file);
}

async function adminDeleteMovie(deletePhysical = false) {
    const id = ($id('edit-movie-id') || {}).value || '';
    if (!id) return;
    if (!confirm('ยืนยันการลบรายการนี้ออกจากฐานข้อมูล?')) return;
    try {
        const res = await fetch(`/api/admin/movie/${encodeURIComponent(id)}?delete_file=${deletePhysical ? '1' : '0'}`, { method: 'DELETE' });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast('ลบรายการเรียบร้อยแล้ว');
            closeEditModal();
            loadAdminMovies(admCurrentPage);
        } else {
            showAdminToast(data.error || 'ลบรายการไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

// ==================== TAB 3: NAS FILE EXPLORER ====================

async function browseNasPath(subpath = '') {
    currentNasSubpath = subpath || '';
    setText('nas-current-path', '/' + currentNasSubpath);
    const tbody = $id('nas-explorer-tbody');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:24px;"><span class="spinner"></span></td></tr>';

    if (nasBrowseAbortController) nasBrowseAbortController.abort();
    const controller = new AbortController();
    nasBrowseAbortController = controller;

    try {
        const res = await fetch(`/api/admin/nas-browse?subpath=${encodeURIComponent(currentNasSubpath)}`, { signal: controller.signal });
        const data = await safeJson(res);
        if (controller.signal.aborted) return;

        if (!data.success) {
            tbody.innerHTML = `<tr><td colspan="4" style="color:var(--accent); text-align:center; padding:24px;">${escapeHtml(data.error || 'ไม่สามารถเปิดโฟลเดอร์ได้')}</td></tr>`;
            return;
        }

        setText('nas-browse-mode', data.mode === 'local_smb' ? 'SMB / Mounted Path' : 'Synology FileStation API');

        if (!data.items || data.items.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:24px; color:var(--text-muted);">โฟลเดอร์ว่างเปล่า</td></tr>';
            return;
        }

        tbody.innerHTML = data.items.map((item) => {
            if (item.is_dir) {
                return `
                    <tr style="cursor:pointer;" onclick="browseNasPath('${escapeJs(item.rel_path)}')">
                        <td style="font-weight:600; color:#fff;">📁 ${escapeHtml(item.name)}</td>
                        <td><span class="tag tag-quality">Folder</span></td>
                        <td>-</td>
                        <td style="color:var(--text-muted);">${escapeHtml(item.modified || '-')}</td>
                    </tr>
                `;
            }
            return `
                <tr>
                    <td style="color:var(--text-primary);">${escapeHtml(item.name)}</td>
                    <td><span class="tag tag-code">${escapeHtml(item.ext || 'file')}</span></td>
                    <td>${escapeHtml(item.size_fmt || '-')}</td>
                    <td style="color:var(--text-muted);">${escapeHtml(item.modified || '-')}</td>
                </tr>
            `;
        }).join('');
    } catch (e) {
        if (e && e.name === 'AbortError') return;
        tbody.innerHTML = `<tr><td colspan="4" style="color:var(--accent); text-align:center; padding:24px;">${escapeHtml(e.message)}</td></tr>`;
    }
}

function browseNasUp() {
    if (!currentNasSubpath) return;
    const parts = currentNasSubpath.split('/').filter(Boolean);
    parts.pop();
    browseNasPath(parts.join('/'));
}

// ==================== TAB 4: NAS CONNECTION CONFIG ====================

function updateNasDeviceTokenBadge(hasToken) {
    const badge = $id('nas-device-token-badge');
    if (!badge) return;
    if (hasToken) {
        badge.style.display = 'inline-flex';
        badge.className = 'tag tag-sub';
        badge.innerText = '✓ ผูก 2FA Device Token แล้ว';
    } else {
        badge.style.display = 'none';
    }
}

async function loadNasConfig() {
    try {
        const res = await fetch('/api/admin/nas-config');
        const data = await safeJson(res);
        const cfg = data.config || {};
        const status = data.status || {};

        setVal('cfg-nas-mode', cfg.nas_mode || 'auto');
        setVal('cfg-nas-protocol', cfg.nas_protocol || 'http');
        setVal('cfg-nas-host', cfg.nas_host || '192.168.0.19');
        setVal('cfg-nas-port', cfg.nas_port || 5000);
        setVal('cfg-nas-local-path', cfg.nas_local_path || '');
        setVal('cfg-nas-unc-path', cfg.nas_unc_path || '');
        setVal('cfg-nas-username', cfg.nas_username || '');
        setVal('cfg-nas-password', cfg.nas_password || '');
        setVal('cfg-nas-share-path', cfg.nas_share_path || '/Share File/Bittorrent/Movie/Japan');

        const hasDeviceId = Boolean(status.has_device_id || cfg.has_device_id);
        updateNasDeviceTokenBadge(hasDeviceId);
    } catch (e) {}
}

async function saveNasConfiguration() {
    const payload = {
        nas_mode: ($id('cfg-nas-mode') || {}).value || 'auto',
        nas_protocol: ($id('cfg-nas-protocol') || {}).value || 'http',
        nas_host: (($id('cfg-nas-host') || {}).value || '').trim(),
        nas_port: ($id('cfg-nas-port') || {}).value || 5000,
        nas_local_path: (($id('cfg-nas-local-path') || {}).value || '').trim(),
        nas_unc_path: (($id('cfg-nas-unc-path') || {}).value || '').trim(),
        nas_username: (($id('cfg-nas-username') || {}).value || '').trim(),
        nas_password: ($id('cfg-nas-password') || {}).value || '',
        nas_share_path: (($id('cfg-nas-share-path') || {}).value || '').trim()
    };

    try {
        const res = await fetch('/api/admin/nas-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast('บันทึกการตั้งค่าการเชื่อมต่อ Synology NAS เรียบร้อยแล้ว');
            loadOverviewData();
        } else {
            showAdminToast(data.error || 'บันทึกการตั้งค่าไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function testSynologyWebApi() {
    const resultBox = $id('webapi-test-result');
    if (resultBox) {
        resultBox.style.display = 'block';
        resultBox.style.color = 'var(--text-secondary)';
        resultBox.innerText = 'กำลังเชื่อมต่อกับ Synology DSM WebAPI...';
    }

    const otpEl = $id('cfg-nas-otp');
    const otpCode = otpEl ? otpEl.value.trim() : '';

    const payload = {
        nas_protocol: ($id('cfg-nas-protocol') || {}).value || 'http',
        nas_host: (($id('cfg-nas-host') || {}).value || '').trim(),
        nas_port: ($id('cfg-nas-port') || {}).value || 5000,
        nas_username: (($id('cfg-nas-username') || {}).value || '').trim(),
        nas_password: ($id('cfg-nas-password') || {}).value || ''
    };
    if (otpCode) {
        payload.otp_code = otpCode;
    }

    try {
        const res = await fetch('/api/admin/nas-test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await safeJson(res);
        if (data.success) {
            if (otpEl) otpEl.value = '';
            if (data.has_device_id || (data.status && data.status.has_device_id) || otpCode) {
                updateNasDeviceTokenBadge(true);
            }
            if (resultBox) {
                const shareNames = (data.shares || []).map((s) => s.path).join(', ');
                resultBox.style.color = 'var(--success)';
                resultBox.innerText = `เชื่อมต่อสำเร็จ! พบ Shared Folders บน NAS: ${shareNames}`;
            }
        } else if (resultBox) {
            resultBox.style.color = 'var(--accent)';
            resultBox.innerText = `ผลการทดสอบ: ${data.error || 'ไม่สำเร็จ'}`;
        }
    } catch (e) {
        if (resultBox) {
            resultBox.style.color = 'var(--accent)';
            resultBox.innerText = `เกิดข้อผิดพลาด: ${e.message}`;
        }
    }
}

// ==================== AUTO-SCAN SCHEDULER ====================

async function loadAutoScanConfig() {
    try {
        const res = await fetch('/api/admin/auto-scan/status');
        const data = await safeJson(res);
        updateAutoScanUI(data);
    } catch (e) {}
}

async function pollAutoScanStatus() {
    if (document.hidden || autoScanPollInFlight) return;
    autoScanPollInFlight = true;
    try {
        const res = await fetch('/api/admin/auto-scan/status');
        if (!res.ok) return;
        const data = await res.json();
        updateAutoScanUI(data);
    } catch (e) {
    } finally {
        autoScanPollInFlight = false;
    }
}

function updateAutoScanUI(d) {
    if (!d) return;
    const enabledSelect = $id('cfg-autoscan-enabled');
    const intervalSelect = $id('cfg-autoscan-interval');
    const badge = $id('auto-scan-status-badge');
    const lastRun = $id('autoscan-last-run');
    const nextRun = $id('autoscan-next-run');
    const lastSummary = $id('autoscan-last-summary');
    const nowBtn = $id('btn-autoscan-now');

    if (enabledSelect && !enabledSelect.dataset.userEdited) {
        enabledSelect.value = d.enabled ? '1' : '0';
    }
    if (intervalSelect && !intervalSelect.dataset.userEdited) {
        intervalSelect.value = String(d.interval_minutes || 60);
    }

    if (badge) {
        if (d.is_scanning) {
            badge.className = 'tag tag-code';
            badge.style.color = '#38bdf8';
            badge.innerText = `กำลังสแกน... (${d.scan_progress || 0}%)`;
        } else if (d.enabled) {
            badge.className = 'tag tag-sub';
            badge.style.color = '#10b981';
            badge.innerText = `เปิดใช้งาน (ทุก ${d.interval_minutes} นาที)`;
        } else {
            badge.className = 'tag';
            badge.style.color = 'var(--text-muted)';
            badge.innerText = 'ปิดการทำงาน';
        }
    }

    if (lastRun) lastRun.innerText = d.last_run || '-';
    if (nextRun) {
        if (!d.enabled) {
            nextRun.innerText = 'ปิดอยู่';
            nextRun.style.color = 'var(--text-muted)';
        } else if (d.is_scanning) {
            nextRun.innerText = 'กำลังประมวลผล...';
            nextRun.style.color = '#38bdf8';
        } else if (d.seconds_left > 0) {
            const min = Math.floor(d.seconds_left / 60);
            const sec = d.seconds_left % 60;
            nextRun.innerText = `${d.next_run} (อีก ${min} น. ${sec} วิ)`;
            nextRun.style.color = 'var(--info)';
        } else {
            nextRun.innerText = d.next_run || '-';
        }
    }
    if (lastSummary) lastSummary.innerText = d.last_summary || '-';
    if (nowBtn) nowBtn.disabled = Boolean(d.is_scanning);
}

async function saveAutoScanConfig() {
    const enabledEl = $id('cfg-autoscan-enabled');
    const intervalEl = $id('cfg-autoscan-interval');
    const enabled = enabledEl ? enabledEl.value === '1' : false;
    const interval = intervalEl ? (parseInt(intervalEl.value, 10) || 60) : 60;

    try {
        const res = await fetch('/api/admin/auto-scan/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled, interval_minutes: interval })
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(data.message || 'บันทึกการตั้งค่าสแกนอัตโนมัติแล้ว');
            if (enabledEl) delete enabledEl.dataset.userEdited;
            if (intervalEl) delete intervalEl.dataset.userEdited;
            updateAutoScanUI(data.config);
        } else {
            showAdminToast(data.error || 'เกิดข้อผิดพลาด', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function triggerImmediateAutoScan() {
    const btn = $id('btn-autoscan-now');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/admin/auto-scan/run-now', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        const data = await safeJson(res);
        showAdminToast(data.message || 'เริ่มการสแกนทันทีแล้ว');
        pollAutoScanStatus();
    } catch (e) {
        showAdminToast(e.message, true);
        if (btn) btn.disabled = false;
    }
}

// ==================== TAB 5: ACTRESS MANAGER ====================

async function loadAdminActresses() {
    const tbody = $id('adm-actresses-tbody');
    if (!tbody) return;
    try {
        const res = await fetch('/api/actresses');
        const data = await safeJson(res);

        tbody.innerHTML = (data.actresses || []).map((a) => {
            const gb = ((a.total_size || 0) / (1024 ** 3)).toFixed(1) + ' GB';
            const count = a.movie_count ?? a.count ?? 0;
            return `
                <tr>
                    <td>
                        <img src="/poster/${encodeURIComponent(a.sample_movie_id || '')}" loading="lazy" decoding="async" style="width:38px; height:38px; border-radius:50%; object-fit:cover; background:var(--bg-elevated);" alt="">
                    </td>
                    <td style="font-weight:600; color:#fff;">${escapeHtml(a.actress)}</td>
                    <td>${Number(count) || 0} เรื่อง</td>
                    <td>${escapeHtml(gb)}</td>
                    <td style="text-align:right;">
                        <button type="button" class="btn btn-sm" onclick="promptRenameActress('${escapeJs(a.actress)}')">เปลี่ยนชื่อ / รวมชื่อ</button>
                    </td>
                </tr>
            `;
        }).join('');
    } catch (e) {}
}

async function promptRenameActress(oldName) {
    const newName = prompt(`ระบุชื่อใหม่สำหรับ "${oldName}" (หากใส่ชื่อที่มีอยู่แล้ว ระบบจะรวมผลงานเข้าด้วยกันอัตโนมัติ):`, oldName);
    if (!newName || !newName.trim() || newName.trim() === oldName) return;

    try {
        const res = await fetch('/api/admin/actress/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ old_name: oldName, new_name: newName.trim() })
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(`เปลี่ยนชื่อสำเร็จ (${data.affected} เรื่อง)`);
            loadAdminActresses();
        } else {
            showAdminToast(data.error || 'เปลี่ยนชื่อไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

function showAdminToast(msg, isError = false) {
    let toast = $id('adm-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'adm-toast';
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

// ==================== JAV METADATA BATCH FETCHER ====================

async function startBatchMetadataFetch() {
    const btn = $id('btn-batch-fetch');
    const stopBtn = $id('btn-stop-meta-fetch');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/admin/metadata/batch-fetch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ limit: 1000 })
        });
        const data = await safeJson(res);
        showAdminToast(data.message || 'เริ่มดึงข้อมูลเรื่องย่อในเบื้องหลังแล้ว');
        if (stopBtn) stopBtn.style.display = 'inline-flex';
        pollMetadataStatus();
        if (!metadataPollTimer) metadataPollTimer = setInterval(pollMetadataStatus, 2000);
    } catch (e) {
        if (btn) btn.disabled = false;
        showAdminToast(e.message, true);
    }
}

async function stopBatchMetadataFetch() {
    try {
        const res = await fetch('/api/admin/metadata/stop', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        await safeJson(res);
        showAdminToast('ส่งคำสั่งหยุดการดึงข้อมูลแล้ว');
        pollMetadataStatus();
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function pollMetadataStatus() {
    if (document.hidden || metadataPollInFlight) return;
    metadataPollInFlight = true;
    try {
        const res = await fetch('/api/admin/metadata/status');
        const d = await safeJson(res);

        const badge = $id('meta-fetch-status-badge');
        const stateEl = $id('meta-task-state');
        const countEl = $id('meta-fetched-count');
        const pctEl = $id('meta-progress-pct');
        const barEl = $id('meta-progress-bar');
        const btn = $id('btn-batch-fetch');
        const stopBtn = $id('btn-stop-meta-fetch');
        const term = $id('meta-log-terminal');

        const isRunning = Boolean(d.is_fetching || d.running);
        const processed = d.current !== undefined ? d.current : (d.processed || 0);
        const total = d.total || 0;
        const successCount = d.success !== undefined ? d.success : (d.success_count || 0);

        if (isRunning) {
            if (badge) { badge.innerText = 'กำลังทำงาน...'; badge.style.color = '#38bdf8'; }
            if (stateEl) stateEl.innerText = `กำลังดึง ${d.current_code || '...'}`;
            if (btn) btn.disabled = true;
            if (stopBtn) stopBtn.style.display = 'inline-flex';
            if (!metadataPollTimer) metadataPollTimer = setInterval(pollMetadataStatus, 2000);
        } else {
            if (badge) { badge.innerText = 'ว่าง (Idle)'; badge.style.color = 'var(--text-muted)'; }
            if (stateEl) stateEl.innerText = total > 0 ? 'เสร็จสิ้น' : 'ว่าง (Idle)';
            if (btn) btn.disabled = false;
            if (stopBtn) stopBtn.style.display = 'none';
            if (metadataPollTimer) {
                clearInterval(metadataPollTimer);
                metadataPollTimer = null;
            }
        }

        const pct = total > 0 ? Math.round((processed / total) * 100) : 0;
        if (countEl) countEl.innerText = `${successCount} / ${total} เรื่อง`;
        if (pctEl) pctEl.innerText = `${pct}% (${processed}/${total})`;
        if (barEl) barEl.style.width = `${pct}%`;

        if (term && Array.isArray(d.logs) && d.logs.length > 0) {
            term.innerHTML = d.logs.map((line) => `<div>${escapeHtml(line)}</div>`).join('');
            term.scrollTop = term.scrollHeight;
        }
    } catch (e) {
    } finally {
        metadataPollInFlight = false;
    }
}

// ==================== HEALTH AUDIT (DUPLICATE & CORRUPT CHECKER) ====================

async function runHealthAudit() {
    const dupCountEl = $id('audit-dup-count');
    const zeroCountEl = $id('audit-zero-count');
    const noActressEl = $id('audit-no-actress-count');
    const resultsBlock = $id('health-audit-results');
    const dupTbody = $id('audit-dup-tbody');
    const zeroTbody = $id('audit-zero-tbody');

    if (dupCountEl) dupCountEl.innerText = 'กำลังสแกน...';
    if (zeroCountEl) zeroCountEl.innerText = 'กำลังสแกน...';

    try {
        const res = await fetch('/api/admin/tools/health-check');
        const data = await safeJson(res);

        if (dupCountEl) dupCountEl.innerText = `${data.duplicate_codes_count || 0} รหัส`;
        if (zeroCountEl) zeroCountEl.innerText = `${data.zero_size_count || 0} ไฟล์`;
        if (noActressEl) noActressEl.innerText = `${data.missing_actress_count || 0} เรื่อง`;

        if (resultsBlock) resultsBlock.style.display = 'block';

        if (dupTbody) {
            if (!data.duplicates || data.duplicates.length === 0) {
                dupTbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:16px; color:var(--text-muted);">✓ ไม่พบรหัสภาพยนตร์ที่ซ้ำซ้อนใน NAS</td></tr>';
            } else {
                dupTbody.innerHTML = data.duplicates.map((d) => {
                    const itemsHtml = Array.isArray(d.items) && d.items.length > 0
                        ? d.items.map((item, idx) => `
                            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 0; ${idx > 0 ? 'border-top:1px dashed var(--border-subtle);' : ''}">
                                <div style="min-width:0;">
                                    <span class="tag tag-quality" style="font-size:10px;">${escapeHtml(item.quality || 'SD')}</span>
                                    <strong style="font-family:'JetBrains Mono',monospace; font-size:11px; color:var(--info); margin:0 4px;">${escapeHtml(item.size_fmt || '-')}</strong>
                                    <span style="font-size:11.5px; color:var(--text-primary); word-break:break-all;">${escapeHtml(item.file_name)}</span>
                                </div>
                                <div style="display:flex; gap:4px; flex-shrink:0;">
                                    <button type="button" class="btn btn-sm" style="height:24px; padding:0 8px; font-size:11px; color:var(--warning);" onclick="auditHideOrDeleteMovie('${escapeJs(item.id)}', 'hide')">ซ่อน</button>
                                    <button type="button" class="btn btn-sm" style="height:24px; padding:0 8px; font-size:11px; color:var(--accent);" onclick="auditHideOrDeleteMovie('${escapeJs(item.id)}', 'delete')">ลบ DB</button>
                                </div>
                            </div>
                        `).join('')
                        : escapeHtml(d.files || '-');

                    return `
                        <tr>
                            <td><strong style="color:var(--accent); font-family:'JetBrains Mono',monospace;">${escapeHtml(d.code)}</strong></td>
                            <td><span class="tag tag-sub">${Number(d.file_count) || 0} ไฟล์</span></td>
                            <td style="font-size:12px; font-family:'JetBrains Mono',monospace;">${escapeHtml(d.sizes || '-')}</td>
                            <td style="font-size:11.5px; color:var(--text-secondary);">${itemsHtml}</td>
                        </tr>`;
                }).join('');
            }
        }

        if (zeroTbody) {
            if (!data.zero_size_files || data.zero_size_files.length === 0) {
                zeroTbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:16px; color:var(--text-muted);">✓ ไม่พบไฟล์ 0 ไบต์ หรือไฟล์เสียในระบบ</td></tr>';
            } else {
                zeroTbody.innerHTML = data.zero_size_files.map((z) => `
                    <tr>
                        <td>${escapeHtml(z.code || '-')}</td>
                        <td style="font-weight:600; font-size:12px;">${escapeHtml(z.file_name)}</td>
                        <td style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(z.rel_path)}</td>
                        <td style="color:var(--accent); font-weight:700;">${escapeHtml(z.size_fmt || '0 B')}</td>
                    </tr>
                `).join('');
            }
        }
        showAdminToast('การตรวจสอบสุขภาพไฟล์เสร็จสมบูรณ์');
    } catch (e) {
        if (dupCountEl) dupCountEl.innerText = '-';
        if (zeroCountEl) zeroCountEl.innerText = '-';
        if (noActressEl) noActressEl.innerText = '-';
        showAdminToast(`ตรวจสอบไม่สำเร็จ: ${e.message}`, true);
    }
}

async function auditHideOrDeleteMovie(movieId, action) {
    const label = action === 'delete' ? 'ลบรายการนี้ออกจากฐานข้อมูล' : 'ซ่อนรายการนี้จากหน้าเว็บ';
    if (!confirm(`ยืนยันการ${label}? (ไฟล์ต้นฉบับบน NAS ยังอยู่ครบ)`)) return;
    try {
        const safeId = encodeURIComponent(movieId);
        if (action === 'delete') {
            const res = await fetch(`/api/admin/movie/${safeId}`, { method: 'DELETE' });
            const data = await safeJson(res);
            if (!data.success) throw new Error(data.error || 'ลบไม่สำเร็จ');
            showAdminToast('ลบรายการซ้ำออกจากฐานข้อมูลแล้ว');
        } else {
            const res = await fetch(`/api/admin/movie/${safeId}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ is_hidden: 1 })
            });
            const data = await safeJson(res);
            if (!data.success) throw new Error(data.error || 'ซ่อนไม่สำเร็จ');
            showAdminToast('ซ่อนรายการซ้ำเรียบร้อยแล้ว');
        }
        runHealthAudit();
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function importUserBackupJson(inputEl) {
    const file = inputEl && inputEl.files && inputEl.files[0];
    if (!file) return;
    try {
        const text = await file.text();
        const json = JSON.parse(text);
        const res = await fetch('/api/admin/backup/import-json', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(json)
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(data.message || 'นำเข้าข้อมูลสำรองสำเร็จ');
        } else {
            showAdminToast(data.error || 'นำเข้าข้อมูลไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(`ไฟล์ไม่ถูกต้อง: ${e.message}`, true);
    } finally {
        inputEl.value = '';
    }
}

async function loadPrivacyPinStatus() {
    const badge = $id('pin-status-badge');
    if (!badge) return;
    try {
        const res = await fetch('/api/admin/privacy-pin');
        const data = await safeJson(res);
        if (data.enabled) {
            badge.className = 'tag tag-sub';
            badge.innerText = 'เปิดใช้งานอยู่';
        } else {
            badge.className = 'tag';
            badge.innerText = 'ปิดอยู่';
        }
    } catch (e) {}
}

async function saveViewerPin() {
    const input = $id('adm-viewer-pin-input');
    const pin = (input ? input.value : '').trim();
    if (!pin) {
        showAdminToast('กรุณากรอก PIN 4-8 หลัก หรือกดปุ่มปิดล็อก', true);
        return;
    }
    try {
        const res = await fetch('/api/admin/privacy-pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin })
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(data.message || 'บันทึก PIN สำเร็จ');
            if (input) input.value = '';
            loadPrivacyPinStatus();
        } else {
            showAdminToast(data.error || 'บันทึก PIN ไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function clearViewerPin() {
    try {
        const res = await fetch('/api/admin/privacy-pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: '' })
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(data.message || 'ปิดล็อก PIN เรียบร้อยแล้ว');
            loadPrivacyPinStatus();
        } else {
            showAdminToast(data.error || 'ปิดล็อกไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

// ==================== USERS, ROLES & SECURITY AUDIT LOG ====================

async function loadAdminUsers() {
    const tbody = $id('admin-users-tbody');
    if (!tbody) return;
    try {
        const res = await fetch('/api/admin/users');
        const data = await safeJson(res);
        if (!data.success) throw new Error(data.error || 'โหลดข้อมูลผู้ใช้ไม่สำเร็จ');
        if (!data.users || !data.users.length) {
            tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">ยังไม่มีผู้ใช้ในระบบ</td></tr>';
            return;
        }
        tbody.innerHTML = data.users.map((u) => {
            const isAdm = u.role === 'admin';
            const active = Number(u.is_active) === 1;
            const nextRole = isAdm ? 'user' : 'admin';
            const uid = Number(u.id) || 0;
            const initial = (u.display_name || u.username || 'U').charAt(0).toUpperCase();
            return `
                <tr>
                    <td>#${uid}</td>
                    <td>
                        <div style="display:flex; align-items:center; gap:8px;">
                            <span style="width:24px; height:24px; border-radius:50%; background:${safeCssColor(u.avatar_color)}; color:#fff; display:inline-flex; align-items:center; justify-content:center; font-size:11px; font-weight:700;">
                                ${escapeHtml(initial)}
                            </span>
                            <strong>${escapeHtml(u.username)}</strong>
                        </div>
                    </td>
                    <td>${escapeHtml(u.display_name || '-')}</td>
                    <td>
                        <span class="tag" style="background:${isAdm ? 'rgba(229,9,20,0.2)' : 'rgba(14,165,233,0.18)'}; color:${isAdm ? '#ff6b6b' : '#38bdf8'};">
                            ${isAdm ? 'ADMIN' : 'USER'}
                        </span>
                    </td>
                    <td style="font-size:12px; color:var(--text-secondary);">
                        โปรด ${Number(u.fav_count) || 0} • ดู ${Number(u.hist_count) || 0} • ลิสต์ ${Number(u.playlist_count) || 0}
                    </td>
                    <td>
                        <span class="tag" style="background:${active ? 'rgba(16,185,129,0.18)' : 'rgba(239,68,68,0.18)'}; color:${active ? '#34d399' : '#f87171'};">
                            ${active ? 'ใช้งานปกติ' : 'ถูกระงับ'}
                        </span>
                    </td>
                    <td style="font-size:12px; color:var(--text-muted);">${escapeHtml(u.last_login || '-')}</td>
                    <td>
                        <div style="display:flex; gap:6px; flex-wrap:wrap;">
                            <button type="button" class="btn btn-sm" onclick="changeUserRole(${uid}, '${nextRole}')">
                                ${isAdm ? 'ลดเป็น User' : 'ตั้งเป็น Admin'}
                            </button>
                            <button type="button" class="btn btn-sm" onclick="toggleUserActive(${uid})" style="color:${active ? '#f87171' : '#34d399'};">
                                ${active ? 'ระงับ' : 'เปิดใช้'}
                            </button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#f87171;">${escapeHtml(e.message)}</td></tr>`;
    }
}

async function changeUserRole(uid, newRole) {
    try {
        const res = await fetch(`/api/admin/users/${encodeURIComponent(uid)}/role`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: newRole })
        });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(`เปลี่ยนสิทธิ์เป็น ${newRole.toUpperCase()} เรียบร้อย`);
            loadAdminUsers();
            loadSecurityAuditLogs();
        } else {
            showAdminToast(data.error || 'เปลี่ยนสิทธิ์ไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function toggleUserActive(uid) {
    try {
        const res = await fetch(`/api/admin/users/${encodeURIComponent(uid)}/toggle-active`, { method: 'POST' });
        const data = await safeJson(res);
        if (data.success) {
            showAdminToast(data.is_active ? 'เปิดใช้งานบัญชีแล้ว' : 'ระงับบัญชีแล้ว');
            loadAdminUsers();
            loadSecurityAuditLogs();
        } else {
            showAdminToast(data.error || 'อัปเดตสถานะไม่สำเร็จ', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function loadSecurityAuditLogs() {
    const tbody = $id('admin-audit-tbody');
    if (!tbody) return;
    try {
        const res = await fetch('/api/admin/audit-logs?limit=50');
        const data = await safeJson(res);
        if (!data.success) throw new Error(data.error || 'โหลด Log ไม่สำเร็จ');
        if (!data.logs || !data.logs.length) {
            tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-muted);">ยังไม่มีบันทึกเหตุการณ์</td></tr>';
            return;
        }
        tbody.innerHTML = data.logs.map((l) => `
            <tr>
                <td style="font-size:12px; white-space:nowrap;">${escapeHtml(l.created_at || '-')}</td>
                <td><span class="tag">${escapeHtml(l.event_type || '-')}</span></td>
                <td>${escapeHtml(l.username || '-')}</td>
                <td style="font-family:'JetBrains Mono',monospace; font-size:12px;">${escapeHtml(l.ip_address || '-')}</td>
                <td style="font-size:12px; color:var(--text-secondary);">${escapeHtml(l.detail || '-')}</td>
            </tr>
        `).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#f87171;">${escapeHtml(e.message)}</td></tr>`;
    }
}
