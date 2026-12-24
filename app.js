/* ============================================================================
 * INVENTARIO IA — PWA RESPONSIVE DE ALTA DENSIDAD (v11)
 * Conectada a backend/Code.gs (Google Apps Script Web App)
 *
 * - POST con Content-Type: text/plain;charset=utf-8 y JSON.stringify(...)
 * - Offline-safe con styles.css puro (sin CDN externos)
 * - Responsive: Full-Width + Split-Screen ~62/38 en PC (>= 900px) y Bottom Sheet 97dvh en móvil (< 900px)
 * - Precio de venta por tienda (precio_t2 / precio_t4) en panel derecho / bottom sheet (actualizar_precio + conteo)
 * - Recuperación segura de cola offline sin bloque activo (aviso claro + botón Descartar con confirmación)
 * - Columna dedicada CÓDIGO en PC, código enmarcado en celular, miniatura ligera en panel y bloque AYUDA · ÚLTIMOS 3
 * - Caché en memoria log_producto (Stale-While-Revalidate + requestSeq) + ScriptCache en backend
 * - Teclado diferenciado: captura global F1/F2/F8/F9 + flechas tipo Excel en PC / keypad 123 alto relieve en móvil
 * - Voz IA unificada: grabación mono 16 kbps (MediaRecorder) -> interpretar_audio (Gemini)
 * - Buscador ferretero estricto (AND -> N-1) + código+nombre + "cantidad + producto" + debounce 90ms
 * - Ya contados ordenado descendente por última toma (ts) + Nota opcional + Informe Consolidado_Dia (XLSX/CSV/PDF)
 * - IndexedDB separado: catalogo_cache vs acumulado_cache (cero reescrituras de ~1,700 ítems)
 * - Idempotencia estricta por client_tx_id en inv_ia_tx_queue
 * ============================================================================ */

'use strict';

const NO_ACTIVE_BLOCK_USER_MSG =
  'No hay un bloque ABIERTO en 2_Bloques_Toma. Crea/abre uno en Sheets o descarta esta prueba antigua.';

const CONFIG = {
  // URL vacía por defecto para repositorio público; se pide 1 vez y se guarda en localStorage
  API_URL: '',
  DEFAULT_ZONAS: ['Mostrador', 'Patio', 'Altillo', 'Exhibición'],
  PHOTO_MAX_SIDE: 800,
  PHOTO_QUALITY: 0.82,
  TOAST_MS: 4000,
  RESUMEN_INTERVAL_MS: 60000,
  LOG_SWR_MS: 25000,
  SEARCH_DEBOUNCE_MS: 90,
  KB_LOG_DEBOUNCE_MS: 180,
  SEARCH_BATCH_SIZE: 150,
  PENDIENTES_BATCH_SIZE: 90,
  CONTADOS_BATCH_SIZE: 150,
  DESKTOP_QUERY: '(min-width: 900px)'
};

const STORAGE_KEYS = {
  API_URL: 'inv_ia_api_url',
  SESSION: 'inv_ia_session',
  ZONAS: 'inv_ia_zonas',
  ZONA_ACTIVA: 'inv_ia_zona_activa',
  FAMILIA_ACTIVA: 'inv_ia_familia_activa',
  DEVICE_ID: 'inv_ia_device_id',
  DEVICE_ALIAS: 'inv_ia_device_alias',
  TX_QUEUE: 'inv_ia_tx_queue',
  CATALOG_VIEW_MODE: 'inv_view_mode_pc',
  MOBILE_VIEW_MODE: 'inv_view_mode_mobile'
};

const IDB_CONFIG = {
  NAME: 'InventarioIA_DB',
  VERSION: 1,
  STORE: 'kv'
};

/* ============================================================================
 * 1. ESTADO GLOBAL
 * ============================================================================ */

const desktopMql = window.matchMedia(CONFIG.DESKTOP_QUERY);

const state = {
  apiUrl: '',
  session: null, // { pin, usuario, almacen, rol, color_hex, ver_stock, bloque_activo }
  deviceId: '',
  deviceAlias: '',
  deviceInfo: '',

  catalogo: [],
  catalogoMap: new Map(),
  catalogoLowerMap: new Map(),
  familias: [],
  colaReconteo: [],
  // Mapa confirmado por servidor (Sheet): { COD: { t: total, n: tomas, u: usuario, z: zona } }
  acumuladoMap: {},
  // Últimas 5 tomas activas del bloque/almacén devueltas por resumen_bloque
  ultimosBloque: [],
  recentCollapsed: false,
  recentOnlyThisDevice: true, // ON por defecto en "AYUDA · ÚLTIMOS 3 INVENTARIADOS"

  zonas: [...CONFIG.DEFAULT_ZONAS],
  zonaActiva: CONFIG.DEFAULT_ZONAS[0],
  familiaActiva: 'TODAS',
  activeTab: 'conteo', // 'conteo' | 'reconteo'
  activeFilter: 'todos', // 'todos' | 'pendientes' | 'contados'
  catalogViewMode: 'list', // 'list' | 'grid2' | 'grid3' | 'grid4' | 'grid6' | 'grid8' (solo escritorio >= 900px)
  mobileViewMode: 'tarjeta', // 'tarjeta' | 'grid2' | 'ficha' (solo celular < 900px)
  filterOnlyCrit: false, // filtro rápido "⚠ X revisar" en Ya contados (solo si ver_stock === true)
  filterOnlyNoPrice: false, // chip rápido "S/ ? X sin precio" en Ya contados
  filterOnlyThisDevice: false, // chip toggle "Solo este equipo (N)" en Ya contados (default OFF = Todo el almacén)

  // Estado de búsqueda y navegación por teclado en tabla principal
  searchRaw: '',
  searchQuery: '',
  searchExactCode: null,
  ignoreTypedQtyPrefix: false,
  includeAllMaestro: false,
  resultLimit: CONFIG.SEARCH_BATCH_SIZE,
  searchDebounceTimer: null,
  kbLogDebounceTimer: null,
  lastSearchInputAt: 0,
  lastFilterCounts: { todos: 0, contados: 0, pendientes: 0 },
  activeSearchIndex: -1,
  pendingKbReset: false,
  lastRenderedResults: [],
  lastQueryTopExact: false,

  // Cantidad detectada por voz Todo-en-Uno o escrita como "15 fierro 1/2"
  voicePending: null, // { quantity, calculo, condicion, audioTexto, fromTypedSearch? }

  // Colas persistentes (txQueue en localStorage; fotos/sinCodigo en IndexedDB)
  txQueue: [],
  txFailed: false,
  lastTxError: '',
  offlineFotos: [],
  offlineSinCodigo: [],
  isSyncingTx: false,
  txQueuePromise: null,
  isFullSyncing: false,
  isSavingCount: false,
  isOnline: navigator.onLine,

  // Responsive + Producto seleccionado (Panel derecho en PC / Bottom Sheet en celular)
  isDesktop: desktopMql.matches,
  keypadOpen: !desktopMql.matches,
  keypadMode: 'qty', // 'qty' | 'price'
  useNativeKeyboard: false,
  keypadUserToggled: false,
  lastSupervisorPriceStore: '',
  diffWarningTimer: null,
  priceConfirmCloseTimer: null,
  priceSavedAtMap: {},
  pendingTypoConfirm: null,
  pinned: null, // { item, ronda, ubicacionesRonda1, condicion, expr: '', nota: '', notaOpen: false, precioAlmacen: '', precioDraft: '', precioDirty: false, precioOpen: false, precioSaving: false, precioError: '', precioJustSaved: false, precioConfirmExtreme: null, decWarning: '', audioTexto: '', logData: null, logLoading: false }

  // Caché en memoria log_producto (Stale-While-Revalidate + descarte secuencial, v10)
  logCache: new Map(), // clave: "id_bloque|almacen|codigo" -> { data, fetchedAt, t, n }
  logRequestSeq: 0,
  modalLogRequestSeq: 0,

  // Estado del modal Informe del Día (v22: 4 informes + rango de fechas)
  informe: {
    tipo: 'consolidado', // 'compacto' | 'consolidado' | 'catalogo' | 'sin_precio'
    modoFecha: 'dia', // 'dia' | 'rango'
    periodo: 'FECHA', // 'FECHA' | 'BLOQUE_COMPLETO'
    fecha: '',
    fechaDesde: '',
    fechaHasta: '',
    alcance: 'TIENDA', // 'TIENDA' | 'MI_TURNO'
    alcanceSinPrecio: 'contados', // 'contados' | 'catalogo'
    almacen: '',
    loading: false,
    exporting: false,
    data: null,
    dataKey: ''
  },

  // Motor de Voz IA (MediaRecorder mono 16 kbps -> interpretar_audio)
  mediaRecorder: null,
  mediaStream: null,
  audioChunks: [],
  isRecordingIA: false,
  iaDownAt: 0,
  isInterpretingIA: false,

  // Cámara / Modales / Timers
  cameraContext: null,
  sinCodPhotoBase64: '',
  modalFotoCodigo: null,
  photoEditor: {
    active: false,
    mode: 'existing', // 'existing' | 'new'
    codigo: null,
    cameraCtx: null,
    image: null,
    srcDataUrl: '',
    rotation: 0,
    fitMode: 'contain', // 'contain' | 'cover'
    saving: false
  },
  modalPrecioCodigo: null,
  modalLogCodigo: null,
  modalLogData: null,
  modalCorregirEntry: null,
  modalDescartarTxId: null,
  toastTimer: null,
  lastSavedForUndo: null,
  lastPriceRefCode: null,
  resumenTimer: null
};

/* ============================================================================
 * 2. UTILIDADES: IDENTIDAD DE DISPOSITIVO, INDEXEDDB, AUDIO Y FORMATO
 * ============================================================================ */

function getOrCreateDeviceId() {
  let id = localStorage.getItem(STORAGE_KEYS.DEVICE_ID);
  if (id && /^DEV-[A-Z0-9]{6}$/.test(id)) return id;
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  id = 'DEV-' + suffix;
  localStorage.setItem(STORAGE_KEYS.DEVICE_ID, id);
  return id;
}

async function detectDeviceInfo() {
  try {
    if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === 'function') {
      const vals = await navigator.userAgentData.getHighEntropyValues(['model', 'platform', 'platformVersion']);
      const parts = [vals.model, vals.platform, vals.platformVersion].filter(Boolean);
      if (parts.length > 0) {
        return parts.join(' | ').slice(0, 120);
      }
    }
  } catch (_) {
    // Fallback a userAgent
  }
  return String(navigator.userAgent || 'Desconocido').slice(0, 120);
}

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
      // Ignorar si excede cuota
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
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      osc.start(now);
      osc.stop(now + 0.08);
    } else if (type === 'stop') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, now);
      gain.gain.setValueAtTime(0.07, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      osc.start(now);
      osc.stop(now + 0.08);
    } else if (type === 'success') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(587.33, now);
      osc.frequency.setValueAtTime(880, now + 0.05);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc.start(now);
      osc.stop(now + 0.14);
    } else if (type === 'error') {
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(220, now);
      gain.gain.setValueAtTime(0.07, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      osc.start(now);
      osc.stop(now + 0.16);
    }
  } catch (_) { }
}

function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch (_) { }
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

function formatHoraCorta(fechaHoraStr) {
  const m = String(fechaHoraStr || '').match(/(\d{2}:\d{2})/);
  return m ? m[1] : String(fechaHoraStr || '').slice(0, 16);
}

function getPeruTodayAndYesterdayYmd() {
  const d = new Date();
  const utcMs = d.getTime() + d.getTimezoneOffset() * 60000;
  const peruNow = new Date(utcMs - 5 * 3600000);
  const peruYesterday = new Date(peruNow.getTime() - 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  const toYmd = (dt) => dt.getFullYear() + '-' + pad(dt.getMonth() + 1) + '-' + pad(dt.getDate());
  return { hoyYmd: toYmd(peruNow), ayerYmd: toYmd(peruYesterday) };
}

function getPeruDaysAgoYmd(days) {
  const d = new Date();
  const utcMs = d.getTime() + d.getTimezoneOffset() * 60000;
  const peruDt = new Date(utcMs - 5 * 3600000 - Math.max(0, Number(days) || 0) * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return peruDt.getFullYear() + '-' + pad(peruDt.getMonth() + 1) + '-' + pad(peruDt.getDate());
}

function formatYmdToLatam(ymd) {
  const m = String(ymd || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(ymd || '');
}

/**
 * Formatea fecha_hora completa ("yyyy-MM-dd HH:mm:ss", "dd/MM/yyyy HH:mm:ss" o ISO)
 * mostrando día/fecha y hora: "Hoy HH:MM", "Ayer HH:MM" o "DD/MM/AA HH:MM"
 * (y "DD/MM/YYYY HH:MM" cuando includeFullDateAlways === true para modales/tooltips).
 */
function formatFechaHoraHistorial(fechaHoraStr, includeFullDateAlways = false) {
  const s = String(fechaHoraStr || '').trim();
  if (!s) return '--:--';
  const pad = (n) => String(n).padStart(2, '0');

  let yyyy = '';
  let mm = '';
  let dd = '';
  let hh = '';
  let min = '';

  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?/);
  if (mIso) {
    yyyy = mIso[1];
    mm = mIso[2];
    dd = mIso[3];
    hh = pad(mIso[4]);
    min = mIso[5];
  } else {
    const mLat = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?/);
    if (mLat) {
      dd = pad(mLat[1]);
      mm = pad(mLat[2]);
      yyyy = mLat[3];
      hh = pad(mLat[4] || 0);
      min = pad(mLat[5] || 0);
    } else {
      const parsedMs = Date.parse(s);
      if (!isNaN(parsedMs)) {
        const dt = new Date(parsedMs);
        const utcMs = dt.getTime() + dt.getTimezoneOffset() * 60000;
        const peru = new Date(utcMs - 5 * 3600000);
        yyyy = String(peru.getFullYear());
        mm = pad(peru.getMonth() + 1);
        dd = pad(peru.getDate());
        hh = pad(peru.getHours());
        min = pad(peru.getMinutes());
      }
    }
  }

  if (!yyyy) {
    return formatHoraCorta(s);
  }

  if (includeFullDateAlways) {
    return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
  }

  const { hoyYmd, ayerYmd } = getPeruTodayAndYesterdayYmd();
  const ymd = `${yyyy}-${mm}-${dd}`;
  if (ymd === hoyYmd) return `Hoy ${hh}:${min}`;
  if (ymd === ayerYmd) return `Ayer ${hh}:${min}`;
  return `${dd}/${mm}/${yyyy.slice(-2)} ${hh}:${min}`;
}

/**
 * Convierte un timestamp del servidor o local ("yyyy-MM-dd HH:mm:ss", "dd/MM/yyyy HH:mm:ss" o número epoch)
 * a milisegundos epoch (zona horaria Perú -05:00) para ordenar "Ya contados" del más reciente al más antiguo.
 */
function parsePeruTimestampMs(val) {
  if (typeof val === 'number') return isFinite(val) ? val : 0;
  const s = String(val || '').trim();
  if (!s) return 0;
  if (/^\d{12,14}$/.test(s)) return Number(s) || 0;

  const pad = (n) => String(n).padStart(2, '0');
  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mIso) {
    const isoStr = `${mIso[1]}-${mIso[2]}-${mIso[3]}T${pad(mIso[4] || 0)}:${pad(mIso[5] || 0)}:${pad(mIso[6] || 0)}-05:00`;
    const ms = Date.parse(isoStr);
    return isNaN(ms) ? 0 : ms;
  }

  const mLat = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (mLat) {
    const isoStr = `${mLat[3]}-${pad(mLat[2])}-${pad(mLat[1])}T${pad(mLat[4] || 0)}:${pad(mLat[5] || 0)}:${pad(mLat[6] || 0)}-05:00`;
    const ms = Date.parse(isoStr);
    return isNaN(ms) ? 0 : ms;
  }

  const parsed = Date.parse(s);
  return isNaN(parsed) ? 0 : parsed;
}

/**
 * Etiqueta micro-discreta para la celda Cont. ("Hoy 12:53", "Ayer 18:10" o "19/12 09:15").
 */
function formatUltimaTomaMicro(tsVal) {
  if (!tsVal) return '';
  let raw = tsVal;
  if (typeof raw === 'number' && isFinite(raw) && raw > 0) {
    const utcMs = raw;
    const peru = new Date(utcMs - 5 * 3600000);
    const pad = (n) => String(n).padStart(2, '0');
    raw = `${peru.getUTCFullYear()}-${pad(peru.getUTCMonth() + 1)}-${pad(peru.getUTCDate())} ${pad(peru.getUTCHours())}:${pad(peru.getUTCMinutes())}:${pad(peru.getUTCSeconds())}`;
  }
  const fullLabel = formatFechaHoraHistorial(raw, false);
  if (!fullLabel || fullLabel === '--:--') return '';
  // Acortar "DD/MM/AA HH:MM" a "DD/MM HH:MM" para caber en 1 micro-línea en Cont.
  return fullLabel.replace(/^(\d{2}\/\d{2})\/\d{2}\s+/, '$1 ');
}

function getBatchStepForCurrentView() {
  const hasSearch = Boolean(state.searchRaw.trim() || state.searchQuery.trim() || state.searchExactCode);
  if (hasSearch) return CONFIG.SEARCH_BATCH_SIZE;
  if (state.activeFilter === 'pendientes') return CONFIG.PENDIENTES_BATCH_SIZE;
  if (state.activeFilter === 'contados') return CONFIG.CONTADOS_BATCH_SIZE;
  return CONFIG.SEARCH_BATCH_SIZE;
}

function roundNum(num, dec = 4) {
  const f = Math.pow(10, dec);
  return Math.round((Number(num) + Number.EPSILON) * f) / f;
}

function formatQty(num) {
  const n = roundNum(num, 4);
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

/**
 * Resalta coincidencias de búsqueda de forma segura (sin XSS ni corrupción de entidades HTML):
 * normaliza sin tildes ni mayúsculas, mapea los índices al texto original y escapa cada
 * fragmento antes de envolver los tokens coincidentes en <mark class="search-hl">...</mark>.
 */
function highlightSearchMatch(text, query) {
  const rawText = String(text === undefined || text === null ? '' : text);
  if (!rawText) return '';
  const rawQuery = String(query === undefined || query === null ? '' : query).trim();
  if (!rawQuery) return escapeHtml(rawText);

  // Construir versión normalizada (sin tildes, minúsculas) y mapa de índices al string original
  let folded = '';
  const posMap = [];
  let origIdx = 0;
  for (const ch of rawText) {
    const f = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    for (let k = 0; k < f.length; k++) {
      posMap.push({ start: origIdx, end: origIdx + ch.length });
    }
    folded += f;
    origIdx += ch.length;
  }
  if (!folded) return escapeHtml(rawText);

  // Tokenizar búsqueda respetando medidas (3/4, #16, 2x4) y evitando duplicados
  const rawTokens = Array.from(new Set(
    rawQuery
      .split(/\s+/)
      .map((t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/^[,.;:()]+|[,.;:()]+$/g, ''))
      .filter((t) => t.length > 0)
  ));
  if (rawTokens.length === 0) return escapeHtml(rawText);

  const ranges = [];
  for (let ti = 0; ti < rawTokens.length; ti++) {
    const tok = rawTokens[ti];
    let foundAny = false;
    let from = 0;
    while (from <= folded.length - tok.length) {
      const idx = folded.indexOf(tok, from);
      if (idx === -1) break;
      const startOrig = posMap[idx].start;
      const endOrig = posMap[idx + tok.length - 1].end;
      ranges.push([startOrig, endOrig]);
      foundAny = true;
      from = idx + Math.max(1, tok.length);
    }
    // Respaldo para plural simple (ej. "codos" -> "CODO", "fierros" -> "FIERRO")
    if (!foundAny && tok.length >= 4 && /^[a-zñ]+$/.test(tok)) {
      const sing = singularizarSimple(tok);
      if (sing && sing !== tok && sing.length >= 2) {
        let sFrom = 0;
        while (sFrom <= folded.length - sing.length) {
          const sIdx = folded.indexOf(sing, sFrom);
          if (sIdx === -1) break;
          ranges.push([posMap[sIdx].start, posMap[sIdx + sing.length - 1].end]);
          sFrom = sIdx + Math.max(1, sing.length);
        }
      }
    }
  }

  if (ranges.length === 0) return escapeHtml(rawText);

  // Ordenar y fusionar intervalos solapados o adyacentes
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = ranges[i];
    if (cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }

  let out = '';
  let cursor = 0;
  for (let i = 0; i < merged.length; i++) {
    const [start, end] = merged[i];
    if (start > cursor) {
      out += escapeHtml(rawText.slice(cursor, start));
    }
    out += '<mark class="search-hl">' + escapeHtml(rawText.slice(start, end)) + '</mark>';
    cursor = end;
  }
  if (cursor < rawText.length) {
    out += escapeHtml(rawText.slice(cursor));
  }
  return out;
}

/**
 * Formatea siempre la familia entre paréntesis "(FAMILIA)" evitando duplicarlos si ya vienen incluidos.
 * Devuelve "" cuando la familia está vacía.
 */
function formatFamilia(familia) {
  const raw = String(familia === undefined || familia === null ? '' : familia).trim();
  if (!raw) return '';
  const limpia = raw.replace(/^\(+|\)+$/g, '').trim();
  return limpia ? `(${limpia})` : '';
}

/**
 * Obtiene una URL ligera de miniatura de Google Drive (por defecto sz=w160 en lugar de sz=w1000).
 * - Si empieza con "data:" (foto recién tomada pendiente de subir), la devuelve tal cual.
 * - Si es URL o ID de Google Drive (thumbnail?id=...&sz=w1000, /file/d/<ID>/ o ?id=<ID>), devuelve thumbnail sz=w<size>.
 * - Si es otra URL válida, la devuelve tal cual.
 */
function getDriveThumbUrl(urlOrId, size = 160) {
  const raw = String(urlOrId === undefined || urlOrId === null ? '' : urlOrId).trim();
  if (!raw) return '';
  if (raw.startsWith('data:')) return raw;

  const safeSize = Math.max(40, Math.round(Number(size) || 160));

  if (/drive\.google\.com|docs\.google\.com/i.test(raw)) {
    const mFile = raw.match(/\/(?:file\/)?d\/([A-Za-z0-9_-]{10,})/);
    if (mFile && mFile[1]) {
      return `https://drive.google.com/thumbnail?id=${mFile[1]}&sz=w${safeSize}`;
    }
    const mQuery = raw.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
    if (mQuery && mQuery[1]) {
      return `https://drive.google.com/thumbnail?id=${mQuery[1]}&sz=w${safeSize}`;
    }
  }

  if (/^[A-Za-z0-9_-]{20,}$/.test(raw)) {
    return `https://drive.google.com/thumbnail?id=${raw}&sz=w${safeSize}`;
  }

  if (/^(?:https?:\/\/|blob:)/i.test(raw)) {
    return raw;
  }

  return '';
}

function getProductSearchUnit(item) {
  const raw = item && (item.u !== undefined ? item.u : item.unidad);
  return String(raw || 'UND').trim() || 'UND';
}

function cleanProductSearchText(item) {
  if (!item || typeof item !== 'object') return '';
  let desc = String(item.d !== undefined ? item.d : (item.descripcion || '')).trim();
  const rawCode = String(item.c !== undefined ? item.c : (item.codigo || '')).trim();
  const rawFam = String(item.f !== undefined ? item.f : (item.familia || '')).trim();
  const rawMarca = String(item.m !== undefined ? item.m : (item.marca || '')).trim();

  const normSimple = (s) => String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();

  const famCleanNorm = normSimple(rawFam).replace(/^[(\[]+|[)\]]+$/g, '').trim();
  const internalParenRe = /\b(?:HERR|ACC|EPP|CAT|FAM|INT|STOCK|ZONA|COND|FERR|ELEC|ELECTR|PINT|GASF|ESTR|CONST|ALUM|ACER|CARP|CERRA|JARDIN|LIMP|SEGUR|OFIC|OTROS|VARIOS|GENER|IMPORT|NACIONAL|BODEGA|TIENDA|COD|NUEVO|USADO|BUENO|REGULAR|DANADO|VENCIDO|MERMA|S\/M|SIN MARCA)\b/;

  desc = desc.replace(/\(([^)]*)\)/g, (full, inner) => {
    const innerTrim = String(inner || '').trim();
    if (!innerTrim || innerTrim === '-') return ' ';
    const innerNorm = normSimple(innerTrim);
    if (famCleanNorm && innerNorm === famCleanNorm) return ' ';
    if (/^(?:S\/M|SM|S\.M\.|S\/MARCA|SIN MARCA|SIN_MARCA|GENERICO|N\/A|NA|NINGUNA|NINGUNO|-)$/.test(innerNorm)) return ' ';
    if (!/\d/.test(innerTrim)) {
      if (/[.,/]/.test(innerTrim) || internalParenRe.test(innerNorm)) return ' ';
    }
    return full;
  });

  if (rawCode && rawCode.length >= 2) {
    const escCode = rawCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    desc = desc.replace(new RegExp(`(^|[\\s(\\[,;:]+)${escCode}(?=$|[\\s)\\],;:]+)`, 'gi'), '$1 ');
  }

  desc = desc
    .replace(/[\[\]{}|\\<>~`^*#!?;,]+/g, ' ')
    .replace(/[()]/g, ' ')
    .replace(/(^|\s)[.:+\-/_]+(\s|$)/g, ' ')
    .replace(/(?:\s*-\s*){2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const marcaNorm = normSimple(rawMarca);
  const invalidMarca = !marcaNorm || /^(?:-|—|–|S\/M|SM|S\.M\.|S\/MARCA|SIN MARCA|SIN_MARCA|GENERICO|N\/A|NA|NINGUNA|NINGUNO|NO TIENE|VARIOS)$/.test(marcaNorm);

  let result = desc;
  if (!invalidMarca) {
    const descNorm = normSimple(desc);
    const escMarca = marcaNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alreadyInDesc = new RegExp(`(^|\\s)${escMarca}(\\s|$)`).test(descNorm);
    if (!alreadyInDesc) {
      result = (desc ? `${desc} ${rawMarca}` : rawMarca).trim();
    }
  }

  return result.replace(/\s+/g, ' ').trim();
}

function buildRetailSearchLinks(queryText, item) {
  const cleanQ = String(queryText || '').replace(/\s+/g, ' ').trim();
  if (!cleanQ) return [];

  const q = encodeURIComponent(cleanQ);
  const links = [
    { key: 'google', label: 'Google Arequipa', title: 'Google (Arequipa)', url: `https://www.google.com/search?q=${q}+precio+Arequipa+soles` },
    { key: 'promart', label: 'Promart', title: 'Promart', url: `https://www.google.com/search?q=site%3Apromart.pe+${q}` },
    { key: 'sodimac', label: 'Sodimac/Maestro', title: 'Sodimac / Maestro', url: `https://www.google.com/search?q=site%3Asodimac.com.pe+${q}` },
    { key: 'mercadolibre', label: 'Mercado Libre', title: 'Mercado Libre', url: `https://www.google.com/search?q=site%3Amercadolibre.com.pe+${q}` }
  ];

  const hasPhoto = Boolean(item && Number(item.ft) === 1 && String(item.uf || '').trim());
  if (hasPhoto) {
    const fotoGrande = getDriveThumbUrl(item.uf, 1000);
    if (fotoGrande && /^https?:\/\//i.test(fotoGrande)) {
      links.urlLens = `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(fotoGrande)}`;
      links.urlFotoGrande = fotoGrande;
    }
  }

  return links;
}

function renderRetailSearchChips(containerEl, queryText, item, options = {}) {
  if (!containerEl) return 0;
  const { includeMercadoLibre = true, includeAbrirFoto = true } = options;
  const links = buildRetailSearchLinks(queryText, item);
  containerEl.innerHTML = '';

  if (!links.length) {
    const emptyEl = document.createElement('span');
    emptyEl.className = 'retail-micro-note';
    emptyEl.textContent = 'Escribe una palabra clave para generar los enlaces.';
    containerEl.appendChild(emptyEl);
    return 0;
  }

  let count = 0;
  const makeLink = (label, url, extraClass = '') => {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'retail-chip' + (extraClass ? ` ${extraClass}` : '');
    a.textContent = label;
    return a;
  };

  links.forEach((lk) => {
    if (!includeMercadoLibre && lk.key === 'mercadolibre') return;
    containerEl.appendChild(makeLink(lk.label, lk.url));
    count += 1;
  });

  if (links.urlLens) {
    containerEl.appendChild(makeLink('Lens (foto)', links.urlLens));
    count += 1;
  }
  if (includeAbrirFoto && links.urlFotoGrande) {
    containerEl.appendChild(makeLink('Abrir foto', links.urlFotoGrande, 'retail-chip--subtle'));
    count += 1;
  }

  return count;
}

function copyRetailSearchText(text, btnEl) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) {
    showToast('No hay texto para copiar.');
    return;
  }

  const showDone = () => {
    if (!btnEl) return;
    if (btnEl._copyTimer) clearTimeout(btnEl._copyTimer);
    btnEl.textContent = 'Copiado';
    btnEl.classList.add('is-copied');
    btnEl._copyTimer = setTimeout(() => {
      btnEl.textContent = 'Copiar texto';
      btnEl.classList.remove('is-copied');
    }, 1600);
  };

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(value).then(showDone).catch(() => {
      fallbackCopyText(value, showDone);
    });
  } else {
    fallbackCopyText(value, showDone);
  }
}

function fallbackCopyText(value, onDone) {
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    if (typeof onDone === 'function') onDone();
  } catch (_) {
    showToast('No se pudo copiar el texto.');
  }
}

function updateRetailSearchPanel(prefix, item, forceResetQuery = false) {
  const queryEl = document.getElementById(`${prefix}-query`);
  const chipsEl = document.getElementById(`${prefix}-chips`);
  const badgeEl = document.getElementById(`${prefix}-unit-badge`);
  const noteEl = document.getElementById(`${prefix}-note`);
  if (!queryEl || !chipsEl) return;

  if (!item) {
    queryEl.value = '';
    queryEl.dataset.codigo = '';
    chipsEl.innerHTML = '';
    return;
  }

  const unit = getProductSearchUnit(item);
  if (badgeEl) badgeEl.textContent = `Verificar x 1 ${unit}`;
  if (noteEl) noteEl.textContent = `Ref. comercial — confirmar 1 ${unit} y precio regular (sin tarjeta). No se autoguarda.`;

  const code = String(item.c || '');
  if (forceResetQuery || queryEl.dataset.codigo !== code) {
    queryEl.dataset.codigo = code;
    queryEl.value = cleanProductSearchText(item);
  }

  renderRetailSearchChips(chipsEl, queryEl.value, item, { includeMercadoLibre: true, includeAbrirFoto: true });
}

function getStoreMeta(almacen, rol) {
  if (rol === 'SUPERVISOR') {
    return {
      themeKey: 'sup',
      themeColor: '#0F172A',
      label: almacen === 'TIENDA_2_FERRETERIA'
        ? 'SUP · TIENDA 2'
        : (almacen === 'TIENDA_4_PERFILES' ? 'SUP · TIENDA 4' : 'SUPERVISOR')
    };
  }
  if (almacen === 'TIENDA_4_PERFILES') {
    return {
      themeKey: 't4',
      themeColor: '#B45309',
      label: 'TIENDA 4 PERFILES'
    };
  }
  return {
    themeKey: 't2',
    themeColor: '#1D4ED8',
    label: 'TIENDA 2 FERRETERÍA'
  };
}

/* ============================================================================
 * 3. NORMALIZACIÓN FERRETERA, EVALUADOR SEGURO Y PARSER DE VOZ / TEXTO
 * ============================================================================ */

const CONECTORES_FERRETERIA = new Set([
  'de', 'del', 'la', 'el', 'los', 'las', 'en', 'para', 'con', 'pulgada', 'pulgadas', 'pulg'
]);

const SINGULAR_EXCEPCIONES = new Set([
  'mts', 'cms', 'mms', 'kgs', 'gls', 'lbs', 'pcs', 'und', 'pza',
  'gris', 'plus', 'gas', 'mas', 'dos', 'tres', 'seis', 'siete', 'diez', 'acero', 'fierro'
]);

const UNIDADES_PREFIJO_BUSQUEDA = new Set([
  'mm', 'cm', 'm', 'mt', 'mts', 'metro', 'metros', 'kg', 'kgs', 'kilo', 'kilos',
  'g', 'gr', 'grs', 'lb', 'lbs', 'gl', 'gls', 'galon', 'galones', 'lt', 'lts', 'litro', 'litros',
  'ml', 'w', 'kw', 'watt', 'watts', 'v', 'voltios', 'amp', 'hp', 'awg', 'pulg', 'pulgada', 'pulgadas',
  'dientes', 'hilos', 'vias', 'polos'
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

  // 1. Frases habladas a medidas estándar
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

  // 2. "por" entre números y multiplicadores x / ×
  s = s
    .replace(/(\d+(?:[./]\d+)?)\s+por\s+(\d+(?:[./]\d+)?)/g, '$1x$2')
    .replace(/(\d+(?:[./]\d+)?)\s+por\s+(\d+(?:[./]\d+)?)/g, '$1x$2')
    .replace(/(\d+(?:[./]\d+)?)\s*[x×]\s*(\d+(?:[./]\d+)?)/g, '$1x$2')
    .replace(/(\d+(?:[./]\d+)?)\s*[x×]\s*(\d+(?:[./]\d+)?)/g, '$1x$2');

  // 3. Unificar símbolos (1/2" = 1/2, # 16 = #16)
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

  // 4. Remover conectores y singularizar plurales simples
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

/**
 * Evaluador aritmético seguro (sin eval) para cálculos escritos o hablados: +, -, *, /
 */
function evaluarExpresionSegura(expr) {
  const limpia = String(expr || '').replace(/×/g, '*').replace(/\s+/g, '');
  if (!limpia || !/^[0-9+\-*/().]+$/.test(limpia)) return null;
  let pos = 0;

  function parseExpr() {
    let v = parseTerm();
    while (pos < limpia.length && (limpia[pos] === '+' || limpia[pos] === '-')) {
      const op = limpia[pos++];
      const r = parseTerm();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  function parseTerm() {
    let v = parseFactor();
    while (pos < limpia.length && (limpia[pos] === '*' || limpia[pos] === '/')) {
      const op = limpia[pos++];
      const r = parseFactor();
      if (op === '/') {
        if (r === 0) return NaN;
        v = v / r;
      } else {
        v = v * r;
      }
    }
    return v;
  }
  function parseFactor() {
    if (limpia[pos] === '+') { pos++; return parseFactor(); }
    if (limpia[pos] === '-') { pos++; return -parseFactor(); }
    if (limpia[pos] === '(') {
      pos++;
      const v = parseExpr();
      if (limpia[pos] !== ')') return NaN;
      pos++;
      return v;
    }
    const start = pos;
    let dots = 0;
    while (pos < limpia.length && /[0-9.]/.test(limpia[pos])) {
      if (limpia[pos] === '.') dots++;
      pos++;
    }
    if (start === pos || dots > 1) return NaN;
    return Number(limpia.slice(start, pos));
  }

  const res = parseExpr();
  if (pos !== limpia.length || !isFinite(res)) return null;
  return roundNum(res, 4);
}

/**
 * Extrae "cantidad + producto" escrito en la barra de búsqueda (ej. "15 fierro 1/2", "5*12+4 tubo 3/4")
 * sin confundir medidas ferreteras iniciales ("1/2 tubo", "1 1/2 codo", "2x14 cable", "18w foco", "#16 alambre").
 */
function parseTypedSearchWithQty(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return { query: '', qty: null, formula: '' };

  // No extraer si inicia con fracción, fracción mixta, medida AxB, calibre #N o número pegado a unidad
  if (
    /^\d+\/\d+/.test(s) ||
    /^\d+\s+\d+\/\d+/.test(s) ||
    /^\d+(?:\.\d+)?\s*[x×]\s*\d+/i.test(s) ||
    /^#\s*\d+/.test(s) ||
    /^\d+(?:\.\d+)?\s*(?:"|''|″|mm|cm|mts?|kg|kilos?|grs?|lbs?|gls?|lts?|ml|w|kw|v|amp|hp|awg|pulg(?:adas?)?)\b/i.test(s)
  ) {
    return { query: s, qty: null, formula: '' };
  }

  const m = s.match(/^(\d+(?:\.\d+)?(?:\s*[+*×\-]\s*\d+(?:\.\d+)?)*)\s+(.+)$/);
  if (!m) return { query: s, qty: null, formula: '' };

  const exprRaw = m[1].replace(/×/g, '*').replace(/\s+/g, '');
  const rest = m[2].trim();

  // El resto debe contener al menos una letra de producto y no empezar con unidad suelta ("15 mm llave")
  if (!/[a-zA-ZáéíóúñÁÉÍÓÚÑ]/.test(rest)) {
    return { query: s, qty: null, formula: '' };
  }
  const firstWord = rest.split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9/]/g, '');
  if (UNIDADES_PREFIJO_BUSQUEDA.has(firstWord) || /^\d+\/\d+$/.test(firstWord)) {
    return { query: s, qty: null, formula: '' };
  }

  const val = evaluarExpresionSegura(exprRaw);
  if (val === null || val <= 0) {
    return { query: s, qty: null, formula: '' };
  }

  const formula = /[+\-*]/.test(exprRaw) ? exprRaw : '';
  return { query: rest, qty: val, formula };
}

/**
 * Busca un ítem en state.catalogo por código exacto (case-insensitive).
 * Si allowZeroStrip === true (prefijo explícito "cod"/"codigo" o codigo_explicitado de Voz IA),
 * también intenta quitar ceros a la izquierda si el código dictado fue ej. "00295" vs "295".
 */
function findCatalogItemByCode(rawCode, allowZeroStrip = false) {
  const clean = String(rawCode || '').replace(/\s+/g, '').trim();
  if (!clean) return null;
  const direct = state.catalogoMap.get(clean) || state.catalogoLowerMap.get(clean.toLowerCase());
  if (direct) return direct;
  if (allowZeroStrip && /^\d+$/.test(clean)) {
    const stripped = clean.replace(/^0+/, '');
    if (stripped && state.catalogoLowerMap.has(stripped)) {
      return state.catalogoLowerMap.get(stripped);
    }
  }
  return null;
}

/**
 * Verifica si los términos adicionales (nombre/medida) coinciden con el _norm del ítem candidato.
 */
function doesItemMatchSearchTerms(item, rawTerms) {
  if (!item) return false;
  const norm = normalizarFerreteria(rawTerms);
  if (!norm) return false;
  const tks = norm.split(' ').filter(Boolean);
  if (tks.length === 0) return false;

  for (let i = 0; i < tks.length; i++) {
    const tk = tks[i];
    if (esTokenMedida(tk)) {
      if (!item._wordSet.has(tk) && !item._normD.includes(tk)) return false;
    } else {
      const hit = item._wordSet.has(tk) ||
        item._words.some((w) => w.startsWith(tk)) ||
        (tk.length >= 3 && item._norm.includes(tk));
      if (!hit) return false;
    }
  }
  return true;
}

/**
 * Desambigua entradas en #search-input aplicando en orden las reglas de v7:
 * 1. Prefijo explícito (cod, codigo, código, #cod): el token siguiente es código exacto, jamás cantidad
 *    (admite también "20 cod 295 fierro", "20 del 295", "fierro 1/2 cod 295").
 * 2. Token que coincide exacto con item.c + resto que coincide con _norm de ese mismo producto
 *    (ej. "295 fierro" o "fierro 295"): rankea ese producto #1 y NO precarga el código como cantidad.
 * 3. Código único existente ("3203"): rankea #1 y muestra coincidencias de prefijo debajo.
 * 4. Número/fórmula inicial que NO es código+nombre del mismo ítem (ej. "15 fierro 1/2"): precarga cantidad.
 */
function parseSearchWithCodeAndQty(rawText, ignoreQty = false) {
  const s = String(rawText || '').trim();
  if (!s) {
    return { query: '', priorityCode: null, qty: null, formula: '' };
  }

  // Regla 1A: Cantidad + prefijo explícito cod/codigo (+ nombre opcional), ej. "20 cod 295 fierro" o "15 unidades código 295 fierro 1/2"
  if (!ignoreQty) {
    const mQtyExplicitCod = s.match(
      /^(\d+(?:\.\d+)?(?:\s*[+*×\-]\s*\d+(?:\.\d+)?)*)\s+(?:(?:unidades?|unds?|piezas?|pzas?|bolsas?|rollos?|cajas?|paquetes?|kilos?|kg|mts?|metros?)\s+)?(?:del?\s+)?(?:#c[oó]d(?:igo)?[:.]?\s*|c[oó]d(?:igo)?(?:\s+|[:.]\s*))([A-Za-z0-9\-]+)(?:\s+(.*))?$/i
    );
    if (mQtyExplicitCod) {
      const exprClean = mQtyExplicitCod[1].replace(/×/g, '*').replace(/\s+/g, '');
      const val = evaluarExpresionSegura(exprClean);
      if (val !== null && val > 0) {
        const codeTok = mQtyExplicitCod[2].trim();
        const restName = String(mQtyExplicitCod[3] || '').trim();
        const found = findCatalogItemByCode(codeTok, true);
        const formula = /[+\-*]/.test(exprClean) ? exprClean : '';
        const qStr = found
          ? (restName ? (doesItemMatchSearchTerms(found, restName) ? `${found.c} ${restName}` : restName) : found.c)
          : (restName ? `${codeTok} ${restName}` : codeTok);
        return {
          query: qStr,
          priorityCode: found ? found.c : null,
          qty: val,
          formula
        };
      }
    }

    // Variante hablada/escrita "20 del 295" cuando 295 existe como código en el catálogo
    const mQtyDelCod = s.match(
      /^(\d+(?:\.\d+)?(?:\s*[+*×\-]\s*\d+(?:\.\d+)?)*)\s+del\s+([A-Za-z0-9\-]+)(?:\s+(.*))?$/i
    );
    if (mQtyDelCod) {
      const foundDel = findCatalogItemByCode(mQtyDelCod[2], true);
      if (foundDel) {
        const exprClean = mQtyDelCod[1].replace(/×/g, '*').replace(/\s+/g, '');
        const val = evaluarExpresionSegura(exprClean);
        if (val !== null && val > 0) {
          const restName = String(mQtyDelCod[3] || '').trim();
          const formula = /[+\-*]/.test(exprClean) ? exprClean : '';
          return {
            query: restName || foundDel.c,
            priorityCode: foundDel.c,
            qty: val,
            formula
          };
        }
      }
    }
  }

  // Regla 1B: Prefijo explícito al inicio ("cod 3106", "código 295 fierro de media", "#cod 295") -> jamás cantidad
  const mExplicitStart = s.match(/^(?:#c[oó]d(?:igo)?[:.]?\s*|c[oó]d(?:igo)?(?:\s+|[:.]\s*))([A-Za-z0-9\-]+)(?:\s+(.*))?$/i);
  if (mExplicitStart) {
    const codeTok = mExplicitStart[1].trim();
    const restName = String(mExplicitStart[2] || '').trim();
    const found = findCatalogItemByCode(codeTok, true);
    const qStr = found
      ? (restName ? (doesItemMatchSearchTerms(found, restName) ? `${found.c} ${restName}` : restName) : found.c)
      : (restName ? `${codeTok} ${restName}` : codeTok);
    return {
      query: qStr,
      priorityCode: found ? found.c : null,
      qty: null,
      formula: ''
    };
  }

  // Regla 1C: Prefijo explícito al final ("fierro 1/2 cod 295" o "15 fierro 1/2 cod 295")
  const mExplicitEnd = s.match(/^(.+?)\s+(?:#c[oó]d(?:igo)?[:.]?\s*|c[oó]d(?:igo)?(?:\s+|[:.]\s*))([A-Za-z0-9\-]+)$/i);
  if (mExplicitEnd) {
    const leftPart = mExplicitEnd[1].trim();
    const codeTok = mExplicitEnd[2].trim();
    const found = findCatalogItemByCode(codeTok, true);
    if (!ignoreQty) {
      const leftQty = parseTypedSearchWithQty(leftPart);
      if (leftQty.qty !== null && leftQty.query) {
        const qStrQty = found
          ? (doesItemMatchSearchTerms(found, leftQty.query) ? `${found.c} ${leftQty.query}` : leftQty.query)
          : `${codeTok} ${leftQty.query}`;
        return {
          query: qStrQty,
          priorityCode: found ? found.c : null,
          qty: leftQty.qty,
          formula: leftQty.formula
        };
      }
    }
    const qStrEnd = found
      ? (doesItemMatchSearchTerms(found, leftPart) ? `${found.c} ${leftPart}` : leftPart)
      : `${codeTok} ${leftPart}`;
    return {
      query: qStrEnd,
      priorityCode: found ? found.c : null,
      qty: null,
      formula: ''
    };
  }

  // Regla 3: Un solo token sin espacios (ej. "3203") -> si existe en catálogo, #1 + prefijos debajo, jamás cantidad
  if (!/\s/.test(s)) {
    const singleItem = state.catalogoLowerMap.get(s.toLowerCase()) || null;
    return {
      query: s,
      priorityCode: singleItem ? singleItem.c : null,
      qty: null,
      formula: ''
    };
  }

  // Regla 2: "código + nombre" (ej. "295 fierro") o "nombre + código" (ej. "fierro 295"):
  // Si algún token coincide exacto con item.c y el resto coincide con _norm de ese mismo producto -> #1 y NO cantidad
  const rawTokens = s.split(/\s+/).filter(Boolean);
  if (rawTokens.length >= 2) {
    // Evaluar primero primer token, luego último token, luego intermedios
    const order = [0, rawTokens.length - 1];
    for (let mIdx = 1; mIdx < rawTokens.length - 1; mIdx++) order.push(mIdx);

    for (let oi = 0; oi < order.length; oi++) {
      const idx = order[oi];
      const tok = rawTokens[idx];
      if (!tok || /[+*×/]/.test(tok) || tok.startsWith('#')) continue;
      const candItem = state.catalogoLowerMap.get(tok.toLowerCase());
      if (!candItem) continue;

      const restText = rawTokens.filter((_, j) => j !== idx).join(' ').trim();
      if (!restText || !/[a-zA-ZáéíóúñÁÉÍÓÚÑ/#]/.test(restText)) continue;

      if (doesItemMatchSearchTerms(candItem, restText)) {
        return {
          query: s,
          priorityCode: candItem.c,
          qty: null,
          formula: ''
        };
      }
    }
  }

  // Regla 4: Número/fórmula inicial que NO coincide como código+nombre (ej. "15 fierro 1/2") -> precargar cantidad
  if (!ignoreQty) {
    const parsedQty = parseTypedSearchWithQty(s);
    if (parsedQty.qty !== null && parsedQty.query) {
      // Verificar si después de la cantidad viene también un código+nombre (ej. "15 295 fierro")
      const inner = parseSearchWithCodeAndQty(parsedQty.query, true);
      return {
        query: inner.query,
        priorityCode: inner.priorityCode,
        qty: parsedQty.qty,
        formula: parsedQty.formula
      };
    }
  }

  return { query: s, priorityCode: null, qty: null, formula: '' };
}

/* ============================================================================
 * 4. CLIENTE API (GOOGLE APPS SCRIPT SIN CORS PREFLIGHT)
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
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body)
  });

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error('Error HTTP ' + resp.status + ': ' + text.slice(0, 140));
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    if (text.trim().startsWith('<')) {
      throw new Error('El Web App devolvió HTML en lugar de JSON. Verifica que el despliegue de Apps Script esté actualizado y con acceso "Cualquier usuario".');
    }
    throw new Error('Respuesta no válida del servidor Apps Script.');
  }

  if (!data || data.ok === false) {
    throw new Error((data && data.error) || 'Operación rechazada por el servidor.');
  }

  return data;
}

/* ============================================================================
 * 5. INDEXACIÓN PRE-CALCULADA (_norm) Y ESCANEO UNIFICADO DE CATÁLOGO + CONTEOS
 * ============================================================================ */

function indexCatalog(catalogoRaw) {
  state.catalogo = [];
  state.catalogoMap = new Map();
  state.catalogoLowerMap = new Map();

  for (let i = 0; i < catalogoRaw.length; i++) {
    const raw = catalogoRaw[i];
    const normD = normalizarFerreteria(raw.d);
    const normM = normalizarFerreteria(raw.m);
    const normF = normalizarFerreteria(raw.f);
    const normC = String(raw.c || '').trim().toLowerCase();
    const normFull = (normC + ' ' + normD + ' ' + normM + ' ' + normF).trim();
    const words = normFull.split(' ').filter(Boolean);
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
      pr: raw.pr !== undefined && Number(raw.pr) > 0 ? roundNum(Number(raw.pr), 2) : undefined,
      pt2: raw.pt2 !== undefined && Number(raw.pt2) > 0 ? roundNum(Number(raw.pt2), 2) : undefined,
      pt4: raw.pt4 !== undefined && Number(raw.pt4) > 0 ? roundNum(Number(raw.pt4), 2) : undefined,
      ss: raw.ss !== undefined ? Number(raw.ss) : undefined,
      s2: raw.s2 !== undefined ? Number(raw.s2) : undefined,
      s4: raw.s4 !== undefined ? Number(raw.s4) : undefined,
      _norm: normFull,
      _normC: normC,
      _normD: normD,
      _normM: normM,
      _normF: normF,
      _words: words,
      _wordSet: new Set(words),
      _descWords: descWords
    };

    state.catalogo.push(item);
    state.catalogoMap.set(item.c, item);
    if (normC) state.catalogoLowerMap.set(normC, item);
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
      tkScore = isMeasure ? 480 : 180;
      if (isMeasure) measureExactCount++;
      if (item._descWords[0] === tk) tkScore += 140;
    } else if (!isMeasure && item._words.some((w) => w.startsWith(tk))) {
      tkScore = 115;
      if (item._descWords[0] && item._descWords[0].startsWith(tk)) tkScore += 80;
    } else if (!isMeasure && item._normD.includes(tk)) {
      tkScore = 80;
    } else if (isMeasure && item._normD.includes(tk)) {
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

  if (matchedCount === 0 && !exactCode) return null;

  const allMatched = exactCode || matchedCount === tokens.length;
  const relaxedEligible = tokens.length <= 1 ? matchedCount >= 1 : matchedCount >= tokens.length - 1;

  if (normQuery && item._normD.startsWith(normQuery)) {
    score += 520;
  } else if (tokens[0] && item._normD.startsWith(tokens[0])) {
    score += 240;
  }

  if (measureTokensTotal > 0 && measureExactCount === measureTokensTotal) {
    score += 450;
  }

  if (familiaActiva && familiaActiva !== 'TODAS' && item.f === familiaActiva) {
    score += 320;
  }

  if (item.st === 1) score += 200;
  if (item.a === 1) score += 20;

  const isExact = exactCode || (
    allMatched && (
      item._normD === normQuery ||
      item._normD.startsWith(normQuery) ||
      (measureTokensTotal > 0 && measureExactCount === measureTokensTotal)
    )
  );

  return { item, score, allMatched, relaxedEligible, isExact };
}

function getPendingByCode() {
  const byCode = {};
  const seenTx = new Set();
  for (let i = 0; i < state.txQueue.length; i++) {
    const tx = state.txQueue[i];
    if (!tx || !tx.codigo) continue;
    const txKey = String(tx.client_tx_id || tx.uuid || '').trim();
    if (txKey) {
      if (seenTx.has(txKey)) continue;
      seenTx.add(txKey);
    }
    const cod = tx.codigo;
    const qty = Number(tx.cantidad) || 0;
    const txTs = String(tx.fecha_hora || '').trim();
    const txMs = parsePeruTimestampMs(txTs) || (i + 1);

    if (!byCode[cod]) {
      byCode[cod] = {
        t: qty,
        n: 1,
        hasError: Boolean(tx.lastError),
        lastError: tx.lastError || '',
        hasReconteo: tx.ronda >= 2,
        maxMs: txMs,
        latestTs: txTs,
        items: [tx]
      };
    } else {
      if (tx.ronda >= 2) {
        byCode[cod].t = qty;
        byCode[cod].n = 1;
        byCode[cod].hasReconteo = true;
      } else {
        byCode[cod].t = roundNum(byCode[cod].t + qty, 4);
        byCode[cod].n += 1;
      }
      if (txMs >= byCode[cod].maxMs) {
        byCode[cod].maxMs = txMs;
        if (txTs) byCode[cod].latestTs = txTs;
      }
      if (tx.lastError) {
        byCode[cod].hasError = true;
        byCode[cod].lastError = tx.lastError;
      }
      byCode[cod].items.push(tx);
    }
  }
  return byCode;
}

/**
 * Obtiene el mayor timestamp entre `ts` confirmado por el servidor y cualquier pendiente local en `inv_ia_tx_queue`.
 */
function getLatestCountMetaForCode(cod, pendingByCode) {
  const srv = state.acumuladoMap[cod];
  const pend = pendingByCode ? pendingByCode[cod] : null;
  const srvTs = srv && srv.ts ? String(srv.ts) : '';
  const srvMs = srv ? (srv.tsMs || parsePeruTimestampMs(srvTs)) : 0;
  const pendMs = pend ? (pend.maxMs || 0) : 0;
  const pendTs = pend && pend.latestTs ? String(pend.latestTs) : '';

  if (pendMs > srvMs) {
    return { maxMs: pendMs, ts: pendTs || srvTs };
  }
  return { maxMs: srvMs, ts: srvTs || pendTs };
}

function formatCurrencyPv(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  const rounded = roundNum(n, 2);
  const fixed = Math.abs(rounded).toFixed(2);
  const parts = fixed.split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (rounded < 0 ? '-S/ ' : 'S/ ') + parts.join('.');
}

/**
 * Comparación estricta de device_id contra el equipo actual.
 * Nunca iguala undefined === undefined ni cadenas vacías.
 */
function doesDeviceIdMatchMine(rawDevId, myDevId) {
  const myNorm = String(myDevId === undefined || myDevId === null ? '' : myDevId).trim().toLowerCase();
  const entryNorm = String(rawDevId === undefined || rawDevId === null ? '' : rawDevId).trim().toLowerCase();
  if (!myNorm || !entryNorm) return false;
  return entryNorm === myNorm;
}

/**
 * Calcula el aporte ACTIVO de este equipo a un producto (servidor + inv_ia_tx_queue)
 * y determina si otro equipo/operador también contó ese SKU (isPartial = true)
 * para mostrar "Este equipo: X" conservando CONT. total, SIST. y DIF. reales.
 */
function getThisDeviceContributionForCode(cod, pendingByCode, myDevId) {
  const serverEntry = state.acumuladoMap[cod] || null;
  const pend = pendingByCode ? (pendingByCode[cod] || null) : null;
  const totalConfirmed = serverEntry ? (Number(serverEntry.t) || 0) : 0;
  const totalPending = pend ? (Number(pend.t) || 0) : 0;
  const totalAlmacen = roundNum(totalConfirmed + totalPending, 4);

  let matchedQty = 0;
  let hasServerMatch = false;
  let hasLocalMatch = false;
  const devSet = new Set();

  if (serverEntry && serverEntry.dev && typeof serverEntry.dev === 'object') {
    Object.keys(serverEntry.dev).forEach((d) => {
      const dNorm = String(d || '').trim().toLowerCase();
      if (!dNorm) return;
      devSet.add(dNorm);
      if (doesDeviceIdMatchMine(dNorm, myDevId)) {
        matchedQty = roundNum(matchedQty + (Number(serverEntry.dev[d]) || 0), 4);
        hasServerMatch = true;
      }
    });
  }
  if (pend && Array.isArray(pend.items)) {
    pend.items.forEach((tx) => {
      const txDev = tx ? tx.device_id : '';
      const txNorm = String(txDev === undefined || txDev === null ? '' : txDev).trim().toLowerCase();
      if (!txNorm) return;
      devSet.add(txNorm);
      if (doesDeviceIdMatchMine(txNorm, myDevId)) {
        matchedQty = roundNum(matchedQty + (Number(tx.cantidad) || 0), 4);
        hasLocalMatch = true;
      }
    });
  }

  const hasContribution = hasServerMatch || hasLocalMatch;
  const isPartial = hasContribution && (devSet.size >= 2 || totalAlmacen > matchedQty + 0.0001);

  return {
    hasContribution,
    qty: roundNum(matchedQty, 4),
    isPartial,
    totalAlmacen,
    deviceCount: devSet.size,
    hasLocalMatch
  };
}

/**
 * Escaneo unificado en una sola pasada sobre state.catalogo:
 * Calcula simultáneamente los contadores confirmados (Todos / Pendientes / Ya contados)
 * y los resultados filtrados de la vista actual.
 */
function queryCatalogView() {
  const includeAll = state.includeAllMaestro;
  const filterMode = state.activeFilter;
  const fam = state.familiaActiva;
  const query = state.searchQuery.trim();
  const exactCode = state.searchExactCode;
  const verStock = Boolean(state.session && state.session.ver_stock === true);
  const pendingMapForCounted = filterMode === 'contados' ? getPendingByCode() : null;
  const myDevId = String(state.deviceId || '').trim();
  const onlyThisDevActive = Boolean(filterMode === 'contados' && state.filterOnlyThisDevice);
  const onlyCritActive = Boolean(verStock && filterMode === 'contados' && state.filterOnlyCrit);
  const onlyNoPriceActive = Boolean(filterMode === 'contados' && state.filterOnlyNoPrice);

  let todos = 0;
  let contados = 0;
  let critCount = 0;
  let noPriceCount = 0;
  let thisDeviceCount = 0;

  const priorityItem = exactCode ? findCatalogItemByCode(exactCode, true) : null;
  const hasSearch = Boolean(query || priorityItem);
  const isTodosWaitingSearch = filterMode === 'todos' && !hasSearch && !state.searchRaw.trim();
  const effectiveQuery = query || (priorityItem ? priorityItem.c : '');
  const rawCleanCode = hasSearch ? effectiveQuery.replace(/\s+/g, '').toLowerCase() : '';
  const normQuery = hasSearch ? normalizarFerreteria(effectiveQuery) : '';
  const tokens = hasSearch ? Array.from(new Set((normQuery || rawCleanCode).split(' ').filter(Boolean))) : [];

  const plainList = [];
  const strictPool = [];
  const relaxedPool = [];
  let hiddenMaestro = 0;
  let hiddenStrict = 0;
  let hiddenRelaxed = 0;

  for (let i = 0; i < state.catalogo.length; i++) {
    const it = state.catalogo[i];
    const inLevel = includeAll || it.st === 1;
    const inFam = fam === 'TODAS' || it.f === fam;
    const serverEntry = state.acumuladoMap[it.c];
    const hasConfirmed = Boolean(serverEntry && Number(serverEntry.n) > 0);
    const activePrice = filterMode === 'contados' ? getItemActivePrice(it) : null;
    const isNoPrice = filterMode === 'contados' && !(activePrice !== null && activePrice > 0);

    // 1. Contadores del segmented control (solo confirmados por servidor)
    let isCritConfirmed = false;
    let thisDevContrib = null;
    if (filterMode === 'contados') {
      thisDevContrib = getThisDeviceContributionForCode(it.c, pendingMapForCounted, myDevId);
    }

    if (inLevel && inFam) {
      todos++;
      if (filterMode === 'contados' && thisDevContrib && thisDevContrib.hasContribution) {
        thisDeviceCount++;
      }
      if (hasConfirmed) {
        contados++;
        if (filterMode === 'contados') {
          if (isNoPrice) noPriceCount++;
          if (verStock && pendingMapForCounted) {
            const pendIt = pendingMapForCounted[it.c] || null;
            const totalCont = pendIt ? roundNum(Number(serverEntry.t) + Number(pendIt.t), 4) : Number(serverEntry.t);
            const sysStock = getNumericSystemStock(it);
            isCritConfirmed = classifyCountDiff(totalCont, sysStock, activePrice || 0).level === 'crit';
            if (isCritConfirmed) critCount++;
          }
        }
      }
    }

    if (isTodosWaitingSearch) continue;

    // 2. Filtro rápido Todos / Pendientes / Ya contados (+ chip Solo este equipo / críticos / sin precio)
    if (filterMode === 'contados') {
      if (onlyThisDevActive) {
        if (!thisDevContrib || !thisDevContrib.hasContribution) continue;
      } else if (!hasConfirmed) {
        continue;
      }
      if (onlyCritActive && !isCritConfirmed) continue;
      if (onlyNoPriceActive && !isNoPrice) continue;
    }
    if (filterMode === 'pendientes' && hasConfirmed) continue;

    // 3. Sin texto de búsqueda (solo para Pendientes y Ya contados)
    if (!hasSearch) {
      if (!inFam) continue;
      if (inLevel) plainList.push(it);
      else hiddenMaestro++;
      continue;
    }

    // 4. Si este ítem fue priorizado por código exacto (cod X, código+nombre o codigo_explicitado de Voz IA),
    //    garantizar posición #1 (incluso si pertenece a Nivel 2 del Maestro) conservando coincidencias debajo.
    if (priorityItem && it.c === priorityItem.c) {
      strictPool.push({
        item: it,
        score: 100000 + (it.st === 1 ? 200 : 0),
        allMatched: true,
        relaxedEligible: true,
        isExact: true
      });
      continue;
    }

    // 5. Con texto de búsqueda (usa _norm* pre-calculados)
    const ev = evaluateCatalogItem(it, normQuery, rawCleanCode, tokens, fam);
    if (!ev) continue;

    if (inLevel) {
      if (ev.allMatched) strictPool.push(ev);
      else if (ev.relaxedEligible) relaxedPool.push(ev);
    } else {
      if (ev.allMatched) hiddenStrict++;
      else if (ev.relaxedEligible) hiddenRelaxed++;
    }
  }

  const counts = {
    todos,
    contados,
    pendientes: Math.max(0, todos - contados)
  };
  state.lastFilterCounts = counts;

  if (isTodosWaitingSearch) {
    return {
      results: [],
      totalMatches: 0,
      hiddenMaestroCount: 0,
      isRelaxed: false,
      topExact: false,
      isWaitingSearch: true,
      critCount: 0,
      noPriceCount: 0,
      thisDeviceCount: 0,
      counts
    };
  }

  if (!hasSearch) {
    if (filterMode === 'contados' && plainList.length > 1) {
      const pendingMapForSort = pendingMapForCounted || getPendingByCode();
      plainList.sort((a, b) => {
        const bMs = getLatestCountMetaForCode(b.c, pendingMapForSort).maxMs;
        const aMs = getLatestCountMetaForCode(a.c, pendingMapForSort).maxMs;
        if (bMs !== aMs) return bMs - aMs;
        return a.c.localeCompare(b.c);
      });
    }
    return {
      results: plainList.slice(0, state.resultLimit),
      totalMatches: plainList.length,
      hiddenMaestroCount: hiddenMaestro,
      isRelaxed: false,
      topExact: false,
      isWaitingSearch: false,
      critCount,
      noPriceCount,
      thisDeviceCount,
      counts
    };
  }

  const useRelaxed = strictPool.length === 0 && relaxedPool.length > 0;
  const pool = useRelaxed ? relaxedPool : strictPool;

  if (filterMode === 'contados') {
    const pendingMapForSort = pendingMapForCounted || getPendingByCode();
    pool.sort((a, b) => {
      const aPrio = Boolean(priorityItem && a.item.c === priorityItem.c);
      const bPrio = Boolean(priorityItem && b.item.c === priorityItem.c);
      if (aPrio !== bPrio) return bPrio ? 1 : -1;
      const bMs = getLatestCountMetaForCode(b.item.c, pendingMapForSort).maxMs;
      const aMs = getLatestCountMetaForCode(a.item.c, pendingMapForSort).maxMs;
      if (bMs !== aMs) return bMs - aMs;
      if (b.score !== a.score) return b.score - a.score;
      return a.item.c.localeCompare(b.item.c);
    });
  } else {
    pool.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.item.st !== a.item.st) return b.item.st - a.item.st;
      return a.item.c.localeCompare(b.item.c);
    });
  }

  const topExact = pool.length > 0 && !useRelaxed && (pool[0].isExact || pool.length === 1);

  return {
    results: pool.slice(0, state.resultLimit).map((x) => x.item),
    totalMatches: pool.length,
    hiddenMaestroCount: hiddenStrict > 0 ? hiddenStrict : hiddenRelaxed,
    isRelaxed: useRelaxed,
    topExact,
    isWaitingSearch: false,
    critCount,
    noPriceCount,
    thisDeviceCount,
    counts
  };
}

function computeFilterCounts() {
  const fam = state.familiaActiva;
  const includeAll = state.includeAllMaestro;
  let todos = 0;
  let contados = 0;

  for (let i = 0; i < state.catalogo.length; i++) {
    const it = state.catalogo[i];
    if (!includeAll && it.st !== 1) continue;
    if (fam !== 'TODAS' && it.f !== fam) continue;
    todos++;
    const serverEntry = state.acumuladoMap[it.c];
    if (serverEntry && Number(serverEntry.n) > 0) contados++;
  }
  const counts = { todos, contados, pendientes: Math.max(0, todos - contados) };
  state.lastFilterCounts = counts;
  return counts;
}

/* ============================================================================
 * 6. PERSISTENCIA SEPARADA EN INDEXEDDB + COLA IDEMPOTENTE (client_tx_id)
 * ============================================================================ */

function deduplicateTxQueue(list) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const tx = list[i];
    if (!tx || !tx.codigo) continue;
    const txId = String(tx.client_tx_id || tx.uuid || '').trim();
    if (txId) {
      if (seen.has(txId)) continue;
      seen.add(txId);
      tx.client_tx_id = txId;
      tx.uuid = String(tx.uuid || txId).trim();
    }
    out.push(tx);
  }
  return out;
}

function loadTxQueue() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.TX_QUEUE);
    const parsed = raw ? JSON.parse(raw) : [];
    state.txQueue = Array.isArray(parsed) ? deduplicateTxQueue(parsed) : [];
    const withErr = state.txQueue.find((t) => t.lastError);
    state.txFailed = Boolean(withErr);
    state.lastTxError = withErr ? withErr.lastError : '';
  } catch (_) {
    state.txQueue = [];
    state.txFailed = false;
    state.lastTxError = '';
  }
}

function saveTxQueue() {
  try {
    state.txQueue = deduplicateTxQueue(state.txQueue);
    localStorage.setItem(STORAGE_KEYS.TX_QUEUE, JSON.stringify(state.txQueue));
  } catch (_) { }
  updateSyncStatusUI();
}

/**
 * Persiste únicamente el catálogo maestro (~1,700 ítems) cuando cambia en auth, al subir foto o al actualizar precio.
 */
async function persistCatalogCache() {
  if (!state.session) return;
  const compactCatalog = state.catalogo.map((it) => {
    const obj = {
      c: it.c, d: it.d, m: it.m, f: it.f, u: it.u,
      dec: it.dec, a: it.a, ft: it.ft, uf: it.uf, st: it.st
    };
    if (it.p !== undefined) obj.p = it.p;
    if (it.pr !== undefined && it.pr > 0) obj.pr = it.pr;
    if (it.pt2 !== undefined && it.pt2 > 0) obj.pt2 = it.pt2;
    if (it.pt4 !== undefined && it.pt4 > 0) obj.pt4 = it.pt4;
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
    updatedAt: Date.now()
  });
}

function canUserEditStorePrice() {
  return Boolean(state.session && state.session.editar_precio !== false);
}

function getDefaultPriceStoreForSession() {
  if (!state.session) return 'TIENDA_2_FERRETERIA';
  if (state.session.rol !== 'SUPERVISOR') {
    return state.session.almacen || 'TIENDA_2_FERRETERIA';
  }
  if (state.session.almacen === 'TIENDA_2_FERRETERIA' || state.session.almacen === 'TIENDA_4_PERFILES') {
    return state.session.almacen;
  }
  return state.lastSupervisorPriceStore || 'TIENDA_2_FERRETERIA';
}

function getItemStorePrice(item, almacenTienda) {
  if (!item || !canUserEditStorePrice()) return null;
  const alm = String(almacenTienda || getDefaultPriceStoreForSession()).trim().toUpperCase();
  if (alm === 'TIENDA_2_FERRETERIA') {
    if (item.pt2 !== undefined && Number(item.pt2) > 0) return roundNum(Number(item.pt2), 2);
    if (state.session && state.session.almacen === 'TIENDA_2_FERRETERIA' && item.pr !== undefined && Number(item.pr) > 0) {
      return roundNum(Number(item.pr), 2);
    }
    return null;
  }
  if (alm === 'TIENDA_4_PERFILES') {
    if (item.pt4 !== undefined && Number(item.pt4) > 0) return roundNum(Number(item.pt4), 2);
    if (state.session && state.session.almacen === 'TIENDA_4_PERFILES' && item.pr !== undefined && Number(item.pr) > 0) {
      return roundNum(Number(item.pr), 2);
    }
    return null;
  }
  if (item.pr !== undefined && Number(item.pr) > 0) return roundNum(Number(item.pr), 2);
  return null;
}

/**
 * Precio vigente del producto para la tienda activa (mismo criterio que S/ Precio en el panel derecho).
 */
function getItemActivePrice(item) {
  return getItemStorePrice(item, getDefaultPriceStoreForSession());
}

function formatPrecioSoles(precio) {
  const n = Number(precio);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `S/ ${roundNum(n, 2).toFixed(2)}`;
}

/**
 * Stock numérico de sistema del producto para la tienda/vista activa.
 */
function getNumericSystemStock(item) {
  if (!item) return NaN;
  const isSup = Boolean(state.session && state.session.rol === 'SUPERVISOR');
  if (isSup) {
    const alm = String(state.session.almacen || '').trim().toUpperCase();
    if (alm === 'TIENDA_2_FERRETERIA' && Number.isFinite(Number(item.s2))) return Number(item.s2);
    if (alm === 'TIENDA_4_PERFILES' && Number.isFinite(Number(item.s4))) return Number(item.s4);
    if (alm === 'SUPERVISOR' && Number.isFinite(Number(item.s2)) && Number.isFinite(Number(item.s4))) {
      return roundNum(Number(item.s2) + Number(item.s4), 4);
    }
  }
  if (item.ss !== undefined && item.ss !== null && Number.isFinite(Number(item.ss))) {
    return Number(item.ss);
  }
  return NaN;
}

/**
 * Clasifica la diferencia entre cantidad contada y stock de sistema para el semáforo y alerta de tipeo.
 * Solo debe mostrarse en UI cuando ver_stock === true.
 */
function classifyCountDiff(contado, sistema, precio = 0) {
  if (!Number.isFinite(contado) || !Number.isFinite(sistema)) {
    return { level: 'neutral', dif: null, pct: null, ratio: 0, impact: null, label: '—', tooltip: '' };
  }

  const dif = roundNum(contado - sistema, 4);
  const absDif = Math.abs(dif);
  const p = Number(precio);
  const hasPrice = Number.isFinite(p) && p > 0;
  const impact = hasPrice ? roundNum(absDif * p, 2) : null;
  const pct = sistema > 0 ? absDif / sistema : null;
  const ratio = (sistema > 0 && contado > 0) ? Math.max(contado / sistema, sistema / contado) : 0;
  const sign = dif > 0 ? '+' : '';
  const difStr = `${sign}${formatQty(dif)}`;
  const pctTxt = pct !== null ? ` (${roundNum(pct * 100, 1)}%)` : '';
  const impactTxt = impact !== null && dif !== 0 ? ` · Impacto: S/ ${impact.toFixed(2)}` : '';
  const baseTooltip = `Sistema: ${formatQty(sistema)} · Contado: ${formatQty(contado)} · Dif: ${difStr}${pctTxt}${impactTxt}`;

  // Stock negativo en sistema
  if (sistema < 0) {
    return {
      level: 'neg-sys',
      dif,
      pct,
      ratio,
      impact,
      label: 'Sist. neg.',
      tooltip: `Stock negativo en sistema · ${baseTooltip}`
    };
  }

  // Exacto
  if (dif === 0) {
    return {
      level: 'exact',
      dif: 0,
      pct: 0,
      ratio: 1,
      impact: 0,
      label: '= 0',
      tooltip: `Conteo exacto · ${baseTooltip}`
    };
  }

  // Crítica / posible error de tipeo
  if (
    (ratio >= 5 && absDif >= 5) ||
    (absDif >= 20 && (pct === null || pct >= 0.40)) ||
    (sistema === 0 && contado >= 15) ||
    (hasPrice && absDif * p >= 250 && (pct === null || pct >= 0.15))
  ) {
    return {
      level: 'crit',
      dif,
      pct,
      ratio,
      impact,
      label: `⚠ ${difStr}`,
      tooltip: `Diferencia crítica / revisar tipeo · ${baseTooltip}`
    };
  }

  // Media
  if ((absDif >= 3 && (pct === null || pct >= 0.20)) || absDif >= 10) {
    return {
      level: 'med',
      dif,
      pct,
      ratio,
      impact,
      label: difStr,
      tooltip: `Diferencia media · ${baseTooltip}`
    };
  }

  // Casi exacto
  if (sistema >= 20 && pct !== null && pct <= 0.05) {
    return {
      level: 'near',
      dif,
      pct,
      ratio,
      impact,
      label: difStr,
      tooltip: `Casi exacto (≤ 5%) · ${baseTooltip}`
    };
  }

  // Poca
  return {
    level: 'low',
    dif,
    pct,
    ratio,
    impact,
    label: difStr,
    tooltip: `Diferencia menor · ${baseTooltip}`
  };
}

function parseDraftPriceValue(raw) {
  const clean = String(raw === undefined || raw === null ? '' : raw)
    .replace(/S\/\.?/gi, '')
    .replace(/,/g, '.')
    .replace(/\s+/g, '')
    .trim();
  if (!clean) return null;
  if (!/^\d+(?:\.\d{0,4})?$/.test(clean)) return NaN;
  const n = Number(clean);
  if (!Number.isFinite(n) || n <= 0) return NaN;
  const r = roundNum(n, 2);
  if (!Number.isFinite(r) || r <= 0) return NaN;
  return r;
}

/**
 * Si ya existía un precio vigente (> 0) y el nuevo precio difiere en más de ±40%,
 * solicita confirmación breve ("Antes: S/ X → Ahora: S/ Y") antes de guardar.
 */
function confirmExtremePriceVariation(curPrice, newPrice, storeCode) {
  if (curPrice === null || curPrice === undefined || !Number.isFinite(Number(curPrice)) || Number(curPrice) <= 0) {
    return true;
  }
  const prev = roundNum(Number(curPrice), 2);
  const next = roundNum(Number(newPrice), 2);
  const diffRatio = Math.abs(next - prev) / prev;
  if (diffRatio <= 0.40 + 1e-9) {
    return true;
  }
  const pct = Math.round(diffRatio * 100);
  const sign = next > prev ? '+' : '-';
  const storeLbl = storeCode === 'TIENDA_4_PERFILES' ? 'T4' : 'T2';
  return window.confirm(
    `Variación de precio ${storeLbl} mayor a ±40% (${sign}${pct}%):\n` +
    `Antes: S/ ${prev.toFixed(2)} → Ahora: S/ ${next.toFixed(2)}\n\n` +
    `¿Confirmas guardar el nuevo precio?`
  );
}

/**
 * Actualiza el precio de tienda de un producto en memoria (state.catalogo) y persiste catalogo_cache en IndexedDB.
 */
async function applyStorePriceToCatalogItem(codigo, almacenTienda, nuevoPrecio) {
  const item = state.catalogoMap.get(String(codigo || '').trim());
  const pVal = roundNum(Number(nuevoPrecio), 2);
  if (!item || !isFinite(pVal) || pVal <= 0) return;

  const alm = String(almacenTienda || '').trim().toUpperCase();
  if (alm === 'TIENDA_2_FERRETERIA') {
    if (state.session && state.session.rol === 'SUPERVISOR') {
      item.pt2 = pVal;
    }
    if (state.session && state.session.almacen === 'TIENDA_2_FERRETERIA') {
      item.pr = pVal;
    }
  } else if (alm === 'TIENDA_4_PERFILES') {
    if (state.session && state.session.rol === 'SUPERVISOR') {
      item.pt4 = pVal;
    }
    if (state.session && state.session.almacen === 'TIENDA_4_PERFILES') {
      item.pr = pVal;
    }
  } else {
    item.pr = pVal;
  }

  await persistCatalogCache();
}

function isNoActiveBlockError(errMsg) {
  const s = String(errMsg || '').trim();
  if (!s) return false;
  return /(no hay bloque activo|no hay un bloque abierto|no existe.*bloque.*abierto|id_bloque)/i.test(s);
}

function getBlockedQueueItems() {
  return state.txQueue.filter((t) => t && (t.noBlockError || isNoActiveBlockError(t.lastError)));
}

function renderQueueErrorBanner() {
  const bar = document.getElementById('queue-error-bar');
  const txtEl = document.getElementById('queue-error-text');
  const discardBtn = document.getElementById('btn-queue-err-discard');
  if (!bar || !txtEl || !discardBtn) return;

  if (!state.session) {
    bar.classList.add('hidden');
    return;
  }

  const blocked = getBlockedQueueItems();
  if (blocked.length === 0) {
    bar.classList.add('hidden');
    discardBtn.removeAttribute('data-tx-id');
    return;
  }

  const first = blocked[0];
  const txId = String(first.client_tx_id || first.uuid || '').trim();
  const extraMeta = blocked.length > 1
    ? ` (${blocked.length} pendientes · primero: cód. ${first.codigo}, +${formatQty(first.cantidad)})`
    : ` (cód. ${first.codigo} · +${formatQty(first.cantidad)})`;

  txtEl.textContent = NO_ACTIVE_BLOCK_USER_MSG + extraMeta;
  discardBtn.setAttribute('data-tx-id', txId);
  bar.classList.remove('hidden');
}

function promptDiscardQueueTx(txIdRaw) {
  const targetId = String(txIdRaw || '').trim();
  if (!targetId) return;

  const tx = state.txQueue.find((q) => String(q.client_tx_id || q.uuid || '').trim() === targetId);
  if (!tx) return;

  state.modalDescartarTxId = targetId;
  const catItem = state.catalogoMap.get(tx.codigo);
  const desc = catItem ? catItem.d : 'Artículo';
  const und = catItem ? catItem.u : '';
  const fechaTxt = formatFechaHoraHistorial(tx.fecha_hora, true);
  const summaryEl = document.getElementById('modal-descartar-summary');

  if (summaryEl) {
    summaryEl.innerHTML = `
      <div><strong>${escapeHtml(tx.codigo)} · ${escapeHtml(desc)}</strong></div>
      <div>Cantidad en cola: <strong class="tabular-nums">+${escapeHtml(formatQty(tx.cantidad))}${und ? ' ' + escapeHtml(und) : ''}</strong> · Zona: <strong>${escapeHtml(tx.zona || tx.ubicacion || 'Sin zona')}</strong></div>
      <div>Capturado: <strong class="tabular-nums">${escapeHtml(fechaTxt)}</strong></div>
      <div class="truncate" style="color:var(--text-muted);font-size:10px;">ID cola: <span class="tabular-nums">${escapeHtml(targetId)}</span></div>`;
  }

  openModal('modal-descartar-cola');
  requestAnimationFrame(() => {
    const btn = document.getElementById('btn-confirm-descartar-cola');
    if (btn) btn.focus();
  });
}

function confirmDiscardQueueTx() {
  const targetId = String(state.modalDescartarTxId || '').trim();
  state.modalDescartarTxId = null;
  closeModal('modal-descartar-cola');
  if (!targetId) return;

  const removedTx = state.txQueue.find((q) => String(q.client_tx_id || q.uuid || '').trim() === targetId);
  if (!removedTx) return;

  state.txQueue = state.txQueue.filter((q) => String(q.client_tx_id || q.uuid || '').trim() !== targetId);
  const remainingErr = state.txQueue.find((t) => t && t.lastError);
  state.txFailed = Boolean(remainingErr);
  state.lastTxError = remainingErr ? remainingErr.lastError : '';

  if (state.lastSavedForUndo && state.lastSavedForUndo.uuid === targetId) {
    hideToast();
    state.lastSavedForUndo = null;
  }

  saveTxQueue();
  invalidateLogCacheForCode(removedTx.codigo, false);

  if (state.pinned && state.pinned.item.c === removedTx.codigo) {
    renderPinnedHistory();
  }
  renderTable({ preserveScroll: true });

  playBeep('stop');
  vibrate(25);
  showToast(`✓ Registro descartado de la cola (${removedTx.codigo}).`);

  if (state.txQueue.length > 0 && navigator.onLine) {
    processTxQueue(false);
  }
}

/**
 * Persiste por separado el acumulado confirmado del bloque en su propia clave ligera
 * para no reescribir catalogo_cache en cada fetchResumenBloque() o processTxQueue().
 */
async function persistAcumuladoCache() {
  if (!state.session) return;
  await idbSet('acumulado_cache', {
    pin: state.session.pin,
    almacen: state.session.almacen,
    id_bloque: state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '',
    acumulado_map: state.acumuladoMap,
    ultimos: state.ultimosBloque,
    updatedAt: Date.now()
  });
}

function resolveCachedAcumuladoMap(cachedAcum, cachedCatalog, sessionObj) {
  if (
    cachedAcum &&
    cachedAcum.acumulado_map &&
    typeof cachedAcum.acumulado_map === 'object' &&
    (!sessionObj || !cachedAcum.almacen || cachedAcum.almacen === sessionObj.almacen)
  ) {
    return normalizeServerMap(cachedAcum.acumulado_map);
  }
  return normalizeServerMap(
    (cachedCatalog && (cachedCatalog.acumulado_map || cachedCatalog.acumulado_tienda)) || {}
  );
}

function resolveCachedUltimos(cachedAcum, sessionObj) {
  if (
    cachedAcum &&
    Array.isArray(cachedAcum.ultimos) &&
    (!sessionObj || !cachedAcum.almacen || cachedAcum.almacen === sessionObj.almacen)
  ) {
    return cachedAcum.ultimos;
  }
  return [];
}

function prependConfirmedUltimoLocal(entry) {
  if (!entry || !entry.codigo) return;
  const key = String(entry.client_tx_id || entry.uuid || '').trim();
  const filtered = state.ultimosBloque.filter((u) => {
    const uKey = String(u.client_tx_id || u.uuid || '').trim();
    if (key && uKey && uKey === key) return false;
    if (entry.uuid && u.uuid && String(u.uuid).trim() === String(entry.uuid).trim()) return false;
    return true;
  });
  state.ultimosBloque = [entry, ...filtered].slice(0, 5);
}

async function loadAuxOfflineQueues() {
  const [fotos, sincod] = await Promise.all([
    idbGet('offline_fotos'),
    idbGet('offline_sincodigo')
  ]);
  state.offlineFotos = Array.isArray(fotos) ? fotos : [];
  state.offlineSinCodigo = Array.isArray(sincod) ? sincod : [];
}

async function persistAuxOfflineQueues() {
  await idbSet('offline_fotos', state.offlineFotos);
  await idbSet('offline_sincodigo', state.offlineSinCodigo);
  updateSyncStatusUI();
}

function normalizeServerMap(rawMap) {
  const map = {};
  if (!rawMap || typeof rawMap !== 'object') return map;
  Object.keys(rawMap).forEach((cod) => {
    const entry = rawMap[cod];
    if (!entry || typeof entry !== 'object') return;
    const tVal = entry.t !== undefined ? Number(entry.t) : (entry.total !== undefined ? Number(entry.total) : NaN);
    if (isNaN(tVal)) return;
    let nVal = entry.n !== undefined ? Number(entry.n) : (entry.tomas !== undefined ? Number(entry.tomas) : NaN);
    if (isNaN(nVal) || nVal <= 0) {
      nVal = Array.isArray(entry.ubicaciones) && entry.ubicaciones.length > 0 ? entry.ubicaciones.length : 1;
    }
    const zonaVal = entry.z !== undefined
      ? String(entry.z || '')
      : (Array.isArray(entry.ubicaciones) ? entry.ubicaciones.join(', ') : '');
    const tsVal = entry.ts !== undefined ? String(entry.ts || '').trim() : '';
    const normEntry = {
      t: roundNum(tVal, 4),
      n: Math.max(1, Math.round(nVal)),
      u: String(entry.u || '').trim(),
      z: zonaVal,
      ts: tsVal,
      tsMs: parsePeruTimestampMs(tsVal)
    };
    if (entry.usr && typeof entry.usr === 'object') {
      const usrMap = {};
      Object.keys(entry.usr).forEach((k) => {
        const key = String(k || '').trim();
        const v = Number(entry.usr[k]);
        if (key && Number.isFinite(v)) usrMap[key] = roundNum(v, 4);
      });
      normEntry.usr = usrMap;
    }
    if (entry.dev && typeof entry.dev === 'object') {
      const devMap = {};
      Object.keys(entry.dev).forEach((k) => {
        const key = String(k || '').trim();
        const v = Number(entry.dev[k]);
        if (key && Number.isFinite(v)) devMap[key] = roundNum(v, 4);
      });
      normEntry.dev = devMap;
    }
    map[cod] = normEntry;
  });
  return map;
}

function updateQueueInlineBadge() {
  const pill = document.getElementById('btn-queue-pill');
  if (!pill) return;

  const conteosEnCola = state.txQueue.length;
  const auxEnCola = state.offlineFotos.length + state.offlineSinCodigo.length;
  const totalCola = conteosEnCola + auxEnCola;

  if (totalCola <= 0) {
    pill.classList.add('hidden');
    pill.classList.remove('has-error');
    return;
  }

  const hasErr = Boolean(state.txFailed || state.lastTxError);
  const icon = hasErr ? '⚠' : '⏳';
  pill.textContent = `${icon} ${totalCola} en cola`;
  pill.classList.toggle('has-error', hasErr);
  pill.classList.remove('hidden');
}

function updateSyncStatusUI() {
  const elText = document.getElementById('sync-status-text');
  const elBtn = document.getElementById('btn-sync-status');
  updateQueueInlineBadge();
  renderQueueErrorBanner();
  if (!elText || !elBtn) return;

  const pendingTotal = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
  elBtn.classList.remove('sync-pill--syncing', 'sync-pill--pending', 'sync-pill--error');

  if (state.isSyncingTx && pendingTotal > 0) {
    elText.textContent = `⏳ ${pendingTotal} subiendo`;
    elBtn.classList.add('sync-pill--syncing');
    elBtn.title = 'Enviando registros en cola al servidor...';
    return;
  }

  if (pendingTotal > 0) {
    if (!state.isOnline) {
      elText.textContent = `🟠 ${pendingTotal} en cola`;
      elBtn.classList.add('sync-pill--pending');
      elBtn.title = 'Sin señal. Guardados en dispositivo; se enviarán al reconectar.';
    } else if (state.txFailed || state.lastTxError) {
      elText.textContent = `⚠ ${pendingTotal} en cola`;
      elBtn.classList.add('sync-pill--error');
      elBtn.title = state.lastTxError || 'Toca para ver el error y reintentar';
    } else {
      elText.textContent = `⏳ ${pendingTotal} en cola`;
      elBtn.classList.add('sync-pill--pending');
      elBtn.title = 'Toca para sincronizar ahora';
    }
    return;
  }

  if (!state.isOnline) {
    elText.textContent = '🟠 Offline';
    elBtn.classList.add('sync-pill--pending');
    elBtn.title = 'Sin conexión a internet';
    return;
  }

  elText.textContent = '🟢 Al día';
  elBtn.title = 'Todo sincronizado con Google Sheets';
}

async function processTxQueue(manualRetry = false) {
  if (!state.session) {
    updateSyncStatusUI();
    return { sentCount: 0, remainingCount: 0, hadError: false, errorMsg: '' };
  }
  if (state.isSyncingTx && state.txQueuePromise) {
    return state.txQueuePromise;
  }
  if (!navigator.onLine) {
    if (manualRetry) showToast('Sin señal para sincronizar ahora.');
    updateSyncStatusUI();
    const rem = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
    return { sentCount: 0, remainingCount: rem, hadError: rem > 0, errorMsg: 'Sin señal' };
  }

  state.txQueue = deduplicateTxQueue(state.txQueue);
  const totalPending = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
  if (totalPending === 0) {
    state.txFailed = false;
    state.lastTxError = '';
    updateSyncStatusUI();
    return { sentCount: 0, remainingCount: 0, hadError: false, errorMsg: '' };
  }

  state.isSyncingTx = true;
  updateSyncStatusUI();

  let hadError = false;
  let errorMsg = '';
  let sentCount = 0;
  let acumuladoChanged = false;
  let catalogPhotoChanged = false;

  const runner = (async () => {
    try {
      // 1. Enviar conteos pendientes a registrar_conteo (idempotente por client_tx_id).
      //    { ok: true, duplicado_evitado: true } se trata como éxito y elimina ese client_tx_id.
      const snapshotIds = state.txQueue.map((t) => String(t.client_tx_id || t.uuid));
      for (let s = 0; s < snapshotIds.length && navigator.onLine; s++) {
        const targetId = snapshotIds[s];
        const tx = state.txQueue.find((q) => String(q.client_tx_id || q.uuid) === targetId);
        if (!tx) continue;

        try {
          const payloadTx = {
            uuid: tx.uuid,
            client_tx_id: tx.client_tx_id || tx.uuid,
            id_bloque: tx.id_bloque || (state.session.bloque_activo ? state.session.bloque_activo.id_bloque : ''),
            almacen: tx.almacen || state.session.almacen,
            codigo: tx.codigo,
            ubicacion: tx.ubicacion || tx.zona || '',
            zona: tx.zona || tx.ubicacion || '',
            audio_texto: tx.audio_texto || '',
            formula: tx.formula || tx.calculo || '',
            calculo: tx.calculo || tx.formula || '',
            cantidad: tx.cantidad,
            condicion: tx.condicion || 'BUENO',
            ronda: tx.ronda || 1,
            nota: tx.nota || '',
            ...(tx.precio !== undefined && Number(tx.precio) > 0
              ? { precio: roundNum(Number(tx.precio), 2), almacen_precio: tx.almacen_precio || '' }
              : {}),
            fecha_hora: tx.fecha_hora || nowPeruString(),
            device_id: tx.device_id || state.deviceId,
            device_alias: tx.device_alias || state.deviceAlias || state.deviceId,
            device_info: tx.device_info || state.deviceInfo || ''
          };

          const res = await callGasApi('registrar_conteo', payloadTx);

          if (res && res.id_bloque && state.session && !state.session.bloque_activo) {
            state.session.bloque_activo = { id_bloque: res.id_bloque, estado: 'ABIERTO' };
            localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(state.session));
            renderHeader();
          }

          // Éxito confirmado (incluye { ok: true, duplicado_evitado: true }): remover por client_tx_id
          if (res && res.ok !== false) {
            state.txQueue = state.txQueue.filter((q) => String(q.client_tx_id || q.uuid) !== targetId);
            saveTxQueue();
            sentCount++;
            prependConfirmedUltimoLocal({
              uuid: String(res.uuid || payloadTx.uuid || '').trim(),
              client_tx_id: String(payloadTx.client_tx_id || payloadTx.uuid || '').trim(),
              fecha_hora: res.fecha_hora || payloadTx.fecha_hora,
              codigo: payloadTx.codigo,
              cantidad: payloadTx.cantidad,
              formula: payloadTx.formula || '',
              condicion: payloadTx.condicion || 'BUENO',
              zona: payloadTx.zona || '',
              nota: payloadTx.nota || '',
              usuario: state.session.usuario || '',
              device_alias: payloadTx.device_alias || '',
              device_id: payloadTx.device_id || ''
            });
            acumuladoChanged = true;
          }

          const totalSrv = res.total !== undefined ? Number(res.total) : Number(res.acumulado);
          const stillPendingForCode = state.txQueue.some((other) => other.codigo === tx.codigo);
          let tomasReal = 1;

          if (Number.isFinite(totalSrv)) {
            const prevServer = state.acumuladoMap[tx.codigo];
            const tomasSrv = Number(res.tomas);
            tomasReal = (Number.isFinite(tomasSrv) && tomasSrv > 0)
              ? Math.round(tomasSrv)
              : (prevServer ? prevServer.n : 1);
            const candidateTs = String(res.fecha_hora || payloadTx.fecha_hora || '').trim();
            const candidateMs = parsePeruTimestampMs(candidateTs);
            const prevMs = prevServer ? (prevServer.tsMs || parsePeruTimestampMs(prevServer.ts)) : 0;
            const bestTs = candidateMs >= prevMs ? (candidateTs || (prevServer ? prevServer.ts : '')) : (prevServer ? prevServer.ts : '');
            state.acumuladoMap[tx.codigo] = {
              t: roundNum(totalSrv, 4),
              n: tomasReal,
              u: state.session.usuario,
              z: payloadTx.zona || '',
              ts: bestTs,
              tsMs: Math.max(candidateMs, prevMs)
            };
            acumuladoChanged = true;
          } else if (!stillPendingForCode) {
            await fetchResumenBloque(true);
          }

          // Actualizar o invalidar state.logCache de ese código tras confirmar en servidor
          applyConfirmedTxToLogCache(payloadTx, res, totalSrv, tomasReal);

          if (state.pinned && state.pinned.item.c === tx.codigo) {
            const updatedEntry = getLogCacheEntry(tx.codigo);
            if (updatedEntry && updatedEntry.data) {
              state.pinned.logData = updatedEntry.data;
              state.pinned.logLoading = false;
              renderPinnedHistory();
            } else {
              renderPinnedHistory();
              fetchLogProducto(tx.codigo, 'pinned', { force: true });
            }
          }
        } catch (err) {
          hadError = true;
          const rawErrMsg = err && err.message ? err.message : String(err);
          const isNoBlock = isNoActiveBlockError(rawErrMsg);
          errorMsg = isNoBlock ? NO_ACTIVE_BLOCK_USER_MSG : rawErrMsg;
          tx.lastError = errorMsg;
          tx.noBlockError = isNoBlock;
          state.txFailed = true;
          state.lastTxError = errorMsg;
          saveTxQueue();
          if (state.pinned && state.pinned.item.c === tx.codigo) {
            renderPinnedHistory();
          }
          break;
        }
      }

      if (acumuladoChanged || hadError) {
        renderTable({ preserveScroll: true });
      }

      if (!hadError) {
        state.txFailed = false;
        state.lastTxError = '';
      }

      // 2. Enviar fotos pendientes
      if (state.offlineFotos.length > 0 && navigator.onLine) {
        const remFotos = [];
        for (const fItem of state.offlineFotos) {
          try {
            const res = await callGasApi('subir_foto', fItem);
            const item = state.catalogoMap.get(fItem.codigo);
            if (item && res.url_foto) {
              item.ft = 1;
              item.uf = res.url_foto;
              catalogPhotoChanged = true;
            }
            sentCount++;
          } catch (err) {
            hadError = true;
            if (!errorMsg) errorMsg = 'Foto: ' + (err && err.message ? err.message : String(err));
            remFotos.push(fItem);
          }
        }
        state.offlineFotos = remFotos;
        await persistAuxOfflineQueues();
      }

      // 3. Enviar artículos sin código pendientes
      if (state.offlineSinCodigo.length > 0 && navigator.onLine) {
        const remSC = [];
        for (const sc of state.offlineSinCodigo) {
          try {
            await callGasApi('registrar_sin_codigo', sc);
            sentCount++;
          } catch (err) {
            hadError = true;
            if (!errorMsg) errorMsg = 'Sin código: ' + (err && err.message ? err.message : String(err));
            remSC.push(sc);
          }
        }
        state.offlineSinCodigo = remSC;
        await persistAuxOfflineQueues();
      }

      if (acumuladoChanged) {
        await persistAcumuladoCache();
      }
      if (catalogPhotoChanged) {
        await persistCatalogCache();
      }

      const remainingCount = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
      if (hadError && errorMsg) {
        showToast('⚠ Error al subir: ' + errorMsg);
      } else if (manualRetry) {
        showToast('✓ Cola sincronizada.');
      }

      return { sentCount, remainingCount, hadError, errorMsg };
    } finally {
      state.isSyncingTx = false;
      state.txQueuePromise = null;
      updateSyncStatusUI();
    }
  })();

  state.txQueuePromise = runner;
  return runner;
}

/**
 * Botón ↻ Sincronizar (v12): ejecuta en estricto orden sin cerrar sesión ni pedir PIN:
 * 1. Forzar subida primero (await processTxQueue hasta terminar, mostrando si algo queda pendiente/fallido).
 * 2. Refrescar desde Sheet: sync_catalogo (nuevos productos, precios, fotos, saldos) + resumen_bloque.
 * 3. Limpiar caché local de historial (state.logCache) y recargar producto abierto si aplica.
 * 4. Re-renderizar la pestaña actual conservando búsqueda y selección + feedback visible con hora.
 */
async function syncFullWithSheet() {
  if (!state.session || state.isFullSyncing) return;

  const btn = document.getElementById('btn-refresh-avance');
  const labelEl = document.getElementById('sync-refresh-label');
  const syncStatusText = document.getElementById('sync-status-text');

  if (!navigator.onLine) {
    const pendCount = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
    showToast(`🟠 Sin conexión. ${pendCount > 0 ? pendCount + ' pendientes siguen en cola local.' : 'Intenta al recuperar señal.'}`);
    return;
  }

  state.isFullSyncing = true;
  if (btn) btn.classList.add('is-syncing');
  if (btn) btn.disabled = true;

  const pinnedCodeBefore = state.pinned ? state.pinned.item.c : '';
  const searchBefore = document.getElementById('search-input') ? document.getElementById('search-input').value : state.searchQuery;
  let sentCount = 0;
  let remainingCount = 0;
  let uploadHadError = false;
  let uploadErrorMsg = '';

  try {
    // 1. Forzar subida primero
    const pendingBefore = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
    if (pendingBefore > 0 || state.isSyncingTx) {
      if (labelEl) labelEl.textContent = 'Guardando...';
      if (syncStatusText) syncStatusText.textContent = '⏳ Guardando...';
      showToast('Guardando en Sheet...');

      const upRes = await processTxQueue(false);
      sentCount = upRes ? (upRes.sentCount || 0) : 0;
      remainingCount = upRes ? (upRes.remainingCount || 0) : (state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length);
      uploadHadError = Boolean(upRes && upRes.hadError);
      uploadErrorMsg = upRes && upRes.errorMsg ? upRes.errorMsg : '';
    }

    // 2. Refrescar catálogo (sync_catalogo) y conteos (resumen_bloque) desde Sheet
    if (labelEl) labelEl.textContent = 'Actualizando...';
    if (syncStatusText) syncStatusText.textContent = '↻ Actualizando...';
    showToast('Actualizando catálogo y conteos...');

    const syncRes = await callGasApi('sync_catalogo', {
      forzar: true,
      almacen: state.session.almacen
    });

    if (syncRes && syncRes.ok !== false && Array.isArray(syncRes.catalogo)) {
      if (syncRes.ver_stock !== undefined) state.session.ver_stock = syncRes.ver_stock === true;
      if (syncRes.editar_precio !== undefined) state.session.editar_precio = syncRes.editar_precio !== false;
      if (syncRes.bloque_activo !== undefined) state.session.bloque_activo = syncRes.bloque_activo || null;
      localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(state.session));

      state.familias = Array.isArray(syncRes.familias) ? syncRes.familias : state.familias;
      if (Array.isArray(syncRes.cola_reconteo)) {
        // Preservar ubicaciones_ronda1 existentes si ya se conocían en sesión
        const prevUbicsMap = new Map();
        state.colaReconteo.forEach((r) => {
          if (r && r.codigo) prevUbicsMap.set(r.codigo, r.ubicaciones_ronda1 || []);
        });
        state.colaReconteo = syncRes.cola_reconteo.map((r) => ({
          codigo: r.codigo,
          ubicaciones_ronda1: (Array.isArray(r.ubicaciones_ronda1) && r.ubicaciones_ronda1.length > 0)
            ? r.ubicaciones_ronda1
            : (prevUbicsMap.get(r.codigo) || [])
        }));
      }

      indexCatalog(syncRes.catalogo);
      await persistCatalogCache();
      renderHeader();
      renderFamiliasSelect();
      renderReconteoTabBadge();
    }

    await fetchResumenBloque(true);

    // 3. Limpiar caché local de historial y recargar producto abierto conservando búsqueda y selección
    state.logCache.clear();
    state.logRequestSeq++;
    state.modalLogRequestSeq++;

    if (pinnedCodeBefore && state.pinned && state.pinned.item.c === pinnedCodeBefore) {
      const refreshedItem = state.catalogoMap.get(pinnedCodeBefore);
      if (refreshedItem) {
        state.pinned.item = refreshedItem;
        renderPinnedPanel({ syncInputVal: false, focusOnSelect: false });
      }
      fetchLogProducto(pinnedCodeBefore, 'pinned', { force: true });
    }

    const searchInputEl = document.getElementById('search-input');
    if (searchInputEl && searchInputEl.value !== searchBefore) {
      searchInputEl.value = searchBefore;
    }

    if (state.activeTab === 'reconteo') {
      renderReconteoList();
      renderFilterChips();
    } else {
      renderTable({ preserveScroll: true });
    }

    // 4. Feedback visible final con hora HH:MM:SS
    const horaTxt = nowPeruString().substring(11, 19);
    const pendNow = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
    if (pendNow > 0 || uploadHadError) {
      const errDetail = uploadErrorMsg ? ` (${uploadErrorMsg})` : '';
      showToast(`⚠ Sincronizado (${horaTxt}) · ${sentCount} enviados · ${pendNow} pendientes en cola${errDetail}`);
    } else {
      showToast(`✓ Sincronizado con Sheet (${horaTxt}) · ${sentCount} enviados`);
    }
  } catch (err) {
    const errTxt = (err && err.message) ? err.message : String(err);
    showToast('⚠ Error al sincronizar: ' + errTxt);
  } finally {
    state.isFullSyncing = false;
    if (btn) {
      btn.classList.remove('is-syncing');
      btn.disabled = false;
    }
    if (labelEl) labelEl.textContent = 'Sincronizar';
    updateSyncStatusUI();
  }
}

/**
 * Sincronización liviana de avance del bloque (action: "resumen_bloque").
 * Guarda solo acumulado_cache sin reescribir los ~1,700 ítems de catalogo_cache.
 */
async function fetchResumenBloque(silent = true) {
  if (!state.session || !navigator.onLine) return;
  const idBloque = state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '';
  if (!idBloque) return;

  try {
    const res = await callGasApi('resumen_bloque', { id_bloque: idBloque });
    if (res && res.resumen && typeof res.resumen === 'object') {
      state.acumuladoMap = normalizeServerMap(res.resumen);
      // res.actores se ignora intencionalmente (selector retirado en v21; se usa res.resumen[cod].dev)
      if (Array.isArray(res.ultimos)) {
        state.ultimosBloque = res.ultimos;
      }
      await persistAcumuladoCache();
      // Si el producto abierto en el panel/modal cambió en resumen_bloque (ej. toma de otro compañero), revalidar silenciosamente
      if (state.pinned) {
        const pinnedCod = state.pinned.item.c;
        const cachedPinned = getLogCacheEntry(pinnedCod);
        if (cachedPinned && shouldRevalidateLogCache(pinnedCod, cachedPinned)) {
          fetchLogProducto(pinnedCod, 'pinned', { force: true });
        }
      }
      if (state.activeTab === 'conteo') {
        renderTable();
      } else {
        renderFilterChips();
      }
      if (!silent) {
        const entries = Object.values(state.acumuladoMap);
        const totalTomas = entries.reduce((acc, e) => acc + (Number(e.n) || 0), 0);
        const pendTxt = state.txQueue.length > 0 ? ` · ${state.txQueue.length} en cola` : '';
        showToast(`✓ Sheet: ${entries.length} ítems (${totalTomas} tomas)${pendTxt}`);
      }
    }
  } catch (err) {
    if (!silent) showToast('No se pudo refrescar avance: ' + err.message);
  }
}

function isUserTypingSearch() {
  const searchEl = document.getElementById('search-input');
  if (!searchEl) return false;
  if (state.searchDebounceTimer !== null) return true;
  if (document.activeElement === searchEl && (Date.now() - state.lastSearchInputAt < 4000)) return true;
  return (Date.now() - state.lastSearchInputAt) < 1800;
}

function startResumenPolling() {
  if (state.resumenTimer) clearInterval(state.resumenTimer);
  state.resumenTimer = setInterval(async () => {
    if (!state.session || !navigator.onLine) return;
    // Saltar si la pestaña no está visible, no está en vista 'conteo', o está escribiendo en #search-input
    if (document.visibilityState !== 'visible') return;
    if (state.activeTab !== 'conteo') return;
    if (isUserTypingSearch()) return;

    if (state.txQueue.length > 0) await processTxQueue(false);
    await fetchResumenBloque(true);
  }, CONFIG.RESUMEN_INTERVAL_MS);
}

/* ============================================================================
 * 7. HISTORIAL COLABORATIVO POR PRODUCTO (log_producto — Caché SWR + requestSeq)
 * ============================================================================ */

function getLogCacheKey(codigo) {
  if (!state.session || !codigo) return '';
  const idBloque = state.session.bloque_activo
    ? String(state.session.bloque_activo.id_bloque || '').trim()
    : '';
  const almacen = String(state.session.almacen || '').trim().toUpperCase();
  return `${idBloque}|${almacen}|${String(codigo).trim()}`;
}

function getLogCacheEntry(codigo) {
  const key = getLogCacheKey(codigo);
  return key ? (state.logCache.get(key) || null) : null;
}

function setLogCacheEntry(codigo, logData, customFetchedAt = Date.now(), expectedKey = '') {
  const key = expectedKey || getLogCacheKey(codigo);
  if (!key || !logData || typeof logData !== 'object') return;
  state.logCache.set(key, {
    data: logData,
    fetchedAt: customFetchedAt,
    t: roundNum(Number(logData.total) || 0, 4),
    n: Number(logData.tomas) || 0
  });
}

function invalidateLogCacheForCode(codigo, deleteCompletely = false) {
  const key = getLogCacheKey(codigo);
  if (!key) return;
  if (deleteCompletely) {
    state.logCache.delete(key);
    return;
  }
  const existing = state.logCache.get(key);
  if (existing) {
    existing.fetchedAt = 0;
  }
}

function shouldRevalidateLogCache(codigo, cached) {
  if (!cached || !cached.data) return true;
  const ageMs = Date.now() - (Number(cached.fetchedAt) || 0);
  if (ageMs > CONFIG.LOG_SWR_MS) return true;

  const srv = state.acumuladoMap[codigo];
  const srvT = srv ? roundNum(Number(srv.t) || 0, 4) : 0;
  const srvN = srv ? (Number(srv.n) || 0) : 0;
  const cachedT = roundNum(Number(cached.data.total) || 0, 4);
  const cachedN = Number(cached.data.tomas) || 0;

  return srvT !== cachedT || srvN !== cachedN;
}

function applyConfirmedTxToLogCache(payloadTx, res, totalSrv, tomasReal) {
  if (!payloadTx || !payloadTx.codigo) return;
  const cod = payloadTx.codigo;
  if ((Number(payloadTx.ronda) || 1) >= 2 || (res && res.duplicado_evitado) || !Number.isFinite(totalSrv)) {
    invalidateLogCacheForCode(cod, true);
    return;
  }

  const totalSrvRound = roundNum(totalSrv, 4);
  const qtyRound = roundNum(Number(payloadTx.cantidad) || 0, 4);
  const txIdStr = String(payloadTx.client_tx_id || payloadTx.uuid || '').trim();
  const uuidStr = String((res && res.uuid) || payloadTx.uuid || '').trim();

  const buildItemObj = (expectedTomas) => ({
    uuid: uuidStr,
    fecha_hora: (res && res.fecha_hora) || payloadTx.fecha_hora || nowPeruString(),
    usuario: state.session ? (state.session.usuario || '') : '',
    almacen: payloadTx.almacen || (state.session ? state.session.almacen : ''),
    cantidad: qtyRound,
    calculo: payloadTx.formula || '',
    formula: payloadTx.formula || '',
    zona: payloadTx.zona || '',
    condicion: payloadTx.condicion || 'BUENO',
    tipo: (res && res.tipo) || (expectedTomas > 1 ? 'ADICIONAL' : 'BASE'),
    ronda: Number(payloadTx.ronda) || 1,
    device_alias: payloadTx.device_alias || '',
    device_id: payloadTx.device_id || '',
    device_info: payloadTx.device_info || '',
    client_tx_id: txIdStr,
    nota: payloadTx.nota || '',
    foto_url: ''
  });

  const cached = getLogCacheEntry(cod);
  if (cached && cached.data && Array.isArray(cached.data.items)) {
    const filteredPrev = cached.data.items.filter((it) => {
      const itUid = String(it.uuid || '').trim();
      const itTx = String(it.client_tx_id || '').trim();
      if (uuidStr && itUid && itUid === uuidStr) return false;
      if (txIdStr && itTx && itTx === txIdStr) return false;
      return true;
    });
    const prevSum = filteredPrev.reduce((acc, it) => roundNum(acc + (Number(it.cantidad) || 0), 4), 0);
    const expectedT = roundNum(prevSum + qtyRound, 4);
    const expectedN = filteredPrev.length + 1;

    if (expectedT === totalSrvRound && expectedN === tomasReal) {
      const nextData = {
        ...cached.data,
        total: expectedT,
        tomas: expectedN,
        items: [buildItemObj(expectedN), ...filteredPrev]
      };
      setLogCacheEntry(cod, nextData, Date.now());
    } else {
      invalidateLogCacheForCode(cod, true);
    }
    return;
  }

  // Si es la primera toma absoluta del producto en el bloque, pre-poblar caché para apertura en 0ms
  if (!cached && tomasReal === 1 && qtyRound === totalSrvRound) {
    const idBloque = state.session && state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '';
    setLogCacheEntry(cod, {
      ok: true,
      id_bloque: idBloque,
      codigo: cod,
      total: totalSrvRound,
      tomas: 1,
      items: [buildItemObj(1)]
    }, Date.now());
  }
}

function removeAnnulledUuidFromLogCache(codigo, uuid) {
  if (!codigo || !uuid) return;
  const uidClean = String(uuid).trim();
  const cached = getLogCacheEntry(codigo);
  if (cached && cached.data && Array.isArray(cached.data.items)) {
    const remaining = cached.data.items.filter((x) => String(x.uuid || '').trim() !== uidClean);
    const newTotal = remaining.reduce((acc, x) => roundNum(acc + (Number(x.cantidad) || 0), 4), 0);
    const updatedData = {
      ...cached.data,
      items: remaining,
      total: newTotal,
      tomas: remaining.length
    };
    // fetchedAt = 0 permite pintar la lista corregida al instante y revalidar en segundo plano
    setLogCacheEntry(codigo, updatedData, 0);

    if (remaining.length > 0) {
      const top = remaining[0];
      const topTs = String(top.fecha_hora || '').trim();
      state.acumuladoMap[codigo] = {
        t: newTotal,
        n: remaining.length,
        u: String(top.usuario || '').trim(),
        z: String(top.zona || '').trim(),
        ts: topTs,
        tsMs: parsePeruTimestampMs(topTs)
      };
    } else {
      delete state.acumuladoMap[codigo];
    }
  } else {
    invalidateLogCacheForCode(codigo, true);
  }
}

function syncAcumuladoFromLogResponse(codigo, res) {
  if (!codigo || !res || typeof res !== 'object') return;
  const resT = roundNum(Number(res.total) || 0, 4);
  const resN = Number(res.tomas) || 0;
  const prev = state.acumuladoMap[codigo];
  const prevT = prev ? roundNum(Number(prev.t) || 0, 4) : 0;
  const prevN = prev ? (Number(prev.n) || 0) : 0;

  if (resN > 0) {
    const top = Array.isArray(res.items) && res.items[0] ? res.items[0] : null;
    const tsStr = top && top.fecha_hora ? String(top.fecha_hora).trim() : (prev ? prev.ts : '');
    state.acumuladoMap[codigo] = {
      t: resT,
      n: resN,
      u: top && top.usuario ? String(top.usuario).trim() : (prev ? prev.u : ''),
      z: top && top.zona ? String(top.zona).trim() : (prev ? prev.z : ''),
      ts: tsStr,
      tsMs: parsePeruTimestampMs(tsStr)
    };
  } else if (prev) {
    delete state.acumuladoMap[codigo];
  }

  if (prevT !== resT || prevN !== resN) {
    if (state.activeTab === 'conteo') renderTable({ preserveScroll: true });
    else renderFilterChips();
    persistAcumuladoCache();
  }
}

async function fetchLogProducto(codigo, target = 'pinned', options = {}) {
  if (!state.session || !codigo) return;
  const { force = false } = options;

  const reqCacheKey = getLogCacheKey(codigo);
  const cached = reqCacheKey ? state.logCache.get(reqCacheKey) : null;
  const hasCachedData = Boolean(cached && cached.data);

  if (target === 'modal') {
    const item = state.catalogoMap.get(codigo);
    state.modalLogCodigo = codigo;
    document.getElementById('modal-log-title').textContent = item ? `${item.c} · ${item.d}` : codigo;
    if (hasCachedData) {
      renderLogModalContent(cached.data);
    } else {
      document.getElementById('modal-log-subtitle').textContent = 'Cargando tomas...';
      document.getElementById('modal-log-body').innerHTML = '<div class="history-empty">Consultando servidor...</div>';
    }
    openModal('modal-log-producto');
  } else if (state.pinned && state.pinned.item.c === codigo) {
    if (hasCachedData) {
      state.pinned.logData = cached.data;
      state.pinned.logLoading = false;
      renderPinnedHistory();
    } else if (!state.pinned.logData) {
      state.pinned.logLoading = true;
      renderPinnedHistory();
    }
  }

  // Stale-While-Revalidate: si ya está en caché, <= 25s y t/n coinciden con resumen_bloque, no consultar red
  if (hasCachedData && !force && !shouldRevalidateLogCache(codigo, cached)) {
    return;
  }

  if (!navigator.onLine) {
    if (target === 'pinned' && state.pinned && state.pinned.item.c === codigo) {
      state.pinned.logLoading = false;
      renderPinnedHistory();
    } else if (target === 'modal' && !hasCachedData) {
      const local = state.acumuladoMap[codigo];
      document.getElementById('modal-log-subtitle').textContent = local
        ? `Confirmado local: ${formatQty(local.t)} (${local.n} ${local.n === 1 ? 'toma' : 'tomas'})`
        : 'Sin conexión';
      renderLogModalContent({ tomas: 0, total: 0, items: [] });
    }
    return;
  }

  const reqSeq = target === 'modal'
    ? (++state.modalLogRequestSeq)
    : (++state.logRequestSeq);

  try {
    const idBloque = state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '';
    const res = await callGasApi('log_producto', { codigo, id_bloque: idBloque });

    if (reqCacheKey && reqCacheKey === getLogCacheKey(codigo)) {
      setLogCacheEntry(codigo, res, Date.now(), reqCacheKey);
      syncAcumuladoFromLogResponse(codigo, res);
    }

    // Descartar respuestas lentas de productos anteriores al desplazarse rápido con ArrowDown / ArrowUp
    if (target === 'pinned') {
      if (reqSeq !== state.logRequestSeq || !state.pinned || state.pinned.item.c !== codigo) return;
      state.pinned.logLoading = false;
      state.pinned.logData = res;
      renderPinnedHistory();
    } else if (target === 'modal') {
      if (reqSeq !== state.modalLogRequestSeq || state.modalLogCodigo !== codigo) return;
      renderLogModalContent(res);
    }
  } catch (err) {
    if (target === 'pinned') {
      if (reqSeq !== state.logRequestSeq || !state.pinned || state.pinned.item.c !== codigo) return;
      state.pinned.logLoading = false;
      renderPinnedHistory();
    } else if (target === 'modal') {
      if (reqSeq !== state.modalLogRequestSeq || state.modalLogCodigo !== codigo) return;
      if (!hasCachedData) {
        document.getElementById('modal-log-subtitle').textContent = 'Error al consultar';
        document.getElementById('modal-log-body').innerHTML = `<div class="history-empty" style="color:var(--danger-text);">${escapeHtml(err.message)}</div>`;
      }
    }
  }
}

/**
 * Verifica si el usuario actual puede editar/corregir una fila del historial de tomas:
 * - Pendiente en cola local (inv_ia_tx_queue): siempre editable sin llamar al servidor.
 * - Confirmada en Sheet: SUPERVISOR sobre cualquier fila ACTIVO, u OPERADOR sobre filas propias
 *   cuando hay bloque ABIERTO activo. Filas de otro compañero quedan en solo lectura.
 */
function canUserEditHistoryItem(it, isPending = false) {
  if (!state.session || !it) return false;
  if (isPending) return true;
  const uid = String(it.uuid || '').trim();
  if (!uid) return false;
  if (state.session.rol === 'SUPERVISOR') return true;

  const bloque = state.session.bloque_activo;
  const bloqueAbierto = Boolean(
    bloque &&
    bloque.id_bloque &&
    String(bloque.estado || 'ABIERTO').trim().toUpperCase() === 'ABIERTO'
  );
  if (!bloqueAbierto) return false;

  const sessionUser = String(state.session.usuario || '').trim().toLowerCase();
  const rowUser = String(it.usuario || '').trim().toLowerCase();
  return Boolean(sessionUser && rowUser && sessionUser === rowUser);
}

/**
 * Calcula los totales y desglose por condición para la barra superior de "Historial de tomas".
 */
function buildHistoryTotalizerData(codigo, logData, pendingForCode, serverEntry) {
  let confirmedTotal = 0;
  let confirmedTomas = 0;

  if (logData && Array.isArray(logData.items)) {
    confirmedTotal = roundNum(Number(logData.total) || 0, 4);
    confirmedTomas = Number(logData.tomas) || 0;
  } else if (serverEntry && Number(serverEntry.n) > 0) {
    confirmedTotal = roundNum(Number(serverEntry.t) || 0, 4);
    confirmedTomas = Number(serverEntry.n) || 0;
  }

  const hasPending = Boolean(pendingForCode && pendingForCode.items && pendingForCode.items.length > 0);
  const pendingTotal = hasPending ? roundNum(Number(pendingForCode.t) || 0, 4) : 0;
  const pendingTomas = hasPending ? (Number(pendingForCode.n) || 0) : 0;
  const hasPendingReconteo = Boolean(hasPending && pendingForCode.hasReconteo);

  const totalGeneral = hasPendingReconteo
    ? pendingTotal
    : roundNum(confirmedTotal + pendingTotal, 4);
  const totalTomas = hasPendingReconteo
    ? pendingTomas
    : (confirmedTomas + pendingTomas);

  // Desglose por condición combinando tomas confirmadas activas + pendientes en cola
  const condTotals = {};
  if (!hasPendingReconteo && logData && Array.isArray(logData.items)) {
    logData.items.forEach((it) => {
      const c = String(it.condicion || 'BUENO').trim().toUpperCase();
      condTotals[c] = roundNum((condTotals[c] || 0) + (Number(it.cantidad) || 0), 4);
    });
  }
  if (hasPending) {
    pendingForCode.items.forEach((tx) => {
      const c = String(tx.condicion || 'BUENO').trim().toUpperCase();
      condTotals[c] = roundNum((condTotals[c] || 0) + (Number(tx.cantidad) || 0), 4);
    });
  }

  const condOrder = ['BUENO', 'DAÑADO', 'RETAZO', 'CUSTODIA'];
  const condPretty = {
    BUENO: 'Bueno',
    'DAÑADO': 'Dañado',
    DANADO: 'Dañado',
    RETAZO: 'Retazo',
    CUSTODIA: 'Custodia'
  };

  const allCondKeys = Array.from(new Set([...condOrder, ...Object.keys(condTotals)]));
  const activeCondEntries = [];
  allCondKeys.forEach((k) => {
    if (condTotals[k] !== undefined && condTotals[k] !== 0) {
      activeCondEntries.push(`${condPretty[k] || k}: ${formatQty(condTotals[k])}`);
    }
  });

  const condBreakdownText = activeCondEntries.length > 1 ? activeCondEntries.join(' · ') : '';

  const html = (totalTomas > 0 || hasPending)
    ? `
      <div class="history-tot-main">
        <span class="history-tot-item">Confirmado: <strong>${escapeHtml(formatQty(confirmedTotal))}</strong></span>
        ${hasPending ? `<span class="history-tot-pending">+ En cola: ${escapeHtml(formatQty(pendingTotal))}</span>` : ''}
        <span class="history-tot-item">${totalTomas === 1 ? '1 toma' : totalTomas + ' tomas'}</span>
        <span class="history-tot-grand">Total general: ${escapeHtml(formatQty(totalGeneral))}</span>
      </div>
      ${condBreakdownText ? `<div class="history-tot-conds">${escapeHtml(condBreakdownText)}</div>` : ''}`
    : '';

  return {
    confirmedTotal,
    confirmedTomas,
    hasPending,
    pendingTotal,
    pendingTomas,
    totalGeneral,
    totalTomas,
    condBreakdownText,
    html
  };
}

/**
 * Fila compacta del historial en 2 micro-líneas (evita truncar BUENO/DAÑADO en móvil)
 * + nota opcional en tono tenue debajo solo cuando exista + clic directo si es editable.
 */
function formatHistoryRowHtml(it, isPending = false, codigoContext = '') {
  const fechaLabel = formatFechaHoraHistorial(it.fecha_hora, false);
  const fechaFull = formatFechaHoraHistorial(it.fecha_hora, true);
  const user = String(it.usuario || (state.session ? state.session.usuario : 'Op')).trim();
  const aliasPart = it.device_alias ? ` [${it.device_alias}]` : '';
  const zonaPart = it.zona || it.ubicacion || 'Sin zona';
  const condPart = (it.condicion || 'BUENO').toUpperCase();
  const condCls = condPart === 'BUENO'
    ? 'history-cond-text'
    : (condPart === 'VENCIDO' ? 'cond-badge-vencido' : 'history-cond-text history-cond-text--warn');
  const notaTxt = String(it.nota || '').trim();
  const precioHist = it.precio_tienda !== undefined && Number(it.precio_tienda) > 0
    ? Number(it.precio_tienda)
    : (it.precio !== undefined && Number(it.precio) > 0 ? Number(it.precio) : null);
  const precioLineTag = precioHist !== null ? `<span>· S/ ${escapeHtml(precioHist.toFixed(2))}</span>` : '';
  const calc = String(it.calculo || it.formula || '').trim();
  const qtyNum = Number(it.cantidad) || 0;
  const qtySign = qtyNum >= 0 ? '+' : '';
  const rondaTag = Number(it.ronda) >= 2 ? '<span class="micro-tag micro-tag-err">R2</span>' : '';
  const codigo = String(it.codigo || codigoContext || '').trim();
  const editable = canUserEditHistoryItem(it, isPending);

  const txKey = String(it.client_tx_id || it.uuid || '').trim();
  const uuidStr = String(it.uuid || '').trim();
  const editAttrs = editable
    ? ` data-history-edit="1" data-pending="${isPending ? '1' : '0'}" data-tx-key="${escapeHtml(txKey)}" data-uuid="${escapeHtml(uuidStr)}" data-code="${escapeHtml(codigo)}"`
    : '';
  const editIconHtml = editable
    ? '<span class="history-edit-icon" title="Corregir toma (anular y volver a digitar)">✎</span>'
    : '';
  const annulBtnHtml = editable
    ? `<button type="button" data-history-annul="1" data-pending="${isPending ? '1' : '0'}" data-tx-key="${escapeHtml(txKey)}" data-uuid="${escapeHtml(uuidStr)}" data-code="${escapeHtml(codigo)}" class="history-btn-annul" title="Solo anular (si te equivocaste de código)">Anular</button>`
    : '';
  const notaLineHtml = notaTxt
    ? `<div class="history-line-note">📝 ${escapeHtml(notaTxt)}</div>`
    : '';

  if (isPending) {
    const hasErr = Boolean(it.lastError);
    const isNoBlock = Boolean(it.noBlockError || isNoActiveBlockError(it.lastError));
    const rowCls = `history-row ${hasErr ? 'history-row--error' : 'history-row--pending'}${editable ? ' is-editable' : ''}`;
    const badgeCls = hasErr ? 'micro-tag micro-tag-err' : 'micro-tag micro-tag-pend';
    const badgeTxt = hasErr ? '⚠ Error' : '⏳ Pendiente';
    const qtyColor = hasErr ? 'var(--danger-text)' : 'var(--warn-text)';
    const errDisplay = isNoBlock ? NO_ACTIVE_BLOCK_USER_MSG : (it.lastError || '');
    const titleTxt = hasErr
      ? `${errDisplay} · Clic para retirar de cola y corregir`
      : `Pendiente en cola (${fechaFull}) · Clic para editar`;
    const discardBtnHtml = (isNoBlock && txKey)
      ? `<button type="button" data-discard-tx="${escapeHtml(txKey)}" class="btn-inline-discard" title="Descartar registro sin bloque activo">Descartar</button>`
      : '';

    return `
      <div class="${rowCls}"${editAttrs} title="${escapeHtml(titleTxt)}">
        <div class="history-row-main">
          <div class="history-line-1">
            <span class="${badgeCls}">${badgeTxt}</span>
            ${rondaTag}<span class="history-date-tag">${escapeHtml(fechaLabel)}</span>
            <span>·</span>
            <span class="truncate" style="color:var(--text-primary);font-weight:650;">${escapeHtml(user + aliasPart)}</span>
          </div>
          <div class="history-line-2">
            <span>${escapeHtml(zonaPart)}</span>
            <span>·</span>
            <span class="${condCls}">${escapeHtml(condPart)}</span>
            ${precioLineTag}
            ${hasErr ? `<span style="color:var(--danger-text);font-weight:700;">(${escapeHtml(errDisplay)})</span>` : ''}
          </div>
          ${notaLineHtml}
        </div>
        <div class="history-row-right">
          <div class="history-row-qty" style="color:${qtyColor};">
            ${escapeHtml(qtySign + formatQty(qtyNum))}${calc ? `<span class="history-formula">(${escapeHtml(calc)})</span>` : ''}
          </div>
          ${discardBtnHtml}
          ${annulBtnHtml}
          ${editIconHtml}
        </div>
      </div>`;
  }

  const rowCls = `history-row${editable ? ' is-editable' : ''}`;
  const titleTxt = editable
    ? `${fechaFull} · Clic para anular y corregir esta toma`
    : `${fechaFull} · Registrado por ${user}`;

  return `
    <div class="${rowCls}"${editAttrs} title="${escapeHtml(titleTxt)}">
      <div class="history-row-main">
        <div class="history-line-1">
          ${rondaTag}<span class="history-date-tag">${escapeHtml(fechaLabel)}</span>
          <span>·</span>
          <span class="truncate" style="color:var(--text-primary);font-weight:650;">${escapeHtml(user + aliasPart)}</span>
        </div>
        <div class="history-line-2">
          <span>${escapeHtml(zonaPart)}</span>
          <span>·</span>
          <span class="${condCls}">${escapeHtml(condPart)}</span>
          ${precioLineTag}
        </div>
        ${notaLineHtml}
      </div>
      <div class="history-row-right">
        <div class="history-row-qty">
          ${escapeHtml(qtySign + formatQty(qtyNum))}${calc ? `<span class="history-formula">(${escapeHtml(calc)})</span>` : ''}
        </div>
        ${annulBtnHtml}
        ${editIconHtml}
      </div>
    </div>`;
}

function renderPinnedHistory() {
  const summaryEl = document.getElementById('pinned-log-summary');
  const totEl = document.getElementById('pinned-log-totalizer');
  const listEl = document.getElementById('pinned-log-list');
  if (!summaryEl || !listEl || !state.pinned) return;

  const codigo = state.pinned.item.c;
  const pendingForCode = getPendingByCode()[codigo] || null;
  const log = state.pinned.logData;
  const serverEntry = state.acumuladoMap[codigo];

  let pendingRowsHtml = '';
  if (pendingForCode && pendingForCode.items.length > 0) {
    const reversedPending = [...pendingForCode.items].reverse();
    pendingRowsHtml = reversedPending.map((tx) => formatHistoryRowHtml(tx, true, codigo)).join('');
  }

  const confirmedRowsHtml = (log && Array.isArray(log.items) && log.items.length > 0)
    ? log.items.map((it) => formatHistoryRowHtml(it, false, codigo)).join('')
    : '';

  const totData = buildHistoryTotalizerData(codigo, log, pendingForCode, serverEntry);

  if (totEl) {
    if (totData.html) {
      totEl.innerHTML = totData.html;
      totEl.classList.remove('hidden');
    } else {
      totEl.innerHTML = '';
      totEl.classList.add('hidden');
    }
  }

  if (totData.totalTomas > 0) {
    summaryEl.textContent = totData.totalTomas === 1 ? '1 toma' : `${totData.totalTomas} tomas`;
  } else if (state.pinned.logLoading) {
    summaryEl.textContent = 'Consultando...';
  } else {
    summaryEl.textContent = '0 tomas';
  }

  if (pendingRowsHtml || confirmedRowsHtml) {
    listEl.innerHTML = pendingRowsHtml + confirmedRowsHtml;
  } else if (state.pinned.logLoading) {
    listEl.innerHTML = '<div class="history-empty">Consultando historial...</div>';
  } else if (!navigator.onLine && serverEntry && serverEntry.n > 0) {
    listEl.innerHTML = `<div class="history-empty">Offline · Confirmado en caché: ${escapeHtml(formatQty(serverEntry.t))} (${serverEntry.n} tomas)</div>`;
  } else {
    listEl.innerHTML = '<div class="history-empty">Aún sin tomas registradas en este bloque.</div>';
  }
}

function renderLogModalContent(res) {
  state.modalLogData = res || null;
  const sub = document.getElementById('modal-log-subtitle');
  const totEl = document.getElementById('modal-log-totalizer');
  const body = document.getElementById('modal-log-body');
  const codigo = state.modalLogCodigo || '';
  const serverEntry = codigo ? state.acumuladoMap[codigo] : null;

  const pendingForCode = codigo ? (getPendingByCode()[codigo] || null) : null;
  let pendingHtml = '';
  if (pendingForCode && pendingForCode.items.length > 0) {
    pendingHtml = [...pendingForCode.items].reverse().map((tx) => formatHistoryRowHtml(tx, true, codigo)).join('');
  }

  const totData = buildHistoryTotalizerData(codigo, res, pendingForCode, serverEntry);
  if (totEl) {
    if (totData.html) {
      totEl.innerHTML = totData.html;
      totEl.classList.remove('hidden');
    } else {
      totEl.innerHTML = '';
      totEl.classList.add('hidden');
    }
  }

  if (!res || res.tomas <= 0) {
    sub.textContent = pendingForCode
      ? `Sin confirmar en Sheet · ⏳ +${formatQty(pendingForCode.t)} en cola`
      : 'Aún sin tomas registradas en este bloque';
    body.innerHTML = pendingHtml || '<div class="history-empty">Sin registros activos para este código.</div>';
    return;
  }

  const labelTomas = totData.totalTomas === 1 ? '1 toma' : `${totData.totalTomas} tomas`;
  sub.textContent = `Total general: ${formatQty(totData.totalGeneral)} (${labelTomas})`;
  body.innerHTML = pendingHtml + (res.items || []).map((it) => formatHistoryRowHtml(it, false, codigo)).join('');
}

/* ============================================================================
 * 8. AUTENTICACIÓN Y RENDERIZADO DE CABECERA, SEGMENTED CONTROL Y TABLA
 * ============================================================================ */

async function authenticateWithPin(pin, almacenOpcional = null) {
  const cleanPin = String(pin || '').trim();
  const urlInput = document.getElementById('login-api-url');
  const aliasInput = document.getElementById('login-device-alias');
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

  const aliasVal = String((aliasInput && aliasInput.value) || state.deviceAlias || '').trim();
  if (aliasVal) {
    state.deviceAlias = aliasVal;
    localStorage.setItem(STORAGE_KEYS.DEVICE_ALIAS, aliasVal);
  } else if (!state.deviceAlias) {
    state.deviceAlias = state.deviceId;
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
      editar_precio: data.editar_precio !== false,
      bloque_activo: data.bloque_activo || null
    };
    localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(state.session));

    state.familias = Array.isArray(data.familias) ? data.familias : [];
    state.colaReconteo = Array.isArray(data.cola_reconteo) ? data.cola_reconteo : [];
    state.acumuladoMap = normalizeServerMap(data.acumulado_tienda || {});
    state.ultimosBloque = [];
    state.logCache.clear();
    state.logRequestSeq++;
    indexCatalog(Array.isArray(data.catalogo) ? data.catalogo : []);

    await Promise.all([persistCatalogCache(), persistAcumuladoCache()]);
    enterMainApp();

    await processTxQueue(false);
    fetchResumenBloque(true);
  } catch (err) {
    const cachedSessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
    const [cachedCatalog, cachedAcum] = await Promise.all([
      idbGet('catalogo_cache'),
      idbGet('acumulado_cache')
    ]);
    if (cachedSessionRaw && cachedCatalog && !navigator.onLine) {
      const cachedSession = JSON.parse(cachedSessionRaw);
      if (cachedSession.pin === cleanPin) {
        state.apiUrl = apiUrl;
        state.session = cachedSession;
        state.familias = cachedCatalog.familias || [];
        state.colaReconteo = cachedCatalog.cola_reconteo || [];
        state.acumuladoMap = resolveCachedAcumuladoMap(cachedAcum, cachedCatalog, cachedSession);
        state.ultimosBloque = resolveCachedUltimos(cachedAcum, cachedSession);
        indexCatalog(cachedCatalog.catalogo || []);
        enterMainApp();
        return;
      }
    }
    playBeep('error');
    vibrate([80, 40, 80]);
    showLoginError(err.message || 'Clave inválida o error de conexión.');
  } finally {
    setLoginLoading(false);
  }
}

function updateCatalogViewToggleDOM() {
  const wrap = document.getElementById('desk-view-switch');
  if (wrap) {
    const mode = state.catalogViewMode || 'list';
    wrap.querySelectorAll('[data-view-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-view-mode') === mode);
    });
  }
  const mobWrap = document.getElementById('mobile-view-switch');
  if (mobWrap) {
    const mobMode = state.mobileViewMode || 'tarjeta';
    mobWrap.querySelectorAll('[data-mob-view]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-mob-view') === mobMode);
    });
  }
}

function enterMainApp() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');

  renderHeader();
  renderFamiliasSelect();
  renderReconteoTabBadge();
  renderZonasChips();
  updateCatalogViewToggleDOM();
  updateSyncStatusUI();
  updateVoiceButtonsUI();
  switchTab('conteo');
  startResumenPolling();
}

function renderHeader() {
  const { almacen, rol, usuario, bloque_activo } = state.session;
  const meta = getStoreMeta(almacen, rol);

  const shell = document.getElementById('app-shell');
  shell.setAttribute('data-store-theme', meta.themeKey);
  shell.setAttribute('data-almacen', almacen || '');

  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', meta.themeColor);

  document.getElementById('header-store-label').textContent = meta.label;
  document.getElementById('header-user-label').textContent = usuario || 'Operador';
  document.getElementById('header-device-alias').textContent = state.deviceAlias || state.deviceId;
  document.getElementById('header-bloque-badge').textContent = bloque_activo ? bloque_activo.id_bloque : 'SIN BLOQUE';

  const supSelect = document.getElementById('supervisor-store-select');
  if (rol === 'SUPERVISOR') {
    supSelect.classList.remove('hidden');
    supSelect.value = almacen;
  } else {
    supSelect.classList.add('hidden');
  }
}

function renderFamiliasSelect() {
  const select = document.getElementById('select-familia');
  select.innerHTML = '';

  const optAll = document.createElement('option');
  optAll.value = 'TODAS';
  optAll.textContent = 'Familia: TODAS';
  select.appendChild(optAll);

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

function updateFilterChipsDOM(counts) {
  const labels = {
    todos: `Todos (${counts.todos})`,
    pendientes: `Pendientes (${counts.pendientes})`,
    contados: `Ya contados (${counts.contados})`
  };
  const kbds = {
    todos: 'F2',
    pendientes: 'F8',
    contados: 'F9'
  };

  document.querySelectorAll('#filter-chips-bar .filter-chip').forEach((btn) => {
    const mode = btn.getAttribute('data-filter');
    const labelTxt = labels[mode] || mode;
    const kbdTxt = kbds[mode] || '';
    btn.innerHTML = `<span class="filter-chip-text truncate">${escapeHtml(labelTxt)}</span>${kbdTxt ? `<kbd class="kbd-hint">${escapeHtml(kbdTxt)}</kbd>` : ''}`;
    btn.classList.toggle('is-active', mode === state.activeFilter);
  });
  updateQueueInlineBadge();
}

function setActiveCatalogFilter(nextFilter, options = {}) {
  const { focusSearch = false, selectSearch = false, prepareArrowNav = false } = options;
  const changedTab = state.activeTab !== 'conteo';
  const changedFilter = state.activeFilter !== nextFilter;

  if (state.searchDebounceTimer) {
    clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = null;
  }

  state.activeFilter = nextFilter;
  if (nextFilter !== 'contados') {
    state.filterOnlyCrit = false;
    state.filterOnlyNoPrice = false;
  }
  if (changedFilter || changedTab || prepareArrowNav) {
    state.resultLimit = getBatchStepForCurrentView();
    state.pendingKbReset = true;
  }

  if (changedTab) {
    switchTab('conteo');
  } else {
    renderTable();
  }

  if (state.isDesktop) {
    if (focusSearch) {
      focusSearchInputOnDesktop(selectSearch);
    } else if (prepareArrowNav) {
      // Cerrar foco de cualquier input/select/botón para dejar listas las flechas ↑/↓ desde la fila 0 sin mouse
      const activeEl = document.activeElement;
      if (activeEl && activeEl !== document.body && typeof activeEl.blur === 'function') {
        try { activeEl.blur(); } catch (_) { }
      }
      const container = document.getElementById('view-conteo');
      const scrollBox = container ? container.querySelector('.catalog-table-scroll') : null;
      if (scrollBox) {
        scrollBox.scrollTop = 0;
        try { scrollBox.focus({ preventScroll: true }); } catch (_) { }
      }
      if (state.lastRenderedResults.length > 0) {
        state.activeSearchIndex = 0;
        if (container) {
          container.querySelectorAll('[data-row-idx].is-kb-active').forEach((el) => el.classList.remove('is-kb-active'));
          const firstRow = container.querySelector('[data-row-idx="0"]');
          if (firstRow) {
            firstRow.classList.add('is-kb-active');
            firstRow.scrollIntoView({ block: 'nearest' });
          }
        }
      }
    } else {
      const activeEl = document.activeElement;
      const searchEl = document.getElementById('search-input');
      const qtyEl = document.getElementById('pinned-qty-input');
      if (activeEl && activeEl !== searchEl && activeEl !== qtyEl && (activeEl.tagName === 'BUTTON' || activeEl.tagName === 'SELECT')) {
        const scrollBox = document.querySelector('#view-conteo .catalog-table-scroll');
        if (scrollBox) {
          try { scrollBox.focus({ preventScroll: true }); } catch (_) { }
        }
      }
    }
  }
}

function renderFilterChips() {
  updateFilterChipsDOM(computeFilterCounts());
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
    btnConteo.classList.remove('is-active');
    btnReconteo.classList.add('is-active');
    renderFilterChips();
    renderReconteoList();
  } else {
    viewReconteo.classList.add('hidden');
    viewConteo.classList.remove('hidden');
    btnConteo.classList.add('is-active');
    btnReconteo.classList.remove('is-active');
    renderTable();
  }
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

/**
 * Combina pendientes locales de inv_ia_tx_queue (arriba con ⏳) + resumen_bloque.ultimos,
 * deduplicados por client_tx_id / uuid, ordenados descendente por fecha/hora y opcionalmente
 * filtrados estrictamente por device_id (nunca iguala undefined === undefined).
 */
function getRecentInventoriedItems(limit = 3, onlyThisDevice = false) {
  const combined = [];
  const seenKeys = new Set();
  const myDevId = String(state.deviceId || '').trim();

  const registerKeys = (item) => {
    const txId = String(item.client_tx_id || '').trim();
    const uid = String(item.uuid || '').trim();
    if (txId && seenKeys.has(txId)) return false;
    if (uid && seenKeys.has(uid)) return false;
    if (txId) seenKeys.add(txId);
    if (uid) seenKeys.add(uid);
    return true;
  };

  // 1. Pendientes locales en cola (del más reciente al más antiguo)
  for (let i = state.txQueue.length - 1; i >= 0; i--) {
    const tx = state.txQueue[i];
    if (!tx || !tx.codigo) continue;
    const txDevId = String(tx.device_id === undefined || tx.device_id === null ? '' : tx.device_id).trim();
    if (onlyThisDevice && !doesDeviceIdMatchMine(txDevId, myDevId)) continue;
    if (!registerKeys(tx)) continue;
    combined.push({
      _key: String(tx.client_tx_id || tx.uuid || ('local_' + i)).trim(),
      _isPendingLocal: true,
      _hasError: Boolean(tx.lastError),
      _lastError: tx.lastError || '',
      _sortMs: parsePeruTimestampMs(tx.fecha_hora || '') || 0,
      _seq: 1000000 + i,
      uuid: String(tx.uuid || tx.client_tx_id || '').trim(),
      client_tx_id: String(tx.client_tx_id || tx.uuid || '').trim(),
      fecha_hora: tx.fecha_hora || '',
      codigo: String(tx.codigo).trim(),
      cantidad: Number(tx.cantidad) || 0,
      formula: tx.formula || tx.calculo || '',
      condicion: tx.condicion || 'BUENO',
      ronda: Number(tx.ronda) || 1,
      zona: tx.zona || tx.ubicacion || '',
      nota: tx.nota || '',
      usuario: tx.usuario || (state.session ? state.session.usuario : ''),
      device_id: txDevId,
      device_alias: tx.device_alias || state.deviceAlias || '',
      audio_texto: tx.audio_texto || ''
    });
  }

  // 2. Últimos confirmados en el Sheet (resumen_bloque.ultimos)
  const serverList = Array.isArray(state.ultimosBloque) ? state.ultimosBloque : [];
  for (let j = 0; j < serverList.length; j++) {
    const u = serverList[j];
    if (!u || !u.codigo) continue;
    const uDevId = String(u.device_id === undefined || u.device_id === null ? '' : u.device_id).trim();
    if (onlyThisDevice && !doesDeviceIdMatchMine(uDevId, myDevId)) continue;
    if (!registerKeys(u)) continue;
    combined.push({
      _key: String(u.client_tx_id || u.uuid || ('srv_' + j)).trim(),
      _isPendingLocal: false,
      _hasError: false,
      _lastError: '',
      _sortMs: parsePeruTimestampMs(u.fecha_hora || '') || 0,
      _seq: serverList.length - j,
      uuid: String(u.uuid || '').trim(),
      client_tx_id: String(u.client_tx_id || '').trim(),
      fecha_hora: u.fecha_hora || '',
      codigo: String(u.codigo).trim(),
      cantidad: Number(u.cantidad) || 0,
      formula: u.formula || '',
      condicion: u.condicion || 'BUENO',
      ronda: 1,
      zona: u.zona || '',
      nota: u.nota || '',
      usuario: u.usuario || '',
      device_id: uDevId,
      device_alias: u.device_alias || '',
      audio_texto: ''
    });
  }

  combined.sort((a, b) => {
    if (b._sortMs !== a._sortMs) return b._sortMs - a._sortMs;
    if (a._isPendingLocal !== b._isPendingLocal) return a._isPendingLocal ? -1 : 1;
    return b._seq - a._seq;
  });

  return combined.slice(0, limit);
}

function canUserCorrectRecent(entry) {
  if (!state.session || !entry) return false;
  if (entry._isPendingLocal) return true;
  if (!entry.uuid) return false;
  if (state.session.rol === 'SUPERVISOR') return true;
  const sessionUser = String(state.session.usuario || '').trim().toLowerCase();
  const entryUser = String(entry.usuario || '').trim().toLowerCase();
  return Boolean(sessionUser && entryUser && sessionUser === entryUser);
}

function shortenDesc(desc, maxLen = 30) {
  const s = String(desc || '').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1).trimEnd() + '…';
}

function buildRecentInventoriedHtml() {
  const onlyThisDev = Boolean(state.recentOnlyThisDevice);
  const recent = getRecentInventoriedItems(3, onlyThisDev);
  const collapsedCls = state.recentCollapsed ? ' is-collapsed' : '';
  const chev = state.recentCollapsed ? '▸' : '▾';

  let html = `
    <section class="recent-box${collapsedCls}" aria-label="Ayuda: Últimos 3 inventariados">
      <div class="recent-box-header no-select" data-action="toggle-recent-box" role="button" tabindex="0" aria-expanded="${!state.recentCollapsed}">
        <span class="recent-box-title"><span class="recent-help-badge">AYUDA</span><span class="recent-title-dot" aria-hidden="true">·</span><span>ÚLTIMOS 3 INVENTARIADOS</span></span>
        <div class="recent-header-right">
          <button type="button" data-action="toggle-recent-this-device" class="recent-dev-chip${onlyThisDev ? ' is-active' : ''}" aria-pressed="${onlyThisDev}" title="${onlyThisDev ? 'Mostrando solo tomas de este equipo (toca para ver todo el almacén)' : 'Mostrando tomas de todo el almacén (toca para ver solo este equipo)'}">Solo este equipo</button>
          <span class="recent-box-chevron" aria-hidden="true">${chev}</span>
        </div>
      </div>`;

  if (!state.recentCollapsed) {
    if (recent.length === 0) {
      const emptyMsg = onlyThisDev
        ? 'Sin tomas recientes en este equipo (desactiva el chip para ver todo)'
        : 'Aún sin conteos recientes en este bloque.';
      html += `<div class="recent-empty">${escapeHtml(emptyMsg)}</div>`;
    } else {
      html += '<div class="recent-list">';
      recent.forEach((entry) => {
        const catItem = state.catalogoMap.get(entry.codigo);
        const fullDesc = (catItem && catItem.d) ? String(catItem.d).trim() : 'Artículo';
        const shortDesc = catItem ? shortenDesc(catItem.d, 44) : 'Artículo';
        const codeDisplay = String(entry.codigo || '').trim() || 'S/C';
        const famRecentFmt = catItem ? formatFamilia(catItem.f) : '';
        const famRecentHtml = famRecentFmt ? ` <span class="recent-fam-tag">${escapeHtml(famRecentFmt)}</span>` : '';
        const fechaTxt = formatFechaHoraHistorial(entry.fecha_hora, false) || '--:--';
        const qtySign = entry.cantidad >= 0 ? '+' : '';
        const qtyTxt = qtySign + formatQty(entry.cantidad);
        const zonaTxt = entry.zona || 'Sin zona';
        const userTxt = (entry.usuario || 'Op') + (entry.device_alias ? ` [${entry.device_alias}]` : '');
        const canCorrect = canUserCorrectRecent(entry);

        let rowCls = 'recent-row';
        let statusPrefix = '';
        let qtyCls = 'recent-qty';
        if (entry._isPendingLocal) {
          rowCls += entry._hasError ? ' recent-row--error' : ' recent-row--pending';
          statusPrefix = entry._hasError
            ? '<span class="micro-tag micro-tag-err" style="margin-right:4px;">⚠</span>'
            : '<span class="micro-tag micro-tag-pend" style="margin-right:4px;">⏳</span>';
          qtyCls += ' recent-qty--pending';
        }

        const isNoBlockRecent = entry._isPendingLocal && isNoActiveBlockError(entry._lastError);
        const discardRecentBtn = isNoBlockRecent
          ? `<button type="button" data-action="discard-blocked-tx" data-tx-id="${escapeHtml(entry.client_tx_id || entry.uuid)}" class="btn-inline-discard" title="Descartar prueba antigua sin bloque activo">Descartar</button>`
          : '';
        const annulRecentBtn = canCorrect
          ? `<button type="button" data-action="annul-recent" data-recent-key="${escapeHtml(entry._key)}" class="recent-btn-annul" title="Solo anular (error de código)">Anular</button>`
          : '';
        const corregirBtn = canCorrect
          ? `<button type="button" data-action="correct-recent" data-recent-key="${escapeHtml(entry._key)}" class="recent-btn-corregir" title="Anular y corregir esta toma">Corregir</button>`
          : '';

        const thumbUrl = (catItem && catItem.ft === 1 && catItem.uf) ? getDriveThumbUrl(catItem.uf, 120) : '';
        const thumbHtml = thumbUrl
          ? `<button type="button" data-action="view-recent-photo" data-code="${escapeHtml(entry.codigo)}" class="recent-thumb-btn" title="Ver foto ampliada" aria-label="Ver foto de ${escapeHtml(codeDisplay)}"><img src="${escapeHtml(thumbUrl)}" alt="" class="recent-thumb-img" width="36" height="36" loading="lazy" decoding="async" onerror="this.style.display='none';if(this.parentNode){this.parentNode.classList.add('is-placeholder');}"><span class="recent-thumb-placeholder" aria-hidden="true">▫</span></button>`
          : '<div class="recent-thumb-btn is-placeholder" aria-hidden="true"><span class="recent-thumb-placeholder">▫</span></div>';

        html += `
          <div data-action="select-recent" data-code="${escapeHtml(entry.codigo)}" class="${rowCls}">
            ${thumbHtml}
            <div class="recent-row-main">
              <div class="recent-row-pc truncate">
                ${statusPrefix}<strong class="tabular-nums" style="color:#0F172A;">${escapeHtml(fechaTxt)}</strong> · <span style="color:#0F172A;font-weight:650;">${escapeHtml(shortDesc)}</span> <span class="recent-code-tag">${escapeHtml(codeDisplay)}</span>${famRecentHtml} · <span class="${qtyCls} recent-qty-pill-pc">${escapeHtml(qtyTxt)}</span> · ${escapeHtml(zonaTxt)} · ${escapeHtml(userTxt)}
              </div>
              <div class="recent-row-mob">
                <div class="recent-mob-line1">${statusPrefix}${escapeHtml(fullDesc)}</div>
                <div class="recent-mob-line2">
                  <span class="recent-mob-code">${escapeHtml(codeDisplay)}</span>
                  <span class="recent-mob-qty${entry._isPendingLocal ? ' is-pending' : ''}">${escapeHtml(qtyTxt)}</span>
                  <span class="recent-mob-time tabular-nums">${escapeHtml(fechaTxt)}</span>
                </div>
              </div>
            </div>
            <div class="recent-row-actions">
              ${discardRecentBtn}
              ${annulRecentBtn}
              ${corregirBtn}
            </div>
          </div>`;
      });
      html += '</div>';
    }
  }

  html += '</section>';
  return html;
}

function focusSearchInputOnDesktop(selectAll = false) {
  if (!state.isDesktop && !desktopMql.matches) return;
  if (state.isRecordingIA) return;
  const applyFocus = () => {
    const searchEl = document.getElementById('search-input');
    if (!searchEl) return;
    searchEl.focus();
    if (selectAll && searchEl.value) {
      try {
        searchEl.select();
        searchEl.setSelectionRange(0, searchEl.value.length);
      } catch (_) { }
    }
  };
  applyFocus();
  requestAnimationFrame(applyFocus);
}

function focusPinnedQtyInputOnDesktop() {
  if (!state.isDesktop || !state.pinned) return;
  if (getOpenModalElement()) return;
  requestAnimationFrame(() => {
    const qtyInput = document.getElementById('pinned-qty-input');
    if (!qtyInput) return;
    qtyInput.focus();
    const len = qtyInput.value.length;
    try { qtyInput.setSelectionRange(0, len); } catch (_) { }
  });
}

/**
 * Navegación tipo hoja de cálculo (Excel) con ArrowDown / ArrowUp en PC (>= 900px):
 * - Actualiza .is-kb-active y .row-selected directamente en el DOM (sin reconstruir innerHTML).
 * - Desplaza la fila activa con scrollIntoView({ block: 'nearest' }) dentro de .catalog-table-scroll.
 * - Sincroniza el panel derecho en tiempo real y precarga log_producto con debounce (~180ms).
 */
function navigateTableByKeyboard(delta) {
  const total = state.lastRenderedResults.length;
  if (total === 0) return;

  let nextIdx;
  if (state.activeSearchIndex < 0) {
    const pinnedIdx = state.pinned
      ? state.lastRenderedResults.findIndex((it) => it.c === state.pinned.item.c)
      : -1;
    if (pinnedIdx >= 0) {
      nextIdx = Math.max(0, Math.min(total - 1, pinnedIdx + delta));
    } else {
      nextIdx = 0;
    }
  } else {
    nextIdx = Math.max(0, Math.min(total - 1, state.activeSearchIndex + delta));
  }

  state.activeSearchIndex = nextIdx;
  const container = document.getElementById('view-conteo');
  if (container) {
    container.querySelectorAll('[data-row-idx].is-kb-active, [data-row-idx].row-selected').forEach((el) => {
      el.classList.remove('is-kb-active', 'row-selected');
    });
    const targetRow = container.querySelector(`[data-row-idx="${nextIdx}"]`);
    if (targetRow) {
      targetRow.classList.add('is-kb-active', 'row-selected');
      targetRow.scrollIntoView({ block: 'nearest' });
    }

    // Si el foco estaba en un botón suelto (p. ej. un chip de pestaña), mover foco al contenedor
    // de tabla para que Enter abra la fila en lugar de activar accidentalmente ese botón.
    const activeEl = document.activeElement;
    const searchEl = document.getElementById('search-input');
    const qtyEl = document.getElementById('pinned-qty-input');
    if (activeEl && activeEl !== searchEl && activeEl !== qtyEl && activeEl.tagName === 'BUTTON') {
      const scrollBox = container.querySelector('.catalog-table-scroll');
      if (scrollBox) {
        try { scrollBox.focus({ preventScroll: true }); } catch (_) { }
      }
    }
  }

  // En celular no se sincroniza panel lateral por flechas
  if (!state.isDesktop) return;

  const targetItem = state.lastRenderedResults[nextIdx];
  if (!targetItem) return;

  const qtyInput = document.getElementById('pinned-qty-input');
  const keepQtyFocus = document.activeElement === qtyInput;

  if (!state.pinned || state.pinned.item.c !== targetItem.c) {
    state.logRequestSeq++;
    if (state.kbLogDebounceTimer) {
      clearTimeout(state.kbLogDebounceTimer);
      state.kbLogDebounceTimer = null;
    }

    const vp = state.voicePending;
    let expr = '';
    if (vp && vp.calculo && evaluarExpresionSegura(vp.calculo) !== null) {
      expr = String(vp.calculo).replace(/\s+/g, '');
    } else if (vp && vp.quantity !== null && !isNaN(Number(vp.quantity))) {
      expr = formatQty(Number(vp.quantity));
    }

    if (!state.keypadUserToggled) {
      state.keypadOpen = !state.isDesktop;
    }

    const cachedLog = getLogCacheEntry(targetItem.c);
    const hasCachedLog = Boolean(cachedLog && cachedLog.data);

    state.pinned = {
      item: targetItem,
      ronda: 1,
      ubicacionesRonda1: [],
      condicion: (vp && vp.condicion) ? vp.condicion : 'BUENO',
      expr,
      nota: '',
      notaOpen: false,
      precioAlmacen: getDefaultPriceStoreForSession(),
      precioDraft: '',
      precioDirty: false,
      precioOpen: false,
      precioSaving: false,
      precioError: '',
      precioJustSaved: false,
      precioConfirmExtreme: null,
      priceIA: createEmptyPriceIAState(),
      decWarning: '',
      audioTexto: (vp && vp.audioTexto) ? vp.audioTexto : '',
      logData: hasCachedLog ? cachedLog.data : null,
      logLoading: !hasCachedLog
    };

    renderPinnedPanel({ syncInputVal: true, focusOnSelect: keepQtyFocus });

    if (!hasCachedLog || shouldRevalidateLogCache(targetItem.c, cachedLog)) {
      state.kbLogDebounceTimer = setTimeout(() => {
        state.kbLogDebounceTimer = null;
        if (state.pinned && state.pinned.item.c === targetItem.c) {
          fetchLogProducto(targetItem.c, 'pinned');
        }
      }, CONFIG.KB_LOG_DEBOUNCE_MS);
    }
  } else if (keepQtyFocus) {
    focusPinnedQtyInputOnDesktop();
  }
}

/**
 * Abre/activa la fila resaltada con Enter (desde #search-input o desde la tabla)
 * y enfoca #pinned-qty-input seleccionando el valor precargado.
 */
function activateHighlightedRowFromKeyboard() {
  if (state.activeTab !== 'conteo' || state.lastRenderedResults.length === 0) return false;

  const targetIdx = state.activeSearchIndex >= 0
    ? state.activeSearchIndex
    : 0;
  const targetItem = state.lastRenderedResults[targetIdx];
  if (!targetItem) return false;

  state.activeSearchIndex = targetIdx;

  // Si ya está sincronizado en el panel derecho por navegación con flechas, enfocar directo sin parpadear
  if (state.pinned && state.pinned.item.c === targetItem.c) {
    if (state.kbLogDebounceTimer) {
      clearTimeout(state.kbLogDebounceTimer);
      state.kbLogDebounceTimer = null;
      fetchLogProducto(targetItem.c, 'pinned');
    }
    const container = document.getElementById('view-conteo');
    if (container) {
      container.querySelectorAll('[data-row-idx].is-kb-active, [data-row-idx].row-selected').forEach((el) => {
        el.classList.remove('is-kb-active', 'row-selected');
      });
      const targetRow = container.querySelector(`[data-row-idx="${targetIdx}"]`);
      if (targetRow) {
        targetRow.classList.add('is-kb-active', 'row-selected');
        targetRow.scrollIntoView({ block: 'nearest' });
      }
    }
    focusPinnedQtyInputOnDesktop();
    return true;
  }

  const vp = state.voicePending;
  pinProduct(targetItem, {
    ronda: 1,
    initialQty: vp ? vp.quantity : null,
    initialFormula: vp ? vp.calculo : '',
    initialCondicion: vp ? vp.condicion : 'BUENO',
    audioTexto: vp ? vp.audioTexto : ''
  });
  return true;
}

function renderTable(options = {}) {
  const { preserveScroll = false } = options;
  const container = document.getElementById('view-conteo');
  if (!container || !state.session) return;

  const prevScrollEl = preserveScroll ? container.querySelector('.catalog-table-scroll') : null;
  const prevScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;

  const pendingByCode = getPendingByCode();
  const isSupervisor = state.session.rol === 'SUPERVISOR';
  const verStock = state.session.ver_stock === true;
  const res = queryCatalogView();

  state.lastRenderedResults = res.results;
  state.lastQueryTopExact = Boolean(res.topExact);
  if (state.pendingKbReset) {
    state.activeSearchIndex = res.results.length > 0 ? 0 : -1;
    state.pendingKbReset = false;
  } else if (state.activeSearchIndex >= res.results.length) {
    state.activeSearchIndex = res.results.length - 1;
  } else if (state.activeSearchIndex < 0 && res.results.length > 0 && state.pinned) {
    const pIdx = res.results.findIndex((it) => it.c === state.pinned.item.c);
    if (pIdx >= 0) state.activeSearchIndex = pIdx;
  }

  // Actualizar chips con los conteos calculados en la misma pasada
  updateFilterChipsDOM(res.counts);

  const vp = state.voicePending;
  const hasVoiceQty = Boolean(vp && vp.quantity !== null && !isNaN(Number(vp.quantity)));
  const qtyNum = hasVoiceQty ? roundNum(Number(vp.quantity), 4) : null;

  let html = '';

  const nivelLabel = state.includeAllMaestro ? 'Todo el Maestro' : 'Nivel 1';
  const relaxTag = res.isRelaxed ? ' · Parcial' : '';
  const famLabel = state.familiaActiva === 'TODAS' ? 'Catálogo' : state.familiaActiva;
  let queryTitle = famLabel;
  if (res.isWaitingSearch) {
    queryTitle = `Búsqueda en ${famLabel}`;
  } else if (state.searchQuery) {
    queryTitle = `"${state.searchQuery}"`;
  } else if (state.activeFilter === 'pendientes') {
    queryTitle = `Pendientes · ${famLabel}`;
  } else if (state.activeFilter === 'contados') {
    queryTitle = `Ya contados · ${famLabel}`;
  }

  const showingHtml = (!res.isWaitingSearch && res.totalMatches > 0)
    ? `<span class="results-showing-count">Mostrando ${res.results.length} de ${res.totalMatches}</span>`
    : '';

  const showCritChip = verStock && state.activeFilter === 'contados' && (res.critCount > 0 || state.filterOnlyCrit);
  const critChipHtml = showCritChip
    ? `<button type="button" data-action="toggle-only-crit" class="crit-filter-chip${state.filterOnlyCrit ? ' is-active' : ''}" title="${state.filterOnlyCrit ? 'Mostrar todos los contados' : 'Filtrar solo diferencias críticas para revisar'}">⚠ ${res.critCount} revisar</button>`
    : '';

  const showNoPriceChip = state.activeFilter === 'contados' && (res.noPriceCount > 0 || state.filterOnlyNoPrice);
  const noPriceChipHtml = showNoPriceChip
    ? `<button type="button" data-action="toggle-only-noprice" class="noprice-filter-chip${state.filterOnlyNoPrice ? ' is-active' : ''}" title="${state.filterOnlyNoPrice ? 'Mostrar todos los contados' : 'Filtrar contados sin precio vigente para completar en tienda'}">S/ ? ${res.noPriceCount} sin precio</button>`
    : '';

  const showThisDevChip = state.activeFilter === 'contados';
  const thisDevChipHtml = showThisDevChip
    ? `<button type="button" data-action="toggle-only-this-device" class="thisdev-filter-chip${state.filterOnlyThisDevice ? ' is-active' : ''}" aria-pressed="${Boolean(state.filterOnlyThisDevice)}" title="${state.filterOnlyThisDevice ? 'Mostrando solo productos contados por este equipo (clic para ver todo el almacén)' : 'Filtrar productos con al menos una toma ACTIVO desde este equipo'}">Solo este equipo (${res.thisDeviceCount || 0})</button>`
    : '';

  html += `
    <div class="results-meta-bar">
      <span class="results-title truncate">${escapeHtml(queryTitle)}</span>
      <div class="results-meta-right">
        ${thisDevChipHtml}
        ${critChipHtml}
        ${noPriceChipHtml}
        ${showingHtml}
        <span class="results-level-tag">${nivelLabel}${relaxTag}</span>
      </div>
    </div>`;

  if (res.isWaitingSearch) {
    html += `
      <div class="empty-state-wrap">
        <div class="empty-state-card">
          <p class="empty-state-title">Escribe un producto, código, medida (3/4, #16, 2x4) o usa Voz IA...</p>
          <p class="empty-state-sub">Admite código + nombre ("295 fierro", "cod 3106") o cantidad + producto ("15 fierro 1/2").</p>
        </div>
      </div>`;
  } else if (res.results.length === 0) {
    let emptyTitle = `Sin coincidencias en ${nivelLabel}`;
    let emptySub = !state.includeAllMaestro
      ? 'Toca "Buscar en todo el Maestro" o cambia el filtro.'
      : 'Puedes registrarlo con "+ Sin código".';

    if (!state.searchQuery && state.activeFilter === 'contados') {
      emptyTitle = state.filterOnlyThisDevice
        ? 'Sin productos contados por este equipo en esta vista'
        : 'Aún sin productos contados en esta vista';
      emptySub = state.filterOnlyThisDevice
        ? 'Desactiva "Solo este equipo" para ver todo el almacén.'
        : 'Busca un producto en "Todos" o revisa "Pendientes" para iniciar el conteo.';
    } else if (!state.searchQuery && state.activeFilter === 'pendientes') {
      emptyTitle = '¡Sin pendientes en esta vista!';
      emptySub = 'Todos los productos filtrados ya cuentan con al menos una toma confirmada.';
    }

    html += `
      <div class="empty-state-wrap">
        <div class="empty-state-card">
          <p class="empty-state-title">${escapeHtml(emptyTitle)}</p>
          <p class="empty-state-sub">${escapeHtml(emptySub)}</p>
        </div>
      </div>`;
  } else {
    const remaining = res.totalMatches - res.results.length;
    const moreLabel = state.searchQuery ? `Ver más (+${remaining})` : `Cargar más (+${remaining})`;
    const isDesktopNow = Boolean(state.isDesktop || desktopMql.matches);
    const deskColsMap = { grid2: 2, grid3: 3, grid4: 4, grid6: 6, grid8: 8 };
    const deskThumbMap = { grid2: 320, grid3: 360, grid4: 320, grid6: 240, grid8: 200 };
    const isDeskGrid = Boolean(isDesktopNow && deskColsMap[state.catalogViewMode]);
    const isMobCardMode = Boolean(!isDesktopNow && (state.mobileViewMode === 'grid2' || state.mobileViewMode === 'ficha'));
    const deskGridCols = deskColsMap[state.catalogViewMode] || 2;
    const deskThumbSize = deskThumbMap[state.catalogViewMode] || 320;
    const myDevIdForRows = String(state.deviceId || '').trim();
    const hlQuery = (!res.isWaitingSearch && state.searchQuery) ? state.searchQuery : '';

    if (isMobCardMode) {
      const mobMode = state.mobileViewMode === 'ficha' ? 'ficha' : 'grid2';
      const mobThumbSize = mobMode === 'ficha' ? 480 : 280;
      html += `
      <div class="catalog-card catalog-card--scroll">
        <div class="catalog-table-scroll" tabindex="-1" style="outline:none;">
          <div class="mob-cards-wrap is-mob-${mobMode}">`;

      res.results.forEach((item, idx) => {
        const acum = state.acumuladoMap[item.c];
        const hasConfirmed = Boolean(acum && Number(acum.n) > 0);
        const pend = pendingByCode[item.c] || null;
        const isExactRow = idx === 0 && res.topExact;
        const isPinnedRow = Boolean(state.pinned && state.pinned.item.c === item.c);

        const activePrice = getItemActivePrice(item);
        const priceText = activePrice !== null ? formatPrecioSoles(activePrice) : '';

        const famFmt = formatFamilia(item.f);
        const metaParts = [];
        if (item.m) metaParts.push(`<span class="desk-grid-brand">${highlightSearchMatch(item.m, hlQuery)}</span>`);
        if (famFmt) metaParts.push(`<span class="prod-fam-inline">${highlightSearchMatch(famFmt, hlQuery)}</span>`);
        if (item.u) metaParts.push(`<span class="prod-unit-inline">${escapeHtml(item.u)}</span>`);
        const metaHtml = metaParts.join('<span class="prod-sep" aria-hidden="true">·</span>');

        const sistText = verStock ? formatStockSistema(item, isSupervisor) : '';
        const sysNum = verStock ? getNumericSystemStock(item) : NaN;
        const totalContado = hasConfirmed
          ? (pend ? roundNum(Number(acum.t) + Number(pend.t), 4) : Number(acum.t))
          : (pend ? Number(pend.t) : NaN);
        const diffInfo = (verStock && Number.isFinite(totalContado))
          ? classifyCountDiff(totalContado, sysNum, activePrice || 0)
          : null;
        const thisDevContrib = (state.activeFilter === 'contados' && state.filterOnlyThisDevice)
          ? getThisDeviceContributionForCode(item.c, pendingByCode, myDevIdForRows)
          : null;
        const thisDevBadgeHtml = (thisDevContrib && thisDevContrib.isPartial)
          ? `<span class="actor-partial-badge is-mine" title="Otro equipo también contó este producto. CONT., SIST. y DIF. muestran el total real del almacén.">Este equipo: ${escapeHtml(formatQty(thisDevContrib.qty))}</span>`
          : '';

        let cardCls = `mob-card mob-card--${mobMode}`;
        if (hasConfirmed) {
          if (verStock && diffInfo && diffInfo.level !== 'neutral') cardCls += ` row-diff-${diffInfo.level}`;
          else if (!verStock) cardCls += ' row-counted';
        } else if (pend) {
          cardCls += ' row-pending';
        }
        if (isPinnedRow) cardCls += ' is-selected row-selected';

        const latestMeta = (hasConfirmed || pend) ? getLatestCountMetaForCode(item.c, pendingByCode) : null;
        const lastTimeMicro = (latestMeta && latestMeta.ts) ? formatUltimaTomaMicro(latestMeta.ts) : '';
        const timeParts = [];
        if (hasConfirmed && acum.n > 1) timeParts.push(`${acum.n}t`);
        else if (!hasConfirmed && pend && pend.n > 1) timeParts.push(`${pend.n}p`);
        if (lastTimeMicro) timeParts.push(lastTimeMicro);
        const timeTxt = timeParts.join(' · ');

        const hasThumb = Boolean(item.ft === 1 && item.uf);
        const thumbSrc = hasThumb ? getDriveThumbUrl(item.uf, mobThumbSize) : '';
        const mobThumbErr = "var b=this.parentNode;if(b){b.setAttribute('data-action','take-photo');b.setAttribute('title','Sin foto · Tomar foto');b.className='mob-card-photo-empty';b.innerHTML='<span class=&quot;mob-card-photo-empty-lbl&quot;>Sin foto · Tomar</span>';}";
        const photoHtml = thumbSrc
          ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" class="mob-card-photo-btn" title="Ver o girar foto"><img src="${escapeHtml(thumbSrc)}" alt="" class="mob-card-photo-img" loading="lazy" decoding="async" onerror="${mobThumbErr}">${hasConfirmed ? '<span class="mob-card-photo-check" aria-hidden="true">✓</span>' : ''}</button>`
          : `<button type="button" data-action="take-photo" data-code="${escapeHtml(item.c)}" class="mob-card-photo-empty" title="Tomar o subir foto"><span class="mob-card-photo-empty-lbl">Sin foto · Tomar</span></button>`;

        const statusBadge = hasConfirmed
          ? '<span class="micro-tag micro-tag-ok">✓</span>'
          : (pend ? `<span class="micro-tag ${pend.hasError ? 'micro-tag-err' : 'micro-tag-pend'}">${pend.hasError ? '⚠' : '⏳'}</span>` : '');

        const quickSaveHtml = hasVoiceQty
          ? `<button type="button" data-action="quick-save-voice" data-code="${escapeHtml(item.c)}" title="Guardar directo" class="quick-voice-save-btn">✓${escapeHtml(formatQty(qtyNum))}</button>`
          : '';

        let statsHtml = '';
        if (hasConfirmed) {
          const pendAdd = pend
            ? `<span class="mcb-pend-pill${pend.hasError ? ' cont-val-err' : ''}">${pend.hasError ? '⚠' : '⏳'}+${escapeHtml(formatQty(pend.t))}</span>`
            : '';
          statsHtml = `
            <div class="mob-card-stats">
              <div style="display:inline-flex;align-items:center;gap:4px;">
                <div class="mob-card-cont-pill"><span class="mob-card-cont-lbl">CONT.</span><span class="mob-card-cont-num">${escapeHtml(formatQty(acum.t))}</span></div>
                ${pendAdd}
              </div>
              <div class="mob-card-dif-group">
                ${verStock ? `<span class="mob-card-sist">Sist. ${escapeHtml(Number.isFinite(sysNum) ? formatQty(sysNum) : sistText)}</span>${diffInfo && diffInfo.level !== 'neutral' ? `<span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span>` : ''}` : '<span class="mcb-ok-check" aria-hidden="true">✓</span>'}
              </div>
            </div>`;
        } else if (pend) {
          statsHtml = `
            <div class="mob-card-stats">
              <span class="mcb-pend-pill${pend.hasError ? ' cont-val-err' : ''}">${pend.hasError ? '⚠' : '⏳'}${escapeHtml(formatQty(pend.t))}</span>
              <div class="mob-card-dif-group">
                ${verStock ? `<span class="mob-card-sist">Sist. ${escapeHtml(Number.isFinite(sysNum) ? formatQty(sysNum) : sistText)}</span>${diffInfo && diffInfo.level !== 'neutral' ? `<span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span>` : ''}` : ''}
              </div>
            </div>`;
        } else if (verStock) {
          statsHtml = `
            <div class="mob-card-stats is-uncounted">
              <span class="mob-card-sist">Sist. ${escapeHtml(sistText)}</span>
              <span class="cont-val-empty">—</span>
            </div>`;
        }

        html += `
            <article data-action="select-row" data-code="${escapeHtml(item.c)}" data-row-idx="${idx}" class="${cardCls}">
              ${photoHtml}
              <div class="mob-card-body">
                <div class="mob-card-title${mobMode === 'grid2' ? ' line-clamp-2' : ''}">${isExactRow ? '<span class="exact-star">★</span>' : ''}${highlightSearchMatch(item.d, hlQuery)}</div>
                <div class="mob-card-meta-row">
                  ${statusBadge}
                  <span class="mob-card-code">${highlightSearchMatch(item.c, hlQuery)}</span>
                  ${priceText ? `<span class="mob-card-price">${escapeHtml(priceText)}</span>` : ''}
                  ${item.a === 0 ? '<span class="micro-tag micro-tag-inact">INACT</span>' : ''}
                  ${item.st === 0 ? '<span class="micro-tag micro-tag-maestro">M</span>' : ''}
                </div>
                ${mobMode === 'ficha' && metaHtml ? `<div class="mob-card-brand-row">${metaHtml}</div>` : ''}
                ${(thisDevBadgeHtml || (mobMode === 'ficha' && timeTxt) || quickSaveHtml) ? `<div class="desk-grid-aux">${thisDevBadgeHtml}${mobMode === 'ficha' && timeTxt ? `<span class="desk-grid-time">${escapeHtml(timeTxt)}</span>` : ''}${quickSaveHtml}</div>` : ''}
                ${statsHtml}
              </div>
            </article>`;
      });

      html += `
          </div>`;
    } else if (isDeskGrid) {
      html += `
      <div class="catalog-card catalog-card--scroll catalog-card--desk-grid">
        <div class="catalog-table-scroll desk-grid-scroll" tabindex="-1" style="outline:none;">
          <div class="desk-card-grid is-cols-${deskGridCols}">`;

      res.results.forEach((item, idx) => {
        const acum = state.acumuladoMap[item.c];
        const hasConfirmed = Boolean(acum && Number(acum.n) > 0);
        const pend = pendingByCode[item.c] || null;
        const isExactRow = idx === 0 && res.topExact;
        const isPinnedRow = Boolean(state.pinned && state.pinned.item.c === item.c);

        const activePrice = getItemActivePrice(item);
        const priceText = activePrice !== null ? formatPrecioSoles(activePrice) : '';

        const famFmt = formatFamilia(item.f);
        const metaParts = [];
        if (item.m) metaParts.push(`<span class="desk-grid-brand" title="${escapeHtml(item.m)}">${highlightSearchMatch(item.m, hlQuery)}</span>`);
        if (famFmt) metaParts.push(`<span class="prod-fam-inline" title="${escapeHtml(famFmt)}">${highlightSearchMatch(famFmt, hlQuery)}</span>`);
        if (item.u) metaParts.push(`<span class="prod-unit-inline">${escapeHtml(item.u)}</span>`);
        const metaHtml = metaParts.join('<span class="prod-sep" aria-hidden="true">·</span>');

        const sistText = verStock ? formatStockSistema(item, isSupervisor) : '';
        const sysNum = verStock ? getNumericSystemStock(item) : NaN;
        const totalContado = hasConfirmed
          ? (pend ? roundNum(Number(acum.t) + Number(pend.t), 4) : Number(acum.t))
          : (pend ? Number(pend.t) : NaN);
        const diffInfo = (verStock && Number.isFinite(totalContado))
          ? classifyCountDiff(totalContado, sysNum, activePrice || 0)
          : null;
        const thisDevContrib = (state.activeFilter === 'contados' && state.filterOnlyThisDevice)
          ? getThisDeviceContributionForCode(item.c, pendingByCode, myDevIdForRows)
          : null;
        const thisDevBadgeHtml = (thisDevContrib && thisDevContrib.isPartial)
          ? `<span class="actor-partial-badge is-mine" title="Otro equipo también contó este producto. CONT., SIST. y DIF. muestran el total real del almacén.">Este equipo: ${escapeHtml(formatQty(thisDevContrib.qty))}</span>`
          : '';

        let cardCls = 'desk-grid-card';
        if (hasConfirmed) {
          if (verStock && diffInfo && diffInfo.level !== 'neutral') {
            cardCls += ` row-diff-${diffInfo.level}`;
          } else if (!verStock) {
            cardCls += ' row-counted';
          }
        } else if (pend) {
          cardCls += ' row-pending';
        } else if (isExactRow) {
          cardCls += ' row-top-exact';
        } else if (item.st === 0) {
          cardCls += ' row-maestro-only';
        }
        if (isPinnedRow) cardCls += ' is-selected row-selected';
        if (idx === state.activeSearchIndex) cardCls += ' is-kb-active';

        const latestMeta = (hasConfirmed || pend) ? getLatestCountMetaForCode(item.c, pendingByCode) : null;
        const lastTimeMicro = (latestMeta && latestMeta.ts) ? formatUltimaTomaMicro(latestMeta.ts) : '';
        const timeTomasParts = [];
        if (hasConfirmed && acum.n > 1) timeTomasParts.push(`${acum.n}t`);
        else if (!hasConfirmed && pend && pend.n > 1) timeTomasParts.push(`${pend.n}p`);
        if (lastTimeMicro) timeTomasParts.push(lastTimeMicro);
        const timeTomasTxt = timeTomasParts.join(' · ');

        const hasThumb = Boolean(item.ft === 1 && item.uf);
        const thumbUrlDesk = hasThumb ? getDriveThumbUrl(item.uf, deskThumbSize) : '';
        const gridThumbOnErr = "var b=this.parentNode;if(b){b.setAttribute('data-action','take-photo');b.setAttribute('title','Sin foto · Tomar foto');b.className='desk-grid-photo-empty';b.innerHTML='<span class=&quot;desk-grid-photo-empty-lbl&quot;>Sin foto · Tomar</span>';}";
        const photoBoxHtml = thumbUrlDesk
          ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" class="desk-grid-photo-btn" title="Ver o girar foto"><img src="${escapeHtml(thumbUrlDesk)}" alt="" class="desk-grid-photo-img" loading="lazy" decoding="async" onerror="${gridThumbOnErr}">${hasConfirmed ? '<span class="desk-grid-photo-check" aria-hidden="true">✓</span>' : ''}</button>`
          : `<button type="button" data-action="take-photo" data-code="${escapeHtml(item.c)}" class="desk-grid-photo-empty" title="Tomar o subir foto"><span class="desk-grid-photo-empty-lbl">Sin foto · Tomar</span></button>`;

        const statusMicroBadge = hasConfirmed
          ? '<span class="micro-tag micro-tag-ok">✓</span>'
          : (pend ? `<span class="micro-tag ${pend.hasError ? 'micro-tag-err' : 'micro-tag-pend'}">${pend.hasError ? '⚠' : '⏳'}</span>` : '');

        const quickSaveHtml = hasVoiceQty
          ? `<button type="button" data-action="quick-save-voice" data-code="${escapeHtml(item.c)}" title="Guardar directo" class="quick-voice-save-btn">✓${escapeHtml(formatQty(qtyNum))}</button>`
          : '';

        let statsHtml = '';
        if (hasConfirmed) {
          const pendAddHtml = pend
            ? `<span class="mcb-pend-pill${pend.hasError ? ' cont-val-err' : ''}">${pend.hasError ? '⚠' : '⏳'}+${escapeHtml(formatQty(pend.t))}</span>`
            : '';
          statsHtml = `
            <div class="desk-grid-stats">
              <div class="desk-grid-cont-group">
                <div class="desk-grid-cont-pill"><span class="desk-grid-cont-lbl">CONT.</span><span class="desk-grid-cont-num">${escapeHtml(formatQty(acum.t))}</span></div>
                ${pendAddHtml}
              </div>
              <div class="desk-grid-dif-group">
                ${verStock ? `<span class="desk-grid-sist">Sist. ${escapeHtml(Number.isFinite(sysNum) ? formatQty(sysNum) : sistText)}</span>${diffInfo && diffInfo.level !== 'neutral' ? `<span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span>` : ''}` : '<span class="mcb-ok-check" aria-hidden="true">✓</span>'}
              </div>
            </div>`;
        } else if (pend) {
          const pendIcon = pend.hasError ? '⚠' : '⏳';
          const errCls = pend.hasError ? ' cont-val-err' : '';
          statsHtml = `
            <div class="desk-grid-stats">
              <div class="desk-grid-cont-group"><span class="mcb-pend-pill${errCls}">${pendIcon}${escapeHtml(formatQty(pend.t))}</span></div>
              <div class="desk-grid-dif-group">
                ${verStock ? `<span class="desk-grid-sist">Sist. ${escapeHtml(Number.isFinite(sysNum) ? formatQty(sysNum) : sistText)}</span>${diffInfo && diffInfo.level !== 'neutral' ? `<span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span>` : ''}` : ''}
              </div>
            </div>`;
        } else if (verStock) {
          statsHtml = `
            <div class="desk-grid-stats is-uncounted">
              <span class="desk-grid-sist">Sist. ${escapeHtml(sistText)}</span>
              <span class="cont-val-empty">—</span>
            </div>`;
        }

        html += `
            <article data-action="select-row" data-code="${escapeHtml(item.c)}" data-row-idx="${idx}" class="${cardCls}">
              ${photoBoxHtml}
              <div class="desk-grid-body">
                <div class="desk-grid-top">
                  <div class="desk-grid-code-wrap">
                    ${statusMicroBadge}
                    <span class="desk-grid-code" title="${escapeHtml(item.c)}">${highlightSearchMatch(item.c, hlQuery)}</span>
                    ${item.a === 0 ? '<span class="micro-tag micro-tag-inact">INACT</span>' : ''}
                    ${item.st === 0 ? '<span class="micro-tag micro-tag-maestro">M</span>' : ''}
                  </div>
                  ${priceText ? `<span class="desk-grid-price">${escapeHtml(priceText)}</span>` : ''}
                </div>
                <div class="desk-grid-title line-clamp-2">${isExactRow ? '<span class="exact-star">★</span>' : ''}${highlightSearchMatch(item.d, hlQuery)}</div>
                ${metaHtml ? `<div class="desk-grid-meta">${metaHtml}</div>` : ''}
                ${(thisDevBadgeHtml || timeTomasTxt || quickSaveHtml) ? `<div class="desk-grid-aux">${thisDevBadgeHtml}${timeTomasTxt ? `<span class="desk-grid-time">${escapeHtml(timeTomasTxt)}</span>` : ''}${quickSaveHtml}</div>` : ''}
                ${statsHtml}
              </div>
            </article>`;
      });

      html += `
          </div>`;
    } else {
      html += `
      <div class="catalog-card catalog-card--scroll">
        <div class="catalog-table-scroll" tabindex="-1" style="outline:none;">
          <table class="erp-table">
            <thead>
              <tr>
                <th class="col-code-pc">Código</th>
                <th>Producto</th>
                <th class="col-precio-pc">Precio</th>
                ${verStock ? `<th class="${isSupervisor ? 'col-sist-sup' : 'col-sist'}">Sist.</th>` : ''}
                <th class="${hasVoiceQty ? 'col-cont-voice' : 'col-cont'}">Cont.</th>
                ${verStock ? '<th class="col-dif-pc">Dif.</th>' : ''}
                <th class="col-act-pc" aria-label="Foto"></th>
              </tr>
            </thead>
            <tbody>`;

      res.results.forEach((item, idx) => {
        const acum = state.acumuladoMap[item.c];
        const hasConfirmed = Boolean(acum && Number(acum.n) > 0);
        const pend = pendingByCode[item.c] || null;
        const isExactRow = idx === 0 && res.topExact;
        const isPinnedRow = Boolean(state.pinned && state.pinned.item.c === item.c);

        const activePrice = getItemActivePrice(item);
        const priceText = activePrice !== null ? formatPrecioSoles(activePrice) : '';
        const mobilePricePillHtml = priceText
          ? `<span class="prod-price-pill-mobile">${escapeHtml(priceText)}</span>`
          : '';

        const famFmt = formatFamilia(item.f);
        const metaSegments = [];
        if (item.m) {
          metaSegments.push(`<span class="prod-meta-brand" title="${escapeHtml(item.m)}">${highlightSearchMatch(item.m, hlQuery)}</span>`);
        }
        if (famFmt) {
          metaSegments.push(`<span class="prod-fam-inline" title="${escapeHtml(famFmt)}">${highlightSearchMatch(famFmt, hlQuery)}</span>`);
        }
        if (item.u) {
          metaSegments.push(`<span class="prod-unit-inline">${escapeHtml(item.u)}</span>`);
        }
        const metaTrailHtml = metaSegments.join('<span class="prod-sep" aria-hidden="true">·</span>');
        const mobileCodePrefixHtml = `<span class="prod-code-mobile-wrap"><span class="prod-code-mobile">${highlightSearchMatch(item.c, hlQuery)}</span></span>`;

        const sistText = verStock ? formatStockSistema(item, isSupervisor) : '';
        const sysNum = verStock ? getNumericSystemStock(item) : NaN;
        const totalContado = hasConfirmed
          ? (pend ? roundNum(Number(acum.t) + Number(pend.t), 4) : Number(acum.t))
          : (pend ? Number(pend.t) : NaN);
        // Regla anti-error de auditoría: DIF. SIEMPRE se calcula contra el TOTAL real del almacén (nunca contra aporte parcial)
        const diffInfo = (verStock && Number.isFinite(totalContado))
          ? classifyCountDiff(totalContado, sysNum, activePrice || 0)
          : null;
        const thisDevContrib = (state.activeFilter === 'contados' && state.filterOnlyThisDevice)
          ? getThisDeviceContributionForCode(item.c, pendingByCode, myDevIdForRows)
          : null;
        const partialBadgeHtml = (thisDevContrib && thisDevContrib.isPartial)
          ? `<span class="actor-partial-badge is-mine" title="Otro equipo también contó este producto. CONT., SIST. y DIF. muestran el total real del almacén.">Este equipo: ${escapeHtml(formatQty(thisDevContrib.qty))}</span>`
          : '';

      let rowCls = 'erp-row';
      if (hasConfirmed) {
        // Privacidad estricta: SOLO aplicar clases row-diff-* cuando ver_stock === true
        if (verStock && diffInfo && diffInfo.level !== 'neutral') {
          rowCls += ` row-diff-${diffInfo.level}`;
        } else if (!verStock) {
          rowCls += ' row-counted';
        }
      } else if (pend) {
        rowCls += ' row-pending';
      } else if (isExactRow) {
        rowCls += ' row-top-exact';
      } else if (item.st === 0) {
        rowCls += ' row-maestro-only';
      }
      if (isPinnedRow) rowCls += ' row-selected';
      if (idx === state.activeSearchIndex) rowCls += ' is-kb-active';

      const latestMeta = (hasConfirmed || pend) ? getLatestCountMetaForCode(item.c, pendingByCode) : null;
      const lastTimeMicro = (latestMeta && latestMeta.ts) ? formatUltimaTomaMicro(latestMeta.ts) : '';

      let subTomasTimeHtml = '';
      if (hasConfirmed && !pend) {
        if (acum.n > 1 && lastTimeMicro) {
          subTomasTimeHtml = `<span class="cont-sub-tomas">${acum.n}t</span><span class="cont-sub-time">· ${escapeHtml(lastTimeMicro)}</span>`;
        } else if (acum.n > 1) {
          subTomasTimeHtml = `<span class="cont-sub-tomas">${acum.n}t</span>`;
        } else if (lastTimeMicro) {
          subTomasTimeHtml = `<span class="cont-sub-time">${escapeHtml(lastTimeMicro)}</span>`;
        }
      } else if (hasConfirmed && pend) {
        const tomasLabel = acum.n > 1 ? `${acum.n}t ` : '';
        subTomasTimeHtml = `<span class="cont-sub-tomas">${tomasLabel}</span>${lastTimeMicro ? `<span class="cont-sub-time">· ${escapeHtml(lastTimeMicro)}</span>` : ''}`;
      } else if (!hasConfirmed && pend && (pend.n > 1 || lastTimeMicro)) {
        subTomasTimeHtml = `${pend.n > 1 ? `<span class="cont-val-pend${pend.hasError ? ' cont-val-err' : ''}" style="font-size:9.5px;">${pend.n}p</span>` : ''}${lastTimeMicro ? `<span class="cont-sub-time">${pend.n > 1 ? '· ' : ''}${escapeHtml(lastTimeMicro)}</span>` : ''}`;
      }

      const contOkCls = verStock ? 'cont-val-ok' : 'cont-val-ok cont-val-ok--simple';
      const mobileDiffRowHtml = (verStock && diffInfo && diffInfo.level !== 'neutral')
        ? `<div class="cont-mobile-diff-row"><span class="cont-sist-micro">Sist ${escapeHtml(Number.isFinite(sysNum) ? formatQty(sysNum) : sistText)}</span><span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span></div>`
        : '';

      let contHtml = '';
      if (hasConfirmed && !pend) {
        contHtml = `<div class="${contOkCls}">${escapeHtml(formatQty(acum.t))}</div>${partialBadgeHtml}${mobileDiffRowHtml}${subTomasTimeHtml ? `<div class="cont-sub-row cont-sub-row--pc-only">${subTomasTimeHtml}</div>` : ''}`;
      } else if (hasConfirmed && pend) {
        const pendIcon = pend.hasError ? '⚠' : '⏳';
        const errCls = pend.hasError ? ' cont-val-err' : '';
        contHtml = `<div class="${contOkCls}">${escapeHtml(formatQty(acum.t))}</div><div class="cont-val-pend${errCls}" style="font-size:9.5px;">${pendIcon}+${escapeHtml(formatQty(pend.t))}</div>${partialBadgeHtml}${mobileDiffRowHtml}`;
      } else if (!hasConfirmed && pend) {
        const pendIcon = pend.hasError ? '⚠' : '⏳';
        const errCls = pend.hasError ? ' cont-val-err' : '';
        contHtml = `<div class="cont-val-pend${errCls}">${pendIcon}${escapeHtml(formatQty(pend.t))}</div>${partialBadgeHtml}${mobileDiffRowHtml}${subTomasTimeHtml ? `<div class="cont-sub-row cont-sub-row--pc-only">${subTomasTimeHtml}</div>` : ''}`;
      } else {
        contHtml = '<div class="cont-val-empty">—</div>';
      }

      const pcDiffCellHtml = verStock
        ? ((diffInfo && diffInfo.level !== 'neutral')
          ? `<td class="td-dif-pc"><span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span></td>`
          : '<td class="td-dif-pc"><span class="diff-badge diff-badge--neutral">—</span></td>')
        : '';

      const hasThumb = Boolean(item.ft === 1 && item.uf);
      const thumbUrl = hasThumb ? getDriveThumbUrl(item.uf, 160) : '';
      const thumbOnError = "this.remove();var b=this.parentNode;if(b){b.classList.add('is-fallback');var f=b.querySelector('.row-thumb-fallback');if(f)f.classList.remove('hidden');var k=b.querySelector('.row-thumb-check');if(k)k.remove();var w=b.parentNode;if(w)w.classList.add('thumb-failed');}";

      const pcProdThumbHtml = thumbUrl
        ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" title="Ver o girar foto" class="pc-prod-thumb-btn"><img src="${escapeHtml(thumbUrl)}" alt="" class="row-thumb-img" width="64" height="64" loading="lazy" decoding="async" onerror="${thumbOnError}"><span class="row-thumb-fallback hidden" aria-hidden="true">📷</span>${hasConfirmed ? '<span class="row-thumb-check" aria-hidden="true">✓</span>' : ''}</button>`
        : '';

      const pcActHtml = !thumbUrl
        ? (item.ft === 1
          ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" title="Ver foto" class="row-photo-btn row-photo-btn--has">✓</button>`
          : `<button type="button" data-action="take-photo" data-code="${escapeHtml(item.c)}" title="Tomar foto" class="row-photo-btn row-photo-btn--empty">📷</button>`)
        : '';

      const mcbPhotoBtnHtml = !thumbUrl
        ? (item.ft === 1
          ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" title="Ver foto" class="row-photo-btn row-photo-btn--has mcb-photo-btn">✓</button>`
          : `<button type="button" data-action="take-photo" data-code="${escapeHtml(item.c)}" title="Tomar foto" class="row-photo-btn row-photo-btn--empty mcb-photo-btn">📷</button>`)
        : '';

      const quickSaveHtml = hasVoiceQty
        ? `<button type="button" data-action="quick-save-voice" data-code="${escapeHtml(item.c)}" title="Guardar directo" class="quick-voice-save-btn">✓${escapeHtml(formatQty(qtyNum))}</button>`
        : '';

      const statusMicroBadge = hasConfirmed
        ? '<span class="micro-tag micro-tag-ok">✓</span>'
        : (pend
          ? `<span class="micro-tag ${pend.hasError ? 'micro-tag-err' : 'micro-tag-pend'}">${pend.hasError ? '⚠' : '⏳'}</span>`
          : '');

      const sistMobileTxt = verStock ? (Number.isFinite(sysNum) ? formatQty(sysNum) : sistText) : '';

      // Zona superior - fila 2 móvil: ✓ + código pill + precio pill + aporte parcial + tomas/hora
      const mobileRow2Html = `
        <div class="mobile-row-2">
          ${statusMicroBadge}
          ${mobileCodePrefixHtml}
          ${mobilePricePillHtml}
          ${partialBadgeHtml}
          ${subTomasTimeHtml ? `<span class="mcb-time">${subTomasTimeHtml}</span>` : ''}
        </div>`;

      // Zona inferior (franja 100% ancho de tarjeta móvil)
      let mcbLeftHtml = '';
      let mcbRightHtml = '';
      let mcbMinimalPending = false;
      if (hasConfirmed) {
        const pendAddHtml = pend
          ? `<span class="mcb-pend-pill${pend.hasError ? ' cont-val-err' : ''}">${pend.hasError ? '⚠' : '⏳'}+${escapeHtml(formatQty(pend.t))}</span>`
          : '';
        mcbLeftHtml = `<div class="mcb-cont-pill"><span class="mcb-cont-lbl">CONT.</span><span class="mcb-cont-num">${escapeHtml(formatQty(acum.t))}</span></div>${pendAddHtml}`;
        if (verStock) {
          mcbRightHtml = `<span class="mcb-sist">Sist. ${escapeHtml(sistMobileTxt)}</span>${diffInfo && diffInfo.level !== 'neutral' ? `<span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span>` : ''}`;
        } else {
          mcbRightHtml = '<span class="mcb-ok-check" aria-hidden="true">✓</span>';
        }
      } else if (pend) {
        const pendIcon = pend.hasError ? '⚠' : '⏳';
        const errCls = pend.hasError ? ' cont-val-err' : '';
        mcbLeftHtml = `<span class="mcb-pend-pill${errCls}">${pendIcon}${escapeHtml(formatQty(pend.t))}</span>`;
        if (verStock) {
          mcbRightHtml = `<span class="mcb-sist mcb-sist--pending">Sist. ${escapeHtml(sistMobileTxt)}</span>${diffInfo && diffInfo.level !== 'neutral' ? `<span class="diff-badge diff-badge--${diffInfo.level}" title="${escapeHtml(diffInfo.tooltip)}">${escapeHtml(diffInfo.label)}</span>` : ''}`;
        }
      } else {
        mcbMinimalPending = true;
        if (verStock && Number.isFinite(sysNum)) {
          mcbLeftHtml = `<span class="mcb-sist mcb-sist--pending">Sist. ${escapeHtml(sistMobileTxt)}</span>`;
        }
      }

      const showMobileBottom = Boolean(mcbLeftHtml || mcbRightHtml || quickSaveHtml || mcbPhotoBtnHtml);
      const mobileCardBottomHtml = showMobileBottom
        ? `
        <div class="mobile-card-bottom${mcbMinimalPending ? ' is-minimal-pending' : ''}">
          <div class="mcb-left">${mcbLeftHtml}</div>
          <div class="mcb-right">
            ${quickSaveHtml}
            ${mcbRightHtml}
            ${mcbPhotoBtnHtml}
          </div>
        </div>`
        : '';

      html += `
              <tr data-action="select-row" data-code="${escapeHtml(item.c)}" data-row-idx="${idx}" class="${rowCls}">
                <td class="td-code-pc" title="${escapeHtml(item.c)}">${highlightSearchMatch(item.c, hlQuery)}</td>
                <td class="td-prod-cell">
                  <div class="prod-cell-flex${thumbUrl ? ' has-thumb' : ''}">
                    ${pcProdThumbHtml}
                    <div class="prod-cell-text">
                      <div class="prod-desc line-clamp-2">
                        ${isExactRow ? '<span class="exact-star">★</span>' : ''}${highlightSearchMatch(item.d, hlQuery)}
                      </div>
                      ${mobileRow2Html}
                      <div class="prod-meta">
                        ${statusMicroBadge ? `<span class="pc-only-meta-item">${statusMicroBadge}</span>` : ''}
                        ${metaTrailHtml}
                        ${item.a === 0 ? '<span class="micro-tag micro-tag-inact">INACT</span>' : ''}
                        ${item.st === 0 ? '<span class="micro-tag micro-tag-maestro">M</span>' : ''}
                      </div>
                    </div>
                  </div>
                  ${mobileCardBottomHtml}
                </td>
                <td class="td-precio-pc">${priceText ? escapeHtml(priceText) : '<span class="td-precio-empty">—</span>'}</td>
                ${verStock ? `<td class="td-sist">${escapeHtml(sistText)}</td>` : ''}
                <td style="text-align:right;">
                  <div class="td-cont-inner">
                    ${quickSaveHtml}
                    <button
                      type="button"
                      data-action="open-log"
                      data-code="${escapeHtml(item.c)}"
                      title="Abrir captura e historial de tomas"
                      class="cont-cell-btn"
                    >
                      ${contHtml}
                    </button>
                  </div>
                </td>
                ${pcDiffCellHtml}
                <td class="td-act-pc">${pcActHtml}</td>
              </tr>`;
    });

      html += `
            </tbody>
          </table>`;
    }

    if (remaining > 0) {
      html += `
          <div class="table-load-more-bar">
            <button type="button" data-action="show-more" class="tonal-action-btn tonal-action-btn--accent tabular-nums">
              ${escapeHtml(moreLabel)}
            </button>
          </div>`;
    }

    html += `
        </div>
      </div>`;
  }

  html += '<div class="catalog-footer-actions">';
  if (!state.includeAllMaestro) {
    const extraLabel = res.hiddenMaestroCount > 0 ? ` (+${res.hiddenMaestroCount})` : '';
    html += `
      <button type="button" data-action="expand-maestro" class="tonal-action-btn tonal-action-btn--accent tabular-nums">
        🔍 Buscar en todo el Maestro${extraLabel}
      </button>`;
  } else {
    html += `
      <button type="button" data-action="collapse-maestro" class="tonal-action-btn">
        Solo Nivel 1
      </button>`;
  }
  html += `
    <button type="button" data-action="open-sin-codigo" class="tonal-action-btn">
      + Sin código
    </button>
  </div>`;

  html += buildRecentInventoriedHtml();

  container.innerHTML = html;

  if (preserveScroll && prevScrollTop > 0) {
    const nextScrollEl = container.querySelector('.catalog-table-scroll');
    if (nextScrollEl) nextScrollEl.scrollTop = prevScrollTop;
  }
}

function renderReconteoList() {
  const container = document.getElementById('view-reconteo');
  if (state.colaReconteo.length === 0) {
    container.innerHTML = `
      <div class="empty-state-card">
        <p class="empty-state-title" style="color:var(--ok-text);">✓ Sin reconteos pendientes</p>
        <p class="empty-state-sub">Todos los ítems de la cola han sido recontados.</p>
      </div>`;
    return;
  }

  let html = `
    <div class="reconteo-banner">
      <div style="font-size:11px;font-weight:800;text-transform:uppercase;">Cola de Reconteo Ciego (${state.colaReconteo.length})</div>
      <div style="font-size:11px;margin-top:2px;">Selecciona una fila para abrir Ronda 2 (sin cantidades previas).</div>
    </div>
    <div class="catalog-card">`;

  state.colaReconteo.forEach((entry) => {
    const item = state.catalogoMap.get(entry.codigo) || {
      c: entry.codigo, d: '(Artículo ' + entry.codigo + ')', m: '', f: '', u: 'UND', dec: 0, a: 1, ft: 0, uf: '', st: 1
    };
    const ubics = Array.isArray(entry.ubicaciones_ronda1) && entry.ubicaciones_ronda1.length > 0
      ? entry.ubicaciones_ronda1.join(', ')
      : 'Sin ubicación R1';

    const famRecFmt = formatFamilia(item.f);
    const famRecHtml = famRecFmt ? ` <span class="prod-fam-inline">${escapeHtml(famRecFmt)}</span>` : '';
    html += `
      <button
        type="button"
        data-reconteo-code="${escapeHtml(item.c)}"
        class="reconteo-row-btn"
      >
        <div style="min-width:0;flex:1;">
          <div class="prod-desc line-clamp-2">${escapeHtml(item.d)}</div>
          <div class="prod-meta truncate"><span class="prod-code-mobile">${escapeHtml(item.c)}</span>${famRecHtml} · ${escapeHtml(item.u)} · <span style="color:var(--danger-text);font-weight:700;">📍 ${escapeHtml(ubics)}</span></div>
        </div>
        <span class="reconteo-badge">R2 →</span>
      </button>`;
  });

  html += '</div>';
  container.innerHTML = html;
}

/* ============================================================================
 * 9. PANEL DIVIDIDO (PC) / BOTTOM SHEET (MÓVIL) + TECLADO DIFERENCIADO
 * ============================================================================ */

const TITLE_CASE_ACRONYMS = new Set([
  'LED', 'PVC', 'EPP', 'UND', 'PAR', 'MTR', 'MTS', 'KG', 'GR', 'LT', 'ML', 'GL',
  'MM', 'CM', 'HP', 'W', 'V', 'AC', 'DC', 'E27', 'E14', 'T2', 'T4', 'S/M', 'C30',
  'IP65', 'USB', 'INOX', 'GALV', 'ABS', 'HDPE'
]);

/**
 * Convierte texto en MAYÚSCULAS a nombre propio / tipo oración legible SOLO para visualización,
 * conservando siglas técnicas/ferreteras y patrones como 7W, 50W, 3/4" o 1/2".
 */
function toDisplayTitleCase(str) {
  const raw = String(str === undefined || str === null ? '' : str).trim();
  if (!raw) return '';
  const tokens = raw.split(/(\s+)/);
  let seenWord = false;
  return tokens.map((tok) => {
    if (!tok || /^\s+$/.test(tok)) return tok;
    const isFirstWord = !seenWord;
    seenWord = true;
    // Separar signos de puntuación externos (paréntesis, comas)
    const m = tok.match(/^([("'\[¡¿]*)([^)"'\].,;:!?]+?)([)"'\].,;:!?]*)$/);
    const lead = m ? m[1] : '';
    const core = m ? m[2] : tok;
    const trail = m ? m[3] : '';
    const upper = core.toUpperCase();

    const isTechPattern =
      TITLE_CASE_ACRONYMS.has(upper) ||
      /^\d+(?:\.\d+)?[A-Z]{1,3}"?$/.test(upper) ||
      /^[A-Z]{1,3}\d+[A-Z0-9]*$/.test(upper) ||
      /^\d+\/\d+"?$/.test(upper);

    if (isTechPattern) {
      return lead + upper + trail;
    }

    const lower = core.toLowerCase();
    if (isFirstWord) {
      return lead + lower.charAt(0).toUpperCase() + lower.slice(1) + trail;
    }
    return lead + lower + trail;
  }).join('');
}

function applyPriceDelta(currentRaw, delta) {
  const d = Number(delta);
  if (!Number.isFinite(d)) return '0.00';
  const parsed = parseDraftPriceValue(currentRaw);
  const base = (parsed !== null && Number.isFinite(parsed) && parsed > 0) ? parsed : 0;
  const next = Math.max(0, roundNum(base + d, 2));
  return next.toFixed(2);
}

function roundToHalf(val) {
  const n = typeof val === 'number' ? val : Number(parseDraftPriceValue(val));
  if (!Number.isFinite(n) || n <= 0) return '0.00';
  return (Math.max(0, Math.round(n * 2) / 2)).toFixed(2);
}

function isExtremePriceChange(curPrice, newPrice) {
  const prev = Number(curPrice);
  const next = Number(newPrice);
  if (!Number.isFinite(prev) || prev <= 0 || !Number.isFinite(next) || next < 0) {
    return false;
  }
  return Math.abs(next - prev) / prev > 0.50 + 1e-9;
}

function renderZonasChips() {
  const container = document.getElementById('pinned-zonas-chips');
  if (!container) return;
  let html = '';
  state.zonas.forEach((z) => {
    const active = z === state.zonaActiva;
    html += `<button type="button" data-zona-chip="${escapeHtml(z)}" class="tonal-chip${active ? ' is-active' : ''}">${escapeHtml(toDisplayTitleCase(z))}</button>`;
  });
  container.innerHTML = html;
}

function setOrAddZona(nombre) {
  const clean = String(nombre || '').trim();
  if (!clean) return;
  if (!state.zonas.includes(clean)) {
    state.zonas.push(clean);
    localStorage.setItem(STORAGE_KEYS.ZONAS, JSON.stringify(state.zonas));
  }
  state.zonaActiva = clean;
  localStorage.setItem(STORAGE_KEYS.ZONA_ACTIVA, clean);
  renderZonasChips();
}

/**
 * Evalúa en vivo la expresión actual de cantidad (ej. "25", "5*12+4", "10+8") sin eval.
 * Si el usuario está a mitad de escribir un operador final ("5*12+"), previsualiza el
 * subtotal válido ("60") para la vista previa, marcando isComplete = false.
 */
function evaluatePinnedDraftExpr(exprStr) {
  const clean = String(exprStr || '').replace(/×/g, '*').replace(/\s+/g, '');
  if (!clean) {
    return { value: 0, hasValue: false, isComplete: false, formula: '' };
  }

  const direct = evaluarExpresionSegura(clean);
  if (direct !== null) {
    const isFormula = /[+\-*]/.test(clean.replace(/^-/, ''));
    return { value: direct, hasValue: true, isComplete: true, formula: isFormula ? clean : '' };
  }

  // Vista previa amigable mientras termina de escribir operador o punto final
  const trimmedOp = clean.replace(/[+\-*.]+$/, '');
  if (trimmedOp) {
    const partialVal = evaluarExpresionSegura(trimmedOp);
    if (partialVal !== null) {
      return { value: partialVal, hasValue: true, isComplete: false, formula: clean };
    }
  }

  return { value: 0, hasValue: false, isComplete: false, formula: clean };
}

function updateSaveButtonsUI(total, isSaving = false, label = '', opts = {}) {
  const numTotal = Number(total);
  const isPositive = Number.isFinite(numTotal) && numTotal > 0;
  const allowSave = !isSaving && (isPositive || Boolean(opts.allowExplicit));
  const displayVal = opts.displayVal !== undefined
    ? String(opts.displayVal)
    : (Number.isFinite(numTotal) ? formatQty(numTotal) : '0');

  const topLabel = label || (isSaving ? 'Guardando...' : `Guardar ${displayVal}`);
  const bottomLabel = label || (isSaving ? 'Guardando...' : `✓ Guardar ${displayVal}`);

  const btnTop = document.getElementById('btn-save-count-top');
  const btnBottom = document.getElementById('btn-panel-save');
  const btnKeypad = document.getElementById('btn-keypad-save');

  [
    { el: btnTop, text: topLabel },
    { el: btnBottom, text: bottomLabel },
    { el: btnKeypad, text: bottomLabel }
  ].forEach(({ el, text }) => {
    if (!el) return;
    el.textContent = text;
    el.disabled = !allowSave;
    el.classList.toggle('is-ready', !isSaving && isPositive);
    el.classList.toggle('is-saving', Boolean(isSaving));
  });
}

function isIncompleteQtyExpression(exprStr) {
  const clean = String(exprStr === undefined || exprStr === null ? '' : exprStr)
    .replace(/×/g, '*')
    .replace(/\s+/g, '');
  if (!clean) return false;
  return /[+\-*/.(]$/.test(clean);
}

function formatCompactDiffImpact(val) {
  const formatted = formatCurrencyPv(val);
  if (!formatted || formatted === '—') return '';
  return formatted.replace(/\.00$/, '');
}

function computeProjectedDiffInfo(item, ronda, exprValue) {
  const acum = state.acumuladoMap[item.c];
  const pendingByCode = getPendingByCode();
  const pend = pendingByCode[item.c] || null;
  const prevTotal = roundNum(
    (acum && Number(acum.n) > 0 ? Number(acum.t) : 0) + (pend ? Number(pend.t) : 0),
    4
  );
  const projectedTotal = roundNum(prevTotal + Number(exprValue || 0), 4);
  const sysNum = getNumericSystemStock(item);
  const activePrice = getItemActivePrice(item) || 0;
  const cls = classifyCountDiff(projectedTotal, sysNum, activePrice);
  return { prevTotal, addedValue: Number(exprValue || 0), projectedTotal, sysNum, activePrice, cls };
}

function resetPinnedDiffWarningStrip() {
  const diffWarnEl = document.getElementById('pinned-diff-warning');
  if (!diffWarnEl) return;
  diffWarnEl.className = 'diff-warning-strip';
  diffWarnEl.textContent = '';
  diffWarnEl.title = '';
}

function renderPinnedDiffWarningNow(expectedCode, expectedExpr) {
  const diffWarnEl = document.getElementById('pinned-diff-warning');
  if (!diffWarnEl || !state.pinned) return;
  if (state.pinned.item.c !== expectedCode || String(state.pinned.expr || '') !== String(expectedExpr || '')) {
    return;
  }
  const { item, ronda, expr, decWarning } = state.pinned;
  if (decWarning) {
    diffWarnEl.className = 'diff-warning-strip is-dec';
    diffWarnEl.textContent = decWarning;
    diffWarnEl.title = decWarning;
    return;
  }
  const canSeeStock = Boolean(state.session && state.session.ver_stock === true);
  if (!canSeeStock || !String(expr || '').trim() || isIncompleteQtyExpression(expr)) {
    resetPinnedDiffWarningStrip();
    return;
  }
  const ev = evaluatePinnedDraftExpr(expr);
  if (!ev.hasValue || !ev.isComplete || (ev.value === 0 && ronda < 2)) {
    resetPinnedDiffWarningStrip();
    return;
  }
  const info = computeProjectedDiffInfo(item, ronda, ev.value);
  const cls = info.cls;
  if (cls.level === 'crit' || cls.level === 'med') {
    const impactTxt = (cls.impact !== null && cls.impact > 0) ? ` · ${formatCompactDiffImpact(cls.impact)}` : '';
    const msg = cls.level === 'crit'
      ? `⚠ Posible tipeo: Sist ${formatQty(info.sysNum)} vs ${formatQty(info.projectedTotal)}${impactTxt}`
      : `Δ media: Sist ${formatQty(info.sysNum)} vs ${formatQty(info.projectedTotal)}${impactTxt}`;
    diffWarnEl.className = `diff-warning-strip is-${cls.level}`;
    diffWarnEl.textContent = msg;
    diffWarnEl.title = cls.tooltip || msg;
  } else {
    resetPinnedDiffWarningStrip();
  }
}

function getPriceSavedMeta(codigo, almacen) {
  if (!codigo || !almacen) return null;
  const key = `${String(codigo).trim()}|${String(almacen).trim().toUpperCase()}`;
  return (state.priceSavedAtMap && state.priceSavedAtMap[key]) || null;
}

function setPriceSavedMeta(codigo, almacen, price, justSaved = false) {
  if (!codigo || !almacen) return;
  if (!state.priceSavedAtMap) state.priceSavedAtMap = {};
  const key = `${String(codigo).trim()}|${String(almacen).trim().toUpperCase()}`;
  state.priceSavedAtMap[key] = {
    time: formatHoraCorta(nowPeruString()),
    price: roundNum(Number(price), 2),
    justSaved: Boolean(justSaved)
  };
}

function hasPendingOfflinePriceForItem(codigo, almacen) {
  if (!Array.isArray(state.txQueue) || !state.txQueue.length) return false;
  const code = String(codigo || '').trim();
  const alm = String(almacen || '').trim().toUpperCase();
  return state.txQueue.some((tx) => {
    if (!tx || String(tx.codigo || '').trim() !== code) return false;
    const txPrice = Number(tx.precio);
    if (!Number.isFinite(txPrice) || txPrice <= 0) return false;
    const txStore = String(tx.almacen_precio || tx.almacen || '').trim().toUpperCase();
    return !alm || !txStore || txStore === alm;
  });
}

/**
 * Determina el estado visual explícito del editor inline S/ comparando el valor
 * del <input> contra el precio guardado (`savedPrice`).
 * Retorna status: 'saving' | 'error' | 'pending_sync' | 'grabado' | 'sin_guardar' | 'sin_precio' | 'invalido'
 */
function getInlinePriceEditorState(savedPrice, inputRaw, opts = {}) {
  const savedNum = Number(savedPrice);
  const hasSaved = Number.isFinite(savedNum) && savedNum > 0;
  const savedRounded = hasSaved ? roundNum(savedNum, 2) : 0;

  const rawStr = String(inputRaw === undefined || inputRaw === null ? '' : inputRaw).trim();
  const parsed = parseDraftPriceValue(rawStr);
  const hasValidInput = parsed !== null && Number.isFinite(parsed) && parsed > 0;
  const inputMatchesSaved = hasSaved && hasValidInput && Math.abs(parsed - savedRounded) < 0.005;

  if (opts.saving) {
    return {
      status: 'saving',
      hasSaved,
      savedPrice: savedRounded,
      inputPrice: hasValidInput ? parsed : null,
      isDirty: false,
      canSave: false
    };
  }
  if (opts.error) {
    return {
      status: 'error',
      hasSaved,
      savedPrice: savedRounded,
      inputPrice: hasValidInput ? parsed : null,
      isDirty: hasValidInput && !inputMatchesSaved,
      canSave: hasValidInput && !inputMatchesSaved
    };
  }
  if (opts.pendingSync) {
    return {
      status: 'pending_sync',
      hasSaved,
      savedPrice: savedRounded,
      inputPrice: hasValidInput ? parsed : null,
      isDirty: false,
      canSave: false
    };
  }
  if (!rawStr) {
    return {
      status: hasSaved ? 'sin_guardar' : 'sin_precio',
      hasSaved,
      savedPrice: savedRounded,
      inputPrice: null,
      isDirty: false,
      canSave: false
    };
  }
  if (!hasValidInput) {
    return {
      status: 'invalido',
      hasSaved,
      savedPrice: savedRounded,
      inputPrice: null,
      isDirty: true,
      canSave: false
    };
  }
  if (inputMatchesSaved) {
    return {
      status: 'grabado',
      hasSaved,
      savedPrice: savedRounded,
      inputPrice: parsed,
      isDirty: false,
      canSave: false
    };
  }
  return {
    status: 'sin_guardar',
    hasSaved,
    savedPrice: savedRounded,
    inputPrice: parsed,
    isDirty: true,
    canSave: true
  };
}

function updatePinnedLiveTotalsUI() {
  if (!state.pinned) return;
  const { item, ronda, expr } = state.pinned;
  const ev = evaluatePinnedDraftExpr(expr);
  const displayVal = ev.hasValue ? formatQty(ev.value) : '0';

  if (ev.hasValue && item.dec === 0 && !Number.isInteger(ev.value)) {
    state.pinned.decWarning = `⚠ Unidad ${item.u}: solo enteros (total ${displayVal})`;
  } else {
    state.pinned.decWarning = '';
  }

  const warnEl = document.getElementById('pinned-dec-warning');
  if (warnEl) {
    warnEl.classList.add('hidden');
    warnEl.textContent = '';
  }

  // Cancelar debounce previo de la franja fija de 22px (sin saltos de layout)
  if (state.diffWarningTimer) {
    clearTimeout(state.diffWarningTimer);
    state.diffWarningTimer = null;
  }

  if (state.pinned.decWarning) {
    renderPinnedDiffWarningNow(item.c, expr);
  } else {
    const canSeeStock = Boolean(state.session && state.session.ver_stock === true);
    const incomplete = isIncompleteQtyExpression(expr);
    if (!canSeeStock || !String(expr || '').trim() || incomplete || !ev.hasValue || !ev.isComplete || (ev.value === 0 && ronda < 2)) {
      resetPinnedDiffWarningStrip();
    } else {
      const codeSnap = item.c;
      const exprSnap = String(expr || '');
      state.diffWarningTimer = setTimeout(() => {
        state.diffWarningTimer = null;
        renderPinnedDiffWarningNow(codeSnap, exprSnap);
      }, 420);
    }
  }

  document.getElementById('pinned-total-display').textContent = displayVal;

  const isExplicitZeroReconteo = ronda >= 2 && String(expr || '').trim() === '0';
  const allowExplicit = isExplicitZeroReconteo || (ev.isComplete && ev.value < 0 && ronda === 1);
  const numericTotal = ev.hasValue ? ev.value : 0;
  updateSaveButtonsUI(numericTotal, Boolean(state.isSavingCount), '', {
    allowExplicit,
    displayVal
  });
}

/**
 * Sincroniza el botón discreto "Nota", su punto indicador y el input delgado colapsable.
 */
function syncPinnedNotaUI(focusInput = false) {
  const btnNota = document.getElementById('btn-panel-nota');
  const dotEl = document.getElementById('panel-nota-dot');
  const boxEl = document.getElementById('pinned-nota-box');
  const inputEl = document.getElementById('pinned-nota-input');
  if (!btnNota || !dotEl || !boxEl || !inputEl) return;

  if (!state.pinned) {
    inputEl.value = '';
    boxEl.classList.add('hidden');
    dotEl.classList.add('hidden');
    btnNota.classList.remove('is-open', 'has-nota');
    return;
  }

  const notaStr = String(state.pinned.nota || '');
  const hasNota = notaStr.trim().length > 0;
  const isOpen = Boolean(state.pinned.notaOpen);

  if (inputEl.value !== notaStr) {
    inputEl.value = notaStr;
  }
  boxEl.classList.toggle('hidden', !isOpen);
  dotEl.classList.toggle('hidden', !hasNota);
  btnNota.classList.toggle('is-open', isOpen);
  btnNota.classList.toggle('has-nota', hasNota);

  if (focusInput && isOpen) {
    requestAnimationFrame(() => {
      inputEl.focus();
      const len = inputEl.value.length;
      try { inputEl.setSelectionRange(len, len); } catch (_) { }
    });
  }
}

function createEmptyPriceIAState() {
  return {
    scope: state.lastPriceIAScope === 'arequipa' ? 'arequipa' : 'peru',
    loading: false,
    data: null,
    error: '',
    errorCode: '',
    selectedIdx: -1,
    manualOpen: false
  };
}

function isPackUnitDetected(unidadDetectada, skuUnit) {
  const det = String(unidadDetectada || '').trim().toUpperCase();
  const sku = String(skuUnit || 'UND').trim().toUpperCase();
  if (!det) return false;
  const packRe = /\b(PACK|CAJA|CJ|DOCENA|DOC|BOLSA|BLISTER|JUEGO|JGO|KIT|PAR|PAQUETE|PKT|CIENT|MILLAR)\b|(?:\bX\s*(?:[2-9]|\d{2,})\b)/i;
  const skuSingle = /^(UND|UNID|UNIDAD|PZA|PIEZA|MT|METRO|KG|LT|GLN)$/.test(sku);
  return skuSingle && packRe.test(det);
}

function selectPriceIAValue(val, selectedIdx = -1) {
  if (!state.pinned) return;
  const num = roundNum(Number(val), 2);
  if (!isFinite(num) || num <= 0) return;
  state.pinned.precioDraft = num.toFixed(2);
  state.pinned.precioDirty = true;
  if (!state.pinned.priceIA) state.pinned.priceIA = createEmptyPriceIAState();
  state.pinned.priceIA.selectedIdx = selectedIdx;
  syncPinnedPrecioUI(false);
}

async function fetchPreciosMercadoIA(forzarRecarga = false) {
  if (!state.isDesktop) return;
  if (!state.pinned || !state.session || !canUserEditStorePrice()) return;
  if (!state.pinned.priceIA) state.pinned.priceIA = createEmptyPriceIAState();
  const pIA = state.pinned.priceIA;
  if (pIA.loading) return;

  const codigo = state.pinned.item.c;
  const scope = pIA.scope === 'arequipa' ? 'arequipa' : 'peru';

  if (!navigator.onLine) {
    pIA.error = 'Sin conexión a internet para consultar precios IA.';
    pIA.errorCode = 'OFFLINE';
    pIA.data = null;
    syncPinnedPrecioUI(false);
    return;
  }

  pIA.loading = true;
  pIA.error = '';
  pIA.errorCode = '';
  pIA.selectedIdx = -1;
  syncPinnedPrecioUI(false);

  try {
    const res = await callGasApi('buscar_precios_mercado_ia', {
      codigo,
      scope,
      forzar_recarga: Boolean(forzarRecarga)
    });

    if (!state.pinned || state.pinned.item.c !== codigo) return;
    if (!state.pinned.priceIA) state.pinned.priceIA = createEmptyPriceIAState();

    if (!res || !res.ok) {
      state.pinned.priceIA.loading = false;
      state.pinned.priceIA.data = null;
      state.pinned.priceIA.errorCode = (res && res.codigo_error) || 'API_ERROR';
      state.pinned.priceIA.error = (res && res.error) || 'No se pudieron obtener precios de mercado.';
      syncPinnedPrecioUI(false);
      return;
    }

    state.pinned.priceIA.loading = false;
    state.pinned.priceIA.data = res;
    state.pinned.priceIA.error = '';
    state.pinned.priceIA.errorCode = '';
    state.pinned.priceIA.selectedIdx = -1;
    syncPinnedPrecioUI(false);
  } catch (err) {
    if (!state.pinned || state.pinned.item.c !== codigo) return;
    if (!state.pinned.priceIA) state.pinned.priceIA = createEmptyPriceIAState();
    state.pinned.priceIA.loading = false;
    state.pinned.priceIA.data = null;
    state.pinned.priceIA.errorCode = 'NETWORK_ERROR';
    state.pinned.priceIA.error = (err && err.message) ? err.message : 'Error al consultar precios IA.';
    syncPinnedPrecioUI(false);
  }
}

function renderPriceIAResults(containerEl, item, curPrice, parsedDraft) {
  if (!containerEl || !state.pinned) return;
  const pIA = state.pinned.priceIA || createEmptyPriceIAState();
  containerEl.innerHTML = '';

  const showBox = Boolean(pIA.loading || pIA.error || pIA.data);
  containerEl.classList.toggle('hidden', !showBox);
  if (!showBox) return;

  if (pIA.loading) {
    const loadEl = document.createElement('div');
    loadEl.className = 'precio-ai-meta-row';
    loadEl.textContent = pIA.scope === 'arequipa'
      ? 'Analizando foto y buscando precios en Arequipa / Perú...'
      : 'Analizando foto y buscando precios en Perú...';
    containerEl.appendChild(loadEl);
    return;
  }

  const googleLinks = buildRetailSearchLinks(cleanProductSearchText(item), item);
  const googlePeruUrl = googleLinks.length ? googleLinks[0].url : '';

  if (pIA.error) {
    const errBox = document.createElement('div');
    errBox.className = 'precio-ai-error';
    const errText = document.createElement('div');
    errText.textContent = pIA.error;
    errBox.appendChild(errText);
    if (googlePeruUrl) {
      const fb = document.createElement('a');
      fb.href = googlePeruUrl;
      fb.target = '_blank';
      fb.rel = 'noopener noreferrer';
      fb.className = 'precio-ai-fallback-link';
      fb.textContent = 'Abrir Google Perú';
      errBox.appendChild(fb);
    }
    containerEl.appendChild(errBox);
    return;
  }

  const data = pIA.data;
  if (!data) return;

  // Meta row: identificación foto + chip Foto/Texto + chip Cache
  const metaRow = document.createElement('div');
  metaRow.className = 'precio-ai-meta-row';

  const srcChip = document.createElement('span');
  srcChip.className = 'precio-ai-chip';
  srcChip.textContent = data.uso_foto ? 'Foto analizada' : 'Solo texto';
  metaRow.appendChild(srcChip);

  if (data.desde_cache) {
    const cacheChip = document.createElement('span');
    cacheChip.className = 'precio-ai-chip';
    cacheChip.appendChild(document.createTextNode('Cache · '));
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'precio-ai-chip-btn';
    refreshBtn.dataset.aiAction = 'refresh';
    refreshBtn.textContent = '↻ Actualizar';
    cacheChip.appendChild(refreshBtn);
    metaRow.appendChild(cacheChip);
  }

  if (data.identificacion_foto) {
    const idTxt = document.createElement('span');
    idTxt.textContent = data.identificacion_foto;
    metaRow.appendChild(idTxt);
  }
  containerEl.appendChild(metaRow);

  if (data.alerta_foto_vs_texto) {
    const alertEl = document.createElement('div');
    alertEl.className = 'precio-ai-alert';
    alertEl.textContent = '⚠ ' + data.alerta_foto_vs_texto;
    containerEl.appendChild(alertEl);
  }

  const opciones = Array.isArray(data.opciones) ? data.opciones : [];
  if (opciones.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'precio-ai-meta-row';
    emptyEl.textContent = 'Sin precios exactos verificados para este artículo.';
    containerEl.appendChild(emptyEl);
    if (googlePeruUrl) {
      const fb = document.createElement('a');
      fb.href = googlePeruUrl;
      fb.target = '_blank';
      fb.rel = 'noopener noreferrer';
      fb.className = 'precio-ai-fallback-link';
      fb.textContent = 'Abrir Google Perú';
      containerEl.appendChild(fb);
    }
  } else {
    const cardsWrap = document.createElement('div');
    cardsWrap.className = 'precio-ai-cards';
    const skuUnit = getProductSearchUnit(item);

    opciones.forEach((op, idx) => {
      const pVal = Number(op.precio_soles);
      if (!isFinite(pVal) || pVal <= 0) return;

      const card = document.createElement('div');
      const isSelected = pIA.selectedIdx === idx || (pIA.selectedIdx === -1 && parsedDraft !== null && Math.abs(parsedDraft - pVal) < 0.005);
      card.className = 'precio-ai-card' + (isSelected ? ' is-selected' : '');
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.dataset.aiOptionIdx = String(idx);
      card.dataset.aiPrice = pVal.toFixed(2);

      const left = document.createElement('div');
      left.className = 'precio-ai-card-left';

      const top = document.createElement('div');
      top.className = 'precio-ai-card-top tabular-nums';
      top.textContent = `${op.tienda || 'Tienda'} · S/ ${pVal.toFixed(2)}`;

      if (op.es_oferta_tarjeta) {
        const bCard = document.createElement('span');
        bCard.className = 'precio-ai-badge precio-ai-badge--warn';
        bCard.textContent = 'Tarjeta';
        top.appendChild(bCard);
      }
      if (isPackUnitDetected(op.unidad_detectada, skuUnit)) {
        const bPack = document.createElement('span');
        bPack.className = 'precio-ai-badge precio-ai-badge--warn';
        bPack.textContent = 'Pack?';
        top.appendChild(bPack);
      }
      left.appendChild(top);

      if (op.titulo || op.unidad_detectada) {
        const tit = document.createElement('div');
        tit.className = 'precio-ai-card-title';
        tit.textContent = [op.titulo, op.unidad_detectada ? `[${op.unidad_detectada}]` : ''].filter(Boolean).join(' ');
        left.appendChild(tit);
      }

      card.appendChild(left);

      if (op.url_ref && /^https?:\/\//i.test(op.url_ref)) {
        const ext = document.createElement('a');
        ext.href = op.url_ref;
        ext.target = '_blank';
        ext.rel = 'noopener noreferrer';
        ext.className = 'precio-ai-ext-link';
        ext.title = 'Ver publicación';
        ext.textContent = '↗';
        card.appendChild(ext);
      }

      cardsWrap.appendChild(card);
    });
    containerEl.appendChild(cardsWrap);
  }

  // Pills rápidas + ajuste +/- 0.50 + indicador Δ%
  const rango = data.rango;
  const activeDraft = (parsedDraft !== null && isFinite(parsedDraft) && parsedDraft > 0) ? parsedDraft : null;
  if (rango || activeDraft !== null) {
    const pillsRow = document.createElement('div');
    pillsRow.className = 'precio-ai-pills-row tabular-nums';

    const makePill = (label, action, value) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'precio-ai-pill';
      btn.dataset.aiPill = action;
      if (value !== undefined) btn.dataset.aiPrice = String(value);
      btn.textContent = label;
      return btn;
    };

    if (rango && isFinite(Number(rango.min))) {
      pillsRow.appendChild(makePill(`Mín. S/ ${Number(rango.min).toFixed(2)}`, 'min', rango.min));
    }
    if (rango && isFinite(Number(rango.mediana))) {
      pillsRow.appendChild(makePill(`Mediana S/ ${Number(rango.mediana).toFixed(2)}`, 'mediana', rango.mediana));
    }
    pillsRow.appendChild(makePill('-5% ferretería', 'minus5'));
    pillsRow.appendChild(makePill('Redond. S/ 0.50', 'round050'));
    pillsRow.appendChild(makePill('-0.50', 'step-minus'));
    pillsRow.appendChild(makePill('+0.50', 'step-plus'));

    if (curPrice !== null && curPrice > 0 && activeDraft !== null) {
      const diffPct = ((activeDraft - curPrice) / curPrice) * 100;
      const absPct = Math.abs(diffPct);
      const tag = absPct <= 5 ? 'En línea' : (diffPct > 5 ? 'Alto' : 'Bajo');
      const deltaEl = document.createElement('span');
      deltaEl.className = 'precio-ai-delta ' + (absPct <= 5 ? 'precio-ai-delta--ok' : (diffPct > 5 ? 'precio-ai-delta--high' : 'precio-ai-delta--low'));
      const sign = diffPct > 0 ? '+' : '';
      deltaEl.textContent = `Δ ${sign}${diffPct.toFixed(0)}% · ${tag}`;
      pillsRow.appendChild(deltaEl);
    }

    containerEl.appendChild(pillsRow);
  }

  if (data.nota_mercado) {
    const notaEl = document.createElement('p');
    notaEl.className = 'retail-micro-note';
    notaEl.textContent = data.nota_mercado;
    containerEl.appendChild(notaEl);
  }
}

function renderCompactPriceRefLinks(containerEl, item) {
  if (!containerEl) return;
  containerEl.innerHTML = '';
  if (!item) return;
  const links = buildRetailSearchLinks(cleanProductSearchText(item), item);
  const shortLabels = {
    google: 'Google',
    promart: 'Promart',
    sodimac: 'Sodimac'
  };
  const makeChip = (text, url) => {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'price-ref-chip';
    a.textContent = text;
    return a;
  };
  links.forEach((lk) => {
    if (!shortLabels[lk.key]) return;
    containerEl.appendChild(makeChip(shortLabels[lk.key], lk.url));
  });
  if (links.urlLens) {
    containerEl.appendChild(makeChip('Lens', links.urlLens));
  }
}

/**
 * Sincroniza el botón compacto "S/", la clase .is-editing-price (oculta Voz IA),
 * la pill "🔍 S/" de cabecera (solo PC sin precio) y el cajón inline manual-primero.
 */
function syncPinnedPrecioUI(focusInput = false) {
  const panelEl = document.getElementById('pinned-panel');
  const headerBadgeEl = document.getElementById('pinned-header-price-badge');
  const btnPrecio = document.getElementById('btn-panel-precio');
  const btnHeaderIA = document.getElementById('btn-pinned-price-ia');
  const labelBtnEl = document.getElementById('panel-precio-label');
  const dotEl = document.getElementById('panel-precio-dot');
  const boxEl = document.getElementById('pinned-precio-box');
  const storeLabelEl = document.getElementById('pinned-precio-store-label');
  const supSwitchEl = document.getElementById('pinned-precio-sup-switch');
  const statePillEl = document.getElementById('pinned-precio-actual-badge');
  const diffHintEl = document.getElementById('pinned-precio-diff-hint');
  const refBlockEl = document.getElementById('pinned-price-ref-block');
  const scopeSwitchEl = document.getElementById('pinned-ai-scope-switch');
  const aiBtnEl = document.getElementById('btn-buscar-precios-ia');
  const aiBtnLblEl = document.getElementById('btn-buscar-precios-ia-label');
  const aiResultsEl = document.getElementById('pinned-ai-results');
  const inlineLinksEl = document.getElementById('pinned-retail-chips-inline');
  const retailDrawerEl = document.getElementById('pinned-retail-search');
  const inputEl = document.getElementById('pinned-precio-input');
  const saveBtnEl = document.getElementById('btn-save-inline-precio');

  if (!btnPrecio || !labelBtnEl || !dotEl || !boxEl || !storeLabelEl || !supSwitchEl || !inputEl || !saveBtnEl) {
    return;
  }

  if (!state.pinned) {
    if (panelEl) panelEl.classList.remove('is-editing-price');
    if (headerBadgeEl) headerBadgeEl.classList.add('hidden');
    btnPrecio.classList.add('hidden');
    btnPrecio.classList.remove('is-open', 'has-precio');
    if (btnHeaderIA) {
      btnHeaderIA.classList.add('hidden');
      btnHeaderIA.classList.remove('is-open');
    }
    if (refBlockEl) refBlockEl.classList.add('hidden');
    if (aiResultsEl) aiResultsEl.classList.add('hidden');
    if (inlineLinksEl) inlineLinksEl.innerHTML = '';
    if (retailDrawerEl) retailDrawerEl.classList.add('hidden');
    dotEl.classList.add('hidden');
    boxEl.classList.add('hidden');
    inputEl.value = '';
    return;
  }

  const targetStore = state.pinned.precioAlmacen || getDefaultPriceStoreForSession();
  state.pinned.precioAlmacen = targetStore;
  const curPrice = getItemStorePrice(state.pinned.item, targetStore);
  const hasExistingPrice = curPrice !== null && curPrice > 0;

  // Badge compacto de precio siempre visible en cabecera (incluso con S/ cerrado)
  if (headerBadgeEl) {
    const activeHdrPrice = hasExistingPrice ? curPrice : getItemActivePrice(state.pinned.item);
    const hasHdrPrice = activeHdrPrice !== null && activeHdrPrice > 0;
    headerBadgeEl.classList.remove('hidden');
    headerBadgeEl.classList.toggle('badge-header-price--empty', !hasHdrPrice);
    headerBadgeEl.textContent = hasHdrPrice ? `S/ ${Number(activeHdrPrice).toFixed(2)}` : 'Sin precio';
    headerBadgeEl.title = canUserEditStorePrice()
      ? (hasHdrPrice ? `Precio guardado: S/ ${Number(activeHdrPrice).toFixed(2)} (toca para editar)` : 'Sin precio guardado (toca para agregar)')
      : (hasHdrPrice ? `Precio guardado: S/ ${Number(activeHdrPrice).toFixed(2)}` : 'Sin precio guardado');
  }

  if (!canUserEditStorePrice()) {
    if (panelEl) panelEl.classList.remove('is-editing-price');
    btnPrecio.classList.add('hidden');
    btnPrecio.classList.remove('is-open', 'has-precio');
    if (btnHeaderIA) {
      btnHeaderIA.classList.add('hidden');
      btnHeaderIA.classList.remove('is-open');
    }
    if (refBlockEl) refBlockEl.classList.add('hidden');
    if (aiResultsEl) aiResultsEl.classList.add('hidden');
    if (inlineLinksEl) inlineLinksEl.innerHTML = '';
    if (retailDrawerEl) retailDrawerEl.classList.add('hidden');
    dotEl.classList.add('hidden');
    boxEl.classList.add('hidden');
    inputEl.value = '';
    return;
  }

  btnPrecio.classList.remove('hidden');

  if (!state.pinned.priceIA) state.pinned.priceIA = createEmptyPriceIAState();
  const pIA = state.pinned.priceIA;

  const isSup = Boolean(state.session && state.session.rol === 'SUPERVISOR');
  const isT4 = targetStore === 'TIENDA_4_PERFILES';
  const isOpen = Boolean(state.pinned.precioOpen);
  const draftStr = String(state.pinned.precioDraft || '');
  const savedMeta = getPriceSavedMeta(state.pinned.item.c, targetStore);
  const isPendingSync = !state.pinned.precioSaving && !state.pinned.precioError && hasPendingOfflinePriceForItem(state.pinned.item.c, targetStore);

  const editorState = getInlinePriceEditorState(curPrice, draftStr, {
    saving: Boolean(state.pinned.precioSaving),
    error: Boolean(state.pinned.precioError),
    pendingSync: isPendingSync
  });
  const justSaved = editorState.status === 'grabado' && Boolean(state.pinned.precioJustSaved);
  const visualKey = justSaved ? 'saved_just_now' : editorState.status;

  // Ocultar Voz IA (y en móvil el teclado numérico de cantidad) mientras el editor inline está abierto
  if (panelEl) {
    panelEl.classList.toggle('is-editing-price', isOpen);
  }

  // Botón inferior compacto: siempre etiqueta corta "S/"
  labelBtnEl.textContent = 'S/';
  btnPrecio.title = 'Poner / editar precio';
  btnPrecio.classList.toggle('has-precio', hasExistingPrice || (editorState.inputPrice !== null && editorState.inputPrice > 0));
  btnPrecio.classList.toggle('is-open', isOpen);
  dotEl.classList.toggle('hidden', editorState.status !== 'sin_guardar');
  boxEl.classList.toggle('hidden', !isOpen);

  // Actualizar borde / fondo del panel según el estado explícito
  boxEl.className = `precio-collapse-box is-state-${visualKey}${isOpen ? '' : ' hidden'}`;

  // Botón extra "🔍 S/" en cabecera: oculto en móvil y oculto cuando el ítem ya tiene precio en PC
  const showHeaderRefBtn = Boolean(state.isDesktop && !hasExistingPrice);
  if (btnHeaderIA) {
    btnHeaderIA.classList.toggle('hidden', !showHeaderRefBtn);
    btnHeaderIA.classList.toggle('is-open', isOpen && showHeaderRefBtn);
  }

  storeLabelEl.textContent = isT4 ? 'Precio T4' : 'Precio T2';

  // Pill de estado y micro-texto explicativo
  if (statePillEl) {
    statePillEl.className = `precio-state-pill is-${visualKey} tabular-nums`;
    if (visualKey === 'saving') {
      statePillEl.textContent = 'Grabando...';
    } else if (visualKey === 'error') {
      statePillEl.textContent = 'No se guardó · Reintentar';
    } else if (visualKey === 'pending_sync') {
      statePillEl.textContent = 'Pendiente de sync';
    } else if (visualKey === 'saved_just_now') {
      statePillEl.textContent = savedMeta && savedMeta.time ? `✓ Grabado ${savedMeta.time}` : '✓ Grabado';
    } else if (visualKey === 'grabado') {
      statePillEl.textContent = savedMeta && savedMeta.time ? `● Grabado · Hoy ${savedMeta.time}` : '● Grabado';
    } else if (visualKey === 'sin_guardar') {
      statePillEl.textContent = '● Sin guardar';
    } else if (visualKey === 'invalido') {
      statePillEl.textContent = 'Precio inválido';
    } else {
      statePillEl.textContent = 'Sin precio';
    }
  }

  if (diffHintEl) {
    let hintText = '';
    const extremeConfirm = state.pinned.precioConfirmExtreme;
    if (extremeConfirm && editorState.inputPrice !== null && Math.abs(editorState.inputPrice - extremeConfirm.newPrice) < 0.005) {
      hintText = `¿Seguro? S/ ${extremeConfirm.oldPrice.toFixed(2)} → S/ ${extremeConfirm.newPrice.toFixed(2)} · Toca Confirmar`;
    } else if (visualKey === 'error') {
      hintText = String(state.pinned.precioError || 'No se pudo guardar en el servidor. Reintenta.');
    } else if (visualKey === 'pending_sync') {
      hintText = 'Hay un cambio de precio en la cola local esperando sincronizar.';
    } else if (visualKey === 'sin_guardar') {
      if (editorState.inputPrice !== null && editorState.hasSaved) {
        hintText = `Antes: S/ ${editorState.savedPrice.toFixed(2)} → Nuevo: S/ ${editorState.inputPrice.toFixed(2)} (pulsa Grabar)`;
      } else if (editorState.inputPrice !== null) {
        hintText = `Nuevo: S/ ${editorState.inputPrice.toFixed(2)} (pulsa Grabar)`;
      } else if (editorState.hasSaved) {
        hintText = `Actual guardado: S/ ${editorState.savedPrice.toFixed(2)} (escribe un nuevo valor)`;
      }
    } else if (visualKey === 'invalido') {
      hintText = 'Ingresa un monto válido mayor a S/ 0.00.';
    } else if (visualKey === 'saved_just_now') {
      hintText = `Precio guardado: S/ ${editorState.savedPrice.toFixed(2)}.`;
    } else if (visualKey === 'grabado' && savedMeta && savedMeta.time) {
      hintText = `Guardado hoy a las ${savedMeta.time}.`;
    }
    diffHintEl.textContent = hintText;
    diffHintEl.className = `precio-diff-hint is-${extremeConfirm ? 'error' : visualKey}${hintText ? '' : ' hidden'}`;
  }

  supSwitchEl.classList.toggle('hidden', !isSup);
  if (isSup) {
    supSwitchEl.querySelectorAll('[data-price-store]').forEach((chip) => {
      chip.classList.toggle('is-active', chip.getAttribute('data-price-store') === targetStore);
    });
  }

  // Bloque de búsqueda de referencia: diminuto, SOLO PC (>= 900px) y SOLO si no tiene precio (<= 0)
  const showPriceRefBlock = Boolean(state.isDesktop && isOpen && !hasExistingPrice);
  if (refBlockEl) {
    refBlockEl.classList.toggle('hidden', !showPriceRefBlock);
  }

  if (showPriceRefBlock) {
    if (scopeSwitchEl) {
      scopeSwitchEl.querySelectorAll('[data-ai-scope]').forEach((chip) => {
        chip.classList.toggle('is-active', chip.getAttribute('data-ai-scope') === pIA.scope);
      });
    }
    if (aiBtnEl && aiBtnLblEl) {
      aiBtnEl.disabled = Boolean(pIA.loading);
      aiBtnLblEl.textContent = pIA.loading ? 'Buscando...' : 'Buscar IA';
    }
    if (inlineLinksEl) {
      renderCompactPriceRefLinks(inlineLinksEl, state.pinned.item);
    }
    if (aiResultsEl) {
      renderPriceIAResults(aiResultsEl, state.pinned.item, curPrice, editorState.inputPrice);
    }
    if (retailDrawerEl) {
      retailDrawerEl.classList.toggle('hidden', !pIA.manualOpen);
      if (pIA.manualOpen) {
        updateRetailSearchPanel('pinned-retail', state.pinned.item, false);
      }
    }
  } else {
    if (aiResultsEl) aiResultsEl.classList.add('hidden');
    if (retailDrawerEl) retailDrawerEl.classList.add('hidden');
  }

  if (inputEl.value !== draftStr) {
    inputEl.value = draftStr;
  }
  inputEl.placeholder = hasExistingPrice ? curPrice.toFixed(2) : '0.00';

  // Botón Grabar según estado explícito (sincroniza botón inline + tecla del keypad PRECIO + barra inferior)
  const priceKeySaveBtn = document.getElementById('btn-price-keypad-save-key');
  const priceFooterEl = document.getElementById('price-keypad-footer');
  const priceFooterTextEl = document.getElementById('price-keypad-footer-text');
  const priceConfirmBtn = document.getElementById('btn-price-keypad-confirm');
  const priceCancelBtn = document.getElementById('btn-price-keypad-cancel');
  const extremeConfirm = state.pinned.precioConfirmExtreme && editorState.inputPrice !== null &&
    Math.abs(editorState.inputPrice - state.pinned.precioConfirmExtreme.newPrice) < 0.005
    ? state.pinned.precioConfirmExtreme
    : null;

  saveBtnEl.classList.remove('is-ready', 'is-error');
  if (priceKeySaveBtn) priceKeySaveBtn.classList.remove('is-error');
  if (visualKey === 'saving') {
    saveBtnEl.disabled = true;
    saveBtnEl.textContent = 'Grabando...';
    if (priceKeySaveBtn) { priceKeySaveBtn.disabled = true; priceKeySaveBtn.textContent = '...'; }
  } else if (extremeConfirm) {
    saveBtnEl.disabled = false;
    saveBtnEl.textContent = 'Confirmar';
    saveBtnEl.classList.add('is-error');
    if (priceKeySaveBtn) { priceKeySaveBtn.disabled = false; priceKeySaveBtn.textContent = 'OK?'; priceKeySaveBtn.classList.add('is-error'); }
  } else if (visualKey === 'error') {
    saveBtnEl.disabled = !(editorState.inputPrice !== null && editorState.inputPrice > 0);
    saveBtnEl.textContent = 'Reintentar';
    if (!saveBtnEl.disabled) saveBtnEl.classList.add('is-error');
    if (priceKeySaveBtn) {
      priceKeySaveBtn.disabled = saveBtnEl.disabled;
      priceKeySaveBtn.textContent = 'Reint.';
      if (!saveBtnEl.disabled) priceKeySaveBtn.classList.add('is-error');
    }
  } else if (visualKey === 'sin_guardar' && editorState.canSave && editorState.inputPrice !== null) {
    saveBtnEl.disabled = false;
    saveBtnEl.textContent = `Grabar S/ ${editorState.inputPrice.toFixed(2)}`;
    saveBtnEl.classList.add('is-ready');
    if (priceKeySaveBtn) { priceKeySaveBtn.disabled = false; priceKeySaveBtn.textContent = 'Grabar'; }
  } else if (visualKey === 'grabado' || visualKey === 'saved_just_now') {
    saveBtnEl.disabled = true;
    saveBtnEl.textContent = 'Grabado';
    if (priceKeySaveBtn) { priceKeySaveBtn.disabled = true; priceKeySaveBtn.textContent = '✓ OK'; }
  } else if (visualKey === 'pending_sync') {
    saveBtnEl.disabled = true;
    saveBtnEl.textContent = 'Pendiente';
    if (priceKeySaveBtn) { priceKeySaveBtn.disabled = true; priceKeySaveBtn.textContent = 'Sync'; }
  } else {
    saveBtnEl.disabled = true;
    saveBtnEl.textContent = hasExistingPrice ? 'Sin cambios' : 'Grabar';
    if (priceKeySaveBtn) { priceKeySaveBtn.disabled = true; priceKeySaveBtn.textContent = 'Grabar'; }
  }

  if (priceFooterEl && priceFooterTextEl && priceConfirmBtn && priceCancelBtn) {
    priceFooterEl.classList.remove('is-extreme', 'is-saved');
    if (extremeConfirm) {
      priceFooterEl.classList.add('is-extreme');
      priceFooterTextEl.textContent = `¿Seguro? S/ ${extremeConfirm.oldPrice.toFixed(2)} → S/ ${extremeConfirm.newPrice.toFixed(2)}`;
      priceConfirmBtn.classList.remove('hidden');
      priceCancelBtn.classList.remove('hidden');
    } else if (visualKey === 'saved_just_now') {
      priceFooterEl.classList.add('is-saved');
      priceFooterTextEl.textContent = savedMeta && savedMeta.time ? `✓ Grabado ${savedMeta.time} · S/ ${editorState.savedPrice.toFixed(2)}` : `✓ Grabado S/ ${editorState.savedPrice.toFixed(2)}`;
      priceConfirmBtn.classList.add('hidden');
      priceCancelBtn.classList.add('hidden');
    } else if (visualKey === 'saving') {
      priceFooterTextEl.textContent = 'Grabando precio en servidor...';
      priceConfirmBtn.classList.add('hidden');
      priceCancelBtn.classList.add('hidden');
    } else if (visualKey === 'error') {
      priceFooterEl.classList.add('is-extreme');
      priceFooterTextEl.textContent = 'No se guardó · Reintentar';
      priceConfirmBtn.classList.add('hidden');
      priceCancelBtn.classList.add('hidden');
    } else if (visualKey === 'sin_guardar' && editorState.inputPrice !== null) {
      priceFooterTextEl.textContent = editorState.hasSaved
        ? `Antes S/ ${editorState.savedPrice.toFixed(2)} → Nuevo S/ ${editorState.inputPrice.toFixed(2)}`
        : `Nuevo precio: S/ ${editorState.inputPrice.toFixed(2)}`;
      priceConfirmBtn.classList.add('hidden');
      priceCancelBtn.classList.add('hidden');
    } else if (visualKey === 'grabado') {
      priceFooterEl.classList.add('is-saved');
      priceFooterTextEl.textContent = `Grabado: S/ ${editorState.savedPrice.toFixed(2)}`;
      priceConfirmBtn.classList.add('hidden');
      priceCancelBtn.classList.add('hidden');
    } else {
      priceFooterTextEl.textContent = 'Usa los chips o teclas y pulsa Grabar';
      priceConfirmBtn.classList.add('hidden');
      priceCancelBtn.classList.add('hidden');
    }
  }

  if (focusInput && isOpen && (state.isDesktop || state.useNativeKeyboard)) {
    requestAnimationFrame(() => {
      inputEl.focus();
      const len = inputEl.value.length;
      try { inputEl.setSelectionRange(0, len); } catch (_) { }
    });
  }
}

/**
 * Guarda únicamente el precio de venta por tienda (action: "actualizar_precio")
 * SIN registrar conteo, SIN incrementar tomas y SIN mover el producto a "Ya contados".
 */
async function submitInlineStorePrice(opts = {}) {
  if (!state.pinned || !state.session || !canUserEditStorePrice() || state.pinned.precioSaving) return;

  if (state.priceConfirmCloseTimer) {
    clearTimeout(state.priceConfirmCloseTimer);
    state.priceConfirmCloseTimer = null;
  }

  const { item, precioAlmacen, precioDraft, nota } = state.pinned;
  const targetStore = precioAlmacen || getDefaultPriceStoreForSession();
  const parsed = parseDraftPriceValue(precioDraft);

  if (parsed === null || isNaN(parsed) || parsed <= 0) {
    playBeep('error');
    state.pinned.precioConfirmExtreme = null;
    state.pinned.precioError = 'Ingresa un precio de venta válido mayor a 0 (S/).';
    state.pinned.precioJustSaved = false;
    syncPinnedPrecioUI(false);
    return;
  }

  const curPrice = getItemStorePrice(item, targetStore);
  if (curPrice !== null && Math.abs(curPrice - parsed) < 0.005) {
    state.pinned.precioConfirmExtreme = null;
    state.pinned.precioError = '';
    syncPinnedPrecioUI(false);
    return;
  }

  if (!navigator.onLine) {
    playBeep('error');
    state.pinned.precioConfirmExtreme = null;
    state.pinned.precioError = 'No se guardó · Sin conexión (pulsa Reintentar con señal).';
    state.pinned.precioJustSaved = false;
    syncPinnedPrecioUI(false);
    showToast('No se guardó: sin conexión a internet.');
    return;
  }

  // Confirmación inline de 2.º toque cuando la variación supera 50% sobre un precio anterior > 0
  if (!opts.skipExtremeConfirm && isExtremePriceChange(curPrice, parsed)) {
    const prevPending = state.pinned.precioConfirmExtreme;
    const isSecondTap = prevPending &&
      Math.abs(prevPending.oldPrice - curPrice) < 0.005 &&
      Math.abs(prevPending.newPrice - parsed) < 0.005;
    if (!isSecondTap) {
      state.pinned.precioConfirmExtreme = { oldPrice: roundNum(Number(curPrice), 2), newPrice: parsed };
      state.pinned.precioError = '';
      state.pinned.precioJustSaved = false;
      vibrate(20);
      syncPinnedPrecioUI(false);
      return;
    }
  }

  state.pinned.precioConfirmExtreme = null;
  state.pinned.precioSaving = true;
  state.pinned.precioError = '';
  state.pinned.precioJustSaved = false;
  syncPinnedPrecioUI(false);

  try {
    const res = await callGasApi('actualizar_precio', {
      codigo: item.c,
      almacen: targetStore,
      precio: parsed,
      nota: String(nota || '').trim().slice(0, 180),
      device_id: state.deviceId,
      device_alias: state.deviceAlias || state.deviceId
    });

    if (!res || res.ok !== true) {
      throw new Error((res && res.error) ? res.error : 'El servidor no confirmó el guardado.');
    }

    await applyStorePriceToCatalogItem(item.c, targetStore, parsed);
    setPriceSavedMeta(item.c, targetStore, parsed, true);
    renderTable({ preserveScroll: true });

    if (state.pinned && state.pinned.item.c === item.c && state.pinned.precioAlmacen === targetStore) {
      state.pinned.precioSaving = false;
      state.pinned.precioDirty = false;
      state.pinned.precioError = '';
      state.pinned.precioDraft = parsed.toFixed(2);
      state.pinned.precioJustSaved = true;
      syncPinnedPrecioUI(false);

      // Mostrar brevemente ✓ Grabado HH:MM y volver a modo CANT.
      const codeSnap = item.c;
      const storeSnap = targetStore;
      state.priceConfirmCloseTimer = setTimeout(() => {
        state.priceConfirmCloseTimer = null;
        if (!state.pinned || state.pinned.item.c !== codeSnap || state.pinned.precioAlmacen !== storeSnap) return;
        if (state.pinned.precioDirty || state.pinned.precioSaving || state.pinned.precioError) return;
        state.pinned.precioJustSaved = false;
        state.pinned.precioOpen = false;
        state.keypadMode = 'qty';
        syncPinnedPrecioUI(false);
        syncKeypadAndInputMode({ focusOnSelect: false });
        if (state.isDesktop) {
          focusPinnedQtyInputOnDesktop();
        }
      }, 1350);
    }

    playBeep('success');
    vibrate(25);
    showToast(`Precio actualizado: S/ ${parsed.toFixed(2)}`);
  } catch (err) {
    if (state.pinned && state.pinned.item.c === item.c) {
      state.pinned.precioSaving = false;
      state.pinned.precioJustSaved = false;
      state.pinned.precioError = 'No se guardó · Reintentar' + ((err && err.message) ? ` (${err.message})` : '');
      syncPinnedPrecioUI(false);
    }
    playBeep('error');
    showToast('No se guardó el precio: ' + (err && err.message ? err.message : String(err)));
  }
}

/**
 * Sincroniza el teclado DUAL (CANT. vs PRECIO S/), garantiza UN ÚNICO botón Guardar visible a la vez
 * e inputmode="none" en móvil (< 900px) mientras el operador no active el teclado nativo (123).
 */
function syncKeypadAndInputMode(options = {}) {
  const { focusOnSelect = false, focusAfterToggle = false } = options;
  const qtyInput = document.getElementById('pinned-qty-input');
  const priceInput = document.getElementById('pinned-precio-input');
  const keypadBox = document.getElementById('keypad-box');
  const stripQty = document.getElementById('keypad-mode-strip-qty');
  const stripPrice = document.getElementById('keypad-mode-strip-price');
  const qtyGrid = document.getElementById('numeric-keypad-grid');
  const priceGrid = document.getElementById('price-keypad-grid');
  const qtySaveBtn = document.getElementById('btn-keypad-save');
  const priceFooter = document.getElementById('price-keypad-footer');
  const btnToggle = document.getElementById('btn-toggle-keypad');
  const actionsRow = document.getElementById('capture-actions-row');
  const btnPanelSave = document.getElementById('btn-panel-save');
  if (!qtyInput || !keypadBox || !btnToggle || !state.pinned) return;

  const isPriceMode = Boolean(state.keypadMode === 'price' && state.pinned.precioOpen && canUserEditStorePrice());
  if (!isPriceMode && state.keypadMode === 'price') {
    state.keypadMode = 'qty';
  }

  // Aplicar tema/modo exacto del teclado dual (misma altura total en ambos modos)
  keypadBox.setAttribute('data-keypad-mode', isPriceMode ? 'price' : 'qty');
  if (stripQty) stripQty.classList.toggle('hidden', isPriceMode);
  if (stripPrice) stripPrice.classList.toggle('hidden', !isPriceMode);
  if (qtyGrid) qtyGrid.classList.toggle('hidden', isPriceMode);
  if (priceGrid) priceGrid.classList.toggle('hidden', !isPriceMode);
  if (qtySaveBtn) qtySaveBtn.classList.toggle('hidden', isPriceMode);
  if (priceFooter) priceFooter.classList.toggle('hidden', !isPriceMode);

  // Regla v8: jamás mostrar 2 botones Guardar de conteo simultáneamente
  keypadBox.classList.toggle('hidden', !state.keypadOpen);
  if (btnPanelSave) btnPanelSave.classList.toggle('hidden', state.keypadOpen);
  if (actionsRow) actionsRow.classList.toggle('is-keypad-open', state.keypadOpen);

  if (state.isDesktop) {
    // En PC: siempre permitir teclado físico; 123 es opcional
    qtyInput.setAttribute('inputmode', 'text');
    if (priceInput) priceInput.setAttribute('inputmode', 'decimal');
    btnToggle.classList.toggle('is-active', state.keypadOpen);
    btnToggle.textContent = '123';
    btnToggle.title = state.keypadOpen ? 'Ocultar teclado numérico en pantalla' : 'Mostrar teclado numérico en pantalla';
    if (focusOnSelect || focusAfterToggle) {
      const target = isPriceMode && priceInput ? priceInput : qtyInput;
      requestAnimationFrame(() => {
        target.focus();
        const len = target.value.length;
        try { target.setSelectionRange(0, len); } catch (_) { }
      });
    }
  } else {
    // En Celular (< 900px): mientras no haya activado teclado nativo, inputmode="none" en ambos campos
    btnToggle.classList.toggle('is-active', state.useNativeKeyboard);
    if (!state.useNativeKeyboard) {
      qtyInput.setAttribute('inputmode', 'none');
      if (priceInput) priceInput.setAttribute('inputmode', 'none');
      btnToggle.textContent = '123';
      btnToggle.title = 'Cambiar al teclado nativo del teléfono';
      if (focusOnSelect && document.activeElement && (document.activeElement === qtyInput || document.activeElement === priceInput)) {
        document.activeElement.blur();
      }
    } else {
      qtyInput.setAttribute('inputmode', 'text');
      if (priceInput) priceInput.setAttribute('inputmode', 'decimal');
      btnToggle.textContent = '⌨';
      btnToggle.title = 'Volver al teclado propio';
      if (focusAfterToggle || focusOnSelect) {
        const target = isPriceMode && priceInput ? priceInput : qtyInput;
        requestAnimationFrame(() => {
          target.focus();
          const len = target.value.length;
          try { target.setSelectionRange(len, len); } catch (_) { }
        });
      }
    }
  }
}

function pinProduct(item, options = {}) {
  const {
    ronda = 1,
    ubicacionesRonda1 = [],
    initialQty = null,
    initialFormula = '',
    initialCondicion = 'BUENO',
    initialNota = '',
    initialPrecio = null,
    initialPrecioAlmacen = '',
    audioTexto = '',
    scrollHistory = false
  } = options;

  if (state.kbLogDebounceTimer) {
    clearTimeout(state.kbLogDebounceTimer);
    state.kbLogDebounceTimer = null;
  }
  if (state.diffWarningTimer) {
    clearTimeout(state.diffWarningTimer);
    state.diffWarningTimer = null;
  }
  if (state.priceConfirmCloseTimer) {
    clearTimeout(state.priceConfirmCloseTimer);
    state.priceConfirmCloseTimer = null;
  }
  state.logRequestSeq++;

  let expr = '';
  if (initialFormula && evaluarExpresionSegura(initialFormula) !== null) {
    expr = String(initialFormula).replace(/\s+/g, '');
  } else if (initialQty !== null && !isNaN(Number(initialQty))) {
    expr = formatQty(Number(initialQty));
  }

  if (!state.keypadUserToggled) {
    state.keypadOpen = !state.isDesktop && !state.useNativeKeyboard;
  }

  const cleanNota = String(initialNota || '').trim();
  const hasInitPrecio = initialPrecio !== null && initialPrecio !== undefined && Number(initialPrecio) > 0;
  state.keypadMode = hasInitPrecio ? 'price' : 'qty';
  const targetPrecioStore = initialPrecioAlmacen || getDefaultPriceStoreForSession();
  const curStoredPrice = getItemStorePrice(item, targetPrecioStore);
  const initialDraftPrice = hasInitPrecio
    ? Number(initialPrecio).toFixed(2)
    : (curStoredPrice !== null && curStoredPrice > 0 ? curStoredPrice.toFixed(2) : '');
  const cachedLog = getLogCacheEntry(item.c);
  const hasCachedLog = Boolean(cachedLog && cachedLog.data);

  state.pinned = {
    item,
    ronda,
    ubicacionesRonda1,
    condicion: initialCondicion || 'BUENO',
    expr,
    nota: cleanNota,
    notaOpen: Boolean(cleanNota),
    precioAlmacen: targetPrecioStore,
    precioDraft: initialDraftPrice,
    precioDirty: hasInitPrecio,
    precioOpen: hasInitPrecio,
    precioSaving: false,
    precioError: '',
    precioJustSaved: false,
    precioConfirmExtreme: null,
    priceIA: createEmptyPriceIAState(),
    decWarning: '',
    audioTexto,
    logData: hasCachedLog ? cachedLog.data : null,
    logLoading: !hasCachedLog
  };

  resetPinnedDiffWarningStrip();

  if (state.activeTab !== 'conteo') {
    switchTab('conteo');
  }

  renderPinnedPanel({ syncInputVal: true, focusOnSelect: !scrollHistory });
  renderTable({ preserveScroll: true });

  if (scrollHistory) {
    requestAnimationFrame(() => {
      const histEl = document.getElementById('pinned-history-section');
      if (histEl) histEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  // Consultar log_producto en segundo plano sin bloquear entrada de cantidad
  fetchLogProducto(item.c, 'pinned');
}

function unpinProduct(options = {}) {
  const { returnFocusSearch = false } = options;
  if (state.kbLogDebounceTimer) {
    clearTimeout(state.kbLogDebounceTimer);
    state.kbLogDebounceTimer = null;
  }
  if (state.diffWarningTimer) {
    clearTimeout(state.diffWarningTimer);
    state.diffWarningTimer = null;
  }
  if (state.priceConfirmCloseTimer) {
    clearTimeout(state.priceConfirmCloseTimer);
    state.priceConfirmCloseTimer = null;
  }
  state.logRequestSeq++;
  resetPinnedDiffWarningStrip();
  if (!state.pinned) return;
  state.pinned = null;
  renderPinnedPanel();
  renderTable({ preserveScroll: true });
  if (returnFocusSearch) {
    focusSearchInputOnDesktop(false);
  }
}

function renderPinnedPanel(options = {}) {
  const { syncInputVal = false, focusOnSelect = false } = options;
  const shell = document.getElementById('app-shell');
  const panel = document.getElementById('pinned-panel');
  const backdrop = document.getElementById('sheet-backdrop');

  if (!state.pinned) {
    if (state.diffWarningTimer) {
      clearTimeout(state.diffWarningTimer);
      state.diffWarningTimer = null;
    }
    if (state.priceConfirmCloseTimer) {
      clearTimeout(state.priceConfirmCloseTimer);
      state.priceConfirmCloseTimer = null;
    }
    resetPinnedDiffWarningStrip();
    shell.setAttribute('data-has-selection', 'false');
    panel.classList.add('hidden');
    backdrop.classList.add('hidden');
    syncPinnedNotaUI(false);
    syncPinnedPrecioUI(false);
    updateVoiceButtonsUI();
    return;
  }

  shell.setAttribute('data-has-selection', 'true');
  panel.classList.remove('hidden');
  backdrop.classList.toggle('hidden', state.isDesktop);

  const { item, ronda, ubicacionesRonda1, condicion, expr } = state.pinned;
  const isSupervisor = state.session && state.session.rol === 'SUPERVISOR';

  const recBar = document.getElementById('pinned-reconteo-bar');
  if (ronda >= 2) {
    recBar.classList.remove('hidden');
    document.getElementById('pinned-reconteo-ubics').textContent =
      ubicacionesRonda1 && ubicacionesRonda1.length > 0
        ? 'Ronda 1: ' + ubicacionesRonda1.join(', ')
        : 'Sin ubicaciones previas';
  } else {
    recBar.classList.add('hidden');
  }

  document.getElementById('pinned-codigo').textContent = item.c;
  const unitDisplay = toDisplayTitleCase(item.u);
  document.getElementById('pinned-unidad').textContent = unitDisplay;
  const unitHintEl = document.getElementById('keypad-qty-unit-hint');
  if (unitHintEl) unitHintEl.textContent = unitDisplay;
  document.getElementById('pinned-dec-badge').textContent = item.dec === 1 ? 'Decimales' : 'Enteros';
  document.getElementById('pinned-desc').textContent = toDisplayTitleCase(item.d);

  const metaEl = document.getElementById('pinned-meta');
  const marcaDisplay = toDisplayTitleCase(item.m);
  const famPinnedFmt = toDisplayTitleCase(formatFamilia(item.f));
  if (marcaDisplay && famPinnedFmt) {
    metaEl.innerHTML = `${escapeHtml(marcaDisplay)} · <span class="detail-fam-tag">${escapeHtml(famPinnedFmt)}</span>`;
  } else if (famPinnedFmt) {
    metaEl.innerHTML = `<span class="detail-fam-tag">${escapeHtml(famPinnedFmt)}</span>`;
  } else {
    metaEl.textContent = marcaDisplay || '';
  }

  const stockBadge = document.getElementById('pinned-stock-badge');
  if (state.session && state.session.ver_stock === true) {
    stockBadge.textContent = 'Sist: ' + formatStockSistema(item, isSupervisor);
    stockBadge.classList.remove('hidden');
  } else {
    stockBadge.classList.add('hidden');
  }

  document.getElementById('pinned-inactivo-badge').classList.toggle('hidden', item.a !== 0);

  // Botón único interactivo de foto dentro de la miniatura izquierda
  const thumbBtn = document.getElementById('btn-pinned-thumb');
  const thumbImg = document.getElementById('pinned-thumb-img');
  const thumbEmpty = document.getElementById('pinned-thumb-empty');
  const thumbBadge = document.getElementById('pinned-thumb-badge');
  if (thumbBtn && thumbImg) {
    const thumbUrl = (item.ft === 1 && item.uf) ? getDriveThumbUrl(item.uf, 160) : '';
    const failedSrc = thumbImg.getAttribute('data-failed-src') || '';
    const hasPhotoOk = Boolean(thumbUrl && thumbUrl !== failedSrc);
    thumbBtn.classList.remove('hidden');
    thumbBtn.classList.toggle('detail-thumb-btn--empty', !hasPhotoOk);
    if (hasPhotoOk) {
      const prevKey = thumbImg.getAttribute('data-src-key') || '';
      if (prevKey !== thumbUrl) {
        thumbImg.classList.remove('is-loaded');
        thumbImg.setAttribute('data-src-key', thumbUrl);
        thumbImg.src = thumbUrl;
      }
      thumbImg.classList.remove('hidden');
      if (thumbEmpty) thumbEmpty.classList.add('hidden');
      if (thumbBadge) thumbBadge.classList.remove('hidden');
      thumbBtn.title = 'Ver o reemplazar foto';
      thumbBtn.setAttribute('aria-label', 'Ver o reemplazar foto');
    } else {
      thumbImg.classList.remove('is-loaded');
      thumbImg.classList.add('hidden');
      thumbImg.setAttribute('data-src-key', '');
      thumbImg.removeAttribute('src');
      if (thumbEmpty) thumbEmpty.classList.remove('hidden');
      if (thumbBadge) thumbBadge.classList.add('hidden');
      thumbBtn.title = 'Tomar o agregar foto';
      thumbBtn.setAttribute('aria-label', 'Tomar o agregar foto del producto');
    }
  }

  document.querySelectorAll('#pinned-condiciones [data-cond]').forEach((btn) => {
    const val = btn.getAttribute('data-cond');
    btn.textContent = toDisplayTitleCase(val);
    btn.className = 'tonal-chip' + (val === 'VENCIDO' ? ' tonal-chip--vencido' : '');
    if (val === condicion) {
      btn.classList.add(
        val === 'BUENO'
          ? 'is-active-ok'
          : (val === 'VENCIDO' ? 'is-active-vencido' : 'is-active-warn')
      );
    }
  });

  const notaInputEl = document.getElementById('pinned-nota-input');
  if (notaInputEl) {
    notaInputEl.placeholder = condicion === 'VENCIDO'
      ? 'Opcional: lote o fecha de vencimiento (ej. Vence 09/2026)'
      : 'Observación opcional (ej. falta tapa, en esquina...)';
  }

  const qtyInput = document.getElementById('pinned-qty-input');
  if (syncInputVal || qtyInput.value !== expr) {
    qtyInput.value = expr;
  }

  document.getElementById('btn-keypad-dot').disabled = item.dec === 0;

  renderZonasChips();
  syncPinnedNotaUI(false);
  syncPinnedPrecioUI(false);
  updatePinnedLiveTotalsUI();
  renderPinnedHistory();
  syncKeypadAndInputMode({ focusOnSelect });
  updateVoiceButtonsUI();
}

function handleKeypadPress(key) {
  if (!state.pinned) return;
  const notaEl = document.getElementById('pinned-nota-input');
  if (notaEl && document.activeElement === notaEl) {
    notaEl.blur();
  }
  const precioEl = document.getElementById('pinned-precio-input');
  if (precioEl && document.activeElement === precioEl) {
    precioEl.blur();
  }
  vibrate(12);
  const item = state.pinned.item;
  let expr = state.pinned.expr || '';

  if (key === 'CLEAR') {
    expr = '';
  } else if (key === 'BACK') {
    expr = expr.slice(0, -1);
  } else if (key === '.') {
    if (item.dec === 0) {
      playBeep('error');
      showToast(`La unidad ${item.u} solo admite enteros.`);
      return;
    }
    const lastSeg = expr.split(/[+\-*]/).pop() || '';
    if (!lastSeg.includes('.')) {
      expr += lastSeg === '' ? '0.' : '.';
    }
  } else if (key === '+' || key === '-' || key === '*') {
    if (!expr) {
      if (key === '-') expr = '-';
    } else if (/[+\-*]$/.test(expr)) {
      expr = expr.slice(0, -1) + key;
    } else if (!expr.endsWith('.')) {
      expr += key;
    }
  } else if (/^\d$/.test(key)) {
    const parts = expr.split(/([+\-*])/);
    const lastSeg = parts[parts.length - 1] || '';
    if (lastSeg === '0') {
      expr = expr.slice(0, -1) + key;
    } else if (expr.length < 28) {
      expr += key;
    }
  }

  state.pinned.expr = expr;
  const qtyInput = document.getElementById('pinned-qty-input');
  if (qtyInput) qtyInput.value = expr;
  updatePinnedLiveTotalsUI();
}

function handlePriceKeypadPress(key) {
  if (!state.pinned || !canUserEditStorePrice()) return;
  if (state.priceConfirmCloseTimer) {
    clearTimeout(state.priceConfirmCloseTimer);
    state.priceConfirmCloseTimer = null;
  }
  vibrate(12);
  let draft = String(state.pinned.precioDraft || '');

  if (key === 'SAVE') {
    submitInlineStorePrice();
    return;
  }
  if (key === 'CLEAR') {
    draft = '';
  } else if (key === 'BACK') {
    draft = draft.slice(0, -1);
  } else if (key === 'ROUND_HALF') {
    const cur = parseDraftPriceValue(draft);
    if (cur !== null && cur > 0) {
      draft = roundToHalf(cur);
    } else {
      playBeep('error');
      return;
    }
  } else if (key === '.') {
    if (!draft.includes('.')) {
      draft = draft === '' ? '0.' : draft + '.';
    }
  } else if (key === '00') {
    if (draft.includes('.')) {
      const decLen = draft.split('.')[1].length;
      if (decLen === 0) draft += '00';
      else if (decLen === 1) draft += '0';
    } else if (draft !== '' && draft !== '0' && draft.length < 7) {
      draft += '00';
    }
  } else if (/^\d$/.test(key)) {
    if (draft.includes('.')) {
      const decPart = draft.split('.')[1];
      if (decPart.length < 2) draft += key;
    } else if (draft === '0') {
      draft = key;
    } else if (draft.length < 7) {
      draft += key;
    }
  }

  state.pinned.precioDraft = draft;
  state.pinned.precioDirty = true;
  state.pinned.precioError = '';
  state.pinned.precioJustSaved = false;
  state.pinned.precioConfirmExtreme = null;
  syncPinnedPrecioUI(false);
}

function handleQuickQtyAdd(delta) {
  if (!state.pinned) return;
  vibrate(12);
  const d = Number(delta);
  if (!Number.isFinite(d) || d <= 0) return;
  const ev = evaluatePinnedDraftExpr(state.pinned.expr || '');
  const base = ev.hasValue && ev.isComplete ? ev.value : 0;
  const next = roundNum(base + d, 4);
  state.pinned.expr = formatQty(next);
  const qtyInput = document.getElementById('pinned-qty-input');
  if (qtyInput) qtyInput.value = state.pinned.expr;
  updatePinnedLiveTotalsUI();
}

function handleQuickPriceDelta(delta) {
  if (!state.pinned || !canUserEditStorePrice()) return;
  if (state.priceConfirmCloseTimer) {
    clearTimeout(state.priceConfirmCloseTimer);
    state.priceConfirmCloseTimer = null;
  }
  vibrate(12);
  state.pinned.precioDraft = applyPriceDelta(state.pinned.precioDraft, delta);
  state.pinned.precioDirty = true;
  state.pinned.precioError = '';
  state.pinned.precioJustSaved = false;
  state.pinned.precioConfirmExtreme = null;
  syncPinnedPrecioUI(false);
}

/* ============================================================================
 * 10. GUARDADO OPTIMISTA (CERO ESPERAS + client_tx_id + COLA localStorage)
 * ============================================================================ */

function saveCountOptimistic({
  item,
  cantidad,
  condicion = 'BUENO',
  ronda = 1,
  formula = '',
  audioTexto = '',
  nota = '',
  precio = null,
  almacenPrecio = ''
}) {
  if (!state.session) return false;

  const qty = roundNum(Number(cantidad), 4);
  if (isNaN(qty)) {
    playBeep('error');
    showToast('Cantidad inválida.');
    return false;
  }
  if (item.dec === 0 && !Number.isInteger(qty)) {
    playBeep('error');
    showToast(`Unidad ${item.u} solo permite enteros (sin decimales).`);
    return false;
  }
  if (ronda === 1 && qty === 0) {
    playBeep('error');
    showToast('La cantidad 0 solo está permitida en Reconteo (Ronda 2).');
    return false;
  }
  if (ronda >= 2 && qty < 0) {
    playBeep('error');
    showToast('La cantidad de reconteo no puede ser negativa.');
    return false;
  }

  const precioClean = (canUserEditStorePrice() && precio !== null && precio !== undefined && Number(precio) > 0)
    ? roundNum(Number(precio), 2)
    : null;
  const targetPrecioStore = precioClean !== null
    ? (almacenPrecio || getDefaultPriceStoreForSession())
    : '';

  const txId = generateUUID();
  const zona = state.zonaActiva || CONFIG.DEFAULT_ZONAS[0];
  const notaClean = String(nota || '').trim().slice(0, 180);
  const record = {
    uuid: txId,
    client_tx_id: txId,
    id_bloque: state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '',
    almacen: state.session.almacen,
    codigo: item.c,
    ubicacion: zona,
    zona: zona,
    audio_texto: audioTexto || '',
    formula: formula || '',
    calculo: formula || '',
    cantidad: qty,
    condicion,
    ronda,
    nota: notaClean,
    ...(precioClean !== null ? { precio: precioClean, almacen_precio: targetPrecioStore } : {}),
    usuario: state.session.usuario || '',
    fecha_hora: nowPeruString(),
    device_id: state.deviceId,
    device_alias: state.deviceAlias || state.deviceId,
    device_info: state.deviceInfo || ''
  };

  if (precioClean !== null && targetPrecioStore) {
    applyStorePriceToCatalogItem(item.c, targetPrecioStore, precioClean);
  }

  state.txQueue.push(record);
  saveTxQueue();
  invalidateLogCacheForCode(item.c, ronda >= 2);

  if (ronda >= 2) {
    state.colaReconteo = state.colaReconteo.filter((r) => r.codigo !== item.c);
    renderReconteoTabBadge();
    if (state.activeTab === 'reconteo') renderReconteoList();
  }

  clearSearchState();
  state.pinned = null;
  renderPinnedPanel();
  renderTable();

  const activePriceAfter = getItemActivePrice(item);
  const showDesktopNoPriceHint = Boolean(
    state.isDesktop &&
    canUserEditStorePrice() &&
    !(activePriceAfter !== null && activePriceAfter > 0)
  );

  const precioSuffix = precioClean !== null ? ` · S/ ${precioClean.toFixed(2)}` : '';
  playBeep('success');
  vibrate([30, 25, 30]);
  showToast(
    `⏳ En cola: ${formatQty(qty)} ${item.u} (${item.c}) · ${zona}${precioSuffix}`,
    { uuid: txId, codigo: item.c },
    showDesktopNoPriceHint ? { priceRefCode: item.c } : null
  );

  // En PC (>= 900px), devolver foco automáticamente a #search-input para encadenar el siguiente producto
  focusSearchInputOnDesktop(false);

  processTxQueue(false);
  return true;
}

function resolveDraftPriceForCountSave() {
  if (!state.pinned || !canUserEditStorePrice() || !state.pinned.precioDirty) {
    return { ok: true, precio: null, almacenPrecio: '' };
  }
  const raw = String(state.pinned.precioDraft || '').trim();
  if (!raw) {
    return { ok: true, precio: null, almacenPrecio: '' };
  }
  const parsed = parseDraftPriceValue(raw);
  if (parsed === null || isNaN(parsed) || parsed <= 0) {
    playBeep('error');
    showToast('El precio escrito en S/ no es válido. Corrígelo o bórralo antes de guardar.');
    state.pinned.precioOpen = true;
    syncPinnedPrecioUI(true);
    return { ok: false, precio: null, almacenPrecio: '' };
  }
  const targetStore = state.pinned.precioAlmacen || getDefaultPriceStoreForSession();
  const curPrice = getItemStorePrice(state.pinned.item, targetStore);
  if (curPrice !== null && Math.abs(curPrice - parsed) < 0.005) {
    return { ok: true, precio: null, almacenPrecio: '' };
  }
  if (!confirmExtremePriceVariation(curPrice, parsed, targetStore)) {
    state.pinned.precioOpen = true;
    syncPinnedPrecioUI(true);
    return { ok: false, precio: null, almacenPrecio: '' };
  }
  return { ok: true, precio: parsed, almacenPrecio: targetStore };
}

function openTypoConfirmModal(info) {
  const detailEl = document.getElementById('modal-typo-detail');
  if (!detailEl || !info) return;
  const sign = info.cls.dif > 0 ? '+' : '';
  const difStr = `${sign}${formatQty(info.cls.dif)}`;
  const impactTxt = (info.cls.impact !== null && info.cls.impact > 0)
    ? ` · Impacto: ${formatCompactDiffImpact(info.cls.impact)}`
    : '';
  const prevLine = info.prevTotal > 0
    ? `Ya contado: ${formatQty(info.prevTotal)} + Nuevo: ${formatQty(info.addedValue)} = <strong>${formatQty(info.projectedTotal)}</strong>`
    : `Nuevo conteo: <strong>${formatQty(info.projectedTotal)}</strong>`;
  detailEl.innerHTML =
    `<div>Sistema: <strong>${escapeHtml(formatQty(info.sysNum))}</strong> · ${prevLine}</div>` +
    `<div class="typo-confirm-meta">Diferencia: ${escapeHtml(difStr)}${escapeHtml(impactTxt)}. ¿Confirmas guardar este valor?</div>`;
  openModal('modal-typo-confirm');
}

function savePinnedProduct(forceZeroReconteo = false, opts = {}) {
  if (!state.pinned || state.isSavingCount) return false;
  const { item, ronda, condicion, expr, audioTexto, nota } = state.pinned;

  const draftPriceCheck = resolveDraftPriceForCountSave();
  if (!draftPriceCheck.ok) return false;

  const runWithLock = (saveFn, displayTotal) => {
    state.isSavingCount = true;
    updateSaveButtonsUI(displayTotal, true, 'Guardando...');
    try {
      return saveFn();
    } finally {
      state.isSavingCount = false;
      if (state.pinned) updatePinnedLiveTotalsUI();
    }
  };

  if (forceZeroReconteo && ronda >= 2) {
    return runWithLock(() => saveCountOptimistic({
      item,
      cantidad: 0,
      condicion,
      ronda,
      formula: 'CONFIRMAR_0',
      audioTexto,
      nota,
      precio: draftPriceCheck.precio,
      almacenPrecio: draftPriceCheck.almacenPrecio
    }), 0);
  }

  const trimmed = String(expr || '').trim();
  if (!trimmed) {
    if (ronda >= 2) {
      return runWithLock(() => saveCountOptimistic({
        item,
        cantidad: 0,
        condicion,
        ronda,
        formula: 'CONFIRMAR_0',
        audioTexto,
        nota,
        precio: draftPriceCheck.precio,
        almacenPrecio: draftPriceCheck.almacenPrecio
      }), 0);
    }
    playBeep('error');
    showToast('Ingresa una cantidad antes de guardar.');
    return false;
  }

  const ev = evaluatePinnedDraftExpr(trimmed);
  if (!ev.isComplete) {
    playBeep('error');
    showToast('Completa la operación matemática antes de guardar.');
    return false;
  }

  // Detalle completo de 2 líneas + botones Corregir / Guardar igual solo al pulsar Guardar con alerta extrema
  const canSeeStock = Boolean(state.session && state.session.ver_stock === true);
  if (canSeeStock && !opts.skipTypoConfirm) {
    const info = computeProjectedDiffInfo(item, ronda, ev.value);
    if (info.cls.level === 'crit') {
      state.pendingTypoConfirm = { code: item.c, expr: trimmed };
      openTypoConfirmModal(info);
      return false;
    }
  }
  state.pendingTypoConfirm = null;

  return runWithLock(() => saveCountOptimistic({
    item,
    cantidad: ev.value,
    condicion,
    ronda,
    formula: ev.formula,
    audioTexto,
    nota,
    precio: draftPriceCheck.precio,
    almacenPrecio: draftPriceCheck.almacenPrecio
  }), ev.value);
}

async function undoLastSavedCount() {
  const undo = state.lastSavedForUndo;
  if (!undo) return;

  hideToast();
  state.lastSavedForUndo = null;

  const idx = state.txQueue.findIndex((x) => String(x.client_tx_id || x.uuid) === undo.uuid);
  if (idx !== -1) {
    state.txQueue = state.txQueue.filter((x) => String(x.client_tx_id || x.uuid) !== undo.uuid);
    const withErr = state.txQueue.find((t) => t.lastError);
    state.txFailed = Boolean(withErr);
    state.lastTxError = withErr ? withErr.lastError : '';
    saveTxQueue();
    invalidateLogCacheForCode(undo.codigo, false);
  } else {
    try {
      await callGasApi('anular_conteo', { uuid: undo.uuid });
      state.ultimosBloque = state.ultimosBloque.filter((u) => String(u.uuid || '').trim() !== undo.uuid);
      removeAnnulledUuidFromLogCache(undo.codigo, undo.uuid);
      await fetchResumenBloque(true);
    } catch (err) {
      playBeep('error');
      showToast('Error al anular en servidor: ' + err.message);
      return;
    }
  }

  if (state.pinned && state.pinned.item.c === undo.codigo) {
    const cachedAfterUndo = getLogCacheEntry(undo.codigo);
    if (cachedAfterUndo && cachedAfterUndo.data) {
      state.pinned.logData = cachedAfterUndo.data;
    }
    renderPinnedHistory();
    fetchLogProducto(undo.codigo, 'pinned', { force: true });
  }
  renderTable();
  playBeep('stop');
  vibrate(35);
  showToast(`↩ Conteo anulado (${undo.codigo}).`);
}

function showToast(message, undoPayload = null, options = null) {
  const bar = document.getElementById('toast-bar');
  const msgEl = document.getElementById('toast-message');
  const undoBtn = document.getElementById('btn-toast-undo');
  const priceRefBtn = document.getElementById('btn-toast-price-ref');

  if (state.toastTimer) clearTimeout(state.toastTimer);
  msgEl.textContent = message;
  state.lastSavedForUndo = undoPayload;

  const refCode = (state.isDesktop && options && options.priceRefCode) ? String(options.priceRefCode) : '';
  state.lastPriceRefCode = refCode || null;
  if (priceRefBtn) {
    priceRefBtn.classList.toggle('hidden', !refCode);
  }

  undoBtn.classList.toggle('hidden', !undoPayload);
  bar.classList.remove('hidden');
  state.toastTimer = setTimeout(hideToast, refCode ? Math.max(CONFIG.TOAST_MS, 6000) : CONFIG.TOAST_MS);
}

function hideToast() {
  const bar = document.getElementById('toast-bar');
  const priceRefBtn = document.getElementById('btn-toast-price-ref');
  if (bar) bar.classList.add('hidden');
  if (priceRefBtn) priceRefBtn.classList.add('hidden');
  state.lastPriceRefCode = null;
  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
  }
}

function showLiveVoiceBar(text) {
  const bar = document.getElementById('live-voice-bar');
  const el = document.getElementById('live-voice-text');
  if (!text) {
    bar.classList.add('hidden');
    return;
  }
  el.textContent = text;
  bar.classList.remove('hidden');
}

function clearSearchState() {
  if (state.searchDebounceTimer) {
    clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = null;
  }
  state.searchRaw = '';
  state.searchQuery = '';
  state.searchExactCode = null;
  state.ignoreTypedQtyPrefix = false;
  state.resultLimit = state.activeFilter === 'pendientes'
    ? CONFIG.PENDIENTES_BATCH_SIZE
    : (state.activeFilter === 'contados' ? CONFIG.CONTADOS_BATCH_SIZE : CONFIG.SEARCH_BATCH_SIZE);
  state.activeSearchIndex = -1;
  state.pendingKbReset = true;
  state.voicePending = null;
  const input = document.getElementById('search-input');
  if (input) {
    input.value = '';
    if (input.parentElement) input.parentElement.classList.remove('has-value');
  }
  const clearBtn = document.getElementById('btn-clear-search');
  if (clearBtn) clearBtn.classList.add('hidden');
  showLiveVoiceBar('');
}

/* ============================================================================
 * 11. MOTOR DE VOZ IA UNIFICADO (MEDIARECORDER MONO 16kbps -> GEMINI)
 * ============================================================================ */

function updateVoiceButtonsUI() {
  const btnIA = document.getElementById('btn-voice-ia');
  const iconIA = document.getElementById('voice-ia-icon');
  const labelIA = document.getElementById('voice-ia-label');

  const btnPanelIA = document.getElementById('btn-panel-ia');
  const panelIconIA = document.getElementById('panel-ia-icon');
  const panelLabelIA = document.getElementById('panel-ia-label');

  if (btnIA) btnIA.classList.remove('is-recording', 'is-busy', 'ptt-recording');
  if (btnPanelIA) btnPanelIA.classList.remove('is-recording', 'is-busy', 'ptt-recording');

  if (state.isRecordingIA) {
    if (btnIA) btnIA.classList.add('is-recording', 'ptt-recording');
    if (iconIA) iconIA.textContent = '🔴';
    if (labelIA) labelIA.textContent = 'Stop';

    if (btnPanelIA) btnPanelIA.classList.add('is-recording', 'ptt-recording');
    if (panelIconIA) panelIconIA.textContent = '🔴';
    if (panelLabelIA) panelLabelIA.textContent = 'Stop';
  } else if (state.isInterpretingIA) {
    if (btnIA) btnIA.classList.add('is-busy');
    if (iconIA) iconIA.textContent = '⏳';
    if (labelIA) labelIA.textContent = 'IA...';

    if (btnPanelIA) btnPanelIA.classList.add('is-busy');
    if (panelIconIA) panelIconIA.textContent = '⏳';
    if (panelLabelIA) panelLabelIA.textContent = 'IA...';
  } else {
    if (iconIA) iconIA.textContent = '🎙';
    if (labelIA) labelIA.textContent = 'Voz IA';

    if (panelIconIA) panelIconIA.textContent = '🎙';
    if (panelLabelIA) panelLabelIA.textContent = 'Voz IA';
  }
}

function pickAudioMimeType() {
  if (!window.MediaRecorder || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

async function startIARecording() {
  if (state.isRecordingIA || state.isInterpretingIA) return;
  if (!navigator.onLine) {
    playBeep('error');
    showToast('Sin señal para Voz IA. Usa el buscador por texto.');
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Este navegador no soporta grabación de audio.');
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
    });
    state.mediaStream = stream;
    state.audioChunks = [];

    const mimeType = pickAudioMimeType();
    const opts = mimeType
      ? { mimeType, audioBitsPerSecond: 16000 }
      : { audioBitsPerSecond: 16000 };

    const recorder = new MediaRecorder(stream, opts);
    state.mediaRecorder = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) state.audioChunks.push(ev.data);
    };

    recorder.onstop = async () => {
      const actualMime = recorder.mimeType || mimeType || 'audio/webm';
      stopMediaStreamTracks();
      const blob = new Blob(state.audioChunks, { type: actualMime });
      state.audioChunks = [];
      if (blob.size < 300) {
        showToast('Audio muy corto, intenta nuevamente.');
        return;
      }
      await sendAudioToGemini(blob, actualMime);
    };

    recorder.start();
    state.isRecordingIA = true;
    playBeep('start');
    vibrate(30);
    updateVoiceButtonsUI();
    showLiveVoiceBar('🎙 Grabando Voz IA (16 kbps)...');
  } catch (err) {
    stopMediaStreamTracks();
    playBeep('error');
    showToast('Error de micrófono: ' + err.message);
  }
}

function stopIARecording() {
  if (!state.isRecordingIA || !state.mediaRecorder) return;
  state.isRecordingIA = false;
  playBeep('stop');
  vibrate(25);
  updateVoiceButtonsUI();
  try {
    if (state.mediaRecorder.state !== 'inactive') state.mediaRecorder.stop();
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
      resolve(res.includes(',') ? res.split(',')[1] : res);
    };
    reader.onerror = () => reject(new Error('No se pudo leer el audio.'));
    reader.readAsDataURL(blob);
  });
}

async function sendAudioToGemini(blob, mimeType) {
  state.isInterpretingIA = true;
  updateVoiceButtonsUI();
  showLiveVoiceBar('🎙 Interpretando con Gemini IA...');

  try {
    const audioBase64 = await blobToBase64(blob);
    const res = await callGasApi('interpretar_audio', {
      audio_base64: audioBase64,
      mime_type: mimeType.split(';')[0],
      modo: state.pinned ? 'CANTIDAD' : 'BUSCAR',
      familia_activa: state.familiaActiva
    });

    applyVoiceCommand({
      intencion: res.intencion || 'CONTAR_PRODUCTO',
      codigo_explicitado: res.codigo_explicitado || null,
      busqueda: res.busqueda_normalizada || res.termino_busqueda || '',
      termino_busqueda: res.termino_busqueda || '',
      cantidad: res.cantidad !== undefined && res.cantidad !== null ? Number(res.cantidad) : null,
      calculo: res.calculo_detectado || '',
      condicion: res.condicion || 'BUENO',
      zona: res.zona || res.cambio_ubicacion || null,
      transcripcion: res.transcripcion || ''
    });
  } catch (err) {
    playBeep('error');
    showLiveVoiceBar('');
    showToast('Error IA: ' + err.message);
  } finally {
    state.isInterpretingIA = false;
    updateVoiceButtonsUI();
  }
}

function appendTermToPinnedExpr(signOp, cantidad, calculo) {
  if (!state.pinned) return;
  const termStr = (calculo && evaluarExpresionSegura(calculo) !== null)
    ? String(calculo).replace(/\s+/g, '')
    : formatQty(Math.abs(cantidad));
  const cur = String(state.pinned.expr || '').replace(/[+\-*]+$/, '');
  if (!cur) {
    state.pinned.expr = signOp === '-' ? '-' + termStr : termStr;
  } else {
    state.pinned.expr = cur + signOp + termStr;
  }
}

function applyVoiceCommand(cmd) {
  const { intencion, codigo_explicitado, busqueda, cantidad, calculo, condicion, zona, transcripcion } = cmd;

  if (zona) {
    setOrAddZona(zona);
    showToast(`📍 Zona activa: ${zona}`);
  }

  if (intencion === 'CAMBIAR_UBICACION' && zona) {
    playBeep('success');
    showLiveVoiceBar(`📍 Zona: ${zona}`);
    return;
  }

  if (state.pinned) {
    if (intencion === 'CONFIRMAR') {
      savePinnedProduct(false);
      return;
    }
    if (intencion === 'BORRAR_ULTIMO') {
      const cur = String(state.pinned.expr || '');
      const lastOpIdx = Math.max(cur.lastIndexOf('+'), cur.slice(1).lastIndexOf('-') + (cur.slice(1).lastIndexOf('-') >= 0 ? 1 : -1));
      state.pinned.expr = lastOpIdx > 0 ? cur.slice(0, lastOpIdx) : '';
      renderPinnedPanel({ syncInputVal: true });
      playBeep('stop');
      return;
    }
    if ((intencion === 'SUMAR' || (intencion === 'CONTAR_PRODUCTO' && !codigo_explicitado && !busqueda)) && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      appendTermToPinnedExpr('+', cantidad, calculo);
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      renderPinnedPanel({ syncInputVal: true, focusOnSelect: state.isDesktop });
      playBeep('success');
      showLiveVoiceBar(`🎙 +${formatQty(cantidad)}${calculo ? ' (' + calculo + ')' : ''}`);
      return;
    }
    if (intencion === 'RESTAR' && cantidad !== null) {
      appendTermToPinnedExpr('-', cantidad, calculo);
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      renderPinnedPanel({ syncInputVal: true, focusOnSelect: state.isDesktop });
      playBeep('stop');
      showLiveVoiceBar(`🎙 -${formatQty(cantidad)}`);
      return;
    }
    if (intencion === 'REEMPLAZAR' && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      state.pinned.expr = (calculo && evaluarExpresionSegura(calculo) !== null)
        ? String(calculo).replace(/\s+/g, '')
        : formatQty(cantidad);
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      renderPinnedPanel({ syncInputVal: true, focusOnSelect: state.isDesktop });
      playBeep('success');
      showLiveVoiceBar(`🎙 Total = ${formatQty(cantidad)}`);
      return;
    }
  } else if (intencion === 'BORRAR_ULTIMO' && state.lastSavedForUndo) {
    undoLastSavedCount();
    return;
  }

  const rawCod = String(codigo_explicitado || '').trim();
  const rawBusq = String(busqueda || cmd.termino_busqueda || '').trim();

  if (rawCod || rawBusq) {
    // Regla 5 (v7): Si interpretar_audio devuelve codigo_explicitado:
    // - Si existe en state.catalogo: priorizarlo #1 (validando también busqueda_normalizada si vino nombre).
    // - Si NO existe (error de dictado): fallback limpio a termino_busqueda / busqueda_normalizada sin vaciar la tabla.
    const codItem = rawCod ? findCatalogItemByCode(rawCod, true) : null;
    const codMatchesName = Boolean(codItem && (!rawBusq || doesItemMatchSearchTerms(codItem, rawBusq)));

    let nextPriorityCode = null;
    let nextQuery = '';
    let displayInputVal = '';

    if (codItem) {
      nextPriorityCode = codItem.c;
      nextQuery = rawBusq
        ? (codMatchesName ? `${codItem.c} ${rawBusq}` : rawBusq)
        : codItem.c;
      displayInputVal = rawBusq ? `cod ${codItem.c} ${rawBusq}` : `cod ${codItem.c}`;
    } else if (rawBusq) {
      // Fallback limpio cuando el código dictado no existe en el catálogo
      nextPriorityCode = null;
      nextQuery = rawBusq;
      displayInputVal = rawBusq;
    } else {
      // Solo se dictó un número de código no exacto: buscar por prefijo/subcadena sin dejar vacío
      nextPriorityCode = null;
      nextQuery = rawCod;
      displayInputVal = rawCod;
    }

    state.searchRaw = displayInputVal;
    state.searchQuery = nextQuery;
    state.searchExactCode = nextPriorityCode;
    state.ignoreTypedQtyPrefix = false;
    state.resultLimit = CONFIG.SEARCH_BATCH_SIZE;
    state.pendingKbReset = true;
    state.voicePending = cantidad !== null
      ? { quantity: cantidad, calculo: calculo || '', condicion: condicion || 'BUENO', audioTexto: transcripcion || '' }
      : null;

    const input = document.getElementById('search-input');
    input.value = displayInputVal;
    if (input.parentElement) input.parentElement.classList.toggle('has-value', Boolean(displayInputVal.trim()));
    document.getElementById('btn-clear-search').classList.remove('hidden');

    const codStatusTxt = (rawCod && !codItem && rawBusq) ? ` (cód. ${rawCod} no existe → buscando nombre)` : '';
    const qtyLabel = cantidad !== null ? ` · Cant: ${formatQty(cantidad)}${calculo ? ' (' + calculo + ')' : ''}` : '';
    showLiveVoiceBar(`🎙 "${transcripcion || nextQuery}"${codStatusTxt}${qtyLabel}`);

    if (state.activeTab !== 'conteo') switchTab('conteo');
    else renderTable();

    const topItem = state.lastRenderedResults[0] || null;
    const shouldAutoPin =
      (state.lastRenderedResults.length === 1 && state.lastQueryTopExact) ||
      (Boolean(codItem) && codMatchesName && cantidad !== null && topItem && topItem.c === codItem.c);

    if (shouldAutoPin && topItem) {
      pinProduct(topItem, {
        ronda: 1,
        initialQty: cantidad,
        initialFormula: calculo || '',
        initialCondicion: condicion || 'BUENO',
        audioTexto: transcripcion || ''
      });
    }
    return;
  }

  showLiveVoiceBar(transcripcion ? `🎙 "${transcripcion}" (sin acción)` : '');
}

/* ============================================================================
 * 12. FOTOS COLABORATIVAS (CANVAS 1024px JPEG 0.72) Y MODALES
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
        const size = CONFIG.PHOTO_MAX_SIDE; // 800 x 800 cuadrado 1:1
        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;
        const scale = Math.min(size / srcW, size / srcH);
        const drawW = Math.round(srcW * scale);
        const drawH = Math.round(srcH * scale);
        const offsetX = Math.round((size - drawW) / 2);
        const offsetY = Math.round((size - drawH) / 2);

        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, size, size);
        ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
        resolve(canvas.toDataURL('image/jpeg', CONFIG.PHOTO_QUALITY));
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

      // Abrir editor en #modal-foto para girar/encuadrar la foto local antes de subirla (cero viajes extra a Drive)
      openPhotoEditorModalForNew(item, dataUrl, ctx);
    }
  } catch (err) {
    playBeep('error');
    showToast('Error al procesar foto: ' + err.message);
  }
}

/* --- Editor / Rotación de fotos sobre <canvas> 800x800 (sin librerías) --- */

function setPhotoEditorUiState({ editing = false, loadingText = '', isNew = false, saving = false } = {}) {
  const imgEl = document.getElementById('modal-foto-img');
  const canvasEl = document.getElementById('modal-foto-canvas');
  const statusEl = document.getElementById('modal-foto-status');
  const controlsEl = document.getElementById('modal-foto-editor-controls');
  const viewActionsEl = document.getElementById('modal-foto-view-actions');
  const editActionsEl = document.getElementById('modal-foto-edit-actions');
  const retailWrapEl = document.getElementById('modal-foto-retail-wrap');
  const retailChipsEl = document.getElementById('modal-foto-retail-chips');
  const saveBtn = document.getElementById('btn-modal-foto-save-edit');
  const cancelBtn = document.getElementById('btn-modal-foto-cancel-edit');
  const fitBtn = document.getElementById('btn-foto-fit-toggle');
  const toolBtns = controlsEl ? controlsEl.querySelectorAll('button') : [];

  if (imgEl) imgEl.classList.toggle('hidden', editing);
  if (canvasEl) canvasEl.classList.toggle('hidden', !editing || Boolean(loadingText));
  if (statusEl) {
    statusEl.textContent = loadingText || '';
    statusEl.classList.toggle('hidden', !loadingText);
  }
  if (controlsEl) controlsEl.classList.toggle('hidden', !editing || Boolean(loadingText));
  if (viewActionsEl) viewActionsEl.classList.toggle('hidden', editing);
  if (editActionsEl) editActionsEl.classList.toggle('hidden', !editing);
  if (retailWrapEl) {
    const hasRetailChips = Boolean(retailChipsEl && retailChipsEl.querySelector('a.retail-chip'));
    retailWrapEl.classList.toggle('hidden', editing || !hasRetailChips);
  }

  if (fitBtn) {
    const isCover = state.photoEditor.fitMode === 'cover';
    fitBtn.textContent = isCover ? 'Llenar cuadro (zoom)' : 'Ajustar completa (sin recortar)';
    fitBtn.classList.toggle('is-cover', isCover);
  }
  if (saveBtn) {
    saveBtn.disabled = saving || Boolean(loadingText);
    saveBtn.textContent = saving
      ? (isNew ? 'Subiendo foto...' : 'Guardando...')
      : (isNew ? 'Subir foto' : 'Guardar foto corregida');
  }
  if (cancelBtn) cancelBtn.disabled = saving;
  toolBtns.forEach((b) => { b.disabled = saving; });
}

function loadImageFromDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('No se pudo cargar la imagen en el editor.'));
    img.src = dataUrl;
  });
}

function renderPhotoEditorCanvas() {
  const ed = state.photoEditor;
  const canvas = document.getElementById('modal-foto-canvas');
  if (!canvas || !ed.image) return;

  const size = 800;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, size, size);

  const img = ed.image;
  const srcW = img.naturalWidth || img.width || 1;
  const srcH = img.naturalHeight || img.height || 1;
  const rot = ((ed.rotation % 360) + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  const effW = swapped ? srcH : srcW;
  const effH = swapped ? srcW : srcH;

  const scale = ed.fitMode === 'cover'
    ? Math.max(size / effW, size / effH)
    : Math.min(size / effW, size / effH);

  const drawW = srcW * scale;
  const drawH = srcH * scale;

  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();
}

function resetPhotoEditorState() {
  state.photoEditor = {
    active: false,
    mode: 'existing',
    codigo: null,
    cameraCtx: null,
    image: null,
    srcDataUrl: '',
    rotation: 0,
    fitMode: 'contain',
    saving: false
  };
}

function rotatePhotoEditor(deltaDeg) {
  if (!state.photoEditor.active || !state.photoEditor.image || state.photoEditor.saving) return;
  state.photoEditor.rotation = (((state.photoEditor.rotation + deltaDeg) % 360) + 360) % 360;
  renderPhotoEditorCanvas();
}

function togglePhotoEditorFit() {
  if (!state.photoEditor.active || !state.photoEditor.image || state.photoEditor.saving) return;
  state.photoEditor.fitMode = state.photoEditor.fitMode === 'cover' ? 'contain' : 'cover';
  renderPhotoEditorCanvas();
  setPhotoEditorUiState({
    editing: true,
    isNew: state.photoEditor.mode === 'new',
    saving: state.photoEditor.saving
  });
}

async function openPhotoEditorModalForNew(item, dataUrl, cameraCtx) {
  state.modalFotoCodigo = item.c;
  state.photoEditor = {
    active: true,
    mode: 'new',
    codigo: item.c,
    cameraCtx,
    image: null,
    srcDataUrl: dataUrl,
    rotation: 0,
    fitMode: 'contain',
    saving: false
  };
  document.getElementById('modal-foto-title').textContent = `${item.c} · ${item.d}`;
  openModal('modal-foto');
  setPhotoEditorUiState({ editing: true, loadingText: 'Preparando vista previa...', isNew: true });

  try {
    state.photoEditor.image = await loadImageFromDataUrl(dataUrl);
    renderPhotoEditorCanvas();
    setPhotoEditorUiState({ editing: true, loadingText: '', isNew: true });
  } catch (err) {
    resetPhotoEditorState();
    closeModal('modal-foto');
    showToast('Error al preparar vista previa: ' + err.message);
  }
}

async function startEditExistingPhoto() {
  const codigo = state.modalFotoCodigo;
  if (!codigo) return;
  const item = state.catalogoMap.get(codigo);
  if (!item || !item.uf) {
    showToast('Este producto aún no tiene foto guardada.');
    return;
  }

  state.photoEditor = {
    active: true,
    mode: 'existing',
    codigo,
    cameraCtx: null,
    image: null,
    srcDataUrl: '',
    rotation: 0,
    fitMode: 'contain',
    saving: false
  };

  setPhotoEditorUiState({ editing: true, loadingText: 'Cargando original...', isNew: false });

  try {
    let dataUrl = '';
    if (String(item.uf).indexOf('data:') === 0) {
      dataUrl = item.uf;
    } else {
      if (!navigator.onLine) {
        throw new Error('Sin conexión para cargar la imagen original desde Drive.');
      }
      const res = await callGasApi('obtener_foto_base64', { codigo });
      if (!res || !res.ok || !res.data_url) {
        throw new Error((res && res.error) || 'No se pudo obtener la imagen original.');
      }
      dataUrl = res.data_url;
    }

    if (!state.photoEditor.active || state.photoEditor.codigo !== codigo) return;
    state.photoEditor.srcDataUrl = dataUrl;
    state.photoEditor.image = await loadImageFromDataUrl(dataUrl);
    renderPhotoEditorCanvas();
    setPhotoEditorUiState({ editing: true, loadingText: '', isNew: false });
  } catch (err) {
    playBeep('error');
    resetPhotoEditorState();
    setPhotoEditorUiState({ editing: false });
    showToast(err.message || 'No se pudo abrir el editor de foto.');
  }
}

function cancelPhotoEditor() {
  const wasNew = state.photoEditor.mode === 'new';
  resetPhotoEditorState();
  setPhotoEditorUiState({ editing: false });
  if (wasNew) {
    closeModal('modal-foto');
  }
}

async function savePhotoEditorChanges() {
  const ed = state.photoEditor;
  if (!ed.active || !ed.image || ed.saving || !ed.codigo) return;
  const item = state.catalogoMap.get(ed.codigo);
  if (!item) return;

  const canvas = document.getElementById('modal-foto-canvas');
  if (!canvas) return;

  ed.saving = true;
  setPhotoEditorUiState({ editing: true, isNew: ed.mode === 'new', saving: true });

  const exportedDataUrl = canvas.toDataURL('image/jpeg', 0.84);

  if (ed.mode === 'new') {
    const payload = {
      codigo: item.c,
      image_base64: exportedDataUrl,
      marca: item.m,
      nombre: item.d,
      familia: item.f || 'SIN_FAMILIA',
      reemplazar: Boolean(ed.cameraCtx && ed.cameraCtx.reemplazar)
    };

    item.ft = 1;
    item.uf = exportedDataUrl;
    renderTable();
    renderPinnedPanel();
    resetPhotoEditorState();
    setPhotoEditorUiState({ editing: false });
    closeModal('modal-foto');
    showToast(`📷 Subiendo foto de ${item.c}...`);

    if (!navigator.onLine) {
      state.offlineFotos.push(payload);
      await persistAuxOfflineQueues();
      await persistCatalogCache();
      return;
    }

    callGasApi('subir_foto', payload)
      .then(async (res) => {
        if (res.url_foto) item.uf = res.url_foto;
        item.ft = 1;
        await persistCatalogCache();
        renderTable();
        renderPinnedPanel();
        showToast(`✓ Foto guardada (${item.c}).`);
      })
      .catch(async () => {
        state.offlineFotos.push(payload);
        await persistAuxOfflineQueues();
      });
    return;
  }

  // Modo 'existing': guardar en Drive reemplazando solo la celda URL en 1_Maestro_App
  try {
    if (!navigator.onLine) {
      throw new Error('Sin conexión. Conéctate a internet para reemplazar la foto en Drive.');
    }
    const res = await callGasApi('reemplazar_foto', {
      codigo: item.c,
      image_base64: exportedDataUrl
    });
    if (!res || !res.ok || !res.url_foto) {
      throw new Error((res && res.error) || 'No se pudo reemplazar la foto.');
    }

    item.ft = 1;
    item.uf = res.url_foto;
    await persistCatalogCache();
    renderTable();
    renderPinnedPanel();

    const imgEl = document.getElementById('modal-foto-img');
    if (imgEl) imgEl.src = getDriveThumbUrl(res.url_foto, 1000) || res.url_foto;

    resetPhotoEditorState();
    setPhotoEditorUiState({ editing: false });
    playBeep('success');
    showToast(`✓ Foto corregida (${item.c}).`);
  } catch (err) {
    ed.saving = false;
    setPhotoEditorUiState({ editing: true, isNew: false, saving: false });
    playBeep('error');
    showToast(err.message || 'Error al guardar la foto corregida.');
  }
}

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
  if (id === 'modal-foto' && state.photoEditor && state.photoEditor.active) {
    resetPhotoEditorState();
    setPhotoEditorUiState({ editing: false });
  }
  document.getElementById(id).classList.add('hidden');
}

function getOpenModalElement() {
  const modals = document.querySelectorAll('.modal-overlay:not(.hidden)');
  return modals.length > 0 ? modals[modals.length - 1] : null;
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

  if (!desc) { showToast('Ingresa una descripción.'); return; }
  const cant = Number(cantRaw);
  if (!cantRaw || isNaN(cant) || cant <= 0) { showToast('Cantidad inválida.'); return; }

  btn.disabled = true;
  const payload = {
    uuid: generateUUID(),
    id_bloque: state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '',
    ubicacion: state.zonaActiva,
    descripcion: desc,
    cantidad: roundNum(cant, 4),
    condicion: cond,
    image_base64: state.sinCodPhotoBase64 || ''
  };

  try {
    if (!navigator.onLine) {
      state.offlineSinCodigo.push(payload);
      await persistAuxOfflineQueues();
      closeModal('modal-sin-codigo');
      showToast('🟠 Sin código guardado en cola offline.');
      return;
    }
    await callGasApi('registrar_sin_codigo', payload);
    closeModal('modal-sin-codigo');
    playBeep('success');
    showToast(`✓ Registrado sin código (${formatQty(cant)}).`);
  } catch (_) {
    state.offlineSinCodigo.push(payload);
    await persistAuxOfflineQueues();
    closeModal('modal-sin-codigo');
    showToast('🟠 Sin código guardado en cola offline.');
  } finally {
    btn.disabled = false;
  }
}

function openPhotoViewerModal(codigo) {
  const item = state.catalogoMap.get(codigo);
  if (!item) return;
  resetPhotoEditorState();
  setPhotoEditorUiState({ editing: false });
  state.modalFotoCodigo = codigo;
  document.getElementById('modal-foto-title').textContent = `${item.c} · ${item.d}`;
  const fullUrl = item.uf ? (getDriveThumbUrl(item.uf, 1000) || item.uf) : '';
  document.getElementById('modal-foto-img').src = fullUrl;
  const fotoRetailWrap = document.getElementById('modal-foto-retail-wrap');
  const fotoRetailChips = document.getElementById('modal-foto-retail-chips');
  if (fotoRetailWrap && fotoRetailChips) {
    const chipCount = renderRetailSearchChips(
      fotoRetailChips,
      cleanProductSearchText(item),
      item,
      { includeMercadoLibre: false, includeAbrirFoto: false }
    );
    fotoRetailWrap.classList.toggle('hidden', chipCount === 0);
  }
  openModal('modal-foto');
}

function openSuggestPriceModal(codigo) {
  if (!state.session || state.session.rol !== 'SUPERVISOR') return;
  const item = state.catalogoMap.get(codigo);
  if (!item) return;

  state.modalPrecioCodigo = codigo;
  document.getElementById('modal-precio-item').textContent = `${item.c} · ${item.d} (${item.u})`;
  document.getElementById('modal-precio-actual').textContent =
    item.p !== undefined ? `Precio actual: S/ ${Number(item.p).toFixed(2)}` : 'Precio actual no disponible';
  document.getElementById('input-precio-sugerido').value = item.p > 0 ? Number(item.p).toFixed(2) : '';
  updateRetailSearchPanel('modal-precio-retail', item, true);
  openModal('modal-precio');
}

async function submitSuggestPrice() {
  if (!state.modalPrecioCodigo) return;
  const val = Number(document.getElementById('input-precio-sugerido').value);
  const btn = document.getElementById('btn-save-precio');
  if (isNaN(val) || val <= 0) { showToast('Ingresa un precio mayor a 0.'); return; }

  btn.disabled = true;
  try {
    await callGasApi('sugerir_precio', { codigo: state.modalPrecioCodigo, precio_sugerido: roundNum(val, 2) });
    closeModal('modal-precio');
    playBeep('success');
    showToast(`✓ Precio sugerido S/ ${val.toFixed(2)} (${state.modalPrecioCodigo}).`);
  } catch (err) {
    playBeep('error');
    showToast('Error al sugerir precio: ' + err.message);
  } finally {
    btn.disabled = false;
  }
}

function openPerfilModal() {
  document.getElementById('perfil-device-id').textContent = state.deviceId;
  document.getElementById('perfil-device-info').textContent = state.deviceInfo || 'Desconocido';
  document.getElementById('input-perfil-alias').value = state.deviceAlias || '';
  openModal('modal-perfil');
}

function preloadEntryIntoPinnedForm(item, entryData) {
  const formulaRaw = String(entryData.formula || entryData.calculo || '').trim();
  const qtyVal = entryData.cantidad !== undefined && entryData.cantidad !== null
    ? Number(entryData.cantidad)
    : null;
  const condVal = String(entryData.condicion || 'BUENO').trim().toUpperCase();
  const zonaVal = String(entryData.zona || entryData.ubicacion || '').trim();
  const notaVal = String(entryData.nota || '').trim();
  const rondaVal = Math.max(1, Number(entryData.ronda) || 1);
  const precioVal = entryData.precio !== undefined && Number(entryData.precio) > 0
    ? roundNum(Number(entryData.precio), 2)
    : null;
  const precioAlmVal = String(entryData.almacen_precio || '').trim();

  if (zonaVal) setOrAddZona(zonaVal);

  // Si ya está abierto el mismo producto en el panel, conservar su logData y precargar arriba directo
  if (state.pinned && state.pinned.item.c === item.c) {
    let expr = '';
    if (formulaRaw && evaluarExpresionSegura(formulaRaw) !== null) {
      expr = formulaRaw.replace(/\s+/g, '');
    } else if (qtyVal !== null && !isNaN(qtyVal)) {
      expr = formatQty(qtyVal);
    }
    state.pinned.ronda = rondaVal;
    state.pinned.condicion = condVal || 'BUENO';
    state.pinned.expr = expr;
    state.pinned.nota = notaVal;
    state.pinned.notaOpen = Boolean(notaVal);
    if (precioVal !== null) {
      state.pinned.precioAlmacen = precioAlmVal || getDefaultPriceStoreForSession();
      state.pinned.precioDraft = precioVal.toFixed(2);
      state.pinned.precioDirty = true;
      state.pinned.precioOpen = true;
    }
    state.pinned.audioTexto = entryData.audio_texto || '';
    renderPinnedPanel({ syncInputVal: true, focusOnSelect: true });
    renderTable({ preserveScroll: true });
    return;
  }

  pinProduct(item, {
    ronda: rondaVal,
    initialQty: qtyVal,
    initialFormula: formulaRaw,
    initialCondicion: condVal || 'BUENO',
    initialNota: notaVal,
    initialPrecio: precioVal,
    initialPrecioAlmacen: precioAlmVal,
    audioTexto: entryData.audio_texto || ''
  });
}

/* ============================================================================
 * 12.A. MODAL EDITAR / RECLASIFICAR / DIVIDIR / SOLO ANULAR (v13)
 * ============================================================================ */

function getCorregirConditionClass(cond) {
  if (cond === 'BUENO') return 'is-active-ok';
  if (cond === 'VENCIDO') return 'is-active-vencido';
  return 'is-active-warn';
}

function setCondChipGroupValue(containerId, condVal) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const target = String(condVal || 'BUENO').trim().toUpperCase();
  container.querySelectorAll('[data-cond]').forEach((btn) => {
    const v = btn.getAttribute('data-cond');
    btn.className = 'tonal-chip' + (v === 'VENCIDO' ? ' tonal-chip--vencido' : '');
    if (v === target) btn.classList.add(getCorregirConditionClass(v));
  });
}

function getCondChipGroupValue(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return 'BUENO';
  const active = container.querySelector('.is-active-ok, .is-active-warn, .is-active-vencido');
  return active ? (active.getAttribute('data-cond') || 'BUENO') : 'BUENO';
}

function populateCorregirZonaSelect(selectId, selectedZona, allowNewOption = false) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const zonasBase = Array.isArray(state.zonas) && state.zonas.length > 0 ? state.zonas.slice() : CONFIG.DEFAULT_ZONAS.slice();
  const selTrim = String(selectedZona || '').trim();
  if (selTrim && !zonasBase.some((z) => z.toLowerCase() === selTrim.toLowerCase())) {
    zonasBase.unshift(selTrim);
  }
  let html = zonasBase.map((z) => `<option value="${escapeHtml(z)}">${escapeHtml(z)}</option>`).join('');
  if (allowNewOption) {
    html += '<option value="__NUEVA__">+ Nueva zona...</option>';
  }
  sel.innerHTML = html;
  sel.value = selTrim || zonasBase[0] || 'Mostrador';
}

function setCorregirModalMode(modo) {
  const safeMode = (modo === 'dividir' || modo === 'anular') ? modo : 'editar';
  if (state.modalCorregirEntry) {
    state.modalCorregirEntry.modo = safeMode;
  }
  document.querySelectorAll('#corregir-modo-tabs [data-corregir-modo]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-corregir-modo') === safeMode);
  });
  const pEdit = document.getElementById('corregir-panel-editar');
  const pDiv = document.getElementById('corregir-panel-dividir');
  const pAnu = document.getElementById('corregir-panel-anular');
  if (pEdit) pEdit.classList.toggle('hidden', safeMode !== 'editar');
  if (pDiv) pDiv.classList.toggle('hidden', safeMode !== 'dividir');
  if (pAnu) pAnu.classList.toggle('hidden', safeMode !== 'anular');

  const btnEdit = document.getElementById('btn-confirm-corregir');
  const btnDiv = document.getElementById('btn-confirm-dividir');
  const btnAnu = document.getElementById('btn-confirm-solo-anular');
  if (btnEdit) btnEdit.classList.toggle('hidden', safeMode !== 'editar');
  if (btnDiv) btnDiv.classList.toggle('hidden', safeMode !== 'dividir');
  if (btnAnu) btnAnu.classList.toggle('hidden', safeMode !== 'anular');

  const errEl = document.getElementById('modal-corregir-error');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  if (safeMode === 'dividir') updateDividirLivePreview();
}

function updateDividirLivePreview() {
  const entry = state.modalCorregirEntry;
  const totalOrig = entry ? Number(entry.cantidad) || 0 : 0;
  const rawB = String((document.getElementById('corregir-div-b-cant') || {}).value || '').replace(',', '.').trim();
  const cantB = Number(rawB);
  const bValid = rawB !== '' && isFinite(cantB) && cantB > 0 && cantB < totalOrig;
  const aEl = document.getElementById('dividir-preview-a');
  const bEl = document.getElementById('dividir-preview-b');
  if (!aEl || !bEl) return;
  if (bValid) {
    const cantA = roundNum(totalOrig - cantB, 4);
    aEl.textContent = `${formatQty(cantA)} ${getCondChipGroupValue('corregir-div-a-conds')}`;
    bEl.textContent = `${formatQty(cantB)} ${getCondChipGroupValue('corregir-div-b-conds')}`;
  } else {
    aEl.textContent = `${formatQty(totalOrig)} (original)`;
    bEl.textContent = '0';
  }
}

function startEditCountEntry(entry) {
  if (!state.session || !entry || !entry.codigo) return;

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

  // Caso A: Pendiente en cola local inv_ia_tx_queue (no subida aún al servidor)
  const targetTxKey = String(entry.client_tx_id || entry.uuid || '').trim();
  const localTx = targetTxKey
    ? state.txQueue.find((q) => {
      const qTx = String(q.client_tx_id || '').trim();
      const qUid = String(q.uuid || '').trim();
      return (qTx && qTx === targetTxKey) || (qUid && qUid === targetTxKey);
    })
    : null;

  if (!localTx && !canUserEditHistoryItem(entry, false)) return;
  if (!localTx && !navigator.onLine) {
    playBeep('error');
    showToast('Sin conexión para editar o anular un registro ya confirmado en el Sheet.');
    return;
  }

  const origObj = localTx || entry;
  state.modalCorregirEntry = {
    isPendingLocal: Boolean(localTx),
    localTxId: localTx ? String(localTx.client_tx_id || localTx.uuid).trim() : '',
    uuid: String(origObj.uuid || '').trim(),
    client_tx_id: String(origObj.client_tx_id || '').trim(),
    codigo: item.c,
    cantidad: Number(origObj.cantidad) || 0,
    formula: String(origObj.formula || origObj.calculo || '').trim(),
    condicion: String(origObj.condicion || 'BUENO').trim().toUpperCase(),
    zona: String(origObj.zona || origObj.ubicacion || state.zonaActiva || 'Mostrador').trim(),
    nota: String(origObj.nota || '').trim(),
    fecha_hora: origObj.fecha_hora || '',
    usuario: String(origObj.usuario || '').trim(),
    ronda: Math.max(1, Number(origObj.ronda) || 1),
    modo: 'editar'
  };

  const titleEl = document.getElementById('modal-corregir-title');
  if (titleEl) titleEl.textContent = localTx ? 'Editar toma en cola local' : 'Editar / Reclasificar toma';

  const summaryEl = document.getElementById('modal-corregir-summary');
  const qtySign = state.modalCorregirEntry.cantidad >= 0 ? '+' : '';
  const formulaNote = state.modalCorregirEntry.formula ? ` (${state.modalCorregirEntry.formula})` : '';
  const fechaHoraTxt = formatFechaHoraHistorial(state.modalCorregirEntry.fecha_hora, true);
  const badgeLocal = localTx ? ' <span class="micro-tag micro-tag-pend">⏳ En cola</span>' : '';

  summaryEl.innerHTML = `
    <div><strong>${escapeHtml(item.c)} · ${escapeHtml(item.d)}</strong>${badgeLocal}</div>
    <div>Fecha y hora: <strong class="tabular-nums">${escapeHtml(fechaHoraTxt)}</strong></div>
    <div>Actual: <strong class="tabular-nums">${escapeHtml(qtySign + formatQty(state.modalCorregirEntry.cantidad))} ${escapeHtml(item.u)}${escapeHtml(formulaNote)}</strong> · <strong>${escapeHtml(state.modalCorregirEntry.condicion)}</strong> · ${escapeHtml(state.modalCorregirEntry.zona)}</div>`;

  // Precargar controles Editar
  const cantEditEl = document.getElementById('corregir-edit-cant');
  if (cantEditEl) cantEditEl.value = String(state.modalCorregirEntry.cantidad);
  setCondChipGroupValue('corregir-edit-conds', state.modalCorregirEntry.condicion);
  populateCorregirZonaSelect('corregir-edit-zona', state.modalCorregirEntry.zona, true);
  const nuevaZonaRow = document.getElementById('corregir-edit-zona-nueva-row');
  const nuevaZonaInput = document.getElementById('corregir-edit-zona-nueva');
  if (nuevaZonaRow) nuevaZonaRow.classList.add('hidden');
  if (nuevaZonaInput) nuevaZonaInput.value = '';
  const notaEditEl = document.getElementById('corregir-edit-nota');
  if (notaEditEl) notaEditEl.value = state.modalCorregirEntry.nota;

  // Precargar controles Dividir
  setCondChipGroupValue('corregir-div-a-conds', state.modalCorregirEntry.condicion);
  populateCorregirZonaSelect('corregir-div-a-zona', state.modalCorregirEntry.zona, false);
  const divBCant = document.getElementById('corregir-div-b-cant');
  if (divBCant) divBCant.value = '';
  setCondChipGroupValue('corregir-div-b-conds', state.modalCorregirEntry.condicion === 'VENCIDO' ? 'DAÑADO' : 'VENCIDO');
  populateCorregirZonaSelect('corregir-div-b-zona', state.modalCorregirEntry.zona, false);
  const divBNota = document.getElementById('corregir-div-b-nota');
  if (divBNota) divBNota.value = '';

  setCorregirModalMode('editar');
  openModal('modal-corregir');
}

function handleCorrectRecentAction(recentKey) {
  if (!state.session || !recentKey) return;
  const recentList = getRecentInventoriedItems(6);
  const entry = recentList.find((r) => r._key === recentKey);
  if (!entry || !canUserCorrectRecent(entry)) return;
  startEditCountEntry(entry);
}

function findConfirmedHistoryEntry(uuid, fallbackCode = '') {
  if (!uuid) return null;
  let confirmedItem = null;
  if (state.pinned && state.pinned.logData && Array.isArray(state.pinned.logData.items)) {
    confirmedItem = state.pinned.logData.items.find((x) => String(x.uuid || '').trim() === uuid);
  }
  if (!confirmedItem && state.modalLogData && Array.isArray(state.modalLogData.items)) {
    confirmedItem = state.modalLogData.items.find((x) => String(x.uuid || '').trim() === uuid);
  }
  if (!confirmedItem && Array.isArray(state.ultimosBloque)) {
    confirmedItem = state.ultimosBloque.find((x) => String(x.uuid || '').trim() === uuid);
  }
  if (!confirmedItem) return null;
  return {
    ...confirmedItem,
    codigo: confirmedItem.codigo || fallbackCode
  };
}

function handleAnnulRecentAction(recentKey) {
  if (!state.session || !recentKey) return;
  const recentList = getRecentInventoriedItems(6);
  const entry = recentList.find((r) => r._key === recentKey);
  if (!entry || !canUserCorrectRecent(entry)) return;
  promptSoloAnularEntry(entry);
}

function promptSoloAnularEntry(entry) {
  if (!state.session || !entry || !entry.codigo) return;
  const item = state.catalogoMap.get(entry.codigo);
  const descShort = item ? shortenDesc(item.d, 48) : entry.codigo;
  const qtySign = Number(entry.cantidad) >= 0 ? '+' : '';
  const ok = window.confirm(
    `¿Solo anular esta toma?\n` +
    `${entry.codigo} · ${descShort}\n` +
    `Cantidad: ${qtySign}${formatQty(entry.cantidad)}${entry.zona ? ' · Zona: ' + entry.zona : ''}\n\n` +
    `Quedará auditada como ANULADO sin reabrir ni precargar este código.`
  );
  if (!ok) return;
  executeSoloAnularEntry(entry);
}

async function executeSoloAnularEntry(entry, triggerBtn = null) {
  if (!state.session || !entry || !entry.codigo) return;

  // Caso A: Pendiente local en cola (sin subir aún a Sheets)
  const targetTxKey = String(entry.client_tx_id || entry.uuid || '').trim();
  const localTx = targetTxKey
    ? state.txQueue.find((q) => {
      const qTx = String(q.client_tx_id || '').trim();
      const qUid = String(q.uuid || '').trim();
      return (qTx && qTx === targetTxKey) || (qUid && qUid === targetTxKey);
    })
    : null;

  if (localTx) {
    const removeId = String(localTx.client_tx_id || localTx.uuid).trim();
    state.txQueue = state.txQueue.filter((q) => String(q.client_tx_id || q.uuid).trim() !== removeId);
    const withErr = state.txQueue.find((t) => t.lastError);
    state.txFailed = Boolean(withErr);
    state.lastTxError = withErr ? withErr.lastError : '';
    if (state.lastSavedForUndo && state.lastSavedForUndo.uuid === removeId) {
      hideToast();
      state.lastSavedForUndo = null;
    }
    saveTxQueue();
    invalidateLogCacheForCode(entry.codigo, true);
    closeModal('modal-corregir');
    closeModal('modal-log-producto');
    if (state.pinned && state.pinned.item.c === entry.codigo) {
      unpinProduct({ returnFocusSearch: true });
    } else {
      focusSearchInputOnDesktop(true);
    }
    renderTable({ preserveScroll: true });
    playBeep('stop');
    showToast('Toma anulada. Ahora busca el código correcto.');
    return;
  }

  // Caso B: Confirmada en Google Sheets
  if (!entry.uuid) return;
  if (!navigator.onLine) {
    playBeep('error');
    showToast('Sin conexión para anular un registro ya confirmado en el Sheet.');
    return;
  }

  const errEl = document.getElementById('modal-corregir-error');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }

  const btnCorregir = document.getElementById('btn-confirm-corregir');
  const prevBtnTxt = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = 'Anulando...';
  }
  if (btnCorregir) btnCorregir.disabled = true;

  try {
    await callGasApi('anular_conteo', { uuid: entry.uuid });

    state.ultimosBloque = state.ultimosBloque.filter((u) => String(u.uuid || '').trim() !== entry.uuid);
    removeAnnulledUuidFromLogCache(entry.codigo, entry.uuid);
    invalidateLogCacheForCode(entry.codigo, true);

    closeModal('modal-corregir');
    closeModal('modal-log-producto');
    state.modalCorregirEntry = null;

    // NO reabrir ni precargar el formulario de cantidad de ese código erróneo
    if (state.pinned && state.pinned.item.c === entry.codigo) {
      unpinProduct({ returnFocusSearch: false });
    }

    await fetchResumenBloque(true);
    renderTable({ preserveScroll: true });
    playBeep('stop');
    showToast('Toma anulada. Ahora busca el código correcto.');
    focusSearchInputOnDesktop(true);
  } catch (err) {
    const realMsg = (err && err.message) ? err.message : String(err);
    playBeep('error');
    if (errEl) {
      errEl.textContent = realMsg;
      errEl.classList.remove('hidden');
    }
    showToast('No se pudo anular: ' + realMsg);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevBtnTxt || 'Solo anular';
    }
    if (btnCorregir) btnCorregir.disabled = false;
  }
}

function handleHistoryRowClick(e) {
  const discardBtn = e.target.closest('[data-discard-tx]');
  if (discardBtn) {
    e.preventDefault();
    e.stopPropagation();
    promptDiscardQueueTx(discardBtn.getAttribute('data-discard-tx'));
    return;
  }

  const annulBtn = e.target.closest('[data-history-annul="1"]');
  if (annulBtn) {
    e.preventDefault();
    e.stopPropagation();
    if (!state.session) return;
    const isPending = annulBtn.getAttribute('data-pending') === '1';
    const txKey = String(annulBtn.getAttribute('data-tx-key') || '').trim();
    const uuid = String(annulBtn.getAttribute('data-uuid') || '').trim();
    const codigo = String(annulBtn.getAttribute('data-code') || (state.pinned ? state.pinned.item.c : '')).trim();
    if (isPending || txKey) {
      const localTx = state.txQueue.find((q) => {
        const qTx = String(q.client_tx_id || '').trim();
        const qUid = String(q.uuid || '').trim();
        return (txKey && (qTx === txKey || qUid === txKey)) || (uuid && qUid === uuid);
      });
      if (localTx) {
        promptSoloAnularEntry(localTx);
        return;
      }
    }
    const found = findConfirmedHistoryEntry(uuid, codigo);
    if (found && canUserEditHistoryItem(found, false)) {
      promptSoloAnularEntry(found);
    }
    return;
  }

  const rowEl = e.target.closest('[data-history-edit="1"]');
  if (!rowEl || !state.session) return;

  const isPending = rowEl.getAttribute('data-pending') === '1';
  const txKey = String(rowEl.getAttribute('data-tx-key') || '').trim();
  const uuid = String(rowEl.getAttribute('data-uuid') || '').trim();
  const codigo = String(rowEl.getAttribute('data-code') || (state.pinned ? state.pinned.item.c : '')).trim();

  if (isPending || txKey) {
    const localTx = state.txQueue.find((q) => {
      const qTx = String(q.client_tx_id || '').trim();
      const qUid = String(q.uuid || '').trim();
      return (txKey && (qTx === txKey || qUid === txKey)) || (uuid && qUid === uuid);
    });
    if (localTx) {
      startEditCountEntry(localTx);
      return;
    }
  }

  const confirmedItem = findConfirmedHistoryEntry(uuid, codigo);
  if (!confirmedItem) return;
  startEditCountEntry(confirmedItem);
}

async function confirmCorregirSheetEntry() {
  const entry = state.modalCorregirEntry;
  if (!entry) {
    closeModal('modal-corregir');
    return;
  }

  const errEl = document.getElementById('modal-corregir-error');
  const showModalErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    }
    showToast(msg);
  };
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }

  const rawCant = String((document.getElementById('corregir-edit-cant') || {}).value || '').replace(',', '.').trim();
  const cantVal = Number(rawCant);
  if (!rawCant || !isFinite(cantVal) || cantVal <= 0) {
    showModalErr('Ingresa una cantidad válida mayor a 0.');
    return;
  }
  const condVal = getCondChipGroupValue('corregir-edit-conds');
  const zonaSel = String((document.getElementById('corregir-edit-zona') || {}).value || '').trim();
  let zonaVal = zonaSel;
  if (zonaSel === '__NUEVA__') {
    zonaVal = String((document.getElementById('corregir-edit-zona-nueva') || {}).value || '').trim();
    if (!zonaVal) {
      showModalErr('Escribe el nombre de la nueva zona.');
      return;
    }
    if (!state.zonas.some((z) => z.toLowerCase() === zonaVal.toLowerCase())) {
      state.zonas.push(zonaVal);
      localStorage.setItem(STORAGE_KEYS.ZONAS, JSON.stringify(state.zonas));
    }
  }
  if (!zonaVal) {
    showModalErr('La zona no puede estar vacía.');
    return;
  }
  const notaVal = String((document.getElementById('corregir-edit-nota') || {}).value || '').trim();

  // Caso A: Pendiente en cola local -> editar directo sin llamar servidor
  if (entry.isPendingLocal && entry.localTxId) {
    const idx = state.txQueue.findIndex((q) => String(q.client_tx_id || q.uuid).trim() === entry.localTxId);
    if (idx !== -1) {
      state.txQueue[idx] = {
        ...state.txQueue[idx],
        cantidad: roundNum(cantVal, 4),
        formula: String(roundNum(cantVal, 4)),
        condicion: condVal,
        zona: zonaVal,
        ubicacion: zonaVal,
        nota: notaVal
      };
      saveTxQueue();
      invalidateLogCacheForCode(entry.codigo, false);
      renderPinnedHistory();
      renderTable({ preserveScroll: true });
      closeModal('modal-corregir');
      state.modalCorregirEntry = null;
      playBeep('success');
      showToast(`✓ Toma local actualizada (${formatQty(cantVal)} ${condVal} · ${zonaVal}).`);
    }
    return;
  }

  // Caso B: Confirmada en Sheet -> editar_conteo atómico
  if (!entry.uuid) {
    closeModal('modal-corregir');
    return;
  }
  const btn = document.getElementById('btn-confirm-corregir');
  btn.disabled = true;
  btn.textContent = 'Guardando...';

  try {
    const res = await callGasApi('editar_conteo', {
      uuid: entry.uuid,
      modo: 'editar',
      cantidad: roundNum(cantVal, 4),
      condicion: condVal,
      zona: zonaVal,
      nota: notaVal
    });

    closeModal('modal-corregir');
    state.modalCorregirEntry = null;

    if (res && res.sin_cambios) {
      showToast('No hubo cambios respecto a la toma original.');
      return;
    }

    invalidateLogCacheForCode(entry.codigo, true);
    await fetchResumenBloque(true);
    if (state.pinned && state.pinned.item.c === entry.codigo) {
      await fetchLogProducto(entry.codigo, 'pinned', { force: true });
    }
    if (state.modalLogCodigo === entry.codigo) {
      await fetchLogProducto(entry.codigo, 'modal', { force: true });
    }
    renderTable({ preserveScroll: true });
    playBeep('success');
    showToast(`✓ Toma actualizada: ${res.resumen_reemplazo || (formatQty(cantVal) + ' ' + condVal)}`);
  } catch (err) {
    playBeep('error');
    showModalErr('No se pudo editar: ' + ((err && err.message) ? err.message : String(err)));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Guardar cambios';
  }
}

async function confirmDividirToma() {
  const entry = state.modalCorregirEntry;
  if (!entry) return;

  const errEl = document.getElementById('modal-corregir-error');
  const showModalErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    }
    showToast(msg);
  };
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }

  const totalOrig = roundNum(Number(entry.cantidad) || 0, 4);
  const rawB = String((document.getElementById('corregir-div-b-cant') || {}).value || '').replace(',', '.').trim();
  const cantB = roundNum(Number(rawB), 4);
  if (!rawB || !isFinite(cantB) || cantB <= 0 || cantB >= totalOrig) {
    showModalErr(`La cantidad B debe ser mayor a 0 y menor que ${formatQty(totalOrig)}.`);
    return;
  }
  const cantA = roundNum(totalOrig - cantB, 4);
  const condA = getCondChipGroupValue('corregir-div-a-conds');
  const zonaA = String((document.getElementById('corregir-div-a-zona') || {}).value || '').trim() || entry.zona;
  const condB = getCondChipGroupValue('corregir-div-b-conds');
  const zonaB = String((document.getElementById('corregir-div-b-zona') || {}).value || '').trim() || entry.zona;
  const notaB = String((document.getElementById('corregir-div-b-nota') || {}).value || '').trim();

  // Caso A: Pendiente local -> dividir directamente en la cola
  if (entry.isPendingLocal && entry.localTxId) {
    const idx = state.txQueue.findIndex((q) => String(q.client_tx_id || q.uuid).trim() === entry.localTxId);
    if (idx !== -1) {
      const origTx = state.txQueue[idx];
      const txA = {
        ...origTx,
        cantidad: cantA,
        formula: String(cantA),
        condicion: condA,
        zona: zonaA,
        ubicacion: zonaA
      };
      const newUidB = generateUUID();
      const txB = {
        ...origTx,
        uuid: newUidB,
        client_tx_id: 'TX-' + newUidB,
        cantidad: cantB,
        formula: String(cantB),
        condicion: condB,
        zona: zonaB,
        ubicacion: zonaB,
        nota: notaB
      };
      state.txQueue.splice(idx, 1, txA, txB);
      saveTxQueue();
      invalidateLogCacheForCode(entry.codigo, false);
      renderPinnedHistory();
      renderTable({ preserveScroll: true });
      closeModal('modal-corregir');
      state.modalCorregirEntry = null;
      playBeep('success');
      showToast(`✓ Toma local dividida: ${formatQty(cantA)} ${condA} + ${formatQty(cantB)} ${condB}.`);
    }
    return;
  }

  // Caso B: Confirmada en Sheet -> editar_conteo modo: 'dividir'
  const btn = document.getElementById('btn-confirm-dividir');
  btn.disabled = true;
  btn.textContent = 'Dividiendo...';

  try {
    const res = await callGasApi('editar_conteo', {
      uuid: entry.uuid,
      modo: 'dividir',
      partes: [
        { cantidad: cantA, condicion: condA, zona: zonaA, nota: entry.nota || '' },
        { cantidad: cantB, condicion: condB, zona: zonaB, nota: notaB }
      ]
    });

    closeModal('modal-corregir');
    state.modalCorregirEntry = null;
    invalidateLogCacheForCode(entry.codigo, true);
    await fetchResumenBloque(true);
    if (state.pinned && state.pinned.item.c === entry.codigo) {
      await fetchLogProducto(entry.codigo, 'pinned', { force: true });
    }
    if (state.modalLogCodigo === entry.codigo) {
      await fetchLogProducto(entry.codigo, 'modal', { force: true });
    }
    renderTable({ preserveScroll: true });
    playBeep('success');
    showToast(`✓ Toma dividida: ${res.resumen_reemplazo || (formatQty(cantA) + ' + ' + formatQty(cantB))}`);
  } catch (err) {
    playBeep('error');
    showModalErr('No se pudo dividir: ' + ((err && err.message) ? err.message : String(err)));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Dividir toma';
  }
}

/* ============================================================================
 * 12.B. INFORME DEL DÍA / BLOQUE (v8: EXCEL .XLSX, CSV UTF-8 BOM Y PDF A4)
 * ============================================================================ */

function getInformeRangeValidation() {
  const isRango = state.informe.modoFecha === 'rango';
  if (!isRango) {
    return { isRango: false, ok: true, error: '', fechaDesde: '', fechaHasta: '', etiqueta: '' };
  }
  const sDesde = String(state.informe.fechaDesde || '').trim();
  const sHasta = String(state.informe.fechaHasta || '').trim();
  const reYmd = /^\d{4}-\d{2}-\d{2}$/;
  if (!sDesde || !sHasta) {
    return { isRango: true, ok: false, error: 'Selecciona las fechas "Desde" y "Hasta".', fechaDesde: sDesde, fechaHasta: sHasta, etiqueta: '' };
  }
  if (!reYmd.test(sDesde) || !reYmd.test(sHasta)) {
    return { isRango: true, ok: false, error: 'Formato de fecha inválido (usa YYYY-MM-DD).', fechaDesde: sDesde, fechaHasta: sHasta, etiqueta: '' };
  }
  if (sDesde > sHasta) {
    return { isRango: true, ok: false, error: 'La fecha "Desde" no puede ser mayor que "Hasta".', fechaDesde: sDesde, fechaHasta: sHasta, etiqueta: '' };
  }
  return {
    isRango: true,
    ok: true,
    error: '',
    fechaDesde: sDesde,
    fechaHasta: sHasta,
    etiqueta: `${formatYmdToLatam(sDesde)} al ${formatYmdToLatam(sHasta)}`
  };
}

function getInformeParams() {
  const { hoyYmd } = getPeruTodayAndYesterdayYmd();
  const rv = getInformeRangeValidation();
  const isBloque = !rv.isRango && state.informe.periodo === 'BLOQUE_COMPLETO';
  const fecha = rv.isRango
    ? `${rv.fechaDesde}_a_${rv.fechaHasta}`
    : (isBloque ? 'BLOQUE_COMPLETO' : (state.informe.fecha || hoyYmd));
  const alcance = state.informe.alcance === 'MI_TURNO' ? 'MI_TURNO' : 'TIENDA';
  const idBloque = state.session && state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '';
  const isSup = state.session && state.session.rol === 'SUPERVISOR';
  const almacen = isSup
    ? (state.informe.almacen || state.session.almacen || 'SUPERVISOR')
    : (state.session ? state.session.almacen : '');
  const key = rv.isRango
    ? `${idBloque}|${almacen}|RANGO:${rv.fechaDesde}..${rv.fechaHasta}|${alcance}`
    : `${idBloque}|${almacen}|${fecha}|${alcance}`;
  return {
    id_bloque: idBloque,
    fecha,
    alcance,
    almacen,
    key,
    es_rango: rv.isRango,
    fecha_desde: rv.fechaDesde,
    fecha_hasta: rv.fechaHasta,
    etiqueta_periodo: rv.etiqueta,
    rangeValid: rv.ok,
    rangeError: rv.error
  };
}

function appendInformeRangePayload(payload, params) {
  if (params && params.es_rango) {
    payload.fecha_desde = params.fecha_desde;
    payload.fecha_hasta = params.fecha_hasta;
  }
  return payload;
}

function syncInformeControlsUI() {
  const isRango = state.informe.modoFecha === 'rango';
  const rv = getInformeRangeValidation();
  const isBloque = !isRango && state.informe.periodo === 'BLOQUE_COMPLETO';

  document.querySelectorAll('#informe-modo-fecha-chips [data-modo-fecha]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-modo-fecha') === (isRango ? 'rango' : 'dia'));
  });
  document.querySelectorAll('#informe-periodo-chips [data-periodo]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-periodo') === state.informe.periodo);
  });
  document.querySelectorAll('#informe-alcance-chips [data-alcance]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-alcance') === state.informe.alcance);
  });

  const periodoRow = document.getElementById('informe-periodo-row');
  if (periodoRow) periodoRow.classList.toggle('hidden', isRango);

  const fechaRow = document.getElementById('informe-fecha-row');
  if (fechaRow) fechaRow.classList.toggle('hidden', isRango || isBloque);

  const rangoBox = document.getElementById('informe-rango-box');
  if (rangoBox) rangoBox.classList.toggle('hidden', !isRango);

  const desdeInput = document.getElementById('rpt-fecha-desde');
  const hastaInput = document.getElementById('rpt-fecha-hasta');
  if (desdeInput && state.informe.fechaDesde && desdeInput.value !== state.informe.fechaDesde) {
    desdeInput.value = state.informe.fechaDesde;
  }
  if (hastaInput && state.informe.fechaHasta && hastaInput.value !== state.informe.fechaHasta) {
    hastaInput.value = state.informe.fechaHasta;
  }

  const rangoErrEl = document.getElementById('rpt-rango-error');
  if (rangoErrEl) {
    if (isRango && !rv.ok) {
      rangoErrEl.textContent = rv.error;
      rangoErrEl.classList.remove('hidden');
    } else {
      rangoErrEl.classList.add('hidden');
    }
  }

  const fechaInput = document.getElementById('informe-fecha-input');
  if (fechaInput && state.informe.fecha && fechaInput.value !== state.informe.fecha) {
    fechaInput.value = state.informe.fecha;
  }

  const isSup = Boolean(state.session && state.session.rol === 'SUPERVISOR');
  const supRow = document.getElementById('informe-sup-store-row');
  const supSelect = document.getElementById('informe-almacen-select');
  if (supRow) supRow.classList.toggle('hidden', !isSup);
  if (isSup && supSelect) {
    supSelect.value = state.informe.almacen || state.session.almacen || 'SUPERVISOR';
  }

  const subEl = document.getElementById('informe-sub-bloque');
  if (subEl && state.session) {
    const blqTxt = state.session.bloque_activo ? state.session.bloque_activo.id_bloque : 'Sin bloque';
    const perTxt = (isRango && rv.ok) ? ` · Rango: ${rv.etiqueta}` : '';
    subEl.textContent = `Bloque: ${blqTxt}${perTxt} · ${state.session.usuario || 'Operador'}`;
  }

  const queueWarn = document.getElementById('informe-queue-warn');
  if (queueWarn) {
    const pendCount = state.txQueue.length;
    if (pendCount > 0) {
      queueWarn.textContent = `⏳ Tienes ${pendCount} toma(s) en cola local pendientes de confirmar en Google Sheets.`;
      queueWarn.classList.remove('hidden');
    } else {
      queueWarn.classList.add('hidden');
    }
  }

  const tipoInf = state.informe.tipo || 'consolidado';
  document.querySelectorAll('#informe-tipo-tabs [data-tipo-informe]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-tipo-informe') === tipoInf);
  });
  const actComp = document.getElementById('informe-actions-compacto');
  const actCons = document.getElementById('informe-actions-consolidado');
  const actCat = document.getElementById('informe-actions-catalogo');
  const actSp = document.getElementById('informe-actions-sin-precio');
  const actDash = document.getElementById('informe-actions-dashboard');
  if (actComp) actComp.classList.toggle('hidden', tipoInf !== 'compacto');
  if (actCons) actCons.classList.toggle('hidden', tipoInf !== 'consolidado');
  if (actCat) actCat.classList.toggle('hidden', tipoInf !== 'catalogo');
  if (actSp) actSp.classList.toggle('hidden', tipoInf !== 'sin_precio');
  if (actDash) actDash.classList.toggle('hidden', tipoInf !== 'dashboard');

  const alcSp = state.informe.alcanceSinPrecio === 'catalogo' ? 'catalogo' : 'contados';
  document.querySelectorAll('#sin-precio-alcance-chips [data-alcance-sp]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.getAttribute('data-alcance-sp') === alcSp);
  });
  const spHint = document.getElementById('sin-precio-scope-hint');
  if (spHint) {
    const colLabel = (state.informe.almacen === 'TIENDA_4_PERFILES' || (!isSup && state.session && state.session.almacen === 'TIENDA_4_PERFILES'))
      ? 'precio_t4'
      : ((state.informe.almacen === 'SUPERVISOR' && isSup) ? 'precio_t2 / precio_t4' : 'precio_t2');
    if (alcSp === 'catalogo') {
      spHint.textContent = (isRango
        ? 'Aplica a todo el catálogo activo de la tienda (no depende del rango de fechas seleccionado). '
        : 'Recorre todo el catálogo activo de la tienda sin precio vigente. ')
        + `Excel/CSV trae columna exacta "${colLabel}" para pegar en 1_Maestro_App.`;
    } else {
      spHint.textContent = (isRango && rv.ok ? `Filtra solo contados entre ${rv.etiqueta} sin precio vigente. ` : 'Lista solo los productos contados en este reporte sin precio vigente. ')
        + `Excel/CSV trae columna exacta "${colLabel}" para pegar en 1_Maestro_App.`;
    }
  }

  // Bloquear botones de descarga cuando el rango es inválido (excepto Sin Precio en catálogo completo)
  const blockExport = Boolean(isRango && !rv.ok);
  if (!state.informe.exporting) {
    [
      'btn-export-xlsx', 'btn-export-pdf', 'btn-export-csv',
      'btn-export-compacto-pdf', 'btn-export-compacto-xlsx', 'btn-export-csv-compacto',
      'btn-export-catalogo-comercial', 'btn-export-catalogo-open', 'btn-export-catalogo-html',
      'btn-export-sin-precio-pdf', 'btn-export-sin-precio-xlsx', 'btn-export-sin-precio-csv',
      'btn-export-dashboard-open'
    ].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = blockExport;
    });
  }
}

function showInformeError(msg, highlightCsvFallback = false) {
  const errEl = document.getElementById('informe-error');
  const csvBtn = document.getElementById('btn-export-csv');
  if (!errEl) return;
  if (!msg) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
    if (csvBtn) csvBtn.classList.remove('is-fallback-highlight');
    return;
  }
  errEl.textContent = msg;
  errEl.classList.remove('hidden');
  if (csvBtn) csvBtn.classList.toggle('is-fallback-highlight', Boolean(highlightCsvFallback));
}

function renderInformePreviewKpis(report) {
  const loadingEl = document.getElementById('informe-loading');
  const contentEl = document.getElementById('informe-kpi-content');
  if (!loadingEl || !contentEl) return;

  loadingEl.classList.add('hidden');
  contentEl.classList.remove('hidden');

  const k = (report && report.kpis) ? report.kpis : {};
  const includePrice = Boolean(report && report.incluir_precio_tienda === true);
  document.getElementById('kpi-inicio').textContent = k.hora_inicio || '—';
  document.getElementById('kpi-fin').textContent = k.hora_fin || '—';
  document.getElementById('kpi-duracion').textContent = k.duracion_texto || '0 min';
  document.getElementById('kpi-productos').textContent = String(k.productos_contados || 0);
  document.getElementById('kpi-tomas').textContent = `${k.total_tomas || 0} (${formatQty(k.unidades_totales || 0)} u.)`;
  document.getElementById('kpi-anulados').textContent = String(k.anulados_periodo || 0);

  const pvRowEl = document.getElementById('informe-kpi-pv-row');
  if (pvRowEl) {
    if (includePrice) {
      const valPv = k.total_valorizado_pv !== null && k.total_valorizado_pv !== undefined ? Number(k.total_valorizado_pv) : 0;
      const conPr = Number(k.productos_con_precio || 0);
      const sinPr = Number(k.productos_sin_precio || 0);
      const undSinPr = Number(k.unidades_sin_precio || 0);
      document.getElementById('kpi-valorizado-pv').textContent = formatCurrencyPv(valPv);
      document.getElementById('kpi-valorizado-pv-sub').textContent = `${conPr} prod. con precio`;
      document.getElementById('kpi-sin-precio').textContent = `${sinPr} prod.`;
      document.getElementById('kpi-sin-precio-sub').textContent = `${formatQty(undSinPr)} und.`;
      const sinPrCard = document.getElementById('kpi-sin-precio-card');
      if (sinPrCard) sinPrCard.classList.toggle('has-pending', sinPr > 0);
      pvRowEl.classList.remove('hidden');
    } else {
      pvRowEl.classList.add('hidden');
    }
  }

  const condExtraEl = document.getElementById('kpi-condiciones-extra');
  if (condExtraEl) {
    const pills = [];
    if (Number(k.unidades_vencidas) > 0 || Number(k.productos_vencidos) > 0) {
      pills.push(`<span class="report-cond-pill report-cond-pill--vencido">VENCIDO: ${k.productos_vencidos || 0} prod. (${formatQty(k.unidades_vencidas || 0)} u.)</span>`);
    }
    if (Number(k.unidades_danadas) > 0 || Number(k.productos_danados) > 0) {
      pills.push(`<span class="report-cond-pill report-cond-pill--danado">DAÑADO: ${k.productos_danados || 0} prod. (${formatQty(k.unidades_danadas || 0)} u.)</span>`);
    }
    if (Number(k.unidades_retazo) > 0) {
      pills.push(`<span class="report-cond-pill">RETAZO: ${formatQty(k.unidades_retazo)} u.</span>`);
    }
    if (Number(k.unidades_custodia) > 0) {
      pills.push(`<span class="report-cond-pill">CUSTODIA: ${formatQty(k.unidades_custodia)} u.</span>`);
    }
    if (pills.length > 0) {
      condExtraEl.innerHTML = pills.join('');
      condExtraEl.classList.remove('hidden');
    } else {
      condExtraEl.innerHTML = '';
      condExtraEl.classList.add('hidden');
    }
  }

  const partEl = document.getElementById('kpi-participantes');
  const parts = Array.isArray(k.participantes) ? k.participantes : [];
  if (parts.length === 0) {
    partEl.innerHTML = '<strong>Participantes:</strong> Sin tomas activas en el filtro seleccionado.';
  } else {
    const itemsHtml = parts
      .map((p) => `${escapeHtml(p.etiqueta)} <strong>(${p.tomas}t · ${escapeHtml(p.primera_hora)}–${escapeHtml(p.ultima_hora)})</strong>`)
      .join(' · ');
    partEl.innerHTML = `<strong>Participantes (${parts.length}):</strong> ${itemsHtml}`;
  }
}

async function openInformeModal() {
  if (!state.session) return;
  const { hoyYmd } = getPeruTodayAndYesterdayYmd();
  if (!state.informe.fecha) {
    state.informe.fecha = hoyYmd;
  }
  if (!state.informe.fechaDesde) {
    const rawCorte = state.session.bloque_activo ? String(state.session.bloque_activo.fecha_corte || '').trim().slice(0, 10) : '';
    state.informe.fechaDesde = (/^\d{4}-\d{2}-\d{2}$/.test(rawCorte) && rawCorte <= hoyYmd)
      ? rawCorte
      : getPeruDaysAgoYmd(7);
  }
  if (!state.informe.fechaHasta) {
    state.informe.fechaHasta = hoyYmd;
  }
  if (state.session.rol === 'SUPERVISOR' && !state.informe.almacen) {
    state.informe.almacen = state.session.almacen || 'SUPERVISOR';
  }

  showInformeError('', false);
  syncInformeControlsUI();
  openModal('modal-informe');

  if (navigator.onLine && state.txQueue.length > 0) {
    await processTxQueue(false);
    syncInformeControlsUI();
  }
  await loadInformePreview();
}

async function loadInformePreview() {
  if (!state.session) return null;
  const loadingEl = document.getElementById('informe-loading');
  const contentEl = document.getElementById('informe-kpi-content');
  showInformeError('', false);

  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    if (loadingEl) {
      loadingEl.textContent = params.rangeError;
      loadingEl.classList.remove('hidden');
    }
    if (contentEl) contentEl.classList.add('hidden');
    return null;
  }

  if (!navigator.onLine) {
    if (loadingEl) {
      loadingEl.textContent = 'Sin conexión a internet para consultar el informe consolidado del servidor.';
      loadingEl.classList.remove('hidden');
    }
    if (contentEl) contentEl.classList.add('hidden');
    return null;
  }

  state.informe.loading = true;
  if (loadingEl) {
    loadingEl.textContent = params.es_rango
      ? `Consultando KPIs del ${params.etiqueta_periodo}...`
      : 'Consultando KPIs del período...';
    loadingEl.classList.remove('hidden');
  }
  if (contentEl) contentEl.classList.add('hidden');

  try {
    const res = await callGasApi('reporte_dia', appendInformeRangePayload({
      id_bloque: params.id_bloque,
      fecha: params.fecha,
      alcance: params.alcance,
      almacen: params.almacen,
      formato: 'json'
    }, params));
    state.informe.data = res;
    state.informe.dataKey = params.key;
    renderInformePreviewKpis(res);
    return res;
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    if (loadingEl) {
      loadingEl.textContent = 'No se pudo cargar la vista previa.';
      loadingEl.classList.remove('hidden');
    }
    showInformeError(msg, false);
    return null;
  } finally {
    state.informe.loading = false;
  }
}

function setInformeExportButtonsBusy(busy, activeBtnId = '', busyLabel = '') {
  state.informe.exporting = busy;
  const defaults = {
    'btn-export-xlsx': '📥 Excel (.xlsx)',
    'btn-export-pdf': '🖨 PDF Horizontal con Foto (pestaña nueva)',
    'btn-export-csv': '📄 CSV (respaldo)',
    'btn-export-compacto-pdf': '🖨 PDF Compacto (pestaña nueva)',
    'btn-export-compacto-xlsx': '📥 Excel (.xlsx)',
    'btn-export-csv-compacto': '📄 CSV',
    'btn-export-catalogo-comercial': '🛍 Abrir Catálogo Comercial',
    'btn-export-catalogo-open': '📱 Abrir Catálogo (Celular / Fichas)',
    'btn-export-catalogo-html': '⬇ Descargar HTML (WhatsApp)',
    'btn-export-sin-precio-pdf': '🖨 PDF / Vista imprimible (A4 vertical)',
    'btn-export-sin-precio-xlsx': '📥 Excel (.xlsx)',
    'btn-export-sin-precio-csv': '📄 CSV (Maestro)',
    'btn-export-dashboard-open': '📈 Abrir Dashboard Ejecutivo y Auditoría'
  };
  Object.keys(defaults).forEach((id) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.disabled = busy;
    btn.textContent = (busy && id === activeBtnId && busyLabel) ? busyLabel : defaults[id];
  });
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}

function escapeCsvCellClient(val) {
  if (val === undefined || val === null) return '';
  const s = String(val);
  if (/[",\r\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function buildClientCsvFromReportData(report) {
  const k = report.kpis || {};
  const canSeeStock = report.ver_stock === true;
  const includePrice = report.incluir_precio_tienda === true;
  const resumen = Array.isArray(report.resumen_productos) ? report.resumen_productos : [];
  const lines = [];
  const push = (arr) => lines.push(arr.map(escapeCsvCellClient).join(','));

  push(['CONSOLIDADO DE INVENTARIO FÍSICO', k.almacen_nombre || k.almacen || '']);
  push(['Bloque', k.id_bloque || '', 'Fecha / Período', k.fecha_reporte || '', 'Alcance', k.alcance_nombre || k.alcance || '']);
  push(['Generado por', k.generado_por || '', 'Generado en', k.generado_en || '']);
  push(['Inicio', k.hora_inicio || '', 'Última toma', k.hora_fin || '', 'Duración', k.duracion_texto || '', 'Productos', k.productos_contados || 0, 'Total tomas', k.total_tomas || 0, 'Unidades', k.unidades_totales || 0, 'Anulados', k.anulados_periodo || 0]);
  if (includePrice) {
    push([
      'Valorizado P.V. Ref. (S/)', Number(k.total_valorizado_pv || 0).toFixed(2),
      'Prod. con precio', k.productos_con_precio || 0,
      'Prod. sin precio', k.productos_sin_precio || 0,
      'Unid. sin precio', k.unidades_sin_precio || 0
    ]);
  }
  push(['Participantes', (k.participantes || []).map((p) => `${p.etiqueta} (${p.tomas}t)`).join(' | ') || 'Sin registros']);
  lines.push('');

  const headers = ['Codigo', 'Descripcion', 'Marca', 'Familia', 'Unidad'];
  if (includePrice) headers.push('Precio_Tienda', 'Total P.V. (S/)');
  headers.push('Total_Fisico');
  if (canSeeStock) headers.push('Sist.', 'Diferencia');
  headers.push('Tomas', 'Condiciones', 'Zonas', 'Primera_Hora', 'Ultima_Hora', 'Usuarios', 'Notas');
  push(headers);

  let sumaPv = 0;
  let excluidosPv = 0;
  resumen.forEach((p) => {
    const row = [p.codigo, p.descripcion, p.marca, p.familia, p.unidad];
    if (includePrice) {
      const prVal = p.precio_tienda;
      row.push(typeof prVal === 'number' ? prVal.toFixed(2) : (prVal || ''));
      const pvVal = (p.total_pv !== undefined && p.total_pv !== null && Number.isFinite(Number(p.total_pv)))
        ? roundNum(Number(p.total_pv), 2)
        : null;
      if (pvVal !== null) {
        sumaPv = roundNum(sumaPv + pvVal, 2);
        row.push(pvVal.toFixed(2));
      } else {
        excluidosPv++;
        row.push('');
      }
    }
    row.push(p.total_fisico);
    if (canSeeStock) {
      row.push(p.sist, p.diferencia);
    }
    row.push(p.tomas, p.condiciones, p.zonas, p.primera_hora, p.ultima_hora, p.usuarios, p.notas);
    push(row);
  });

  if (includePrice && resumen.length > 0) {
    const totRow = ['TOTAL VALORIZADO (P.V. REF.)', '', '', '', '', '', sumaPv.toFixed(2)];
    while (totRow.length < headers.length) totRow.push('');
    push(totRow);
    const excluidos = k.productos_sin_precio !== undefined ? Number(k.productos_sin_precio) : excluidosPv;
    push([
      'Nota: Valorizado a precio de venta referencial (no es costo ni valorización contable).' +
      (excluidos > 0 ? ` ${excluidos} ítem(s) excluidos del total por no tener precio vigente.` : '')
    ]);
  }
  if (k.es_rango && k.nota_rango) {
    push([k.nota_rango]);
  }

  return lines.join('\r\n');
}

async function exportInformeXlsx(tipoInforme = 'consolidado') {
  if (!state.session || state.informe.exporting) return;
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    showInformeError(params.rangeError, false);
    return;
  }
  if (!navigator.onLine) {
    showInformeError('Sin conexión a internet para generar el archivo Excel .xlsx.', false);
    return;
  }

  const isCompacto = tipoInforme === 'compacto';
  const busyBtn = isCompacto ? 'btn-export-compacto-xlsx' : 'btn-export-xlsx';
  showInformeError('', false);
  setInformeExportButtonsBusy(true, busyBtn, '⏳ Generando Excel (.xlsx)...');

  try {
    const res = await callGasApi('reporte_dia', appendInformeRangePayload({
      id_bloque: params.id_bloque,
      fecha: params.fecha,
      alcance: params.alcance,
      almacen: params.almacen,
      tipo_informe: isCompacto ? 'compacto' : 'consolidado',
      formato: 'xlsx'
    }, params));

    if (!res || !res.base64) {
      throw new Error('El servidor no devolvió el contenido binario del archivo .xlsx.');
    }

    const binary = atob(res.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], {
      type: res.mime || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    const filename = res.filename || ('Informe_Inventario_' + params.fecha + '.xlsx');
    triggerBlobDownload(blob, filename);
    playBeep('success');
    showToast('✓ Excel descargado: ' + filename);
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    playBeep('error');
    showInformeError(msg + ' — Puedes usar el botón de respaldo "Descargar CSV (Excel)" debajo.', true);
  } finally {
    setInformeExportButtonsBusy(false);
  }
}

async function exportInformeCsv() {
  if (!state.session || state.informe.exporting) return;
  showInformeError('', false);
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    showInformeError(params.rangeError, false);
    return;
  }

  // Si ya tenemos el JSON cargado para el filtro actual, generamos CSV UTF-8 con BOM al instante sin esperar red
  if (state.informe.data && state.informe.dataKey === params.key) {
    const csvText = '\uFEFF' + buildClientCsvFromReportData(state.informe.data);
    const baseName = state.informe.data.filename_base || ('Informe_Inventario_' + params.fecha);
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
    triggerBlobDownload(blob, baseName + '.csv');
    playBeep('success');
    showToast('✓ CSV para Excel descargado.');
    return;
  }

  if (!navigator.onLine) {
    showInformeError('Sin conexión para descargar el reporte CSV.', false);
    return;
  }

  setInformeExportButtonsBusy(true, 'btn-export-csv', '⏳ Preparando CSV...');
  try {
    const res = await callGasApi('reporte_dia', appendInformeRangePayload({
      id_bloque: params.id_bloque,
      fecha: params.fecha,
      alcance: params.alcance,
      almacen: params.almacen,
      formato: 'csv'
    }, params));
    const csvWithBom = '\uFEFF' + String(res.csv_content || '');
    const filename = res.filename || ('Informe_Inventario_' + params.fecha + '.csv');
    const blob = new Blob([csvWithBom], { type: 'text/csv;charset=utf-8;' });
    triggerBlobDownload(blob, filename);
    playBeep('success');
    showToast('✓ CSV descargado: ' + filename);
  } catch (err) {
    playBeep('error');
    showInformeError((err && err.message) ? err.message : String(err), false);
  } finally {
    setInformeExportButtonsBusy(false);
  }
}

function buildPrintableReportHtml(report, includeFullDocWrapper = true, tipoInforme = 'consolidado') {
  const isCompacto = tipoInforme === 'compacto';
  const k = report.kpis || {};
  const canSeeStock = report.ver_stock === true;
  const includePrice = report.incluir_precio_tienda === true;
  const resumen = Array.isArray(report.resumen_productos) ? report.resumen_productos : [];
  const parts = Array.isArray(k.participantes) ? k.participantes : [];

  const css = `
    .rpt-doc { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #0F172A; font-size: 10px; line-height: 1.3; }
    .rpt-head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0F172A; padding-bottom: 7px; margin-bottom: 8px; gap: 12px; }
    .rpt-title { margin: 0; font-size: 14px; font-weight: 800; letter-spacing: -0.01em; }
    .rpt-sub { margin: 2px 0 0; font-size: 10.5px; color: #334155; font-weight: 600; }
    .rpt-meta-right { text-align: right; font-size: 9.5px; color: #475569; font-variant-numeric: tabular-nums; }
    .rpt-kpis { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; margin-bottom: 7px; }
    .rpt-kpi { border: 1px solid #CBD5E1; border-radius: 6px; padding: 4px 6px; background: #F8FAFC; }
    .rpt-kpi-lbl { display: block; font-size: 8px; font-weight: 700; text-transform: uppercase; color: #64748B; }
    .rpt-kpi-val { font-size: 11.5px; font-weight: 800; color: #0F172A; font-variant-numeric: tabular-nums; }
    .rpt-kpi--venc { background: #FFF1F2; border-color: #FDA4AF; }
    .rpt-kpi--venc .rpt-kpi-val { color: #9F1239; }
    .rpt-kpi--pv { background: #EFF6FF; border-color: #BFDBFE; }
    .rpt-kpi--pv .rpt-kpi-val { color: #1E3A8A; }
    .rpt-kpi--sinpr { background: #FFFBEB; border-color: #F59E0B; }
    .rpt-kpi--sinpr .rpt-kpi-val { color: #B45309; }
    .rpt-kpi-sub { display: block; font-size: 7.8px; color: #475569; font-weight: 700; margin-top: 1px; font-variant-numeric: tabular-nums; }
    .rpt-kpis--pv { grid-template-columns: repeat(8, 1fr); }
    .rpt-tfoot td { background: #E2E8F0 !important; font-weight: 800; color: #0F172A; border-top: 2px solid #334155; }
    .rpt-footnote { font-size: 8.5px; color: #475569; font-style: italic; margin: -6px 0 12px; }
    .rpt-parts { border: 1px solid #E2E8F0; border-radius: 6px; padding: 4px 8px; margin-bottom: 10px; font-size: 9.5px; color: #334155; background: #FFFFFF; }
    .rpt-sec-title { margin: 8px 0 4px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.03em; color: #0F172A; }
    .rpt-tbl { width: 100%; border-collapse: collapse; margin-bottom: 12px; font-size: ${isCompacto ? '8.5px' : '9px'}; font-variant-numeric: tabular-nums; }
    .rpt-tbl th { background: #1E293B; color: #FFFFFF; font-weight: 700; text-align: left; padding: ${isCompacto ? '3.5px 4px' : '4px 5px'}; border: 1px solid #1E293B; }
    .rpt-tbl td { padding: ${isCompacto ? '2.5px 4px' : '3.5px 5px'}; border: 1px solid #CBD5E1; vertical-align: middle; }
    .rpt-tbl tr:nth-child(even) td { background: #F8FAFC; }
    .rpt-foto-cell { text-align: center; width: 48px; padding: 2px !important; }
    .rpt-thumb { width: 42px; height: 42px; background: #F8FAFC; border: 1px solid rgba(15,23,42,0.08); border-radius: 6px; display: flex; align-items: center; justify-content: center; margin: 0 auto; overflow: hidden; padding: 2px; box-sizing: border-box; }
    .rpt-thumb img { max-width: 100%; max-height: 100%; object-fit: contain; object-position: center; display: block; }
    .rpt-thumb-ph { width: 42px; height: 42px; border-radius: 6px; border: 1px dashed #CBD5E1; margin: 0 auto; display: flex; align-items: center; justify-content: center; color: #94A3B8; font-size: 11px; background: #F8FAFC; }
    .rpt-num { text-align: right; font-weight: 700; white-space: nowrap; }
    .rpt-fam { color: #0369A1; font-weight: 700; }
    .rpt-venc { color: #9F1239; background: #FFF1F2; border: 1px solid #FDA4AF; border-radius: 4px; padding: 0 4px; font-weight: 800; display: inline-block; }
    .rpt-note { color: #475569; font-style: italic; }
    .rpt-signs { margin-top: 26px; display: grid; grid-template-columns: 1fr 1fr; gap: 36px; page-break-inside: avoid; }
    .rpt-sign-box { padding-top: 24px; text-align: center; }
    .rpt-sign-line { border-top: 1px solid #334155; padding-top: 5px; font-size: 10px; font-weight: 700; color: #0F172A; }
    .rpt-sign-sub { font-size: 9px; color: #64748B; margin-top: 2px; }
    .rpt-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 0 12px; border-bottom: 1px solid #E2E8F0; margin-bottom: 12px; }
    .rpt-toolbar-note { font-size: 11px; color: #64748B; }
    .rpt-btn { padding: 7px 14px; border-radius: 7px; border: 1px solid #CBD5E1; background: #0F172A; color: #FFFFFF; font-weight: 700; font-size: 12px; cursor: pointer; }
    .rpt-btn--sec { background: #F1F5F9; color: #0F172A; }
    @page { size: A4 landscape; margin: 9mm; }
    @media print {
      .rpt-toolbar { display: none !important; }
      .rpt-tbl tr { page-break-inside: avoid; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  `;

  const partHtml = parts.length > 0
    ? parts.map((p) => `${escapeHtml(p.etiqueta)} (${p.tomas} tomas · ${escapeHtml(p.primera_hora)}–${escapeHtml(p.ultima_hora)})`).join(' &nbsp;|&nbsp; ')
    : 'Sin tomas activas en el período.';

  const formatCondCell = (condStr) => {
    const s = String(condStr || 'BUENO');
    if (/VENCIDO/i.test(s)) {
      return `<span class="rpt-venc">${escapeHtml(s)}</span>`;
    }
    return escapeHtml(s);
  };

  let rowsResHtml = '';
  let sumaPvPdf = 0;
  let conPrecioPdf = 0;
  let sinPrecioPdf = 0;
  let undSinPrecioPdf = 0;
  const colSpanRes = (isCompacto ? 10 : 11) + (canSeeStock ? 2 : 0) + (includePrice ? 2 : 0);

  if (resumen.length === 0) {
    rowsResHtml = `<tr><td colspan="${colSpanRes}" style="text-align:center;color:#64748B;padding:10px;">Sin productos inventariados en el filtro seleccionado.</td></tr>`;
  } else {
    resumen.forEach((p) => {
      const catItem = state.catalogoMap.get(String(p.codigo || '').trim());
      const rawFoto = p.foto_url || (catItem ? catItem.uf : '') || '';
      const thumb160 = rawFoto ? getDriveThumbUrl(rawFoto, 160) : '';
      const fotoCellHtml = isCompacto
        ? ''
        : (thumb160
          ? `<td class="rpt-foto-cell"><div class="rpt-thumb"><img src="${escapeHtml(thumb160)}" alt="" onerror="this.parentNode.outerHTML='<div class=&quot;rpt-thumb-ph&quot;>▫</div>';"></div></td>`
          : '<td class="rpt-foto-cell"><div class="rpt-thumb-ph">▫</div></td>');

      const famFmt = formatFamilia(p.familia);
      const marcaFam = [
        p.marca ? escapeHtml(p.marca) : '',
        famFmt ? `<span class="rpt-fam">${escapeHtml(famFmt)}</span>` : ''
      ].filter(Boolean).join(' · ');
      const difVal = Number(p.diferencia) || 0;
      const difTxt = (difVal > 0 ? '+' : '') + formatQty(difVal);
      const horasTxt = (p.primera_hora && p.ultima_hora && p.primera_hora !== p.ultima_hora)
        ? `${p.primera_hora}–${p.ultima_hora}`
        : (p.ultima_hora || p.primera_hora || '—');
      const precioTxt = typeof p.precio_tienda === 'number'
        ? `S/ ${p.precio_tienda.toFixed(2)}`
        : (p.precio_tienda ? String(p.precio_tienda) : '—');

      let totalPvCellHtml = '';
      if (includePrice) {
        const hasPvNum = (p.total_pv !== undefined && p.total_pv !== null && Number.isFinite(Number(p.total_pv)));
        if (hasPvNum) {
          const pvNum = roundNum(Number(p.total_pv), 2);
          sumaPvPdf = roundNum(sumaPvPdf + pvNum, 2);
          conPrecioPdf++;
          totalPvCellHtml = `<td class="rpt-num">${escapeHtml(formatCurrencyPv(pvNum))}</td>`;
        } else {
          if (p.has_precio === true) {
            conPrecioPdf++;
          } else {
            sinPrecioPdf++;
            undSinPrecioPdf = roundNum(undSinPrecioPdf + (Number(p.total_fisico) || 0), 4);
          }
          totalPvCellHtml = '<td class="rpt-num" style="color:#94A3B8;font-weight:600;">—</td>';
        }
      }

      rowsResHtml += `
        <tr>
          ${fotoCellHtml}
          <td><strong>${escapeHtml(p.codigo)}</strong></td>
          <td>${escapeHtml(p.descripcion)}</td>
          <td>${marcaFam}</td>
          <td>${escapeHtml(p.unidad)}</td>
          ${includePrice ? `<td class="rpt-num">${escapeHtml(precioTxt)}</td>${totalPvCellHtml}` : ''}
          <td class="rpt-num">${escapeHtml(formatQty(p.total_fisico))}</td>
          ${canSeeStock ? `<td class="rpt-num">${escapeHtml(formatQty(p.sist))}</td><td class="rpt-num">${escapeHtml(difTxt)}</td>` : ''}
          <td class="rpt-num">${p.tomas}</td>
          <td>${formatCondCell(p.condiciones)}</td>
          <td>${escapeHtml(p.zonas)}</td>
          <td>${escapeHtml(horasTxt)}</td>
          <td>${escapeHtml(p.usuarios || '')}</td>
          <td class="rpt-note">${escapeHtml(p.notas || '')}</td>
        </tr>`;
    });
  }

  const kpiPvTotal = (k.total_valorizado_pv !== undefined && k.total_valorizado_pv !== null)
    ? Number(k.total_valorizado_pv)
    : sumaPvPdf;
  const kpiConPr = k.productos_con_precio !== undefined ? Number(k.productos_con_precio) : conPrecioPdf;
  const kpiSinPr = k.productos_sin_precio !== undefined ? Number(k.productos_sin_precio) : sinPrecioPdf;
  const kpiUndSinPr = k.unidades_sin_precio !== undefined ? Number(k.unidades_sin_precio) : undSinPrecioPdf;

  const extraKpisPvHtml = includePrice
    ? `<div class="rpt-kpi rpt-kpi--pv"><span class="rpt-kpi-lbl">Valorizado P.V. Ref.</span><span class="rpt-kpi-val">${escapeHtml(formatCurrencyPv(kpiPvTotal))}</span><span class="rpt-kpi-sub">${kpiConPr} prod.</span></div>` +
      `<div class="rpt-kpi${kpiSinPr > 0 ? ' rpt-kpi--sinpr' : ''}"><span class="rpt-kpi-lbl">Sin precio</span><span class="rpt-kpi-val">${kpiSinPr} prod.</span><span class="rpt-kpi-sub">${escapeHtml(formatQty(kpiUndSinPr))} und.</span></div>`
    : '';

  const pvColsBeforeTotal = (isCompacto ? 0 : 1) + 5; // [Foto] + Código, Desc, Marca·Fam, Und, Precio Tienda
  const pvColsAfterTotal = colSpanRes - (pvColsBeforeTotal + 1);
  const tfootPvHtml = (includePrice && resumen.length > 0)
    ? `<tfoot class="rpt-tfoot"><tr><td colspan="${pvColsBeforeTotal}" style="text-align:right;">TOTAL VALORIZADO (P.V. REF.)</td><td class="rpt-num">${escapeHtml(formatCurrencyPv(sumaPvPdf))}</td><td colspan="${Math.max(1, pvColsAfterTotal)}"></td></tr></tfoot>`
    : '';
  const footnotePvHtml = (includePrice && resumen.length > 0)
    ? `<p class="rpt-footnote">Nota: Valorizado a precio de venta referencial (no es costo ni valorización contable).${kpiSinPr > 0 ? ` ${kpiSinPr} ítem(s) (${escapeHtml(formatQty(kpiUndSinPr))} und.) excluidos del total por no tener precio vigente.` : ' Todos los productos incluidos cuentan con precio vigente.'}</p>`
    : '';
  const footnoteRangoHtml = (k.es_rango && k.nota_rango)
    ? `<p class="rpt-footnote">${escapeHtml(k.nota_rango)}</p>`
    : '';
  const periodoLabelPrint = k.etiqueta_periodo || k.fecha_reporte || '';

  const extraKpiVenc = (Number(k.unidades_vencidas) > 0 || Number(k.productos_vencidos) > 0)
    ? `<div class="rpt-kpi rpt-kpi--venc"><span class="rpt-kpi-lbl">Vencidos</span><span class="rpt-kpi-val">${k.productos_vencidos || 0} p. (${escapeHtml(formatQty(k.unidades_vencidas || 0))} u.)</span></div>`
    : `<div class="rpt-kpi"><span class="rpt-kpi-lbl">Anulados</span><span class="rpt-kpi-val">${k.anulados_periodo || 0}</span></div>`;

  const bodyInner = `
    <div class="rpt-doc">
      ${includeFullDocWrapper ? `
      <div class="rpt-toolbar">
        <span class="rpt-toolbar-note">${isCompacto ? 'Informe Compacto A4 horizontal (sin fotos).' : 'Consolidado A4 horizontal con fotos cuadradas 42×42px (object-fit: contain).'}</span>
        <div style="display:flex;gap:8px;">
          <button type="button" class="rpt-btn" onclick="window.print()">🖨 Imprimir / Guardar PDF</button>
          <button type="button" class="rpt-btn rpt-btn--sec" onclick="window.close()">Cerrar</button>
        </div>
      </div>` : ''}
      <header class="rpt-head">
        <div>
          <h1 class="rpt-title">ACTA / INFORME ${isCompacto ? 'COMPACTO' : 'CONSOLIDADO CON FOTO'} DE INVENTARIO FÍSICO${k.es_rango ? ` (${escapeHtml(periodoLabelPrint)})` : ''}</h1>
          <p class="rpt-sub">${escapeHtml(k.almacen_nombre || k.almacen || '')} &nbsp;·&nbsp; Bloque: ${escapeHtml(k.id_bloque || '')} &nbsp;·&nbsp; Alcance: ${escapeHtml(k.alcance_nombre || '')}</p>
        </div>
        <div class="rpt-meta-right">
          <div><strong>Período:</strong> ${escapeHtml(periodoLabelPrint)}</div>
          <div><strong>Emitido por:</strong> ${escapeHtml(k.generado_por || '')}</div>
          <div><strong>Fecha emisión:</strong> ${escapeHtml(k.generado_en || '')}</div>
        </div>
      </header>

      <section class="rpt-kpis${includePrice ? ' rpt-kpis--pv' : ''}">
        <div class="rpt-kpi"><span class="rpt-kpi-lbl">Inicio</span><span class="rpt-kpi-val">${escapeHtml(k.hora_inicio || '—')}</span></div>
        <div class="rpt-kpi"><span class="rpt-kpi-lbl">Última toma</span><span class="rpt-kpi-val">${escapeHtml(k.hora_fin || '—')}</span></div>
        <div class="rpt-kpi"><span class="rpt-kpi-lbl">Duración</span><span class="rpt-kpi-val">${escapeHtml(k.duracion_texto || '0 min')}</span></div>
        <div class="rpt-kpi"><span class="rpt-kpi-lbl">Productos</span><span class="rpt-kpi-val">${k.productos_contados || 0}</span></div>
        <div class="rpt-kpi"><span class="rpt-kpi-lbl">Tomas / Unid.</span><span class="rpt-kpi-val">${k.total_tomas || 0} / ${escapeHtml(formatQty(k.unidades_totales || 0))}</span></div>
        ${extraKpiVenc}
        ${extraKpisPvHtml}
      </section>

      <div class="rpt-parts">
        <strong>Participantes y Equipos (${parts.length}):</strong> ${partHtml}
      </div>

      <h2 class="rpt-sec-title">${isCompacto ? 'Resumen Compacto' : 'Consolidado por Producto'} (${resumen.length})</h2>
      <table class="rpt-tbl">
        <thead>
          <tr>
            ${isCompacto ? '' : '<th style="width:48px;text-align:center;">Foto</th>'}
            <th style="width:58px;">Código</th>
            <th>Descripción</th>
            <th style="width:118px;">Marca · (Familia)</th>
            <th style="width:34px;">Und</th>
            ${includePrice ? '<th style="width:60px;text-align:right;">Precio Tienda</th><th style="width:68px;text-align:right;">Total P.V. (S/)</th>' : ''}
            <th style="width:54px;text-align:right;">Físico</th>
            ${canSeeStock ? '<th style="width:50px;text-align:right;">Sist.</th><th style="width:50px;text-align:right;">Dif.</th>' : ''}
            <th style="width:36px;text-align:right;">Tom.</th>
            <th style="width:76px;">Condición</th>
            <th style="width:80px;">Zonas</th>
            <th style="width:66px;">Horario</th>
            <th style="width:78px;">Usuarios</th>
            <th style="width:96px;">Notas</th>
          </tr>
        </thead>
        <tbody>${rowsResHtml}</tbody>
        ${tfootPvHtml}
      </table>
      ${footnotePvHtml}
      ${footnoteRangoHtml}

      <footer class="rpt-signs">
        <div class="rpt-sign-box">
          <div class="rpt-sign-line">Responsable de Toma Física</div>
          <div class="rpt-sign-sub">Nombre y Firma · ${escapeHtml(k.generado_por || 'Operador')}</div>
        </div>
        <div class="rpt-sign-box">
          <div class="rpt-sign-line">Conformidad Supervisor / Auditoría</div>
          <div class="rpt-sign-sub">Nombre, DNI y Firma</div>
        </div>
      </footer>
    </div>`;

  if (!includeFullDocWrapper) {
    return `<style>${css}</style>${bodyInner}`;
  }

  const docTitle = escapeHtml((report.filename_base || 'Informe_Inventario') + ' — PDF');
  const waitAndPrintScript = `
    <script>
      (function() {
        var printed = false;
        function doPrint() {
          if (printed) return;
          printed = true;
          try { window.focus(); window.print(); } catch (_) {}
        }
        var imgs = Array.prototype.slice.call(document.querySelectorAll('.rpt-thumb img'));
        if (imgs.length === 0) {
          setTimeout(doPrint, 250);
          return;
        }
        var pending = imgs.length;
        var doneOne = function() {
          pending -= 1;
          if (pending <= 0) setTimeout(doPrint, 200);
        };
        imgs.forEach(function(img) {
          if (img.complete) {
            doneOne();
          } else {
            img.addEventListener('load', doneOne, { once: true });
            img.addEventListener('error', doneOne, { once: true });
          }
        });
        setTimeout(doPrint, 5000);
      })();
    <\/script>`;

  return `<!DOCTYPE html>
<html lang="es-PE">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${docTitle}</title>
  <style>${css}</style>
</head>
<body style="margin:0;padding:12px 16px;background:#FFFFFF;">
  ${bodyInner}
  ${waitAndPrintScript}
</body>
</html>`;
}

/**
 * Informe 3: Catálogo Móvil / Fichas autónomo (HTML puro sin dependencias externas).
 * Incluye buscador en vivo, filtro por condición (Todos / VENCIDO / DAÑADO / BUENO / RETAZO / CUSTODIA),
 * miniaturas cuadradas object-fit: contain (sz=w400), y 2 modos de impresión A4 vertical:
 * - PDF Catálogo (4-6 fichas/hoja, cuadrícula con break-inside: avoid)
 * - PDF 1 ficha/hoja (page-break-after: always, advierte si > 40 productos)
 */
function buildCatalogoMovilHtml(report, options = {}) {
  const defaultMode = options.defaultMode === 'inventario' ? 'inventario' : 'comercial';
  const defaultPdfCols = [2, 3, 4, 5, 6, 7, 8].includes(Number(options.defaultPdfCols)) ? Number(options.defaultPdfCols) : 4;
  const k = report.kpis || {};
  const canSeeStock = report.ver_stock === true;
  const includePrice = report.incluir_precio_tienda === true;
  const resumen = Array.isArray(report.resumen_productos) ? report.resumen_productos : [];
  const tiendaNombre = k.almacen_nombre || k.almacen || '';
  const docTitle = escapeHtml((report.filename_base || 'Catalogo_Productos') + ' — Catálogo');

  // Familias únicas ordenadas para el selector compacto
  const famSet = new Set();
  resumen.forEach((p) => {
    const rawFam = String(p.familia || '').trim().toUpperCase();
    if (rawFam) famSet.add(rawFam);
  });
  const famOptionsHtml = Array.from(famSet).sort().map((fam) => {
    return `<option value="${escapeHtml(fam)}">${escapeHtml(formatFamilia(fam) || fam)}</option>`;
  }).join('');

  const cardsHtml = resumen.map((p) => {
    const catItem = state.catalogoMap.get(String(p.codigo || '').trim());
    const rawFoto = p.foto_url || (catItem ? catItem.uf : '') || '';
    const thumb400 = rawFoto ? getDriveThumbUrl(rawFoto, 400) : '';
    const fotoHtml = thumb400
      ? `<img src="${escapeHtml(thumb400)}" alt="" loading="lazy" decoding="async" onerror="this.parentNode.innerHTML='<span class=&quot;ph&quot;>Sin foto</span>';">`
      : '<span class="ph">Sin foto</span>';

    const cMap = (p.condiciones_map && typeof p.condiciones_map === 'object') ? p.condiciones_map : {};
    const cKeys = Object.keys(cMap);
    const condBadges = (cKeys.length > 0 ? cKeys : [String(p.condiciones || 'BUENO')]).map((ck) => {
      const qtyTxt = cMap[ck] !== undefined ? ` (${formatQty(cMap[ck])})` : '';
      const cls = ck === 'VENCIDO' ? 'badge-venc' : (ck === 'BUENO' ? 'badge-ok' : 'badge-warn');
      return `<span class="badge ${cls}">${escapeHtml(ck + qtyTxt)}</span>`;
    }).join('');
    const condFilterList = (cKeys.length > 0 ? cKeys : ['BUENO']).join(' ');
    const famRaw = String(p.familia || '').trim().toUpperCase();
    const famFmt = formatFamilia(p.familia);
    const precioNum = typeof p.precio_tienda === 'number'
      ? p.precio_tienda
      : (p.precio_tienda !== undefined && p.precio_tienda !== '' && !isNaN(Number(p.precio_tienda)) ? Number(p.precio_tienda) : 0);
    const precioTxt = precioNum > 0 ? `S/ ${precioNum.toFixed(2)}` : '';
    const searchBlob = `${p.codigo} ${p.descripcion} ${p.marca || ''} ${p.familia || ''} ${p.zonas || ''} ${p.notas || ''} ${condFilterList}`.toLowerCase();

    return `
      <article class="card" data-conds="${escapeHtml(condFilterList.toUpperCase())}" data-fam="${escapeHtml(famRaw)}" data-search="${escapeHtml(searchBlob)}">
        <div class="card-img">${fotoHtml}</div>
        <div class="card-body">
          <div class="card-top">
            <span class="code-pill">${escapeHtml(p.codigo)}</span>
            <span class="unit-pill">${escapeHtml(p.unidad || 'UND')}</span>
          </div>
          <h3 class="card-desc">${escapeHtml(p.descripcion)}</h3>
          <div class="card-meta">${escapeHtml(p.marca || '')}${p.marca && famFmt ? ' · ' : ''}${famFmt ? `<span class="fam">${escapeHtml(famFmt)}</span>` : ''}</div>
          <div class="card-price-com ${precioTxt ? '' : 'is-consultar'}">${precioTxt ? escapeHtml(precioTxt) : 'Consultar'}</div>
          <div class="card-inv-only">
            <div class="card-stats">
              <div class="stat"><span class="lbl">Físico</span><strong>${escapeHtml(formatQty(p.total_fisico))}</strong></div>
              ${includePrice && precioTxt ? `<div class="stat"><span class="lbl">Precio</span><strong>${escapeHtml(precioTxt)}</strong></div>` : ''}
              ${canSeeStock ? `<div class="stat"><span class="lbl">Sist.</span><strong>${escapeHtml(formatQty(p.sist))}</strong></div>` : ''}
            </div>
            <div class="badges">${condBadges}</div>
            <div class="card-foot">
              <div><strong>Zona:</strong> ${escapeHtml(p.zonas || 'Sin zona')}</div>
              <div><strong>Hora:</strong> ${escapeHtml(p.ultima_hora || p.primera_hora || '—')} · ${p.tomas || 1} toma(s)</div>
              ${p.notas ? `<div class="note"><strong>Nota:</strong> ${escapeHtml(p.notas)}</div>` : ''}
            </div>
          </div>
        </div>
      </article>`;
  }).join('');

  const periodoCatTxt = k.etiqueta_periodo || k.fecha_reporte || '';
  const bodyInnerNotaRango = (k.es_rango && k.nota_rango) ? `<p style="padding:0 14px 12px;margin:0;font-size:11px;color:#475569;font-style:italic;">${escapeHtml(k.nota_rango)}</p>` : '';
  return `<!DOCTYPE html>
<html lang="es-PE">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${docTitle}</title>
  <style id="cat-print-page">@page { size: A4 portrait; margin: 7mm; }</style>
  <style>
    :root { --pdf-cols: ${defaultPdfCols}; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; background: #F1F5F9; color: #0F172A; }
    .topbar { position: sticky; top: 0; z-index: 20; background: #0F172A; color: #FFFFFF; padding: 10px 14px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
    .topbar h1 { margin: 0; font-size: 14px; font-weight: 800; letter-spacing: 0.01em; }
    .topbar p { margin: 2px 0 0; font-size: 11px; color: #CBD5E1; }
    .topbar-count { font-size: 11.5px; font-weight: 800; color: #E2E8F0; background: rgba(255,255,255,0.12); padding: 4px 10px; border-radius: 999px; white-space: nowrap; }
    .inv-only { display: block; }
    .com-only { display: none; }
    body.view-comercial .inv-only { display: none !important; }
    body.view-comercial .com-only { display: inline !important; }
    body.view-comercial .card-inv-only { display: none !important; }
    body.view-inventario .card-price-com { display: none !important; }
    .controls { background: #FFFFFF; border-bottom: 1px solid #E2E8F0; padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; }
    .mode-switch { display: inline-flex; background: #E2E8F0; border-radius: 10px; padding: 3px; gap: 3px; align-self: flex-start; }
    .mode-btn { border: none; background: transparent; color: #334155; font-size: 12px; font-weight: 750; padding: 6px 12px; border-radius: 8px; cursor: pointer; }
    .mode-btn.is-active { background: #FFFFFF; color: #0F172A; box-shadow: 0 1px 2px rgba(15,23,42,0.12); }
    .filter-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .search { flex: 1 1 220px; height: 36px; border-radius: 9px; border: 1px solid #CBD5E1; padding: 0 11px; font-size: 13px; }
    .fam-select, .pdf-select { height: 36px; border-radius: 9px; border: 1px solid #CBD5E1; background: #FFFFFF; color: #0F172A; padding: 0 9px; font-size: 12px; font-weight: 700; }
    .chips { display: flex; flex-wrap: wrap; gap: 5px; }
    .chip { border: 1px solid #CBD5E1; background: #F8FAFC; color: #334155; border-radius: 999px; padding: 5px 10px; font-size: 11px; font-weight: 700; cursor: pointer; }
    .chip.is-active { background: #0F172A; color: #FFFFFF; border-color: #0F172A; }
    .chip.chip-venc.is-active { background: #9F1239; border-color: #9F1239; color: #FFFFFF; }
    .print-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 4px; border-top: 1px dashed #E2E8F0; max-width: 100%; }
    .pdf-field { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 700; color: #475569; white-space: nowrap; }
    .pdf-hint-wrap { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 3px 8px; border-radius: 8px; background: #FFFBEB; border: 1px solid #F59E0B; max-width: 100%; }
    .pdf-hint-wrap.hidden { display: none; }
    .pdf-hint { font-size: 11px; color: #92400E; font-weight: 750; }
    .pdf-hint-btn { border: 1px solid #D97706; background: #FEF3C7; color: #92400E; border-radius: 6px; padding: 2px 8px; font-size: 10.5px; font-weight: 800; cursor: pointer; white-space: nowrap; }
    .pdf-hint-btn:hover { background: #FDE68A; }
    .pbtn { border: none; border-radius: 8px; padding: 8px 12px; font-size: 11.5px; font-weight: 750; cursor: pointer; background: #1E3A8A; color: #FFFFFF; }
    .pbtn--sec { background: #334155; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 6px; padding: 10px 14px 0; }
    .kpi { background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 9px; padding: 7px 9px; }
    .kpi span { display: block; font-size: 9.5px; font-weight: 700; color: #64748B; text-transform: uppercase; }
    .kpi strong { font-size: 14px; font-weight: 800; font-variant-numeric: tabular-nums; }
    .kpi--venc { background: #FFF1F2; border-color: #FDA4AF; color: #9F1239; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; padding: 12px 14px 28px; }
    .card { background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 12px; overflow: hidden; display: flex; flex-direction: column; break-inside: avoid; page-break-inside: avoid; }
    .card.hidden { display: none !important; }
    .card-img { width: 100%; aspect-ratio: 1 / 1; background: #FFFFFF; border-bottom: 1px solid #E2E8F0; display: flex; align-items: center; justify-content: center; padding: 8px; }
    .card-img img { max-width: 100%; max-height: 100%; object-fit: contain; object-position: center; }
    .card-img .ph { font-size: 12px; color: #94A3B8; font-weight: 600; }
    .card-body { padding: 8px 10px 10px; display: flex; flex-direction: column; gap: 5px; flex: 1; }
    .card-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    .code-pill { background: #EEF2F6; color: #0F172A; font-size: 11px; font-weight: 800; padding: 2px 7px; border-radius: 999px; font-variant-numeric: tabular-nums; }
    .unit-pill { background: #F8FAFC; border: 1px solid #E2E8F0; font-size: 9.5px; font-weight: 700; color: #475569; padding: 1px 6px; border-radius: 999px; }
    .card-desc { margin: 0; font-size: 12.5px; font-weight: 750; line-height: 1.3; min-height: 2.6em; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .card-meta { font-size: 10.5px; color: #64748B; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .card-meta .fam { color: #0369A1; font-weight: 700; }
    .card-price-com { margin-top: auto; background: #EFF6FF; color: #1E3A8A; border-radius: 8px; padding: 6px 9px; font-size: 14px; font-weight: 800; font-variant-numeric: tabular-nums; text-align: center; }
    .card-price-com.is-consultar { background: #F8FAFC; color: #64748B; font-size: 12px; font-weight: 700; }
    .card-stats { display: flex; gap: 10px; padding: 4px 0; border-top: 1px dashed #E2E8F0; border-bottom: 1px dashed #E2E8F0; }
    .stat { display: flex; flex-direction: column; }
    .stat .lbl { font-size: 9px; font-weight: 700; color: #64748B; text-transform: uppercase; }
    .stat strong { font-size: 13px; font-weight: 800; font-variant-numeric: tabular-nums; }
    .badges { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
    .badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 999px; }
    .badge-ok { background: #DCFCE7; color: #166534; }
    .badge-warn { background: #FEF3C7; color: #92400E; }
    .badge-venc { background: #FFF1F2; color: #9F1239; border: 1px solid #FDA4AF; }
    .card-foot { font-size: 10px; color: #475569; display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
    .note { color: #334155; font-style: italic; }
    @media print {
      .controls { display: none !important; }
      body { background: #FFFFFF !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .topbar { position: static; background: #FFFFFF !important; color: #0F172A !important; border-bottom: 1.5px solid #0F172A; padding: 4px 0 6px; margin-bottom: 6px; }
      .topbar h1 { font-size: 12.5px; }
      .topbar p { color: #475569 !important; font-size: 9.5px; }
      .topbar-count { background: #F1F5F9 !important; color: #0F172A !important; font-size: 9.5px; padding: 2px 8px; border: 1px solid #CBD5E1; }
      .kpis { padding: 4px 0 6px; gap: 5px; }
      .kpi { padding: 4px 7px; border: 1px solid #E2E8F0; }
      .kpi strong { font-size: 11px; }
      body.mode-grid .grid { grid-template-columns: repeat(var(--pdf-cols), minmax(0, 1fr)); gap: 7px; padding: 4px 0 0; }
      body.mode-grid .card { border: 1px solid #E2E8F0; border-radius: 7px; box-shadow: none !important; }
      body.mode-grid .card-img { aspect-ratio: auto; height: 115px; max-height: 115px; padding: 4px; border-bottom: 1px solid #E2E8F0; }
      body.mode-grid[data-pdf-cols="2"] .card-img { height: 195px; max-height: 195px; }
      body.mode-grid[data-pdf-cols="3"] .card-img { height: 132px; max-height: 132px; }
      body.mode-grid[data-pdf-cols="4"] .card-img { height: 112px; max-height: 112px; }
      body.mode-grid[data-pdf-cols="5"] .card-img { height: 92px; max-height: 92px; }
      /* Modo compacto: 6 columnas */
      body.mode-grid[data-pdf-cols="6"] .grid { gap: 2mm; padding: 2px 0 0; }
      body.mode-grid[data-pdf-cols="6"] .card { border-radius: 5px; }
      body.mode-grid[data-pdf-cols="6"] .card-img { height: 74px; max-height: 74px; padding: 3px; }
      body.mode-grid[data-pdf-cols="6"][data-pdf-orient="landscape"] .card-img { height: 94px; max-height: 94px; }
      body.mode-grid[data-pdf-cols="6"] .card-body { padding: 4px; gap: 2px; }
      body.mode-grid[data-pdf-cols="6"] .code-pill { font-size: 7.5px; padding: 0.5px 4px; }
      body.mode-grid[data-pdf-cols="6"] .unit-pill { font-size: 6.5px; padding: 0.5px 3px; }
      body.mode-grid[data-pdf-cols="6"] .card-desc { font-size: 8.5px; line-height: 1.2; min-height: 2.4em; }
      body.mode-grid[data-pdf-cols="6"] .card-meta { font-size: 7px; }
      body.mode-grid[data-pdf-cols="6"] .card-price-com { font-size: 9px; padding: 2px 4px; border-radius: 4px; }
      body.mode-grid[data-pdf-cols="6"] .stat .lbl { font-size: 6.5px; }
      body.mode-grid[data-pdf-cols="6"] .stat strong { font-size: 8.5px; }
      body.mode-grid[data-pdf-cols="6"] .badge { font-size: 6.5px; padding: 0.5px 3px; }
      body.mode-grid[data-pdf-cols="6"] .card-foot { font-size: 6.5px; line-height: 1.15; }
      /* Modo ultra-compacto: 7-8 columnas */
      body.mode-grid[data-pdf-cols="7"] .grid,
      body.mode-grid[data-pdf-cols="8"] .grid { gap: 1.5mm; padding: 2px 0 0; }
      body.mode-grid[data-pdf-cols="7"] .card,
      body.mode-grid[data-pdf-cols="8"] .card { border-radius: 4px; break-inside: avoid; page-break-inside: avoid; overflow: hidden; }
      body.mode-grid[data-pdf-cols="7"] .card-img { height: 58px; max-height: 58px; padding: 2px; }
      body.mode-grid[data-pdf-cols="7"][data-pdf-orient="landscape"] .card-img { height: 78px; max-height: 78px; }
      body.mode-grid[data-pdf-cols="8"] .card-img { height: 50px; max-height: 50px; padding: 2px; }
      body.mode-grid[data-pdf-cols="8"][data-pdf-orient="landscape"] .card-img { height: 66px; max-height: 66px; }
      body.mode-grid[data-pdf-cols="7"] .card-body,
      body.mode-grid[data-pdf-cols="8"] .card-body { padding: 3px; gap: 2px; }
      body.mode-grid[data-pdf-cols="7"] .card-top,
      body.mode-grid[data-pdf-cols="8"] .card-top { gap: 2px; }
      body.mode-grid[data-pdf-cols="7"] .code-pill,
      body.mode-grid[data-pdf-cols="8"] .code-pill { font-size: 6.5px; padding: 0.5px 3px; line-height: 1.1; }
      body.mode-grid[data-pdf-cols="7"] .unit-pill,
      body.mode-grid[data-pdf-cols="8"] .unit-pill { font-size: 6px; padding: 0.5px 2.5px; line-height: 1.1; }
      body.mode-grid[data-pdf-cols="7"] .card-desc { font-size: 7.5px; line-height: 1.15; min-height: 2.3em; }
      body.mode-grid[data-pdf-cols="8"] .card-desc { font-size: 7px; line-height: 1.15; min-height: 2.3em; }
      body.mode-grid[data-pdf-cols="7"] .card-price-com,
      body.mode-grid[data-pdf-cols="8"] .card-price-com { font-size: 8px; padding: 2px 3px; border-radius: 3px; line-height: 1.1; }
      body.mode-grid.view-comercial[data-pdf-cols="7"] .card-meta,
      body.mode-grid.view-comercial[data-pdf-cols="8"] .card-meta { display: none !important; }
      body.mode-grid.view-inventario[data-pdf-cols="7"] .card-meta,
      body.mode-grid.view-inventario[data-pdf-cols="8"] .card-meta { font-size: 6px; line-height: 1.1; }
      body.mode-grid[data-pdf-cols="7"] .card-stats,
      body.mode-grid[data-pdf-cols="8"] .card-stats { gap: 4px; padding: 2px 0; }
      body.mode-grid[data-pdf-cols="7"] .stat .lbl,
      body.mode-grid[data-pdf-cols="8"] .stat .lbl { font-size: 5.8px; }
      body.mode-grid[data-pdf-cols="7"] .stat strong,
      body.mode-grid[data-pdf-cols="8"] .stat strong { font-size: 7.5px; }
      body.mode-grid[data-pdf-cols="7"] .badges,
      body.mode-grid[data-pdf-cols="8"] .badges { gap: 2px; margin-top: 2px; break-inside: avoid; }
      body.mode-grid[data-pdf-cols="7"] .badge,
      body.mode-grid[data-pdf-cols="8"] .badge { font-size: 5.8px; padding: 0.5px 2.5px; line-height: 1.1; }
      body.mode-grid[data-pdf-cols="7"] .card-foot,
      body.mode-grid[data-pdf-cols="8"] .card-foot { font-size: 6px; line-height: 1.15; margin-top: 2px; break-inside: avoid; }
      body.mode-grid .card-body { padding: 5px 6px 6px; gap: 3px; }
      body.mode-grid .code-pill { font-size: 8.5px; padding: 1px 5px; }
      body.mode-grid .unit-pill { font-size: 8px; padding: 1px 4px; }
      body.mode-grid .card-desc { font-size: 9.5px; line-height: 1.25; min-height: 2.5em; }
      body.mode-grid .card-meta { font-size: 8px; }
      body.mode-grid .card-price-com { font-size: 10.5px; padding: 3px 5px; border-radius: 5px; }
      body.mode-grid .stat .lbl { font-size: 7.5px; }
      body.mode-grid .stat strong { font-size: 10px; }
      body.mode-grid .badge { font-size: 7.5px; padding: 1px 4px; }
      body.mode-grid .card-foot { font-size: 7.5px; }
      body.mode-single .grid { grid-template-columns: 1fr; padding: 0; }
      body.mode-single .card { page-break-after: always; break-after: page; border: 1px solid #CBD5E1; margin: 0; }
      body.mode-single .card-img { aspect-ratio: 1 / 1; max-height: 360px; }
      body.mode-single .card-desc { font-size: 18px; min-height: auto; -webkit-line-clamp: unset; }
      body.mode-single .card-price-com { font-size: 22px; }
      body.mode-single .stat strong { font-size: 20px; }
    }
  </style>
</head>
<body class="mode-grid view-${defaultMode}" data-pdf-cols="${defaultPdfCols}" data-pdf-orient="portrait">
  <header class="topbar">
    <div>
      <h1>
        <span class="com-only">CATÁLOGO DE PRODUCTOS — ${escapeHtml(tiendaNombre)}</span>
        <span class="inv-only">INVENTARIO INTERNO — ${escapeHtml(tiendaNombre)}</span>
      </h1>
      <p>
        <span class="com-only">Fecha: ${escapeHtml(periodoCatTxt)}</span>
        <span class="inv-only">Bloque: ${escapeHtml(k.id_bloque || '')} · Período: ${escapeHtml(periodoCatTxt)} · ${escapeHtml(k.alcance_nombre || '')}</span>
      </p>
    </div>
    <div class="topbar-count" id="cat-visible-count">${resumen.length} productos</div>
  </header>
  <section class="controls">
    <div class="mode-switch" role="tablist" aria-label="Modo de vista">
      <button type="button" class="mode-btn ${defaultMode === 'comercial' ? 'is-active' : ''}" data-view="comercial">Catálogo Comercial</button>
      <button type="button" class="mode-btn ${defaultMode === 'inventario' ? 'is-active' : ''}" data-view="inventario">Inventario Interno</button>
    </div>
    <div class="filter-row">
      <input id="cat-search" type="search" class="search" placeholder="Buscar por código, descripción, marca o familia...">
      <select id="cat-familia" class="fam-select" aria-label="Filtrar por familia">
        <option value="ALL">Todas las familias</option>
        ${famOptionsHtml}
      </select>
    </div>
    <div class="chips inv-only" id="cat-chips">
      <button type="button" class="chip is-active" data-cond="ALL">Todos (${resumen.length})</button>
      <button type="button" class="chip chip-venc" data-cond="VENCIDO">VENCIDO</button>
      <button type="button" class="chip" data-cond="DAÑADO">DAÑADO</button>
      <button type="button" class="chip" data-cond="BUENO">BUENO</button>
      <button type="button" class="chip" data-cond="RETAZO">RETAZO</button>
      <button type="button" class="chip" data-cond="CUSTODIA">CUSTODIA</button>
    </div>
    <div class="print-bar">
      <label class="pdf-field" for="cat-pdf-cols">
        <span>Columnas PDF</span>
        <select id="cat-pdf-cols" class="pdf-select">
          <option value="2" ${defaultPdfCols === 2 ? 'selected' : ''}>2 (grande)</option>
          <option value="3" ${defaultPdfCols === 3 ? 'selected' : ''}>3</option>
          <option value="4" ${defaultPdfCols === 4 ? 'selected' : ''}>4</option>
          <option value="5" ${defaultPdfCols === 5 ? 'selected' : ''}>5</option>
          <option value="6" ${defaultPdfCols === 6 ? 'selected' : ''}>6 (compacto)</option>
          <option value="7" ${defaultPdfCols === 7 ? 'selected' : ''}>7 (ultra)</option>
          <option value="8" ${defaultPdfCols === 8 ? 'selected' : ''}>8 (ultra)</option>
        </select>
      </label>
      <label class="pdf-field" for="cat-pdf-orient">
        <span>Hoja PDF</span>
        <select id="cat-pdf-orient" class="pdf-select">
          <option value="portrait" selected>A4 Vertical</option>
          <option value="landscape">A4 Horizontal</option>
        </select>
      </label>
      <span id="cat-pdf-hint" class="pdf-hint-wrap hidden">
        <span class="pdf-hint">Tip: mejor en A4 Horizontal</span>
        <button type="button" id="cat-pdf-use-landscape" class="pdf-hint-btn">Usar Horizontal</button>
      </span>
      <button type="button" class="pbtn" onclick="printMode('grid')">🖨 Imprimir / PDF Catálogo</button>
      <button type="button" class="pbtn pbtn--sec" onclick="printMode('single')">📄 PDF 1 ficha/hoja</button>
    </div>
  </section>
  <section class="kpis inv-only">
    <div class="kpi"><span>Productos</span><strong>${k.productos_contados || 0}</strong></div>
    <div class="kpi"><span>Tomas</span><strong>${k.total_tomas || 0}</strong></div>
    <div class="kpi"><span>Unidades</span><strong>${escapeHtml(formatQty(k.unidades_totales || 0))}</strong></div>
    ${(Number(k.unidades_vencidas) > 0 || Number(k.productos_vencidos) > 0) ? `<div class="kpi kpi--venc"><span>Vencidos</span><strong>${k.productos_vencidos || 0} (${escapeHtml(formatQty(k.unidades_vencidas || 0))} u.)</strong></div>` : ''}
  </section>
  <main class="grid" id="cat-grid">${cardsHtml || '<div style="padding:20px;color:#64748B;">Sin productos en el período.</div>'}</main>
  ${bodyInnerNotaRango}
  <script>
    (function() {
      var activeView = '${defaultMode}';
      var activeCond = 'ALL';
      var activeFam = 'ALL';
      var q = '';
      var cards = Array.prototype.slice.call(document.querySelectorAll('.card'));
      var countEl = document.getElementById('cat-visible-count');
      var printPageStyle = document.getElementById('cat-print-page');
      var colsSel = document.getElementById('cat-pdf-cols');
      var orientSel = document.getElementById('cat-pdf-orient');
      var hintEl = document.getElementById('cat-pdf-hint');
      var useLandscapeBtn = document.getElementById('cat-pdf-use-landscape');

      function updatePrintLayout() {
        var cols = colsSel ? colsSel.value : '4';
        var colsNum = Number(cols) || 4;
        var orient = orientSel ? orientSel.value : 'portrait';
        var pageMargin = colsNum >= 6 ? '5mm' : '7mm';
        document.documentElement.style.setProperty('--pdf-cols', cols);
        document.body.setAttribute('data-pdf-cols', cols);
        document.body.setAttribute('data-pdf-orient', orient);
        if (printPageStyle) {
          printPageStyle.textContent = '@page { size: A4 ' + orient + '; margin: ' + pageMargin + '; }';
        }
        if (hintEl) {
          hintEl.classList.toggle('hidden', !(colsNum >= 6 && orient === 'portrait'));
        }
      }

      function applyFilter() {
        var visible = 0;
        cards.forEach(function(c) {
          var conds = (c.getAttribute('data-conds') || '').split(/\\s+/);
          var fam = c.getAttribute('data-fam') || '';
          var hay = c.getAttribute('data-search') || '';
          var okCond = activeView === 'comercial' || activeCond === 'ALL' || conds.indexOf(activeCond) !== -1;
          var okFam = activeFam === 'ALL' || fam === activeFam;
          var okQ = !q || hay.indexOf(q) !== -1;
          var show = okCond && okFam && okQ;
          c.classList.toggle('hidden', !show);
          if (show) visible++;
        });
        if (countEl) {
          countEl.textContent = visible + (visible === 1 ? ' producto' : ' productos');
        }
      }

      Array.prototype.slice.call(document.querySelectorAll('[data-view]')).forEach(function(btn) {
        btn.addEventListener('click', function() {
          activeView = btn.getAttribute('data-view');
          document.body.classList.toggle('view-comercial', activeView === 'comercial');
          document.body.classList.toggle('view-inventario', activeView === 'inventario');
          Array.prototype.slice.call(document.querySelectorAll('[data-view]')).forEach(function(b) {
            b.classList.toggle('is-active', b === btn);
          });
          applyFilter();
        });
      });

      document.getElementById('cat-search').addEventListener('input', function(e) {
        q = String(e.target.value || '').trim().toLowerCase();
        applyFilter();
      });
      document.getElementById('cat-familia').addEventListener('change', function(e) {
        activeFam = String(e.target.value || 'ALL');
        applyFilter();
      });
      document.getElementById('cat-chips').addEventListener('click', function(e) {
        var btn = e.target.closest('[data-cond]');
        if (!btn) return;
        activeCond = btn.getAttribute('data-cond');
        Array.prototype.slice.call(document.querySelectorAll('#cat-chips .chip')).forEach(function(b) {
          b.classList.toggle('is-active', b === btn);
        });
        applyFilter();
      });
      if (colsSel) colsSel.addEventListener('change', updatePrintLayout);
      if (orientSel) orientSel.addEventListener('change', updatePrintLayout);
      if (useLandscapeBtn) {
        useLandscapeBtn.addEventListener('click', function() {
          if (orientSel) orientSel.value = 'landscape';
          updatePrintLayout();
        });
      }

      window.printMode = function(mode) {
        updatePrintLayout();
        if (mode === 'single') {
          var visible = cards.filter(function(c) { return !c.classList.contains('hidden'); }).length;
          if (visible > 40 && !window.confirm('Se imprimirán ' + visible + ' páginas (1 ficha por hoja). ¿Continuar?')) {
            return;
          }
          document.body.classList.remove('mode-grid');
          document.body.classList.add('mode-single');
        } else {
          document.body.classList.remove('mode-single');
          document.body.classList.add('mode-grid');
        }
        setTimeout(function() { window.print(); }, 150);
      };

      updatePrintLayout();
      applyFilter();
    })();
  <\/script>
</body>
</html>`;
}

async function openCatalogoMovilTab(defaultMode = 'inventario') {
  if (!state.session || state.informe.exporting) return;
  showInformeError('', false);
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    showInformeError(params.rangeError, false);
    return;
  }

  const isComercial = defaultMode === 'comercial';
  const busyBtnId = isComercial ? 'btn-export-catalogo-comercial' : 'btn-export-catalogo-open';

  let tab = null;
  try { tab = window.open('', '_blank'); } catch (_) { tab = null; }
  if (tab && tab.document) {
    tab.document.open();
    tab.document.write('<!DOCTYPE html><html lang="es-PE"><head><meta charset="UTF-8"><title>Cargando catálogo...</title></head><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;color:#0F172A;">Cargando ' + (isComercial ? 'Catálogo Comercial' : 'Catálogo Inventario') + '...</body></html>');
    tab.document.close();
  }

  let reportData = (state.informe.data && state.informe.dataKey === params.key) ? state.informe.data : null;
  if (!reportData) {
    setInformeExportButtonsBusy(true, busyBtnId, '⏳ Cargando catálogo...');
    try { reportData = await loadInformePreview(); } finally { setInformeExportButtonsBusy(false); }
  }
  if (!reportData) {
    if (tab && !tab.closed) try { tab.close(); } catch (_) { }
    showInformeError('No se pudo cargar el catálogo. Verifica tu conexión.', false);
    return;
  }

  const html = buildCatalogoMovilHtml(reportData, {
    defaultMode: isComercial ? 'comercial' : 'inventario',
    defaultPdfCols: isComercial ? 4 : 3
  });
  if (tab && !tab.closed && tab.document) {
    tab.document.open();
    tab.document.write(html);
    tab.document.close();
    showToast(isComercial ? '✓ Catálogo Comercial abierto en pestaña nueva.' : '✓ Catálogo Inventario abierto en pestaña nueva.');
  } else {
    showInformeError('Tu navegador bloqueó la pestaña nueva. Usa "Descargar HTML (WhatsApp)".', false);
  }
}

async function downloadCatalogoMovilHtml(defaultMode = 'comercial') {
  if (!state.session || state.informe.exporting) return;
  showInformeError('', false);
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    showInformeError(params.rangeError, false);
    return;
  }
  let reportData = (state.informe.data && state.informe.dataKey === params.key) ? state.informe.data : null;
  if (!reportData) {
    setInformeExportButtonsBusy(true, 'btn-export-catalogo-html', '⏳ Preparando HTML...');
    try { reportData = await loadInformePreview(); } finally { setInformeExportButtonsBusy(false); }
  }
  if (!reportData) {
    showInformeError('No se pudo cargar el catálogo para descargar.', false);
    return;
  }
  const html = buildCatalogoMovilHtml(reportData, {
    defaultMode: defaultMode === 'inventario' ? 'inventario' : 'comercial',
    defaultPdfCols: 4
  });
  const filename = (reportData.filename_base || ('Catalogo_Productos_' + params.fecha)) + '.html';
  triggerBlobDownload(new Blob([html], { type: 'text/html;charset=utf-8' }), filename);
  playBeep('success');
  showToast('✓ Catálogo HTML descargado: ' + filename);
}

async function exportInformePdfPrint(tipoInforme = 'consolidado') {
  if (!state.session || state.informe.exporting) return;
  showInformeError('', false);
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    showInformeError(params.rangeError, false);
    return;
  }
  const isCompacto = tipoInforme === 'compacto';

  // 1. Abrir pestaña nueva SINCRÓNICAMENTE dentro del click (evita bloqueo de popups)
  let pdfTab = null;
  try {
    pdfTab = window.open('', '_blank');
  } catch (_) {
    pdfTab = null;
  }

  if (pdfTab && pdfTab.document) {
    pdfTab.document.open();
    pdfTab.document.write(
      '<!DOCTYPE html><html lang="es-PE"><head><meta charset="UTF-8"><title>Generando PDF...</title></head>' +
      '<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#F8FAFC;color:#0F172A;">' +
      '<div style="text-align:center;padding:24px;"><div style="font-size:18px;font-weight:750;margin-bottom:6px;">Generando vista PDF...</div>' +
      '<div style="font-size:13px;color:#64748B;">Preparando hoja A4 horizontal con cajas cuadradas uniformes.</div></div></body></html>'
    );
    pdfTab.document.close();
  }

  let reportData = (state.informe.data && state.informe.dataKey === params.key)
    ? state.informe.data
    : null;

  if (!reportData) {
    setInformeExportButtonsBusy(true, isCompacto ? 'btn-export-compacto-pdf' : 'btn-export-pdf', '⏳ Generando PDF...');
    try {
      reportData = await loadInformePreview();
    } finally {
      setInformeExportButtonsBusy(false);
    }
  }

  if (!reportData) {
    if (pdfTab && !pdfTab.closed) {
      try { pdfTab.close(); } catch (_) { }
    }
    showInformeError('No se pudo cargar los datos para generar el PDF.', true);
    return;
  }

  // Priorizar vista PDF HTML A4 horizontal en pestaña nueva con cajas cuadradas 42x42px object-fit: contain
  if (pdfTab && !pdfTab.closed && pdfTab.document) {
    pdfTab.document.open();
    pdfTab.document.write(buildPrintableReportHtml(reportData, true, isCompacto ? 'compacto' : 'consolidado'));
    pdfTab.document.close();
    playBeep('success');
    showToast(isCompacto ? '✓ PDF Compacto abierto en pestaña nueva.' : '✓ PDF Horizontal con fotos cuadradas abierto en pestaña nueva.');
  } else {
    showInformeError('Tu navegador bloqueó la pestaña nueva del PDF. Permite ventanas emergentes (popups) para este sitio o descarga Excel/CSV.', true);
  }
}

/* ============================================================================
 * 12.C. INFORME 4: SIN PRECIO (PENDIENTES DE VALORAR — PDF A4 VERTICAL / XLSX / CSV)
 * ============================================================================ */

function getSinPrecioColHeader(report) {
  if (report && report.columna_precio) return report.columna_precio;
  const isSup = state.session && state.session.rol === 'SUPERVISOR';
  const alm = isSup ? (state.informe.almacen || state.session.almacen) : (state.session ? state.session.almacen : '');
  if (alm === 'TIENDA_4_PERFILES') return 'precio_t4';
  if (alm === 'SUPERVISOR') return 'ambas';
  return 'precio_t2';
}

function buildClientCsvSinPrecio(report) {
  const canSeeStock = report.ver_stock === true;
  const colPrecio = getSinPrecioColHeader(report);
  const items = Array.isArray(report.sin_precio_items) ? report.sin_precio_items : [];
  const lines = [];
  const push = (arr) => lines.push(arr.map(escapeCsvCellClient).join(','));

  const headers = ['codigo', 'descripcion', 'marca', 'familia', 'unidad', 'fisico_contado'];
  if (canSeeStock) headers.push('sistema');
  if (colPrecio === 'ambas') {
    headers.push('precio_t2', 'precio_t4');
  } else {
    headers.push(colPrecio === 'precio_t4' ? 'precio_t4' : 'precio_t2');
  }
  push(headers);

  items.forEach((it) => {
    const row = [
      it.codigo,
      it.descripcion,
      it.marca || '',
      it.familia || '',
      it.unidad || 'UND',
      it.fisico_contado !== undefined && it.fisico_contado !== null ? it.fisico_contado : 0
    ];
    if (canSeeStock) row.push(it.sistema !== undefined && it.sistema !== null ? it.sistema : 0);
    if (colPrecio === 'ambas') {
      row.push(it.precio_t2 || '', it.precio_t4 || '');
    } else {
      row.push('');
    }
    push(row);
  });

  return lines.join('\r\n');
}

function buildSinPrecioPrintableHtml(report) {
  const k = report.kpis || {};
  const canSeeStock = report.ver_stock === true;
  const alcSp = report.alcance_sin_precio === 'catalogo' ? 'catalogo' : 'contados';
  const colPrecio = getSinPrecioColHeader(report);
  const items = Array.isArray(report.sin_precio_items) ? report.sin_precio_items : [];
  const colLabel = colPrecio === 'ambas' ? 'precio_t2 / precio_t4' : colPrecio;

  const css = `
    .sp-doc { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #0F172A; font-size: 9.5px; line-height: 1.3; }
    .sp-head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #92400E; padding-bottom: 6px; margin-bottom: 8px; gap: 10px; }
    .sp-title { margin: 0; font-size: 13.5px; font-weight: 800; color: #78350F; }
    .sp-sub { margin: 2px 0 0; font-size: 10px; color: #334155; font-weight: 600; }
    .sp-meta { text-align: right; font-size: 9px; color: #475569; font-variant-numeric: tabular-nums; }
    .sp-tbl { width: 100%; border-collapse: collapse; font-size: 9px; font-variant-numeric: tabular-nums; }
    .sp-tbl th { background: #92400E; color: #FFFFFF; font-weight: 700; text-align: left; padding: 4px 5px; border: 1px solid #92400E; }
    .sp-tbl td { padding: 4px 5px; border: 1px solid #CBD5E1; vertical-align: middle; }
    .sp-tbl tr:nth-child(even) td { background: #FFFBEB; }
    .sp-foto-cell { width: 46px; text-align: center; padding: 2px !important; }
    .sp-thumb { width: 40px; height: 40px; background: #F8FAFC; border: 1px solid rgba(15,23,42,0.10); border-radius: 5px; display: flex; align-items: center; justify-content: center; margin: 0 auto; overflow: hidden; padding: 1px; box-sizing: border-box; }
    .sp-thumb img { max-width: 100%; max-height: 100%; object-fit: contain; object-position: center; display: block; }
    .sp-thumb-ph { width: 40px; height: 40px; border-radius: 5px; border: 1px dashed #CBD5E1; margin: 0 auto; display: flex; align-items: center; justify-content: center; color: #94A3B8; font-size: 10px; background: #F8FAFC; }
    .sp-num { text-align: right; font-weight: 700; white-space: nowrap; }
    .sp-fam { color: #0369A1; font-weight: 700; }
    .sp-write-col { width: 108px; }
    .sp-dotted { border-bottom: 1.5px dotted #64748B; height: 22px; display: block; width: 100%; }
    .sp-search-link { display: inline-block; margin-left: 4px; padding: 1px 4px; border: 1px solid #E2E8F0; border-radius: 4px; background: #FFFFFF; color: #0369A1; font-size: 7.5px; font-weight: 700; text-decoration: none; white-space: nowrap; vertical-align: middle; }
    .sp-search-link:hover { background: #F8FAFC; border-color: #CBD5E1; }
    .sp-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 0 12px; border-bottom: 1px solid #E2E8F0; margin-bottom: 12px; }
    .sp-btn { padding: 7px 14px; border-radius: 7px; border: 1px solid #CBD5E1; background: #92400E; color: #FFFFFF; font-weight: 700; font-size: 12px; cursor: pointer; }
    .sp-btn--sec { background: #F1F5F9; color: #0F172A; }
    @page { size: A4 portrait; margin: 9mm; }
    @media print {
      .sp-toolbar, .no-print { display: none !important; }
      .sp-tbl tr { page-break-inside: avoid; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  `;

  let rowsHtml = '';
  const colSpan = 6 + (canSeeStock ? 1 : 0) + 1;
  if (items.length === 0) {
    rowsHtml = `<tr><td colspan="${colSpan}" style="text-align:center;color:#065F46;padding:16px;font-weight:700;">✓ ¡No hay productos sin precio en este alcance!</td></tr>`;
  } else {
    items.forEach((it) => {
      const catItem = state.catalogoMap.get(String(it.codigo || '').trim());
      const rawFoto = it.foto_url || (catItem ? catItem.uf : '') || '';
      const thumb160 = rawFoto ? getDriveThumbUrl(rawFoto, 160) : '';
      const fotoCell = thumb160
        ? `<td class="sp-foto-cell"><div class="sp-thumb"><img src="${escapeHtml(thumb160)}" alt="" onerror="this.parentNode.outerHTML='<div class=&quot;sp-thumb-ph&quot;>▫</div>';"></div></td>`
        : '<td class="sp-foto-cell"><div class="sp-thumb-ph">▫</div></td>';
      const famFmt = formatFamilia(it.familia);
      const marcaFam = [
        it.marca ? escapeHtml(it.marca) : '',
        famFmt ? `<span class="sp-fam">${escapeHtml(famFmt)}</span>` : ''
      ].filter(Boolean).join(' · ');

      const searchQ = cleanProductSearchText({
        c: it.codigo,
        d: it.descripcion,
        m: it.marca,
        f: it.familia,
        u: it.unidad
      });
      const searchLinks = buildRetailSearchLinks(searchQ, it);
      const googleAqLink = searchLinks.length ? searchLinks[0].url : '';
      const searchAnchorHtml = googleAqLink
        ? ` <a class="sp-search-link no-print" href="${escapeHtml(googleAqLink)}" target="_blank" rel="noopener noreferrer">Buscar S/</a>`
        : '';

      rowsHtml += `
        <tr>
          ${fotoCell}
          <td><strong>${escapeHtml(it.codigo)}</strong></td>
          <td>${escapeHtml(it.descripcion)}${searchAnchorHtml}</td>
          <td>${marcaFam || '—'}</td>
          <td style="text-align:center;">${escapeHtml(it.unidad || 'UND')}</td>
          <td class="sp-num">${escapeHtml(formatQty(it.fisico_contado || 0))}</td>
          ${canSeeStock ? `<td class="sp-num">${escapeHtml(formatQty(it.sistema || 0))}</td>` : ''}
          <td class="sp-write-col"><span class="sp-dotted"></span></td>
        </tr>`;
    });
  }

  const waitAndPrintScript = `
    <script>
      (function() {
        var printed = false;
        function doPrint() {
          if (printed) return;
          printed = true;
          try { window.focus(); window.print(); } catch (_) {}
        }
        var imgs = Array.prototype.slice.call(document.querySelectorAll('.sp-thumb img'));
        if (imgs.length === 0) { setTimeout(doPrint, 250); return; }
        var pending = imgs.length;
        var doneOne = function() { pending -= 1; if (pending <= 0) setTimeout(doPrint, 200); };
        imgs.forEach(function(img) {
          if (img.complete) doneOne();
          else { img.addEventListener('load', doneOne, { once: true }); img.addEventListener('error', doneOne, { once: true }); }
        });
        setTimeout(doPrint, 5000);
      })();
    <\/script>`;

  const docTitle = escapeHtml((report.filename_base || 'Sin_Precio') + ' — PDF A4 Vertical');
  const periodoSpTxt = k.etiqueta_periodo || k.fecha_reporte || '';
  const spNotaRangoHtml = (k.es_rango && k.nota_rango)
    ? `<p style="margin:8px 0 0;font-size:8.5px;color:#475569;font-style:italic;">${escapeHtml(k.nota_rango)}</p>`
    : '';
  return `<!DOCTYPE html>
<html lang="es-PE">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${docTitle}</title>
  <style>${css}</style>
</head>
<body style="margin:0;padding:12px 14px;background:#FFFFFF;">
  <div class="sp-doc">
    <div class="sp-toolbar">
      <span style="font-size:11px;color:#475569;">Planilla A4 vertical para completar precios de venta (${escapeHtml(colLabel)}).</span>
      <div style="display:flex;gap:8px;">
        <button type="button" class="sp-btn" onclick="window.print()">🖨 Imprimir / Guardar PDF</button>
        <button type="button" class="sp-btn sp-btn--sec" onclick="window.close()">Cerrar</button>
      </div>
    </div>
    <header class="sp-head">
      <div>
        <h1 class="sp-title">PRODUCTOS SIN PRECIO VIGENTE (${items.length})</h1>
        <p class="sp-sub">${escapeHtml(k.almacen_nombre || k.almacen || '')} &nbsp;·&nbsp; Alcance: ${alcSp === 'catalogo' ? 'Todo el catálogo activo' : 'Solo contados en el reporte'}</p>
      </div>
      <div class="sp-meta">
        <div><strong>Bloque:</strong> ${escapeHtml(k.id_bloque || '')}</div>
        <div><strong>Período:</strong> ${escapeHtml(periodoSpTxt)}</div>
        <div><strong>Emitido:</strong> ${escapeHtml(k.generado_en || '')}</div>
      </div>
    </header>
    <table class="sp-tbl">
      <thead>
        <tr>
          <th style="width:46px;text-align:center;">Foto</th>
          <th style="width:62px;">Código</th>
          <th>Descripción</th>
          <th style="width:128px;">Marca · (Familia)</th>
          <th style="width:36px;text-align:center;">Und</th>
          <th style="width:52px;text-align:right;">Físico</th>
          ${canSeeStock ? '<th style="width:48px;text-align:right;">Sist.</th>' : ''}
          <th class="sp-write-col" style="text-align:center;">Precio S/ (Completar)</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    ${spNotaRangoHtml}
  </div>
  ${waitAndPrintScript}
</body>
</html>`;
}

async function fetchSinPrecioReportData(alcanceSp) {
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    throw new Error(params.rangeError);
  }
  return await callGasApi('reporte_dia', appendInformeRangePayload({
    id_bloque: params.id_bloque,
    fecha: params.fecha,
    alcance: params.alcance,
    almacen: params.almacen,
    tipo_informe: 'sin_precio',
    alcance_sin_precio: alcanceSp,
    formato: 'json'
  }, params));
}

async function exportSinPrecioPdfPrint() {
  if (!state.session || state.informe.exporting) return;
  showInformeError('', false);

  // Abrir pestaña nueva SINCRÓNICAMENTE dentro del click (evita bloqueo de popups)
  let pdfTab = null;
  try { pdfTab = window.open('', '_blank'); } catch (_) { pdfTab = null; }
  if (pdfTab && pdfTab.document) {
    pdfTab.document.open();
    pdfTab.document.write(
      '<!DOCTYPE html><html lang="es-PE"><head><meta charset="UTF-8"><title>Generando lista Sin Precio...</title></head>' +
      '<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#FFFBEB;color:#78350F;">' +
      '<div style="text-align:center;padding:24px;"><div style="font-size:18px;font-weight:800;margin-bottom:6px;">Preparando lista Sin Precio...</div>' +
      '<div style="font-size:13px;color:#92400E;">Formato A4 vertical con foto 40×40px y columna en blanco para completar.</div></div></body></html>'
    );
    pdfTab.document.close();
  }

  const alcSp = state.informe.alcanceSinPrecio === 'catalogo' ? 'catalogo' : 'contados';
  setInformeExportButtonsBusy(true, 'btn-export-sin-precio-pdf', '⏳ Cargando lista...');
  try {
    const reportData = await fetchSinPrecioReportData(alcSp);
    if (!reportData || !reportData.ok) {
      throw new Error((reportData && reportData.error) || 'No se pudo consultar la lista Sin Precio.');
    }
    if (pdfTab && !pdfTab.closed && pdfTab.document) {
      pdfTab.document.open();
      pdfTab.document.write(buildSinPrecioPrintableHtml(reportData));
      pdfTab.document.close();
      playBeep('success');
      showToast(`✓ Lista Sin Precio (${(reportData.sin_precio_items || []).length} ítems) abierta en pestaña nueva.`);
    } else {
      showInformeError('Tu navegador bloqueó la pestaña nueva. Permite popups o descarga Excel/CSV.', true);
    }
  } catch (err) {
    if (pdfTab && !pdfTab.closed) { try { pdfTab.close(); } catch (_) { } }
    playBeep('error');
    showInformeError((err && err.message) ? err.message : String(err), false);
  } finally {
    setInformeExportButtonsBusy(false);
  }
}

async function exportSinPrecioXlsx() {
  if (!state.session || state.informe.exporting) return;
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    showInformeError(params.rangeError, false);
    return;
  }
  if (!navigator.onLine) {
    showInformeError('Sin conexión a internet para exportar Excel .xlsx Sin Precio.', false);
    return;
  }
  showInformeError('', false);
  const alcSp = state.informe.alcanceSinPrecio === 'catalogo' ? 'catalogo' : 'contados';
  setInformeExportButtonsBusy(true, 'btn-export-sin-precio-xlsx', '⏳ Generando Excel (.xlsx)...');
  try {
    const res = await callGasApi('reporte_dia', appendInformeRangePayload({
      id_bloque: params.id_bloque,
      fecha: params.fecha,
      alcance: params.alcance,
      almacen: params.almacen,
      tipo_informe: 'sin_precio',
      alcance_sin_precio: alcSp,
      formato: 'xlsx'
    }, params));
    if (!res || !res.base64) {
      throw new Error((res && res.error) || 'El servidor no devolvió el archivo Excel.');
    }
    const binary = atob(res.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: res.mime || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const filename = res.filename || (`Sin_Precio_${alcSp}_${params.fecha}.xlsx`);
    triggerBlobDownload(blob, filename);
    playBeep('success');
    showToast('✓ Excel Sin Precio descargado: ' + filename);
  } catch (err) {
    playBeep('error');
    showInformeError(((err && err.message) ? err.message : String(err)) + ' — Puedes usar el botón "CSV (Maestro)".', false);
  } finally {
    setInformeExportButtonsBusy(false);
  }
}

async function exportSinPrecioCsv() {
  if (!state.session || state.informe.exporting) return;
  if (!navigator.onLine) {
    showInformeError('Sin conexión a internet para exportar CSV Sin Precio.', false);
    return;
  }
  showInformeError('', false);
  const alcSp = state.informe.alcanceSinPrecio === 'catalogo' ? 'catalogo' : 'contados';
  setInformeExportButtonsBusy(true, 'btn-export-sin-precio-csv', '⏳ Preparando CSV...');
  try {
    const reportData = await fetchSinPrecioReportData(alcSp);
    const csvWithBom = '\uFEFF' + buildClientCsvSinPrecio(reportData);
    const filename = (reportData.filename_base || (`Sin_Precio_${alcSp}`)) + '.csv';
    triggerBlobDownload(new Blob([csvWithBom], { type: 'text/csv;charset=utf-8;' }), filename);
    playBeep('success');
    showToast(`✓ CSV Sin Precio (${(reportData.sin_precio_items || []).length} ítems) descargado.`);
  } catch (err) {
    playBeep('error');
    showInformeError((err && err.message) ? err.message : String(err), false);
  } finally {
    setInformeExportButtonsBusy(false);
  }
}

/* ============================================================================
 * 12.D. INFORME 5: DASHBOARD EJECUTIVO Y AUDITORÍA (HTML AUTÓNOMO SIN CDN)
 * ============================================================================ */

function buildDashboardAuditoriaHtml(data) {
  const safeJson = JSON.stringify(data || {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const meta = (data && data.meta) ? data.meta : {};
  const titleTxt = `Dashboard Auditoría — ${meta.tienda || 'Tienda'} — ${meta.etiqueta_periodo || ''}`;
  const escT = (v) => String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  return `<!DOCTYPE html>
<html lang="es-PE">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escT(titleTxt)}</title>
<style>
  :root {
    --bg: #F8FAFC;
    --card: #FFFFFF;
    --border: #E2E8F0;
    --border-strong: #CBD5E1;
    --text: #0F172A;
    --muted: #64748B;
    --subtle: #475569;
    --emerald: #059669;
    --emerald-bg: #ECFDF5;
    --teal: #0F766E;
    --teal-bg: #F0FDFA;
    --amber: #B45309;
    --amber-bg: #FFFBEB;
    --orange: #C2410C;
    --orange-bg: #FFF7ED;
    --red: #B91C1C;
    --red-bg: #FEF2F2;
    --slate: #334155;
    --slate-bg: #F1F5F9;
    --blue: #1D4ED8;
    --blue-bg: #EFF6FF;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 13px;
    line-height: 1.45;
  }
  .num { font-variant-numeric: tabular-nums; }
  .wrap { max-width: 1360px; margin: 0 auto; padding: 14px 16px 32px; }
  .topbar {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 12px;
  }
  .brand-title { font-size: 18px; font-weight: 800; letter-spacing: -0.02em; margin: 0; color: var(--text); }
  .brand-meta { font-size: 12px; color: var(--muted); margin-top: 3px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .pill {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700;
    border: 1px solid var(--border); background: var(--slate-bg); color: var(--slate);
  }
  .pill-ok { background: var(--emerald-bg); color: var(--emerald); border-color: #A7F3D0; }
  .pill-warn { background: var(--amber-bg); color: var(--amber); border-color: #FDE68A; }
  .pill-err { background: var(--red-bg); color: var(--red); border-color: #FECACA; }
  .pill-teal { background: var(--teal-bg); color: var(--teal); border-color: #99F6E4; }
  .pill-blue { background: var(--blue-bg); color: var(--blue); border-color: #BFDBFE; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  button.btn {
    border: 1px solid var(--border-strong); background: var(--card); color: var(--text);
    padding: 7px 12px; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
  }
  button.btn:hover { background: var(--slate-bg); }
  button.btn-primary { background: var(--slate); color: #FFFFFF; border-color: var(--slate); }
  button.btn-primary:hover { background: #1E293B; }
  button.btn-teal { background: var(--teal); color: #FFFFFF; border-color: var(--teal); }
  button.btn-teal:hover { background: #115E59; }
  .nav-tabs {
    display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px;
    background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 6px;
  }
  .tab-btn {
    border: 1px solid transparent; background: transparent; color: var(--subtle);
    padding: 7px 12px; border-radius: 7px; font-size: 12px; font-weight: 700; cursor: pointer;
  }
  .tab-btn:hover { background: var(--slate-bg); }
  .tab-btn.active { background: var(--text); color: #FFFFFF; }
  .section { display: none; }
  .section.active, body.show-all .section { display: block; margin-bottom: 18px; }
  .section-head {
    display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px;
    margin: 4px 0 10px; padding-bottom: 6px; border-bottom: 2px solid var(--border);
  }
  .section-title { font-size: 15px; font-weight: 800; margin: 0; color: var(--text); }
  .section-sub { font-size: 11.5px; color: var(--muted); }
  .kpi-grid {
    display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px;
  }
  .kpi-grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
  .kpi-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
  @media (max-width: 1050px) {
    .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .kpi-grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 600px) {
    .kpi-grid, .kpi-grid-4, .kpi-grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 10px;
    padding: 12px 14px; margin-bottom: 12px; break-inside: avoid;
  }
  .kpi-card {
    background: var(--card); border: 1px solid var(--border); border-radius: 10px;
    padding: 11px 12px; break-inside: avoid;
  }
  .kpi-lbl { font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
  .kpi-val { font-size: 20px; font-weight: 800; color: var(--text); margin: 4px 0 2px; line-height: 1.15; }
  .kpi-val.ok { color: var(--emerald); }
  .kpi-val.warn { color: var(--amber); }
  .kpi-val.err { color: var(--red); }
  .kpi-val.teal { color: var(--teal); }
  .kpi-sub { font-size: 11px; color: var(--subtle); }
  .notice {
    border-radius: 9px; padding: 9px 12px; font-size: 12px; margin-bottom: 10px;
    border: 1px solid var(--border); background: var(--slate-bg); color: var(--slate);
  }
  .notice-warn { background: var(--amber-bg); border-color: #FDE68A; color: #92400E; }
  .notice-info { background: var(--blue-bg); border-color: #BFDBFE; color: #1E3A8A; }
  .notice-err { background: var(--red-bg); border-color: #FECACA; color: #991B1B; }
  .health-bar {
    height: 14px; border-radius: 999px; overflow: hidden; display: flex; background: var(--slate-bg);
    border: 1px solid var(--border); margin: 8px 0;
  }
  .health-seg { height: 100%; }
  .legend-row { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11.5px; color: var(--subtle); }
  .legend-dot { width: 10px; height: 10px; border-radius: 3px; display: inline-block; margin-right: 4px; vertical-align: middle; }
  .action-item {
    display: flex; gap: 10px; align-items: flex-start; padding: 9px 10px;
    border: 1px solid var(--border); border-radius: 8px; background: #FFFFFF; margin-bottom: 7px;
    break-inside: avoid;
  }
  .action-badge {
    flex-shrink: 0; font-size: 10px; font-weight: 800; padding: 2px 7px; border-radius: 6px;
    text-transform: uppercase; letter-spacing: 0.04em;
  }
  .ab-ALTA { background: var(--red-bg); color: var(--red); border: 1px solid #FECACA; }
  .ab-MEDIA { background: var(--amber-bg); color: var(--amber); border: 1px solid #FDE68A; }
  .ab-BAJA { background: var(--slate-bg); color: var(--slate); border: 1px solid var(--border-strong); }
  .ab-OK { background: var(--emerald-bg); color: var(--emerald); border: 1px solid #A7F3D0; }
  .card-head {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px;
    margin-bottom: 10px;
  }
  .card-title { font-size: 13.5px; font-weight: 800; margin: 0; color: var(--text); }
  .filter-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 10px; }
  .chip {
    border: 1px solid var(--border-strong); background: var(--card); color: var(--subtle);
    padding: 4px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 700; cursor: pointer;
  }
  .chip.active { background: var(--text); color: #FFFFFF; border-color: var(--text); }
  .chip-teal.active { background: var(--teal); border-color: var(--teal); color: #FFFFFF; }
  input.search-box {
    border: 1px solid var(--border-strong); border-radius: 7px; padding: 5px 9px;
    font-size: 12px; min-width: 190px; background: #FFFFFF; color: var(--text);
  }
  .tbl-wrap { overflow-x: auto; width: 100%; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th {
    background: var(--slate-bg); color: var(--slate); font-weight: 800; text-align: left;
    padding: 7px 8px; border-bottom: 1px solid var(--border-strong); font-size: 11px; white-space: nowrap;
  }
  td {
    padding: 7px 8px; border-bottom: 1px solid var(--border); vertical-align: top;
  }
  tr:last-child td { border-bottom: none; }
  tr.row-diff { background: #FFFBEB; }
  tr.row-crit { background: #FEF2F2; }
  .ta-r { text-align: right; }
  .ta-c { text-align: center; }
  .muted { color: var(--muted); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
  .bar-track { height: 10px; background: var(--slate-bg); border-radius: 999px; overflow: hidden; border: 1px solid var(--border); }
  .bar-fill { height: 100%; border-radius: 999px; }
  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  @media (max-width: 900px) { .grid-2 { grid-template-columns: 1fr; } }
  .svg-box { width: 100%; overflow-x: auto; }
  .print-only { display: none; }
  @page { size: A4 landscape; margin: 8mm; }
  @media print {
    body { background: #FFFFFF; font-size: 10.5px; }
    .wrap { max-width: none; padding: 0; }
    .no-print { display: none !important; }
    .print-only { display: block !important; }
    .section { display: block !important; margin-bottom: 12px; page-break-inside: auto; }
    .card, .kpi-card, .action-item, tr { break-inside: avoid; page-break-inside: avoid; }
    .topbar { border: none; border-bottom: 2px solid #0F172A; border-radius: 0; padding: 0 0 8px; margin-bottom: 10px; }
    .kpi-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 6px; }
    .kpi-grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
    .kpi-card { padding: 7px 8px; }
    .kpi-val { font-size: 15px; }
    th, td { padding: 4px 5px; font-size: 9.5px; }
    .tbl-wrap { overflow: visible; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header class="topbar">
    <div>
      <h1 class="brand-title">Dashboard Ejecutivo y Auditoría</h1>
      <div id="meta-line" class="brand-meta"></div>
    </div>
    <div class="actions no-print">
      <button type="button" class="btn" id="btn-csv-c1">⬇ CSV Cuadro 1</button>
      <button type="button" class="btn" id="btn-csv-c2">⬇ CSV Cuadro 2</button>
      <button type="button" class="btn btn-primary" id="btn-print-all">🖨 Imprimir / Guardar PDF (Todo)</button>
    </div>
  </header>

  <nav class="nav-tabs no-print" id="nav-tabs" role="tablist">
    <button type="button" class="tab-btn active" data-sec="ejecutivo">1. Ejecutivo</button>
    <button type="button" class="tab-btn" data-sec="auditoria">2. Dispositivos y Auditoría</button>
    <button type="button" class="tab-btn" data-sec="contable">3. Inventarios y Contable</button>
    <button type="button" class="tab-btn" data-sec="logistica">4. Logística y Calidad ISO</button>
    <button type="button" class="tab-btn" data-sec="todo">Ver Todo</button>
  </nav>

  <!-- SECCIÓN 1: EJECUTIVO -->
  <section id="sec-ejecutivo" class="section active">
    <div class="section-head">
      <h2 class="section-title">1. Resumen Ejecutivo (Gerencia)</h2>
      <span class="section-sub" id="exec-sub"></span>
    </div>
    <div id="exec-kpis" class="kpi-grid"></div>
    <div class="card">
      <div class="card-head">
        <h3 class="card-title">Semáforo de salud del inventario</h3>
        <span class="muted" id="health-label"></span>
      </div>
      <div id="health-bar" class="health-bar"></div>
      <div id="health-legend" class="legend-row"></div>
    </div>
    <div class="card">
      <div class="card-head">
        <h3 class="card-title">Acciones prioritarias hoy</h3>
        <span class="muted">Derivadas únicamente de los registros reales del periodo</span>
      </div>
      <div id="acciones-list"></div>
    </div>
  </section>

  <!-- SECCIÓN 2: DISPOSITIVOS Y AUDITORÍA -->
  <section id="sec-auditoria" class="section">
    <div class="section-head">
      <h2 class="section-title">2. Dispositivos y Auditoría</h2>
      <span class="section-sub">Llave de actor: <span class="mono">device_id</span> (fallback honesto <span class="mono">sin_id</span> si falta en filas antiguas)</span>
    </div>
    <div id="audit-notices"></div>

    <div class="card">
      <div class="card-head">
        <div>
          <h3 class="card-title">Cuadro 1 — Toma inicial por dispositivo</h3>
          <div class="muted" style="font-size:11px;">Horas activas descuentan brechas &gt; 30 min entre tomas consecutivas del mismo equipo.</div>
        </div>
        <div class="no-print" id="c1-mode-wrap" style="display:none;gap:5px;">
          <button type="button" class="chip active" data-c1mode="fecha">Por fecha + equipo</button>
          <button type="button" class="chip" data-c1mode="acum">Acumulado rango</button>
        </div>
      </div>
      <div class="tbl-wrap" id="cuadro1-wrap"></div>
    </div>

    <div class="card">
      <div class="card-head">
        <h3 class="card-title">Actividad por hora del día (barras apiladas por dispositivo)</h3>
        <div id="hora-legend" class="legend-row"></div>
      </div>
      <div class="svg-box" id="hora-chart"></div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h3 class="card-title">Cuadro 2 — Correcciones, anulaciones, tomas cruzadas y precios</h3>
          <div class="muted" id="c2-stats" style="font-size:11px;"></div>
        </div>
      </div>
      <div class="filter-bar no-print">
        <button type="button" class="chip chip-teal active" data-c2dev="distinto">Solo distinto dispositivo</button>
        <button type="button" class="chip" data-c2dev="mismo">Mismo equipo</button>
        <button type="button" class="chip" data-c2dev="todos">Todos</button>
        <span style="width:1px;height:18px;background:var(--border-strong);margin:0 2px;"></span>
        <button type="button" class="chip active" data-c2tipo="CORRECCION_CANT">Cantidad</button>
        <button type="button" class="chip active" data-c2tipo="ANULACION">Anulación</button>
        <button type="button" class="chip active" data-c2tipo="TOMA_CRUZADA">Cruzada</button>
        <button type="button" class="chip active" data-c2tipo="PRECIO_EDITADO">Precio</button>
        <input type="search" id="c2-search" class="search-box" placeholder="Filtrar código, equipo, usuario...">
      </div>
      <div class="tbl-wrap" id="cuadro2-wrap"></div>
    </div>
  </section>

  <!-- SECCIÓN 3: INVENTARIOS Y CONTABLE -->
  <section id="sec-contable" class="section">
    <div class="section-head">
      <h2 class="section-title">3. Inventarios y Contable</h2>
      <span class="section-sub">Valorizado P.V. Ref. — NO costo contable PCGE 20 / Kardex 13.1</span>
    </div>
    <div id="contable-content"></div>
  </section>

  <!-- SECCIÓN 4: LOGÍSTICA, INDUSTRIAL Y CALIDAD ISO -->
  <section id="sec-logistica" class="section">
    <div class="section-head">
      <h2 class="section-title">4. Logística, Industrial y Calidad ISO</h2>
      <span class="section-sub">Pareto por (FAMILIA), condición, zonas, calidad de catálogo y controles de integridad</span>
    </div>
    <div id="logistica-content"></div>
  </section>
</div>

<script>
(function(){
  const D = ${safeJson};
  const META = D.meta || {};
  const RES = D.resumen_ejecutivo || {};
  const VER_STOCK = META.ver_stock === true;

  function esc(v){
    return String(v === undefined || v === null ? '' : v)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  function fmtQty(n){
    const x = Number(n);
    if(!Number.isFinite(x)) return '0';
    return x.toLocaleString('es-PE', { maximumFractionDigits: 4 });
  }
  function fmtSoles(n){
    const x = Number(n);
    if(!Number.isFinite(x)) return '—';
    const abs = Math.abs(x).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (x < 0 ? '-S/ ' : 'S/ ') + abs;
  }
  function fmtPct(n){
    const x = Number(n);
    if(!Number.isFinite(x)) return '0%';
    return x.toFixed(1) + '%';
  }
  function escCsv(v){
    if(v === undefined || v === null) return '';
    const s = String(v);
    return /["\\r\\n,]/.test(s) ? '"' + s.replace(/"/g,'""') + '"' : s;
  }
  function dlCsv(filename, rows){
    const csv = '\\uFEFF' + rows.map(r => r.map(escCsv).join(',')).join('\\r\\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // Meta Header
  const metaEl = document.getElementById('meta-line');
  metaEl.innerHTML = [
    '<span class="pill pill-blue">' + esc(META.tienda || '') + '</span>',
    '<span class="pill">Bloque: ' + esc(META.bloque || '—') + '</span>',
    '<span class="pill pill-teal">' + esc(META.etiqueta_periodo || '—') + '</span>',
    '<span class="pill">' + (VER_STOCK ? 'Stock sistema: VISIBLE' : 'Conteo ciego (sin stock sistema)') + '</span>',
    '<span class="pill">Rol: ' + esc(META.rol || '') + '</span>',
    '<span class="muted">Generado: ' + esc(META.generado_en || '') + '</span>'
  ].join(' ');

  // Navegación por pestañas
  const tabs = document.querySelectorAll('#nav-tabs .tab-btn');
  const sections = document.querySelectorAll('.section');
  tabs.forEach(btn => {
    btn.addEventListener('click', () => {
      const sec = btn.getAttribute('data-sec');
      tabs.forEach(b => b.classList.toggle('active', b === btn));
      if(sec === 'todo'){
        document.body.classList.add('show-all');
      } else {
        document.body.classList.remove('show-all');
        sections.forEach(s => s.classList.toggle('active', s.id === 'sec-' + sec));
      }
    });
  });

  document.getElementById('btn-print-all').addEventListener('click', () => {
    document.body.classList.add('show-all');
    setTimeout(() => window.print(), 60);
  });
  window.addEventListener('beforeprint', () => document.body.classList.add('show-all'));

  // ==================== SECCIÓN 1: EJECUTIVO ====================
  document.getElementById('exec-sub').textContent = META.nota_valorizado || '';
  const kpiCards = [
    { lbl: 'Avance Catálogo', val: fmtPct(RES.pct_avance), sub: fmtQty(RES.skus_contados) + ' / ' + fmtQty(RES.skus_catalogo) + ' SKUs', cls: RES.pct_avance >= 80 ? 'ok' : (RES.pct_avance >= 40 ? 'warn' : '') },
    { lbl: 'Valorizado P.V. Ref.', val: fmtSoles(RES.valorizado_pv_ref), sub: fmtQty(RES.skus_con_precio) + ' con precio · ' + fmtQty(RES.skus_sin_precio) + ' sin precio', cls: 'teal' },
    { lbl: 'Tomas Activas', val: fmtQty(RES.tomas_activas), sub: fmtQty(RES.tomas_anuladas) + ' anuladas · ' + fmtQty(RES.skus_sin_codigo) + ' +Sin código', cls: '' },
    VER_STOCK
      ? { lbl: 'Exactitud ERI', val: fmtPct(D.eri_exacto_pct), sub: fmtQty((D.buckets_dif && D.buckets_dif.exact) || 0) + ' SKUs sin diferencia', cls: D.eri_exacto_pct >= 90 ? 'ok' : (D.eri_exacto_pct >= 70 ? 'warn' : 'err') }
      : { lbl: 'Fotos en Contados', val: fmtQty(RES.skus_con_foto), sub: fmtQty(RES.skus_sin_foto) + ' sin foto', cls: '' },
    { lbl: 'Riesgo Vencido / Dañado', val: fmtSoles((RES.riesgo_vencido_pv || 0) + (RES.riesgo_danado_pv || 0)), sub: fmtQty(RES.riesgo_vencido_skus || 0) + ' venc. · ' + fmtQty(RES.riesgo_danado_skus || 0) + ' dañ.', cls: ((RES.riesgo_vencido_skus || 0) + (RES.riesgo_danado_skus || 0)) > 0 ? 'err' : 'ok' },
    { lbl: 'Alertas Revisión', val: fmtQty(RES.alertas_doble_toma_rapida || 0), sub: 'Posibles dobles tomas / multi-equipo', cls: (RES.alertas_doble_toma_rapida || 0) > 0 ? 'warn' : 'ok' }
  ];
  document.getElementById('exec-kpis').innerHTML = kpiCards.map(k =>
    '<div class="kpi-card"><div class="kpi-lbl">' + esc(k.lbl) + '</div><div class="kpi-val num ' + k.cls + '">' + esc(k.val) + '</div><div class="kpi-sub">' + esc(k.sub) + '</div></div>'
  ).join('');

  // Barra semáforo de salud
  const hBar = document.getElementById('health-bar');
  const hLeg = document.getElementById('health-legend');
  if(VER_STOCK && D.buckets_dif){
    const b = D.buckets_dif;
    const tot = Math.max(1, RES.skus_contados || 0);
    const defs = [
      { k: 'exact', lbl: 'Exacto', c: '#059669' },
      { k: 'near', lbl: 'Casi (≤5%)', c: '#0D9488' },
      { k: 'low', lbl: 'Menor', c: '#EAB308' },
      { k: 'med', lbl: 'Media', c: '#EA580C' },
      { k: 'crit', lbl: 'Crítica', c: '#DC2626' },
      { k: 'neg-sys', lbl: 'Sist. neg.', c: '#64748B' }
    ];
    hBar.innerHTML = defs.map(d => {
      const n = b[d.k] || 0;
      return n > 0 ? '<div class="health-seg" title="' + esc(d.lbl + ': ' + n) + '" style="width:' + ((n/tot)*100).toFixed(2) + '%;background:' + d.c + '"></div>' : '';
    }).join('');
    hLeg.innerHTML = defs.map(d => '<span><span class="legend-dot" style="background:' + d.c + '"></span>' + esc(d.lbl) + ': <strong class="num">' + (b[d.k] || 0) + '</strong></span>').join('');
    document.getElementById('health-label').textContent = 'Exactitud sobre ' + (RES.skus_contados || 0) + ' SKUs contados';
  } else {
    const totCat = Math.max(1, RES.skus_catalogo || 1);
    const cont = RES.skus_contados || 0;
    const pend = RES.skus_pendientes || 0;
    hBar.innerHTML =
      '<div class="health-seg" style="width:' + ((cont/totCat)*100).toFixed(2) + '%;background:#059669"></div>' +
      '<div class="health-seg" style="width:' + ((pend/totCat)*100).toFixed(2) + '%;background:#CBD5E1"></div>';
    hLeg.innerHTML =
      '<span><span class="legend-dot" style="background:#059669"></span>Contados: <strong class="num">' + cont + '</strong></span>' +
      '<span><span class="legend-dot" style="background:#CBD5E1"></span>Pendientes: <strong class="num">' + pend + '</strong></span>';
    document.getElementById('health-label').textContent = 'Progreso de catálogo (modo conteo ciego)';
  }

  // Acciones prioritarias
  const accList = Array.isArray(D.calidad_acciones) ? D.calidad_acciones : [];
  document.getElementById('acciones-list').innerHTML = accList.map(a =>
    '<div class="action-item"><span class="action-badge ab-' + esc(a.prioridad) + '">' + esc(a.prioridad) + '</span>' +
    '<div><strong>' + esc(a.titulo) + '</strong><div class="muted" style="font-size:11.5px;">' + esc(a.detalle) + '</div></div></div>'
  ).join('');

  // ==================== SECCIÓN 2: DISPOSITIVOS Y AUDITORÍA ====================
  const notices = [];
  if(META.tiene_log_fotos === false){
    notices.push('<div class="notice notice-warn"><strong>Nota honesta — Log de fotos:</strong> <code>reemplazar_foto</code> actualiza directamente <code>1_Maestro_App</code> y aún no escribe en una pestaña de auditoría propia (<code>tiene_log_fotos: false</code>). Por ello no se listan cambios de foto ficticios.</div>');
  }
  if(META.nota_trazabilidad){
    notices.push('<div class="notice notice-info"><strong>Trazabilidad real de hojas:</strong> ' + esc(META.nota_trazabilidad) + '</div>');
  }
  document.getElementById('audit-notices').innerHTML = notices.join('');

  // Cuadro 1
  let c1Mode = 'fecha';
  const c1RowsFecha = Array.isArray(D.toma_inicial_dispositivos) ? D.toma_inicial_dispositivos : [];
  const c1RowsAcum = Array.isArray(D.toma_inicial_acumulado) ? D.toma_inicial_acumulado : [];
  const c1ModeWrap = document.getElementById('c1-mode-wrap');
  if(META.es_rango){
    c1ModeWrap.style.display = 'flex';
    c1ModeWrap.querySelectorAll('[data-c1mode]').forEach(b => {
      b.addEventListener('click', () => {
        c1Mode = b.getAttribute('data-c1mode');
        c1ModeWrap.querySelectorAll('[data-c1mode]').forEach(x => x.classList.toggle('active', x === b));
        renderCuadro1();
      });
    });
  }
  function renderCuadro1(){
    const rows = (c1Mode === 'acum') ? c1RowsAcum : c1RowsFecha;
    if(rows.length === 0){
      document.getElementById('cuadro1-wrap').innerHTML = '<div class="muted" style="padding:10px;">Sin actividad de dispositivos en este periodo.</div>';
      return;
    }
    const html = '<table><thead><tr>' +
      (c1Mode === 'fecha' ? '<th>Fecha</th>' : '') +
      '<th>Equipo (Alias / device_id)</th><th>Usuarios</th>' +
      '<th class="ta-r">SKUs inic.</th><th class="ta-r">Tomas act.</th><th class="ta-r">Unidades</th>' +
      '<th class="ta-c">Rango hora</th><th class="ta-r">Horas act.</th><th class="ta-r">SKUs/h</th>' +
      '<th class="ta-r">Anul. prop.</th><th class="ta-r">Corr. otros</th><th class="ta-r">Retrabajo %</th>' +
      '</tr></thead><tbody>' +
      rows.map(r => '<tr>' +
        (c1Mode === 'fecha' ? '<td class="num">' + esc(r.fecha) + '</td>' : '') +
        '<td><strong>' + esc(r.device_alias) + '</strong><div class="mono muted">' + esc(r.device_id) + (r.sin_id ? ' ⚠' : '') + '</div></td>' +
        '<td>' + esc((r.usuarios || []).join(', ')) + '</td>' +
        '<td class="ta-r num"><strong>' + fmtQty(r.skus_iniciales) + '</strong></td>' +
        '<td class="ta-r num">' + fmtQty(r.tomas_activas) + '</td>' +
        '<td class="ta-r num">' + fmtQty(r.unidades_aportadas) + '</td>' +
        '<td class="ta-c num">' + esc(r.primera_hora) + ' – ' + esc(r.ultima_hora) + '</td>' +
        '<td class="ta-r num">' + Number(r.horas_activas || 0).toFixed(2) + ' h</td>' +
        '<td class="ta-r num">' + (r.horas_activas > 0 ? Number(r.skus_por_hora || 0).toFixed(1) : '—') + '</td>' +
        '<td class="ta-r num">' + fmtQty(r.tomas_anuladas_propias) + '</td>' +
        '<td class="ta-r num">' + fmtQty(r.corr_recibidas_otros) + '</td>' +
        '<td class="ta-r num"><strong>' + Number(r.pct_retrabajo || 0).toFixed(1) + '%</strong></td>' +
      '</tr>').join('') +
      '</tbody></table>';
    document.getElementById('cuadro1-wrap').innerHTML = html;
  }
  renderCuadro1();

  // Gráfico SVG horario apilado por dispositivo
  (function renderHoraChart(){
    const horas = Array.isArray(D.por_hora) ? D.por_hora : [];
    const legend = Array.isArray(D.dispositivos_legend) ? D.dispositivos_legend : [];
    const maxVal = Math.max(1, ...horas.map(h => h.tomas || 0));
    const W = 820, H = 210, padL = 34, padR = 12, padT = 14, padB = 28;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const bw = Math.max(12, Math.floor(plotW / Math.max(1, horas.length)) - 6);
    const step = plotW / Math.max(1, horas.length);

    document.getElementById('hora-legend').innerHTML = legend.map(l =>
      '<span><span class="legend-dot" style="background:' + esc(l.color) + '"></span>' + esc(l.alias) + '</span>'
    ).join('');

    let barsSvg = '';
    // Guías horizontales
    [0, 0.5, 1].forEach(f => {
      const y = padT + plotH - f * plotH;
      const val = Math.round(maxVal * f);
      barsSvg += '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="#E2E8F0" stroke-width="1"/>';
      barsSvg += '<text x="' + (padL - 6) + '" y="' + (y + 3) + '" text-anchor="end" font-size="10" fill="#64748B">' + val + '</text>';
    });
    horas.forEach((h, idx) => {
      const x = padL + idx * step + (step - bw) / 2;
      let yCur = padT + plotH;
      const porDev = h.por_dispositivo || {};
      legend.forEach(l => {
        const cnt = Number(porDev[l.key] || 0);
        if(cnt <= 0) return;
        const bh = (cnt / maxVal) * plotH;
        yCur -= bh;
        barsSvg += '<rect x="' + x.toFixed(1) + '" y="' + yCur.toFixed(1) + '" width="' + bw + '" height="' + Math.max(1, bh).toFixed(1) + '" fill="' + esc(l.color) + '" rx="1.5">' +
          '<title>' + esc(h.label + ' · ' + l.alias + ': ' + cnt + ' toma(s)') + '</title></rect>';
      });
      if(h.tomas > 0){
        barsSvg += '<text x="' + (x + bw/2).toFixed(1) + '" y="' + (yCur - 3).toFixed(1) + '" text-anchor="middle" font-size="9" font-weight="700" fill="#334155">' + h.tomas + '</text>';
      }
      if(idx % 2 === 0 || h.tomas > 0){
        barsSvg += '<text x="' + (x + bw/2).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="9.5" fill="#64748B">' + esc(h.label.slice(0,2)) + '</text>';
      }
    });
    document.getElementById('hora-chart').innerHTML =
      '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" style="max-height:220px;display:block;">' + barsSvg + '</svg>';
  })();

  // Cuadro 2 con filtros (default ON: Solo distinto dispositivo)
  const c2All = Array.isArray(D.auditoria_cambios) ? D.auditoria_cambios : [];
  const totAud = D.totales_auditoria || { total: c2All.length, mostrados: c2All.length };
  let c2DevMode = 'distinto';
  const c2Tipos = new Set(['CORRECCION_CANT','ANULACION','TOMA_CRUZADA','PRECIO_EDITADO']);
  let c2Search = '';

  function getFilteredC2(){
    const q = c2Search.trim().toLowerCase();
    return c2All.filter(r => {
      if(c2DevMode === 'distinto' && !r.es_distinto_dispositivo) return false;
      if(c2DevMode === 'mismo' && r.es_distinto_dispositivo) return false;
      if(!c2Tipos.has(r.tipo)) return false;
      if(q){
        const hay = [r.codigo, r.descripcion, r.equipo_inicial, r.equipo_actor, r.usuario_inicial, r.usuario_actor, r.motivo].join(' ').toLowerCase();
        if(!hay.includes(q)) return false;
      }
      return true;
    });
  }
  const tipoLabels = {
    'CORRECCION_CANT': ['Cantidad', 'pill-warn'],
    'ANULACION': ['Anulación', 'pill-err'],
    'TOMA_CRUZADA': ['Cruzada', 'pill-blue'],
    'PRECIO_EDITADO': ['Precio', 'pill-teal']
  };
  function renderCuadro2(){
    const rows = getFilteredC2();
    document.getElementById('c2-stats').textContent =
      'Mostrando ' + rows.length + ' de ' + c2All.length + ' cargados (Total real periodo: ' + (totAud.total || 0) +
      ' · Distinto equipo: ' + (totAud.distinto_dispositivo || 0) + ' · Mismo equipo: ' + (totAud.mismo_dispositivo || 0) + ')';
    if(rows.length === 0){
      document.getElementById('cuadro2-wrap').innerHTML =
        '<div class="muted" style="padding:12px;">Sin registros para el filtro actual. ' +
        (c2DevMode === 'distinto' ? 'Prueba seleccionar "Todos" o "Mismo equipo" para ver las demás intervenciones.' : '') + '</div>';
      return;
    }
    const html = '<table><thead><tr>' +
      '<th>Tipo</th><th>Equipo</th><th>SKU / Descripción</th>' +
      '<th>Inicial (Equipo / Usr / Hora / Val)</th><th>Actor (Equipo / Usr / Hora / Val)</th>' +
      '<th class="ta-r">Delta</th><th>Motivo / Nota real</th>' +
      '</tr></thead><tbody>' +
      rows.map(r => {
        const tl = tipoLabels[r.tipo] || [r.tipo, ''];
        const trCls = r.es_distinto_dispositivo ? 'row-diff' : '';
        return '<tr class="' + trCls + '">' +
          '<td><span class="pill ' + tl[1] + '">' + esc(tl[0]) + '</span></td>' +
          '<td>' + (r.es_distinto_dispositivo ? '<span class="pill pill-warn">Distinto</span>' : '<span class="pill">Mismo</span>') +
            (r.es_distinto_usuario ? '<div class="muted" style="font-size:10px;">Otro usuario</div>' : '<div class="muted" style="font-size:10px;">Mismo usr</div>') + '</td>' +
          '<td><strong class="mono">' + esc(r.codigo) + '</strong><div>' + esc(r.descripcion) + '</div></td>' +
          '<td><strong>' + esc(r.equipo_inicial) + '</strong> · ' + esc(r.usuario_inicial) + '<div class="muted num">' + esc(r.hora_inicial) + ' · Val: ' + esc(r.valor_inicial) + '</div></td>' +
          '<td><strong>' + esc(r.equipo_actor) + '</strong> · ' + esc(r.usuario_actor) + '<div class="muted num">' + esc(r.hora_actor) + ' · Val: ' + esc(r.valor_nuevo) + '</div></td>' +
          '<td class="ta-r num"><strong>' + esc(r.delta) + '</strong></td>' +
          '<td style="max-width:210px;">' + esc(r.motivo) + '</td>' +
        '</tr>';
      }).join('') +
      '</tbody></table>';
    document.getElementById('cuadro2-wrap').innerHTML = html;
  }
  document.querySelectorAll('[data-c2dev]').forEach(btn => {
    btn.addEventListener('click', () => {
      c2DevMode = btn.getAttribute('data-c2dev');
      document.querySelectorAll('[data-c2dev]').forEach(b => b.classList.toggle('active', b === btn));
      renderCuadro2();
    });
  });
  document.querySelectorAll('[data-c2tipo]').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.getAttribute('data-c2tipo');
      if(c2Tipos.has(t)){ c2Tipos.delete(t); btn.classList.remove('active'); }
      else { c2Tipos.add(t); btn.classList.add('active'); }
      renderCuadro2();
    });
  });
  document.getElementById('c2-search').addEventListener('input', (e) => { c2Search = e.target.value; renderCuadro2(); });
  renderCuadro2();

  // Botones CSV UTF-8 BOM
  document.getElementById('btn-csv-c1').addEventListener('click', () => {
    const src = (c1Mode === 'acum') ? c1RowsAcum : c1RowsFecha;
    const rows = [['fecha','device_id','device_alias','usuarios','skus_iniciales','tomas_activas','unidades_aportadas','primera_hora','ultima_hora','horas_activas','skus_por_hora','tomas_anuladas_propias','corr_recibidas_otros','pct_retrabajo']];
    src.forEach(r => rows.push([r.fecha, r.device_id, r.device_alias, (r.usuarios||[]).join(' | '), r.skus_iniciales, r.tomas_activas, r.unidades_aportadas, r.primera_hora, r.ultima_hora, r.horas_activas, r.skus_por_hora, r.tomas_anuladas_propias, r.corr_recibidas_otros, r.pct_retrabajo]));
    dlCsv('Cuadro1_Toma_Inicial_Dispositivos.csv', rows);
  });
  document.getElementById('btn-csv-c2').addEventListener('click', () => {
    const src = getFilteredC2();
    const rows = [['tipo','es_distinto_dispositivo','es_distinto_usuario','codigo','descripcion','equipo_inicial','usuario_inicial','hora_inicial','valor_inicial','equipo_actor','usuario_actor','hora_actor','valor_nuevo','delta','motivo']];
    src.forEach(r => rows.push([r.tipo, r.es_distinto_dispositivo ? 'SI' : 'NO', r.es_distinto_usuario ? 'SI' : 'NO', r.codigo, r.descripcion, r.equipo_inicial, r.usuario_inicial, r.hora_inicial, r.valor_inicial, r.equipo_actor, r.usuario_actor, r.hora_actor, r.valor_nuevo, r.delta, r.motivo]));
    dlCsv('Cuadro2_Auditoria_Cambios.csv', rows);
  });

  // ==================== SECCIÓN 3: INVENTARIOS Y CONTABLE ====================
  const contEl = document.getElementById('contable-content');
  if(!VER_STOCK){
    contEl.innerHTML =
      '<div class="notice notice-info"><strong>Modo conteo ciego activo:</strong> Este PIN no tiene permiso <code>ver_stock = SI</code>. Por seguridad, las métricas contra stock de sistema (<code>ERI</code>, Sobrante, Faltante, Top 15 discrepancias y negativos en sistema) están completamente omitidas desde el servidor.</div>' +
      '<div class="card"><h3 class="card-title">Riesgo físico registrado (DAÑADO / VENCIDO)</h3>' +
      '<p class="muted">Sustento técnico/documentario SUNAT requerido si estos bienes pasan a baja de existencias.</p>' +
      '<div class="kpi-grid-3">' +
        '<div class="kpi-card"><div class="kpi-lbl">VENCIDO</div><div class="kpi-val num err">' + fmtSoles(RES.riesgo_vencido_pv) + '</div><div class="kpi-sub">' + fmtQty(RES.riesgo_vencido_skus) + ' SKU(s)</div></div>' +
        '<div class="kpi-card"><div class="kpi-lbl">DAÑADO</div><div class="kpi-val num warn">' + fmtSoles(RES.riesgo_danado_pv) + '</div><div class="kpi-sub">' + fmtQty(RES.riesgo_danado_skus) + ' SKU(s)</div></div>' +
        '<div class="kpi-card"><div class="kpi-lbl">Valorizado P.V. Ref.</div><div class="kpi-val num teal">' + fmtSoles(RES.valorizado_pv_ref) + '</div><div class="kpi-sub">NO es costo PCGE 20 / Kardex 13.1</div></div>' +
      '</div></div>';
  } else {
    const b = D.buckets_dif || {};
    const topDisc = Array.isArray(D.top_discrepancias) ? D.top_discrepancias : [];
    const negObj = D.negativos_sistema || { total: 0, top10: [] };
    const negTop = Array.isArray(negObj.top10) ? negObj.top10 : [];
    const totCont = Math.max(1, RES.skus_contados || 1);
    const bDefs = [
      { k: 'exact', lbl: 'Exacto (=0)', c: '#059669' },
      { k: 'near', lbl: 'Casi exacto (≤5%)', c: '#0D9488' },
      { k: 'low', lbl: 'Diferencia menor', c: '#EAB308' },
      { k: 'med', lbl: 'Diferencia media', c: '#EA580C' },
      { k: 'crit', lbl: 'Crítica / revisar tipeo', c: '#DC2626' },
      { k: 'neg-sys', lbl: 'Stock negativo en sistema', c: '#64748B' }
    ];
    contEl.innerHTML =
      '<div class="notice notice-warn"><strong>Aclaración contable:</strong> ' + esc(META.nota_valorizado || 'Valorizado P.V. Ref. — NO costo contable PCGE 20 / Kardex 13.1') + '</div>' +
      '<div class="kpi-grid-4">' +
        '<div class="kpi-card"><div class="kpi-lbl">Exactitud ERI</div><div class="kpi-val num ' + (D.eri_exacto_pct >= 90 ? 'ok' : (D.eri_exacto_pct >= 70 ? 'warn' : 'err')) + '">' + fmtPct(D.eri_exacto_pct) + '</div><div class="kpi-sub">' + (b.exact || 0) + ' de ' + (RES.skus_contados || 0) + ' SKUs exactos</div></div>' +
        '<div class="kpi-card"><div class="kpi-lbl">Sobrante P.V. Ref.</div><div class="kpi-val num ok">' + fmtSoles(D.sobrante_pv) + '</div><div class="kpi-sub">+' + fmtQty(D.sobrante_und) + ' unidades</div></div>' +
        '<div class="kpi-card"><div class="kpi-lbl">Faltante P.V. Ref.</div><div class="kpi-val num err">' + fmtSoles(D.faltante_pv) + '</div><div class="kpi-sub">-' + fmtQty(D.faltante_und) + ' unidades</div></div>' +
        '<div class="kpi-card"><div class="kpi-lbl">Neto / Absoluto |Δ|</div><div class="kpi-val num">' + fmtSoles(D.neto_pv) + '</div><div class="kpi-sub">Absoluto |Δ|: <strong>' + fmtSoles(D.absoluto_pv) + '</strong></div></div>' +
      '</div>' +
      '<div class="grid-2">' +
        '<div class="card"><h3 class="card-title">Distribución por severidad de diferencia</h3>' +
          bDefs.map(d => {
            const n = b[d.k] || 0;
            const pct = (n / totCont) * 100;
            return '<div style="margin:7px 0;"><div style="display:flex;justify-content:space-between;font-size:11.5px;"><span>' + esc(d.lbl) + '</span><strong class="num">' + n + ' (' + pct.toFixed(1) + '%)</strong></div>' +
              '<div class="bar-track"><div class="bar-fill" style="width:' + pct.toFixed(1) + '%;background:' + d.c + '"></div></div></div>';
          }).join('') +
        '</div>' +
        '<div class="card"><h3 class="card-title">DAÑADO / VENCIDO (Control de mermas y baja)</h3>' +
          '<div class="notice notice-err" style="margin-top:6px;">Para sustentar bajas ante <strong>SUNAT</strong> (desmedros/vencidos), se requiere informe técnico, fecha/lote y documentación de destrucción conforme a reglamento del Impuesto a la Renta.</div>' +
          '<div class="kpi-grid-3" style="grid-template-columns:repeat(2,1fr);margin-top:8px;">' +
            '<div class="kpi-card"><div class="kpi-lbl">VENCIDO</div><div class="kpi-val num err">' + fmtSoles(RES.riesgo_vencido_pv) + '</div><div class="kpi-sub">' + fmtQty(RES.riesgo_vencido_skus) + ' SKU(s)</div></div>' +
            '<div class="kpi-card"><div class="kpi-lbl">DAÑADO</div><div class="kpi-val num warn">' + fmtSoles(RES.riesgo_danado_pv) + '</div><div class="kpi-sub">' + fmtQty(RES.riesgo_danado_skus) + ' SKU(s)</div></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="card"><h3 class="card-title">Top 15 discrepancias críticas (por severidad e impacto P.V. Ref.)</h3>' +
        (topDisc.length === 0 ? '<div class="muted" style="padding:8px;">Sin discrepancias registradas.</div>' :
          '<div class="tbl-wrap"><table><thead><tr><th>Código</th><th>Descripción</th><th>Familia</th><th class="ta-r">Sist.</th><th class="ta-r">Cont.</th><th class="ta-r">Dif.</th><th class="ta-r">Impacto |Δ| P.V.</th><th class="ta-c">Señal</th></tr></thead><tbody>' +
          topDisc.map(t => '<tr class="' + (t.level === 'crit' ? 'row-crit' : '') + '">' +
            '<td class="mono"><strong>' + esc(t.codigo) + '</strong></td><td>' + esc(t.descripcion) + '</td><td class="muted">' + esc(t.familia) + '</td>' +
            '<td class="ta-r num">' + fmtQty(t.sistema) + '</td><td class="ta-r num"><strong>' + fmtQty(t.contado) + '</strong></td>' +
            '<td class="ta-r num">' + (t.dif > 0 ? '+' : '') + fmtQty(t.dif) + '</td>' +
            '<td class="ta-r num">' + (t.impacto_pv !== null ? fmtSoles(t.impacto_pv) : '—') + '</td>' +
            '<td class="ta-c">' + (t.posible_tipeo_5x ? '<span class="pill pill-err">Posible tipeo 5×</span>' : '<span class="pill">' + esc(t.level) + '</span>') + '</td>' +
          '</tr>').join('') + '</tbody></table></div>') +
      '</div>' +
      '<div class="card"><h3 class="card-title">Stock negativo en sistema (' + (negObj.total || 0) + ' SKU(s) — Top 10)</h3>' +
        (negTop.length === 0 ? '<div class="muted" style="padding:8px;">No se detectaron SKUs con stock negativo en sistema.</div>' :
          '<div class="tbl-wrap"><table><thead><tr><th>Código</th><th>Descripción</th><th>Familia</th><th class="ta-r">Sist.</th><th class="ta-r">Cont.</th><th class="ta-r">Impacto Ref.</th></tr></thead><tbody>' +
          negTop.map(n => '<tr><td class="mono"><strong>' + esc(n.codigo) + '</strong></td><td>' + esc(n.descripcion) + '</td><td class="muted">' + esc(n.familia) + '</td>' +
            '<td class="ta-r num" style="color:var(--red);font-weight:700;">' + fmtQty(n.sistema) + '</td><td class="ta-r num">' + fmtQty(n.contado) + '</td>' +
            '<td class="ta-r num">' + (n.impacto_pv !== null ? fmtSoles(n.impacto_pv) : '—') + '</td></tr>').join('') +
          '</tbody></table></div>') +
      '</div>';
  }

  // ==================== SECCIÓN 4: LOGÍSTICA, INDUSTRIAL Y CALIDAD ISO ====================
  const fams = Array.isArray(D.por_familia) ? D.por_familia : [];
  const conds = Array.isArray(D.por_condicion) ? D.por_condicion : [];
  const zonas = Array.isArray(D.por_zona) ? D.por_zona : [];
  const alertasD = Array.isArray(D.alertas_doble_toma_detalle) ? D.alertas_doble_toma_detalle : [];
  const maxAbsFam = VER_STOCK ? Math.max(1, ...fams.map(f => f.absoluto_pv || 0)) : Math.max(1, ...fams.map(f => f.valorizado_pv || 0));

  document.getElementById('logistica-content').innerHTML =
    '<div class="kpi-grid-4">' +
      '<div class="kpi-card"><div class="kpi-lbl">Con foto (contados)</div><div class="kpi-val num">' + fmtQty(RES.skus_con_foto) + '</div><div class="kpi-sub">' + fmtQty(RES.skus_sin_foto) + ' sin foto</div></div>' +
      '<div class="kpi-card"><div class="kpi-lbl">Con precio (contados)</div><div class="kpi-val num">' + fmtQty(RES.skus_con_precio) + '</div><div class="kpi-sub">' + fmtQty(RES.skus_sin_precio) + ' sin precio</div></div>' +
      '<div class="kpi-card"><div class="kpi-lbl">Con marca y und.</div><div class="kpi-val num">' + fmtQty(RES.skus_con_marca_y_und) + '</div><div class="kpi-sub">Sobre ' + fmtQty(RES.skus_contados) + ' contados</div></div>' +
      '<div class="kpi-card"><div class="kpi-lbl">+ Sin código</div><div class="kpi-val num ' + ((RES.skus_sin_codigo||0)>0?'warn':'ok') + '">' + fmtQty(RES.skus_sin_codigo) + '</div><div class="kpi-sub">4_Sin_Codigo en periodo</div></div>' +
    '</div>' +
    '<div class="card"><div class="card-head"><h3 class="card-title">Pareto por (FAMILIA) — Avance' + (VER_STOCK ? ' e impacto |Δ| P.V.' : ' y valorizado P.V.') + '</h3>' +
      '<span class="muted">Top 25 familias</span></div>' +
      '<div class="tbl-wrap"><table><thead><tr><th>(FAMILIA)</th><th class="ta-r">SKUs</th><th class="ta-r">Cont.</th><th class="ta-r">Pend.</th><th style="width:140px;">Avance %</th><th class="ta-r">Valorizado P.V.</th>' +
      (VER_STOCK ? '<th class="ta-r">Exactos</th><th class="ta-r">|Δ| P.V. Ref.</th>' : '') +
      '</tr></thead><tbody>' +
      fams.slice(0, 25).map(f => {
        const barW = Math.min(100, Number(f.pct_avance || 0));
        return '<tr><td><strong>(' + esc(f.familia) + ')</strong></td>' +
          '<td class="ta-r num">' + fmtQty(f.total_skus) + '</td><td class="ta-r num">' + fmtQty(f.contados) + '</td>' +
          '<td class="ta-r num muted">' + fmtQty(f.pendientes) + '</td>' +
          '<td><div style="display:flex;align-items:center;gap:6px;"><div class="bar-track" style="flex:1;"><div class="bar-fill" style="width:' + barW.toFixed(1) + '%;background:#0F766E"></div></div><span class="num" style="font-size:11px;min-width:36px;text-align:right;">' + barW.toFixed(0) + '%</span></div></td>' +
          '<td class="ta-r num">' + fmtSoles(f.valorizado_pv) + '</td>' +
          (VER_STOCK ? '<td class="ta-r num">' + fmtQty(f.exactos) + '</td><td class="ta-r num"><strong>' + fmtSoles(f.absoluto_pv) + '</strong></td>' : '') +
        '</tr>';
      }).join('') +
      '</tbody></table></div></div>' +
    '<div class="grid-2">' +
      '<div class="card"><h3 class="card-title">Distribución por Condición</h3>' +
        '<div class="tbl-wrap"><table><thead><tr><th>Condición</th><th class="ta-r">SKUs</th><th class="ta-r">Unidades</th><th class="ta-r">Valorizado P.V.</th></tr></thead><tbody>' +
        conds.map(c => '<tr><td><strong>' + esc(c.condicion) + '</strong></td><td class="ta-r num">' + fmtQty(c.skus) + '</td><td class="ta-r num">' + fmtQty(c.unidades) + '</td><td class="ta-r num">' + fmtSoles(c.valorizado_pv) + '</td></tr>').join('') +
        '</tbody></table></div></div>' +
      '<div class="card"><h3 class="card-title">Distribución por Zona</h3>' +
        (zonas.length === 0 ? '<div class="muted" style="padding:8px;">No hay zonas registradas en este periodo.</div>' :
          '<div class="tbl-wrap"><table><thead><tr><th>Zona</th><th class="ta-r">SKUs</th><th class="ta-r">Tomas</th><th class="ta-r">Unidades</th></tr></thead><tbody>' +
          zonas.map(z => '<tr><td><strong>' + esc(z.zona) + '</strong></td><td class="ta-r num">' + fmtQty(z.skus) + '</td><td class="ta-r num">' + fmtQty(z.tomas) + '</td><td class="ta-r num">' + fmtQty(z.unidades) + '</td></tr>').join('') +
          '</tbody></table></div>') +
      '</div>' +
    '</div>' +
    '<div class="grid-2">' +
      '<div class="card"><h3 class="card-title">Posibles dobles tomas rápidas (' + (RES.alertas_doble_toma_rapida || 0) + ')</h3>' +
        '<div class="muted" style="font-size:11px;margin-bottom:6px;">Solo señal preventiva para revisión (&ge;2 equipos o &lt;5 min con misma cantidad).</div>' +
        (alertasD.length === 0 ? '<div class="muted" style="padding:6px;">Sin alertas de doble toma en este periodo.</div>' :
          '<div class="tbl-wrap"><table><thead><tr><th>Código</th><th>Descripción</th><th>Señal</th></tr></thead><tbody>' +
          alertasD.slice(0, 20).map(a => '<tr><td class="mono"><strong>' + esc(a.codigo) + '</strong></td><td>' + esc(a.descripcion) + '</td><td>' + esc(a.detalle) + '</td></tr>').join('') +
          '</tbody></table></div>') +
      '</div>' +
      '<div class="card"><h3 class="card-title">Sello de sincronización y trazabilidad</h3>' +
        '<div style="font-size:12px;line-height:1.7;">' +
          '<div><strong>Fecha de corte bloque:</strong> ' + esc(META.fecha_corte_bloque || 'No registrada') + '</div>' +
          '<div><strong>Última doc. Tienda 2:</strong> ' + esc(META.ultima_doc_t2 || 'No registrada') + '</div>' +
          '<div><strong>Última doc. Tienda 4:</strong> ' + esc(META.ultima_doc_t4 || 'No registrada') + '</div>' +
          '<div><strong>Última sync global Maestro:</strong> ' + esc(META.ultima_sync_maestro || 'No existe sello global en 1_Maestro_App') + '</div>' +
          '<div><strong>Log dedicado de fotos:</strong> ' + (META.tiene_log_fotos ? 'Sí' : 'No (<code>tiene_log_fotos: false</code>)') + '</div>' +
        '</div>' +
      '</div>' +
    '</div>';
})();
<\/script>
</body>
</html>`;
}

async function openDashboardAuditoriaTab() {
  if (!state.session || state.informe.exporting) return;
  showInformeError('', false);
  const params = getInformeParams();
  if (params.es_rango && !params.rangeValid) {
    showInformeError(params.rangeError, false);
    return;
  }
  if (!navigator.onLine) {
    showInformeError('Sin conexión a internet para generar el Dashboard Ejecutivo y Auditoría.', false);
    return;
  }

  // Abrir pestaña nueva SINCRÓNICAMENTE dentro del clic (evita bloqueo de popups)
  let dashTab = null;
  try {
    dashTab = window.open('', '_blank');
  } catch (_) {
    dashTab = null;
  }

  if (dashTab && dashTab.document) {
    dashTab.document.open();
    dashTab.document.write(
      '<!DOCTYPE html><html lang="es-PE"><head><meta charset="UTF-8"><title>Generando Dashboard...</title></head>' +
      '<body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#F8FAFC;color:#0F172A;">' +
      '<div style="text-align:center;padding:24px;"><div style="font-size:18px;font-weight:800;margin-bottom:6px;">Generando Dashboard Ejecutivo y Auditoría...</div>' +
      '<div style="font-size:13px;color:#64748B;">Consultando 1_Maestro_App, 3_Log_Conteos y 4_Log_Precios en modo solo lectura.</div></div></body></html>'
    );
    dashTab.document.close();
  }

  setInformeExportButtonsBusy(true, 'btn-export-dashboard-open', '⏳ Generando dashboard...');
  try {
    const res = await callGasApi('dashboard_auditoria', appendInformeRangePayload({
      id_bloque: params.id_bloque,
      fecha: params.fecha,
      alcance: params.alcance,
      almacen: params.almacen
    }, params));

    if (!res || res.ok === false) {
      throw new Error((res && res.error) || 'No se pudo generar el dashboard de auditoría.');
    }

    if (dashTab && !dashTab.closed && dashTab.document) {
      dashTab.document.open();
      dashTab.document.write(buildDashboardAuditoriaHtml(res));
      dashTab.document.close();
      playBeep('success');
      showToast('✓ Dashboard Ejecutivo y Auditoría abierto en pestaña nueva.');
    } else {
      showInformeError('Tu navegador bloqueó la pestaña nueva del Dashboard. Permite ventanas emergentes (popups) para este sitio.', false);
    }
  } catch (err) {
    if (dashTab && !dashTab.closed) {
      try { dashTab.close(); } catch (_) { }
    }
    playBeep('error');
    showInformeError((err && err.message) ? err.message : String(err), false);
  } finally {
    setInformeExportButtonsBusy(false);
  }
}

/* ============================================================================
 * 13. HELPERS DE LOGIN UI Y EVENT LISTENERS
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
  if (state.resumenTimer) clearInterval(state.resumenTimer);
  state.session = null;
  state.pinned = null;
  state.filterOnlyThisDevice = false;
  state.recentOnlyThisDevice = true;
  state.filterOnlyNoPrice = false;
  state.filterOnlyCrit = false;
  state.logCache.clear();
  state.logRequestSeq++;
  state.modalLogRequestSeq++;
  clearSearchState();
  localStorage.removeItem(STORAGE_KEYS.SESSION);

  const pinInput = document.getElementById('login-pin');
  if (pinInput) { pinInput.value = ''; pinInput.type = 'password'; }
  document.getElementById('btn-toggle-pin').textContent = '👁';
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
}

function applyParsedSearch(rawValue, selectHighlightedOnEnter = false) {
  const raw = String(rawValue || '').trim();
  state.searchRaw = raw;
  state.resultLimit = raw
    ? CONFIG.SEARCH_BATCH_SIZE
    : (state.activeFilter === 'pendientes' ? CONFIG.PENDIENTES_BATCH_SIZE : CONFIG.CONTADOS_BATCH_SIZE);
  state.pendingKbReset = true;

  if (!raw) {
    state.searchExactCode = null;
    state.searchQuery = '';
    if (state.voicePending && state.voicePending.fromTypedSearch) {
      state.voicePending = null;
      showLiveVoiceBar('');
    }
  } else {
    const parsed = parseSearchWithCodeAndQty(raw, state.ignoreTypedQtyPrefix);
    state.searchExactCode = parsed.priorityCode;
    state.searchQuery = parsed.query;

    if (parsed.qty !== null) {
      state.voicePending = {
        quantity: parsed.qty,
        calculo: parsed.formula || '',
        condicion: 'BUENO',
        audioTexto: '',
        fromTypedSearch: true
      };
      const fTxt = parsed.formula ? ` (${parsed.formula})` : '';
      const filterTarget = parsed.priorityCode ? `cód. ${parsed.priorityCode}` : `"${parsed.query}"`;
      showLiveVoiceBar(`⌨ Cant. precargada: ${formatQty(parsed.qty)}${fTxt} · Filtrando: ${filterTarget}`);
    } else if (state.voicePending && state.voicePending.fromTypedSearch) {
      state.voicePending = null;
      showLiveVoiceBar('');
    }
  }

  if (state.activeTab !== 'conteo') switchTab('conteo');
  else renderTable();

  if (selectHighlightedOnEnter) {
    activateHighlightedRowFromKeyboard();
  }
}

function bindIAButtonEvents(btn) {
  if (!btn) return;
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (state.isRecordingIA) {
      stopIARecording();
      return;
    }
    state.iaDownAt = Date.now();
    startIARecording();
  });
  btn.addEventListener('pointerup', (e) => {
    e.preventDefault();
    if (state.isRecordingIA && Date.now() - state.iaDownAt > 350) {
      stopIARecording();
    }
  });
  btn.addEventListener('pointercancel', () => {
    if (state.isRecordingIA && Date.now() - state.iaDownAt > 350) {
      stopIARecording();
    }
  });
}

function bindEvents() {
  // --- Transición responsive PC (>= 900px) <-> Celular (< 900px) ---
  const onMediaChange = (e) => {
    state.isDesktop = e.matches;
    if (!state.keypadUserToggled) {
      state.keypadOpen = !state.isDesktop;
    }
    const backdrop = document.getElementById('sheet-backdrop');
    if (backdrop) {
      backdrop.classList.toggle('hidden', !state.pinned || state.isDesktop);
    }
    if (state.pinned) {
      syncKeypadAndInputMode({ focusOnSelect: false });
      syncPinnedPrecioUI(false);
    }
    if (state.session && state.activeTab === 'conteo' && (state.catalogViewMode !== 'list' || state.mobileViewMode !== 'tarjeta')) {
      renderTable({ preserveScroll: true });
    }
  };
  if (typeof desktopMql.addEventListener === 'function') {
    desktopMql.addEventListener('change', onMediaChange);
  } else if (typeof desktopMql.addListener === 'function') {
    desktopMql.addListener(onMediaChange);
  }

  // --- Captura global (fase capture = true) en PC (>= 900px) para teclas de función F1, F2, F8 y F9 ---
  window.addEventListener('keydown', (e) => {
    const isDesktopNow = state.isDesktop || desktopMql.matches;
    if (!isDesktopNow) return;

    const key = e.key || '';
    const code = e.code || '';
    const isF1 = key === 'F1' || code === 'F1';
    const isF2 = key === 'F2' || code === 'F2';
    const isF8 = key === 'F8' || code === 'F8';
    const isF9 = key === 'F9' || code === 'F9';

    if (!isF1 && !isF2 && !isF8 && !isF9) return;

    // Interceptar SIEMPRE antes que el navegador o cualquier input para evitar ayuda nativa en F1
    e.preventDefault();
    e.stopPropagation();

    if (!state.session) return;

    // Cerrar modales no críticos si hubiera alguno abierto (respetando confirmaciones críticas)
    const openModalEl = getOpenModalElement();
    if (openModalEl) {
      if (openModalEl.id === 'modal-corregir' || openModalEl.id === 'modal-descartar-cola' || state.informe.exporting) {
        return;
      }
      openModalEl.classList.add('hidden');
    }

    if (isF1) {
      if (state.activeTab !== 'conteo') switchTab('conteo');
      focusSearchInputOnDesktop(true);
      return;
    }
    if (isF2) {
      setActiveCatalogFilter('todos', { focusSearch: true, selectSearch: true });
      return;
    }
    if (isF8) {
      setActiveCatalogFilter('pendientes', { prepareArrowNav: true });
      return;
    }
    if (isF9) {
      setActiveCatalogFilter('contados', { prepareArrowNav: true });
    }
  }, true);

  // --- Teclado global en PC: Esc + navegación tipo Excel con ArrowDown/ArrowUp + Enter ---
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const openModalEl = getOpenModalElement();
      if (openModalEl) {
        e.preventDefault();
        openModalEl.classList.add('hidden');
        return;
      }
      if (state.pinned) {
        e.preventDefault();
        unpinProduct({ returnFocusSearch: true });
      }
      return;
    }

    // Navegación global tipo hoja de cálculo exclusiva para PC (>= 900px), sin modal abierto y en vista Conteo
    if (!state.isDesktop || !state.session || state.activeTab !== 'conteo') return;
    if (getOpenModalElement()) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    const target = e.target;
    const tag = target && target.tagName ? target.tagName : '';
    if (tag === 'SELECT' || tag === 'TEXTAREA') return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const searchEl = document.getElementById('search-input');
      if (target === searchEl && state.searchDebounceTimer) {
        clearTimeout(state.searchDebounceTimer);
        state.searchDebounceTimer = null;
        applyParsedSearch(searchEl.value, false);
      }
      if (state.lastRenderedResults.length === 0) return;
      e.preventDefault();
      navigateTableByKeyboard(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }

    // Enter desde la tabla / fondo (fuera de inputs y botones interactivos) abre/enfoca #pinned-qty-input
    if (e.key === 'Enter') {
      if (tag === 'INPUT' || tag === 'BUTTON' || tag === 'A') return;
      if (state.lastRenderedResults.length > 0) {
        e.preventDefault();
        activateHighlightedRowFromKeyboard();
      }
    }
  });

  // --- Login ---
  const loginPinInput = document.getElementById('login-pin');
  const togglePinBtn = document.getElementById('btn-toggle-pin');

  loginPinInput.addEventListener('input', hideLoginError);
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
    document.getElementById('login-url-saved').classList.add('hidden');
    input.classList.remove('hidden');
    input.focus();
  });

  // --- Header, Perfil & Informe del Día ---
  document.getElementById('btn-logout').addEventListener('click', logout);
  document.getElementById('btn-open-perfil').addEventListener('click', openPerfilModal);
  document.getElementById('btn-open-informe').addEventListener('click', openInformeModal);

  const modoFechaChips = document.getElementById('informe-modo-fecha-chips');
  if (modoFechaChips) {
    modoFechaChips.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-modo-fecha]');
      if (!btn) return;
      const nextModo = btn.getAttribute('data-modo-fecha') === 'rango' ? 'rango' : 'dia';
      if (nextModo === state.informe.modoFecha) return;
      state.informe.modoFecha = nextModo;
      if (nextModo === 'rango') {
        const { hoyYmd } = getPeruTodayAndYesterdayYmd();
        if (!state.informe.fechaDesde) {
          const rawCorte = state.session && state.session.bloque_activo ? String(state.session.bloque_activo.fecha_corte || '').trim().slice(0, 10) : '';
          state.informe.fechaDesde = (/^\d{4}-\d{2}-\d{2}$/.test(rawCorte) && rawCorte <= hoyYmd)
            ? rawCorte
            : getPeruDaysAgoYmd(7);
        }
        if (!state.informe.fechaHasta) state.informe.fechaHasta = hoyYmd;
      }
      syncInformeControlsUI();
      loadInformePreview();
    });
  }

  const rptDesdeInput = document.getElementById('rpt-fecha-desde');
  const rptHastaInput = document.getElementById('rpt-fecha-hasta');
  if (rptDesdeInput) {
    rptDesdeInput.addEventListener('change', (e) => {
      state.informe.fechaDesde = String(e.target.value || '').trim();
      syncInformeControlsUI();
      if (getInformeRangeValidation().ok) loadInformePreview();
    });
  }
  if (rptHastaInput) {
    rptHastaInput.addEventListener('change', (e) => {
      state.informe.fechaHasta = String(e.target.value || '').trim();
      syncInformeControlsUI();
      if (getInformeRangeValidation().ok) loadInformePreview();
    });
  }

  document.getElementById('informe-periodo-chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-periodo]');
    if (!btn) return;
    const nextPeriodo = btn.getAttribute('data-periodo');
    if (nextPeriodo === state.informe.periodo) return;
    state.informe.periodo = nextPeriodo;
    syncInformeControlsUI();
    loadInformePreview();
  });

  document.getElementById('informe-fecha-input').addEventListener('change', (e) => {
    const val = String(e.target.value || '').trim();
    if (!val) return;
    state.informe.fecha = val;
    if (state.informe.periodo !== 'FECHA') {
      state.informe.periodo = 'FECHA';
      syncInformeControlsUI();
    }
    loadInformePreview();
  });

  document.getElementById('btn-informe-hoy').addEventListener('click', () => {
    const { hoyYmd } = getPeruTodayAndYesterdayYmd();
    state.informe.fecha = hoyYmd;
    state.informe.periodo = 'FECHA';
    syncInformeControlsUI();
    loadInformePreview();
  });

  document.getElementById('informe-alcance-chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-alcance]');
    if (!btn) return;
    const nextAlcance = btn.getAttribute('data-alcance');
    if (nextAlcance === state.informe.alcance) return;
    state.informe.alcance = nextAlcance;
    syncInformeControlsUI();
    loadInformePreview();
  });

  document.getElementById('informe-almacen-select').addEventListener('change', (e) => {
    if (!state.session || state.session.rol !== 'SUPERVISOR') return;
    state.informe.almacen = e.target.value;
    loadInformePreview();
  });

  document.getElementById('informe-tipo-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tipo-informe]');
    if (!btn) return;
    state.informe.tipo = btn.getAttribute('data-tipo-informe') || 'consolidado';
    syncInformeControlsUI();
  });

  document.getElementById('btn-export-xlsx').addEventListener('click', () => exportInformeXlsx('consolidado'));
  document.getElementById('btn-export-pdf').addEventListener('click', () => exportInformePdfPrint('consolidado'));
  document.getElementById('btn-export-csv').addEventListener('click', exportInformeCsv);
  document.getElementById('btn-export-compacto-xlsx').addEventListener('click', () => exportInformeXlsx('compacto'));
  document.getElementById('btn-export-compacto-pdf').addEventListener('click', () => exportInformePdfPrint('compacto'));
  document.getElementById('btn-export-csv-compacto').addEventListener('click', exportInformeCsv);
  const btnCatComercial = document.getElementById('btn-export-catalogo-comercial');
  if (btnCatComercial) {
    btnCatComercial.addEventListener('click', () => openCatalogoMovilTab('comercial'));
  }
  document.getElementById('btn-export-catalogo-open').addEventListener('click', () => openCatalogoMovilTab('inventario'));
  document.getElementById('btn-export-catalogo-html').addEventListener('click', () => downloadCatalogoMovilHtml('comercial'));

  const spAlcanceChips = document.getElementById('sin-precio-alcance-chips');
  if (spAlcanceChips) {
    spAlcanceChips.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-alcance-sp]');
      if (!btn) return;
      state.informe.alcanceSinPrecio = btn.getAttribute('data-alcance-sp') === 'catalogo' ? 'catalogo' : 'contados';
      syncInformeControlsUI();
    });
  }
  const btnSpPdf = document.getElementById('btn-export-sin-precio-pdf');
  if (btnSpPdf) btnSpPdf.addEventListener('click', exportSinPrecioPdfPrint);
  const btnSpXlsx = document.getElementById('btn-export-sin-precio-xlsx');
  if (btnSpXlsx) btnSpXlsx.addEventListener('click', exportSinPrecioXlsx);
  const btnSpCsv = document.getElementById('btn-export-sin-precio-csv');
  if (btnSpCsv) btnSpCsv.addEventListener('click', exportSinPrecioCsv);
  const btnDashOpen = document.getElementById('btn-export-dashboard-open');
  if (btnDashOpen) btnDashOpen.addEventListener('click', openDashboardAuditoriaTab);

  document.getElementById('btn-save-perfil-alias').addEventListener('click', () => {
    const val = document.getElementById('input-perfil-alias').value.trim();
    state.deviceAlias = val || state.deviceId;
    localStorage.setItem(STORAGE_KEYS.DEVICE_ALIAS, state.deviceAlias);
    const loginAlias = document.getElementById('login-device-alias');
    if (loginAlias) loginAlias.value = state.deviceAlias;
    renderHeader();
    closeModal('modal-perfil');
    showToast('✓ Alias de equipo guardado: ' + state.deviceAlias);
  });

  document.getElementById('btn-reload-full-catalog').addEventListener('click', async () => {
    closeModal('modal-perfil');
    if (!state.session || !navigator.onLine) {
      showToast('Sin conexión para recargar catálogo.');
      return;
    }
    showToast('Recargando catálogo completo...');
    await authenticateWithPin(state.session.pin, state.session.almacen);
    showToast('✓ Catálogo actualizado.');
  });

  document.getElementById('btn-refresh-avance').addEventListener('click', syncFullWithSheet);

  const handleQueuePillClick = () => {
    if (!navigator.onLine) {
      const totalQ = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
      const extra = state.lastTxError ? ' | Último error: ' + state.lastTxError : '';
      showToast(`🟠 ${totalQ} en cola guardados en este dispositivo.` + extra);
      return;
    }
    if (state.txQueue.length > 0 && state.lastTxError) {
      showToast('Reintentando... último error: ' + state.lastTxError);
    }
    processTxQueue(true);
  };

  document.getElementById('btn-sync-status').addEventListener('click', handleQueuePillClick);
  document.getElementById('btn-queue-pill').addEventListener('click', handleQueuePillClick);
  document.getElementById('btn-queue-err-retry').addEventListener('click', () => processTxQueue(true));
  document.getElementById('btn-queue-err-discard').addEventListener('click', (e) => {
    const txId = e.currentTarget.getAttribute('data-tx-id');
    if (txId) promptDiscardQueueTx(txId);
  });
  document.getElementById('btn-confirm-descartar-cola').addEventListener('click', confirmDiscardQueueTx);

  document.getElementById('supervisor-store-select').addEventListener('change', async (e) => {
    if (!state.session || state.session.rol !== 'SUPERVISOR') return;
    const nuevoAlmacen = e.target.value;
    state.session.almacen = nuevoAlmacen;
    localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(state.session));
    renderHeader();
    if (navigator.onLine) {
      await authenticateWithPin(state.session.pin, nuevoAlmacen);
      showToast('Almacén activo: ' + nuevoAlmacen);
    }
  });

  // --- Contexto y Segmented Control ---
  document.getElementById('select-familia').addEventListener('change', (e) => {
    state.familiaActiva = e.target.value;
    state.resultLimit = getBatchStepForCurrentView();
    state.pendingKbReset = true;
    localStorage.setItem(STORAGE_KEYS.FAMILIA_ACTIVA, state.familiaActiva);
    if (state.activeTab === 'conteo') renderTable();
    else renderFilterChips();
    if (state.isDesktop) e.target.blur();
  });

  document.getElementById('filter-chips-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    const nextFilter = btn.getAttribute('data-filter');
    if (nextFilter === state.activeFilter) return;
    setActiveCatalogFilter(nextFilter, {
      focusSearch: nextFilter === 'todos',
      selectSearch: false,
      prepareArrowNav: nextFilter !== 'todos'
    });
  });

  document.getElementById('btn-tab-conteo').addEventListener('click', () => switchTab('conteo'));
  document.getElementById('btn-tab-reconteo').addEventListener('click', () => switchTab('reconteo'));

  document.getElementById('btn-clear-voice-bar').addEventListener('click', () => {
    const wasTyped = Boolean(state.voicePending && state.voicePending.fromTypedSearch);
    state.voicePending = null;
    showLiveVoiceBar('');
    if (wasTyped && state.searchRaw) {
      state.ignoreTypedQtyPrefix = true;
      const parsedNoQty = parseSearchWithCodeAndQty(state.searchRaw, true);
      state.searchExactCode = parsedNoQty.priorityCode;
      state.searchQuery = parsedNoQty.query;
    }
    renderTable();
  });

  document.getElementById('btn-toast-undo').addEventListener('click', undoLastSavedCount);

  const btnToastPriceRef = document.getElementById('btn-toast-price-ref');
  if (btnToastPriceRef) {
    btnToastPriceRef.addEventListener('click', () => {
      if (!state.isDesktop || !canUserEditStorePrice()) return;
      const code = state.lastPriceRefCode;
      hideToast();
      if (!code) return;
      const item = state.catalogoMap.get(code);
      if (!item) return;
      if (!state.pinned || state.pinned.item.c !== code) {
        pinProduct(item, { ronda: 1 });
      }
      if (!state.pinned) return;
      state.pinned.precioOpen = true;
      if (!state.pinned.precioDirty) {
        const targetStore = state.pinned.precioAlmacen || getDefaultPriceStoreForSession();
        const curPrice = getItemStorePrice(state.pinned.item, targetStore);
        state.pinned.precioDraft = curPrice !== null && curPrice > 0 ? curPrice.toFixed(2) : '';
      }
      syncPinnedPrecioUI(true);
    });
  }

  // --- Buscador con debounce (~90ms) + soporte "cantidad + producto" ---
  const searchInput = document.getElementById('search-input');
  const clearSearchBtn = document.getElementById('btn-clear-search');

  searchInput.addEventListener('input', () => {
    state.lastSearchInputAt = Date.now();
    state.ignoreTypedQtyPrefix = false;
    const val = searchInput.value;
    const hasVal = Boolean(val.trim());
    clearSearchBtn.classList.toggle('hidden', !hasVal);
    if (searchInput.parentElement) {
      searchInput.parentElement.classList.toggle('has-value', hasVal);
    }

    if (state.searchDebounceTimer) clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = setTimeout(() => {
      state.searchDebounceTimer = null;
      applyParsedSearch(searchInput.value, false);
    }, CONFIG.SEARCH_DEBOUNCE_MS);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (state.searchDebounceTimer || searchInput.value.trim() !== state.searchRaw) {
        if (state.searchDebounceTimer) {
          clearTimeout(state.searchDebounceTimer);
          state.searchDebounceTimer = null;
        }
        applyParsedSearch(searchInput.value, false);
      }
      if (!activateHighlightedRowFromKeyboard() && !state.isDesktop) {
        searchInput.blur();
      }
    }
  });

  clearSearchBtn.addEventListener('click', () => {
    clearSearchState();
    renderTable();
    searchInput.focus();
  });

  document.getElementById('btn-text-search').addEventListener('click', () => {
    if (state.searchDebounceTimer) {
      clearTimeout(state.searchDebounceTimer);
      state.searchDebounceTimer = null;
    }
    applyParsedSearch(searchInput.value, false);
    if (!state.isDesktop) searchInput.blur();
  });

  // --- Motor de Voz IA único (Dock principal + Panel/Sheet) ---
  bindIAButtonEvents(document.getElementById('btn-voice-ia'));
  bindIAButtonEvents(document.getElementById('btn-panel-ia'));

  // --- Clic directo para editar / corregir en Historial de tomas (panel y modal respaldo) ---
  document.getElementById('pinned-log-list').addEventListener('click', handleHistoryRowClick);
  document.getElementById('modal-log-body').addEventListener('click', handleHistoryRowClick);

  // --- Delegación en tabla compacta ---
  document.getElementById('view-conteo').addEventListener('click', (e) => {
    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;

    const action = actionEl.getAttribute('data-action');
    const code = actionEl.getAttribute('data-code');
    const rowEl = actionEl.closest('[data-row-idx]');

    if (action === 'take-photo' && code) {
      e.stopPropagation();
      triggerCamera({ mode: 'catalog', codigo: code, reemplazar: false });
      return;
    }
    if (action === 'view-photo' && code) {
      e.stopPropagation();
      openPhotoViewerModal(code);
      return;
    }
    if (action === 'suggest-price' && code) {
      e.stopPropagation();
      openSuggestPriceModal(code);
      return;
    }
    if (action === 'open-log' && code) {
      e.stopPropagation();
      if (rowEl) state.activeSearchIndex = Number(rowEl.getAttribute('data-row-idx'));
      const item = state.catalogoMap.get(code);
      if (item) {
        const vp = state.voicePending;
        pinProduct(item, {
          ronda: 1,
          initialQty: vp ? vp.quantity : null,
          initialFormula: vp ? vp.calculo : '',
          initialCondicion: vp ? vp.condicion : 'BUENO',
          audioTexto: vp ? vp.audioTexto : '',
          scrollHistory: !state.isDesktop
        });
      }
      return;
    }
    if (action === 'quick-save-voice' && code) {
      e.stopPropagation();
      const item = state.catalogoMap.get(code);
      const vp = state.voicePending;
      if (item && vp && vp.quantity !== null) {
        saveCountOptimistic({
          item,
          cantidad: vp.quantity,
          condicion: vp.condicion || 'BUENO',
          ronda: 1,
          formula: vp.calculo || '',
          audioTexto: vp.audioTexto || ''
        });
      }
      return;
    }
    if (action === 'select-row' && code) {
      if (rowEl) state.activeSearchIndex = Number(rowEl.getAttribute('data-row-idx'));
      const item = state.catalogoMap.get(code);
      if (item) {
        const vp = state.voicePending;
        pinProduct(item, {
          ronda: 1,
          initialQty: vp ? vp.quantity : null,
          initialFormula: vp ? vp.calculo : '',
          initialCondicion: vp ? vp.condicion : 'BUENO',
          audioTexto: vp ? vp.audioTexto : ''
        });
      }
      return;
    }
    if (action === 'toggle-only-this-device') {
      e.stopPropagation();
      state.filterOnlyThisDevice = !state.filterOnlyThisDevice;
      state.resultLimit = getBatchStepForCurrentView();
      state.pendingKbReset = true;
      renderTable();
      return;
    }
    if (action === 'toggle-only-crit') {
      e.stopPropagation();
      state.filterOnlyCrit = !state.filterOnlyCrit;
      state.resultLimit = getBatchStepForCurrentView();
      state.pendingKbReset = true;
      renderTable();
      return;
    }
    if (action === 'toggle-only-noprice') {
      e.stopPropagation();
      state.filterOnlyNoPrice = !state.filterOnlyNoPrice;
      state.resultLimit = getBatchStepForCurrentView();
      state.pendingKbReset = true;
      renderTable();
      return;
    }
    if (action === 'show-more') {
      state.resultLimit += getBatchStepForCurrentView();
      renderTable({ preserveScroll: true });
      return;
    }
    if (action === 'expand-maestro') {
      state.includeAllMaestro = true;
      state.resultLimit = getBatchStepForCurrentView();
      state.pendingKbReset = true;
      renderTable();
      return;
    }
    if (action === 'collapse-maestro') {
      state.includeAllMaestro = false;
      state.resultLimit = getBatchStepForCurrentView();
      state.pendingKbReset = true;
      renderTable();
      return;
    }
    if (action === 'open-sin-codigo') {
      openSinCodigoModal(state.searchQuery || '', state.voicePending ? String(state.voicePending.quantity) : '');
      return;
    }
    if (action === 'toggle-recent-this-device') {
      e.stopPropagation();
      state.recentOnlyThisDevice = !state.recentOnlyThisDevice;
      renderTable({ preserveScroll: true });
      return;
    }
    if (action === 'toggle-recent-box') {
      state.recentCollapsed = !state.recentCollapsed;
      renderTable({ preserveScroll: true });
      return;
    }
    if (action === 'discard-blocked-tx') {
      e.stopPropagation();
      const txId = actionEl.getAttribute('data-tx-id');
      if (txId) promptDiscardQueueTx(txId);
      return;
    }
    if (action === 'view-recent-photo' && code) {
      e.stopPropagation();
      if (!actionEl.classList.contains('is-placeholder')) {
        openPhotoViewerModal(code);
      }
      return;
    }
    if (action === 'annul-recent') {
      e.stopPropagation();
      const recentKey = actionEl.getAttribute('data-recent-key');
      handleAnnulRecentAction(recentKey);
      return;
    }
    if (action === 'correct-recent') {
      e.stopPropagation();
      const recentKey = actionEl.getAttribute('data-recent-key');
      handleCorrectRecentAction(recentKey);
      return;
    }
    if (action === 'select-recent' && code) {
      const item = state.catalogoMap.get(code) || {
        c: code, d: '(Artículo ' + code + ')', m: '', f: '', u: 'UND', dec: 0, a: 1, ft: 0, uf: '', st: 1
      };
      pinProduct(item, { ronda: 1 });
    }
  });

  // --- Selector de vista en escritorio (☰ Lista | 2 | 3 | 4 | 6 | 8) ---
  const deskViewSwitch = document.getElementById('desk-view-switch');
  if (deskViewSwitch) {
    deskViewSwitch.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-view-mode]');
      if (!btn) return;
      const nextMode = btn.getAttribute('data-view-mode');
      if (!['list', 'grid2', 'grid3', 'grid4', 'grid6', 'grid8'].includes(nextMode)) return;
      state.catalogViewMode = nextMode;
      try { localStorage.setItem(STORAGE_KEYS.CATALOG_VIEW_MODE, nextMode); } catch (_) { }
      updateCatalogViewToggleDOM();
      if (state.activeTab === 'conteo') renderTable();
    });
  }

  // --- Selector de vista en celular (< 900px: ☰ Tarjeta | ▦ 2 | ▣ Ficha) ---
  const mobViewSwitch = document.getElementById('mobile-view-switch');
  if (mobViewSwitch) {
    mobViewSwitch.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mob-view]');
      if (!btn) return;
      const nextMob = btn.getAttribute('data-mob-view');
      if (!['tarjeta', 'grid2', 'ficha'].includes(nextMob)) return;
      state.mobileViewMode = nextMob;
      try { localStorage.setItem(STORAGE_KEYS.MOBILE_VIEW_MODE, nextMob); } catch (_) { }
      updateCatalogViewToggleDOM();
      if (state.activeTab === 'conteo') renderTable();
    });
  }

  // --- Reconteo ---
  document.getElementById('view-reconteo').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-reconteo-code]');
    if (!btn) return;
    const code = btn.getAttribute('data-reconteo-code');
    const entry = state.colaReconteo.find((r) => r.codigo === code);
    const item = state.catalogoMap.get(code) || {
      c: code, d: '(Artículo ' + code + ')', m: '', f: '', u: 'UND', dec: 0, a: 1, ft: 0, uf: '', st: 1
    };
    pinProduct(item, { ronda: 2, ubicacionesRonda1: entry ? entry.ubicaciones_ronda1 : [] });
  });

  // --- Panel Derecho (PC) / Bottom Sheet deslizable (Celular) ---
  document.getElementById('btn-unpin').addEventListener('click', () => unpinProduct({ returnFocusSearch: true }));
  document.getElementById('sheet-backdrop').addEventListener('click', () => unpinProduct({ returnFocusSearch: false }));
  document.getElementById('btn-confirmar-cero').addEventListener('click', () => savePinnedProduct(true));

  // Gesto swipe-down para deslizar y cerrar el Bottom Sheet en móvil (< 900px)
  const sheetGrabber = document.getElementById('sheet-grabber');
  let sheetTouchStartY = null;
  sheetGrabber.addEventListener('touchstart', (e) => {
    if (state.isDesktop || !e.touches || !e.touches[0]) return;
    sheetTouchStartY = e.touches[0].clientY;
  }, { passive: true });
  sheetGrabber.addEventListener('touchend', (e) => {
    if (sheetTouchStartY === null || state.isDesktop) return;
    const endY = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientY : sheetTouchStartY;
    if (endY - sheetTouchStartY > 55) {
      unpinProduct();
    }
    sheetTouchStartY = null;
  }, { passive: true });

  // Entrada física / nativa de cantidad (#pinned-qty-input)
  const qtyInput = document.getElementById('pinned-qty-input');

  qtyInput.addEventListener('keydown', (e) => {
    if (!state.pinned) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      savePinnedProduct(false);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      unpinProduct({ returnFocusSearch: true });
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    // ArrowUp / ArrowDown se dejan propagar al listener global de PC para navegar filas tipo Excel;
    // ArrowLeft / ArrowRight quedan libres para mover el cursor dentro de fórmulas (ej. 5*12+4).
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') return;

    const navKeys = ['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'];
    if (navKeys.includes(e.key)) return;

    if (e.key === '.' || e.key === ',') {
      if (state.pinned.item.dec === 0) {
        e.preventDefault();
        playBeep('error');
        showToast(`La unidad ${state.pinned.item.u} solo admite enteros.`);
        return;
      }
      if (e.key === ',') {
        e.preventDefault();
        const start = qtyInput.selectionStart || qtyInput.value.length;
        const end = qtyInput.selectionEnd || qtyInput.value.length;
        qtyInput.value = qtyInput.value.slice(0, start) + '.' + qtyInput.value.slice(end);
        qtyInput.setSelectionRange(start + 1, start + 1);
        state.pinned.expr = qtyInput.value;
        updatePinnedLiveTotalsUI();
      }
      return;
    }

    if (!/^[0-9+\-*×()]$/.test(e.key)) {
      e.preventDefault();
    }
  });

  qtyInput.addEventListener('input', () => {
    if (!state.pinned) return;
    let cleaned = qtyInput.value.replace(/,/g, '.').replace(/×/g, '*');
    if (state.pinned.item.dec === 0 && cleaned.includes('.')) {
      cleaned = cleaned.replace(/\./g, '');
      playBeep('error');
      showToast(`La unidad ${state.pinned.item.u} solo admite enteros.`);
    }
    cleaned = cleaned.replace(/[^0-9.+\-*()]/g, '');
    if (cleaned !== qtyInput.value) {
      qtyInput.value = cleaned;
    }
    state.pinned.expr = cleaned;
    updatePinnedLiveTotalsUI();
  });

  const ensureQtyKeypadMode = () => {
    if (!state.pinned || state.isDesktop) return;
    if (state.pinned.precioOpen) {
      state.pinned.precioOpen = false;
      state.pinned.precioError = '';
      state.pinned.precioJustSaved = false;
      state.pinned.precioConfirmExtreme = null;
      syncPinnedPrecioUI(false);
    }
    state.keypadMode = 'qty';
    if (!state.useNativeKeyboard && !state.keypadOpen) {
      state.keypadOpen = true;
    }
    syncKeypadAndInputMode({ focusOnSelect: false });
  };
  qtyInput.addEventListener('pointerdown', ensureQtyKeypadMode);
  qtyInput.addEventListener('focus', ensureQtyKeypadMode);
  qtyInput.addEventListener('click', ensureQtyKeypadMode);

  const pinnedThumbBtn = document.getElementById('btn-pinned-thumb');
  const pinnedThumbImg = document.getElementById('pinned-thumb-img');
  if (pinnedThumbBtn && pinnedThumbImg) {
    pinnedThumbImg.addEventListener('load', () => {
      pinnedThumbImg.classList.add('is-loaded');
    });
    pinnedThumbImg.addEventListener('error', () => {
      const failedKey = pinnedThumbImg.getAttribute('data-src-key') || '';
      if (failedKey) pinnedThumbImg.setAttribute('data-failed-src', failedKey);
      pinnedThumbImg.classList.remove('is-loaded');
      pinnedThumbImg.classList.add('hidden');
      pinnedThumbImg.removeAttribute('src');
      const thumbEmpty = document.getElementById('pinned-thumb-empty');
      const thumbBadge = document.getElementById('pinned-thumb-badge');
      pinnedThumbBtn.classList.add('detail-thumb-btn--empty');
      if (thumbEmpty) thumbEmpty.classList.remove('hidden');
      if (thumbBadge) thumbBadge.classList.add('hidden');
      pinnedThumbBtn.title = 'Tomar o agregar foto';
      pinnedThumbBtn.setAttribute('aria-label', 'Tomar o agregar foto del producto');
    });
    pinnedThumbBtn.addEventListener('click', () => {
      if (!state.pinned) return;
      const item = state.pinned.item;
      const hasValidThumb = item.ft === 1 && item.uf && !pinnedThumbImg.classList.contains('hidden');
      if (hasValidThumb || (item.ft === 1 && item.uf)) openPhotoViewerModal(item.c);
      else triggerCamera({ mode: 'catalog', codigo: item.c, reemplazar: false });
    });
  }

  document.getElementById('pinned-condiciones').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cond]');
    if (!btn || !state.pinned) return;
    state.pinned.condicion = btn.getAttribute('data-cond');
    vibrate(15);
    renderPinnedPanel();
  });

  document.getElementById('pinned-zonas-chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-zona-chip]');
    if (!btn) return;
    setOrAddZona(btn.getAttribute('data-zona-chip'));
    vibrate(12);
  });

  document.getElementById('btn-add-zona').addEventListener('click', () => {
    document.getElementById('input-nueva-zona').value = '';
    openModal('modal-zona');
    setTimeout(() => document.getElementById('input-nueva-zona').focus(), 40);
  });

  document.getElementById('input-nueva-zona').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('btn-save-zona').click();
    }
  });

  document.getElementById('btn-save-zona').addEventListener('click', () => {
    const val = document.getElementById('input-nueva-zona').value.trim();
    if (!val) return;
    setOrAddZona(val);
    closeModal('modal-zona');
  });

  // --- Botón discreto Nota / Observación opcional (colapsable 1 línea + punto indicador) ---
  const btnPanelNota = document.getElementById('btn-panel-nota');
  const pinnedNotaInput = document.getElementById('pinned-nota-input');

  btnPanelNota.addEventListener('click', () => {
    if (!state.pinned) return;
    state.pinned.notaOpen = !state.pinned.notaOpen;
    syncPinnedNotaUI(state.pinned.notaOpen);
    if (!state.pinned.notaOpen) {
      if (state.isDesktop) focusPinnedQtyInputOnDesktop();
      else pinnedNotaInput.blur();
    }
  });

  pinnedNotaInput.addEventListener('input', () => {
    if (!state.pinned) return;
    state.pinned.nota = pinnedNotaInput.value;
    syncPinnedNotaUI(false);
  });

  pinnedNotaInput.addEventListener('keydown', (e) => {
    if (!state.pinned) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      state.pinned.notaOpen = false;
      syncPinnedNotaUI(false);
      if (state.isDesktop) focusPinnedQtyInputOnDesktop();
      else pinnedNotaInput.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      state.pinned.notaOpen = false;
      syncPinnedNotaUI(false);
      if (state.isDesktop) focusPinnedQtyInputOnDesktop();
      else pinnedNotaInput.blur();
    }
  });

  // --- Botón discreto S/ Precio por Tienda (colapsable 1 línea + Guardar S/ independiente de conteo) ---
  const btnPanelPrecio = document.getElementById('btn-panel-precio');
  const headerPriceBadge = document.getElementById('pinned-header-price-badge');
  const pinnedPrecioInput = document.getElementById('pinned-precio-input');
  const pinnedPrecioSupSwitch = document.getElementById('pinned-precio-sup-switch');
  const btnSaveInlinePrecio = document.getElementById('btn-save-inline-precio');

  const toggleInlinePriceBox = () => {
    if (!state.pinned || !canUserEditStorePrice()) return;
    if (state.priceConfirmCloseTimer) {
      clearTimeout(state.priceConfirmCloseTimer);
      state.priceConfirmCloseTimer = null;
    }
    state.pinned.precioOpen = !state.pinned.precioOpen;
    state.pinned.precioError = '';
    state.pinned.precioJustSaved = false;
    state.pinned.precioConfirmExtreme = null;
    if (state.pinned.precioOpen && !state.pinned.precioDirty) {
      const targetStore = state.pinned.precioAlmacen || getDefaultPriceStoreForSession();
      const curPrice = getItemStorePrice(state.pinned.item, targetStore);
      state.pinned.precioDraft = curPrice !== null && curPrice > 0 ? curPrice.toFixed(2) : '';
    }
    if (state.pinned.precioOpen) {
      state.keypadMode = 'price';
      if (!state.isDesktop && !state.useNativeKeyboard) {
        state.keypadOpen = true;
      }
    } else {
      state.keypadMode = 'qty';
    }
    syncPinnedPrecioUI(state.pinned.precioOpen);
    syncKeypadAndInputMode({ focusOnSelect: false });
    if (!state.pinned.precioOpen) {
      if (state.isDesktop) focusPinnedQtyInputOnDesktop();
      else pinnedPrecioInput.blur();
    }
  };

  const ensurePriceKeypadMode = () => {
    if (!state.pinned || state.isDesktop || !canUserEditStorePrice()) return;
    state.pinned.precioOpen = true;
    state.keypadMode = 'price';
    if (!state.useNativeKeyboard && !state.keypadOpen) {
      state.keypadOpen = true;
    }
    syncPinnedPrecioUI(false);
    syncKeypadAndInputMode({ focusOnSelect: false });
  };
  pinnedPrecioInput.addEventListener('pointerdown', ensurePriceKeypadMode);
  pinnedPrecioInput.addEventListener('focus', ensurePriceKeypadMode);
  pinnedPrecioInput.addEventListener('click', ensurePriceKeypadMode);

  btnPanelPrecio.addEventListener('click', toggleInlinePriceBox);
  if (headerPriceBadge) {
    headerPriceBadge.addEventListener('click', () => {
      if (!state.pinned || !canUserEditStorePrice()) return;
      if (!state.pinned.precioOpen) toggleInlinePriceBox();
      else syncPinnedPrecioUI(true);
    });
  }

  pinnedPrecioSupSwitch.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-price-store]');
    if (!chip || !state.pinned || !state.session || state.session.rol !== 'SUPERVISOR') return;
    const nextStore = chip.getAttribute('data-price-store');
    if (!nextStore || nextStore === state.pinned.precioAlmacen) return;
    if (state.priceConfirmCloseTimer) {
      clearTimeout(state.priceConfirmCloseTimer);
      state.priceConfirmCloseTimer = null;
    }
    state.pinned.precioAlmacen = nextStore;
    state.lastSupervisorPriceStore = nextStore;
    const curPrice = getItemStorePrice(state.pinned.item, nextStore);
    state.pinned.precioDraft = curPrice !== null && curPrice > 0 ? curPrice.toFixed(2) : '';
    state.pinned.precioDirty = false;
    state.pinned.precioError = '';
    state.pinned.precioJustSaved = false;
    state.pinned.precioConfirmExtreme = null;
    vibrate(12);
    syncPinnedPrecioUI(true);
  });

  pinnedPrecioInput.addEventListener('input', () => {
    if (!state.pinned) return;
    if (state.priceConfirmCloseTimer) {
      clearTimeout(state.priceConfirmCloseTimer);
      state.priceConfirmCloseTimer = null;
    }
    let cleaned = pinnedPrecioInput.value.replace(/,/g, '.').replace(/[^0-9.]/g, '');
    const firstDot = cleaned.indexOf('.');
    if (firstDot !== -1) {
      const intPart = cleaned.slice(0, firstDot);
      const decPart = cleaned.slice(firstDot + 1).replace(/\./g, '').slice(0, 2);
      cleaned = intPart + '.' + decPart;
    }
    if (cleaned !== pinnedPrecioInput.value) {
      pinnedPrecioInput.value = cleaned;
    }
    state.pinned.precioDraft = cleaned;
    state.pinned.precioDirty = true;
    state.pinned.precioError = '';
    state.pinned.precioJustSaved = false;
    state.pinned.precioConfirmExtreme = null;
    syncPinnedPrecioUI(false);
  });

  pinnedPrecioInput.addEventListener('keydown', (e) => {
    if (!state.pinned) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      submitInlineStorePrice();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (state.priceConfirmCloseTimer) {
        clearTimeout(state.priceConfirmCloseTimer);
        state.priceConfirmCloseTimer = null;
      }
      state.pinned.precioOpen = false;
      state.pinned.precioError = '';
      state.pinned.precioJustSaved = false;
      state.pinned.precioConfirmExtreme = null;
      state.keypadMode = 'qty';
      syncPinnedPrecioUI(false);
      syncKeypadAndInputMode({ focusOnSelect: false });
      if (state.isDesktop) focusPinnedQtyInputOnDesktop();
      else pinnedPrecioInput.blur();
    }
  });

  btnSaveInlinePrecio.addEventListener('click', () => submitInlineStorePrice());

  const btnCloseInlinePrecio = document.getElementById('btn-close-inline-precio');
  if (btnCloseInlinePrecio) {
    btnCloseInlinePrecio.addEventListener('click', () => {
      if (!state.pinned) return;
      if (state.priceConfirmCloseTimer) {
        clearTimeout(state.priceConfirmCloseTimer);
        state.priceConfirmCloseTimer = null;
      }
      state.pinned.precioOpen = false;
      state.pinned.precioError = '';
      state.pinned.precioJustSaved = false;
      state.pinned.precioConfirmExtreme = null;
      state.keypadMode = 'qty';
      syncPinnedPrecioUI(false);
      syncKeypadAndInputMode({ focusOnSelect: false });
      if (state.isDesktop) focusPinnedQtyInputOnDesktop();
      else pinnedPrecioInput.blur();
    });
  }

  const btnPinnedPriceIA = document.getElementById('btn-pinned-price-ia');
  if (btnPinnedPriceIA) {
    btnPinnedPriceIA.addEventListener('click', () => {
      if (!state.isDesktop || !state.pinned || !canUserEditStorePrice()) return;
      state.pinned.precioOpen = !state.pinned.precioOpen;
      if (state.pinned.precioOpen && !state.pinned.precioDirty) {
        const targetStore = state.pinned.precioAlmacen || getDefaultPriceStoreForSession();
        const curPrice = getItemStorePrice(state.pinned.item, targetStore);
        state.pinned.precioDraft = curPrice !== null && curPrice > 0 ? curPrice.toFixed(2) : '';
      }
      syncPinnedPrecioUI(state.pinned.precioOpen);
    });
  }

  const pinnedAiScopeSwitch = document.getElementById('pinned-ai-scope-switch');
  if (pinnedAiScopeSwitch) {
    pinnedAiScopeSwitch.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-ai-scope]');
      if (!chip || !state.pinned) return;
      const nextScope = chip.getAttribute('data-ai-scope') === 'arequipa' ? 'arequipa' : 'peru';
      if (!state.pinned.priceIA) state.pinned.priceIA = createEmptyPriceIAState();
      if (state.pinned.priceIA.scope === nextScope) return;
      state.pinned.priceIA.scope = nextScope;
      state.lastPriceIAScope = nextScope;
      state.pinned.priceIA.data = null;
      state.pinned.priceIA.error = '';
      state.pinned.priceIA.errorCode = '';
      state.pinned.priceIA.selectedIdx = -1;
      syncPinnedPrecioUI(false);
    });
  }

  const btnBuscarPreciosIA = document.getElementById('btn-buscar-precios-ia');
  if (btnBuscarPreciosIA) {
    btnBuscarPreciosIA.addEventListener('click', () => {
      if (!state.isDesktop) return;
      fetchPreciosMercadoIA(false);
    });
  }

  const btnToggleRetailEdit = document.getElementById('btn-toggle-retail-edit');
  if (btnToggleRetailEdit) {
    btnToggleRetailEdit.addEventListener('click', () => {
      if (!state.isDesktop || !state.pinned) return;
      if (!state.pinned.priceIA) state.pinned.priceIA = createEmptyPriceIAState();
      state.pinned.priceIA.manualOpen = !state.pinned.priceIA.manualOpen;
      syncPinnedPrecioUI(false);
    });
  }

  const pinnedAiResults = document.getElementById('pinned-ai-results');
  if (pinnedAiResults) {
    pinnedAiResults.addEventListener('click', (e) => {
      if (!state.pinned) return;
      if (e.target.closest('a.precio-ai-ext-link, a.precio-ai-fallback-link')) return;

      const refreshBtn = e.target.closest('[data-ai-action="refresh"]');
      if (refreshBtn) {
        fetchPreciosMercadoIA(true);
        return;
      }

      const card = e.target.closest('[data-ai-option-idx]');
      if (card) {
        const idx = Number(card.getAttribute('data-ai-option-idx'));
        const pVal = Number(card.getAttribute('data-ai-price'));
        if (isFinite(pVal) && pVal > 0) {
          vibrate(15);
          selectPriceIAValue(pVal, idx);
        }
        return;
      }

      const pill = e.target.closest('[data-ai-pill]');
      if (pill) {
        const act = pill.getAttribute('data-ai-pill');
        const pIA = state.pinned.priceIA || createEmptyPriceIAState();
        const curDraft = parseDraftPriceValue(state.pinned.precioDraft);
        const curStore = state.pinned.precioAlmacen || getDefaultPriceStoreForSession();
        const curPrice = getItemStorePrice(state.pinned.item, curStore);
        const baseVal = (curDraft !== null && curDraft > 0)
          ? curDraft
          : (pIA.data && pIA.data.rango && pIA.data.rango.mediana
            ? Number(pIA.data.rango.mediana)
            : (curPrice !== null && curPrice > 0 ? curPrice : null));

        if (act === 'min' || act === 'mediana') {
          const val = Number(pill.getAttribute('data-ai-price'));
          if (isFinite(val) && val > 0) selectPriceIAValue(val, -1);
        } else if (act === 'minus5' && baseVal !== null) {
          selectPriceIAValue(Math.max(0.01, baseVal * 0.95), -1);
        } else if (act === 'round050' && baseVal !== null) {
          selectPriceIAValue(Math.max(0.5, Math.round(baseVal * 2) / 2), -1);
        } else if (act === 'step-minus' && baseVal !== null) {
          selectPriceIAValue(Math.max(0.01, baseVal - 0.5), -1);
        } else if (act === 'step-plus' && baseVal !== null) {
          selectPriceIAValue(baseVal + 0.5, -1);
        }
      }
    });
    pinnedAiResults.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('[data-ai-option-idx]');
      if (!card) return;
      e.preventDefault();
      const idx = Number(card.getAttribute('data-ai-option-idx'));
      const pVal = Number(card.getAttribute('data-ai-price'));
      if (isFinite(pVal) && pVal > 0) selectPriceIAValue(pVal, idx);
    });
  }

  const pinnedRetailQuery = document.getElementById('pinned-retail-query');
  const pinnedRetailChips = document.getElementById('pinned-retail-chips');
  const btnPinnedRetailCopy = document.getElementById('btn-pinned-retail-copy');
  if (pinnedRetailQuery && pinnedRetailChips) {
    pinnedRetailQuery.addEventListener('input', () => {
      if (!state.pinned) return;
      renderRetailSearchChips(pinnedRetailChips, pinnedRetailQuery.value, state.pinned.item, {
        includeMercadoLibre: true,
        includeAbrirFoto: true
      });
    });
    pinnedRetailQuery.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        pinnedRetailQuery.blur();
      }
    });
  }
  if (btnPinnedRetailCopy && pinnedRetailQuery) {
    btnPinnedRetailCopy.addEventListener('click', () => copyRetailSearchText(pinnedRetailQuery.value, btnPinnedRetailCopy));
  }

  const modalPrecioRetailQuery = document.getElementById('modal-precio-retail-query');
  const modalPrecioRetailChips = document.getElementById('modal-precio-retail-chips');
  const btnModalPrecioRetailCopy = document.getElementById('btn-modal-precio-retail-copy');
  if (modalPrecioRetailQuery && modalPrecioRetailChips) {
    modalPrecioRetailQuery.addEventListener('input', () => {
      const item = state.modalPrecioCodigo ? state.catalogoMap.get(state.modalPrecioCodigo) : null;
      renderRetailSearchChips(modalPrecioRetailChips, modalPrecioRetailQuery.value, item, {
        includeMercadoLibre: true,
        includeAbrirFoto: true
      });
    });
    modalPrecioRetailQuery.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        modalPrecioRetailQuery.blur();
      }
    });
  }
  if (btnModalPrecioRetailCopy && modalPrecioRetailQuery) {
    btnModalPrecioRetailCopy.addEventListener('click', () => copyRetailSearchText(modalPrecioRetailQuery.value, btnModalPrecioRetailCopy));
  }

  // --- Toggle Teclado Dual propio (inputmode="none") vs nativo (123 / ⌨) ---
  document.getElementById('btn-toggle-keypad').addEventListener('click', () => {
    if (!state.pinned) return;
    if (state.isDesktop) {
      state.keypadUserToggled = true;
      state.keypadOpen = !state.keypadOpen;
      syncKeypadAndInputMode({ focusAfterToggle: true });
    } else {
      state.useNativeKeyboard = !state.useNativeKeyboard;
      state.keypadOpen = !state.useNativeKeyboard;
      state.keypadUserToggled = true;
      syncKeypadAndInputMode({ focusAfterToggle: true });
    }
  });

  const btnKeypadCollapse = document.getElementById('btn-keypad-collapse');
  if (btnKeypadCollapse) {
    btnKeypadCollapse.addEventListener('click', () => {
      if (!state.pinned) return;
      state.keypadOpen = false;
      state.keypadUserToggled = true;
      syncKeypadAndInputMode({ focusOnSelect: false });
    });
  }

  const stripQtyEl = document.getElementById('keypad-mode-strip-qty');
  if (stripQtyEl) {
    stripQtyEl.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-qty-quick]');
      if (!chip) return;
      handleQuickQtyAdd(chip.getAttribute('data-qty-quick'));
    });
  }

  const stripPriceEl = document.getElementById('keypad-mode-strip-price');
  if (stripPriceEl) {
    stripPriceEl.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-price-delta]');
      if (!chip) return;
      handleQuickPriceDelta(chip.getAttribute('data-price-delta'));
    });
  }

  document.getElementById('numeric-keypad-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-num-key]');
    if (!btn || btn.disabled) return;
    handleKeypadPress(btn.getAttribute('data-num-key'));
  });

  const priceKeypadGrid = document.getElementById('price-keypad-grid');
  if (priceKeypadGrid) {
    priceKeypadGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-price-key]');
      if (!btn || btn.disabled) return;
      handlePriceKeypadPress(btn.getAttribute('data-price-key'));
    });
  }

  const btnPriceConfirm = document.getElementById('btn-price-keypad-confirm');
  if (btnPriceConfirm) {
    btnPriceConfirm.addEventListener('click', () => submitInlineStorePrice({ skipExtremeConfirm: true }));
  }
  const btnPriceCancel = document.getElementById('btn-price-keypad-cancel');
  if (btnPriceCancel) {
    btnPriceCancel.addEventListener('click', () => {
      if (!state.pinned) return;
      state.pinned.precioConfirmExtreme = null;
      syncPinnedPrecioUI(false);
    });
  }

  const btnSaveCountTop = document.getElementById('btn-save-count-top');
  if (btnSaveCountTop) {
    btnSaveCountTop.addEventListener('click', () => savePinnedProduct(false));
  }
  document.getElementById('btn-panel-save').addEventListener('click', () => savePinnedProduct(false));
  document.getElementById('btn-keypad-save').addEventListener('click', () => savePinnedProduct(false));

  const btnTypoCorregir = document.getElementById('btn-typo-corregir');
  const btnTypoGuardarIgual = document.getElementById('btn-typo-guardar-igual');
  if (btnTypoCorregir) {
    btnTypoCorregir.addEventListener('click', () => {
      state.pendingTypoConfirm = null;
      closeModal('modal-typo-confirm');
      const qtyEl = document.getElementById('pinned-qty-input');
      if (qtyEl && state.isDesktop) {
        requestAnimationFrame(() => {
          qtyEl.focus();
          try { qtyEl.setSelectionRange(0, qtyEl.value.length); } catch (_) { }
        });
      }
    });
  }
  if (btnTypoGuardarIgual) {
    btnTypoGuardarIgual.addEventListener('click', () => {
      closeModal('modal-typo-confirm');
      savePinnedProduct(false, { skipTypoConfirm: true });
    });
  }

  // --- Modal Log Producto ---
  document.getElementById('btn-modal-log-contar').addEventListener('click', () => {
    const code = state.modalLogCodigo;
    closeModal('modal-log-producto');
    const item = state.catalogoMap.get(code);
    if (item) pinProduct(item, { ronda: 1 });
  });

  // --- Cámara y otros Modales ---
  document.getElementById('camera-input').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleCameraFileSelected(file);
  });

  document.getElementById('btn-sincod-photo').addEventListener('click', () => triggerCamera({ mode: 'sincod' }));
  document.getElementById('btn-sincod-submit').addEventListener('click', submitSinCodigo);

  document.getElementById('btn-modal-foto-edit').addEventListener('click', startEditExistingPhoto);
  document.getElementById('btn-modal-foto-cancel-edit').addEventListener('click', cancelPhotoEditor);
  document.getElementById('btn-modal-foto-save-edit').addEventListener('click', savePhotoEditorChanges);
  document.getElementById('btn-foto-rot-left').addEventListener('click', () => rotatePhotoEditor(-90));
  document.getElementById('btn-foto-rot-right').addEventListener('click', () => rotatePhotoEditor(90));
  document.getElementById('btn-foto-rot-180').addEventListener('click', () => rotatePhotoEditor(180));
  document.getElementById('btn-foto-fit-toggle').addEventListener('click', togglePhotoEditorFit);
  document.getElementById('btn-modal-foto-replace').addEventListener('click', () => {
    const code = state.modalFotoCodigo;
    closeModal('modal-foto');
    if (code) triggerCamera({ mode: 'catalog', codigo: code, reemplazar: true });
  });

  document.getElementById('btn-save-precio').addEventListener('click', submitSuggestPrice);
  document.getElementById('corregir-modo-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-corregir-modo]');
    if (!btn) return;
    setCorregirModalMode(btn.getAttribute('data-corregir-modo'));
  });
  ['corregir-edit-conds', 'corregir-div-a-conds', 'corregir-div-b-conds'].forEach((gid) => {
    const el = document.getElementById(gid);
    if (!el) return;
    el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cond]');
      if (!btn) return;
      setCondChipGroupValue(gid, btn.getAttribute('data-cond'));
      if (gid !== 'corregir-edit-conds') updateDividirLivePreview();
    });
  });
  document.getElementById('corregir-edit-zona').addEventListener('change', (e) => {
    const row = document.getElementById('corregir-edit-zona-nueva-row');
    if (row) row.classList.toggle('hidden', e.target.value !== '__NUEVA__');
  });
  document.getElementById('corregir-div-b-cant').addEventListener('input', updateDividirLivePreview);
  document.getElementById('btn-confirm-corregir').addEventListener('click', confirmCorregirSheetEntry);
  document.getElementById('btn-confirm-dividir').addEventListener('click', confirmDividirToma);
  document.getElementById('btn-confirm-solo-anular').addEventListener('click', (e) => {
    if (!state.modalCorregirEntry) return;
    executeSoloAnularEntry(state.modalCorregirEntry, e.currentTarget);
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
  });

  // --- Conectividad Online / Offline y visibilidad ---
  window.addEventListener('online', async () => {
    state.isOnline = true;
    updateSyncStatusUI();
    await processTxQueue(false);
    await fetchResumenBloque(true);
  });

  window.addEventListener('offline', () => {
    state.isOnline = false;
    updateSyncStatusUI();
  });

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && state.session && navigator.onLine) {
      if (state.txQueue.length > 0) await processTxQueue(false);
      await fetchResumenBloque(true);
    }
  });
}

async function initApp() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => { });
  }

  state.deviceId = getOrCreateDeviceId();
  state.deviceAlias = localStorage.getItem(STORAGE_KEYS.DEVICE_ALIAS) || '';
  state.deviceInfo = await detectDeviceInfo();

  document.getElementById('login-device-id').textContent = state.deviceId;
  if (state.deviceAlias) {
    document.getElementById('login-device-alias').value = state.deviceAlias;
  }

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
    const savedZonas = JSON.parse(localStorage.getItem(STORAGE_KEYS.ZONAS) || 'null');
    if (Array.isArray(savedZonas) && savedZonas.length > 0) state.zonas = savedZonas;
  } catch (_) { }

  state.zonaActiva = localStorage.getItem(STORAGE_KEYS.ZONA_ACTIVA) || state.zonas[0];
  if (!state.zonas.includes(state.zonaActiva)) state.zonas.push(state.zonaActiva);
  state.familiaActiva = localStorage.getItem(STORAGE_KEYS.FAMILIA_ACTIVA) || 'TODAS';
  const savedViewMode = localStorage.getItem(STORAGE_KEYS.CATALOG_VIEW_MODE);
  state.catalogViewMode = ['list', 'grid2', 'grid3', 'grid4', 'grid6', 'grid8'].includes(savedViewMode) ? savedViewMode : 'list';
  const savedMobView = localStorage.getItem(STORAGE_KEYS.MOBILE_VIEW_MODE);
  state.mobileViewMode = ['tarjeta', 'grid2', 'ficha'].includes(savedMobView) ? savedMobView : 'tarjeta';

  loadTxQueue();
  await loadAuxOfflineQueues();
  bindEvents();

  const savedSessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
  const [cachedCatalog, cachedAcum] = await Promise.all([
    idbGet('catalogo_cache'),
    idbGet('acumulado_cache')
  ]);

  if (!navigator.onLine && savedSessionRaw && cachedCatalog) {
    document.getElementById('login-offline-hint').classList.remove('hidden');
  }

  if (savedSessionRaw && cachedCatalog && state.apiUrl) {
    try {
      const parsedSession = JSON.parse(savedSessionRaw);
      state.session = parsedSession;
      state.familias = cachedCatalog.familias || [];
      state.colaReconteo = cachedCatalog.cola_reconteo || [];
      state.acumuladoMap = resolveCachedAcumuladoMap(cachedAcum, cachedCatalog, parsedSession);
      state.ultimosBloque = resolveCachedUltimos(cachedAcum, parsedSession);
      indexCatalog(cachedCatalog.catalogo || []);
      enterMainApp();

      if (navigator.onLine) {
        await processTxQueue(false);
        await fetchResumenBloque(true);
      }
    } catch (_) {
      localStorage.removeItem(STORAGE_KEYS.SESSION);
    }
  }
}

document.addEventListener('DOMContentLoaded', initApp);
