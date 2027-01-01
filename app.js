(function () {
  'use strict';

  const PREV_ENC_KEY = 'viewer_state_enc_v25';
  const PREV_ENC_KEY2 = 'viewer_state_enc_v24';
  const LOCAL_ENC_KEY = 'viewer_state_enc_v26';
  const LOCAL_LEADS_KEY = 'viewer_leads_enc_v2';
  const LOCAL_CHK_KEY = 'viewer_checks_enc_v1';
  const THEME_KEY = /(?:^#|&)(?:ro|ver)=1(?:&|$)/.test(window.location.hash || '') ? 'viewer_ro_theme' : 'viewer_theme';

  let sessionKeyStr = '';
  let sessionCryptoKey = null;
  let decryptedBundle = null;
  let people = [];
  let checks = {};
  let leadsState = { dismissed: {}, added: {} };
  let pendingLeadId = null;
  const GEN_SHORT = {
    5: 'Tatarabuelos',
    4: 'Bisabuelos',
    3: 'Abuelos',
    2: 'Padres y Tíos',
    1: 'Primos y Parejas',
    0: 'Nueva Gen.'
  };

  let ui = {
    activeTab: 'tree',
    treeView: (typeof window !== 'undefined' && window.innerWidth < 768) ? 'mobile' : 'canvas',
    presentMode: false,
    collapsedGroups: {},
    branch: 'all',
    search: '',
    zoom: 1,
    zoomMode: 'fit',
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

  async function saveLeadsState() {
    try {
      const enc = await encryptLocal(leadsState);
      if (enc) localStorage.setItem(LOCAL_LEADS_KEY, enc);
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

  function applyTheme(mode) {
    const root = document.documentElement;
    let dark = mode === 'dark';
    if (mode === 'auto') dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.classList.toggle('dark', dark);
    document.querySelectorAll('[data-theme-opt]').forEach((b) => {
      const on = b.getAttribute('data-theme-opt') === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    if (ui.activeTab === 'tree') requestAnimationFrame(updateTreeGeometry);
  }

  function setTheme(mode) {
    try { if (mode === 'auto') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, mode); } catch (e) {}
    applyTheme(mode);
  }

  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch (e) {}
    document.querySelectorAll('[data-theme-opt]').forEach((b) => {
      b.addEventListener('click', () => setTheme(b.getAttribute('data-theme-opt')));
    });
    const fallbackTheme = THEME_KEY === 'viewer_ro_theme' ? 'light' : 'auto';
    applyTheme(saved === 'dark' || saved === 'light' ? saved : fallbackTheme);
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const fn = () => { let s = null; try { s = localStorage.getItem(THEME_KEY); } catch (e) {} if (s !== 'dark' && s !== 'light') applyTheme('auto'); };
      if (mq.addEventListener) mq.addEventListener('change', fn);
    }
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
    if (status === 'confirmado') return '<span class="badge-confirmado text-[11px] sm:text-xs font-medium px-2 py-0.5 rounded-full">Confirmado</span>';
    if (status === 'colateral') return '<span class="badge-colateral text-[11px] sm:text-xs font-medium px-2 py-0.5 rounded-full">Colateral conf.</span>';
    return '<span class="badge-archivo text-[11px] sm:text-xs font-medium px-2 py-0.5 rounded-full">Por nombrar</span>';
  }

  function personInitials(p) {
    if (!p || !p.givenName || String(p.givenName).trim().startsWith('[')) return '?';
    const g = String(p.givenName).trim();
    const s = String(p.surnames || '').trim();
    const firstG = g.charAt(0).toUpperCase();
    const firstS = s ? s.split(/\s+/)[0].charAt(0).toUpperCase() : '';
    return (firstG + firstS) || '?';
  }

  function avatarClass(p) {
    if (p && p.isProband) return 'avatar-tronco';
    if (p && p.status === 'confirmado') return 'avatar-confirmado';
    if (p && p.status === 'colateral') return 'avatar-colateral';
    return 'avatar-archivo';
  }

  function personMapUrl(p) {
    const srcs = (p && p.sources) || [];
    for (let i = 0; i < srcs.length; i++) {
      const u = safeUrl(srcs[i].url);
      if (u && u.includes('google.com/maps')) return u;
    }
    return '';
  }

  function shortBranchLabel(full) {
    return String(full || '').replace(/\s*\(.*\)$/, '').trim();
  }

  function shortFirstName(p) {
    if (!p) return '';
    const g = String(p.givenName || p.name || '').trim();
    return g || '';
  }

  const SURNAME_PREFIXES = new Set(['de', 'del', 'da', 'do', 'dos', 'das', 'la', 'las', 'los', 'san', 'santa']);

  function splitSurnames(raw) {
    const tokens = String(raw || '').trim().split(/\s+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      let chunk = tokens[i];
      while (SURNAME_PREFIXES.has(tokens[i].toLowerCase()) && i + 1 < tokens.length) {
        i++;
        chunk += ' ' + tokens[i];
      }
      out.push(chunk);
    }
    return out;
  }

  function firstSurnameOf(p) {
    if (!p) return '';
    const units = splitSurnames(p.surnames);
    return units[0] || '';
  }

  function deduceSurnamesFromParents(parentIds) {
    const parents = (parentIds || []).map(byId).filter(Boolean);
    if (parents.length === 0) return '';
    if (parents.length === 1) return firstSurnameOf(parents[0]);
    const father = parents.find(p => p.sex === 'M');
    const mother = parents.find(p => p.sex === 'F');
    const maternalFirst = parents.some(p => p.childSurnameOrder === 'maternal_first');
    let ordered;
    if (father && mother) {
      ordered = maternalFirst ? [mother, father] : [father, mother];
    } else {
      ordered = maternalFirst ? [parents[1], parents[0]] : [parents[0], parents[1]];
    }
    return ordered.map(firstSurnameOf).filter(Boolean).join(' ');
  }

  function applyLogicalSurnames(list) {
    if (!Array.isArray(list)) return;
    list.forEach(p => {
      if (!p || p.preserveSurnameOrder || p.isGroupPlaceholder) return;
      if (!Array.isArray(p.parentIds) || p.parentIds.length === 0) return;
      const deduced = deduceSurnamesFromParents(p.parentIds);
      if (!deduced) return;
      const curUnits = splitSurnames(p.surnames);
      const dedUnits = splitSurnames(deduced);
      if (curUnits.length === 0 || (curUnits.length === 1 && dedUnits.length === 2 && curUnits[0].toLowerCase() === dedUnits[0].toLowerCase())) {
        p.surnames = deduced;
        p.name = `${p.givenName || ''} ${p.surnames}`.trim();
      }
    });
  }

  function activeLeadCount() {
    const leads = (decryptedBundle && decryptedBundle.leads) || [];
    return leads.filter(l => !leadsState.dismissed[l.id] && !leadsState.added[l.id]).length;
  }

  function updateLeadsTabBadge() {
    const btn = document.getElementById('tab-btn-leads');
    if (!btn) return;
    const n = activeLeadCount();
    btn.textContent = n > 0 ? `Pistas por Confirmar (${n})` : 'Pistas por Confirmar';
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

    const pTitle = document.getElementById('present-title');
    if (pTitle) pTitle.textContent = m.title;

    ['all', 'paterna', 'materna'].forEach(key => {
      const btn = document.querySelector(`[data-branch="${key}"]`);
      if (!btn) return;
      const full = m.branchLabels[key] || key;
      const short = key === 'all' ? 'Todo' : shortBranchLabel(full).replace(/^Rama\s+/i, '');
      const dot = key === 'paterna'
        ? '<span class="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style="background:var(--branch-paterna)"></span>'
        : (key === 'materna' ? '<span class="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style="background:var(--branch-materna)"></span>' : '');
      btn.innerHTML = `${dot}<span class="sm:hidden">${esc(short)}</span><span class="hidden sm:inline">${esc(full)}</span>`;
    });

    const branchSel = document.getElementById('f-branch');
    branchSel.innerHTML = Object.entries(m.branchOptions)
      .map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`)
      .join('');

    const hGrid = document.getElementById('homonyms-grid');
    hGrid.innerHTML = (decryptedBundle.homonyms || []).map(h => `
      <div class="p-3 rounded-lg bg-[var(--background)] border border-[var(--card-border)] space-y-1">
        <div class="font-semibold text-[var(--foreground)]">${esc(h.title)}</div>
        <p class="text-[var(--muted-foreground)]">${esc(h.body)} <strong class="${h.warn ? 'text-[var(--warning)]' : 'text-[var(--foreground)]'}">${esc(h.tag)}</strong></p>
      </div>
    `).join('');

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
    const confirmed = realPeople.filter(p => p.status === 'confirmado' || p.status === 'colateral').length;
    const pendingAncestors = realPeople.filter(p => p.status === 'archivo').length;
    const leadsCount = activeLeadCount();
    document.getElementById('kpi-bar').innerHTML = `
      <div class="px-1.5 sm:px-3 py-1.5 sm:py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)] text-center sm:text-left">
        <div class="text-base sm:text-lg font-bold tabular-nums leading-tight text-[var(--foreground)]">${realPeople.length}</div>
        <div class="text-[11px] sm:text-xs text-[var(--muted-foreground)] leading-tight"><span class="sm:hidden">Árbol</span><span class="hidden sm:inline">En el árbol</span></div>
      </div>
      <div class="px-1.5 sm:px-3 py-1.5 sm:py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)] text-center sm:text-left">
        <div class="text-base sm:text-lg font-bold tabular-nums leading-tight text-[var(--success)]">${confirmed}</div>
        <div class="text-[11px] sm:text-xs text-[var(--muted-foreground)] leading-tight"><span class="sm:hidden">Confirm.</span><span class="hidden sm:inline">Confirmados</span></div>
      </div>
      <div class="px-1.5 sm:px-3 py-1.5 sm:py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)] text-center sm:text-left">
        <div class="text-base sm:text-lg font-bold tabular-nums leading-tight text-[var(--primary)]">${pendingAncestors}</div>
        <div class="text-[11px] sm:text-xs text-[var(--muted-foreground)] leading-tight"><span class="sm:hidden">Faltan</span><span class="hidden sm:inline">Por nombrar</span></div>
      </div>
      <div class="px-1.5 sm:px-3 py-1.5 sm:py-2 rounded-lg bg-[var(--background)] border border-[var(--card-border)] text-center sm:text-left">
        <div class="text-base sm:text-lg font-bold tabular-nums leading-tight text-[var(--warning)]">${leadsCount}</div>
        <div class="text-[11px] sm:text-xs text-[var(--muted-foreground)] leading-tight"><span class="sm:hidden">Pistas</span><span class="hidden sm:inline">Pistas separadas</span></div>
      </div>
    `;
    updateLeadsTabBadge();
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

  const SUB_BRANCH_COLORS = {
    n2_6: '#7c3aed',  // Alfonso - Violeta
    n2_10: '#db2777', // Mª del Pilar - Rosa
    n2_7: '#059669',  // Demetrio - Esmeralda
    n2_11: '#ea580c', // Evelio - Naranja
    n2_8: '#4f46e5',  // Mª del Carmen - Índigo
    n2_15: '#0284c7', // Mª Trinidad - Cian
    n2_16: '#65a30d', // Mª Isabel - Oliva
    n2_9: '#c026d3',  // Mª de la Paz - Fucsia
    n3_15: '#0d9488', // Manuel Otero Suárez - Teal
    n3_18: '#d97706'  // Víctor Guerreiro Quintás - Ámbar
  };
  function subBranchAccent(p, depth) {
    if (!p) return 'var(--branch-tronco)';
    if (SUB_BRANCH_COLORS[p.id]) return SUB_BRANCH_COLORS[p.id];
    const d = depth || 0;
    if (d < 5 && Array.isArray(p.parentIds) && p.parentIds.length > 0) {
      for (let i = 0; i < p.parentIds.length; i++) {
        const par = byId(p.parentIds[i]);
        if (par) {
          const hit = subBranchAccent(par, d + 1);
          if (hit && !hit.startsWith('var(')) return hit;
        }
      }
    }
    if (d === 0 && p.spouseId) {
      const sp = byId(p.spouseId);
      if (sp) {
        const hit = subBranchAccent(sp, 1);
        if (hit && !hit.startsWith('var(')) return hit;
      }
    }
    if (p.branch === 'paterna') return 'var(--branch-paterna)';
    if (p.branch === 'materna') return 'var(--branch-materna)';
    return 'var(--branch-tronco)';
  }
  function coupleAccent(list) {
    for (let i = 0; i < list.length; i++) {
      const col = subBranchAccent(list[i]);
      if (col && !col.startsWith('var(')) return col;
    }
    if (list.some(p => p.branch === 'tronco')) return 'var(--branch-tronco)';
    if (list.some(p => p.branch === 'paterna')) return 'var(--branch-paterna)';
    return 'var(--branch-materna)';
  }

  function branchClass(p) {
    if (!p) return '';
    if (p.branch === 'paterna') return 'card-branch-paterna';
    if (p.branch === 'materna') return 'card-branch-materna';
    return 'card-branch-tronco';
  }
  function coupleBranchClass(list) {
    if (list.some(p => p.branch === 'tronco')) return 'couple-branch-tronco';
    if (list.some(p => p.branch === 'paterna')) return 'couple-branch-paterna';
    if (list.some(p => p.branch === 'materna')) return 'couple-branch-materna';
    return '';
  }
  function branchStrokeColor(branch) {
    if (branch === 'paterna') return 'var(--branch-paterna)';
    if (branch === 'materna') return 'var(--branch-materna)';
    return 'var(--branch-tronco)';
  }

  function buildCard(p) {
    const hit = matchesSearch(p);
    const dimClass = ui.search.trim() && !hit ? 'opacity-30' : '';
    const cardStyle = p.isProband
      ? 'card-proband ' + branchClass(p)
      : (branchClass(p) + (p.status === 'archivo' ? ' card-archivo' : ''));
    const deathMark = p.deceased && !String(p.name).includes('†') ? ' <span class="text-[var(--muted-foreground)]" title="Fallecido/a">†</span>' : '';
    const houseLower = String(decryptedBundle.meta.houseName || '').toLowerCase();
    const houseTag = p.house && houseLower && String(p.house).toLowerCase().includes(houseLower.split(' ').pop())
      ? `<span class="badge-house text-xs px-1.5 py-0.5 rounded font-medium">${esc(p.house)}</span>`
      : '';
    const extraAction = p.isGroupPlaceholder
      ? `<button type="button" data-quick-add="sibling" class="mt-2 w-full px-2 py-1 rounded-md text-xs font-semibold bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90 cursor-pointer">${esc(decryptedBundle.meta.quickSiblingButtonLabel)}</button>`
      : '';

    return `
      <div class="relative flex flex-col shrink-0">
        <button type="button" data-person-id="${esc(p.id)}"
          style="--card-accent:${subBranchAccent(p)};" class="tree-card card-sub-accent ${cardStyle} ${dimClass} w-[176px] text-left rounded-xl bg-[var(--card)] border border-[var(--border)] p-2.5 space-y-1 cursor-pointer"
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

  function hasOwnBranch(p) {
    return Boolean((p.spouseId && byId(p.spouseId)) || people.some(c => (c.parentIds || []).includes(p.id)));
  }

  function renderCoupleOrSingle(ids) {
    const present = ids.map(byId).filter(p => p && matchesBranch(p));
    if (present.length === 0) return '';
    if (present.length === 2 && (present[0].spouseId === present[1].id || present[1].spouseId === present[0].id)) {
      return `
        <div style="--card-accent:${coupleAccent(present)};" class="couple-box couple-sub-accent ${coupleBranchClass(present)} inline-flex shrink-0 items-stretch justify-center gap-2 p-2 rounded-xl border border-[var(--card-border)]">
          ${buildCard(present[0])}
          <div class="flex items-center justify-center w-4 text-xs font-bold text-[var(--primary)] select-none shrink-0" aria-hidden="true">×</div>
          ${buildCard(present[1])}
        </div>
      `;
    }
    return present.map(p => `<div class="inline-flex shrink-0 items-stretch">${buildCard(p)}</div>`).join('');
  }

  function renderSiblingGroupOrCards(list, cols = 3) {
    const seen = new Set();
    const filtered = [];
    const inList = new Set(list.filter(Boolean).map(p => p.id));
    list.forEach(p => {
      if (!p || seen.has(p.id) || !matchesBranch(p)) return;
      const sp0 = p.spouseId && byId(p.spouseId);
      if (sp0 && inList.has(sp0.id) && (!p.parentIds || p.parentIds.length === 0) && sp0.parentIds && sp0.parentIds.length) return;
      seen.add(p.id);
      filtered.push(p);
    });
    if (filtered.length === 0) return '';

    const expanded = [];
    const compactByParent = new Map();
    const ungroupedCompact = [];

    filtered.forEach(p => {
      if (hasOwnBranch(p)) {
        expanded.push(p);
        return;
      }
      const pk = (p.parentIds || []).slice().sort().join('|');
      if (!pk) {
        ungroupedCompact.push(p);
        return;
      }
      if (!compactByParent.has(pk)) compactByParent.set(pk, []);
      compactByParent.get(pk).push(p);
    });

    const parts = [];
    compactByParent.forEach((bucket, pk) => {
      if (bucket.length >= 3) {
        const firstSurn = bucket[0].surnames || '';
        const sharedSurnames = firstSurn && bucket.every(p => p.surnames === firstSurn) ? firstSurn : '';
        const deceasedCount = bucket.filter(p => p.deceased).length;
        const aliveCount = bucket.length - deceasedCount;
        const summaryText = deceasedCount > 0 ? `${aliveCount} vivos · ${deceasedCount} †` : `${bucket.length}`;
        parts.push(`
          <div data-sibling-group="${esc(pk)}" style="--card-accent:${coupleAccent(bucket)};" class="couple-sub-accent inline-flex flex-col shrink-0 rounded-xl border border-[var(--border)] ${coupleBranchClass(bucket)} p-3 gap-2.5">
            <div class="flex items-center justify-between gap-2 pb-1.5 border-b border-[var(--card-border)]">
              <span class="text-xs font-bold text-[var(--foreground)]">Hermanos/as ${sharedSurnames ? esc(sharedSurnames) + ' ' : ''}(${bucket.length})</span>
              <span class="text-xs text-[var(--muted-foreground)] whitespace-nowrap">${esc(summaryText)}</span>
            </div>
            <div class="grid ${cols === 2 ? 'grid-cols-2' : 'grid-cols-3'} gap-2.5">
              ${bucket.map(buildCard).join('')}
            </div>
          </div>
        `);
      } else {
        bucket.forEach(p => parts.push(`<div class="inline-flex shrink-0 items-stretch">${buildCard(p)}</div>`));
      }
    });

    ungroupedCompact.forEach(p => parts.push(`<div class="inline-flex shrink-0 items-stretch">${buildCard(p)}</div>`));
    const emitted = new Set();
    expanded.forEach(p => {
      if (emitted.has(p.id)) return;
      emitted.add(p.id);
      if (p.spouseId && byId(p.spouseId)) {
        emitted.add(p.spouseId);
        parts.push(renderCoupleOrSingle([p.id, p.spouseId]));
      } else {
        parts.push(renderCoupleOrSingle([p.id]));
      }
    });

    return parts.join('');
  }

  function renderGenHeader(gen, label) {
    return `
      <div class="flex items-center gap-3">
        <span class="text-xs font-bold text-[var(--muted-foreground)] bg-[var(--card)] border border-[var(--border)] px-2.5 py-0.5 rounded-full whitespace-nowrap">${esc(label || ('GEN ' + gen))}</span>
        <div class="h-px flex-1 bg-[var(--card-border)]"></div>
      </div>
    `;
  }

  function renderTree() {
    const rowsEl = document.getElementById('tree-rows');
    const gl = decryptedBundle.meta.genLabels || {};
    const layout = decryptedBundle.meta.treeLayout || {};
    const coreSet = new Set(decryptedBundle.coreIds || []);

    function extrasForGen(gen, branchFilter) {
      return people.filter(p => {
        if (p.generation !== gen || coreSet.has(p.id) || !matchesBranch(p)) return false;
        if (branchFilter === 'paterna') return p.branch === 'paterna';
        if (branchFilter === 'materna') return p.branch === 'materna';
        if (branchFilter === 'tronco') return p.branch === 'tronco';
        return true;
      });
    }

    let html = '';

    if (ui.branch === 'all') {
      const gen5 = people.filter(p => p.generation === 5 && matchesBranch(p));
      if (gen5.length > 0) {
        html += `
          <div class="space-y-2 pb-2" data-gen-row="5">
            ${renderGenHeader(5, gl[5] || 'GEN V')}
            <div class="flex flex-nowrap items-start justify-center gap-6">
              ${gen5.map(p => renderCoupleOrSingle([p.id])).join('')}
            </div>
          </div>
        `;
      }

      const g4Pat = (layout[4] || []).filter(s => s.branch === 'paterna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g4Mat = (layout[4] || []).filter(s => s.branch === 'materna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g4PatExt = extrasForGen(4, 'paterna').map(p => renderCoupleOrSingle([p.id])).join('');
      const g4MatExt = extrasForGen(4, 'materna').map(p => renderCoupleOrSingle([p.id])).join('');
      const g4TrExt = extrasForGen(4, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');

      html += `
        <div class="space-y-2 pb-2" data-gen-row="4">
          ${renderGenHeader(4, gl[4] || 'GEN IV')}
          <div class="grid grid-cols-2 gap-12 items-start">
            <div class="flex flex-nowrap items-start justify-center gap-6">
              ${g4PatExt}${g4Pat}
            </div>
            <div class="flex flex-nowrap items-start justify-center gap-6">
              ${g4Mat}${g4MatExt}${g4TrExt}
            </div>
          </div>
        </div>
      `;

      const g3Pat = (layout[3] || []).filter(s => s.branch === 'paterna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g3Mat = (layout[3] || []).filter(s => s.branch === 'materna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g3PatExt = renderSiblingGroupOrCards(extrasForGen(3, 'paterna'), 2);
      const g3MatExt = renderSiblingGroupOrCards(extrasForGen(3, 'materna'), 2);
      const g3TrExt = extrasForGen(3, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');

      html += `
        <div class="space-y-2 pb-2" data-gen-row="3">
          ${renderGenHeader(3, gl[3] || 'GEN III')}
          <div class="grid grid-cols-2 gap-12 items-start">
            <div class="flex flex-nowrap items-start justify-center gap-6">
              ${g3PatExt}${g3Pat}
            </div>
            <div class="flex flex-nowrap items-start justify-center gap-6">
              ${g3Mat}${g3MatExt}${g3TrExt}
            </div>
          </div>
        </div>
      `;

      const g2LeftCore = (layout[2] || []).filter(s => s.branch === 'paterna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g2CenterCore = (layout[2] || []).filter(s => s.branch === 'all').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const matGen2CorePeople = (layout[2] || [])
        .filter(s => s.branch === 'materna')
        .reduce((acc, s) => acc.concat(s.ids.map(byId).filter(Boolean)), []);
      const g2PatExt = extrasForGen(2, 'paterna').map(p => renderCoupleOrSingle([p.id])).join('');
      const g2MatExtPeople = extrasForGen(2, 'materna');
      const g2RightHtml = renderSiblingGroupOrCards(matGen2CorePeople.concat(g2MatExtPeople));
      const g2TrExt = renderSiblingGroupOrCards(extrasForGen(2, 'tronco'), 2);

      html += `
        <div class="space-y-2 pb-2" data-gen-row="2">
          ${renderGenHeader(2, gl[2] || 'GEN II')}
          <div class="grid items-start gap-10" style="grid-template-columns: minmax(404px, 1fr) auto minmax(404px, 1fr);">
            <div class="flex flex-nowrap items-start justify-end gap-4">
              ${g2PatExt}${g2LeftCore}
            </div>
            <div class="flex flex-nowrap items-start justify-center gap-4">
              ${g2CenterCore}${g2TrExt}
            </div>
            <div class="flex flex-nowrap items-start justify-start gap-4">
              ${g2RightHtml}
            </div>
          </div>
        </div>
      `;

      const g1LeftCore = (layout[1] || []).filter(s => s.branch === 'paterna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g1CenterCore = (layout[1] || []).filter(s => s.branch === 'all').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g1PatExt = extrasForGen(1, 'paterna').map(p => renderCoupleOrSingle([p.id])).join('');
      const g1MatExt = renderSiblingGroupOrCards(extrasForGen(1, 'materna'), 2);
      const g1TrExt = extrasForGen(1, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');

      html += `
        <div class="space-y-2 pb-2" data-gen-row="1">
          ${renderGenHeader(1, gl[1] || 'GEN I')}
          <div class="grid items-start gap-10" style="grid-template-columns: minmax(404px, 1fr) auto minmax(404px, 1fr);">
            <div class="flex flex-nowrap items-start justify-end gap-4">
              <div class="flex flex-nowrap items-start justify-center gap-4" style="min-width: 404px;">
                ${g1PatExt}${g1LeftCore}
              </div>
            </div>
            <div class="flex flex-nowrap items-start justify-center gap-4" style="min-width: 404px;">
              ${g1CenterCore}${g1TrExt}
            </div>
            <div class="flex flex-nowrap items-start justify-start gap-4">
              ${g1MatExt}
            </div>
          </div>
        </div>
      `;

      const g0LeftCore = (layout[0] || []).filter(s => s.branch === 'paterna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g0CenterCore = (layout[0] || []).filter(s => s.branch === 'all').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g0RightCore = (layout[0] || []).filter(s => s.branch === 'materna').map(s => renderCoupleOrSingle(s.ids)).filter(Boolean).join('');
      const g0PatExt = extrasForGen(0, 'paterna').map(p => renderCoupleOrSingle([p.id])).join('');
      const g0MatExt = renderSiblingGroupOrCards(extrasForGen(0, 'materna'), 2);
      const g0TrExt = extrasForGen(0, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');
      if (g0LeftCore || g0CenterCore || g0RightCore || g0PatExt || g0MatExt || g0TrExt) {
        html += `
          <div class="space-y-2 pb-2" data-gen-row="0">
            ${renderGenHeader(0, gl[0] || 'GEN 0')}
            <div class="grid items-start gap-10" style="grid-template-columns: minmax(404px, 1fr) auto minmax(404px, 1fr);">
              <div class="flex flex-nowrap items-start justify-end gap-3">
                ${g0PatExt}${g0LeftCore}
              </div>
              <div class="flex flex-nowrap items-start justify-center gap-4" style="min-width: 404px;">
                ${g0CenterCore}${g0TrExt}
              </div>
              <div class="flex flex-nowrap items-start justify-start gap-4">
                ${g0RightCore}${g0MatExt}
              </div>
            </div>
          </div>
        `;
      }

      const gm1PatExt = renderSiblingGroupOrCards(extrasForGen(-1, 'paterna'), 2);
      const gm1MatExt = renderSiblingGroupOrCards(extrasForGen(-1, 'materna'), 2);
      const gm1TrExt = extrasForGen(-1, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');
      if (gm1PatExt || gm1MatExt || gm1TrExt) {
        html += `
          <div class="space-y-2 pb-2" data-gen-row="-1">
            ${renderGenHeader(-1, gl['-1'] || 'GEN -1 · HIJOS DE SOBRINOS SEGUNDOS')}
            <div class="grid items-start gap-10" style="grid-template-columns: minmax(404px, 1fr) auto minmax(404px, 1fr);">
              <div class="flex flex-nowrap items-start justify-end gap-3">
                ${gm1PatExt}
              </div>
              <div class="flex flex-nowrap items-start justify-center gap-4" style="min-width: 404px;">
                ${gm1TrExt}
              </div>
              <div class="flex flex-nowrap items-start justify-start gap-4">
                ${gm1MatExt}
              </div>
            </div>
          </div>
        `;
      }
    } else {
      html = [5, 4, 3, 2, 1, 0, -1].map(g => {
        if (ui.branch === 'materna' && g === 2) {
          const leftCenter = (layout[2] || [])
            .filter(slot => slot.branch === 'all')
            .map(slot => renderCoupleOrSingle(slot.ids))
            .filter(Boolean)
            .join('') + extrasForGen(2, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');
          const matCore = (layout[2] || [])
            .filter(s => s.branch === 'materna')
            .reduce((acc, s) => acc.concat(s.ids.map(byId).filter(Boolean)), []);
          const rightSibs = renderSiblingGroupOrCards(matCore.concat(extrasForGen(2, 'materna')));
          if (!leftCenter && !rightSibs) return '';
          return `
            <div class="space-y-2 pb-2" data-gen-row="2">
              ${renderGenHeader(2, gl[2] || 'GEN II')}
              <div class="grid items-start gap-8" style="grid-template-columns: 600px 1fr;">
                <div class="flex flex-nowrap items-start justify-center gap-4">
                  ${leftCenter}
                </div>
                <div class="flex flex-nowrap items-start justify-start gap-4">
                  ${rightSibs}
                </div>
              </div>
            </div>
          `;
        }
        if (ui.branch === 'materna' && g === 1) {
          const leftKids = (layout[1] || [])
            .filter(slot => slot.branch === 'all')
            .map(slot => renderCoupleOrSingle(slot.ids))
            .filter(Boolean)
            .join('') + extrasForGen(1, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');
          const rightExtras = renderSiblingGroupOrCards(extrasForGen(1, 'materna'), 2);
          if (!leftKids && !rightExtras) return '';
          return `
            <div class="space-y-2 pb-2" data-gen-row="1">
              ${renderGenHeader(1, gl[1] || 'GEN I')}
              <div class="grid items-start gap-8" style="grid-template-columns: 600px 1fr;">
                <div class="flex flex-nowrap items-start justify-center gap-4">
                  ${leftKids}
                </div>
                <div class="flex flex-nowrap items-start justify-start gap-4">
                  ${rightExtras}
                </div>
              </div>
            </div>
          `;
        }
        if (ui.branch === 'materna' && g === 0) {
          const leftGen0 = (layout[0] || [])
            .filter(slot => slot.branch === 'all')
            .map(slot => renderCoupleOrSingle(slot.ids))
            .filter(Boolean)
            .join('') + extrasForGen(0, 'tronco').map(p => renderCoupleOrSingle([p.id])).join('');
          const rightGen0 = renderSiblingGroupOrCards(extrasForGen(0, 'materna'), 2);
          if (!leftGen0 && !rightGen0) return '';
          return `
            <div class="space-y-2 pb-2" data-gen-row="0">
              ${renderGenHeader(0, gl[0] || 'GEN 0')}
              <div class="grid items-start gap-8" style="grid-template-columns: 600px 1fr;">
                <div class="flex flex-nowrap items-start justify-center gap-4">
                  ${leftGen0}
                </div>
                <div class="flex flex-nowrap items-start justify-start gap-4">
                  ${rightGen0}
                </div>
              </div>
            </div>
          `;
        }

        const blocks = [];
        (layout[g] || []).forEach(slot => {
          if (slot.branch === 'all' || ui.branch === slot.branch) {
            blocks.push(renderCoupleOrSingle(slot.ids));
          }
        });
        extrasForGen(g, 'all').forEach(ep => blocks.push(renderCoupleOrSingle([ep.id])));
        const content = blocks.filter(Boolean).join('');
        if (!content) return '';

        return `
          <div class="space-y-2 pb-2" data-gen-row="${g}">
            ${renderGenHeader(g, gl[g] || ('GEN ' + g))}
            <div class="flex flex-nowrap items-start justify-center gap-8">
              ${content}
            </div>
          </div>
        `;
      }).join('');
    }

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

    syncTreeViewUI();
    renderMobileTree();
    if (ui.treeView === 'canvas') {
      requestAnimationFrame(updateTreeGeometry);
    }
  }

  function syncTreeViewUI() {
    const mob = document.getElementById('mobile-tree-view');
    const vp = document.getElementById('tree-viewport');
    const zc = document.getElementById('canvas-zoom-controls');
    if (mob) mob.classList.toggle('hidden', ui.treeView !== 'mobile');
    if (vp) vp.classList.toggle('hidden', ui.treeView !== 'canvas');
    if (zc) zc.classList.toggle('hidden', ui.treeView !== 'canvas');
    document.querySelectorAll('[data-tree-view]').forEach(btn => {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-tree-view') === ui.treeView ? 'true' : 'false');
    });
  }

  function buildMobilePersonTile(p, compact) {
    const death = p.deceased && !String(p.name).includes('†') ? ' <span class="text-[var(--muted-foreground)] font-normal">†</span>' : '';
    const cardTone = p.isProband
      ? 'card-proband ' + branchClass(p)
      : (branchClass(p) + (p.status === 'archivo' ? ' card-archivo' : ''));
    const statusDot = p.status === 'confirmado'
      ? 'bg-[var(--success)]'
      : (p.status === 'colateral' ? 'bg-[var(--warning)]' : 'border border-dashed border-[var(--muted-foreground)]');
    const houseShort = p.house && String(decryptedBundle.meta.houseName || '').toLowerCase() && String(p.house).toLowerCase().includes(String(decryptedBundle.meta.houseName).toLowerCase().split(' ').pop())
      ? `<span class="badge-house text-[10px] px-1.5 py-0.5 rounded font-medium leading-none inline-block mt-0.5">${esc(p.house)}</span>`
      : '';
    const subLabel = p.deceased
      ? (p.vital && p.vital.includes('distinta') ? p.vital : (p.relationLabel || 'Fallecido/a'))
      : (p.relationLabel || p.vital || '');
    const mapUrl = personMapUrl(p);
    const avSize = compact ? 'w-7 h-7 text-[11px]' : 'w-8 h-8 text-xs';

    return `
      <button type="button" data-mob-jump-id="${esc(p.id)}"
        style="--card-accent:${subBranchAccent(p)};" class="tree-card card-sub-accent ${cardTone} w-full h-full min-h-[68px] text-left rounded-xl bg-[var(--card)] border border-[var(--border)] p-2.5 flex flex-col gap-1.5 cursor-pointer"
        aria-label="Ver ficha de ${esc(p.name)}">
        <div class="flex items-start gap-2 min-w-0">
          <span class="avatar-monogram ${avatarClass(p)} ${avSize}" aria-hidden="true">${esc(personInitials(p))}</span>
          <div class="min-w-0 flex-1">
            <div class="mob-person-name text-[13px] font-bold leading-snug text-[var(--foreground)] mob-clamp-2">${esc(p.name)}${death}</div>
            <div class="flex items-center gap-1.5 mt-0.5">
              <span class="w-1.5 h-1.5 rounded-full shrink-0 ${statusDot}" aria-hidden="true"></span>
              <span class="text-[11px] text-[var(--muted-foreground)] truncate">${esc(subLabel)}</span>
            </div>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1 mt-auto">
          ${houseShort}
          ${mapUrl ? `<span class="text-[10px] font-medium text-[var(--link)] inline-flex items-center gap-0.5">📍 Mapa</span>` : ''}
        </div>
      </button>
    `;
  }

  function renderMobileTree() {
    const container = document.getElementById('mobile-tree-view');
    if (!container) return;
    const layout = decryptedBundle.meta.treeLayout || {};
    const gl = decryptedBundle.meta.genLabels || {};
    const coreSet = new Set(decryptedBundle.coreIds || []);
    const q = ui.search.trim().toLowerCase();

    function orderedGenPeople(gen) {
      const seen = new Set();
      const out = [];
      (layout[gen] || []).forEach(slot => {
        (slot.ids || []).forEach(id => {
          const p = byId(id);
          if (p && !seen.has(p.id) && matchesBranch(p)) {
            seen.add(p.id);
            out.push(p);
          }
        });
      });
      people.forEach(p => {
        if (p.generation === gen && !coreSet.has(p.id) && !seen.has(p.id) && matchesBranch(p)) {
          seen.add(p.id);
          out.push(p);
        }
      });
      return out;
    }

    const activeGens = [];
    const genSections = [];

    [5, 4, 3, 2, 1, 0, -1].forEach(g => {
      const list = orderedGenPeople(g);
      if (list.length === 0) return;

      const units = [];
      const used = new Set();
      const inGenSet = new Set(list.map(p => p.id));

      // 1. Group explicit couples first
      const couplesByOrder = [];
      const siblingsBuckets = new Map();
      const singles = [];

      list.forEach(p => {
        if (used.has(p.id)) return;
        const sp = p.spouseId ? byId(p.spouseId) : null;
        if (sp && inGenSet.has(sp.id) && !used.has(sp.id) && (sp.spouseId === p.id || p.spouseId === sp.id)) {
          used.add(p.id);
          used.add(sp.id);
          couplesByOrder.push({ type: 'couple', members: [p, sp] });
        } else if (!hasOwnBranch(p) && (p.parentIds || []).length > 0) {
          const pk = p.parentIds.slice().sort().join('|');
          if (!siblingsBuckets.has(pk)) siblingsBuckets.set(pk, []);
          siblingsBuckets.get(pk).push(p);
          used.add(p.id);
        } else {
          used.add(p.id);
          singles.push(p);
        }
      });

      couplesByOrder.forEach(u => units.push(u));
      singles.forEach(p => units.push({ type: 'single', members: [p] }));
      siblingsBuckets.forEach((bucket, pk) => {
        if (bucket.length >= 3) {
          units.push({ type: 'siblingGroup', pk, members: bucket });
        } else {
          bucket.forEach(p => units.push({ type: 'single', members: [p] }));
        }
      });

      const visibleUnits = q
        ? units.filter(u => u.members.some(matchesSearch))
        : units;

      if (visibleUnits.length === 0) return;
      activeGens.push(g);

      // Separate loose singles to lay them out in a clean 2-col grid
      const htmlParts = [];
      let pendingSingles = [];
      const flushSingles = () => {
        if (pendingSingles.length === 0) return;
        if (pendingSingles.length === 1) {
          const p = pendingSingles[0];
          const parents = (p.parentIds || []).map(byId).filter(Boolean);
          const pHint = parents.length ? `<div class="text-[11px] text-[var(--muted-foreground)] px-1 mb-1">Hijo/a de ${esc(parents.map(shortFirstName).join(' y '))}</div>` : '';
          htmlParts.push(`<div class="space-y-0.5">${pHint}${buildMobilePersonTile(p, false)}</div>`);
        } else {
          htmlParts.push(`<div class="grid grid-cols-2 gap-2">${pendingSingles.map(p => {
            const parents = (p.parentIds || []).map(byId).filter(Boolean);
            const pHint = parents.length ? `<div class="text-[10px] text-[var(--muted-foreground)] truncate px-0.5 mb-0.5">${esc(parents.map(shortFirstName).join(' × '))}</div>` : '';
            return `<div class="flex flex-col">${pHint}${buildMobilePersonTile(p, true)}</div>`;
          }).join('')}</div>`);
        }
        pendingSingles = [];
      };

      visibleUnits.forEach(u => {
        if (u.type === 'single') {
          pendingSingles.push(u.members[0]);
          return;
        }
        flushSingles();

        if (u.type === 'couple') {
          const [a, b] = u.members;
          const pairIds = new Set([a.id, b.id]);
          const kids = people.filter(c => (c.parentIds || []).some(pid => pairIds.has(pid)) && matchesBranch(c));
          const mapUrl = personMapUrl(a) || personMapUrl(b);
          const branchKids = kids.filter(hasOwnBranch);
          const leafKids = kids.filter(k => !hasOwnBranch(k));
          const leafKey = [a.id, b.id].sort().join('|');

          let kidsBar = '';
          if (kids.length > 0) {
            let chips = '';
            if (kids.length > 4 && leafKids.length >= 3) {
              chips = branchKids.map(k => `<button type="button" data-mob-jump-id="${esc(k.id)}" class="min-h-[30px] px-2.5 py-1 rounded-full text-[11px] font-medium bg-[var(--background)] border border-[var(--border)] text-[var(--foreground)] cursor-pointer">${esc(shortFirstName(k))}${k.deceased ? ' †' : ''}</button>`).join('');
              chips += `<button type="button" data-mob-scroll-sib="${esc(leafKey)}" class="min-h-[30px] px-2.5 py-1 rounded-full text-[11px] font-semibold bg-[var(--secondary)] border border-[var(--border)] text-[var(--primary)] cursor-pointer">+ ${leafKids.length} hermanos/as ↓</button>`;
            } else {
              chips = kids.map(k => `<button type="button" data-mob-jump-id="${esc(k.id)}" class="min-h-[30px] px-2.5 py-1 rounded-full text-[11px] font-medium bg-[var(--background)] border border-[var(--border)] text-[var(--foreground)] cursor-pointer">${esc(shortFirstName(k))}${k.deceased ? ' †' : ''}</button>`).join('');
            }
            kidsBar = `<div class="pt-2 border-t border-[var(--card-border)] flex flex-wrap items-center gap-1.5"><span class="text-[11px] font-semibold text-[var(--muted-foreground)] mr-0.5">↓ Hijos/as:</span>${chips}</div>`;
          }

          const mapBar = mapUrl
            ? `<a href="${esc(mapUrl)}" target="_blank" rel="noopener noreferrer" data-mob-map="1" class="min-h-[30px] inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold border border-[var(--border)] bg-[var(--background)] text-[var(--link)] hover:border-[var(--primary)]">📍 Ver casa en Mapa ↗</a>`
            : '';

          htmlParts.push(`
            <div style="--card-accent:${coupleAccent([a, b])};" class="couple-sub-accent rounded-2xl border border-[var(--border)] bg-[var(--content)] p-2.5 space-y-2">
              <div class="relative grid grid-cols-2 gap-2 items-stretch">
                ${buildMobilePersonTile(a, true)}
                <span class="couple-join-badge" aria-hidden="true">×</span>
                ${buildMobilePersonTile(b, true)}
              </div>
              ${(mapBar || kidsBar) ? `<div class="space-y-2">${mapBar ? `<div>${mapBar}</div>` : ''}${kidsBar}</div>` : ''}
            </div>
          `);
        } else if (u.type === 'siblingGroup') {
          const bucket = u.members;
          const fs = bucket[0].surnames || '';
          const surn = fs && bucket.every(p => p.surnames === fs) ? fs : '';
          const dc = bucket.filter(p => p.deceased).length;
          const ac = bucket.length - dc;
          const summary = dc > 0 ? `${ac} vivos · ${dc} †` : `${bucket.length}`;
          const isCollapsed = Boolean(ui.collapsedGroups[u.pk]) && !q;

          htmlParts.push(`
            <div data-mob-sib-group="${esc(u.pk)}" class="rounded-2xl border border-[var(--border)] bg-[var(--content)] p-2.5 space-y-2.5">
              <button type="button" data-mob-sib-toggle="${esc(u.pk)}" aria-expanded="${isCollapsed ? 'false' : 'true'}"
                class="w-full flex items-center justify-between gap-2 text-left pb-1.5 ${isCollapsed ? '' : 'border-b border-[var(--card-border)]'} cursor-pointer">
                <div class="min-w-0">
                  <div class="text-xs font-bold text-[var(--foreground)]">Hermanos/as ${surn ? esc(surn) + ' ' : ''}(${bucket.length})</div>
                  <div class="text-[11px] text-[var(--muted-foreground)]">${esc(summary)}</div>
                </div>
                <span class="shrink-0 text-[11px] font-semibold px-2.5 py-1 rounded-full bg-[var(--card)] border border-[var(--border)] text-[var(--primary)]">${isCollapsed ? 'Ver todos ▾' : 'Plegar ▴'}</span>
              </button>
              <div class="${isCollapsed ? 'hidden' : 'grid grid-cols-2 sm:grid-cols-3 gap-2'}">
                ${bucket.map(p => buildMobilePersonTile(p, true)).join('')}
              </div>
            </div>
          `);
        }
      });
      flushSingles();

      const spine = genSections.length > 0 ? 'mobile-lineage-spine' : '';
      const genRoman = g === 0 ? 'G0' : `G${g}`;
      genSections.push(`
        <section data-mob-gen="${g}" class="${spine} scroll-mt-14 space-y-2.5">
          <div class="flex items-center gap-2">
            <span class="inline-flex items-center gap-1.5 text-xs font-bold text-[var(--foreground)] bg-[var(--card)] border border-[var(--border)] px-2.5 py-1 rounded-full">
              <span class="text-[var(--primary)]">${esc(genRoman)}</span>
              <span>${esc(GEN_SHORT[g] || ('Gen ' + g))}</span>
            </span>
            <span class="h-px flex-1 bg-[var(--card-border)]"></span>
            <span class="text-[11px] text-[var(--muted-foreground)] tabular-nums">${list.length}</span>
          </div>
          <div class="space-y-2.5">${htmlParts.join('')}</div>
        </section>
      `);
    });

    if (genSections.length === 0) {
      container.innerHTML = `<div class="p-6 text-center text-xs text-[var(--muted-foreground)] rounded-xl border border-[var(--border)] bg-[var(--background)]">No hay personas que coincidan con el filtro actual.</div>`;
      return;
    }

    const navStrip = `
      <div class="mob-gen-strip -mx-1 px-1 py-1.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar border-b border-[var(--card-border)]" aria-label="Saltar a generación">
        ${activeGens.map(g => `
          <button type="button" data-mob-goto="${g}" class="shrink-0 min-h-[32px] px-2.5 py-1 rounded-full text-[11px] font-semibold bg-[var(--background)] border border-[var(--border)] text-[var(--foreground)] hover:border-[var(--primary)] cursor-pointer">
            ${g === 0 ? 'G0' : 'G' + g} · ${esc(GEN_SHORT[g] || '')}
          </button>
        `).join('')}
      </div>
    `;

    container.innerHTML = navStrip + `<div class="space-y-5 pt-1">${genSections.join('')}</div>`;

    container.querySelectorAll('[data-mob-jump-id]').forEach(el => {
      el.addEventListener('click', () => openDetail(el.getAttribute('data-mob-jump-id')));
    });
    container.querySelectorAll('[data-mob-goto]').forEach(btn => {
      btn.addEventListener('click', () => {
        const g = btn.getAttribute('data-mob-goto');
        const target = container.querySelector(`[data-mob-gen="${g}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
    container.querySelectorAll('[data-mob-sib-toggle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const pk = btn.getAttribute('data-mob-sib-toggle');
        ui.collapsedGroups[pk] = !ui.collapsedGroups[pk];
        renderMobileTree();
      });
    });
    container.querySelectorAll('[data-mob-scroll-sib]').forEach(btn => {
      btn.addEventListener('click', () => {
        const pk = btn.getAttribute('data-mob-scroll-sib');
        if (ui.collapsedGroups[pk]) {
          delete ui.collapsedGroups[pk];
          renderMobileTree();
        }
        requestAnimationFrame(() => {
          const target = container.querySelector(`[data-mob-sib-group="${CSS.escape(pk)}"]`);
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });
    });
  }

  function getOffsetRect(el, ancestor) {
    let x = 0;
    let y = 0;
    let cur = el;
    while (cur && cur !== ancestor) {
      x += cur.offsetLeft;
      y += cur.offsetTop;
      cur = cur.offsetParent;
      if (cur && cur !== ancestor) {
        x += cur.clientLeft || 0;
        y += cur.clientTop || 0;
      }
    }
    return {
      cx: x + el.offsetWidth / 2,
      top: y,
      bottom: y + el.offsetHeight
    };
  }

  function updateTreeGeometry() {
    const viewport = document.getElementById('tree-viewport');
    const sizer = document.getElementById('tree-scroll-sizer');
    const wrapper = document.getElementById('tree-zoom-wrapper');
    const stage = document.getElementById('tree-stage');
    if (!viewport || !sizer || !wrapper || !stage) return;
    if (ui.activeTab !== 'tree') return;

    const rawW = stage.scrollWidth;
    const rawH = stage.scrollHeight;
    if (rawW === 0 || rawH === 0) return;

    let z = ui.zoom;
    const isNarrow = window.innerWidth < 768;
    if (ui.zoomMode === 'fit') {
      const avail = Math.max(280, viewport.clientWidth - 4);
      const minFit = isNarrow ? 0.20 : 0.62;
      z = avail < rawW ? Math.max(minFit, Math.min(1, avail / rawW)) : 1;
      ui.zoom = z;
    } else if (ui.zoomMode === 'comfort') {
      z = 0.78;
      ui.zoom = z;
    } else {
      z = Math.max(0.20, Math.min(1.35, z));
      ui.zoom = z;
    }

    const sizerW = Math.ceil(rawW * z);
    const sizerH = Math.ceil(rawH * z);
    wrapper.style.transform = `scale(${z})`;
    wrapper.style.width = `${rawW}px`;
    wrapper.style.height = `${rawH}px`;
    sizer.style.width = `${sizerW}px`;
    sizer.style.height = `${sizerH}px`;

    const readout = document.getElementById('zoom-readout');
    if (readout) readout.textContent = `${Math.round(z * 100)}%`;

    drawLinks(rawW, rawH);

    if (ui.zoomMode === 'comfort') {
      viewport.scrollLeft = Math.max(0, Math.round((sizerW - viewport.clientWidth) / 2));
    }
  }

  function drawLinks(rawW, rawH) {
    const stage = document.getElementById('tree-stage');
    const svg = document.getElementById('tree-links');
    if (!stage || !svg) return;

    const w = rawW || stage.scrollWidth;
    const h = rawH || stage.scrollHeight;
    if (w === 0 || h === 0) return;

    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const cardRects = {};
    stage.querySelectorAll('[data-person-id]').forEach(el => {
      cardRects[el.getAttribute('data-person-id')] = getOffsetRect(el, stage);
    });

    const groupRects = {};
    const groupedPersonIds = new Set();
    stage.querySelectorAll('[data-sibling-group]').forEach(el => {
      const gk = el.getAttribute('data-sibling-group');
      if (!gk) return;
      groupRects[gk] = getOffsetRect(el, stage);
      el.querySelectorAll('[data-person-id]').forEach(cardEl => {
        groupedPersonIds.add(cardEl.getAttribute('data-person-id'));
      });
    });

    // Agrupar hijos visibles por unidad familiar (padres visibles ordenados)
    const families = new Map();
    const addedGroupChildren = new Map();
    people.forEach(child => {
      if (!child.parentIds || child.parentIds.length === 0) return;
      const cRect = cardRects[child.id];
      if (!cRect) return;
      const visibleParents = child.parentIds
        .map(pid => ({ id: pid, r: cardRects[pid] }))
        .filter(x => x.r);
      if (visibleParents.length === 0) return;

      const key = visibleParents.map(p => p.id).sort().join('|');
      if (!families.has(key)) {
        families.set(key, {
          gen: child.generation,
          branch: child.branch || 'tronco',
          accent: subBranchAccent(child),
          parents: visibleParents,
          children: []
        });
      }
      if (groupedPersonIds.has(child.id) && groupRects[key]) {
        const synKey = `${key}`;
        const existing = addedGroupChildren.get(synKey);
        if (!existing) {
          const entry = { p: { status: child.status }, r: groupRects[key] };
          addedGroupChildren.set(synKey, entry);
          families.get(key).children.push(entry);
        } else {
          if (child.status === 'confirmado') existing.p.status = 'confirmado';
          else if (child.status === 'colateral' && existing.p.status !== 'confirmado') existing.p.status = 'colateral';
        }
      } else {
        families.get(key).children.push({ p: child, r: cRect });
      }
    });

    // Agrupar unidades por generación para escalonar canales horizontales sin solapamiento
    const byGen = new Map();
    families.forEach(fam => {
      if (!byGen.has(fam.gen)) byGen.set(fam.gen, []);
      byGen.get(fam.gen).push(fam);
    });

    const paths = [];
    byGen.forEach(list => {
      list.sort((a, b) => {
        const ax = a.parents.reduce((s, p) => s + p.r.cx, 0) / a.parents.length;
        const bx = b.parents.reduce((s, p) => s + p.r.cx, 0) / b.parents.length;
        return ax - bx;
      });

      const globalMaxParentBottom = Math.max(...list.map(f => Math.max(...f.parents.map(p => p.r.bottom)) + (f.parents.length >= 2 ? 14 : 4)));
      const globalMinChildTop = Math.min(...list.map(f => Math.min(...f.children.map(c => c.r.top))));
      const bandTop = globalMaxParentBottom + 14;
      const bandBottom = Math.max(bandTop + 20, globalMinChildTop - 16);

      list.forEach((fam, idx) => {
        const hasConfirmed = fam.children.some(c => c.p.status === 'confirmado');
        const hasColateral = fam.children.some(c => c.p.status === 'colateral');
        const trunkColor = hasConfirmed ? (fam.accent || branchStrokeColor(fam.branch)) : (hasColateral ? 'var(--warning)' : 'var(--muted-foreground)');
        const trunkDash = hasConfirmed ? '' : 'stroke-dasharray="5 4"';

        let trunkX;
        let trunkStartY;
        if (fam.parents.length >= 2) {
          const sortedP = fam.parents.slice().sort((a, b) => a.r.cx - b.r.cx);
          const pLeft = sortedP[0].r;
          const pRight = sortedP[sortedP.length - 1].r;
          const yMarriage = Math.max(pLeft.bottom, pRight.bottom) + 12;
          paths.push(`<path d="M ${pLeft.cx.toFixed(1)} ${pLeft.bottom.toFixed(1)} L ${pLeft.cx.toFixed(1)} ${yMarriage.toFixed(1)} L ${pRight.cx.toFixed(1)} ${yMarriage.toFixed(1)} L ${pRight.cx.toFixed(1)} ${pRight.bottom.toFixed(1)}" fill="none" stroke="${trunkColor}" stroke-width="2.2" stroke-opacity="0.85" ${trunkDash} />`);
          trunkX = (pLeft.cx + pRight.cx) / 2;
          trunkStartY = yMarriage;
        } else {
          trunkX = fam.parents[0].r.cx;
          trunkStartY = fam.parents[0].r.bottom;
        }

        const t = list.length === 1 ? 0.5 : idx / (list.length - 1);
        const midY = bandTop + t * (bandBottom - bandTop);

        // Tronco vertical
        paths.push(`<path d="M ${trunkX.toFixed(1)} ${trunkStartY.toFixed(1)} L ${trunkX.toFixed(1)} ${midY.toFixed(1)}" fill="none" stroke="${trunkColor}" stroke-width="1.8" stroke-opacity="0.75" ${trunkDash} />`);

        // Barra horizontal de hermanos
        const busPoints = [trunkX, ...fam.children.map(c => c.r.cx)];
        const minX = Math.min(...busPoints);
        const maxX = Math.max(...busPoints);
        if (maxX - minX > 0.5) {
          paths.push(`<path d="M ${minX.toFixed(1)} ${midY.toFixed(1)} L ${maxX.toFixed(1)} ${midY.toFixed(1)}" fill="none" stroke="${trunkColor}" stroke-width="1.8" stroke-opacity="0.75" ${trunkDash} />`);
        }

        // Bajada individual a cada hijo
        fam.children.forEach(({ p, r }) => {
          const isDashed = p.status === 'colateral' || p.status === 'archivo';
          const color = p.status === 'confirmado' ? 'var(--primary)' : (p.status === 'colateral' ? 'var(--warning)' : 'var(--muted-foreground)');
          const dashAttr = isDashed ? 'stroke-dasharray="5 4"' : '';
          paths.push(`<path d="M ${r.cx.toFixed(1)} ${midY.toFixed(1)} L ${r.cx.toFixed(1)} ${r.top.toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.8" stroke-opacity="0.82" ${dashAttr} />`);
          paths.push(`<circle cx="${r.cx.toFixed(1)}" cy="${r.top.toFixed(1)}" r="3" fill="${color}" />`);
        });
      });
    });

    svg.innerHTML = paths.join('');
  }

  function renderLeads() {
    const container = document.getElementById('leads-container');
    if (!container) return;
    const m = decryptedBundle.meta;
    const leads = decryptedBundle.leads || [];
    const obit = decryptedBundle.obituary;

    const cardsHtml = leads.map(lead => {
      const isDismissed = Boolean(leadsState.dismissed[lead.id]);
      const isAdded = Boolean(leadsState.added[lead.id]);
      const cardOpacity = isDismissed ? 'opacity-60' : '';

      const statusPill = isAdded
        ? '<span class="badge-confirmado text-xs font-medium px-2 py-0.5 rounded-full">Añadido al árbol</span>'
        : (isDismissed
            ? '<span class="badge-archivo text-xs font-medium px-2 py-0.5 rounded-full">Descartada</span>'
            : '<span class="badge-colateral text-xs font-medium px-2 py-0.5 rounded-full">Sin confirmar</span>');

      const srcLinks = (lead.sources || []).map(s => {
        const u = safeUrl(s.url);
        return u
          ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" class="text-xs text-[var(--link)] hover:underline inline-block">↗ ${esc(s.title)}</a>`
          : `<span class="text-xs text-[var(--muted-foreground)] block">• ${esc(s.title)}</span>`;
      }).join('');

      const obitBlock = lead.hasObituaryImage && obit && obit.dataUrl
        ? `<div class="pt-1"><img src="${esc(obit.dataUrl)}" alt="${esc(lead.title)}" class="max-w-sm w-full rounded-lg border border-[var(--border)]" /></div>`
        : '';

      const actionButtons = isAdded
        ? `<span class="text-xs text-[var(--success)] font-medium">Ya incorporada a tu árbol directo.</span>`
        : (isDismissed
            ? `<button type="button" data-lead-restore="${esc(lead.id)}" class="px-3 py-1.5 rounded-lg text-xs font-medium border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] hover:border-[var(--primary)] cursor-pointer">Restaurar pista</button>`
            : `
              <button type="button" data-lead-add="${esc(lead.id)}" class="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90 cursor-pointer">✓ Es familiar: añadir al árbol</button>
              <button type="button" data-lead-dismiss="${esc(lead.id)}" class="px-3 py-1.5 rounded-lg text-xs font-medium border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:text-[var(--error)] hover:border-[var(--error)] cursor-pointer">✕ Descartar pista</button>
            `);

      return `
        <article class="bg-[var(--card)] border border-[var(--border)] rounded-xl p-4 sm:p-5 space-y-2.5 ${cardOpacity}">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="space-y-0.5 min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="text-base font-bold text-[var(--foreground)]">${esc(lead.title)}</h3>
                ${statusPill}
              </div>
              <div class="text-xs text-[var(--muted-foreground)]">${esc(lead.branchLabel)} · ${esc(lead.dates)} · ${esc(lead.place)}</div>
            </div>
          </div>
          <p class="text-xs sm:text-sm text-[var(--foreground)] leading-relaxed">${esc(lead.hypothesis)}</p>
          <p class="text-xs text-[var(--muted-foreground)]"><strong class="text-[var(--foreground)]">Fuente / detalle:</strong> ${esc(lead.evidence)}</p>
          ${obitBlock}
          ${srcLinks ? `<div class="space-y-1 pt-1">${srcLinks}</div>` : ''}
          <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--card-border)]">
            ${actionButtons}
          </div>
        </article>
      `;
    }).join('');

    container.innerHTML = `
      <div class="p-4 sm:p-5 rounded-xl border border-[var(--warning)]" style="background: color-mix(in srgb, var(--warning) 10%, transparent);">
        <h2 class="text-base font-bold text-[var(--foreground)]">${esc(m.leadsIntroTitle || 'Pistas sin confirmar')}</h2>
        <p class="text-xs sm:text-sm text-[var(--foreground)] opacity-90 mt-1 leading-relaxed">${esc(m.leadsIntroBody || '')}</p>
      </div>
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        ${cardsHtml}
      </div>
    `;

    container.querySelectorAll('[data-lead-add]').forEach(btn => {
      btn.addEventListener('click', () => {
        const lid = btn.getAttribute('data-lead-add');
        const lead = leads.find(x => x.id === lid);
        if (!lead) return;
        pendingLeadId = lid;
        openEditModal(null, clone(lead.preset || {}));
      });
    });

    container.querySelectorAll('[data-lead-dismiss]').forEach(btn => {
      btn.addEventListener('click', () => {
        const lid = btn.getAttribute('data-lead-dismiss');
        leadsState.dismissed[lid] = true;
        saveLeadsState();
        renderKPIs();
        renderLeads();
        showToast('Pista marcada como descartada.');
      });
    });

    container.querySelectorAll('[data-lead-restore]').forEach(btn => {
      btn.addEventListener('click', () => {
        const lid = btn.getAttribute('data-lead-restore');
        delete leadsState.dismissed[lid];
        saveLeadsState();
        renderKPIs();
        renderLeads();
        showToast('Pista restaurada.');
      });
    });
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

    const mobList = document.getElementById('dir-mobile-list');
    if (mobList) {
      mobList.innerHTML = filtered.map(p => {
        const death = p.deceased && !p.name.includes('†') ? ' †' : '';
        return `
          <button type="button" data-dir-mob-id="${esc(p.id)}"
            class="w-full text-left p-3 rounded-xl bg-[var(--background)] border border-[var(--card-border)] hover:border-[var(--primary)] flex items-start gap-2.5 cursor-pointer">
            <span class="avatar-monogram ${avatarClass(p)} w-9 h-9 text-xs mt-0.5" aria-hidden="true">${esc(personInitials(p))}</span>
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-sm font-bold text-[var(--foreground)] leading-snug">${esc(p.name)}${death}</span>
                ${statusBadgeHtml(p.status)}
              </div>
              <div class="text-xs text-[var(--muted-foreground)]">Gen ${p.generation} · ${esc(p.relationLabel || p.branch)}</div>
              ${p.place ? `<div class="text-xs text-[var(--muted-foreground)] truncate">${esc(p.place)}</div>` : ''}
            </div>
          </button>
        `;
      }).join('');
      mobList.querySelectorAll('[data-dir-mob-id]').forEach(btn => {
        btn.addEventListener('click', () => openDetail(btn.getAttribute('data-dir-mob-id')));
      });
    }
  }

  function renderArchives() {
    const ar = decryptedBundle.archives;
    const container = document.getElementById('archives-container');
    const mjUrl = safeUrl(ar.mjusticiaUrl || '');
    const ceilingItems = (ar.whyOnlineCeilingItems || []).map(item => `<li class="text-xs text-[var(--foreground)] leading-relaxed">${esc(item)}</li>`).join('');

    container.innerHTML = `
      <div class="space-y-1">
        <h2 class="text-lg font-bold text-[var(--foreground)]">${esc(ar.heading)}</h2>
        <p class="text-xs sm:text-sm text-[var(--muted-foreground)]">${esc(ar.subheading)}</p>
      </div>
      ${ceilingItems ? `
        <div class="p-4 rounded-xl bg-[var(--background)] border border-[var(--border)] space-y-2">
          <h3 class="text-sm font-bold text-[var(--foreground)]">${esc(ar.whyOnlineCeilingTitle || '')}</h3>
          <ul class="list-disc pl-5 space-y-1.5">${ceilingItems}</ul>
          ${mjUrl ? `<div class="pt-1"><a href="${esc(mjUrl)}" target="_blank" rel="noopener noreferrer" class="text-xs font-semibold text-[var(--link)] hover:underline">${esc(ar.mjusticiaLabel || mjUrl)}</a></div>` : ''}
        </div>
      ` : ''}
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

    const av = document.getElementById('detail-avatar');
    if (av) {
      av.className = `avatar-monogram ${avatarClass(p)} w-11 h-11 text-sm mt-0.5`;
      av.textContent = personInitials(p);
    }

    document.getElementById('detail-badges').innerHTML = `
      ${statusBadgeHtml(p.status)}
      <span class="text-[11px] sm:text-xs px-2 py-0.5 rounded-full border border-[var(--border)] text-[var(--muted-foreground)]">Gen ${p.generation}</span>
      ${p.house ? `<span class="badge-house text-[11px] sm:text-xs font-medium px-2 py-0.5 rounded-full">${esc(p.house)}</span>` : ''}
    `;
    document.getElementById('detail-title').textContent = p.name + (p.deceased && !p.name.includes('†') ? ' †' : '');
    document.getElementById('detail-relation').textContent = p.relationLabel || '';

    const mapLink = document.getElementById('detail-map-link');
    const mapUrl = personMapUrl(p);
    if (mapLink) {
      if (mapUrl) {
        mapLink.href = mapUrl;
        mapLink.classList.remove('hidden');
      } else {
        mapLink.classList.add('hidden');
      }
    }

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

    const parents = (p.parentIds || []).map(byId).filter(Boolean);
    const spouse = p.spouseId ? byId(p.spouseId) : null;
    const kids = people.filter(c => (c.parentIds || []).includes(p.id));
    const pIdSet = new Set(p.parentIds || []);
    const siblings = pIdSet.size > 0
      ? people.filter(s => s.id !== p.id && !s.isGroupPlaceholder && (s.parentIds || []).some(pid => pIdSet.has(pid)))
      : [];

    const miniTile = x => `
      <button type="button" data-jump-id="${esc(x.id)}"
        class="min-h-[42px] w-full text-left px-2.5 py-2 rounded-xl bg-[var(--background)] border border-[var(--border)] hover:border-[var(--primary)] flex items-center gap-2 cursor-pointer">
        <span class="avatar-monogram ${avatarClass(x)} w-7 h-7 text-[11px]" aria-hidden="true">${esc(personInitials(x))}</span>
        <span class="min-w-0 flex-1 text-xs font-semibold text-[var(--foreground)] leading-snug mob-clamp-2">${esc(x.name)}${x.deceased && !x.name.includes('†') ? ' †' : ''}</span>
      </button>
    `;

    const sections = [];
    if (parents.length) {
      sections.push(`<div class="space-y-1"><div class="text-[11px] font-semibold text-[var(--muted-foreground)]">↑ Progenitores</div><div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">${parents.map(miniTile).join('')}</div></div>`);
    }
    if (spouse) {
      sections.push(`<div class="space-y-1"><div class="text-[11px] font-semibold text-[var(--muted-foreground)]">♥ Cónyuge / Pareja</div><div>${miniTile(spouse)}</div></div>`);
    }
    if (kids.length) {
      sections.push(`<div class="space-y-1"><div class="text-[11px] font-semibold text-[var(--muted-foreground)]">↓ Hijos/as (${kids.length})</div><div class="grid grid-cols-2 gap-1.5">${kids.map(miniTile).join('')}</div></div>`);
    }
    if (siblings.length) {
      sections.push(`<div class="space-y-1"><div class="text-[11px] font-semibold text-[var(--muted-foreground)]">↔ Hermanos/as (${siblings.length})</div><div class="flex flex-wrap gap-1.5">${siblings.map(s => `<button type="button" data-jump-id="${esc(s.id)}" class="min-h-[32px] px-2.5 py-1 rounded-full text-xs bg-[var(--background)] border border-[var(--border)] text-[var(--foreground)] hover:border-[var(--primary)] cursor-pointer">${esc(shortFirstName(s))}${s.deceased ? ' †' : ''}</button>`).join('')}</div></div>`);
    }

    const famWrap = document.getElementById('detail-family-links');
    famWrap.innerHTML = sections.length
      ? sections.join('')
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
    const addChildBtn = document.getElementById('detail-add-child-btn');
    if (addChildBtn) addChildBtn.classList.toggle('hidden', p.generation <= -1);
    const editActions = document.getElementById('detail-edit-actions');
    const roHint = document.getElementById('detail-readonly-hint');
    if (editActions) editActions.classList.toggle('hidden', ui.presentMode);
    if (roHint) roHint.classList.toggle('hidden', !ui.presentMode);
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
    const fSurn = document.getElementById('f-surnames');
    const initialParents = data.parentIds || [];
    if (!data.surnames && initialParents.length > 0) {
      const deduced = deduceSurnamesFromParents(initialParents);
      fSurn.value = deduced;
      fSurn.dataset.autoValue = deduced;
    } else {
      fSurn.value = data.surnames || '';
      fSurn.dataset.autoValue = '';
    }
    document.getElementById('f-generation').value = String(data.generation != null ? data.generation : 2);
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
    pendingLeadId = null;
    openEditModal(null, clone(decryptedBundle.meta.quickSiblingPreset || {}));
  }

  function closeEditModal() {
    pendingLeadId = null;
    document.getElementById('edit-modal').classList.add('hidden');
  }

  function handleSaveForm(e) {
    e.preventDefault();
    const id = document.getElementById('f-id').value;
    const givenName = document.getElementById('f-given').value.trim();
    const parentIds = Array.from(document.getElementById('f-parents').selectedOptions).map(o => o.value);
    let surnames = document.getElementById('f-surnames').value.trim();
    if (!surnames && parentIds.length > 0) {
      surnames = deduceSurnamesFromParents(parentIds);
    }
    const fullName = `${givenName} ${surnames}`.trim();
    const rawGen = Number(document.getElementById('f-generation').value);
    const generation = Number.isNaN(rawGen) ? 2 : rawGen;
    const branch = document.getElementById('f-branch').value;
    const status = document.getElementById('f-status').value;
    const sex = document.getElementById('f-sex').value;
    const relationLabel = document.getElementById('f-relation').value.trim();
    const vital = document.getElementById('f-vital').value.trim();
    const place = document.getElementById('f-place').value.trim();
    const house = document.getElementById('f-house').value.trim();
    const spouseId = document.getElementById('f-spouse').value;
    const deceased = document.getElementById('f-deceased').value === 'si';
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
      if (pendingLeadId) {
        const lead = (decryptedBundle.leads || []).find(l => l.id === pendingLeadId);
        if (lead && lead.sources) target.sources = clone(lead.sources);
        if (lead && lead.hasObituaryImage) target.hasObituaryImage = true;
        leadsState.added[pendingLeadId] = true;
        delete leadsState.dismissed[pendingLeadId];
        saveLeadsState();
      }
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
    ['tree', 'leads', 'directory', 'history', 'archives'].forEach(t => {
      const el = document.getElementById('panel-' + t);
      if (el) el.classList.toggle('hidden', t !== tabName);
    });
    if (tabName === 'tree') requestAnimationFrame(updateTreeGeometry);
    if (tabName === 'leads') renderLeads();
    if (tabName === 'directory') renderDirectory();
    if (tabName === 'archives') renderArchives();
  }

  function renderAll() {
    renderKPIs();
    renderTree();
    renderLeads();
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
    const searchEl = document.getElementById('tree-search');
    const clearSearchEl = document.getElementById('btn-clear-search');
    searchEl.addEventListener('input', (e) => {
      ui.search = e.target.value;
      if (clearSearchEl) clearSearchEl.classList.toggle('hidden', !ui.search.trim());
      renderTree();
    });
    if (clearSearchEl) {
      clearSearchEl.addEventListener('click', () => {
        ui.search = '';
        searchEl.value = '';
        clearSearchEl.classList.add('hidden');
        renderTree();
      });
    }
    function setActiveZoomBtn(mode) {
      document.querySelectorAll('.zoom-btn').forEach(b => {
        const isActive = b.getAttribute('data-zoom') === mode;
        b.className = isActive
          ? 'zoom-btn min-h-[30px] px-2 py-1 rounded bg-[var(--primary)] text-[var(--primary-foreground)] font-semibold cursor-pointer'
          : 'zoom-btn min-h-[30px] px-2 py-1 rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] cursor-pointer';
      });
    }

    function togglePresentMode(on) {
      ui.presentMode = lockedReadOnly ? true : Boolean(on);
      if (ui.presentMode && ui.activeTab !== 'tree') switchTab('tree');
      const panel = document.getElementById('panel-tree');
      const topbar = document.getElementById('present-topbar');
      if (panel) panel.classList.toggle('present-mode-active', ui.presentMode);
      if (topbar) topbar.classList.toggle('hidden', !ui.presentMode);
      const exitBtn = document.getElementById('btn-exit-present');
      if (exitBtn) exitBtn.classList.toggle('hidden', lockedReadOnly);
      document.body.style.overflow = ui.presentMode ? 'hidden' : '';
      document.querySelectorAll('[data-quick-add]').forEach(el => el.classList.toggle('hidden', ui.presentMode));
      if (ui.treeView === 'canvas') requestAnimationFrame(updateTreeGeometry);
    }
    if (lockedReadOnly) togglePresentMode(true);

    function shareLink() {
      const shareUrl = `${window.location.origin}${window.location.pathname}#k=${encodeURIComponent(sessionKeyStr)}`;
      if (navigator.share) {
        navigator.share({ title: document.title, url: shareUrl }).catch(() => {
          // User dismissed or share unavailable — silently ignore AbortError
        });
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(shareUrl)
          .then(() => showToast('Enlace privado copiado al portapapeles.'))
          .catch(() => prompt('Copia tu enlace privado:', shareUrl));
      } else {
        prompt('Copia tu enlace privado:', shareUrl);
      }
    }

    document.querySelectorAll('[data-tree-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        ui.treeView = btn.getAttribute('data-tree-view');
        syncTreeViewUI();
        if (ui.treeView === 'canvas') requestAnimationFrame(updateTreeGeometry);
        else renderMobileTree();
      });
    });

    document.querySelectorAll('.zoom-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-zoom');
        ui.zoomMode = val === 'comfort' ? 'comfort' : 'fit';
        setActiveZoomBtn(ui.zoomMode);
        requestAnimationFrame(updateTreeGeometry);
      });
    });

    document.querySelectorAll('[data-zoom-step]').forEach(btn => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.getAttribute('data-zoom-step')) || 0;
        ui.zoomMode = 'manual';
        ui.zoom = Math.max(0.20, Math.min(1.35, Number((ui.zoom + delta).toFixed(2))));
        setActiveZoomBtn('');
        requestAnimationFrame(updateTreeGeometry);
      });
    });

    const vp = document.getElementById('tree-viewport');
    if (vp) {
      let pinchStartDist = 0;
      let pinchStartZoom = 1;
      const touchDist = ts => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
      vp.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2) {
          pinchStartDist = touchDist(e.touches);
          pinchStartZoom = ui.zoom;
        }
      }, { passive: true });
      vp.addEventListener('touchmove', (e) => {
        if (e.touches.length === 2 && pinchStartDist > 0) {
          e.preventDefault();
          const scale = touchDist(e.touches) / pinchStartDist;
          ui.zoomMode = 'manual';
          ui.zoom = Math.max(0.20, Math.min(1.35, Number((pinchStartZoom * scale).toFixed(3))));
          setActiveZoomBtn('');
          updateTreeGeometry();
        }
      }, { passive: false });
      vp.addEventListener('touchend', () => { pinchStartDist = 0; }, { passive: true });
    }

    const btnPresent = document.getElementById('btn-present');
    if (btnPresent) btnPresent.addEventListener('click', () => togglePresentMode(true));
    const btnExitPresent = document.getElementById('btn-exit-present');
    if (btnExitPresent) btnExitPresent.addEventListener('click', () => togglePresentMode(false));
    const btnShare = document.getElementById('btn-share');
    if (btnShare) btnShare.addEventListener('click', shareLink);
    const btnMoreTools = document.getElementById('btn-more-tools');
    const toolsDrawer = document.getElementById('tools-drawer');
    if (btnMoreTools && toolsDrawer) {
      btnMoreTools.addEventListener('click', () => {
        const isHidden = toolsDrawer.classList.toggle('hidden');
        btnMoreTools.setAttribute('aria-expanded', isHidden ? 'false' : 'true');
        btnMoreTools.textContent = isHidden ? 'Más opciones ▾' : 'Más opciones ▴';
      });
    }

    document.getElementById('dir-status-filter').addEventListener('change', renderDirectory);
    document.getElementById('dir-gen-filter').addEventListener('change', renderDirectory);
    document.getElementById('btn-add-person').addEventListener('click', () => {
      pendingLeadId = null;
      openEditModal(null, {});
    });
    document.getElementById('btn-quick-uncle').addEventListener('click', openQuickSiblingModal);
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
      leadsState = { dismissed: {}, added: {} };
      savePeople();
      saveLeadsState();
      renderAll();
      showToast('Datos originales restaurados.');
    });
    document.getElementById('btn-lock').addEventListener('click', () => {
      decryptedBundle = null;
      people = [];
      leadsState = { dismissed: {}, added: {} };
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
      pendingLeadId = null;
      const p = byId(ui.selectedId);
      if (p) openEditModal(p, null);
    });
    document.getElementById('detail-add-sibling-btn').addEventListener('click', () => {
      pendingLeadId = null;
      const p = byId(ui.selectedId);
      if (!p) return;
      openEditModal(null, {
        surnames: p.surnames || deduceSurnamesFromParents(p.parentIds || []),
        generation: p.generation,
        branch: p.branch,
        status: 'confirmado',
        parentIds: p.parentIds || [],
        place: p.place || '',
        relationLabel: `Hermano/a de ${p.givenName || p.name}`
      });
    });
    const detailAddChildBtn = document.getElementById('detail-add-child-btn');
    if (detailAddChildBtn) {
      detailAddChildBtn.addEventListener('click', () => {
        pendingLeadId = null;
        const p = byId(ui.selectedId);
        if (!p) return;
        const sp = p.spouseId ? byId(p.spouseId) : null;
        const parentIds = [p.id, sp ? sp.id : ''].filter(Boolean);
        const parentsLabel = [p, sp].filter(Boolean).map(shortFirstName).join(' y ');
        openEditModal(null, {
          surnames: deduceSurnamesFromParents(parentIds),
          generation: Math.max(0, p.generation - 1),
          branch: p.branch,
          status: 'confirmado',
          parentIds,
          place: p.place || '',
          relationLabel: `Hijo/a de ${parentsLabel}`
        });
      });
    }
    const fParentsSel = document.getElementById('f-parents');
    if (fParentsSel) {
      fParentsSel.addEventListener('change', () => {
        const fSurn = document.getElementById('f-surnames');
        const cur = fSurn.value.trim();
        if (!cur || cur === (fSurn.dataset.autoValue || '')) {
          const selIds = Array.from(fParentsSel.selectedOptions).map(o => o.value);
          const deduced = deduceSurnamesFromParents(selIds);
          fSurn.value = deduced;
          fSurn.dataset.autoValue = deduced;
        }
      });
    }
    const btnDeduce = document.getElementById('btn-deduce-surnames');
    if (btnDeduce) {
      btnDeduce.addEventListener('click', () => {
        const selIds = Array.from(document.getElementById('f-parents').selectedOptions).map(o => o.value);
        if (selIds.length === 0) {
          showToast('Selecciona primero uno o dos progenitores.');
          return;
        }
        const deduced = deduceSurnamesFromParents(selIds);
        if (!deduced) {
          showToast('Los progenitores seleccionados aún no tienen apellidos.');
          return;
        }
        const fSurn = document.getElementById('f-surnames');
        fSurn.value = deduced;
        fSurn.dataset.autoValue = deduced;
        showToast(`Apellidos sugeridos: ${deduced}`);
      });
    }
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
        const editOpen = !document.getElementById('edit-modal').classList.contains('hidden');
        const detailOpen = !document.getElementById('detail-modal').classList.contains('hidden');
        if (editOpen) closeEditModal();
        else if (detailOpen) closeDetail();
        else if (ui.presentMode && !lockedReadOnly) {
          ui.presentMode = false;
          document.getElementById('panel-tree').classList.remove('present-mode-active');
          document.getElementById('present-topbar').classList.add('hidden');
          document.body.style.overflow = '';
          if (ui.treeView === 'canvas') requestAnimationFrame(updateTreeGeometry);
        }
      }
    });
    window.addEventListener('resize', () => {
      if (ui.activeTab === 'tree' && ui.treeView === 'canvas') requestAnimationFrame(updateTreeGeometry);
    });
  }

  let cachedEnvelope = null;
  async function loadEnvelope() {
    if (cachedEnvelope) return cachedEnvelope;
    const res = await fetch('./payload.enc.json?v=26', { cache: 'no-store' });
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
      if (Array.isArray(storedPeople) && storedPeople.length > 0) {
        people = storedPeople;
      } else {
        people = clone(data.people);
        const prevPeople = (await decryptLocal(PREV_ENC_KEY)) || (await decryptLocal(PREV_ENC_KEY2));
        if (Array.isArray(prevPeople)) {
          const existingIds = new Set(people.map(p => p.id));
          prevPeople.forEach(x => {
            if (x && typeof x.id === 'string' && x.id.startsWith('u_') && !existingIds.has(x.id)) {
              people.push(x);
              existingIds.add(x.id);
            }
          });
        }
      }
      applyLogicalSurnames(people);
      const storedLeads = await decryptLocal(LOCAL_LEADS_KEY);
      leadsState = storedLeads && typeof storedLeads === 'object'
        ? { dismissed: storedLeads.dismissed || {}, added: storedLeads.added || {} }
        : { dismissed: {}, added: {} };
      const storedChecks = await decryptLocal(LOCAL_CHK_KEY);
      checks = storedChecks && typeof storedChecks === 'object' ? storedChecks : {};

      document.getElementById('lock-screen').classList.add('hidden');
      document.getElementById('app-root').classList.remove('hidden');
      if (lockedReadOnly) {
        ui.presentMode = true;
        document.body.classList.add('ro-senior');
        const guide = document.getElementById('ro-senior-guide');
        if (guide) guide.classList.remove('hidden');
        const kicker = document.getElementById('present-mode-kicker');
        if (kicker) kicker.textContent = 'Árbol Familiar · Solo lectura';
        try {
          if (!localStorage.getItem(THEME_KEY)) applyTheme('light');
        } catch (e) {}
      }
      bindAppListeners();
      renderHeaderAndStatic();
      renderAll();
      if (lockedReadOnly) document.querySelectorAll('[data-quick-add]').forEach(el => el.classList.add('hidden'));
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
  function isReadOnlyHash() {
    const h = window.location.hash || '';
    return /(?:^#|&)(?:ro|ver)=1(?:&|$)/.test(h);
  }
  const lockedReadOnly = isReadOnlyHash();
  if (lockedReadOnly) ui.treeView = 'mobile';
  initTheme();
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
