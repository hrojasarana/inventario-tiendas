/* ============================================================================
 * INVENTARIO IA — PWA MÓVIL (HTML5 + TAILWIND + VANILLA JS)
 * Conectada a backend/Code.gs (Google Apps Script Web App)
 *
 * Contrato estricto respetado:
 * - POST con Content-Type: text/plain;charset=utf-8 y body JSON.stringify(...)
 * - Catálogo compacto: { c, d, m, f, u, dec, a, ft, uf, st } (+ p solo SUPERVISOR)
 * - Regla decimales: dec === 1 habilita '.', dec === 0 solo enteros
 * - Familias: array intacto del backend (sin split por comas)
 * - Búsqueda 2 niveles: st === 1 primero + botón "Buscar en todo el Maestro" (st === 0)
 * ============================================================================ */

'use strict';

const CONFIG = {
  // Opcional: precarga aquí tu URL desplegada de Google Apps Script (.../exec)
  API_URL: '',
  DEFAULT_UBICACIONES: ['Mostrador', 'Estante A-01', 'Patio Fierros', 'Fondo'],
  PHOTO_MAX_SIDE: 1024,
  PHOTO_QUALITY: 0.72,
  TOAST_MS: 4000
};

const STORAGE_KEYS = {
  API_URL: 'inv_ia_api_url',
  SESSION: 'inv_ia_session',
  UBICACIONES: 'inv_ia_ubicaciones',
  UBICACION_ACTIVA: 'inv_ia_ubicacion_activa',
  FAMILIA_ACTIVA: 'inv_ia_familia_activa'
};

const IDB_CONFIG = {
  NAME: 'InventarioIA_DB',
  VERSION: 1,
  STORE: 'kv'
};

/* ============================================================================
 * 1. ESTADO GLOBAL DE LA APLICACIÓN
 * ============================================================================ */

const state = {
  apiUrl: '',
  loginPin: '',
  session: null, // { pin, usuario, almacen, rol, color_hex, bloque_activo }
  catalogo: [],
  catalogoMap: new Map(),
  familias: [],
  colaReconteo: [],
  acumuladoTienda: {},
  ubicaciones: [...CONFIG.DEFAULT_UBICACIONES],
  ubicacionActiva: CONFIG.DEFAULT_UBICACIONES[0],
  familiaActiva: 'TODAS',
  activeTab: 'conteo', // 'conteo' | 'reconteo'

  // Colas offline persistidas en IndexedDB
  offlineConteos: [],
  offlineFotos: [],
  offlineSinCodigo: [],
  isSyncing: false,
  isOnline: navigator.onLine,

  // Chat / resultados
  messages: [],
  msgSeq: 1,

  // Paso 2 (Producto fijado)
  pinned: null, // { item, ronda, ubicacionesRonda1, condicion, partials: [{id, value, formula}], draft: '', decWarning: '' }
  keypadOpen: false,
  isSaving: false,

  // Grabación de audio Push-to-Talk
  mediaRecorder: null,
  mediaStream: null,
  audioChunks: [],
  isRecording: false,
  pttDownAt: 0,
  isInterpreting: false,

  // Cámara / Modales
  cameraContext: null, // { mode: 'catalog' | 'sincod', codigo?, reemplazar? }
  sinCodPhotoBase64: '',
  modalFotoCodigo: null,
  modalPrecioCodigo: null,

  // Toast con Deshacer
  toastTimer: null,
  lastSavedForUndo: null
};

/* ============================================================================
 * 2. UTILIDADES: INDEXEDDB, AUDIO FEEDBACK, HÁPTICA Y FORMATO
 * ============================================================================ */

let idbPromise = null;

function openDB() {
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB no soportado'));
      return;
    }
    const req = indexedDB.open(IDB_CONFIG.NAME, IDB_CONFIG.VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_CONFIG.STORE)) {
        db.createObjectStore(IDB_CONFIG.STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return idbPromise;
}

async function idbGet(key) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_CONFIG.STORE, 'readonly');
      const req = tx.objectStore(IDB_CONFIG.STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch (_) {
    try {
      const raw = localStorage.getItem('idb_fb_' + key);
      return raw ? JSON.parse(raw) : undefined;
    } catch (__) {
      return undefined;
    }
  }
}

async function idbSet(key, value) {
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_CONFIG.STORE, 'readwrite');
      const req = tx.objectStore(IDB_CONFIG.STORE).put(value, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (_) {
    try {
      localStorage.setItem('idb_fb_' + key, JSON.stringify(value));
    } catch (__) {
      // Ignorar si excede cuota en fallback localStorage
    }
  }
}

let audioCtx = null;

function playBeep(type) {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioCtx) audioCtx = new AudioContextClass();
    if (audioCtx.state === 'suspended') audioCtx.resume();

    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);

    if (type === 'start') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, now);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
      osc.start(now);
      osc.stop(now + 0.09);
    } else if (type === 'stop') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, now);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
      osc.start(now);
      osc.stop(now + 0.09);
    } else if (type === 'success') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(587.33, now);
      osc.frequency.setValueAtTime(880, now + 0.06);
      gain.gain.setValueAtTime(0.1, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      osc.start(now);
      osc.stop(now + 0.16);
    } else if (type === 'error') {
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(220, now);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc.start(now);
      osc.stop(now + 0.18);
    }
  } catch (_) {
    // Web Audio opcional
  }
}

function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch (_) {
    // No soportado en iOS Safari
  }
}

function generateUUID() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function nowPeruString() {
  const d = new Date();
  // Formatear en hora local Perú (UTC-5)
  const utcMs = d.getTime() + d.getTimezoneOffset() * 60000;
  const peru = new Date(utcMs - 5 * 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    peru.getFullYear() + '-' +
    pad(peru.getMonth() + 1) + '-' +
    pad(peru.getDate()) + ' ' +
    pad(peru.getHours()) + ':' +
    pad(peru.getMinutes()) + ':' +
    pad(peru.getSeconds())
  );
}

function roundNum(num, dec = 4) {
  const f = Math.pow(10, dec);
  return Math.round((Number(num) + Number.EPSILON) * f) / f;
}

function formatQty(num) {
  const n = roundNum(num, 4);
  if (Number.isInteger(n)) return String(n);
  return String(n);
}

function escapeHtml(str) {
  return String(str === undefined || str === null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CONECTORES_FERRETERIA = new Set([
  'de', 'del', 'la', 'el', 'los', 'las', 'en', 'para', 'con', 'pulgada', 'pulgadas', 'pulg'
]);

const SINGULAR_EXCEPCIONES = new Set([
  'mts', 'cms', 'mms', 'kgs', 'gls', 'lbs', 'pcs', 'und', 'pza', 'gris', 'plus', 'gas', 'mas', 'dos', 'tres', 'seis', 'siete', 'diez', 'acero', 'fierro'
]);

function singularizarSimple(palabra) {
  if (!palabra || palabra.length < 4 || !/^[a-z]+$/.test(palabra)) return palabra;
  if (SINGULAR_EXCEPCIONES.has(palabra)) return palabra;
  if (palabra.endsWith('ces') && palabra.length >= 5) return palabra.slice(0, -3) + 'z';
  if (palabra.endsWith('iones') && palabra.length >= 7) return palabra.slice(0, -2);
  if (/(r|l|n|d)es$/.test(palabra) && palabra.length >= 5) return palabra.slice(0, -2);
  if (palabra.endsWith('s') && !palabra.endsWith('ss')) return palabra.slice(0, -1);
  return palabra;
}

function normalizarFerreteria(texto) {
  let s = String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // 1. Convertir frases habladas a medidas técnicas (orden específico -> general)
  s = s
    .replace(/\buno\s+y\s+medi[ao]\b/g, '1 1/2')
    .replace(/\bdos\s+y\s+medi[ao]\b/g, '2 1/2')
    .replace(/\btres\s+cuartos?\b/g, '3/4')
    .replace(/\bun\s+cuarto\b/g, '1/4')
    .replace(/\bun\s+octavo\b/g, '1/8')
    .replace(/\btres\s+octavos?\b/g, '3/8')
    .replace(/\bcinco\s+octavos?\b/g, '5/8')
    .replace(/\bsiete\s+octavos?\b/g, '7/8')
    .replace(/\bmedi[ao]\b/g, '1/2')
    .replace(/\b(?:numero|nro\.?|num\.?)\s*(\d+)/g, '#$1');

  // 2. Unificar "por" entre números y multiplicadores x / ×
  s = s
    .replace(/(\d+(?:[./]\d+)?)\s+por\s+(\d+(?:[./]\d+)?)/g, '$1x$2')
    .replace(/(\d+(?:[./]\d+)?)\s+por\s+(\d+(?:[./]\d+)?)/g, '$1x$2')
    .replace(/(\d+(?:[./]\d+)?)\s*[x×]\s*(\d+(?:[./]\d+)?)/g, '$1x$2')
    .replace(/(\d+(?:[./]\d+)?)\s*[x×]\s*(\d+(?:[./]\d+)?)/g, '$1x$2');

  // 3. Unificar símbolos (1/2" = 1/2, # 16 = #16, limpiar signos no técnicos)
  s = s
    .replace(/(\d+(?:\/\d+)?)\s*(?:"|''|″|”|“)/g, '$1')
    .replace(/#\s+(\d+)/g, '#$1')
    .replace(/['"“”″(),;:]+/g, ' ')
    .replace(/(^|\s)\.(?=\s|$)/g, ' ')
    .replace(/(?<![\d])\.(?![\d])/g, ' ')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return '';

  // 4. Quitar conectores y singularizar plurales simples
  const tokens = s.split(' ').filter(Boolean);
  const limpios = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (CONECTORES_FERRETERIA.has(tk)) continue;
    limpios.push(singularizarSimple(tk));
  }

  return limpios.join(' ');
}

function esTokenMedida(tk) {
  return /\d/.test(tk) && (tk.includes('/') || tk.includes('#') || tk.includes('x') || /^\d+(?:\.\d+)?$/.test(tk));
}

function getStoreMeta(almacen, rol) {
  if (rol === 'SUPERVISOR') {
    return {
      headerClass: 'bg-slate-900',
      themeColor: '#0f172a',
      label: almacen === 'TIENDA_2_FERRETERIA'
        ? 'SUPERVISOR • TIENDA 2'
        : (almacen === 'TIENDA_4_PERFILES' ? 'SUPERVISOR • TIENDA 4' : 'SUPERVISOR GENERAL')
    };
  }
  if (almacen === 'TIENDA_4_PERFILES') {
    return {
      headerClass: 'bg-amber-600',
      themeColor: '#d97706',
      label: 'TIENDA 4 PERFILES'
    };
  }
  return {
    headerClass: 'bg-blue-700',
    themeColor: '#1d4ed8',
    label: 'TIENDA 2 FERRETERÍA'
  };
}

/* ============================================================================
 * 3. CLIENTE API (GOOGLE APPS SCRIPT SIN CORS PREFLIGHT)
 * ============================================================================ */

async function callGasApi(action, extraPayload = {}, overridePin = null, overrideUrl = null) {
  const url = String(overrideUrl || state.apiUrl || '').trim();
  if (!url) {
    throw new Error('Configura primero la URL del Web App de Google Apps Script.');
  }

  const pin = overridePin !== null ? overridePin : (state.session ? state.session.pin : '');
  const body = {
    action,
    pin,
    ...extraPayload
  };

  if (state.session && state.session.rol === 'SUPERVISOR' && !body.almacen) {
    body.almacen = state.session.almacen;
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8'
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    throw new Error('Error HTTP ' + resp.status + ' del servidor.');
  }

  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error('Respuesta no válida del servidor Apps Script.');
  }

  if (!data || data.ok === false) {
    throw new Error((data && data.error) || 'Operación rechazada por el servidor.');
  }

  return data;
}

/* ============================================================================
 * 4. MOTOR DE BÚSQUEDA PRECISO CON NORMALIZACIÓN FERRETERA (2 NIVELES)
 * ============================================================================ */

function indexCatalog(catalogoRaw) {
  state.catalogo = [];
  state.catalogoMap = new Map();

  for (let i = 0; i < catalogoRaw.length; i++) {
    const raw = catalogoRaw[i];
    const normD = normalizarFerreteria(raw.d);
    const normM = normalizarFerreteria(raw.m);
    const normF = normalizarFerreteria(raw.f);
    const normC = String(raw.c || '').trim().toLowerCase();
    const fullText = (normC + ' ' + normD + ' ' + normM + ' ' + normF).trim();
    const words = fullText.split(' ').filter(Boolean);
    const descWords = normD.split(' ').filter(Boolean);

    const item = {
      c: String(raw.c || '').trim(),
      d: String(raw.d || '').trim(),
      m: String(raw.m || '').trim(),
      f: String(raw.f || '').trim(),
      u: String(raw.u || 'UND').trim(),
      dec: Number(raw.dec) === 1 ? 1 : 0,
      a: Number(raw.a) === 1 ? 1 : 0,
      ft: Number(raw.ft) === 1 ? 1 : 0,
      uf: String(raw.uf || '').trim(),
      st: Number(raw.st) === 1 ? 1 : 0,
      p: raw.p !== undefined ? Number(raw.p) : undefined,
      ss: raw.ss !== undefined ? Number(raw.ss) : undefined,
      s2: raw.s2 !== undefined ? Number(raw.s2) : undefined,
      s4: raw.s4 !== undefined ? Number(raw.s4) : undefined,
      _normC: normC,
      _normD: normD,
      _normM: normM,
      _normF: normF,
      _full: fullText,
      _words: words,
      _wordSet: new Set(words),
      _descWords: descWords
    };

    state.catalogo.push(item);
    state.catalogoMap.set(item.c, item);
  }
}

function evaluateCatalogItem(item, normQuery, rawCleanCode, tokens, familiaActiva) {
  let score = 0;
  let exactCode = false;
  let matchedCount = 0;
  let measureTokensTotal = 0;
  let measureExactCount = 0;

  if (item._normC === rawCleanCode) {
    score += 20000;
    exactCode = true;
  } else if (rawCleanCode.length >= 2 && item._normC.startsWith(rawCleanCode)) {
    score += 5000;
  } else if (rawCleanCode.length >= 3 && item._normC.includes(rawCleanCode)) {
    score += 1800;
  }

  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (!tk) continue;

    const isMeasure = esTokenMedida(tk);
    if (isMeasure) measureTokensTotal++;

    let tkScore = 0;
    if (item._normC === tk) {
      tkScore = 600;
    } else if (item._wordSet.has(tk)) {
      tkScore = isMeasure ? 450 : 180;
      if (isMeasure) measureExactCount++;
      if (item._descWords[0] === tk) tkScore += 140;
    } else if (!isMeasure && item._words.some((w) => w.startsWith(tk))) {
      tkScore = 115;
      if (item._descWords[0] && item._descWords[0].startsWith(tk)) tkScore += 80;
    } else if (!isMeasure && item._normD.includes(tk)) {
      tkScore = 80;
    } else if (isMeasure && item._normD.includes(tk)) {
      // Coincidencia parcial de medida (menor peso que medida exacta)
      tkScore = 120;
    } else if (item._normM.includes(tk)) {
      tkScore = 95;
    } else if (item._normF.includes(tk)) {
      tkScore = 55;
    } else if (item._normC.includes(tk)) {
      tkScore = 70;
    }

    if (tkScore > 0) {
      matchedCount++;
      score += tkScore;
    }
  }

  if (matchedCount === 0 && !exactCode) {
    return null;
  }

  const allMatched = exactCode || matchedCount === tokens.length;

  // Bonos de precisión: coincidencia inicial, todas las medidas exactas, familia activa, st === 1
  if (normQuery && item._normD.startsWith(normQuery)) {
    score += 500;
  } else if (tokens[0] && item._normD.startsWith(tokens[0])) {
    score += 220;
  }

  if (measureTokensTotal > 0 && measureExactCount === measureTokensTotal) {
    score += 420;
  }

  if (familiaActiva && familiaActiva !== 'TODAS' && item.f === familiaActiva) {
    score += 320;
  }

  if (item.st === 1) score += 180;
  if (item.a === 1) score += 20;

  const isExact = exactCode || (
    allMatched && (
      item._normD === normQuery ||
      item._normD.startsWith(normQuery) ||
      (measureTokensTotal > 0 && measureExactCount === measureTokensTotal)
    )
  );

  return { item, score, allMatched, isExact };
}

function searchCatalog(query, options = {}) {
  const { includeAllMaestro = false, exactCode = null, limit = 10 } = options;

  // Coincidencia directa por código explicitado por voz (ej. "código 004512")
  if (exactCode) {
    const cleanCode = String(exactCode).replace(/\s+/g, '').trim();
    const direct = state.catalogoMap.get(cleanCode);
    if (direct) {
      return { results: [direct], totalMatches: 1, hiddenMaestroCount: 0, isRelaxed: false, topExact: true };
    }
  }

  const rawCleanCode = String(query || '').replace(/\s+/g, '').trim().toLowerCase();
  const normQuery = normalizarFerreteria(query);
  if (!normQuery && !rawCleanCode) {
    return { results: [], totalMatches: 0, hiddenMaestroCount: 0, isRelaxed: false, topExact: false };
  }

  const tokens = Array.from(new Set((normQuery || rawCleanCode).split(' ').filter(Boolean)));
  const strictMatches = [];
  const relaxedMatches = [];
  let hiddenMaestroStrict = 0;
  let hiddenMaestroRelaxed = 0;

  for (let i = 0; i < state.catalogo.length; i++) {
    const item = state.catalogo[i];
    const ev = evaluateCatalogItem(item, normQuery, rawCleanCode, tokens, state.familiaActiva);
    if (!ev) continue;

    if (includeAllMaestro || item.st === 1) {
      if (ev.allMatched) strictMatches.push(ev);
      else relaxedMatches.push(ev);
    } else {
      if (ev.allMatched) hiddenMaestroStrict++;
      else hiddenMaestroRelaxed++;
    }
  }

  // Nivel 1 estricto (AND): solo relajar a coincidencias parciales si AND da 0 resultados
  const useRelaxed = strictMatches.length === 0 && relaxedMatches.length > 0;
  const pool = useRelaxed ? relaxedMatches : strictMatches;

  pool.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.item.st !== a.item.st) return b.item.st - a.item.st;
    return a.item.c.localeCompare(b.item.c);
  });

  const topExact = pool.length > 0 && !useRelaxed && (pool[0].isExact || pool.length === 1);

  return {
    results: pool.slice(0, limit).map((x) => x.item),
    totalMatches: pool.length,
    hiddenMaestroCount: hiddenMaestroStrict > 0 ? hiddenMaestroStrict : hiddenMaestroRelaxed,
    isRelaxed: useRelaxed,
    topExact
  };
}

/* ============================================================================
 * 5. AUTENTICACIÓN, CACHÉ OFFLINE Y SINCRONIZACIÓN
 * ============================================================================ */

async function persistCatalogCache() {
  if (!state.session) return;
  const compactCatalog = state.catalogo.map((it) => {
    const obj = {
      c: it.c, d: it.d, m: it.m, f: it.f, u: it.u,
      dec: it.dec, a: it.a, ft: it.ft, uf: it.uf, st: it.st
    };
    if (it.p !== undefined) obj.p = it.p;
    if (it.ss !== undefined) obj.ss = it.ss;
    if (it.s2 !== undefined) obj.s2 = it.s2;
    if (it.s4 !== undefined) obj.s4 = it.s4;
    return obj;
  });

  await idbSet('catalogo_cache', {
    pin: state.session.pin,
    almacen: state.session.almacen,
    bloque_activo: state.session.bloque_activo,
    familias: state.familias,
    catalogo: compactCatalog,
    cola_reconteo: state.colaReconteo,
    acumulado_tienda: state.acumuladoTienda,
    updatedAt: Date.now()
  });
}

async function persistOfflineQueues() {
  await idbSet('offline_conteos', state.offlineConteos);
  await idbSet('offline_fotos', state.offlineFotos);
  await idbSet('offline_sincodigo', state.offlineSinCodigo);
  updateSyncStatusUI();
}

async function loadOfflineQueues() {
  const [conteos, fotos, sincod] = await Promise.all([
    idbGet('offline_conteos'),
    idbGet('offline_fotos'),
    idbGet('offline_sincodigo')
  ]);
  state.offlineConteos = Array.isArray(conteos) ? conteos : [];
  state.offlineFotos = Array.isArray(fotos) ? fotos : [];
  state.offlineSinCodigo = Array.isArray(sincod) ? sincod : [];
}

function getPendingCount() {
  return state.offlineConteos.length + state.offlineFotos.length + state.offlineSinCodigo.length;
}

function updateSyncStatusUI() {
  const elText = document.getElementById('sync-status-text');
  const elBtn = document.getElementById('btn-sync-status');
  if (!elText || !elBtn) return;

  const pending = getPendingCount();
  if (state.isSyncing) {
    elText.textContent = '🔄 Sincronizando...';
    elBtn.className = 'h-7 px-2 rounded border border-blue-500 bg-blue-50 text-[10.5px] font-extrabold text-blue-900 flex items-center gap-1';
    return;
  }

  if (!state.isOnline || pending > 0) {
    elText.textContent = pending > 0
      ? `🟠 Cola offline (${pending})`
      : '🟠 Sin señal (local)';
    elBtn.className = 'h-7 px-2 rounded border border-amber-500 bg-amber-50 active:bg-amber-100 text-[10.5px] font-extrabold text-amber-950 flex items-center gap-1';
  } else {
    elText.textContent = '🟢 En línea';
    elBtn.className = 'h-7 px-2 rounded border border-green-600 bg-green-50 active:bg-green-100 text-[10.5px] font-extrabold text-green-900 flex items-center gap-1';
  }
}

async function syncOfflineQueues(silent = true) {
  if (!state.session || !navigator.onLine || state.isSyncing) {
    updateSyncStatusUI();
    return;
  }

  if (getPendingCount() === 0) {
    updateSyncStatusUI();
    return;
  }

  state.isSyncing = true;
  updateSyncStatusUI();

  try {
    // 1. Sincronizar conteos en lote
    if (state.offlineConteos.length > 0) {
      const batch = [...state.offlineConteos];
      const res = await callGasApi('guardar_conteo', { items: batch });

      const procesados = new Set([
        ...(res.guardados || []),
        ...(res.duplicados || []),
        ...((res.rechazados || []).map((r) => r.uuid))
      ]);

      state.offlineConteos = state.offlineConteos.filter((it) => !procesados.has(it.uuid));

      // Sincronizar fotos existentes entre tiendas
      if (Array.isArray(res.fotos_existentes) && res.fotos_existentes.length > 0) {
        let changed = false;
        res.fotos_existentes.forEach((cod) => {
          const item = state.catalogoMap.get(String(cod));
          if (item && item.ft === 0) {
            item.ft = 1;
            changed = true;
          }
        });
        if (changed) await persistCatalogCache();
      }
    }

    // 2. Sincronizar fotos pendientes una por una
    if (state.offlineFotos.length > 0) {
      const remainingFotos = [];
      for (const fItem of state.offlineFotos) {
        try {
          const res = await callGasApi('subir_foto', fItem);
          const item = state.catalogoMap.get(fItem.codigo);
          if (item && res.url_foto) {
            item.ft = 1;
            item.uf = res.url_foto;
          }
        } catch (_) {
          remainingFotos.push(fItem);
        }
      }
      state.offlineFotos = remainingFotos;
      await persistCatalogCache();
    }

    // 3. Sincronizar registros sin código pendientes
    if (state.offlineSinCodigo.length > 0) {
      const remainingSinCod = [];
      for (const sc of state.offlineSinCodigo) {
        try {
          await callGasApi('registrar_sin_codigo', sc);
        } catch (_) {
          remainingSinCod.push(sc);
        }
      }
      state.offlineSinCodigo = remainingSinCod;
    }

    await persistOfflineQueues();
    if (!silent) {
      showToast('Sincronización completada.');
    }
  } catch (err) {
    if (!silent) {
      showToast('No se pudo sincronizar ahora: ' + err.message);
    }
  } finally {
    state.isSyncing = false;
    updateSyncStatusUI();
  }
}

async function authenticateWithPin(pin, almacenOpcional = null) {
  const cleanPin = String(pin || '').trim();
  const urlInput = document.getElementById('login-api-url');
  const apiUrl = String((urlInput && urlInput.value) || state.apiUrl || CONFIG.API_URL || '').trim();

  if (!apiUrl) {
    showLoginError('Ingresa la URL del Web App de Google Apps Script.');
    return;
  }
  if (cleanPin.length < 4 || cleanPin.length > 16) {
    showLoginError('Ingresa una clave o PIN de 4 a 16 caracteres.');
    return;
  }
  if (!/^[A-Za-z0-9]+$/.test(cleanPin)) {
    showLoginError('La clave debe ser alfanumérica (solo letras y números, sin espacios).');
    return;
  }

  setLoginLoading(true);
  hideLoginError();

  try {
    const extra = almacenOpcional ? { almacen: almacenOpcional } : {};
    const data = await callGasApi('auth', extra, cleanPin, apiUrl);

    state.apiUrl = apiUrl;
    localStorage.setItem(STORAGE_KEYS.API_URL, apiUrl);

    state.session = {
      pin: cleanPin,
      usuario: data.usuario,
      almacen: data.almacen,
      rol: data.rol,
      color_hex: data.color_hex,
      ver_stock: data.ver_stock === true,
      bloque_activo: data.bloque_activo || null
    };
    localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(state.session));

    state.familias = Array.isArray(data.familias) ? data.familias : [];
    state.colaReconteo = Array.isArray(data.cola_reconteo) ? data.cola_reconteo : [];
    state.acumuladoTienda = data.acumulado_tienda || {};
    indexCatalog(Array.isArray(data.catalogo) ? data.catalogo : []);

    await persistCatalogCache();
    enterMainApp(false);
    syncOfflineQueues(true);
  } catch (err) {
    // Fallback offline si coincide con última sesión cacheada
    const cachedSessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
    const cachedCatalog = await idbGet('catalogo_cache');
    if (cachedSessionRaw && cachedCatalog) {
      const cachedSession = JSON.parse(cachedSessionRaw);
      if (cachedSession.pin === cleanPin && !navigator.onLine) {
        state.apiUrl = apiUrl;
        state.session = cachedSession;
        state.familias = cachedCatalog.familias || [];
        state.colaReconteo = cachedCatalog.cola_reconteo || [];
        state.acumuladoTienda = cachedCatalog.acumulado_tienda || {};
        indexCatalog(cachedCatalog.catalogo || []);
        enterMainApp(true);
        return;
      }
    }
    playBeep('error');
    vibrate([80, 40, 80]);
    showLoginError(err.message || 'PIN inválido o error de conexión.');
  } finally {
    setLoginLoading(false);
  }
}

/* ============================================================================
 * 6. RENDERIZADO DE UI PRINCIPAL, CONTEXTO Y MENSAJES
 * ============================================================================ */

function enterMainApp(isOfflineStart) {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');

  renderHeader();
  renderUbicacionesSelect();
  renderFamiliasSelect();
  renderReconteoTabBadge();
  updateSyncStatusUI();

  if (state.messages.length === 0) {
    const nivel1 = state.catalogo.filter((i) => i.st === 1).length;
    const nivel2 = state.catalogo.length - nivel1;
    const bloqueTxt = state.session.bloque_activo
      ? `${state.session.bloque_activo.id_bloque} (Familia: ${state.session.bloque_activo.familia_objetivo})`
      : 'Sin bloque activo abierto';

    addSystemMessage(
      `${isOfflineStart ? '🟠 Modo offline local' : '🟢 Catálogo listo'}: ${nivel1} ítems prioritarios + ${nivel2} respaldo Maestro.\n` +
      `Bloque: ${bloqueTxt}.\n` +
      `Habla por el micrófono o busca por texto/código.`
    );
  }

  switchTab('conteo');
}

function renderHeader() {
  const { almacen, rol, usuario, bloque_activo } = state.session;
  const meta = getStoreMeta(almacen, rol);

  const header = document.getElementById('top-header');
  header.className = `shrink-0 ${meta.headerClass} text-white px-2.5 py-1.5 shadow-sm`;

  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', meta.themeColor);

  document.getElementById('header-store-label').textContent = meta.label;
  document.getElementById('header-user-label').textContent = usuario || 'Operador';
  document.getElementById('header-bloque-badge').textContent = bloque_activo ? bloque_activo.id_bloque : 'SIN BLOQUE';

  // Selector de tienda solo para SUPERVISOR
  const supSelect = document.getElementById('supervisor-store-select');
  if (rol === 'SUPERVISOR') {
    supSelect.classList.remove('hidden');
    supSelect.value = almacen;
  } else {
    supSelect.classList.add('hidden');
  }
}

function renderUbicacionesSelect() {
  const select = document.getElementById('select-ubicacion');
  select.innerHTML = '';
  state.ubicaciones.forEach((ub) => {
    const opt = document.createElement('option');
    opt.value = ub;
    opt.textContent = '📍 ' + ub;
    if (ub === state.ubicacionActiva) opt.selected = true;
    select.appendChild(opt);
  });
}

function renderFamiliasSelect() {
  const select = document.getElementById('select-familia');
  select.innerHTML = '';

  const optAll = document.createElement('option');
  optAll.value = 'TODAS';
  optAll.textContent = 'Familia: TODAS';
  select.appendChild(optAll);

  // Respetar array familias intacto del backend (NUNCA hacer split por comas)
  state.familias.forEach((fam) => {
    const opt = document.createElement('option');
    opt.value = fam;
    opt.textContent = fam;
    if (fam === state.familiaActiva) opt.selected = true;
    select.appendChild(opt);
  });

  if (state.familiaActiva !== 'TODAS' && !state.familias.includes(state.familiaActiva)) {
    state.familiaActiva = 'TODAS';
    select.value = 'TODAS';
  }
}

function renderReconteoTabBadge() {
  const btn = document.getElementById('btn-tab-reconteo');
  const count = state.colaReconteo.length;
  if (count > 0) {
    btn.classList.remove('hidden');
    btn.textContent = `Reconteo (${count})`;
  } else {
    btn.classList.add('hidden');
    if (state.activeTab === 'reconteo') switchTab('conteo');
  }
}

function switchTab(tab) {
  state.activeTab = tab;
  const viewConteo = document.getElementById('view-conteo');
  const viewReconteo = document.getElementById('view-reconteo');
  const btnConteo = document.getElementById('btn-tab-conteo');
  const btnReconteo = document.getElementById('btn-tab-reconteo');

  if (tab === 'reconteo') {
    viewConteo.classList.add('hidden');
    viewReconteo.classList.remove('hidden');
    btnConteo.className = 'h-7 px-2.5 rounded bg-white text-slate-900 border border-slate-400 text-[10.5px] font-extrabold uppercase';
    btnReconteo.className = 'h-7 px-2.5 rounded bg-red-700 text-white text-[10.5px] font-black uppercase border border-slate-900';
    renderReconteoList();
  } else {
    viewReconteo.classList.add('hidden');
    viewConteo.classList.remove('hidden');
    btnConteo.className = 'h-7 px-2.5 rounded bg-slate-900 text-white text-[10.5px] font-extrabold uppercase';
    if (state.colaReconteo.length > 0) {
      btnReconteo.className = 'h-7 px-2.5 rounded bg-red-600 active:bg-red-700 text-white text-[10.5px] font-black uppercase border border-red-800';
    }
  }
}

function renderReconteoList() {
  const container = document.getElementById('view-reconteo');
  if (state.colaReconteo.length === 0) {
    container.innerHTML = `
      <div class="border border-green-500 bg-green-50 rounded-xl p-3 text-center space-y-1">
        <p class="text-sm font-black text-green-900">✓ Sin reconteos pendientes</p>
        <p class="text-[11px] font-bold text-green-800">Todos los ítems de la cola han sido recontados.</p>
      </div>`;
    return;
  }

  let html = `
    <div class="bg-red-50 border border-red-300 rounded-lg px-2.5 py-1.5">
      <p class="text-[11px] font-black text-red-900 uppercase">Cola de Reconteo Ciego (${state.colaReconteo.length})</p>
      <p class="text-[10px] font-bold text-red-800">Toca una fila para abrir Ronda 2 (sin cantidades previas).</p>
    </div>
    <div class="border border-red-300 rounded-lg overflow-hidden divide-y divide-slate-200 bg-white">`;

  state.colaReconteo.forEach((entry) => {
    const item = state.catalogoMap.get(entry.codigo) || {
      c: entry.codigo,
      d: '(Artículo ' + entry.codigo + ')',
      m: '',
      f: '',
      u: 'UND',
      dec: 0,
      a: 1,
      ft: 0,
      uf: '',
      st: 1
    };
    const ubics = Array.isArray(entry.ubicaciones_ronda1) && entry.ubicaciones_ronda1.length > 0
      ? entry.ubicaciones_ronda1.join(', ')
      : 'Sin ubicación R1';

    html += `
      <button
        type="button"
        data-reconteo-code="${escapeHtml(item.c)}"
        class="w-full text-left px-2.5 py-1.5 active:bg-red-50 flex items-center justify-between gap-2"
      >
        <div class="min-w-0 flex-1">
          <p class="text-[12px] font-bold text-slate-900 leading-tight line-clamp-2">${escapeHtml(item.d)}</p>
          <p class="text-[10px] font-semibold text-slate-500 truncate">${escapeHtml(item.c)} · ${escapeHtml(item.u)} · <span class="text-red-700">📍 ${escapeHtml(ubics)}</span></p>
        </div>
        <span class="shrink-0 text-[10px] font-black bg-red-600 text-white px-2 py-1 rounded">R2 →</span>
      </button>`;
  });

  html += '</div>';
  container.innerHTML = html;
}

/* ============================================================================
 * 7. CHAT FEED Y TARJETAS DE RESULTADOS (TOP 5 + 2 NIVELES)
 * ============================================================================ */

function scrollFeedToBottom() {
  const feed = document.getElementById('view-conteo');
  if (feed) {
    requestAnimationFrame(() => {
      feed.scrollTop = feed.scrollHeight;
    });
  }
}

function addUserMessage(text) {
  state.messages.push({ id: state.msgSeq++, type: 'user', text });
  if (state.messages.length > 40) state.messages.shift();
  renderFeed();
}

function addSystemMessage(text, tone = 'info') {
  state.messages.push({ id: state.msgSeq++, type: 'system', text, tone });
  if (state.messages.length > 40) state.messages.shift();
  renderFeed();
}

function addSearchResultsMessage(params) {
  // params: { query, exactCode, includeAllMaestro, quantity, formula, condicion, audioTexto }
  const msg = {
    id: state.msgSeq++,
    type: 'results',
    query: params.query || '',
    exactCode: params.exactCode || null,
    includeAllMaestro: Boolean(params.includeAllMaestro),
    limit: 10,
    quantity: params.quantity !== undefined ? params.quantity : null,
    formula: params.formula || '',
    condicion: params.condicion || 'BUENO',
    audioTexto: params.audioTexto || ''
  };
  state.messages.push(msg);
  if (state.messages.length > 40) state.messages.shift();
  renderFeed();
}

function formatStockSistema(item, isSupervisor) {
  if (isSupervisor && item.s2 !== undefined && item.s4 !== undefined) {
    return `${formatQty(item.s2)}/${formatQty(item.s4)}`;
  }
  if (item.ss !== undefined) {
    return formatQty(item.ss);
  }
  return '-';
}

function renderFeed() {
  const feed = document.getElementById('view-conteo');
  if (!feed) return;

  const isSupervisor = state.session && state.session.rol === 'SUPERVISOR';
  const verStock = Boolean(state.session && state.session.ver_stock === true);
  let html = '';

  state.messages.forEach((msg) => {
    if (msg.type === 'user') {
      html += `
        <div class="flex justify-end">
          <div class="max-w-[90%] rounded-xl rounded-br-sm bg-slate-900 text-white px-2.5 py-1.5 text-[11.5px] font-bold whitespace-pre-line">
            ${escapeHtml(msg.text)}
          </div>
        </div>`;
    } else if (msg.type === 'system') {
      const toneClass = msg.tone === 'success'
        ? 'bg-green-50 border-green-600 text-green-950'
        : (msg.tone === 'error'
          ? 'bg-red-50 border-red-600 text-red-950'
          : 'bg-slate-100 border-slate-300 text-slate-900');
      html += `
        <div class="flex justify-start">
          <div class="max-w-[94%] rounded-xl rounded-bl-sm border ${toneClass} px-2.5 py-1.5 text-[11.5px] font-bold whitespace-pre-line leading-snug">
            ${escapeHtml(msg.text)}
          </div>
        </div>`;
    } else if (msg.type === 'results') {
      const currentLimit = msg.limit || 10;
      const searchRes = searchCatalog(msg.query, {
        includeAllMaestro: msg.includeAllMaestro,
        exactCode: msg.exactCode,
        limit: currentLimit
      });

      const hasQty = msg.quantity !== null && !isNaN(Number(msg.quantity));
      const qtyNum = hasQty ? roundNum(Number(msg.quantity), 4) : null;

      html += `<div class="space-y-1.5" data-result-msg-id="${msg.id}">`;

      // Encabezado compacto del bloque de resultados
      const nivelLabel = msg.includeAllMaestro ? 'Todo el Maestro' : 'Nivel 1';
      const relaxTag = searchRes.isRelaxed ? ' · Parcial' : '';
      const headerSummary = hasQty
        ? `"${msg.query || msg.exactCode}" · Cant: ${formatQty(qtyNum)}${msg.formula ? ' (' + msg.formula + ')' : ''}`
        : `"${msg.query || msg.exactCode}" (${searchRes.totalMatches})`;

      html += `
        <div class="flex items-center justify-between gap-1.5 px-0.5">
          <span class="text-[11px] font-black text-slate-700 truncate">${escapeHtml(headerSummary)}</span>
          <span class="shrink-0 text-[10px] font-extrabold bg-slate-200 text-slate-800 px-1.5 py-0.5 rounded">${nivelLabel}${relaxTag}</span>
        </div>`;

      if (searchRes.results.length === 0) {
        html += `
          <div class="border border-slate-300 bg-slate-50 rounded-lg px-3 py-2.5 text-center">
            <p class="text-[12px] font-black text-slate-900">Sin coincidencias en ${nivelLabel}</p>
            <p class="text-[10.5px] font-semibold text-slate-600">
              ${!msg.includeAllMaestro ? 'Usa "Buscar en todo el Maestro" o registra un artículo sin código.' : 'Puedes registrarlo con "+ No está en catálogo".'}
            </p>
          </div>`;
      } else {
        // Tabla móvil compacta de alta densidad (7 a 10 filas visibles)
        html += `
          <div class="border border-slate-300 rounded-lg overflow-hidden bg-white">
            <table class="w-full table-fixed border-collapse">
              <thead>
                <tr class="bg-slate-100 border-b border-slate-300 text-[10px] font-extrabold uppercase tracking-wider text-slate-600">
                  <th class="text-left px-2 py-1">Producto</th>
                  ${verStock ? `<th class="text-right px-1.5 py-1 ${isSupervisor ? 'w-[62px]' : 'w-[48px]'}">Sist.</th>` : ''}
                  <th class="text-right px-1.5 py-1 ${hasQty ? 'w-[104px]' : 'w-[74px]'}">Cont.</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200">`;

        searchRes.results.forEach((item, idx) => {
          const acum = state.acumuladoTienda[item.c];
          const isExactRow = idx === 0 && searchRes.topExact;
          const isPinnedRow = state.pinned && state.pinned.item.c === item.c;
          const rowBg = isPinnedRow
            ? 'bg-green-50 border-l-4 border-l-green-700'
            : (isExactRow
              ? 'bg-blue-50/90 border-l-4 border-l-blue-700'
              : (item.st === 0 ? 'bg-slate-50/70' : 'bg-white'));

          const microParts = [item.c, item.m, item.u].filter(Boolean).join(' · ');
          const sistText = verStock ? formatStockSistema(item, isSupervisor) : '';
          const contText = acum ? formatQty(acum.total) : '-';
          const contColor = acum ? 'text-green-800' : 'text-slate-400';

          const photoBtnHtml = item.ft === 1
            ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" title="Ver foto" class="h-7 w-7 rounded border border-green-600 bg-green-50 active:bg-green-100 text-green-800 text-[11px] font-black inline-flex items-center justify-center shrink-0">✓</button>`
            : `<button type="button" data-action="take-photo" data-code="${escapeHtml(item.c)}" title="Tomar foto" class="h-7 w-7 rounded border border-amber-500 bg-amber-100 active:bg-amber-200 text-amber-950 text-[12px] inline-flex items-center justify-center shrink-0">📷</button>`;

          const quickSaveBtnHtml = hasQty
            ? `<button type="button" data-action="quick-save-card" data-msg-id="${msg.id}" data-code="${escapeHtml(item.c)}" title="Guardar directo" class="h-7 px-1.5 rounded bg-green-700 active:bg-green-800 text-white text-[10.5px] font-black tabular-nums shrink-0">✓${escapeHtml(formatQty(qtyNum))}</button>`
            : '';

          const priceTagHtml = isSupervisor
            ? `<button type="button" data-action="suggest-price" data-code="${escapeHtml(item.c)}" class="ml-1 px-1 py-0 rounded bg-slate-900 text-amber-300 text-[9.5px] font-black">S/</button>`
            : '';

          const rowAction = hasQty ? 'pin-with-qty' : 'pin-card';

          html += `
                <tr data-action="${rowAction}" data-msg-id="${msg.id}" data-code="${escapeHtml(item.c)}" class="${rowBg} active:bg-slate-100 cursor-pointer">
                  <td class="px-2 py-1 align-middle">
                    <div class="text-[12px] leading-[1.2] font-bold text-slate-900 line-clamp-2">
                      ${isExactRow ? '<span class="text-blue-700 font-black mr-0.5">★</span>' : ''}${escapeHtml(item.d)}
                    </div>
                    <div class="text-[10px] leading-[1.2] font-semibold text-slate-500 truncate mt-0.5 flex items-center gap-1">
                      <span class="truncate">${escapeHtml(microParts)}</span>
                      ${item.a === 0 ? '<span class="shrink-0 bg-red-600 text-white px-1 rounded text-[9px] font-black">INACT</span>' : ''}
                      ${item.st === 0 ? '<span class="shrink-0 bg-slate-200 text-slate-700 px-1 rounded text-[9px] font-extrabold">M</span>' : ''}
                      ${priceTagHtml}
                    </div>
                  </td>
                  ${verStock ? `<td class="px-1.5 py-1 text-right align-middle text-[11.5px] font-semibold text-slate-400 tabular-nums whitespace-nowrap">${escapeHtml(sistText)}</td>` : ''}
                  <td class="px-1.5 py-1 text-right align-middle">
                    <div class="flex items-center justify-end gap-1">
                      ${quickSaveBtnHtml}
                      <span class="text-[12px] font-black ${contColor} tabular-nums min-w-[18px] text-right">${escapeHtml(contText)}</span>
                      ${photoBtnHtml}
                    </div>
                  </td>
                </tr>`;
        });

        html += `
              </tbody>
            </table>
          </div>`;
      }

      // Controles compactos al pie: Ver más + Buscar en todo el Maestro + No está en catálogo
      const remaining = searchRes.totalMatches - searchRes.results.length;
      html += `<div class="flex flex-wrap items-center gap-1.5 pt-0.5">`;
      if (remaining > 0) {
        html += `
          <button
            type="button"
            data-action="show-more"
            data-msg-id="${msg.id}"
            class="h-8 px-2.5 rounded-lg border border-slate-400 bg-white active:bg-slate-100 text-slate-800 text-[11px] font-extrabold"
          >
            Ver más (+${remaining})
          </button>`;
      }
      if (!msg.includeAllMaestro) {
        const extraLabel = searchRes.hiddenMaestroCount > 0
          ? ` (+${searchRes.hiddenMaestroCount})`
          : '';
        html += `
          <button
            type="button"
            data-action="expand-maestro"
            data-msg-id="${msg.id}"
            class="flex-1 min-w-[155px] h-8 px-2.5 rounded-lg border border-blue-700 bg-blue-50 active:bg-blue-100 text-blue-900 text-[11px] font-black"
          >
            🔍 Buscar en todo el Maestro${extraLabel}
          </button>`;
      }
      html += `
        <button
          type="button"
          data-action="open-sin-codigo"
          data-query="${escapeHtml(msg.query || '')}"
          data-qty="${hasQty ? escapeHtml(String(qtyNum)) : ''}"
          class="h-8 px-2.5 rounded-lg border border-dashed border-slate-500 bg-white active:bg-slate-100 text-slate-700 text-[11px] font-black"
        >
          + Sin código
        </button>
      </div>`;

      html += `</div>`;
    }
  });

  feed.innerHTML = html;
  scrollFeedToBottom();
}

/* ============================================================================
 * 8. PASO 2: PRODUCTO FIJADO, PARCIALES Y TECLADO 123 SIN BORRADOR FANTASMA
 * ============================================================================ */

function pinProduct(item, options = {}) {
  const {
    ronda = 1,
    ubicacionesRonda1 = [],
    initialQty = null,
    initialFormula = '',
    initialCondicion = 'BUENO',
    audioTexto = ''
  } = options;

  const partials = [];
  let decWarning = '';

  if (initialQty !== null && !isNaN(Number(initialQty))) {
    const q = roundNum(Number(initialQty), 4);
    partials.push({ id: generateUUID(), value: q, formula: initialFormula || '' });
    if (item.dec === 0 && !Number.isInteger(q)) {
      decWarning = `⚠ La unidad ${item.u} solo permite enteros. Corrige ${formatQty(q)} antes de guardar.`;
    }
  }

  state.pinned = {
    item,
    ronda,
    ubicacionesRonda1,
    condicion: initialCondicion || 'BUENO',
    partials,
    draft: '',
    decWarning,
    audioTexto
  };

  if (state.activeTab !== 'conteo') {
    switchTab('conteo');
  }

  renderPinnedPanel();
  scrollFeedToBottom();
}

function unpinProduct() {
  state.pinned = null;
  state.keypadOpen = false;
  renderPinnedPanel();
  renderDockMode();
}

function getPinnedEffectiveTotal() {
  if (!state.pinned) return 0;
  let total = state.pinned.partials.reduce((acc, p) => acc + p.value, 0);
  const draftNum = parseDraftNumber(state.pinned.draft);
  if (draftNum !== null) {
    total += draftNum;
  }
  return roundNum(total, 4);
}

function parseDraftNumber(draftStr) {
  const s = String(draftStr || '').trim();
  if (!s || s === '.' || s === '-' || s === '-.') return null;
  const n = Number(s);
  return isNaN(n) ? null : n;
}

function commitDraftAsPartial(sign = 1) {
  if (!state.pinned) return false;
  const n = parseDraftNumber(state.pinned.draft);
  if (n === null || n === 0) return false;

  const val = roundNum(Math.abs(n) * sign, 4);
  state.pinned.partials.push({
    id: generateUUID(),
    value: val,
    formula: ''
  });
  state.pinned.draft = '';
  checkPinnedDecimalWarning();
  renderPinnedPanel();
  return true;
}

function checkPinnedDecimalWarning() {
  if (!state.pinned) return;
  const item = state.pinned.item;
  const total = getPinnedEffectiveTotal();
  if (item.dec === 0 && !Number.isInteger(total)) {
    state.pinned.decWarning = `⚠ La unidad ${item.u} no admite decimales (dec=0). Total actual: ${formatQty(total)}.`;
  } else {
    state.pinned.decWarning = '';
  }
}

function renderPinnedPanel() {
  const panel = document.getElementById('pinned-panel');
  const btnOpenKeypad = document.getElementById('btn-open-keypad');
  const btnQuickSave = document.getElementById('btn-quick-save');

  if (!state.pinned) {
    panel.classList.add('hidden');
    btnOpenKeypad.classList.add('hidden');
    btnQuickSave.classList.add('hidden');
    renderDockMode();
    return;
  }

  const { item, ronda, ubicacionesRonda1, condicion, partials, draft, decWarning } = state.pinned;
  const total = getPinnedEffectiveTotal();
  const isSupervisor = state.session && state.session.rol === 'SUPERVISOR';

  panel.classList.remove('hidden');
  btnOpenKeypad.classList.remove('hidden');

  // Reconteo Ronda 2 banner
  const recBar = document.getElementById('pinned-reconteo-bar');
  if (ronda >= 2) {
    recBar.classList.remove('hidden');
    const ubTxt = ubicacionesRonda1 && ubicacionesRonda1.length > 0
      ? 'Ubicaciones Ronda 1: ' + ubicacionesRonda1.join(', ')
      : 'Sin ubicaciones previas en Ronda 1';
    document.getElementById('pinned-reconteo-ubics').textContent = ubTxt;
  } else {
    recBar.classList.add('hidden');
  }

  // Metadatos del producto
  document.getElementById('pinned-codigo').textContent = item.c;
  document.getElementById('pinned-unidad').textContent = item.u;
  document.getElementById('pinned-dec-badge').textContent = item.dec === 1 ? 'Dec ✓' : 'Enteros';
  document.getElementById('pinned-desc').textContent = item.d;
  document.getElementById('pinned-meta').textContent = [item.m, item.f].filter(Boolean).join(' · ');

  const stockBadge = document.getElementById('pinned-stock-badge');
  if (state.session && state.session.ver_stock === true) {
    stockBadge.textContent = 'Sist: ' + formatStockSistema(item, isSupervisor);
    stockBadge.classList.remove('hidden');
  } else {
    stockBadge.classList.add('hidden');
  }

  const inactivoBadge = document.getElementById('pinned-inactivo-badge');
  if (item.a === 0) inactivoBadge.classList.remove('hidden');
  else inactivoBadge.classList.add('hidden');

  // Botón foto en fijado
  const photoBtn = document.getElementById('btn-pinned-photo');
  if (item.ft === 1) {
    photoBtn.textContent = '✓ Foto';
    photoBtn.className = 'h-8 px-2 rounded border border-green-600 bg-white text-green-900 text-[10.5px] font-black flex items-center justify-center';
  } else {
    photoBtn.textContent = '📷 Foto';
    photoBtn.className = 'h-8 px-2 rounded border border-amber-500 bg-amber-100 text-amber-950 text-[10.5px] font-black flex items-center justify-center';
  }

  // Botón S/ solo supervisor
  const priceBtn = document.getElementById('btn-pinned-price');
  if (isSupervisor) priceBtn.classList.remove('hidden');
  else priceBtn.classList.add('hidden');

  // Advertencia decimal
  const warnEl = document.getElementById('pinned-dec-warning');
  if (decWarning) {
    warnEl.textContent = decWarning;
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  // Botones de condición
  document.querySelectorAll('#pinned-condiciones .cond-btn').forEach((btn) => {
    const val = btn.getAttribute('data-cond');
    if (val === condicion) {
      const activeStyle = val === 'BUENO'
        ? 'bg-green-700 border-green-900 text-white'
        : 'bg-amber-600 border-amber-900 text-white';
      btn.className = `cond-btn h-7 rounded border text-[10.5px] font-black ${activeStyle}`;
    } else {
      btn.className = 'cond-btn h-7 rounded border border-slate-300 bg-white text-slate-800 text-[10.5px] font-black';
    }
  });

  // Píldoras de parciales tocables para eliminar una por una
  const partialsEl = document.getElementById('pinned-partials');
  if (partials.length === 0 && !draft) {
    partialsEl.innerHTML = '<span class="text-[11px] font-semibold text-slate-400">Dicta cantidad o toca 123...</span>';
  } else {
    let pHtml = '';
    partials.forEach((p) => {
      const sign = p.value >= 0 ? '+' : '-';
      const chipColor = p.value >= 0
        ? 'bg-green-100 border-green-600 text-green-950'
        : 'bg-red-100 border-red-500 text-red-950';
      const label = `${sign}${formatQty(Math.abs(p.value))}${p.formula ? ' (' + p.formula + ')' : ''} ×`;
      pHtml += `
        <button
          type="button"
          data-remove-partial="${escapeHtml(p.id)}"
          class="h-6 px-2 rounded-full border ${chipColor} text-[11px] font-black active:scale-95"
        >
          ${escapeHtml(label)}
        </button>`;
    });
    if (draft) {
      pHtml += `<span class="h-6 px-2 rounded-full border border-dashed border-blue-600 bg-blue-50 text-blue-900 text-[11px] font-black inline-flex items-center">+${escapeHtml(draft)}</span>`;
    }
    partialsEl.innerHTML = pHtml;
  }

  document.getElementById('pinned-total-display').textContent = formatQty(total);

  // Botón guardar rápido en dock normal
  if (total !== 0 || ronda >= 2) {
    btnQuickSave.classList.remove('hidden');
    btnQuickSave.textContent = `✓ ${formatQty(total)}`;
    btnQuickSave.disabled = state.isSaving;
  } else {
    btnQuickSave.classList.add('hidden');
  }

  // Actualizar teclado 123 (punto decimal según dec y total en botón Registrar)
  document.getElementById('keypad-draft-display').textContent = draft || '0';
  const dotBtn = document.getElementById('btn-keypad-dot');
  dotBtn.disabled = item.dec === 0;

  const keypadSaveBtn = document.getElementById('btn-keypad-save');
  keypadSaveBtn.textContent = `✓ Registrar ${formatQty(total)}`;
  keypadSaveBtn.disabled = state.isSaving;

  renderDockMode();
}

function renderDockMode() {
  const dockNormal = document.getElementById('dock-normal');
  const dockKeypad = document.getElementById('dock-keypad');

  if (state.pinned && state.keypadOpen) {
    // MODO EXCLUSIVO 123: ocultar barra de texto y botón enviar
    dockNormal.classList.add('hidden');
    dockKeypad.classList.remove('hidden');
  } else {
    dockKeypad.classList.add('hidden');
    dockNormal.classList.remove('hidden');
  }
}

function handleKeypadPress(key) {
  if (!state.pinned) return;
  vibrate(15);

  const item = state.pinned.item;

  if (key === 'BACK') {
    state.pinned.draft = state.pinned.draft.slice(0, -1);
  } else if (key === 'ADD') {
    commitDraftAsPartial(1);
    return;
  } else if (key === 'SUB') {
    commitDraftAsPartial(-1);
    return;
  } else if (key === '.') {
    if (item.dec === 0) {
      playBeep('error');
      showToast(`La unidad ${item.u} solo admite enteros.`);
      return;
    }
    if (!state.pinned.draft.includes('.')) {
      state.pinned.draft = state.pinned.draft === '' ? '0.' : state.pinned.draft + '.';
    }
  } else if (/^\d$/.test(key)) {
    if (state.pinned.draft === '0') {
      state.pinned.draft = key;
    } else if (state.pinned.draft.length < 10) {
      state.pinned.draft += key;
    }
  }

  checkPinnedDecimalWarning();
  renderPinnedPanel();
}

/* ============================================================================
 * 9. GUARDADO DE CONTEO (ANTI DOBLE TOQUE, OFFLINE QUEUE, TOAST DESHACER)
 * ============================================================================ */

async function saveCountRecord({ item, cantidad, condicion = 'BUENO', ronda = 1, formula = '', audioTexto = '' }) {
  if (state.isSaving || !state.session) return;

  const qty = roundNum(Number(cantidad), 4);
  if (isNaN(qty)) {
    playBeep('error');
    showToast('Cantidad inválida.');
    return;
  }

  if (item.dec === 0 && !Number.isInteger(qty)) {
    playBeep('error');
    showToast(`Unidad ${item.u} solo permite enteros (sin decimales).`);
    return;
  }

  if (ronda === 1 && qty === 0) {
    playBeep('error');
    showToast('La cantidad 0 solo está permitida en Reconteo (Ronda 2).');
    return;
  }

  if (ronda >= 2 && qty < 0) {
    playBeep('error');
    showToast('La cantidad de reconteo no puede ser negativa.');
    return;
  }

  // Bloqueo inmediato anti doble toque
  state.isSaving = true;
  renderPinnedPanel();

  try {
    const uuid = generateUUID();
    const record = {
      uuid,
      id_bloque: state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '',
      almacen: state.session.almacen,
      codigo: item.c,
      ubicacion: state.ubicacionActiva,
      audio_texto: audioTexto || '',
      formula: formula || '',
      cantidad: qty,
      condicion,
      ronda,
      fecha_hora: nowPeruString()
    };

    // 1. Encolar localmente en IndexedDB
    state.offlineConteos.push(record);
    await persistOfflineQueues();

    // 2. Actualizar acumulado local optimista
    const prevAcum = state.acumuladoTienda[item.c]
      ? { total: state.acumuladoTienda[item.c].total, ubicaciones: [...state.acumuladoTienda[item.c].ubicaciones] }
      : null;

    if (ronda >= 2) {
      // En reconteo, la nueva ronda reemplaza la anterior
      state.acumuladoTienda[item.c] = {
        total: qty,
        ubicaciones: state.ubicacionActiva ? [state.ubicacionActiva] : []
      };
      // Desaparece de la lista pendiente de reconteo
      state.colaReconteo = state.colaReconteo.filter((r) => r.codigo !== item.c);
      renderReconteoTabBadge();
      if (state.activeTab === 'reconteo') renderReconteoList();
    } else {
      if (!state.acumuladoTienda[item.c]) {
        state.acumuladoTienda[item.c] = { total: 0, ubicaciones: [] };
      }
      state.acumuladoTienda[item.c].total = roundNum(state.acumuladoTienda[item.c].total + qty, 4);
      if (state.ubicacionActiva && !state.acumuladoTienda[item.c].ubicaciones.includes(state.ubicacionActiva)) {
        state.acumuladoTienda[item.c].ubicaciones.push(state.ubicacionActiva);
      }
    }

    await persistCatalogCache();

    // 3. Feedback auditivo + háptico + volver a Paso 1
    playBeep('success');
    vibrate([35, 30, 35]);

    const condLabel = condicion !== 'BUENO' ? ` [${condicion}]` : '';
    const rondaLabel = ronda >= 2 ? ' (Reconteo R2)' : '';
    addSystemMessage(
      `✓ Guardado${rondaLabel}: ${formatQty(qty)} ${item.u} — ${item.c} ${item.d}${condLabel}\n📍 ${state.ubicacionActiva}`,
      'success'
    );

    // Guardar referencia para botón Deshacer (4 segundos)
    const undoPayload = {
      uuid,
      codigo: item.c,
      prevAcum
    };

    unpinProduct();
    showToast(`✓ ${formatQty(qty)} ${item.u} guardado (${item.c})`, undoPayload);

    // 4. Sincronizar en segundo plano sin bloquear la UI
    syncOfflineQueues(true);
  } finally {
    state.isSaving = false;
    renderPinnedPanel();
  }
}

async function savePinnedProduct(forceZeroReconteo = false) {
  if (!state.pinned || state.isSaving) return;

  const { item, ronda, condicion, audioTexto } = state.pinned;

  if (forceZeroReconteo && ronda >= 2) {
    await saveCountRecord({
      item,
      cantidad: 0,
      condicion,
      ronda,
      formula: 'CONFIRMAR_0',
      audioTexto
    });
    return;
  }

  // CERO BORRADOR FANTASMA: absorber automáticamente cualquier número en el borrador
  if (state.pinned.draft) {
    commitDraftAsPartial(1);
  }

  const total = getPinnedEffectiveTotal();
  const formulaStr = state.pinned.partials.length > 1
    ? state.pinned.partials.map((p, idx) => (idx === 0 ? formatQty(p.value) : (p.value >= 0 ? '+' + formatQty(p.value) : formatQty(p.value)))).join('')
    : (state.pinned.partials[0] ? state.pinned.partials[0].formula : '');

  await saveCountRecord({
    item,
    cantidad: total,
    condicion,
    ronda,
    formula: formulaStr,
    audioTexto
  });
}

async function undoLastSavedCount() {
  const undo = state.lastSavedForUndo;
  if (!undo) return;

  hideToast();
  state.lastSavedForUndo = null;

  // 1. Si aún está en la cola offline sin enviar, quitarlo directamente
  const idxOffline = state.offlineConteos.findIndex((x) => x.uuid === undo.uuid);
  if (idxOffline !== -1) {
    state.offlineConteos.splice(idxOffline, 1);
    await persistOfflineQueues();
  } else {
    // 2. Ya fue enviado: llamar a anular_conteo en el backend
    try {
      await callGasApi('anular_conteo', { uuid: undo.uuid });
    } catch (err) {
      playBeep('error');
      showToast('Error al anular en servidor: ' + err.message);
      return;
    }
  }

  // Revertir acumulado optimista
  if (undo.prevAcum) {
    state.acumuladoTienda[undo.codigo] = undo.prevAcum;
  } else {
    delete state.acumuladoTienda[undo.codigo];
  }
  await persistCatalogCache();

  playBeep('stop');
  vibrate(40);
  addSystemMessage(`↩ Conteo anulado (código ${undo.codigo}).`, 'info');
  renderFeed();
}

function showToast(message, undoPayload = null) {
  const bar = document.getElementById('toast-bar');
  const msgEl = document.getElementById('toast-message');
  const undoBtn = document.getElementById('btn-toast-undo');

  if (state.toastTimer) clearTimeout(state.toastTimer);

  msgEl.textContent = message;
  state.lastSavedForUndo = undoPayload;

  if (undoPayload) {
    undoBtn.classList.remove('hidden');
  } else {
    undoBtn.classList.add('hidden');
  }

  bar.classList.remove('hidden');
  state.toastTimer = setTimeout(() => {
    hideToast();
  }, CONFIG.TOAST_MS);
}

function hideToast() {
  const bar = document.getElementById('toast-bar');
  if (bar) bar.classList.add('hidden');
  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
  }
}

/* ============================================================================
 * 10. VOZ MULTIMODAL PUSH-TO-TALK (MEDIARECORDER -> GEMINI AUDIO)
 * ============================================================================ */

function pickAudioMimeType() {
  if (!window.MediaRecorder || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus'
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

function updatePttButtonUI() {
  const btn = document.getElementById('btn-ptt');
  const icon = document.getElementById('ptt-icon');
  const label = document.getElementById('ptt-label');

  if (state.isRecording) {
    btn.className = 'flex-1 h-11 px-3 rounded-lg bg-red-600 text-white text-[12.5px] font-black tracking-wide flex items-center justify-center gap-1.5 shadow-sm ptt-recording';
    icon.textContent = '🔴';
    label.textContent = 'GRABANDO... SUELTA O TOCA';
  } else if (state.isInterpreting) {
    btn.className = 'flex-1 h-11 px-3 rounded-lg bg-slate-700 text-white text-[12.5px] font-black tracking-wide flex items-center justify-center gap-1.5';
    icon.textContent = '⏳';
    label.textContent = 'INTERPRETANDO CON IA...';
  } else {
    btn.className = 'flex-1 h-11 px-3 rounded-lg bg-blue-700 active:bg-blue-800 text-white text-[12.5px] font-black tracking-wide flex items-center justify-center gap-1.5 shadow-sm';
    icon.textContent = '🎤';
    label.textContent = state.pinned ? 'DICTAR CANTIDAD / CONFIRMAR' : 'MANTÉN O TOCA PARA HABLAR';
  }
}

async function startRecording() {
  if (state.isRecording || state.isInterpreting) return;

  if (!navigator.onLine) {
    playBeep('error');
    showToast('Sin señal: usa el buscador de texto/código o teclado 123 (100% offline).');
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Este navegador no soporta grabación de micrófono.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.mediaStream = stream;
    state.audioChunks = [];

    const mimeType = pickAudioMimeType();
    const options = mimeType ? { mimeType, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 };
    const recorder = new MediaRecorder(stream, options);
    state.mediaRecorder = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        state.audioChunks.push(ev.data);
      }
    };

    recorder.onstop = async () => {
      const actualMime = recorder.mimeType || mimeType || 'audio/webm';
      stopMediaStreamTracks();

      const blob = new Blob(state.audioChunks, { type: actualMime });
      state.audioChunks = [];

      if (blob.size < 400) {
        showToast('Audio muy corto, intenta hablar un poco más fuerte.');
        return;
      }

      await processRecordedAudio(blob, actualMime);
    };

    recorder.start();
    state.isRecording = true;
    playBeep('start');
    vibrate(35);
    updatePttButtonUI();
  } catch (err) {
    stopMediaStreamTracks();
    playBeep('error');
    showToast('No se pudo acceder al micrófono: ' + err.message);
  }
}

function stopRecording() {
  if (!state.isRecording || !state.mediaRecorder) return;
  state.isRecording = false;
  playBeep('stop');
  vibrate(25);
  updatePttButtonUI();
  try {
    if (state.mediaRecorder.state !== 'inactive') {
      state.mediaRecorder.stop();
    }
  } catch (_) {
    stopMediaStreamTracks();
  }
}

function stopMediaStreamTracks() {
  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => t.stop());
    state.mediaStream = null;
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = String(reader.result || '');
      const base64 = res.includes(',') ? res.split(',')[1] : res;
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('No se pudo leer el audio grabado.'));
    reader.readAsDataURL(blob);
  });
}

async function processRecordedAudio(blob, mimeType) {
  state.isInterpreting = true;
  updatePttButtonUI();

  try {
    const audioBase64 = await blobToBase64(blob);
    const modo = state.pinned ? 'CANTIDAD' : 'BUSCAR';

    const res = await callGasApi('interpretar_audio', {
      audio_base64: audioBase64,
      mime_type: mimeType.split(';')[0],
      modo,
      familia_activa: state.familiaActiva
    });

    handleVoiceInterpretation(res);
  } catch (err) {
    playBeep('error');
    vibrate([60, 40, 60]);
    addSystemMessage('⚠ Error al interpretar audio: ' + err.message, 'error');
  } finally {
    state.isInterpreting = false;
    updatePttButtonUI();
  }
}

function handleVoiceInterpretation(res) {
  const intencion = res.intencion || 'CONTAR_PRODUCTO';
  const transcripcion = res.transcripcion || '';
  const codigoExp = res.codigo_explicitado || null;
  const busqueda = res.busqueda_normalizada || '';
  const calculo = res.calculo_detectado || '';
  const cantidad = res.cantidad !== undefined && res.cantidad !== null ? Number(res.cantidad) : null;
  const condicion = res.condicion || 'BUENO';
  const cambioUbic = res.cambio_ubicacion || null;

  if (transcripcion) {
    addUserMessage('🎤 "' + transcripcion + '"');
  }

  // 1. Cambio de ubicación por voz
  if (intencion === 'CAMBIAR_UBICACION' && cambioUbic) {
    setOrAddUbicacion(cambioUbic);
    playBeep('success');
    addSystemMessage(`📍 Ubicación cambiada a: ${cambioUbic}`, 'success');
    return;
  }

  // 2. Comandos sobre producto fijado (Paso 2)
  if (state.pinned) {
    if (intencion === 'CONFIRMAR') {
      savePinnedProduct(false);
      return;
    }

    if (intencion === 'BORRAR_ULTIMO') {
      if (state.pinned.draft) {
        state.pinned.draft = '';
      } else if (state.pinned.partials.length > 0) {
        state.pinned.partials.pop();
      }
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('stop');
      addSystemMessage('Último parcial eliminado.');
      return;
    }

    if (intencion === 'SUMAR' && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      state.pinned.partials.push({ id: generateUUID(), value: roundNum(Math.abs(cantidad), 4), formula: calculo });
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('success');
      return;
    }

    if (intencion === 'RESTAR' && cantidad !== null) {
      state.pinned.partials.push({ id: generateUUID(), value: -roundNum(Math.abs(cantidad), 4), formula: calculo });
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('stop');
      return;
    }

    if (intencion === 'REEMPLAZAR' && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      state.pinned.draft = '';
      state.pinned.partials = [{ id: generateUUID(), value: roundNum(cantidad, 4), formula: calculo }];
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('success');
      return;
    }

    // Si en Paso 2 solo dictó una cantidad sin cambiar de producto
    if (intencion === 'CONTAR_PRODUCTO' && !busqueda && !codigoExp && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      state.pinned.partials.push({ id: generateUUID(), value: roundNum(cantidad, 4), formula: calculo });
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('success');
      return;
    }
  } else {
    // Sin producto fijado: BORRAR_ULTIMO intenta deshacer el último conteo guardado
    if (intencion === 'BORRAR_ULTIMO' && state.lastSavedForUndo) {
      undoLastSavedCount();
      return;
    }
  }

  // 3. Búsqueda de producto (Caso A Todo-en-Uno o Caso B Solo producto)
  if (codigoExp || busqueda) {
    addSearchResultsMessage({
      query: busqueda || codigoExp,
      exactCode: codigoExp,
      includeAllMaestro: false,
      quantity: cantidad,
      formula: calculo,
      condicion,
      audioTexto: transcripcion
    });
    return;
  }

  addSystemMessage('No se detectó producto ni acción clara. Intenta de nuevo o busca por texto.');
}

/* ============================================================================
 * 11. FOTOS COLABORATIVAS (COMPRESIÓN CANVAS 1024px JPEG 0.72)
 * ============================================================================ */

function triggerCamera(context) {
  state.cameraContext = context;
  const input = document.getElementById('camera-input');
  input.value = '';
  input.click();
}

function compressImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        const maxSide = CONFIG.PHOTO_MAX_SIDE;
        if (width > maxSide || height > maxSide) {
          if (width >= height) {
            height = Math.round((height * maxSide) / width);
            width = maxSide;
          } else {
            width = Math.round((width * maxSide) / height);
            height = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', CONFIG.PHOTO_QUALITY);
        resolve(dataUrl);
      };
      img.onerror = () => reject(new Error('No se pudo decodificar la imagen.'));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error('No se pudo leer el archivo de imagen.'));
    reader.readAsDataURL(file);
  });
}

async function handleCameraFileSelected(file) {
  if (!file || !state.cameraContext) return;
  const ctx = state.cameraContext;
  state.cameraContext = null;

  try {
    const dataUrl = await compressImageFile(file);

    if (ctx.mode === 'sincod') {
      state.sinCodPhotoBase64 = dataUrl;
      const preview = document.getElementById('sincod-photo-preview');
      preview.src = dataUrl;
      preview.classList.remove('hidden');
      document.getElementById('btn-sincod-photo').textContent = '✓ Foto lista (tocar para cambiar)';
      return;
    }

    if (ctx.mode === 'catalog' && ctx.codigo) {
      const item = state.catalogoMap.get(ctx.codigo);
      if (!item) return;

      // Actualización optimista inmediata para no interrumpir el conteo
      item.ft = 1;
      item.uf = dataUrl;
      renderFeed();
      renderPinnedPanel();
      showToast(`📷 Subiendo foto de ${item.c} en segundo plano...`);

      const payload = {
        codigo: item.c,
        image_base64: dataUrl,
        marca: item.m,
        nombre: item.d,
        familia: item.f || 'SIN_FAMILIA',
        reemplazar: Boolean(ctx.reemplazar)
      };

      if (!navigator.onLine) {
        state.offlineFotos.push(payload);
        await persistOfflineQueues();
        await persistCatalogCache();
        showToast(`🟠 Foto de ${item.c} guardada en cola offline.`);
        return;
      }

      // Subir en segundo plano sin bloquear la app
      callGasApi('subir_foto', payload)
        .then(async (res) => {
          if (res.url_foto) item.uf = res.url_foto;
          item.ft = 1;
          await persistCatalogCache();
          renderFeed();
          renderPinnedPanel();
          showToast(`✓ Foto guardada en catálogo (${item.c}).`);
        })
        .catch(async () => {
          state.offlineFotos.push(payload);
          await persistOfflineQueues();
          showToast(`🟠 Error al subir foto de ${item.c}; quedó en cola offline.`);
        });
    }
  } catch (err) {
    playBeep('error');
    showToast('Error al procesar foto: ' + err.message);
  }
}

/* ============================================================================
 * 12. MODALES: UBICACIÓN, SIN CÓDIGO, VER FOTO, SUGERIR PRECIO (SUPERVISOR)
 * ============================================================================ */

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

function setOrAddUbicacion(nombre) {
  const clean = String(nombre || '').trim();
  if (!clean) return;
  if (!state.ubicaciones.includes(clean)) {
    state.ubicaciones.push(clean);
    localStorage.setItem(STORAGE_KEYS.UBICACIONES, JSON.stringify(state.ubicaciones));
  }
  state.ubicacionActiva = clean;
  localStorage.setItem(STORAGE_KEYS.UBICACION_ACTIVA, clean);
  renderUbicacionesSelect();
}

function openSinCodigoModal(prefillDesc = '', prefillQty = '') {
  state.sinCodPhotoBase64 = '';
  document.getElementById('sincod-desc').value = prefillDesc;
  document.getElementById('sincod-cant').value = prefillQty;
  document.getElementById('sincod-cond').value = 'BUENO';
  document.getElementById('sincod-photo-preview').classList.add('hidden');
  document.getElementById('btn-sincod-photo').textContent = '📷 Tomar foto rápida (opcional)';
  openModal('modal-sin-codigo');
}

async function submitSinCodigo() {
  const desc = document.getElementById('sincod-desc').value.trim();
  const cantRaw = document.getElementById('sincod-cant').value.trim();
  const cond = document.getElementById('sincod-cond').value;
  const btn = document.getElementById('btn-sincod-submit');

  if (!desc) {
    showToast('Ingresa una descripción para el artículo sin código.');
    return;
  }
  const cant = Number(cantRaw);
  if (!cantRaw || isNaN(cant) || cant <= 0) {
    showToast('Ingresa una cantidad válida mayor a 0.');
    return;
  }

  btn.disabled = true;
  const payload = {
    uuid: generateUUID(),
    id_bloque: state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '',
    ubicacion: state.ubicacionActiva,
    descripcion: desc,
    cantidad: roundNum(cant, 4),
    condicion: cond,
    image_base64: state.sinCodPhotoBase64 || ''
  };

  try {
    if (!navigator.onLine) {
      state.offlineSinCodigo.push(payload);
      await persistOfflineQueues();
      closeModal('modal-sin-codigo');
      playBeep('success');
      addSystemMessage(`🟠 Sin código en cola offline: ${formatQty(cant)} — ${desc}`, 'success');
      return;
    }

    await callGasApi('registrar_sin_codigo', payload);
    closeModal('modal-sin-codigo');
    playBeep('success');
    vibrate([30, 30, 30]);
    addSystemMessage(`✓ Registrado sin código: ${formatQty(cant)} — ${desc}\n📍 ${state.ubicacionActiva}`, 'success');
  } catch (_) {
    state.offlineSinCodigo.push(payload);
    await persistOfflineQueues();
    closeModal('modal-sin-codigo');
    addSystemMessage(`🟠 Sin código guardado en cola offline: ${formatQty(cant)} — ${desc}`, 'success');
  } finally {
    btn.disabled = false;
  }
}

function openPhotoViewerModal(codigo) {
  const item = state.catalogoMap.get(codigo);
  if (!item) return;
  state.modalFotoCodigo = codigo;
  document.getElementById('modal-foto-title').textContent = `${item.c} — ${item.d}`;
  document.getElementById('modal-foto-img').src = item.uf || '';
  openModal('modal-foto');
}

function openSuggestPriceModal(codigo) {
  if (!state.session || state.session.rol !== 'SUPERVISOR') return;
  const item = state.catalogoMap.get(codigo);
  if (!item) return;

  state.modalPrecioCodigo = codigo;
  document.getElementById('modal-precio-item').textContent = `${item.c} — ${item.d} (${item.u})`;
  document.getElementById('modal-precio-actual').textContent =
    item.p !== undefined ? `Precio actual en Maestro: S/ ${Number(item.p).toFixed(2)}` : 'Precio actual no disponible';
  document.getElementById('input-precio-sugerido').value = item.p > 0 ? Number(item.p).toFixed(2) : '';
  openModal('modal-precio');
}

async function submitSuggestPrice() {
  if (!state.modalPrecioCodigo) return;
  const val = Number(document.getElementById('input-precio-sugerido').value);
  const btn = document.getElementById('btn-save-precio');

  if (isNaN(val) || val <= 0) {
    showToast('Ingresa un precio válido mayor a 0.');
    return;
  }

  btn.disabled = true;
  try {
    await callGasApi('sugerir_precio', {
      codigo: state.modalPrecioCodigo,
      precio_sugerido: roundNum(val, 2)
    });
    closeModal('modal-precio');
    playBeep('success');
    showToast(`✓ Precio sugerido S/ ${val.toFixed(2)} enviado (${state.modalPrecioCodigo}).`);
  } catch (err) {
    playBeep('error');
    showToast('Error al sugerir precio: ' + err.message);
  } finally {
    btn.disabled = false;
  }
}

/* ============================================================================
 * 13. HELPERS DE LOGIN UI
 * ============================================================================ */

function showLoginError(msg) {
  const el = document.getElementById('login-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function hideLoginError() {
  document.getElementById('login-error').classList.add('hidden');
}

function setLoginLoading(loading) {
  const btn = document.getElementById('btn-login-submit');
  btn.disabled = loading;
  btn.textContent = loading ? 'VALIDANDO Y DESCARGANDO CATÁLOGO...' : 'INGRESAR A INVENTARIO';
}

function logout() {
  state.session = null;
  state.loginPin = '';
  state.pinned = null;
  state.keypadOpen = false;
  state.messages = [];
  localStorage.removeItem(STORAGE_KEYS.SESSION);
  const pinInput = document.getElementById('login-pin');
  if (pinInput) {
    pinInput.value = '';
    pinInput.type = 'password';
  }
  const toggleBtn = document.getElementById('btn-toggle-pin');
  if (toggleBtn) toggleBtn.textContent = '👁';
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
}

/* ============================================================================
 * 14. EVENT LISTENERS E INICIALIZACIÓN PWA
 * ============================================================================ */

function bindEvents() {
  // --- Login Clave / PIN alfanumérico (4 a 16 caracteres) ---
  const loginPinInput = document.getElementById('login-pin');
  const togglePinBtn = document.getElementById('btn-toggle-pin');

  loginPinInput.addEventListener('input', () => {
    state.loginPin = loginPinInput.value.trim();
    hideLoginError();
  });

  loginPinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      authenticateWithPin(loginPinInput.value.trim());
    }
  });

  togglePinBtn.addEventListener('click', () => {
    const isHidden = loginPinInput.type === 'password';
    loginPinInput.type = isHidden ? 'text' : 'password';
    togglePinBtn.textContent = isHidden ? '🙈' : '👁';
  });

  document.getElementById('btn-login-submit').addEventListener('click', () => {
    authenticateWithPin(loginPinInput.value.trim());
  });

  document.getElementById('btn-toggle-url').addEventListener('click', () => {
    const input = document.getElementById('login-api-url');
    const saved = document.getElementById('login-url-saved');
    input.classList.remove('hidden');
    saved.classList.add('hidden');
    input.focus();
  });

  // --- Header & Contexto ---
  document.getElementById('btn-logout').addEventListener('click', logout);

  document.getElementById('btn-refresh-auth').addEventListener('click', async () => {
    if (!state.session) return;
    if (!navigator.onLine) {
      showToast('Sin conexión para refrescar el catálogo.');
      return;
    }
    showToast('Actualizando catálogo y cola de reconteo...');
    await authenticateWithPin(state.session.pin, state.session.almacen);
    showToast('✓ Catálogo actualizado.');
  });

  document.getElementById('supervisor-store-select').addEventListener('change', async (e) => {
    if (!state.session || state.session.rol !== 'SUPERVISOR') return;
    const nuevoAlmacen = e.target.value;
    state.session.almacen = nuevoAlmacen;
    localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(state.session));
    renderHeader();
    if (navigator.onLine) {
      await authenticateWithPin(state.session.pin, nuevoAlmacen);
      showToast('Tienda cambiada a ' + nuevoAlmacen);
    }
  });

  document.getElementById('select-ubicacion').addEventListener('change', (e) => {
    state.ubicacionActiva = e.target.value;
    localStorage.setItem(STORAGE_KEYS.UBICACION_ACTIVA, state.ubicacionActiva);
  });

  document.getElementById('btn-add-ubicacion').addEventListener('click', () => {
    document.getElementById('input-nueva-ubicacion').value = '';
    openModal('modal-ubicacion');
    setTimeout(() => document.getElementById('input-nueva-ubicacion').focus(), 50);
  });

  document.getElementById('btn-save-ubicacion').addEventListener('click', () => {
    const val = document.getElementById('input-nueva-ubicacion').value.trim();
    if (!val) return;
    setOrAddUbicacion(val);
    closeModal('modal-ubicacion');
    showToast('📍 Ubicación activa: ' + val);
  });

  document.getElementById('select-familia').addEventListener('change', (e) => {
    state.familiaActiva = e.target.value;
    localStorage.setItem(STORAGE_KEYS.FAMILIA_ACTIVA, state.familiaActiva);
  });

  document.getElementById('btn-sync-status').addEventListener('click', () => {
    if (!navigator.onLine) {
      showToast('Sin conexión a internet. Los conteos quedan seguros en local.');
    } else {
      syncOfflineQueues(false);
    }
  });

  document.getElementById('btn-tab-conteo').addEventListener('click', () => switchTab('conteo'));
  document.getElementById('btn-tab-reconteo').addEventListener('click', () => switchTab('reconteo'));

  // --- Toast Deshacer ---
  document.getElementById('btn-toast-undo').addEventListener('click', undoLastSavedCount);

  // --- Búsqueda manual de texto (funciona 100% offline) ---
  const searchInput = document.getElementById('search-input');
  const clearSearchBtn = document.getElementById('btn-clear-search');

  const triggerTextSearch = () => {
    const q = searchInput.value.trim();
    if (!q) return;
    addUserMessage('🔎 ' + q);
    addSearchResultsMessage({
      query: q,
      includeAllMaestro: false,
      quantity: null
    });
    searchInput.value = '';
    clearSearchBtn.classList.add('hidden');
    searchInput.blur();
  };

  searchInput.addEventListener('input', () => {
    if (searchInput.value.trim()) clearSearchBtn.classList.remove('hidden');
    else clearSearchBtn.classList.add('hidden');
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      triggerTextSearch();
    }
  });

  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearSearchBtn.classList.add('hidden');
    searchInput.focus();
  });

  document.getElementById('btn-text-search').addEventListener('click', triggerTextSearch);

  // --- Push-to-Talk (mantener O tocar para iniciar/detener) ---
  const pttBtn = document.getElementById('btn-ptt');

  pttBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (state.isRecording) {
      stopRecording();
      return;
    }
    state.pttDownAt = Date.now();
    startRecording();
  });

  pttBtn.addEventListener('pointerup', (e) => {
    e.preventDefault();
    if (state.isRecording && Date.now() - state.pttDownAt > 350) {
      stopRecording();
    }
  });

  pttBtn.addEventListener('pointercancel', () => {
    if (state.isRecording && Date.now() - state.pttDownAt > 350) {
      stopRecording();
    }
  });

  // --- Acciones delegadas en Chat Feed (Top 5 tarjetas, Nivel 2 Maestro, Fotos, S/) ---
  document.getElementById('view-conteo').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;

    const action = btn.getAttribute('data-action');
    const code = btn.getAttribute('data-code');
    const msgId = Number(btn.getAttribute('data-msg-id'));

    if (action === 'pin-card' && code) {
      const item = state.catalogoMap.get(code);
      if (item) pinProduct(item, { ronda: 1 });
      return;
    }

    if (action === 'pin-with-qty' && code) {
      const item = state.catalogoMap.get(code);
      const msg = state.messages.find((m) => m.id === msgId);
      if (item && msg) {
        pinProduct(item, {
          ronda: 1,
          initialQty: msg.quantity,
          initialFormula: msg.formula,
          initialCondicion: msg.condicion,
          audioTexto: msg.audioTexto
        });
      }
      return;
    }

    if (action === 'quick-save-card' && code) {
      const item = state.catalogoMap.get(code);
      const msg = state.messages.find((m) => m.id === msgId);
      if (item && msg && msg.quantity !== null) {
        btn.disabled = true;
        saveCountRecord({
          item,
          cantidad: msg.quantity,
          condicion: msg.condicion || 'BUENO',
          ronda: 1,
          formula: msg.formula || '',
          audioTexto: msg.audioTexto || ''
        }).finally(() => {
          btn.disabled = false;
        });
      }
      return;
    }

    if (action === 'show-more') {
      const msg = state.messages.find((m) => m.id === msgId);
      if (msg) {
        msg.limit = (msg.limit || 10) + 10;
        renderFeed();
      }
      return;
    }

    if (action === 'expand-maestro') {
      const msg = state.messages.find((m) => m.id === msgId);
      if (msg) {
        msg.includeAllMaestro = true;
        renderFeed();
      }
      return;
    }

    if (action === 'open-sin-codigo') {
      openSinCodigoModal(btn.getAttribute('data-query') || '', btn.getAttribute('data-qty') || '');
      return;
    }

    if (action === 'take-photo' && code) {
      triggerCamera({ mode: 'catalog', codigo: code, reemplazar: false });
      return;
    }

    if (action === 'view-photo' && code) {
      openPhotoViewerModal(code);
      return;
    }

    if (action === 'suggest-price' && code) {
      openSuggestPriceModal(code);
    }
  });

  // --- Acciones delegadas en Vista Reconteo ---
  document.getElementById('view-reconteo').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-reconteo-code]');
    if (!btn) return;
    const code = btn.getAttribute('data-reconteo-code');
    const entry = state.colaReconteo.find((r) => r.codigo === code);
    const item = state.catalogoMap.get(code) || {
      c: code,
      d: '(Artículo ' + code + ')',
      m: '',
      f: '',
      u: 'UND',
      dec: 0,
      a: 1,
      ft: 0,
      uf: '',
      st: 1
    };

    pinProduct(item, {
      ronda: 2,
      ubicacionesRonda1: entry ? entry.ubicaciones_ronda1 : []
    });
  });

  // --- Paso 2 (Producto Fijado) ---
  document.getElementById('btn-unpin').addEventListener('click', unpinProduct);

  document.getElementById('btn-confirmar-cero').addEventListener('click', () => {
    savePinnedProduct(true);
  });

  document.getElementById('btn-pinned-photo').addEventListener('click', () => {
    if (!state.pinned) return;
    const item = state.pinned.item;
    if (item.ft === 1 && item.uf) {
      openPhotoViewerModal(item.c);
    } else {
      triggerCamera({ mode: 'catalog', codigo: item.c, reemplazar: false });
    }
  });

  document.getElementById('btn-pinned-price').addEventListener('click', () => {
    if (!state.pinned) return;
    openSuggestPriceModal(state.pinned.item.c);
  });

  document.getElementById('pinned-condiciones').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cond]');
    if (!btn || !state.pinned) return;
    state.pinned.condicion = btn.getAttribute('data-cond');
    vibrate(15);
    renderPinnedPanel();
  });

  document.getElementById('pinned-partials').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-partial]');
    if (!btn || !state.pinned) return;
    const id = btn.getAttribute('data-remove-partial');
    state.pinned.partials = state.pinned.partials.filter((p) => p.id !== id);
    vibrate(20);
    checkPinnedDecimalWarning();
    renderPinnedPanel();
  });

  // --- Modo exclusivo 123 ---
  document.getElementById('btn-open-keypad').addEventListener('click', () => {
    if (!state.pinned) return;
    state.keypadOpen = true;
    renderPinnedPanel();
  });

  document.getElementById('btn-back-to-voice').addEventListener('click', () => {
    state.keypadOpen = false;
    renderDockMode();
  });

  document.getElementById('btn-keypad-clear').addEventListener('click', () => {
    if (!state.pinned) return;
    state.pinned.draft = '';
    checkPinnedDecimalWarning();
    renderPinnedPanel();
  });

  document.getElementById('numeric-keypad-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-num-key]');
    if (!btn) return;
    handleKeypadPress(btn.getAttribute('data-num-key'));
  });

  document.getElementById('btn-keypad-save').addEventListener('click', () => savePinnedProduct(false));
  document.getElementById('btn-quick-save').addEventListener('click', () => savePinnedProduct(false));

  // --- Cámara y Modales ---
  document.getElementById('camera-input').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleCameraFileSelected(file);
  });

  document.getElementById('btn-sincod-photo').addEventListener('click', () => {
    triggerCamera({ mode: 'sincod' });
  });
  document.getElementById('btn-sincod-submit').addEventListener('click', submitSinCodigo);

  document.getElementById('btn-modal-foto-replace').addEventListener('click', () => {
    const code = state.modalFotoCodigo;
    closeModal('modal-foto');
    if (code) triggerCamera({ mode: 'catalog', codigo: code, reemplazar: true });
  });

  document.getElementById('btn-save-precio').addEventListener('click', submitSuggestPrice);

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeModal(btn.getAttribute('data-close-modal'));
    });
  });

  // --- Conectividad Online / Offline ---
  window.addEventListener('online', () => {
    state.isOnline = true;
    updateSyncStatusUI();
    syncOfflineQueues(true);
  });

  window.addEventListener('offline', () => {
    state.isOnline = false;
    updateSyncStatusUI();
  });
}

async function initApp() {
  // Registrar Service Worker para PWA offline
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Cargar configuración local
  state.apiUrl = localStorage.getItem(STORAGE_KEYS.API_URL) || CONFIG.API_URL || '';
  const urlInput = document.getElementById('login-api-url');
  const urlSaved = document.getElementById('login-url-saved');
  const btnToggleUrl = document.getElementById('btn-toggle-url');

  if (state.apiUrl) {
    urlInput.value = state.apiUrl;
    urlInput.classList.add('hidden');
    urlSaved.textContent = '✓ Conectado a: ' + state.apiUrl;
    urlSaved.classList.remove('hidden');
    btnToggleUrl.classList.remove('hidden');
  }

  try {
    const savedUbics = JSON.parse(localStorage.getItem(STORAGE_KEYS.UBICACIONES) || 'null');
    if (Array.isArray(savedUbics) && savedUbics.length > 0) {
      state.ubicaciones = savedUbics;
    }
  } catch (_) {}

  state.ubicacionActiva = localStorage.getItem(STORAGE_KEYS.UBICACION_ACTIVA) || state.ubicaciones[0];
  if (!state.ubicaciones.includes(state.ubicacionActiva)) {
    state.ubicaciones.push(state.ubicacionActiva);
  }
  state.familiaActiva = localStorage.getItem(STORAGE_KEYS.FAMILIA_ACTIVA) || 'TODAS';

  await loadOfflineQueues();
  bindEvents();

  // Restaurar sesión cacheada si existe
  const savedSessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
  const cachedCatalog = await idbGet('catalogo_cache');

  if (!navigator.onLine && savedSessionRaw && cachedCatalog) {
    document.getElementById('login-offline-hint').classList.remove('hidden');
  }

  if (savedSessionRaw && cachedCatalog && state.apiUrl) {
    try {
      state.session = JSON.parse(savedSessionRaw);
      state.familias = cachedCatalog.familias || [];
      state.colaReconteo = cachedCatalog.cola_reconteo || [];
      state.acumuladoTienda = cachedCatalog.acumulado_tienda || {};
      indexCatalog(cachedCatalog.catalogo || []);
      enterMainApp(!navigator.onLine);

      // Refrescar en segundo plano si hay conexión
      if (navigator.onLine) {
        syncOfflineQueues(true);
      }
    } catch (_) {
      localStorage.removeItem(STORAGE_KEYS.SESSION);
    }
  }
}

document.addEventListener('DOMContentLoaded', initApp);
