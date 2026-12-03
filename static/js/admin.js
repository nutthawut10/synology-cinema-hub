let admCurrentPage = 1;
let admMoviesCache = {};
let selectedMovieIds = new Set();
let currentNasSubpath = '';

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

    const searchInput = document.getElementById('adm-movie-search');
    if (searchInput) {
        searchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') loadAdminMovies(1);
        });
    }

    const cfgEnabled = document.getElementById('cfg-autoscan-enabled');
    if (cfgEnabled) cfgEnabled.addEventListener('change', () => { cfgEnabled.dataset.userEdited = 'true'; });
    const cfgInterval = document.getElementById('cfg-autoscan-interval');
    if (cfgInterval) cfgInterval.addEventListener('change', () => { cfgInterval.dataset.userEdited = 'true'; });

    setInterval(pollAdminScanStatus, 2500);
    setInterval(pollAutoScanStatus, 4000);
    pollMetadataStatus();
});

async function safeJson(res) {
    if (res.status === 401) {
        window.location.href = '/login?next=/admin';
        throw new Error('กรุณาเข้าสู่ระบบแอดมินใหม่');
    }
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch (err) {
        throw new Error(`เซิร์ฟเวอร์ตอบกลับผิดรูปแบบ (HTTP ${res.status})`);
    }
}

function switchAdminTab(tabId, btn) {
    document.querySelectorAll('.adm-tab-pane').forEach(p => p.style.display = 'none');
    document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
    const pane = document.getElementById(tabId);
    if (pane) pane.style.display = 'block';
    if (btn) {
        btn.classList.add('active');
    } else {
        const matchingTopTab = document.querySelector(`.admin-tab[data-tab="${tabId}"]`);
        if (matchingTopTab) matchingTopTab.classList.add('active');
    }

    // Sync mobile bottom nav active pill
    document.querySelectorAll('.mobile-bottom-nav .mob-nav-item[data-mob-tab]').forEach(item => {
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

function switchAdminMobileTab(tabId, mobBtn) {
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
        const nas = await nasRes.json();
        const stats = await statsRes.json();

        const dot = document.getElementById('adm-nas-dot');
        const badge = document.getElementById('ov-nas-badge');
        if (nas.status === 'online') {
            dot.className = 'status-indicator';
            badge.className = 'tag tag-sub';
            badge.innerText = 'ONLINE';
        } else {
            dot.className = 'status-indicator offline';
            badge.className = 'tag tag-uncen';
            badge.innerText = 'OFFLINE';
        }

        document.getElementById('ov-nas-url').href = nas.synology_url;
        document.getElementById('ov-nas-url').innerText = nas.synology_url;
        document.getElementById('ov-http-status').innerHTML = nas.http_connected
            ? `<span style="color:var(--success);">เชื่อมต่อสำเร็จ (${nas.webapi_ready ? 'WebAPI พร้อมใช้งาน' : 'DSM Online'})</span>`
            : `<span style="color:var(--text-muted);">ไม่ได้เชื่อมต่อ</span>`;
        document.getElementById('ov-smb-status').innerHTML = nas.smb_connected
            ? `<span style="color:var(--success);">Mounted พร้อมใช้งาน</span>`
            : `<span style="color:var(--accent);">ไม่พบไดรฟ์</span>`;
        document.getElementById('ov-ping').innerText = `${nas.ping_ms} ms`;
        document.getElementById('ov-media-path').innerText = nas.media_path || '-';

        // Storage capacity
        if (nas.storage && nas.storage.available) {
            document.getElementById('ov-storage-pct').innerText = `ใช้งาน ${nas.storage.percent_used}%`;
            document.getElementById('ov-storage-bar').style.width = `${nas.storage.percent_used}%`;
            document.getElementById('ov-disk-total').innerText = `${nas.storage.total_tb} TB`;
            document.getElementById('ov-disk-used').innerText = `${nas.storage.used_tb} TB`;
            document.getElementById('ov-disk-free').innerText = `${nas.storage.free_tb} TB`;
        } else {
            document.getElementById('ov-storage-pct').innerText = 'N/A';
        }

        document.getElementById('ov-lib-size').innerText = `${stats.total_tb} TB (${stats.total_movies} เรื่อง)`;
        document.getElementById('ov-last-scan').innerText = stats.last_scan || '-';
    } catch (e) {
        console.error(e);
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
        const data = await res.json();
        if (data.success) {
            showAdminToast(data.message);
            loadOverviewData();
        } else {
            showAdminToast(data.error || 'เกิดข้อผิดพลาด', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function adminTriggerScan() {
    const btn = document.getElementById('adm-btn-scan');
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> <span>กำลังสแกน...</span>`;
    try {
        const res = await fetch('/api/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        await safeJson(res);
        showAdminToast('เริ่มการสแกนไฟล์ภาพยนตร์บน Synology NAS แล้ว');
    } catch (e) {
        btn.disabled = false;
        showAdminToast(e.message, true);
    }
}

async function pollAdminScanStatus() {
    try {
        const res = await fetch('/api/scan-status');
        const data = await res.json();
        const btn = document.getElementById('adm-btn-scan');
        if (!btn) return;
        if (data.is_scanning) {
            btn.disabled = true;
            btn.innerHTML = `<span class="spinner"></span> <span>สแกน ${data.progress_percent}%</span>`;
        } else if (btn.disabled) {
            btn.disabled = false;
            btn.innerHTML = `<span>สแกนไฟล์จาก NAS</span>`;
            showAdminToast(`สแกนเสร็จสิ้น พบทั้งหมด ${data.total_found} เรื่อง`);
            loadOverviewData();
            loadAdminMovies(admCurrentPage);
        }
    } catch (e) {}
}

// ==================== TAB 2: MOVIE & METADATA MANAGER ====================

async function loadAdminMovies(page = 1) {
    admCurrentPage = page;
    const search = document.getElementById('adm-movie-search').value.trim();
    const filter = document.getElementById('adm-movie-filter').value;
    const sortEl = document.getElementById('adm-movie-sort');
    const sort = sortEl ? sortEl.value : 'newest';

    const params = new URLSearchParams({
        page,
        per_page: 25,
        include_hidden: '1',
        sort
    });
    if (search) params.set('search', search);
    if (filter === 'sub_thai') params.set('sub_thai', '1');
    if (filter === 'uncensored') params.set('uncensored', '1');

    try {
        const res = await fetch(`/api/movies?${params.toString()}`);
        const data = await res.json();
        const tbody = document.getElementById('adm-movies-tbody');
        admMoviesCache = {};
        selectedMovieIds.clear();
        updateBatchBar();
        document.getElementById('adm-check-all').checked = false;

        if (!data.movies || data.movies.length === 0) {
            tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:32px; color:var(--text-muted);">ไม่พบข้อมูลภาพยนตร์</td></tr>`;
            document.getElementById('adm-movies-pagination').innerHTML = '';
            return;
        }

        tbody.innerHTML = data.movies.map(m => {
            admMoviesCache[m.id] = m;
            return `
                <tr style="${m.is_hidden ? 'opacity:0.45;' : ''}">
                    <td>
                        <input type="checkbox" class="adm-row-check" value="${m.id}" onchange="toggleMovieSelection('${m.id}', this.checked)">
                    </td>
                    <td>
                        <a href="/player/${m.id}" target="_blank">
                            <img src="/poster/${m.id}" loading="lazy" style="width:68px; height:42px; object-fit:cover; border-radius:4px; background:#0d0f17; display:block;">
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
                        <div>${m.size_fmt}</div>
                        <div style="font-size:11px; color:var(--text-muted);">${escapeHtml(m.quality)}</div>
                    </td>
                    <td>
                        <div style="display:flex; gap:4px; flex-wrap:wrap;">
                            ${m.has_sub_thai ? `<span class="tag tag-sub">ซับไทย</span>` : ''}
                            ${m.is_uncensored ? `<span class="tag tag-uncen">ไร้เซ็น</span>` : ''}
                            ${m.is_hidden ? `<span class="tag tag-quality">ซ่อน</span>` : ''}
                        </div>
                    </td>
                    <td style="text-align:right; white-space:nowrap;">
                        <a href="/player/${m.id}" target="_blank" class="btn btn-sm">เล่น</a>
                        <button class="btn btn-sm" onclick="openEditModal('${m.id}')">แก้ไข</button>
                    </td>
                </tr>
            `;
        }).join('');

        // Render pagination
        const pag = document.getElementById('adm-movies-pagination');
        pag.innerHTML = `
            <div style="font-size:12.5px; color:var(--text-muted);">หน้า ${data.page} / ${data.total_pages} (รวม ${data.total.toLocaleString()} เรื่อง)</div>
            <div class="page-numbers">
                <button class="page-btn" ${data.page <= 1 ? 'disabled' : ''} onclick="loadAdminMovies(${data.page - 1})">ก่อนหน้า</button>
                <button class="page-btn" ${data.page >= data.total_pages ? 'disabled' : ''} onclick="loadAdminMovies(${data.page + 1})">ถัดไป</button>
            </div>
        `;
    } catch (e) {
        console.error(e);
    }
}

function toggleSelectAllMovies(checked) {
    document.querySelectorAll('.adm-row-check').forEach(cb => {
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
    const bar = document.getElementById('batch-bar');
    const countEl = document.getElementById('batch-count');
    if (selectedMovieIds.size > 0) {
        bar.style.display = 'flex';
        countEl.innerText = `เลือก ${selectedMovieIds.size} รายการ`;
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
        const data = await res.json();
        if (data.success) {
            showAdminToast(`อัปเดตสำเร็จ ${data.affected} รายการ`);
            loadAdminMovies(admCurrentPage);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

function openEditModal(id) {
    const m = admMoviesCache[id];
    if (!m) return;
    document.getElementById('edit-movie-id').value = m.id;
    document.getElementById('edit-code').value = m.code || '';
    document.getElementById('edit-actress').value = m.actress || '';
    document.getElementById('edit-title').value = m.title || '';
    document.getElementById('edit-collection').value = m.collection || '';
    document.getElementById('edit-quality').value = m.quality || '1080p FHD';
    document.getElementById('edit-tags').value = m.tags || '';
    const descEl = document.getElementById('edit-description');
    if (descEl) descEl.value = m.description || '';
    document.getElementById('edit-sub-thai').checked = Boolean(m.has_sub_thai);
    document.getElementById('edit-uncensored').checked = Boolean(m.is_uncensored);
    document.getElementById('edit-hidden').checked = Boolean(m.is_hidden);
    document.getElementById('edit-poster-preview').src = `/poster/${m.id}?t=${Date.now()}`;
    const modal = document.getElementById('edit-movie-modal');
    modal.classList.add('open', 'is-active');
}

function closeEditModal() {
    const modal = document.getElementById('edit-movie-modal');
    if (modal) modal.classList.remove('open', 'is-active');
}

async function adminFetchSingleMovieMeta() {
    const id = document.getElementById('edit-movie-id').value;
    const btn = document.getElementById('btn-edit-fetch-meta');
    if (!id) return;
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'กำลังค้นหา...';
    }
    try {
        const res = await fetch(`/api/movie/${id}/fetch-metadata`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        const data = await safeJson(res);
        if (data.success && data.metadata) {
            const meta = data.metadata;
            if (meta.title) document.getElementById('edit-title').value = meta.title;
            if (meta.tags) document.getElementById('edit-tags').value = meta.tags;
            if (meta.actress && (!document.getElementById('edit-actress').value || document.getElementById('edit-actress').value === 'Unknown Actress')) {
                document.getElementById('edit-actress').value = meta.actress;
            }
            const descEl = document.getElementById('edit-description');
            if (descEl && meta.description) descEl.value = meta.description;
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
    const id = document.getElementById('edit-movie-id').value;
    const descEl = document.getElementById('edit-description');
    const payload = {
        code: document.getElementById('edit-code').value,
        actress: document.getElementById('edit-actress').value,
        title: document.getElementById('edit-title').value,
        collection: document.getElementById('edit-collection').value,
        quality: document.getElementById('edit-quality').value,
        tags: document.getElementById('edit-tags').value,
        description: descEl ? descEl.value : undefined,
        has_sub_thai: document.getElementById('edit-sub-thai').checked,
        is_uncensored: document.getElementById('edit-uncensored').checked,
        is_hidden: document.getElementById('edit-hidden').checked
    };

    try {
        const res = await fetch(`/api/admin/movie/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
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
    const id = document.getElementById('edit-movie-id').value;
    const sec = parseFloat(document.getElementById('edit-capture-sec').value || 180);
    showAdminToast('กำลังดึงภาพปกด้วย FFmpeg...');
    try {
        const res = await fetch(`/api/movie/${id}/capture-poster`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timestamp_sec: sec })
        });
        const data = await res.json();
        if (data.success) {
            document.getElementById('edit-poster-preview').src = `/poster/${id}?t=${Date.now()}`;
            showAdminToast('อัปเดตรูปปกสำเร็จ');
        } else {
            showAdminToast(data.error || 'ไม่สามารถดึงปกได้', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

function adminUploadCustomPoster(input) {
    if (!input.files || !input.files[0]) return;
    const id = document.getElementById('edit-movie-id').value;
    const reader = new FileReader();
    reader.onload = async (e) => {
        try {
            const res = await fetch(`/api/movie/${id}/capture-poster`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ image_base64: e.target.result })
            });
            const data = await res.json();
            if (data.success) {
                document.getElementById('edit-poster-preview').src = `/poster/${id}?t=${Date.now()}`;
                showAdminToast('อัปโหลดรูปปกสำเร็จ');
            }
        } catch (err) {
            showAdminToast('อัปโหลดล้มเหลว', true);
        }
    };
    reader.readAsDataURL(input.files[0]);
}

async function adminDeleteMovie(deletePhysical = false) {
    const id = document.getElementById('edit-movie-id').value;
    if (!confirm('ยืนยันการลบรายการนี้ออกจากฐานข้อมูล?')) return;
    try {
        const res = await fetch(`/api/admin/movie/${id}?delete_file=${deletePhysical ? '1' : '0'}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
            showAdminToast('ลบรายการเรียบร้อยแล้ว');
            closeEditModal();
            loadAdminMovies(admCurrentPage);
        } else {
            showAdminToast(data.error, true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

// ==================== TAB 3: NAS FILE EXPLORER ====================

async function browseNasPath(subpath = '') {
    currentNasSubpath = subpath;
    document.getElementById('nas-current-path').innerText = '/' + (subpath || '');
    const tbody = document.getElementById('nas-explorer-tbody');
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding:24px;"><span class="spinner"></span></td></tr>`;

    try {
        const res = await fetch(`/api/admin/nas-browse?subpath=${encodeURIComponent(subpath)}`);
        const data = await res.json();
        if (!data.success) {
            tbody.innerHTML = `<tr><td colspan="4" style="color:var(--accent); text-align:center; padding:24px;">${escapeHtml(data.error)}</td></tr>`;
            return;
        }

        document.getElementById('nas-browse-mode').innerText = data.mode === 'local_smb' ? 'SMB / Mounted Path' : 'Synology FileStation API';

        if (!data.items || data.items.length === 0) {
            tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding:24px; color:var(--text-muted);">โฟลเดอร์ว่างเปล่า</td></tr>`;
            return;
        }

        tbody.innerHTML = data.items.map(item => {
            if (item.is_dir) {
                return `
                    <tr style="cursor:pointer;" onclick="browseNasPath('${escapeJs(item.rel_path)}')">
                        <td style="font-weight:600; color:#fff;">📁 ${escapeHtml(item.name)}</td>
                        <td><span class="tag tag-quality">Folder</span></td>
                        <td>-</td>
                        <td style="color:var(--text-muted);">${item.modified}</td>
                    </tr>
                `;
            } else {
                return `
                    <tr>
                        <td style="color:var(--text-primary);">${escapeHtml(item.name)}</td>
                        <td><span class="tag tag-code">${escapeHtml(item.ext || 'file')}</span></td>
                        <td>${item.size_fmt}</td>
                        <td style="color:var(--text-muted);">${item.modified}</td>
                    </tr>
                `;
            }
        }).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="4" style="color:var(--accent); text-align:center; padding:24px;">${e.message}</td></tr>`;
    }
}

function browseNasUp() {
    if (!currentNasSubpath) return;
    const parts = currentNasSubpath.split('/').filter(Boolean);
    parts.pop();
    browseNasPath(parts.join('/'));
}

// ==================== TAB 4: NAS CONNECTION CONFIG ====================

async function loadNasConfig() {
    try {
        const res = await fetch('/api/admin/nas-config');
        const data = await res.json();
        const cfg = data.config || {};

        document.getElementById('cfg-nas-mode').value = cfg.nas_mode || 'auto';
        document.getElementById('cfg-nas-protocol').value = cfg.nas_protocol || 'http';
        document.getElementById('cfg-nas-host').value = cfg.nas_host || '192.168.0.19';
        document.getElementById('cfg-nas-port').value = cfg.nas_port || 5000;
        document.getElementById('cfg-nas-local-path').value = cfg.nas_local_path || '';
        document.getElementById('cfg-nas-unc-path').value = cfg.nas_unc_path || '';
        document.getElementById('cfg-nas-username').value = cfg.nas_username || '';
        document.getElementById('cfg-nas-password').value = cfg.nas_password || '';
        document.getElementById('cfg-nas-share-path').value = cfg.nas_share_path || '/Share File/Bittorrent/Movie/Japan';
    } catch (e) {}
}

async function saveNasConfiguration() {
    const payload = {
        nas_mode: document.getElementById('cfg-nas-mode').value,
        nas_protocol: document.getElementById('cfg-nas-protocol').value,
        nas_host: document.getElementById('cfg-nas-host').value.trim(),
        nas_port: document.getElementById('cfg-nas-port').value,
        nas_local_path: document.getElementById('cfg-nas-local-path').value.trim(),
        nas_unc_path: document.getElementById('cfg-nas-unc-path').value.trim(),
        nas_username: document.getElementById('cfg-nas-username').value.trim(),
        nas_password: document.getElementById('cfg-nas-password').value,
        nas_share_path: document.getElementById('cfg-nas-share-path').value.trim()
    };

    try {
        const res = await fetch('/api/admin/nas-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
            showAdminToast('บันทึกการตั้งค่าการเชื่อมต่อ Synology NAS เรียบร้อยแล้ว');
            loadOverviewData();
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function testSynologyWebApi() {
    const resultBox = document.getElementById('webapi-test-result');
    resultBox.style.display = 'block';
    resultBox.style.color = 'var(--text-secondary)';
    resultBox.innerText = 'กำลังเชื่อมต่อกับ Synology DSM WebAPI...';

    const payload = {
        nas_protocol: document.getElementById('cfg-nas-protocol').value,
        nas_host: document.getElementById('cfg-nas-host').value.trim(),
        nas_port: document.getElementById('cfg-nas-port').value,
        nas_username: document.getElementById('cfg-nas-username').value.trim(),
        nas_password: document.getElementById('cfg-nas-password').value
    };

    try {
        const res = await fetch('/api/admin/nas-test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
            const shareNames = (data.shares || []).map(s => s.path).join(', ');
            resultBox.style.color = 'var(--success)';
            resultBox.innerText = `เชื่อมต่อสำเร็จ! พบ Shared Folders บน NAS: ${shareNames}`;
        } else {
            resultBox.style.color = 'var(--accent)';
            resultBox.innerText = `ผลการทดสอบ: ${data.error}`;
        }
    } catch (e) {
        resultBox.style.color = 'var(--accent)';
        resultBox.innerText = `เกิดข้อผิดพลาด: ${e.message}`;
    }
}

// ==================== AUTO-SCAN SCHEDULER ====================

async function loadAutoScanConfig() {
    try {
        const res = await fetch('/api/admin/auto-scan/status');
        const data = await res.json();
        updateAutoScanUI(data);
    } catch (e) {}
}

async function pollAutoScanStatus() {
    try {
        const res = await fetch('/api/admin/auto-scan/status');
        const data = await res.json();
        updateAutoScanUI(data);
    } catch (e) {}
}

function updateAutoScanUI(d) {
    const enabledSelect = document.getElementById('cfg-autoscan-enabled');
    const intervalSelect = document.getElementById('cfg-autoscan-interval');
    const badge = document.getElementById('auto-scan-status-badge');
    const lastRun = document.getElementById('autoscan-last-run');
    const nextRun = document.getElementById('autoscan-next-run');
    const lastSummary = document.getElementById('autoscan-last-summary');
    const nowBtn = document.getElementById('btn-autoscan-now');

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

    if (nowBtn) {
        nowBtn.disabled = d.is_scanning;
    }
}

async function saveAutoScanConfig() {
    const enabled = document.getElementById('cfg-autoscan-enabled').value === '1';
    const interval = parseInt(document.getElementById('cfg-autoscan-interval').value) || 60;

    try {
        const res = await fetch('/api/admin/auto-scan/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: enabled, interval_minutes: interval })
        });
        const data = await res.json();
        if (data.success) {
            showAdminToast(data.message || 'บันทึกการตั้งค่าสแกนอัตโนมัติแล้ว');
            delete document.getElementById('cfg-autoscan-enabled').dataset.userEdited;
            delete document.getElementById('cfg-autoscan-interval').dataset.userEdited;
            updateAutoScanUI(data.config);
        } else {
            showAdminToast(data.error || 'เกิดข้อผิดพลาด', true);
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

async function triggerImmediateAutoScan() {
    const btn = document.getElementById('btn-autoscan-now');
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
    try {
        const res = await fetch('/api/actresses');
        const data = await res.json();
        const tbody = document.getElementById('adm-actresses-tbody');

        tbody.innerHTML = (data.actresses || []).map(a => {
            const gb = ((a.total_size || 0) / (1024 ** 3)).toFixed(1) + ' GB';
            return `
                <tr>
                    <td>
                        <img src="/poster/${a.sample_movie_id}" style="width:38px; height:38px; border-radius:50%; object-fit:cover; background:var(--bg-elevated);">
                    </td>
                    <td style="font-weight:600; color:#fff;">${escapeHtml(a.actress)}</td>
                    <td>${a.count} เรื่อง</td>
                    <td>${gb}</td>
                    <td style="text-align:right;">
                        <button class="btn btn-sm" onclick="promptRenameActress('${escapeJs(a.actress)}')">เปลี่ยนชื่อ / รวมชื่อ</button>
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
        const data = await res.json();
        if (data.success) {
            showAdminToast(`เปลี่ยนชื่อสำเร็จ (${data.affected} เรื่อง)`);
            loadAdminActresses();
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

function showAdminToast(msg, isError = false) {
    let toast = document.getElementById('adm-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'adm-toast';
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

// ==================== JAV METADATA BATCH FETCHER ====================

let metadataPollTimer = null;

async function startBatchMetadataFetch() {
    const btn = document.getElementById('btn-batch-fetch');
    const stopBtn = document.getElementById('btn-stop-meta-fetch');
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
    try {
        const res = await fetch('/api/admin/metadata/status');
        const d = await safeJson(res);

        const badge = document.getElementById('meta-fetch-status-badge');
        const stateEl = document.getElementById('meta-task-state');
        const countEl = document.getElementById('meta-fetched-count');
        const pctEl = document.getElementById('meta-progress-pct');
        const barEl = document.getElementById('meta-progress-bar');
        const btn = document.getElementById('btn-batch-fetch');
        const stopBtn = document.getElementById('btn-stop-meta-fetch');
        const term = document.getElementById('meta-log-terminal');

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
            term.innerHTML = d.logs.map(line => `<div>${escapeHtml(line)}</div>`).join('');
            term.scrollTop = term.scrollHeight;
        }
    } catch (e) {}
}

// ==================== HEALTH AUDIT (DUPLICATE & CORRUPT CHECKER) ====================

async function runHealthAudit() {
    const dupCountEl = document.getElementById('audit-dup-count');
    const zeroCountEl = document.getElementById('audit-zero-count');
    const noActressEl = document.getElementById('audit-no-actress-count');
    const resultsBlock = document.getElementById('health-audit-results');
    const dupTbody = document.getElementById('audit-dup-tbody');
    const zeroTbody = document.getElementById('audit-zero-tbody');

    if (dupCountEl) dupCountEl.innerText = 'กำลังสแกน...';
    if (zeroCountEl) zeroCountEl.innerText = 'กำลังสแกน...';

    try {
        const res = await fetch('/api/admin/tools/health-check');
        const data = await safeJson(res);
        if (noActressEl) noActressEl.innerText = `${data.missing_actress_count} เรื่อง`;

        if (dupCountEl) dupCountEl.innerText = `${data.duplicate_codes_count} รหัส`;
        if (zeroCountEl) zeroCountEl.innerText = `${data.zero_size_count} ไฟล์`;
        if (noActressEl) noActressEl.innerText = `${data.missing_actress_count} เรื่อง`;

        if (resultsBlock) resultsBlock.style.display = 'block';

        if (dupTbody) {
            if (!data.duplicates || data.duplicates.length === 0) {
                dupTbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:16px; color:var(--text-muted);">✓ ไม่พบรหัสภาพยนตร์ที่ซ้ำซ้อนใน NAS</td></tr>';
            } else {
                dupTbody.innerHTML = data.duplicates.map(d => {
                    const itemsHtml = Array.isArray(d.items) && d.items.length > 0
                        ? d.items.map((item, idx) => `
                            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 0; ${idx > 0 ? 'border-top:1px dashed var(--border-subtle);' : ''}">
                                <div style="min-width:0;">
                                    <span class="tag tag-quality" style="font-size:10px;">${escapeHtml(item.quality || 'SD')}</span>
                                    <strong style="font-family:'JetBrains Mono',monospace; font-size:11px; color:var(--info); margin:0 4px;">${escapeHtml(item.size_fmt || '-')}</strong>
                                    <span style="font-size:11.5px; color:var(--text-primary); word-break:break-all;">${escapeHtml(item.file_name)}</span>
                                </div>
                                <div style="display:flex; gap:4px; flex-shrink:0;">
                                    <button class="btn btn-sm" style="height:24px; padding:0 8px; font-size:11px; color:var(--warning);" onclick="auditHideOrDeleteMovie('${item.id}', 'hide')">ซ่อน</button>
                                    <button class="btn btn-sm" style="height:24px; padding:0 8px; font-size:11px; color:var(--accent);" onclick="auditHideOrDeleteMovie('${item.id}', 'delete')">ลบ DB</button>
                                </div>
                            </div>
                        `).join('')
                        : escapeHtml(d.files || '-');

                    return `
                    <tr>
                        <td><strong style="color:var(--accent); font-family:'JetBrains Mono',monospace;">${escapeHtml(d.code)}</strong></td>
                        <td><span class="tag tag-sub">${d.file_count} ไฟล์</span></td>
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
                zeroTbody.innerHTML = data.zero_size_files.map(z => `
                    <tr>
                        <td>${escapeHtml(z.code || '-')}</td>
                        <td style="font-weight:600; font-size:12px;">${escapeHtml(z.file_name)}</td>
                        <td style="font-size:11.5px; color:var(--text-muted);">${escapeHtml(z.rel_path)}</td>
                        <td style="color:var(--accent); font-weight:700;">${z.size_fmt || '0 B'}</td>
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
        if (action === 'delete') {
            const res = await fetch(`/api/admin/movie/${movieId}`, { method: 'DELETE' });
            const data = await safeJson(res);
            if (!data.success) throw new Error(data.error || 'ลบไม่สำเร็จ');
            showAdminToast('ลบรายการซ้ำออกจากฐานข้อมูลแล้ว');
        } else {
            const res = await fetch(`/api/admin/movie/${movieId}`, {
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
    const file = inputEl.files && inputEl.files[0];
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
    const badge = document.getElementById('pin-status-badge');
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
    const input = document.getElementById('adm-viewer-pin-input');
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
            showAdminToast(data.message);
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
            showAdminToast(data.message);
            loadPrivacyPinStatus();
        }
    } catch (e) {
        showAdminToast(e.message, true);
    }
}

// ==================== USERS, ROLES & SECURITY AUDIT LOG ====================

function escHtmlAdm(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function loadAdminUsers() {
    const tbody = document.getElementById('admin-users-tbody');
    if (!tbody) return;
    try {
        const res = await fetch('/api/admin/users');
        const data = await safeJson(res);
        if (!data.success) throw new Error(data.error || 'โหลดข้อมูลผู้ใช้ไม่สำเร็จ');
        if (!data.users || !data.users.length) {
            tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted);">ยังไม่มีผู้ใช้ในระบบ</td></tr>';
            return;
        }
        tbody.innerHTML = data.users.map(u => {
            const isAdm = u.role === 'admin';
            const active = Number(u.is_active) === 1;
            const nextRole = isAdm ? 'user' : 'admin';
            return `
                <tr>
                    <td>#${u.id}</td>
                    <td>
                        <div style="display:flex; align-items:center; gap:8px;">
                            <span style="width:24px; height:24px; border-radius:50%; background:${escHtmlAdm(u.avatar_color || '#e11d48')}; color:#fff; display:inline-flex; align-items:center; justify-content:center; font-size:11px; font-weight:700;">
                                ${escHtmlAdm((u.display_name || u.username || 'U')[0].toUpperCase())}
                            </span>
                            <strong>${escHtmlAdm(u.username)}</strong>
                        </div>
                    </td>
                    <td>${escHtmlAdm(u.display_name || '-')}</td>
                    <td>
                        <span class="tag" style="background:${isAdm ? 'rgba(229,9,20,0.2)' : 'rgba(14,165,233,0.18)'}; color:${isAdm ? '#ff6b6b' : '#38bdf8'};">
                            ${isAdm ? 'ADMIN' : 'USER'}
                        </span>
                    </td>
                    <td style="font-size:12px; color:var(--text-secondary);">
                        โปรด ${u.fav_count || 0} • ดู ${u.hist_count || 0} • ลิสต์ ${u.playlist_count || 0}
                    </td>
                    <td>
                        <span class="tag" style="background:${active ? 'rgba(16,185,129,0.18)' : 'rgba(239,68,68,0.18)'}; color:${active ? '#34d399' : '#f87171'};">
                            ${active ? 'ใช้งานปกติ' : 'ถูกระงับ'}
                        </span>
                    </td>
                    <td style="font-size:12px; color:var(--text-muted);">${escHtmlAdm(u.last_login || '-')}</td>
                    <td>
                        <div style="display:flex; gap:6px; flex-wrap:wrap;">
                            <button class="btn btn-sm" onclick="changeUserRole(${u.id}, '${nextRole}')">
                                ${isAdm ? 'ลดเป็น User' : 'ตั้งเป็น Admin'}
                            </button>
                            <button class="btn btn-sm" onclick="toggleUserActive(${u.id})" style="color:${active ? '#f87171' : '#34d399'};">
                                ${active ? 'ระงับ' : 'เปิดใช้'}
                            </button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#f87171;">${escHtmlAdm(e.message)}</td></tr>`;
    }
}

async function changeUserRole(uid, newRole) {
    try {
        const res = await fetch(`/api/admin/users/${uid}/role`, {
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
        const res = await fetch(`/api/admin/users/${uid}/toggle-active`, { method: 'POST' });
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
    const tbody = document.getElementById('admin-audit-tbody');
    if (!tbody) return;
    try {
        const res = await fetch('/api/admin/audit-logs?limit=50');
        const data = await safeJson(res);
        if (!data.success) throw new Error(data.error || 'โหลด Log ไม่สำเร็จ');
        if (!data.logs || !data.logs.length) {
            tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-muted);">ยังไม่มีบันทึกเหตุการณ์</td></tr>';
            return;
        }
        tbody.innerHTML = data.logs.map(l => `
            <tr>
                <td style="font-size:12px; white-space:nowrap;">${escHtmlAdm(l.created_at || '-')}</td>
                <td><span class="tag">${escHtmlAdm(l.event_type || '-')}</span></td>
                <td>${escHtmlAdm(l.username || '-')}</td>
                <td style="font-family:'JetBrains Mono',monospace; font-size:12px;">${escHtmlAdm(l.ip_address || '-')}</td>
                <td style="font-size:12px; color:var(--text-secondary);">${escHtmlAdm(l.detail || '-')}</td>
            </tr>
        `).join('');
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#f87171;">${escHtmlAdm(e.message)}</td></tr>`;
    }
}
