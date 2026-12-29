(function () {
  'use strict';

  const LOCAL_ENC_KEY = 'viewer_state_enc_v1';
  const LOCAL_CHK_KEY = 'viewer_checks_enc_v1';
  const THEME_KEY = 'viewer_theme';

  let sessionKeyStr = '';
  let sessionCryptoKey = null;
  let decryptedBundle = null;
  let people = [];
  let checks = {};
  let ui = {
    activeTab: 'tree',
    branch: 'all',
    search: '',
    zoom: 1,
    selectedId: null
  };

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  async function deriveAesKey(passphrase, saltBytes, iterations) {
    const enc = new TextEncoder();
    const baseKey = await window.crypto.subtle.importKey(
      'raw',
      enc.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return window.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: iterations,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function decryptEnvelope(env, passphrase) {
    const salt = b64ToBytes(env.salt);
    const iv = b64ToBytes(env.iv);
    const ct = b64ToBytes(env.ct);
    const key = await deriveAesKey(passphrase, salt, env.iter || 150000);
    const plainBuf = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      ct
    );
    const text = new TextDecoder().decode(plainBuf);
    return { data: JSON.parse(text), key: key };
  }

  async function encryptLocal(obj) {
    if (!sessionCryptoKey) return null;
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(obj));
    const cipherBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      sessionCryptoKey,
      plain
    );
    return JSON.stringify({ iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(cipherBuf)) });
  }

  async function decryptLocal(storageKey) {
    if (!sessionCryptoKey) return null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return null;
      const env = JSON.parse(raw);
      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64ToBytes(env.iv) },
        sessionCryptoKey,
        b64ToBytes(env.ct)
      );
      return JSON.parse(new TextDecoder().decode(plainBuf));
    } catch (e) {
      return null;
    }
  }

  async function savePeople() {
    try {
      const enc = await encryptLocal(people);
      if (enc) localStorage.setItem(LOCAL_ENC_KEY, enc);
    } catch (e) {}
  }

  async function saveChecks() {
    try {
      const enc = await encryptLocal(checks);
      if (enc) localStorage.setItem(LOCAL_CHK_KEY, enc);
    } catch (e) {}
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(url) {
    const s = String(url || '').trim();
    if (!s) return '';
    if (s.startsWith('https://') || s.startsWith('http://')) return s;
    return '';
  }

  function toggleTheme() {
    const root = document.documentElement;
    const isDark = root.classList.toggle('dark');
    try { localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light'); } catch (e) {}
    if (ui.activeTab === 'tree') requestAnimationFrame(drawLinks);
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function byId(id) {
    return people.find(p => p.id === id) || null;
  }

  function statusBadgeHtml(status) {
    if (status === 'confirmado') return '<span class="badge-confirmado text-xs font-medium px-2 py-0.5 rounded-full">Confirmado</span>';
    if (status === 'colateral') return '<span class="badge-colateral text-xs font-medium px-2 py-0.5 rounded-full">Colateral doc.</span>';
    return '<span class="badge-archivo text-xs font-medium px-2 py-0.5 rounded-full">Por completar</span>';
  }

  function renderHeaderAndStatic() {
    const m = decryptedBundle.meta;
    document.title = m.title;
    document.getElementById('hdr-badge').textContent = m.houseBadge;
    document.getElementById('hdr-region').textContent = m.regionSubtitle;
    document.getElementById('hdr-title').textContent = m.title;
    document.getElementById('hdr-subtitle').textContent = m.subtitle;
    document.getElementById('btn-quick-uncle').textContent = m.quickSiblingButtonLabel;
    document.getElementById('app-footer').textContent = m.footerText;

    document.querySelector('[data-branch="all"]').textContent = m.branchLabels.all;
    document.querySelector('[data-branch="paterna"]').textContent = m.branchLabels.paterna;
    document.querySelector('[data-branch="materna"]').textContent = m.branchLabels.materna;

    const branchSel = document.getElementById('f-branch');
    branchSel.innerHTML = Object.entries(m.branchOptions)
      .map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`)
      .join('');

    // Homónimos
    const hGrid = document.getElementById('homonyms-grid');
    hGrid.innerHTML = (decryptedBundle.homonyms || []).map(h => `
      <div class="p-3 rounded-lg bg-[var(--background)] border border-[var(--card-border)] space-y-1">
        <div class="font-semibold text-[var(--foreground)]">${esc(h.title)}</div>
        <p class="text-[var(--muted-foreground)]">${esc(h.body)} <strong class="${h.warn ? 'text-[var(--warning)]' : 'text-[var(--foreground)]'}">${esc(h.tag)}</strong></p>
      </div>
    `).join('');

    // Historia + Esquema documental
    const intro = decryptedBundle.historyIntro;
    const cards = decryptedBundle.historyCards || [];
    const obit = decryptedBundle.obituary;
    const hCont = document.getElementById('history-container');
    hCont.innerHTML = `
      <article class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 sm:p-5 space-y-2.5 lg:col-span-2">
        <div class="flex flex-wrap items-center gap-2">
          <span class="badge-house text-xs font-semibold px-2.5 py-0.5 rounded-full">${esc(intro.badge)}</span>
          <span class="text-xs text-[var(--muted-foreground)]">${esc(intro.coords)}</span>
        </div>
        <h2 class="text-lg font-bold text-[var(--foreground)]">${esc(intro.title)}</h2>
        ${(intro.paragraphs || []).map(p => `<p class="text-xs sm:text-sm text-[var(--foreground)] leading-relaxed">${esc(p)}</p>`).join('')}
      </article>
      ${cards.map(c => `
        <article class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 space-y-2">
          <span class="text-xs font-semibold text-[var(--primary)]">${esc(c.era)}</span>
          <h3 class="text-base font-bold text-[var(--foreground)]">${esc(c.title)}</h3>
          <p class="text-xs text-[var(--muted-foreground)] leading-relaxed">${esc(c.body)}</p>
          <div class="flex flex-wrap gap-3">
            ${(c.links || []).map(l => {
              const u = safeUrl(l.url);
              return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" class="text-xs font-medium text-[var(--link)] hover:underline">${esc(l.label)}</a>` : '';
            }).join('')}
          </div>
        </article>
      `).join('')}
      ${obit && obit.dataUrl ? `
        <article class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 sm:p-5 space-y-3 lg:col-span-2">
          <h3 class="text-base font-bold text-[var(--foreground)]">${esc(obit.title)}</h3>
          <p class="text-xs text-[var(--muted-foreground)]">${esc(obit.caption)}</p>
          <img src="${esc(obit.dataUrl)}" alt="${esc(obit.title)}" class="max-w-lg w-full rounded-lg border border-[var(--border)]" />
        </article>
      ` : ''}
    `;
  }

  function renderKPIs() {
    const realPeople = people.filter(p => !p.isGroupPlaceholder);
    const confirmed = realPeople.filter(p => p.status === 'confirmado').length;
    const collaterals = realPeople.filter(p => p.status === 'colateral').length;
    const pending = people.filter(p => p.status === 'archivo').length;
    document.getElementById('kpi-bar').innerHTML = `
      <div class="px-3 py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)]">
        <div class="text-lg font-bold tabular-nums text-[var(--foreground)]">${realPeople.length}</div>
        <div class="text-xs text-[var(--muted-foreground)]">Personas</div>
      </div>
      <div class="px-3 py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)]">
        <div class="text-lg font-bold tabular-nums text-[var(--success)]">${confirmed}</div>
        <div class="text-xs text-[var(--muted-foreground)]">Confirmadas</div>
      </div>
      <div class="px-3 py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)]">
        <div class="text-lg font-bold tabular-nums text-[var(--warning)]">${collaterals}</div>
        <div class="text-xs text-[var(--muted-foreground)]">Colaterales</div>
      </div>
      <div class="px-3 py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)]">
        <div class="text-lg font-bold tabular-nums text-[var(--primary)]">${pending}</div>
        <div class="text-xs text-[var(--muted-foreground)]">Por completar</div>
      </div>
    `;
  }

  function matchesBranch(p) {
    if (ui.branch === 'all') return true;
    if (ui.branch === 'paterna') return p.branch === 'paterna' || p.branch === 'tronco' || p.id === 'n2_2';
    if (ui.branch === 'materna') return p.branch === 'materna' || p.branch === 'tronco' || p.id === 'n2_1';
    return true;
  }

  function matchesSearch(p) {
    const q = ui.search.trim().toLowerCase();
    if (!q) return true;
    const hay = [p.name, p.surnames, p.place, p.house, p.relationLabel, p.notes, p.vital].join(' ').toLowerCase();
    return hay.includes(q);
  }

  function buildCard(p) {
    const hit = matchesSearch(p);
    const dimClass = ui.search.trim() && !hit ? 'opacity-30' : '';
    const cardStyle = p.isProband
      ? 'card-proband'
      : (p.status === 'confirmado' ? 'card-confirmado' : (p.status === 'colateral' ? 'card-colateral' : 'card-archivo'));
    const deathMark = p.deceased && !String(p.name).includes('†') ? ' <span class="text-[var(--muted-foreground)]" title="Fallecido/a">†</span>' : '';
    const houseLower = String(decryptedBundle.meta.houseName || '').toLowerCase();
    const houseTag = p.house && houseLower && String(p.house).toLowerCase().includes(houseLower.split(' ').pop())
      ? `<span class="badge-house text-xs px-1.5 py-0.5 rounded font-medium">${esc(p.house)}</span>`
      : '';
    const extraAction = p.isGroupPlaceholder
      ? `<button type="button" data-quick-add="sibling" class="mt-2 w-full px-2 py-1 rounded-md text-xs font-semibold bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90 cursor-pointer">${esc(decryptedBundle.meta.quickSiblingButtonLabel)}</button>`
      : '';

    return `
      <div class="relative flex flex-col">
        <button type="button" data-person-id="${esc(p.id)}"
          class="tree-card ${cardStyle} ${dimClass} w-[198px] text-left rounded-xl bg-[var(--card)] border border-[var(--border)] p-3 space-y-1.5 cursor-pointer"
          aria-label="Ver ficha de ${esc(p.name)}">
          <div class="text-xs font-bold leading-snug text-[var(--foreground)]">${esc(p.name)}${deathMark}</div>
          <div class="flex flex-wrap items-center gap-1">
            ${statusBadgeHtml(p.status)}
            ${houseTag}
          </div>
          <div class="text-xs text-[var(--muted-foreground)] truncate" title="${esc(p.relationLabel)}">${esc(p.relationLabel || '')}</div>
          ${p.vital ? `<div class="text-xs text-[var(--foreground)] opacity-85 truncate">${esc(p.vital)}</div>` : ''}
          ${p.place ? `<div class="text-xs text-[var(--muted-foreground)] truncate" title="${esc(p.place)}">${esc(p.place)}</div>` : ''}
        </button>
        ${extraAction}
      </div>
    `;
  }

  function renderCoupleOrSingle(ids) {
    const present = ids.map(byId).filter(p => p && matchesBranch(p));
    if (present.length === 0) return '';
    if (present.length === 2) {
      return `
        <div class="inline-flex items-stretch gap-3 p-2 rounded-xl border border-[var(--card-border)]" style="background: color-mix(in srgb, var(--card) 45%, transparent);">
          ${buildCard(present[0])}
          <div class="flex items-center justify-center text-xs font-bold text-[var(--primary)] select-none" aria-hidden="true">×</div>
          ${buildCard(present[1])}
        </div>
      `;
    }
    return `<div class="inline-flex items-stretch">${buildCard(present[0])}</div>`;
  }

  function renderTree() {
    const rowsEl = document.getElementById('tree-rows');
    const gl = decryptedBundle.meta.genLabels;
    const layout = decryptedBundle.meta.treeLayout || {};
    const coreSet = new Set(decryptedBundle.coreIds || []);

    function extrasForGen(gen) {
      return people.filter(p => p.generation === gen && !coreSet.has(p.id) && matchesBranch(p));
    }

    const html = [4, 3, 2, 1].map(g => {
      const blocks = [];
      (layout[g] || []).forEach(slot => {
        if (slot.branch === 'all' || ui.branch === 'all' || ui.branch === slot.branch) {
          blocks.push(renderCoupleOrSingle(slot.ids));
        }
      });

      extrasForGen(g).forEach(ep => blocks.push(renderCoupleOrSingle([ep.id])));
      const content = blocks.filter(Boolean).join('');
      if (!content) return '';

      return `
        <div class="space-y-2.5" data-gen-row="${g}">
          <div class="flex items-center gap-3">
            <span class="text-xs font-bold text-[var(--muted-foreground)] bg-[var(--card)] border border-[var(--border)] px-2.5 py-0.5 rounded-full whitespace-nowrap">${esc(gl[g] || ('GEN ' + g))}</span>
            <div class="h-px flex-1 bg-[var(--card-border)]"></div>
          </div>
          <div class="flex flex-wrap items-start justify-center gap-4 sm:gap-6">
            ${content}
          </div>
        </div>
      `;
    }).join('');

    rowsEl.innerHTML = html;
    rowsEl.querySelectorAll('[data-person-id]').forEach(btn => {
      btn.addEventListener('click', () => openDetail(btn.getAttribute('data-person-id')));
    });
    rowsEl.querySelectorAll('[data-quick-add="sibling"]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openQuickSiblingModal();
      });
    });

    requestAnimationFrame(drawLinks);
  }

  function drawLinks() {
    const stage = document.getElementById('tree-stage');
    const svg = document.getElementById('tree-links');
    if (!stage || !svg) return;
    const zoom = ui.zoom || 1;
    const sRect = stage.getBoundingClientRect();
    if (sRect.width === 0 || sRect.height === 0) return;

    const w = stage.scrollWidth;
    const h = stage.scrollHeight;
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const cardRects = {};
    stage.querySelectorAll('[data-person-id]').forEach(el => {
      const r = el.getBoundingClientRect();
      cardRects[el.getAttribute('data-person-id')] = {
        cx: (r.left - sRect.left + r.width / 2) / zoom,
        top: (r.top - sRect.top) / zoom,
        bottom: (r.bottom - sRect.top) / zoom
      };
    });

    const paths = [];
    people.forEach(child => {
      if (!child.parentIds || child.parentIds.length === 0) return;
      const cRect = cardRects[child.id];
      if (!cRect) return;
      const visibleParents = child.parentIds.map(pid => cardRects[pid]).filter(Boolean);
      if (visibleParents.length === 0) return;

      const startX = visibleParents.reduce((acc, p) => acc + p.cx, 0) / visibleParents.length;
      const startY = Math.max(...visibleParents.map(p => p.bottom));
      const midY = startY + (cRect.top - startY) * 0.48;
      const isDashed = child.status === 'colateral' || child.status === 'archivo';
      const color = child.status === 'confirmado' ? 'var(--primary)' : (child.status === 'colateral' ? 'var(--warning)' : 'var(--muted-foreground)');
      const dashAttr = isDashed ? 'stroke-dasharray="5 4"' : '';

      paths.push(`<path d="M ${startX.toFixed(1)} ${startY.toFixed(1)} L ${startX.toFixed(1)} ${midY.toFixed(1)} L ${cRect.cx.toFixed(1)} ${midY.toFixed(1)} L ${cRect.cx.toFixed(1)} ${cRect.top.toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.8" stroke-opacity="0.72" ${dashAttr} />`);
      paths.push(`<circle cx="${cRect.cx.toFixed(1)}" cy="${cRect.top.toFixed(1)}" r="2.8" fill="${color}" />`);
    });

    svg.innerHTML = paths.join('');
  }

  function renderDirectory() {
    const statusF = document.getElementById('dir-status-filter').value;
    const genF = document.getElementById('dir-gen-filter').value;
    const tbody = document.getElementById('dir-tbody');

    const filtered = people
      .filter(p => (statusF === 'all' || p.status === statusF) && (genF === 'all' || String(p.generation) === genF))
      .sort((a, b) => b.generation - a.generation || a.name.localeCompare(b.name, 'es'));

    tbody.innerHTML = filtered.map(p => {
      const srcHtml = (p.sources || []).map(s => {
        const u = safeUrl(s.url);
        return u
          ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" class="text-[var(--link)] hover:underline block">${esc(s.title)}</a>`
          : `<span class="text-[var(--muted-foreground)] block">${esc(s.title)}</span>`;
      }).join('') || '<span class="text-[var(--muted-foreground)]">—</span>';

      return `
        <tr class="hover:bg-[var(--background)] cursor-pointer" data-row-id="${esc(p.id)}">
          <td class="px-3 py-2.5 font-semibold text-[var(--foreground)]">${esc(p.name)}${p.deceased && !p.name.includes('†') ? ' †' : ''}</td>
          <td class="px-3 py-2.5 tabular-nums text-[var(--muted-foreground)]">Gen ${p.generation}</td>
          <td class="px-3 py-2.5 text-[var(--foreground)]">${esc(p.relationLabel || p.branch)}</td>
          <td class="px-3 py-2.5">${statusBadgeHtml(p.status)}</td>
          <td class="px-3 py-2.5 text-[var(--muted-foreground)]">${esc(p.place || '—')}${p.house ? ` <span class="text-[var(--primary)]">(${esc(p.house)})</span>` : ''}</td>
          <td class="px-3 py-2.5 text-[var(--muted-foreground)]">${esc(p.vital || '—')}</td>
          <td class="px-3 py-2.5 max-w-[260px]">${srcHtml}</td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('[data-row-id]').forEach(tr => {
      tr.addEventListener('click', (e) => {
        if (e.target.closest('a')) return;
        openDetail(tr.getAttribute('data-row-id'));
      });
    });
  }

  function renderArchives() {
    const ar = decryptedBundle.archives;
    const container = document.getElementById('archives-container');
    container.innerHTML = `
      <div class="space-y-1">
        <h2 class="text-lg font-bold text-[var(--foreground)]">${esc(ar.heading)}</h2>
        <p class="text-xs sm:text-sm text-[var(--muted-foreground)]">${esc(ar.subheading)}</p>
      </div>
      <div class="p-4 rounded-xl border border-[var(--warning)]" style="background: color-mix(in srgb, var(--warning) 10%, transparent);">
        <h3 class="text-sm font-bold text-[var(--foreground)] mb-1">${esc(ar.splitAlertTitle)}</h3>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs mt-2">
          ${(ar.splitCards || []).map(sc => `
            <div class="p-3 rounded-lg bg-[var(--card)] border border-[var(--border)]">
              <div class="font-bold text-[var(--foreground)]">${esc(sc.title)}</div>
              <p class="text-[var(--muted-foreground)] mt-1">${esc(sc.body)}</p>
            </div>
          `).join('')}
        </div>
      </div>
      <div class="space-y-2">
        <h3 class="text-sm font-bold text-[var(--foreground)]">Lista de verificación interactiva</h3>
        <div id="archive-checklist" class="space-y-2">
          ${(ar.checklist || []).map(item => {
            const checked = Boolean(checks[item.id]);
            return `
              <label class="flex items-start gap-3 p-3 rounded-lg bg-[var(--background)] border border-[var(--card-border)] hover:border-[var(--primary)] transition cursor-pointer">
                <input type="checkbox" data-chk="${esc(item.id)}" ${checked ? 'checked' : ''} class="mt-0.5 accent-[var(--primary)] w-4 h-4 shrink-0" />
                <div class="space-y-0.5 min-w-0">
                  <div class="text-xs sm:text-sm font-semibold ${checked ? 'line-through text-[var(--muted-foreground)]' : 'text-[var(--foreground)]'}">${esc(item.title)}</div>
                  <div class="text-xs text-[var(--muted-foreground)]">${esc(item.detail)}</div>
                </div>
              </label>
            `;
          }).join('')}
        </div>
      </div>
    `;

    container.querySelectorAll('[data-chk]').forEach(cb => {
      cb.addEventListener('change', () => {
        checks[cb.getAttribute('data-chk')] = cb.checked;
        saveChecks();
        renderArchives();
      });
    });
  }

  function openDetail(id) {
    const p = byId(id);
    if (!p) return;
    ui.selectedId = id;

    document.getElementById('detail-badges').innerHTML = `
      ${statusBadgeHtml(p.status)}
      <span class="text-xs px-2 py-0.5 rounded-full border border-[var(--border)] text-[var(--muted-foreground)]">Generación ${p.generation}</span>
      ${p.house ? `<span class="badge-house text-xs font-medium px-2 py-0.5 rounded-full">${esc(p.house)}</span>` : ''}
    `;
    document.getElementById('detail-title').textContent = p.name + (p.deceased && !p.name.includes('†') ? ' †' : '');
    document.getElementById('detail-relation').textContent = p.relationLabel || '';

    document.getElementById('detail-meta').innerHTML = `
      <div class="p-2.5 rounded-lg bg-[var(--background)] border border-[var(--card-border)]">
        <div class="text-xs text-[var(--muted-foreground)]">Fechas / Estado</div>
        <div class="font-medium text-[var(--foreground)]">${esc(p.vital || (p.deceased ? 'Fallecido/a' : 'Sin especificar'))}</div>
      </div>
      <div class="p-2.5 rounded-lg bg-[var(--background)] border border-[var(--card-border)]">
        <div class="text-xs text-[var(--muted-foreground)]">Lugar / Parroquia</div>
        <div class="font-medium text-[var(--foreground)]">${esc(p.place || 'Por precisar')}</div>
      </div>
    `;

    const obitWrap = document.getElementById('detail-obituary-wrap');
    const obitImg = document.getElementById('detail-obituary-img');
    if (p.hasObituaryImage && decryptedBundle.obituary && decryptedBundle.obituary.dataUrl) {
      obitImg.src = decryptedBundle.obituary.dataUrl;
      obitImg.alt = decryptedBundle.obituary.title;
      obitWrap.classList.remove('hidden');
    } else {
      obitWrap.classList.add('hidden');
    }

    document.getElementById('detail-notes').textContent = p.notes || 'Sin notas adicionales todavía.';

    const rels = [];
    if (p.spouseId && byId(p.spouseId)) rels.push({ label: 'Cónyuge: ' + byId(p.spouseId).name, id: p.spouseId });
    (p.parentIds || []).forEach(pid => {
      if (byId(pid)) rels.push({ label: 'Progenitor: ' + byId(pid).name, id: pid });
    });
    people.filter(c => (c.parentIds || []).includes(p.id)).forEach(c => {
      rels.push({ label: 'Hijo/a: ' + c.name, id: c.id });
    });
    const famWrap = document.getElementById('detail-family-links');
    famWrap.innerHTML = rels.length
      ? rels.map(r => `<button type="button" data-jump-id="${esc(r.id)}" class="px-2.5 py-1 rounded-lg text-xs bg-[var(--background)] border border-[var(--border)] text-[var(--foreground)] hover:border-[var(--primary)] cursor-pointer">${esc(r.label)}</button>`).join('')
      : '<span class="text-xs text-[var(--muted-foreground)]">Sin vínculos directos cargados aún.</span>';
    famWrap.querySelectorAll('[data-jump-id]').forEach(b => {
      b.addEventListener('click', () => openDetail(b.getAttribute('data-jump-id')));
    });

    const srcEl = document.getElementById('detail-sources');
    const srcWrap = document.getElementById('detail-sources-wrap');
    if (p.sources && p.sources.length) {
      srcWrap.classList.remove('hidden');
      srcEl.innerHTML = p.sources.map(s => {
        const u = safeUrl(s.url);
        return u
          ? `<li><a href="${esc(u)}" target="_blank" rel="noopener noreferrer" class="text-[var(--link)] hover:underline">↗ ${esc(s.title)}</a></li>`
          : `<li class="text-[var(--muted-foreground)]">• ${esc(s.title)}</li>`;
      }).join('');
    } else {
      srcWrap.classList.add('hidden');
    }

    const protectedIds = decryptedBundle.meta.protectedIds || [];
    const isCore = protectedIds.includes(p.id);
    document.getElementById('detail-delete-btn').classList.toggle('hidden', isCore);
    document.getElementById('detail-modal').classList.remove('hidden');
  }

  function closeDetail() {
    document.getElementById('detail-modal').classList.add('hidden');
  }

  function populateFormSelects(currentId, selectedSpouse, selectedParents) {
    const spouseSel = document.getElementById('f-spouse');
    const parentsSel = document.getElementById('f-parents');

    spouseSel.innerHTML = '<option value="">— Ninguno —</option>' + people
      .filter(p => p.id !== currentId && !p.isGroupPlaceholder)
      .map(p => `<option value="${esc(p.id)}" ${p.id === selectedSpouse ? 'selected' : ''}>${esc(p.name)} (Gen ${p.generation})</option>`)
      .join('');

    parentsSel.innerHTML = people
      .filter(p => p.id !== currentId && !p.isGroupPlaceholder)
      .sort((a, b) => b.generation - a.generation)
      .map(p => `<option value="${esc(p.id)}" ${(selectedParents || []).includes(p.id) ? 'selected' : ''}>${esc(p.name)} (Gen ${p.generation})</option>`)
      .join('');
  }

  function openEditModal(person, preset) {
    const isNew = !person;
    const data = person || preset || {};
    document.getElementById('edit-title').textContent = isNew ? 'Añadir nuevo familiar' : `Editar: ${person.name}`;
    document.getElementById('f-id').value = isNew ? '' : person.id;
    document.getElementById('f-given').value = data.givenName || '';
    document.getElementById('f-surnames').value = data.surnames || '';
    document.getElementById('f-generation').value = String(data.generation || 2);
    document.getElementById('f-branch').value = data.branch || 'materna';
    document.getElementById('f-status').value = data.status || 'confirmado';
    document.getElementById('f-sex').value = data.sex || 'U';
    document.getElementById('f-relation').value = data.relationLabel || '';
    document.getElementById('f-vital').value = data.vital || '';
    document.getElementById('f-place').value = data.place || '';
    document.getElementById('f-house').value = data.house || '';
    document.getElementById('f-deceased').value = data.deceased ? 'si' : 'no';
    document.getElementById('f-notes').value = data.notes || '';
    document.getElementById('f-new-source').value = '';
    populateFormSelects(isNew ? null : person.id, data.spouseId || '', data.parentIds || []);
    document.getElementById('edit-modal').classList.remove('hidden');
  }

  function openQuickSiblingModal() {
    openEditModal(null, clone(decryptedBundle.meta.quickSiblingPreset || {}));
  }

  function closeEditModal() {
    document.getElementById('edit-modal').classList.add('hidden');
  }

  function handleSaveForm(e) {
    e.preventDefault();
    const id = document.getElementById('f-id').value;
    const givenName = document.getElementById('f-given').value.trim();
    const surnames = document.getElementById('f-surnames').value.trim();
    const fullName = `${givenName} ${surnames}`.trim();
    const generation = Number(document.getElementById('f-generation').value) || 2;
    const branch = document.getElementById('f-branch').value;
    const status = document.getElementById('f-status').value;
    const sex = document.getElementById('f-sex').value;
    const relationLabel = document.getElementById('f-relation').value.trim();
    const vital = document.getElementById('f-vital').value.trim();
    const place = document.getElementById('f-place').value.trim();
    const house = document.getElementById('f-house').value.trim();
    const spouseId = document.getElementById('f-spouse').value;
    const deceased = document.getElementById('f-deceased').value === 'si';
    const parentIds = Array.from(document.getElementById('f-parents').selectedOptions).map(o => o.value);
    const notes = document.getElementById('f-notes').value.trim();
    const newSrcRaw = document.getElementById('f-new-source').value.trim();

    let target;
    if (id) {
      target = byId(id);
      if (!target) return;
      Object.assign(target, {
        givenName, surnames, name: fullName, generation, branch, status, sex,
        relationLabel, vital, place, house, spouseId, deceased, parentIds, notes
      });
    } else {
      target = {
        id: 'u_' + Date.now(),
        givenName, surnames, name: fullName, generation, branch, status, sex,
        relationLabel, vital, place, house, spouseId, deceased, parentIds, notes,
        sources: []
      };
      people.push(target);
    }

    if (spouseId) {
      const sp = byId(spouseId);
      if (sp) sp.spouseId = target.id;
    }

    if (newSrcRaw) {
      const parts = newSrcRaw.split('|');
      target.sources = target.sources || [];
      target.sources.push({
        title: parts[0].trim(),
        url: (parts[1] || '').trim()
      });
    }

    savePeople();
    closeEditModal();
    closeDetail();
    renderAll();
    showToast(id ? 'Ficha actualizada (guardada cifrada).' : `Añadido/a: ${fullName}`);
  }

  function deletePerson(id) {
    const p = byId(id);
    if (!p) return;
    if (!confirm(`¿Eliminar a «${p.name}» del árbol?`)) return;
    people = people.filter(x => x.id !== id);
    people.forEach(x => {
      if (x.spouseId === id) x.spouseId = '';
      if (Array.isArray(x.parentIds)) x.parentIds = x.parentIds.filter(pid => pid !== id);
    });
    savePeople();
    closeDetail();
    renderAll();
    showToast('Registro eliminado.');
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportJSON() {
    const prefix = decryptedBundle.meta.exportPrefix || 'arbol_genealogico';
    const payload = JSON.stringify({
      exportedAt: new Date().toISOString(),
      house: decryptedBundle.meta.houseName || '',
      people
    }, null, 2);
    downloadFile(`${prefix}.json`, payload, 'application/json;charset=utf-8');
    showToast('JSON exportado.');
  }

  function exportGEDCOM() {
    const prefix = decryptedBundle.meta.exportPrefix || 'arbol_genealogico';
    const exportable = people.filter(p => !p.isGroupPlaceholder);
    const indiMap = {};
    exportable.forEach((p, idx) => { indiMap[p.id] = `I${idx + 1}`; });

    const famMap = new Map();
    function ensureFam(a, b) {
      const k = [a || '', b || ''].sort().join('|');
      if (!famMap.has(k)) {
        famMap.set(k, { id: `F${famMap.size + 1}`, spouses: [a, b].filter(Boolean), children: [] });
      }
      return famMap.get(k);
    }

    exportable.forEach(p => {
      if (p.spouseId && indiMap[p.spouseId]) ensureFam(p.id, p.spouseId);
      if (p.parentIds && p.parentIds.length > 0) {
        const validP = p.parentIds.filter(pid => indiMap[pid]);
        if (validP.length > 0) {
          const fam = ensureFam(validP[0], validP[1] || '');
          if (!fam.children.includes(p.id)) fam.children.push(p.id);
        }
      }
    });

    const lines = [
      '0 HEAD',
      '1 SOUR Visor_Genealogico_Cifrado',
      '1 GEDC',
      '2 VERS 5.5.1',
      '2 FORM LINEAGE-LINKED',
      '1 CHAR UTF-8',
      `1 DATE ${new Date().toISOString().slice(0, 10)}`
    ];

    const famArray = Array.from(famMap.values());
    exportable.forEach(p => {
      const iid = indiMap[p.id];
      lines.push(`0 @${iid}@ INDI`);
      const given = (p.givenName || '').replace(/\//g, '');
      const surn = (p.surnames || '').replace(/\//g, '');
      lines.push(`1 NAME ${given} /${surn}/`);
      if (given) lines.push(`2 GIVN ${given}`);
      if (surn) lines.push(`2 SURN ${surn}`);
      lines.push(`1 SEX ${p.sex || 'U'}`);
      if (p.gedBirth) {
        lines.push('1 BIRT');
        lines.push(`2 DATE ${p.gedBirth}`);
      }
      if (p.gedDeath) {
        lines.push('1 DEAT');
        lines.push(`2 DATE ${p.gedDeath}`);
        if (p.place) lines.push(`2 PLAC ${p.place}`);
      } else if (p.deceased) {
        lines.push('1 DEAT Y');
      }
      const cleanNote = [
        p.relationLabel ? `Relación: ${p.relationLabel}` : '',
        p.house ? `Casa familiar: ${p.house}` : '',
        p.place ? `Lugar: ${p.place}` : '',
        p.vital ? `Vital: ${p.vital}` : '',
        p.notes || ''
      ].filter(Boolean).join(' | ').replace(/\r?\n/g, ' ');
      if (cleanNote) lines.push(`1 NOTE ${cleanNote}`);
      famArray.forEach(f => {
        if (f.spouses.includes(p.id)) lines.push(`1 FAMS @${f.id}@`);
        if (f.children.includes(p.id)) lines.push(`1 FAMC @${f.id}@`);
      });
    });

    famArray.forEach(f => {
      lines.push(`0 @${f.id}@ FAM`);
      f.spouses.forEach((sid, idx) => {
        const sp = byId(sid);
        const tag = sp && sp.sex === 'F' ? 'WIFE' : (sp && sp.sex === 'M' ? 'HUSB' : (idx === 0 ? 'HUSB' : 'WIFE'));
        lines.push(`1 ${tag} @${indiMap[sid]}@`);
      });
      f.children.forEach(cid => lines.push(`1 CHIL @${indiMap[cid]}@`));
    });

    lines.push('0 TRLR');
    downloadFile(`${prefix}.ged`, lines.join('\r\n'), 'text/plain;charset=utf-8');
    showToast('GEDCOM 5.5.1 (.ged) exportado.');
  }

  function importJSON(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        const list = Array.isArray(parsed) ? parsed : parsed.people;
        if (!Array.isArray(list) || list.length === 0) throw new Error('Formato inválido');
        people = list;
        savePeople();
        renderAll();
        showToast(`Importadas ${people.length} fichas.`);
      } catch (err) {
        showToast('Error al leer el archivo JSON.');
      }
    };
    reader.readAsText(file);
  }

  function switchTab(tabName) {
    ui.activeTab = tabName;
    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.setAttribute('aria-selected', btn.getAttribute('data-tab') === tabName ? 'true' : 'false');
    });
    ['tree', 'directory', 'history', 'archives'].forEach(t => {
      document.getElementById('panel-' + t).classList.toggle('hidden', t !== tabName);
    });
    if (tabName === 'tree') requestAnimationFrame(drawLinks);
    if (tabName === 'directory') renderDirectory();
    if (tabName === 'archives') renderArchives();
  }

  function renderAll() {
    renderKPIs();
    renderTree();
    renderDirectory();
    renderArchives();
  }

  let listenersBound = false;
  function bindAppListeners() {
    if (listenersBound) return;
    listenersBound = true;

    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });
    document.querySelectorAll('[data-branch]').forEach(btn => {
      btn.addEventListener('click', () => {
        ui.branch = btn.getAttribute('data-branch');
        document.querySelectorAll('[data-branch]').forEach(b => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
        renderTree();
      });
    });
    document.getElementById('tree-search').addEventListener('input', (e) => {
      ui.search = e.target.value;
      renderTree();
    });
    document.querySelectorAll('.zoom-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        ui.zoom = Number(btn.getAttribute('data-zoom')) || 1;
        document.getElementById('tree-zoom-wrapper').style.transform = `scale(${ui.zoom})`;
        document.querySelectorAll('.zoom-btn').forEach(b => {
          b.className = b === btn
            ? 'zoom-btn px-2 py-1 rounded bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold cursor-pointer'
            : 'zoom-btn px-2 py-1 rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer';
        });
        requestAnimationFrame(drawLinks);
      });
    });

    document.getElementById('dir-status-filter').addEventListener('change', renderDirectory);
    document.getElementById('dir-gen-filter').addEventListener('change', renderDirectory);
    document.getElementById('btn-add-person').addEventListener('click', () => openEditModal(null, {}));
    document.getElementById('btn-quick-uncle').addEventListener('click', openQuickSiblingModal);
    document.getElementById('btn-theme').addEventListener('click', toggleTheme);
    document.getElementById('btn-copy-link').addEventListener('click', async () => {
      const shareUrl = `${window.location.origin}${window.location.pathname}#k=${encodeURIComponent(sessionKeyStr)}`;
      try {
        await navigator.clipboard.writeText(shareUrl);
        showToast('Enlace privado copiado al portapapeles.');
      } catch (e) {
        prompt('Copia tu enlace privado:', shareUrl);
      }
    });
    document.getElementById('btn-export-ged').addEventListener('click', exportGEDCOM);
    document.getElementById('btn-export-json').addEventListener('click', exportJSON);
    document.getElementById('input-import-json').addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) importJSON(e.target.files[0]);
      e.target.value = '';
    });
    document.getElementById('btn-reset').addEventListener('click', () => {
      if (!confirm('¿Restaurar los datos originales del expediente y borrar ediciones locales?')) return;
      people = clone(decryptedBundle.people);
      savePeople();
      renderAll();
      showToast('Datos originales restaurados.');
    });
    document.getElementById('btn-lock').addEventListener('click', () => {
      decryptedBundle = null;
      people = [];
      sessionKeyStr = '';
      sessionCryptoKey = null;
      window.location.hash = '';
      document.getElementById('app-root').classList.add('hidden');
      document.getElementById('lock-screen').classList.remove('hidden');
      document.getElementById('unlock-key-input').value = '';
      document.title = 'Visor genealógico cifrado';
    });

    document.getElementById('detail-close').addEventListener('click', closeDetail);
    document.getElementById('detail-modal').addEventListener('click', (e) => {
      if (e.target.id === 'detail-modal') closeDetail();
    });
    document.getElementById('detail-edit-btn').addEventListener('click', () => {
      const p = byId(ui.selectedId);
      if (p) openEditModal(p, null);
    });
    document.getElementById('detail-add-sibling-btn').addEventListener('click', () => {
      const p = byId(ui.selectedId);
      if (!p) return;
      openEditModal(null, {
        surnames: p.surnames,
        generation: p.generation,
        branch: p.branch,
        status: 'confirmado',
        parentIds: p.parentIds || [],
        place: p.place || '',
        relationLabel: `Hermano/a de ${p.givenName || p.name}`
      });
    });
    document.getElementById('detail-delete-btn').addEventListener('click', () => {
      if (ui.selectedId) deletePerson(ui.selectedId);
    });

    document.getElementById('edit-close').addEventListener('click', closeEditModal);
    document.getElementById('edit-cancel').addEventListener('click', closeEditModal);
    document.getElementById('edit-modal').addEventListener('click', (e) => {
      if (e.target.id === 'edit-modal') closeEditModal();
    });
    document.getElementById('edit-form').addEventListener('submit', handleSaveForm);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeEditModal();
        closeDetail();
      }
    });
    window.addEventListener('resize', () => {
      if (ui.activeTab === 'tree') requestAnimationFrame(drawLinks);
    });
  }

  let cachedEnvelope = null;
  async function loadEnvelope() {
    if (cachedEnvelope) return cachedEnvelope;
    const res = await fetch('./payload.enc.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('No se pudo cargar el archivo cifrado.');
    cachedEnvelope = await res.json();
    return cachedEnvelope;
  }

  async function unlockWithKey(candidateKey) {
    const errEl = document.getElementById('unlock-error');
    const loadEl = document.getElementById('lock-loading');
    errEl.classList.add('hidden');
    loadEl.classList.remove('hidden');

    try {
      const env = await loadEnvelope();
      const { data, key } = await decryptEnvelope(env, candidateKey);
      sessionKeyStr = candidateKey;
      sessionCryptoKey = key;
      decryptedBundle = data;

      const storedPeople = await decryptLocal(LOCAL_ENC_KEY);
      people = Array.isArray(storedPeople) && storedPeople.length > 0 ? storedPeople : clone(data.people);
      const storedChecks = await decryptLocal(LOCAL_CHK_KEY);
      checks = storedChecks && typeof storedChecks === 'object' ? storedChecks : {};

      document.getElementById('lock-screen').classList.add('hidden');
      document.getElementById('app-root').classList.remove('hidden');
      bindAppListeners();
      renderHeaderAndStatic();
      renderAll();
    } catch (e) {
      errEl.textContent = 'Clave incorrecta o archivo no válido. Comprueba que abriste el enlace privado completo.';
      errEl.classList.remove('hidden');
    } finally {
      loadEl.classList.add('hidden');
    }
  }

  function extractHashKey() {
    const h = window.location.hash || '';
    const m = h.match(/(?:^#|&)k=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  document.getElementById('lock-theme-btn').addEventListener('click', toggleTheme);
  document.getElementById('unlock-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = document.getElementById('unlock-key-input').value.trim();
    if (!val) return;
    unlockWithKey(val);
  });

  const initialKey = extractHashKey();
  if (initialKey) {
    unlockWithKey(initialKey);
  }
})();
