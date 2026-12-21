/* ============================================================================
 * INVENTARIO IA — PWA RESPONSIVE DE ALTA DENSIDAD (v5)
 * Conectada a backend/Code.gs (Google Apps Script Web App)
 *
 * - POST con Content-Type: text/plain;charset=utf-8 y JSON.stringify(...)
 * - Offline-safe con styles.css puro (sin CDN externos)
 * - Responsive: Split-Screen 60/40 en PC (>= 900px) y Bottom Sheet en móvil (< 900px)
 * - Teclado diferenciado: físico auto-enfocado en PC / keypad 123 con inputmode="none" en móvil
 * - Voz híbrida: Web Speech API local (<0.2s) + respaldo IA Gemini (16kbps mono)
 * - Buscador ferretero estricto (AND -> N-1) + entrada "cantidad + producto" + debounce 90ms
 * - IndexedDB separado: catalogo_cache vs acumulado_cache (cero reescrituras de ~1,700 ítems)
 * - Idempotencia estricta por client_tx_id en inv_ia_tx_queue
 * ============================================================================ */

'use strict';

const CONFIG = {
  // URL vacía por defecto para repositorio público; se pide 1 vez y se guarda en localStorage
  API_URL: '',
  DEFAULT_ZONAS: ['Mostrador', 'Patio', 'Altillo', 'Exhibición'],
  PHOTO_MAX_SIDE: 1024,
  PHOTO_QUALITY: 0.72,
  TOAST_MS: 4000,
  RESUMEN_INTERVAL_MS: 60000,
  SEARCH_DEBOUNCE_MS: 90,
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
  TX_QUEUE: 'inv_ia_tx_queue'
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
  familias: [],
  colaReconteo: [],
  // Mapa confirmado por servidor (Sheet): { COD: { t: total, n: tomas, u: usuario, z: zona } }
  acumuladoMap: {},
  // Últimas 5 tomas activas del bloque/almacén devueltas por resumen_bloque
  ultimosBloque: [],
  recentCollapsed: false,

  zonas: [...CONFIG.DEFAULT_ZONAS],
  zonaActiva: CONFIG.DEFAULT_ZONAS[0],
  familiaActiva: 'TODAS',
  activeTab: 'conteo', // 'conteo' | 'reconteo'
  activeFilter: 'todos', // 'todos' | 'pendientes' | 'contados'

  // Estado de búsqueda y navegación por teclado en tabla principal
  searchRaw: '',
  searchQuery: '',
  searchExactCode: null,
  ignoreTypedQtyPrefix: false,
  includeAllMaestro: false,
  resultLimit: 10,
  searchDebounceTimer: null,
  lastSearchInputAt: 0,
  lastFilterCounts: { todos: 0, contados: 0, pendientes: 0 },
  activeSearchIndex: -1,
  pendingKbReset: false,
  lastRenderedResults: [],

  // Cantidad detectada por voz Todo-en-Uno o escrita como "15 fierro 1/2"
  voicePending: null, // { quantity, calculo, condicion, audioTexto, fromTypedSearch? }

  // Colas persistentes (txQueue en localStorage; fotos/sinCodigo en IndexedDB)
  txQueue: [],
  txFailed: false,
  lastTxError: '',
  offlineFotos: [],
  offlineSinCodigo: [],
  isSyncingTx: false,
  isOnline: navigator.onLine,

  // Responsive + Producto seleccionado (Panel derecho en PC / Bottom Sheet en celular)
  isDesktop: desktopMql.matches,
  keypadOpen: !desktopMql.matches,
  keypadUserToggled: false,
  pinned: null, // { item, ronda, ubicacionesRonda1, condicion, expr: '', decWarning: '', audioTexto: '', logData: null, logLoading: false }

  // Motor de voz híbrido
  speechSupported: Boolean(window.SpeechRecognition || window.webkitSpeechRecognition),
  speechRec: null,
  isListeningFast: false,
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
  modalPrecioCodigo: null,
  modalLogCodigo: null,
  modalCorregirEntry: null,
  toastTimer: null,
  lastSavedForUndo: null,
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
  } catch (_) {}
}

function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch (_) {}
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

const NUM_PALABRAS = {
  cero: 0, uno: 1, una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
  seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
  trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17,
  dieciocho: 18, diecinueve: 19, veinte: 20, veintiuno: 21, veintiun: 21,
  veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25,
  veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29,
  treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70,
  ochenta: 80, noventa: 90, cien: 100, ciento: 100, doscientos: 200,
  trescientos: 300, cuatrocientos: 400, quinientos: 500, seiscientos: 600,
  setecientos: 700, ochocientos: 800, novecientos: 900, mil: 1000
};

function reemplazarNumerosHablados(textoSinTildes) {
  const protectedMap = [];
  let s = textoSinTildes.replace(
    /\b(?:uno\s+y\s+medi[ao]|dos\s+y\s+medi[ao]|tres\s+cuartos?|un\s+cuarto|un\s+octavo|tres\s+octavos?|cinco\s+octavos?|siete\s+octavos?|medi[ao]\s+pulgada)\b/g,
    (m) => {
      const key = `__MED${protectedMap.length}__`;
      protectedMap.push(m);
      return key;
    }
  );

  const words = s.split(/\s+/).filter(Boolean);
  const out = [];
  let i = 0;

  while (i < words.length) {
    const w = words[i];
    if (NUM_PALABRAS[w] !== undefined) {
      if ((w === 'un' || w === 'una') && i > 0 && !['mas', 'menos', 'por', 'hay', 'son', 'tengo', 'quedan'].includes(words[i - 1])) {
        out.push(w);
        i++;
        continue;
      }
      let total = 0;
      let current = 0;
      let consumed = 0;
      while (i < words.length) {
        const cw = words[i];
        if (cw === 'y' && i + 1 < words.length && NUM_PALABRAS[words[i + 1]] !== undefined && NUM_PALABRAS[words[i + 1]] < 10) {
          i++;
          continue;
        }
        if (NUM_PALABRAS[cw] === undefined) break;
        const val = NUM_PALABRAS[cw];
        if (val === 1000) {
          total += (current || 1) * 1000;
          current = 0;
        } else {
          current += val;
        }
        consumed++;
        i++;
      }
      if (consumed > 0) {
        out.push(String(total + current));
        continue;
      }
    }
    out.push(w);
    i++;
  }

  let res = out.join(' ');
  protectedMap.forEach((orig, idx) => {
    res = res.replace(`__MED${idx}__`, orig);
  });
  return res;
}

/**
 * Parser local ultrarrápido (<0.2s) para Web Speech API.
 * REGLA CRÍTICA: Jamás toma fracciones o medidas (1/2, 3/4, 2x4, #16, 42.5kg) como cantidad.
 */
function parsearVozLocal(textoRaw, hayProductoFijado = false) {
  const original = String(textoRaw || '').trim();
  let s = original
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) {
    return { intencion: 'CONTAR_PRODUCTO', codigo_explicitado: null, cantidad: null, calculo: '', condicion: 'BUENO', zona: null, busqueda: '' };
  }

  if (/^(confirmar|guardar|listo|conforme|ok|grabar)$/.test(s)) {
    return { intencion: 'CONFIRMAR', codigo_explicitado: null, cantidad: null, calculo: '', condicion: 'BUENO', zona: null, busqueda: '' };
  }
  if (/^(borra|borrar|elimina|eliminar|anula|anular)\s+(el\s+)?(ultimo|anterior)$/.test(s)) {
    return { intencion: 'BORRAR_ULTIMO', codigo_explicitado: null, cantidad: null, calculo: '', condicion: 'BUENO', zona: null, busqueda: '' };
  }

  let zonaDetectada = null;
  const zMatch = s.match(/\b(?:en\s+(?:el\s+|la\s+)?|zona\s+)(patio|mostrador|altillo|exhibicion|almacen|fondo|mezanine)\b/);
  if (zMatch) {
    const zMap = {
      patio: 'Patio',
      mostrador: 'Mostrador',
      altillo: 'Altillo',
      exhibicion: 'Exhibición',
      almacen: 'Almacén',
      fondo: 'Fondo',
      mezanine: 'Mezanine'
    };
    zonaDetectada = zMap[zMatch[1]] || zMatch[1];
    s = s.replace(zMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  let condicion = 'BUENO';
  if (/\b(danado|fraguado|roto|malogrado|oxidado|abollado|quebrado)\b/.test(s)) {
    condicion = 'DAÑADO';
    s = s.replace(/\b(danado|fraguado|roto|malogrado|oxidado|abollado|quebrado)s?\b/g, ' ');
  } else if (/\b(retazo|corte|pedazo|sobrante)\b/.test(s)) {
    condicion = 'RETAZO';
    s = s.replace(/\b(retazo|corte|pedazo|sobrante)s?\b/g, ' ');
  } else if (/\b(custodia|vendido|separado|apartado)\b/.test(s)) {
    condicion = 'CUSTODIA';
    s = s.replace(/\b(custodia|vendido|separado|apartado)s?\b/g, ' ');
  }

  let codigoExp = null;
  const codMatch = s.match(/\bcodigo\s+([a-z0-9\-]+)\b/);
  if (codMatch) {
    codigoExp = codMatch[1].toUpperCase();
    s = s.replace(codMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  s = reemplazarNumerosHablados(s);

  const medidasProtegidas = [];
  const protect = (m) => {
    const key = `__M${medidasProtegidas.length}__`;
    medidasProtegidas.push(m);
    return key;
  };

  s = s
    .replace(/\b(?:uno\s+y\s+medi[ao]|dos\s+y\s+medi[ao]|tres\s+cuartos?|un\s+cuarto|un\s+octavo|tres\s+octavos?|cinco\s+octavos?|siete\s+octavos?|medi[ao])\b/g, protect)
    .replace(/\b\d+\s+\d+\/\d+(?:\s*(?:"|pulgadas?|pulg))?/g, protect)
    .replace(/\b\d+\/\d+(?:\s*(?:"|pulgadas?|pulg))?/g, protect)
    .replace(/\b\d+(?:\.\d+)?\s*(?:"|pulgadas?|pulg|mm|cm|kg|kilos?|mts?|metros?|w|watts?|v|voltios?|awg|litros?|gl|galones?)\b/g, protect)
    .replace(/(?:#|numero\s+|nro\.?\s+|num\.?\s+)\s*\d+\b/g, protect)
    .replace(/\b\d+(?:\.\d+)?\s*[x×]\s*\d+(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?)?\b/g, protect);

  let intencion = 'CONTAR_PRODUCTO';
  if (/^(?:mas|agrega|agregar|sumale|sumar)\b/.test(s)) {
    intencion = 'SUMAR';
    s = s.replace(/^(?:mas|agrega|agregar|sumale|sumar)\s*/, '');
  } else if (/^(?:menos|quita|quitar|restale|restar)\b/.test(s)) {
    intencion = 'RESTAR';
    s = s.replace(/^(?:menos|quita|quitar|restale|restar)\s*/, '');
  } else if (/^(?:solo\s+hay|en\s+realidad\s+son|corrige\s+a|reemplaza\s+por|no\s+son)\b/.test(s)) {
    intencion = 'REEMPLAZAR';
    s = s.replace(/^(?:solo\s+hay|en\s+realidad\s+son|corrige\s+a|reemplaza\s+por|no\s+son)\s*/, '');
  }

  const exprRegexStart = /^(\d+(?:\.\d+)?(?:\s*(?:por|filas?\s+de|paquetes?\s+de|cajas?\s+de|\*|mas|\+|menos|\-)\s*\d+(?:\.\d+)?)*)\b/;
  const exprRegexEnd = /\b(\d+(?:\.\d+)?(?:\s*(?:por|\*|mas|\+|menos|\-)\s*\d+(?:\.\d+)?)*)$/;

  let rawExpr = null;
  let rest = s;

  const mStart = s.match(exprRegexStart);
  if (mStart) {
    rawExpr = mStart[1];
    rest = s.slice(mStart[0].length).trim();
  } else {
    const mEnd = s.match(exprRegexEnd);
    if (mEnd) {
      rawExpr = mEnd[1];
      rest = s.slice(0, mEnd.index).trim();
    }
  }

  let cantidad = null;
  let calculo = '';

  if (rawExpr) {
    const arith = rawExpr
      .replace(/\b(?:filas?\s+de|paquetes?\s+de|cajas?\s+de|por)\b/g, '*')
      .replace(/\bmas\b/g, '+')
      .replace(/\bmenos\b/g, '-')
      .replace(/\s+/g, '');

    const val = evaluarExpresionSegura(arith);
    if (val !== null) {
      cantidad = val;
      if (/[*+\-]/.test(arith)) {
        calculo = arith;
      }
    }
  }

  if (cantidad !== null && rest) {
    const tailOp = rest.match(/\b(mas|menos)\s+(\d+(?:\.\d+)?)$/);
    if (tailOp) {
      const sign = tailOp[1] === 'mas' ? '+' : '-';
      const n2 = Number(tailOp[2]);
      const baseExpr = calculo || String(cantidad);
      const combined = baseExpr + sign + n2;
      const val2 = evaluarExpresionSegura(combined);
      if (val2 !== null) {
        cantidad = val2;
        calculo = combined;
        rest = rest.slice(0, tailOp.index).trim();
      }
    }
  }

  let busquedaRest = rest;
  medidasProtegidas.forEach((orig, idx) => {
    busquedaRest = busquedaRest.replace(`__M${idx}__`, orig);
  });

  busquedaRest = busquedaRest
    .replace(/^(?:unidades|unidad|piezas|pieza|bolsas|bolsa|rollos|rollo|cajas|caja|paquetes|paquete|hay|son|tengo)\s+(?:de\s+)?/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (hayProductoFijado && !busquedaRest && !codigoExp && cantidad !== null && intencion === 'CONTAR_PRODUCTO') {
    intencion = 'SUMAR';
  }

  return {
    intencion,
    codigo_explicitado: codigoExp,
    cantidad,
    calculo,
    condicion,
    zona: zonaDetectada,
    busqueda: busquedaRest
  };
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
    if (!byCode[cod]) {
      byCode[cod] = { t: qty, n: 1, hasError: Boolean(tx.lastError), lastError: tx.lastError || '', hasReconteo: tx.ronda >= 2, items: [tx] };
    } else {
      if (tx.ronda >= 2) {
        byCode[cod].t = qty;
        byCode[cod].n = 1;
        byCode[cod].hasReconteo = true;
      } else {
        byCode[cod].t = roundNum(byCode[cod].t + qty, 4);
        byCode[cod].n += 1;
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

  let todos = 0;
  let contados = 0;

  const directExact = exactCode
    ? state.catalogoMap.get(String(exactCode).replace(/\s+/g, '').trim())
    : null;

  const hasSearch = Boolean(query) && !directExact;
  const rawCleanCode = hasSearch ? query.replace(/\s+/g, '').toLowerCase() : '';
  const normQuery = hasSearch ? normalizarFerreteria(query) : '';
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

    // 1. Contadores del segmented control (solo confirmados por servidor)
    if (inLevel && inFam) {
      todos++;
      if (hasConfirmed) contados++;
    }

    if (directExact) continue;

    // 2. Filtro rápido Todos / Pendientes / Ya contados
    if (filterMode === 'contados' && !hasConfirmed) continue;
    if (filterMode === 'pendientes' && hasConfirmed) continue;

    // 3. Sin texto de búsqueda
    if (!hasSearch) {
      if (!inFam) continue;
      if (inLevel) plainList.push(it);
      else hiddenMaestro++;
      continue;
    }

    // 4. Con texto de búsqueda (usa _norm* pre-calculados)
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

  if (directExact) {
    return {
      results: [directExact],
      totalMatches: 1,
      hiddenMaestroCount: 0,
      isRelaxed: false,
      topExact: true,
      counts
    };
  }

  if (!hasSearch) {
    return {
      results: plainList.slice(0, state.resultLimit),
      totalMatches: plainList.length,
      hiddenMaestroCount: hiddenMaestro,
      isRelaxed: false,
      topExact: false,
      counts
    };
  }

  const useRelaxed = strictPool.length === 0 && relaxedPool.length > 0;
  const pool = useRelaxed ? relaxedPool : strictPool;

  pool.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.item.st !== a.item.st) return b.item.st - a.item.st;
    return a.item.c.localeCompare(b.item.c);
  });

  const topExact = pool.length > 0 && !useRelaxed && (pool[0].isExact || pool.length === 1);

  return {
    results: pool.slice(0, state.resultLimit).map((x) => x.item),
    totalMatches: pool.length,
    hiddenMaestroCount: hiddenStrict > 0 ? hiddenStrict : hiddenRelaxed,
    isRelaxed: useRelaxed,
    topExact,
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
  } catch (_) {}
  updateSyncStatusUI();
}

/**
 * Persiste únicamente el catálogo maestro (~1,700 ítems) cuando cambia en auth o al subir foto.
 */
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
    updatedAt: Date.now()
  });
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
    map[cod] = {
      t: roundNum(tVal, 4),
      n: Math.max(1, Math.round(nVal)),
      u: String(entry.u || '').trim(),
      z: zonaVal
    };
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
  if (!state.session || state.isSyncingTx) {
    updateSyncStatusUI();
    return;
  }
  if (!navigator.onLine) {
    if (manualRetry) showToast('Sin señal para sincronizar ahora.');
    updateSyncStatusUI();
    return;
  }

  state.txQueue = deduplicateTxQueue(state.txQueue);
  const totalPending = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;
  if (totalPending === 0) {
    state.txFailed = false;
    state.lastTxError = '';
    updateSyncStatusUI();
    return;
  }

  state.isSyncingTx = true;
  updateSyncStatusUI();

  let hadError = false;
  let errorMsg = '';
  let acumuladoChanged = false;
  let catalogPhotoChanged = false;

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
          fecha_hora: tx.fecha_hora || nowPeruString(),
          device_id: tx.device_id || state.deviceId,
          device_alias: tx.device_alias || state.deviceAlias || state.deviceId,
          device_info: tx.device_info || state.deviceInfo || ''
        };

        const res = await callGasApi('registrar_conteo', payloadTx);

        // Éxito confirmado (incluye { ok: true, duplicado_evitado: true }): remover por client_tx_id
        if (res && res.ok !== false) {
          state.txQueue = state.txQueue.filter((q) => String(q.client_tx_id || q.uuid) !== targetId);
          saveTxQueue();
          prependConfirmedUltimoLocal({
            uuid: String(res.uuid || payloadTx.uuid || '').trim(),
            client_tx_id: String(payloadTx.client_tx_id || payloadTx.uuid || '').trim(),
            fecha_hora: res.fecha_hora || payloadTx.fecha_hora,
            codigo: payloadTx.codigo,
            cantidad: payloadTx.cantidad,
            formula: payloadTx.formula || '',
            condicion: payloadTx.condicion || 'BUENO',
            zona: payloadTx.zona || '',
            usuario: state.session.usuario || '',
            device_alias: payloadTx.device_alias || '',
            device_id: payloadTx.device_id || ''
          });
          acumuladoChanged = true;
        }

        const totalSrv = res.total !== undefined ? Number(res.total) : Number(res.acumulado);
        const stillPendingForCode = state.txQueue.some((other) => other.codigo === tx.codigo);

        if (Number.isFinite(totalSrv)) {
          const prevServer = state.acumuladoMap[tx.codigo];
          const tomasSrv = Number(res.tomas);
          const tomasReal = (Number.isFinite(tomasSrv) && tomasSrv > 0)
            ? Math.round(tomasSrv)
            : (prevServer ? prevServer.n : 1);
          state.acumuladoMap[tx.codigo] = {
            t: roundNum(totalSrv, 4),
            n: tomasReal,
            u: state.session.usuario,
            z: payloadTx.zona || ''
          };
          acumuladoChanged = true;
        } else if (!stillPendingForCode) {
          await fetchResumenBloque(true);
        }

        if (state.pinned && state.pinned.item.c === tx.codigo) {
          renderPinnedHistory();
          fetchLogProducto(tx.codigo, 'pinned');
        }

        renderTable();
      } catch (err) {
        hadError = true;
        errorMsg = err && err.message ? err.message : String(err);
        tx.lastError = errorMsg;
        state.txFailed = true;
        state.lastTxError = errorMsg;
        saveTxQueue();
        if (state.pinned && state.pinned.item.c === tx.codigo) {
          renderPinnedHistory();
        }
        renderTable();
        break;
      }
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

    if (hadError && errorMsg) {
      showToast('⚠ Error al subir: ' + errorMsg);
    } else if (manualRetry) {
      showToast('✓ Cola sincronizada.');
    }
  } finally {
    state.isSyncingTx = false;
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
      if (Array.isArray(res.ultimos)) {
        state.ultimosBloque = res.ultimos;
      }
      await persistAcumuladoCache();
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
 * 7. HISTORIAL COLABORATIVO POR PRODUCTO (log_producto)
 * ============================================================================ */

async function fetchLogProducto(codigo, target = 'pinned') {
  if (!state.session || !codigo) return;

  if (target === 'modal') {
    const item = state.catalogoMap.get(codigo);
    state.modalLogCodigo = codigo;
    document.getElementById('modal-log-title').textContent = item ? `${item.c} · ${item.d}` : codigo;
    document.getElementById('modal-log-subtitle').textContent = 'Cargando tomas...';
    document.getElementById('modal-log-body').innerHTML = '<div class="history-empty">Consultando servidor...</div>';
    openModal('modal-log-producto');
  } else if (state.pinned && state.pinned.item.c === codigo) {
    state.pinned.logLoading = true;
    renderPinnedHistory();
  }

  if (!navigator.onLine) {
    if (target === 'pinned' && state.pinned && state.pinned.item.c === codigo) {
      state.pinned.logLoading = false;
      renderPinnedHistory();
    } else if (target === 'modal') {
      const local = state.acumuladoMap[codigo];
      document.getElementById('modal-log-subtitle').textContent = local
        ? `Confirmado local: ${formatQty(local.t)} (${local.n} ${local.n === 1 ? 'toma' : 'tomas'})`
        : 'Sin conexión';
      renderLogModalContent({ tomas: 0, total: 0, items: [] });
    }
    return;
  }

  try {
    const idBloque = state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '';
    const res = await callGasApi('log_producto', { codigo, id_bloque: idBloque });

    if (target === 'pinned') {
      if (!state.pinned || state.pinned.item.c !== codigo) return;
      state.pinned.logLoading = false;
      state.pinned.logData = res;
      renderPinnedHistory();
    } else if (target === 'modal') {
      if (state.modalLogCodigo !== codigo) return;
      renderLogModalContent(res);
    }
  } catch (err) {
    if (target === 'pinned' && state.pinned && state.pinned.item.c === codigo) {
      state.pinned.logLoading = false;
      renderPinnedHistory();
    } else if (target === 'modal') {
      document.getElementById('modal-log-subtitle').textContent = 'Error al consultar';
      document.getElementById('modal-log-body').innerHTML = `<div class="history-empty" style="color:var(--danger-text);">${escapeHtml(err.message)}</div>`;
    }
  }
}

/**
 * Fila compacta de 1 línea: HH:MM · Usuario [Alias] · Zona · Condición · +Cantidad (fórmula tenue / badge)
 */
function formatHistoryRowHtml(it, isPending = false) {
  const hora = formatHoraCorta(it.fecha_hora);
  const user = it.usuario || (state.session ? state.session.usuario : 'Op');
  const aliasPart = it.device_alias ? ` [${it.device_alias}]` : '';
  const zonaPart = it.zona || it.ubicacion || 'Sin zona';
  const condPart = (it.condicion || 'BUENO').toUpperCase();
  const calc = it.calculo || it.formula || '';
  const qtyNum = Number(it.cantidad) || 0;
  const qtySign = qtyNum >= 0 ? '+' : '';
  const rondaTag = Number(it.ronda) >= 2 ? '<span class="micro-tag micro-tag-err" style="margin-right:4px;">R2</span>' : '';

  if (isPending) {
    const hasErr = Boolean(it.lastError);
    const rowCls = hasErr ? 'history-row history-row--error' : 'history-row history-row--pending';
    const badgeCls = hasErr ? 'micro-tag micro-tag-err' : 'micro-tag micro-tag-pend';
    const badgeTxt = hasErr ? '⚠ Error' : '⏳ Pendiente';
    const qtyColor = hasErr ? 'var(--danger-text)' : 'var(--warn-text)';

    return `
      <div class="${rowCls}" title="${hasErr ? escapeHtml(it.lastError) : 'Pendiente de confirmar en servidor'}">
        <div class="history-row-main truncate">
          <span class="${badgeCls}" style="margin-right:4px;">${badgeTxt}</span>
          ${rondaTag}<strong>${escapeHtml(hora)}</strong> · ${escapeHtml(user + aliasPart)} · ${escapeHtml(zonaPart)} · ${escapeHtml(condPart)}
          ${hasErr ? `<span style="color:var(--danger-text);font-weight:700;"> (${escapeHtml(it.lastError)})</span>` : ''}
        </div>
        <div class="history-row-qty" style="color:${qtyColor};">
          ${escapeHtml(qtySign + formatQty(qtyNum))}${calc ? `<span class="history-formula">(${escapeHtml(calc)})</span>` : ''}
        </div>
      </div>`;
  }

  return `
    <div class="history-row">
      <div class="history-row-main truncate">
        ${rondaTag}<strong style="color:var(--text-primary);">${escapeHtml(hora)}</strong> · <span style="color:var(--text-primary);font-weight:650;">${escapeHtml(user + aliasPart)}</span> · ${escapeHtml(zonaPart)} · ${escapeHtml(condPart)}
      </div>
      <div class="history-row-qty">
        ${escapeHtml(qtySign + formatQty(qtyNum))}${calc ? `<span class="history-formula">(${escapeHtml(calc)})</span>` : ''}
      </div>
    </div>`;
}

function renderPinnedHistory() {
  const summaryEl = document.getElementById('pinned-log-summary');
  const listEl = document.getElementById('pinned-log-list');
  if (!summaryEl || !listEl || !state.pinned) return;

  const codigo = state.pinned.item.c;
  const pendingForCode = getPendingByCode()[codigo] || null;
  const log = state.pinned.logData;
  const serverEntry = state.acumuladoMap[codigo];

  let pendingRowsHtml = '';
  if (pendingForCode && pendingForCode.items.length > 0) {
    const reversedPending = [...pendingForCode.items].reverse();
    pendingRowsHtml = reversedPending.map((tx) => formatHistoryRowHtml(tx, true)).join('');
  }

  const confirmedRowsHtml = (log && Array.isArray(log.items) && log.items.length > 0)
    ? log.items.map((it) => formatHistoryRowHtml(it, false)).join('')
    : '';

  // Resumen superior del historial (sin mezclar confirmados con en cola)
  const parts = [];
  if (log && log.tomas > 0) {
    parts.push(`Confirmado: ${formatQty(log.total)} (${log.tomas === 1 ? '1 toma' : log.tomas + ' tomas'})`);
  } else if (serverEntry && serverEntry.n > 0) {
    parts.push(`Confirmado: ${formatQty(serverEntry.t)} (${serverEntry.n === 1 ? '1 toma' : serverEntry.n + ' tomas'})`);
  }
  if (pendingForCode) {
    parts.push(`⏳ +${formatQty(pendingForCode.t)} en cola`);
  }

  if (parts.length > 0) {
    summaryEl.textContent = parts.join(' · ');
  } else if (state.pinned.logLoading) {
    summaryEl.textContent = 'Consultando...';
  } else {
    summaryEl.textContent = 'Sin tomas previas';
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
  const sub = document.getElementById('modal-log-subtitle');
  const body = document.getElementById('modal-log-body');

  const pendingForCode = state.modalLogCodigo ? (getPendingByCode()[state.modalLogCodigo] || null) : null;
  let pendingHtml = '';
  if (pendingForCode && pendingForCode.items.length > 0) {
    pendingHtml = [...pendingForCode.items].reverse().map((tx) => formatHistoryRowHtml(tx, true)).join('');
  }

  if (!res || res.tomas <= 0) {
    sub.textContent = pendingForCode
      ? `Sin confirmar en Sheet · ⏳ +${formatQty(pendingForCode.t)} en cola`
      : 'Aún sin tomas registradas en este bloque';
    body.innerHTML = pendingHtml || '<div class="history-empty">Sin registros activos para este código.</div>';
    return;
  }

  const labelTomas = res.tomas === 1 ? '1 toma' : `${res.tomas} tomas`;
  const pendSuffix = pendingForCode ? ` · ⏳ +${formatQty(pendingForCode.t)} en cola` : '';
  sub.textContent = `Confirmado: ${formatQty(res.total)} (${labelTomas})${pendSuffix}`;
  body.innerHTML = pendingHtml + (res.items || []).map((it) => formatHistoryRowHtml(it, false)).join('');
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
      bloque_activo: data.bloque_activo || null
    };
    localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(state.session));

    state.familias = Array.isArray(data.familias) ? data.familias : [];
    state.colaReconteo = Array.isArray(data.cola_reconteo) ? data.cola_reconteo : [];
    state.acumuladoMap = normalizeServerMap(data.acumulado_tienda || {});
    state.ultimosBloque = [];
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

function enterMainApp() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');

  renderHeader();
  renderFamiliasSelect();
  renderReconteoTabBadge();
  renderZonasChips();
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

  document.querySelectorAll('#filter-chips-bar .filter-chip').forEach((btn) => {
    const mode = btn.getAttribute('data-filter');
    btn.textContent = labels[mode] || mode;
    btn.classList.toggle('is-active', mode === state.activeFilter);
  });
  updateQueueInlineBadge();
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
 * deduplicados por client_tx_id / uuid, devolviendo los N más recientes.
 */
function getRecentInventoriedItems(limit = 3) {
  const combined = [];
  const seenKeys = new Set();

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
    if (!registerKeys(tx)) continue;
    combined.push({
      _key: String(tx.client_tx_id || tx.uuid || ('local_' + i)).trim(),
      _isPendingLocal: true,
      _hasError: Boolean(tx.lastError),
      _lastError: tx.lastError || '',
      uuid: String(tx.uuid || tx.client_tx_id || '').trim(),
      client_tx_id: String(tx.client_tx_id || tx.uuid || '').trim(),
      fecha_hora: tx.fecha_hora || '',
      codigo: String(tx.codigo).trim(),
      cantidad: Number(tx.cantidad) || 0,
      formula: tx.formula || tx.calculo || '',
      condicion: tx.condicion || 'BUENO',
      ronda: Number(tx.ronda) || 1,
      zona: tx.zona || tx.ubicacion || '',
      usuario: tx.usuario || (state.session ? state.session.usuario : ''),
      device_alias: tx.device_alias || state.deviceAlias || '',
      audio_texto: tx.audio_texto || ''
    });
    if (combined.length >= limit) return combined;
  }

  // 2. Últimos confirmados en el Sheet (resumen_bloque.ultimos)
  const serverList = Array.isArray(state.ultimosBloque) ? state.ultimosBloque : [];
  for (let j = 0; j < serverList.length; j++) {
    const u = serverList[j];
    if (!u || !u.codigo) continue;
    if (!registerKeys(u)) continue;
    combined.push({
      _key: String(u.client_tx_id || u.uuid || ('srv_' + j)).trim(),
      _isPendingLocal: false,
      _hasError: false,
      _lastError: '',
      uuid: String(u.uuid || '').trim(),
      client_tx_id: String(u.client_tx_id || '').trim(),
      fecha_hora: u.fecha_hora || '',
      codigo: String(u.codigo).trim(),
      cantidad: Number(u.cantidad) || 0,
      formula: u.formula || '',
      condicion: u.condicion || 'BUENO',
      ronda: 1,
      zona: u.zona || '',
      usuario: u.usuario || '',
      device_alias: u.device_alias || '',
      audio_texto: ''
    });
    if (combined.length >= limit) break;
  }

  return combined;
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
  const recent = getRecentInventoriedItems(3);
  if (recent.length === 0) return '';

  const collapsedCls = state.recentCollapsed ? ' is-collapsed' : '';
  const chev = state.recentCollapsed ? '▸' : '▾';
  let html = `
    <section class="recent-box${collapsedCls}" aria-label="Últimos inventariados">
      <button type="button" data-action="toggle-recent-box" class="recent-box-header no-select">
        <span class="recent-box-title">Últimos ${recent.length} inventariados</span>
        <span class="recent-box-chevron">${chev}</span>
      </button>`;

  if (!state.recentCollapsed) {
    html += '<div class="recent-list">';
    recent.forEach((entry) => {
      const catItem = state.catalogoMap.get(entry.codigo);
      const shortDesc = catItem ? shortenDesc(catItem.d, state.isDesktop ? 38 : 24) : 'Artículo';
      const hora = formatHoraCorta(entry.fecha_hora) || '--:--';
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

      const corregirBtn = canCorrect
        ? `<button type="button" data-action="correct-recent" data-recent-key="${escapeHtml(entry._key)}" class="recent-btn-corregir" title="Corregir esta toma">Corregir</button>`
        : '';

      html += `
        <div data-action="select-recent" data-code="${escapeHtml(entry.codigo)}" class="${rowCls}">
          <div class="recent-row-main truncate">
            ${statusPrefix}<strong class="tabular-nums" style="color:var(--text-primary);">${escapeHtml(hora)}</strong> · <span style="color:var(--text-primary);font-weight:650;">${escapeHtml(shortDesc)}</span> <span class="tabular-nums">(${escapeHtml(entry.codigo)})</span> · <span class="${qtyCls}">${escapeHtml(qtyTxt)}</span> · ${escapeHtml(zonaTxt)} · ${escapeHtml(userTxt)}
          </div>
          ${corregirBtn}
        </div>`;
    });
    html += '</div>';
  }

  html += '</section>';
  return html;
}

function focusSearchInputOnDesktop(selectAll = false) {
  if (!state.isDesktop) return;
  if (getOpenModalElement()) return;
  if (state.isListeningFast || state.isRecordingIA) return;
  requestAnimationFrame(() => {
    const searchEl = document.getElementById('search-input');
    if (!searchEl) return;
    searchEl.focus();
    if (selectAll && searchEl.value) {
      try { searchEl.setSelectionRange(0, searchEl.value.length); } catch (_) {}
    }
  });
}

function moveSearchKeyboardHighlight(delta) {
  const total = state.lastRenderedResults.length;
  if (total === 0) return;

  let nextIdx;
  if (state.activeSearchIndex < 0) {
    nextIdx = 0;
  } else {
    nextIdx = Math.max(0, Math.min(total - 1, state.activeSearchIndex + delta));
  }

  state.activeSearchIndex = nextIdx;
  const container = document.getElementById('view-conteo');
  if (!container) return;

  container.querySelectorAll('tr.erp-row.is-kb-active').forEach((tr) => tr.classList.remove('is-kb-active'));
  const targetRow = container.querySelector(`tr.erp-row[data-row-idx="${nextIdx}"]`);
  if (targetRow) {
    targetRow.classList.add('is-kb-active');
    targetRow.scrollIntoView({ block: 'nearest' });
  }
}

function renderTable() {
  const container = document.getElementById('view-conteo');
  if (!container || !state.session) return;

  const pendingByCode = getPendingByCode();
  const isSupervisor = state.session.rol === 'SUPERVISOR';
  const verStock = state.session.ver_stock === true;
  const res = queryCatalogView();

  state.lastRenderedResults = res.results;
  if (state.pendingKbReset) {
    state.activeSearchIndex = state.searchRaw.trim()
      ? (res.results.length > 0 ? 0 : -1)
      : -1;
    state.pendingKbReset = false;
  } else if (state.activeSearchIndex >= res.results.length) {
    state.activeSearchIndex = res.results.length - 1;
  }

  // Actualizar chips con los conteos calculados en la misma pasada
  updateFilterChipsDOM(res.counts);

  const vp = state.voicePending;
  const hasVoiceQty = Boolean(vp && vp.quantity !== null && !isNaN(Number(vp.quantity)));
  const qtyNum = hasVoiceQty ? roundNum(Number(vp.quantity), 4) : null;

  let html = '';

  const nivelLabel = state.includeAllMaestro ? 'Todo el Maestro' : 'Nivel 1';
  const relaxTag = res.isRelaxed ? ' · Parcial' : '';
  const queryTitle = state.searchQuery
    ? `"${state.searchQuery}" (${res.totalMatches})`
    : `${state.familiaActiva === 'TODAS' ? 'Catálogo' : state.familiaActiva} (${res.totalMatches})`;

  html += `
    <div class="results-meta-bar">
      <span class="results-title truncate">${escapeHtml(queryTitle)}</span>
      <span class="results-level-tag">${nivelLabel}${relaxTag}</span>
    </div>`;

  if (res.results.length === 0) {
    html += `
      <div class="empty-state-card">
        <p class="empty-state-title">Sin coincidencias en ${nivelLabel}</p>
        <p class="empty-state-sub">
          ${!state.includeAllMaestro ? 'Toca "Buscar en todo el Maestro" o cambia el filtro.' : 'Puedes registrarlo con "+ Sin código".'}
        </p>
      </div>`;
  } else {
    html += `
      <div class="catalog-card">
        <table class="erp-table">
          <thead>
            <tr>
              <th>Producto</th>
              ${verStock ? `<th class="${isSupervisor ? 'col-sist-sup' : 'col-sist'}">Sist.</th>` : ''}
              <th class="${hasVoiceQty ? 'col-cont-voice' : 'col-cont'}">Cont.</th>
            </tr>
          </thead>
          <tbody>`;

    res.results.forEach((item, idx) => {
      const acum = state.acumuladoMap[item.c];
      const hasConfirmed = Boolean(acum && Number(acum.n) > 0);
      const pend = pendingByCode[item.c] || null;
      const isExactRow = idx === 0 && res.topExact;
      const isPinnedRow = Boolean(state.pinned && state.pinned.item.c === item.c);

      let rowCls = 'erp-row';
      if (isPinnedRow) rowCls += ' row-selected';
      else if (isExactRow) rowCls += ' row-top-exact';
      else if (pend) rowCls += ' row-pending';
      else if (item.st === 0) rowCls += ' row-maestro-only';
      if (idx === state.activeSearchIndex) rowCls += ' is-kb-active';

      const microParts = [item.c, item.m, item.u].filter(Boolean).join(' · ');
      const sistText = verStock ? formatStockSistema(item, isSupervisor) : '';

      let contHtml = '';
      if (hasConfirmed && !pend) {
        const tomasSub = acum.n > 1 ? `<div class="cont-sub-tomas">${acum.n}t</div>` : '';
        contHtml = `<div class="cont-val-ok">${escapeHtml(formatQty(acum.t))}</div>${tomasSub}`;
      } else if (hasConfirmed && pend) {
        const pendIcon = pend.hasError ? '⚠' : '⏳';
        const errCls = pend.hasError ? ' cont-val-err' : '';
        const tomasLabel = acum.n > 1 ? `${acum.n}t ` : '';
        contHtml = `<div class="cont-val-ok">${escapeHtml(formatQty(acum.t))}</div><div class="cont-val-pend${errCls}" style="font-size:9.5px;">${tomasLabel}${pendIcon}+${escapeHtml(formatQty(pend.t))}</div>`;
      } else if (!hasConfirmed && pend) {
        const pendIcon = pend.hasError ? '⚠' : '⏳';
        const errCls = pend.hasError ? ' cont-val-err' : '';
        const pendTomas = pend.n > 1 ? `<div class="cont-val-pend${errCls}" style="font-size:9.5px;">${pend.n}p</div>` : '';
        contHtml = `<div class="cont-val-pend${errCls}">${pendIcon}${escapeHtml(formatQty(pend.t))}</div>${pendTomas}`;
      } else {
        contHtml = '<div class="cont-val-empty">—</div>';
      }

      const photoBtnHtml = item.ft === 1
        ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" title="Ver foto" class="row-photo-btn row-photo-btn--has">✓</button>`
        : `<button type="button" data-action="take-photo" data-code="${escapeHtml(item.c)}" title="Tomar foto" class="row-photo-btn row-photo-btn--empty">📷</button>`;

      const quickSaveHtml = hasVoiceQty
        ? `<button type="button" data-action="quick-save-voice" data-code="${escapeHtml(item.c)}" title="Guardar directo" class="quick-voice-save-btn">✓${escapeHtml(formatQty(qtyNum))}</button>`
        : '';

      const priceTagHtml = isSupervisor
        ? `<button type="button" data-action="suggest-price" data-code="${escapeHtml(item.c)}" class="micro-tag-price" title="Sugerir precio">S/</button>`
        : '';

      const statusMicroBadge = hasConfirmed
        ? '<span class="micro-tag micro-tag-ok">✓</span>'
        : (pend
          ? `<span class="micro-tag ${pend.hasError ? 'micro-tag-err' : 'micro-tag-pend'}">${pend.hasError ? '⚠' : '⏳'}</span>`
          : '');

      html += `
            <tr data-action="select-row" data-code="${escapeHtml(item.c)}" data-row-idx="${idx}" class="${rowCls}">
              <td>
                <div class="prod-desc line-clamp-2">
                  ${isExactRow ? '<span class="exact-star">★</span>' : ''}${escapeHtml(item.d)}
                </div>
                <div class="prod-meta">
                  ${statusMicroBadge}
                  <span class="truncate tabular-nums">${escapeHtml(microParts)}</span>
                  ${item.a === 0 ? '<span class="micro-tag micro-tag-inact">INACT</span>' : ''}
                  ${item.st === 0 ? '<span class="micro-tag micro-tag-maestro">M</span>' : ''}
                  ${priceTagHtml}
                </div>
              </td>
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

  const remaining = res.totalMatches - res.results.length;
  html += '<div class="catalog-footer-actions">';
  if (remaining > 0) {
    html += `
      <button type="button" data-action="show-more" class="tonal-action-btn tabular-nums">
        Ver más (+${remaining})
      </button>`;
  }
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

    html += `
      <button
        type="button"
        data-reconteo-code="${escapeHtml(item.c)}"
        class="reconteo-row-btn"
      >
        <div style="min-width:0;flex:1;">
          <div class="prod-desc line-clamp-2">${escapeHtml(item.d)}</div>
          <div class="prod-meta truncate">${escapeHtml(item.c)} · ${escapeHtml(item.u)} · <span style="color:var(--danger-text);font-weight:700;">📍 ${escapeHtml(ubics)}</span></div>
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

function renderZonasChips() {
  const container = document.getElementById('pinned-zonas-chips');
  if (!container) return;
  let html = '';
  state.zonas.forEach((z) => {
    const active = z === state.zonaActiva;
    html += `<button type="button" data-zona-chip="${escapeHtml(z)}" class="tonal-chip${active ? ' is-active' : ''}">${escapeHtml(z)}</button>`;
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

function updatePinnedLiveTotalsUI() {
  if (!state.pinned) return;
  const { item, ronda, expr } = state.pinned;
  const ev = evaluatePinnedDraftExpr(expr);
  const displayVal = ev.hasValue ? formatQty(ev.value) : '0';

  if (ev.hasValue && item.dec === 0 && !Number.isInteger(ev.value)) {
    state.pinned.decWarning = `⚠ La unidad ${item.u} solo admite enteros. Total actual: ${displayVal}`;
  } else {
    state.pinned.decWarning = '';
  }

  const warnEl = document.getElementById('pinned-dec-warning');
  if (state.pinned.decWarning) {
    warnEl.textContent = state.pinned.decWarning;
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  document.getElementById('pinned-total-display').textContent = displayVal;

  const canSave = (ev.isComplete && (ev.value !== 0 || ronda >= 2)) || (!expr && ronda >= 2);
  const btnPanelSave = document.getElementById('btn-panel-save');
  const btnKeypadSave = document.getElementById('btn-keypad-save');

  btnPanelSave.textContent = ev.hasValue ? `✓ Guardar ${displayVal}` : '✓ Guardar';
  btnPanelSave.disabled = !canSave && !(ronda >= 2 && expr === '0');

  btnKeypadSave.textContent = `✓ Guardar ${displayVal}`;
  btnKeypadSave.disabled = !canSave && !(ronda >= 2 && expr === '0');
}

/**
 * Sincroniza visibilidad del teclado 123 e inputmode del campo de cantidad
 * respetando PC (>= 900px) vs Celular (< 900px) sin borrar lo escrito.
 */
function syncKeypadAndInputMode(options = {}) {
  const { focusOnSelect = false, focusAfterToggle = false } = options;
  const qtyInput = document.getElementById('pinned-qty-input');
  const keypadBox = document.getElementById('keypad-box');
  const btnToggle = document.getElementById('btn-toggle-keypad');
  if (!qtyInput || !keypadBox || !btnToggle || !state.pinned) return;

  keypadBox.classList.toggle('hidden', !state.keypadOpen);
  btnToggle.classList.toggle('is-active', state.keypadOpen);

  if (state.isDesktop) {
    // En PC: siempre permitir teclado físico; 123 es opcional
    qtyInput.setAttribute('inputmode', 'text');
    btnToggle.textContent = '123';
    btnToggle.title = state.keypadOpen ? 'Ocultar teclado numérico en pantalla' : 'Mostrar teclado numérico en pantalla';
    if (focusOnSelect || focusAfterToggle) {
      requestAnimationFrame(() => {
        qtyInput.focus();
        const len = qtyInput.value.length;
        try { qtyInput.setSelectionRange(0, len); } catch (_) {}
      });
    }
  } else {
    // En Celular (< 900px): mientras 123 esté abierto, inputmode="none" sin auto-focus nativo
    if (state.keypadOpen) {
      qtyInput.setAttribute('inputmode', 'none');
      btnToggle.textContent = '⌨';
      btnToggle.title = 'Cerrar teclado 123 y usar teclado del teléfono';
      if (document.activeElement === qtyInput) {
        qtyInput.blur();
      } else if (focusOnSelect && document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
    } else {
      qtyInput.setAttribute('inputmode', 'text');
      btnToggle.textContent = '123';
      btnToggle.title = 'Abrir teclado numérico 123';
      if (focusAfterToggle || focusOnSelect) {
        requestAnimationFrame(() => {
          qtyInput.focus();
          const len = qtyInput.value.length;
          try { qtyInput.setSelectionRange(len, len); } catch (_) {}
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
    audioTexto = '',
    scrollHistory = false
  } = options;

  let expr = '';
  if (initialFormula && evaluarExpresionSegura(initialFormula) !== null) {
    expr = String(initialFormula).replace(/\s+/g, '');
  } else if (initialQty !== null && !isNaN(Number(initialQty))) {
    expr = formatQty(Number(initialQty));
  }

  if (!state.keypadUserToggled) {
    state.keypadOpen = !state.isDesktop;
  }

  state.pinned = {
    item,
    ronda,
    ubicacionesRonda1,
    condicion: initialCondicion || 'BUENO',
    expr,
    decWarning: '',
    audioTexto,
    logData: null,
    logLoading: true
  };

  if (state.activeTab !== 'conteo') {
    switchTab('conteo');
  }

  renderPinnedPanel({ syncInputVal: true, focusOnSelect: !scrollHistory });
  renderTable();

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
  if (!state.pinned) return;
  state.pinned = null;
  renderPinnedPanel();
  renderTable();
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
    shell.setAttribute('data-has-selection', 'false');
    panel.classList.add('hidden');
    backdrop.classList.add('hidden');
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
  document.getElementById('pinned-unidad').textContent = item.u;
  document.getElementById('pinned-dec-badge').textContent = item.dec === 1 ? 'Decimales' : 'Enteros';
  document.getElementById('pinned-desc').textContent = item.d;
  document.getElementById('pinned-meta').textContent = [item.m, item.f].filter(Boolean).join(' · ');

  const stockBadge = document.getElementById('pinned-stock-badge');
  if (state.session && state.session.ver_stock === true) {
    stockBadge.textContent = 'Sist: ' + formatStockSistema(item, isSupervisor);
    stockBadge.classList.remove('hidden');
  } else {
    stockBadge.classList.add('hidden');
  }

  document.getElementById('pinned-inactivo-badge').classList.toggle('hidden', item.a !== 0);

  const photoBtn = document.getElementById('btn-pinned-photo');
  if (item.ft === 1) {
    photoBtn.textContent = '✓ Foto';
    photoBtn.className = 'icon-pill-btn icon-pill-btn--photo-ok';
  } else {
    photoBtn.textContent = '📷 Foto';
    photoBtn.className = 'icon-pill-btn';
  }

  document.getElementById('btn-pinned-price').classList.toggle('hidden', !isSupervisor);

  document.querySelectorAll('#pinned-condiciones [data-cond]').forEach((btn) => {
    const val = btn.getAttribute('data-cond');
    btn.className = 'tonal-chip';
    if (val === condicion) {
      btn.classList.add(val === 'BUENO' ? 'is-active-ok' : 'is-active-warn');
    }
  });

  const qtyInput = document.getElementById('pinned-qty-input');
  if (syncInputVal || qtyInput.value !== expr) {
    qtyInput.value = expr;
  }

  document.getElementById('btn-keypad-dot').disabled = item.dec === 0;

  renderZonasChips();
  updatePinnedLiveTotalsUI();
  renderPinnedHistory();
  syncKeypadAndInputMode({ focusOnSelect });
  updateVoiceButtonsUI();
}

function handleKeypadPress(key) {
  if (!state.pinned) return;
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

/* ============================================================================
 * 10. GUARDADO OPTIMISTA (CERO ESPERAS + client_tx_id + COLA localStorage)
 * ============================================================================ */

function saveCountOptimistic({ item, cantidad, condicion = 'BUENO', ronda = 1, formula = '', audioTexto = '' }) {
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

  const txId = generateUUID();
  const zona = state.zonaActiva || CONFIG.DEFAULT_ZONAS[0];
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
    usuario: state.session.usuario || '',
    fecha_hora: nowPeruString(),
    device_id: state.deviceId,
    device_alias: state.deviceAlias || state.deviceId,
    device_info: state.deviceInfo || ''
  };

  state.txQueue.push(record);
  saveTxQueue();

  if (ronda >= 2) {
    state.colaReconteo = state.colaReconteo.filter((r) => r.codigo !== item.c);
    renderReconteoTabBadge();
    if (state.activeTab === 'reconteo') renderReconteoList();
  }

  clearSearchState();
  state.pinned = null;
  renderPinnedPanel();
  renderTable();

  playBeep('success');
  vibrate([30, 25, 30]);
  showToast(`⏳ En cola: ${formatQty(qty)} ${item.u} (${item.c}) · ${zona}`, {
    uuid: txId,
    codigo: item.c
  });

  // En PC (>= 900px), devolver foco automáticamente a #search-input para encadenar el siguiente producto
  focusSearchInputOnDesktop(false);

  processTxQueue(false);
  return true;
}

function savePinnedProduct(forceZeroReconteo = false) {
  if (!state.pinned) return false;
  const { item, ronda, condicion, expr, audioTexto } = state.pinned;

  if (forceZeroReconteo && ronda >= 2) {
    return saveCountOptimistic({ item, cantidad: 0, condicion, ronda, formula: 'CONFIRMAR_0', audioTexto });
  }

  const trimmed = String(expr || '').trim();
  if (!trimmed) {
    if (ronda >= 2) {
      return saveCountOptimistic({ item, cantidad: 0, condicion, ronda, formula: 'CONFIRMAR_0', audioTexto });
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

  return saveCountOptimistic({
    item,
    cantidad: ev.value,
    condicion,
    ronda,
    formula: ev.formula,
    audioTexto
  });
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
  } else {
    try {
      await callGasApi('anular_conteo', { uuid: undo.uuid });
      state.ultimosBloque = state.ultimosBloque.filter((u) => String(u.uuid || '').trim() !== undo.uuid);
      await fetchResumenBloque(true);
    } catch (err) {
      playBeep('error');
      showToast('Error al anular en servidor: ' + err.message);
      return;
    }
  }

  if (state.pinned && state.pinned.item.c === undo.codigo) {
    renderPinnedHistory();
    fetchLogProducto(undo.codigo, 'pinned');
  }
  renderTable();
  playBeep('stop');
  vibrate(35);
  showToast(`↩ Conteo anulado (${undo.codigo}).`);
}

function showToast(message, undoPayload = null) {
  const bar = document.getElementById('toast-bar');
  const msgEl = document.getElementById('toast-message');
  const undoBtn = document.getElementById('btn-toast-undo');

  if (state.toastTimer) clearTimeout(state.toastTimer);
  msgEl.textContent = message;
  state.lastSavedForUndo = undoPayload;

  undoBtn.classList.toggle('hidden', !undoPayload);
  bar.classList.remove('hidden');
  state.toastTimer = setTimeout(hideToast, CONFIG.TOAST_MS);
}

function hideToast() {
  const bar = document.getElementById('toast-bar');
  if (bar) bar.classList.add('hidden');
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
  state.resultLimit = 10;
  state.activeSearchIndex = -1;
  state.pendingKbReset = false;
  state.voicePending = null;
  const input = document.getElementById('search-input');
  if (input) input.value = '';
  const clearBtn = document.getElementById('btn-clear-search');
  if (clearBtn) clearBtn.classList.add('hidden');
  showLiveVoiceBar('');
}

/* ============================================================================
 * 11. MOTOR DE VOZ HÍBRIDO (WEB SPEECH API LOCAL + RESPALDO IA 16kbps)
 * ============================================================================ */

function updateVoiceButtonsUI() {
  const btnFast = document.getElementById('btn-voice-fast');
  const iconFast = document.getElementById('voice-fast-icon');
  const labelFast = document.getElementById('voice-fast-label');
  const btnIA = document.getElementById('btn-voice-ia');
  const labelIA = document.getElementById('voice-ia-label');

  const btnPanelVoice = document.getElementById('btn-panel-voice');
  const panelVoiceIcon = document.getElementById('panel-voice-icon');
  const panelVoiceLabel = document.getElementById('panel-voice-label');
  const btnPanelIA = document.getElementById('btn-panel-ia');

  btnFast.classList.remove('is-recording', 'is-busy', 'ptt-recording');
  btnIA.classList.remove('is-recording', 'is-busy', 'ptt-recording');
  if (btnPanelVoice) btnPanelVoice.classList.remove('is-recording', 'ptt-recording');
  if (btnPanelIA) btnPanelIA.classList.remove('is-recording', 'ptt-recording');

  if (!state.speechSupported) {
    btnIA.classList.add('hidden');
    if (btnPanelIA) btnPanelIA.classList.add('hidden');

    if (state.isRecordingIA) {
      btnFast.classList.add('is-recording', 'ptt-recording');
      iconFast.textContent = '🔴';
      labelFast.textContent = 'GRABANDO IA...';
      if (btnPanelVoice) {
        btnPanelVoice.classList.add('is-recording', 'ptt-recording');
        panelVoiceIcon.textContent = '🔴';
        panelVoiceLabel.textContent = 'Stop';
      }
    } else if (state.isInterpretingIA) {
      btnFast.classList.add('is-busy');
      iconFast.textContent = '⏳';
      labelFast.textContent = 'INTERPRETANDO...';
      if (btnPanelVoice) {
        panelVoiceIcon.textContent = '⏳';
        panelVoiceLabel.textContent = '...';
      }
    } else {
      iconFast.textContent = '🎤';
      labelFast.textContent = state.pinned ? 'DICTAR CANTIDAD (IA)' : 'HABLAR (VOZ IA)';
      if (btnPanelVoice) {
        panelVoiceIcon.textContent = '🎤';
        panelVoiceLabel.textContent = 'Voz IA';
      }
    }
    return;
  }

  btnIA.classList.remove('hidden');
  if (btnPanelIA) btnPanelIA.classList.remove('hidden');

  if (state.isListeningFast) {
    btnFast.classList.add('is-recording', 'ptt-recording');
    iconFast.textContent = '🔴';
    labelFast.textContent = 'ESCUCHANDO...';
    if (btnPanelVoice) {
      btnPanelVoice.classList.add('is-recording', 'ptt-recording');
      panelVoiceIcon.textContent = '🔴';
      panelVoiceLabel.textContent = 'Stop';
    }
  } else {
    iconFast.textContent = '🎤';
    labelFast.textContent = state.pinned ? 'DICTAR CANTIDAD' : 'VOZ RÁPIDA';
    if (btnPanelVoice) {
      panelVoiceIcon.textContent = '🎤';
      panelVoiceLabel.textContent = 'Voz';
    }
  }

  if (state.isRecordingIA) {
    btnIA.classList.add('is-recording', 'ptt-recording');
    labelIA.textContent = 'STOP';
    if (btnPanelIA) {
      btnPanelIA.classList.add('is-recording', 'ptt-recording');
      btnPanelIA.textContent = '🔴 Stop';
    }
  } else if (state.isInterpretingIA) {
    btnIA.classList.add('is-busy');
    labelIA.textContent = '...';
    if (btnPanelIA) btnPanelIA.textContent = '⏳';
  } else {
    labelIA.textContent = 'IA';
    if (btnPanelIA) btnPanelIA.textContent = '✨ IA';
  }
}

function toggleFastSpeech() {
  if (!state.speechSupported) {
    toggleIARecording();
    return;
  }

  if (state.isListeningFast && state.speechRec) {
    try { state.speechRec.stop(); } catch (_) {}
    return;
  }

  const SpeechRecClass = window.SpeechRecognition || window.webkitSpeechRecognition;
  const rec = new SpeechRecClass();
  rec.lang = 'es-PE';
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;

  let finalTranscript = '';

  rec.onstart = () => {
    state.isListeningFast = true;
    playBeep('start');
    vibrate(25);
    updateVoiceButtonsUI();
    showLiveVoiceBar('🎤 Escuchando...');
  };

  rec.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      if (res.isFinal) finalTranscript += res[0].transcript + ' ';
      else interim += res[0].transcript;
    }
    const live = (finalTranscript + interim).trim();
    if (live) {
      showLiveVoiceBar('🎤 ' + live);
      if (!state.pinned) {
        const parsedLive = parsearVozLocal(live, false);
        if (parsedLive.busqueda) {
          state.searchQuery = parsedLive.busqueda;
          state.searchExactCode = parsedLive.codigo_explicitado;
          document.getElementById('search-input').value = parsedLive.busqueda;
          document.getElementById('btn-clear-search').classList.remove('hidden');
          renderTable();
        }
      }
    }
  };

  rec.onerror = (ev) => {
    state.isListeningFast = false;
    updateVoiceButtonsUI();
    if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
      showToast('Voz rápida: ' + ev.error + '. Puedes usar el botón IA.');
    }
  };

  rec.onend = () => {
    state.isListeningFast = false;
    playBeep('stop');
    updateVoiceButtonsUI();
    const text = finalTranscript.trim();
    if (text) {
      const parsed = parsearVozLocal(text, Boolean(state.pinned));
      applyVoiceCommand({
        intencion: parsed.intencion,
        codigo_explicitado: parsed.codigo_explicitado,
        busqueda: parsed.busqueda,
        cantidad: parsed.cantidad,
        calculo: parsed.calculo,
        condicion: parsed.condicion,
        zona: parsed.zona,
        transcripcion: text
      });
    }
  };

  state.speechRec = rec;
  try {
    rec.start();
  } catch (err) {
    state.isListeningFast = false;
    updateVoiceButtonsUI();
    showToast('No se pudo iniciar micrófono: ' + err.message);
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
    showToast('Sin señal para modo IA. Usa Voz Rápida o búsqueda por texto.');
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
    showLiveVoiceBar('✨ Grabando audio IA (16 kbps)...');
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

function toggleIARecording() {
  if (state.isRecordingIA) stopIARecording();
  else startIARecording();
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
  showLiveVoiceBar('✨ Interpretando con Gemini IA...');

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
      busqueda: res.busqueda_normalizada || '',
      cantidad: res.cantidad !== undefined && res.cantidad !== null ? Number(res.cantidad) : null,
      calculo: res.calculo_detectado || '',
      condicion: res.condicion || 'BUENO',
      zona: res.cambio_ubicacion || null,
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
    if (intencion === 'SUMAR' && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      appendTermToPinnedExpr('+', cantidad, calculo);
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      renderPinnedPanel({ syncInputVal: true });
      playBeep('success');
      showLiveVoiceBar(`🎤 +${formatQty(cantidad)}${calculo ? ' (' + calculo + ')' : ''}`);
      return;
    }
    if (intencion === 'RESTAR' && cantidad !== null) {
      appendTermToPinnedExpr('-', cantidad, calculo);
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      renderPinnedPanel({ syncInputVal: true });
      playBeep('stop');
      showLiveVoiceBar(`🎤 -${formatQty(cantidad)}`);
      return;
    }
    if (intencion === 'REEMPLAZAR' && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      state.pinned.expr = (calculo && evaluarExpresionSegura(calculo) !== null)
        ? String(calculo).replace(/\s+/g, '')
        : formatQty(cantidad);
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      renderPinnedPanel({ syncInputVal: true });
      playBeep('success');
      showLiveVoiceBar(`🎤 Total = ${formatQty(cantidad)}`);
      return;
    }
  } else if (intencion === 'BORRAR_ULTIMO' && state.lastSavedForUndo) {
    undoLastSavedCount();
    return;
  }

  if (codigo_explicitado || busqueda) {
    state.searchRaw = busqueda || codigo_explicitado;
    state.searchQuery = state.searchRaw;
    state.searchExactCode = codigo_explicitado;
    state.ignoreTypedQtyPrefix = false;
    state.resultLimit = 10;
    state.voicePending = cantidad !== null
      ? { quantity: cantidad, calculo: calculo || '', condicion: condicion || 'BUENO', audioTexto: transcripcion || '' }
      : null;

    const input = document.getElementById('search-input');
    input.value = state.searchQuery;
    document.getElementById('btn-clear-search').classList.remove('hidden');

    const qtyLabel = cantidad !== null ? ` · Cant: ${formatQty(cantidad)}${calculo ? ' (' + calculo + ')' : ''}` : '';
    showLiveVoiceBar(`🎤 "${transcripcion || state.searchQuery}"${qtyLabel}`);
    renderTable();

    const res = queryCatalogView();
    if (res.results.length === 1 && res.topExact) {
      pinProduct(res.results[0], {
        ronda: 1,
        initialQty: cantidad,
        initialFormula: calculo || '',
        initialCondicion: condicion || 'BUENO',
        audioTexto: transcripcion || ''
      });
    }
    return;
  }

  showLiveVoiceBar(transcripcion ? `🎤 "${transcripcion}" (sin acción)` : '');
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
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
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

      item.ft = 1;
      item.uf = dataUrl;
      renderTable();
      renderPinnedPanel();
      showToast(`📷 Subiendo foto de ${item.c}...`);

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
    }
  } catch (err) {
    playBeep('error');
    showToast('Error al procesar foto: ' + err.message);
  }
}

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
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
  state.modalFotoCodigo = codigo;
  document.getElementById('modal-foto-title').textContent = `${item.c} · ${item.d}`;
  document.getElementById('modal-foto-img').src = item.uf || '';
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

function handleCorrectRecentAction(recentKey) {
  if (!state.session || !recentKey) return;
  const recentList = getRecentInventoriedItems(6);
  const entry = recentList.find((r) => r._key === recentKey);
  if (!entry || !canUserCorrectRecent(entry)) return;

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

  // Caso A: Aún pendiente en inv_ia_tx_queue (no subida al servidor)
  const localTx = state.txQueue.find(
    (q) => String(q.client_tx_id || q.uuid).trim() === String(entry.client_tx_id || entry.uuid).trim()
  );

  if (localTx) {
    const targetId = String(localTx.client_tx_id || localTx.uuid).trim();
    state.txQueue = state.txQueue.filter((q) => String(q.client_tx_id || q.uuid).trim() !== targetId);
    const withErr = state.txQueue.find((t) => t.lastError);
    state.txFailed = Boolean(withErr);
    state.lastTxError = withErr ? withErr.lastError : '';
    if (state.lastSavedForUndo && state.lastSavedForUndo.uuid === targetId) {
      hideToast();
      state.lastSavedForUndo = null;
    }
    saveTxQueue();

    if (localTx.zona) setOrAddZona(localTx.zona);
    pinProduct(item, {
      ronda: Number(localTx.ronda) || 1,
      initialQty: localTx.cantidad,
      initialFormula: localTx.formula || localTx.calculo || '',
      initialCondicion: localTx.condicion || 'BUENO',
      audioTexto: localTx.audio_texto || ''
    });
    showToast(`✏ Retirado de cola local (${item.c}). Ajusta la cantidad y guarda.`);
    return;
  }

  // Caso B: Ya confirmada en el Sheet -> confirmación breve + anular_conteo auditado
  if (!navigator.onLine) {
    playBeep('error');
    showToast('Sin conexión para anular un registro ya confirmado en el Sheet.');
    return;
  }

  state.modalCorregirEntry = entry;
  const summaryEl = document.getElementById('modal-corregir-summary');
  const qtySign = entry.cantidad >= 0 ? '+' : '';
  summaryEl.innerHTML = `
    <div><strong>${escapeHtml(item.c)} · ${escapeHtml(item.d)}</strong></div>
    <div>Toma a anular: <strong>${escapeHtml(qtySign + formatQty(entry.cantidad))} ${escapeHtml(item.u)}</strong> · ${escapeHtml(entry.zona || 'Sin zona')} · ${escapeHtml(entry.usuario || '')}</div>`;
  openModal('modal-corregir');
  requestAnimationFrame(() => {
    const btn = document.getElementById('btn-confirm-corregir');
    if (btn) btn.focus();
  });
}

async function confirmCorregirSheetEntry() {
  const entry = state.modalCorregirEntry;
  if (!entry || !entry.uuid) {
    closeModal('modal-corregir');
    return;
  }

  const btn = document.getElementById('btn-confirm-corregir');
  btn.disabled = true;
  btn.textContent = 'Anulando...';

  try {
    await callGasApi('anular_conteo', { uuid: entry.uuid });
    state.ultimosBloque = state.ultimosBloque.filter((u) => String(u.uuid || '').trim() !== entry.uuid);
    closeModal('modal-corregir');
    state.modalCorregirEntry = null;

    await fetchResumenBloque(true);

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

    if (entry.zona) setOrAddZona(entry.zona);
    pinProduct(item, {
      ronda: 1,
      initialQty: entry.cantidad,
      initialFormula: entry.formula || '',
      initialCondicion: entry.condicion || 'BUENO'
    });

    playBeep('stop');
    showToast(`↩ Toma anterior anulada (${item.c}). Ingresa la cantidad correcta y pulsa Enter.`);
  } catch (err) {
    playBeep('error');
    showToast('No se pudo anular: ' + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Anular y corregir';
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
  state.searchExactCode = null;
  state.resultLimit = 10;
  state.pendingKbReset = true;

  let nextQuery = raw;
  if (!state.ignoreTypedQtyPrefix && raw) {
    const parsed = parseTypedSearchWithQty(raw);
    if (parsed.qty !== null && parsed.query) {
      nextQuery = parsed.query;
      state.voicePending = {
        quantity: parsed.qty,
        calculo: parsed.formula || '',
        condicion: 'BUENO',
        audioTexto: '',
        fromTypedSearch: true
      };
      const fTxt = parsed.formula ? ` (${parsed.formula})` : '';
      showLiveVoiceBar(`⌨ Cant. precargada: ${formatQty(parsed.qty)}${fTxt} · Filtrando: "${parsed.query}"`);
    } else if (state.voicePending && state.voicePending.fromTypedSearch) {
      state.voicePending = null;
      showLiveVoiceBar('');
    }
  } else if (!raw && state.voicePending && state.voicePending.fromTypedSearch) {
    state.voicePending = null;
    showLiveVoiceBar('');
  }

  state.searchQuery = nextQuery;
  if (state.activeTab !== 'conteo') switchTab('conteo');
  else renderTable();

  if (selectHighlightedOnEnter) {
    const targetIdx = state.activeSearchIndex >= 0
      ? state.activeSearchIndex
      : (state.lastRenderedResults.length === 1 ? 0 : -1);
    if (targetIdx >= 0 && state.lastRenderedResults[targetIdx]) {
      const vp = state.voicePending;
      pinProduct(state.lastRenderedResults[targetIdx], {
        ronda: 1,
        initialQty: vp ? vp.quantity : null,
        initialFormula: vp ? vp.calculo : '',
        initialCondicion: vp ? vp.condicion : 'BUENO',
        audioTexto: vp ? vp.audioTexto : ''
      });
    }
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
    }
  };
  if (typeof desktopMql.addEventListener === 'function') {
    desktopMql.addEventListener('change', onMediaChange);
  } else if (typeof desktopMql.addListener === 'function') {
    desktopMql.addListener(onMediaChange);
  }

  // --- Tecla global Esc (cierra modal abierto o panel seleccionado y devuelve foco a búsqueda en PC) ---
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

  // --- Header & Perfil ---
  document.getElementById('btn-logout').addEventListener('click', logout);
  document.getElementById('btn-open-perfil').addEventListener('click', openPerfilModal);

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

  document.getElementById('btn-refresh-avance').addEventListener('click', async () => {
    if (!navigator.onLine) {
      showToast('Sin señal para consultar avance.');
      return;
    }
    if (state.txQueue.length > 0) await processTxQueue(false);
    await fetchResumenBloque(false);
  });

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
    state.resultLimit = 10;
    state.pendingKbReset = true;
    localStorage.setItem(STORAGE_KEYS.FAMILIA_ACTIVA, state.familiaActiva);
    if (state.activeTab === 'conteo') renderTable();
    else renderFilterChips();
  });

  document.getElementById('filter-chips-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    const nextFilter = btn.getAttribute('data-filter');
    if (nextFilter === state.activeFilter) return;
    state.activeFilter = nextFilter;
    state.resultLimit = 10;
    state.pendingKbReset = true;
    if (state.activeTab === 'conteo') renderTable();
    else renderFilterChips();
  });

  document.getElementById('btn-tab-conteo').addEventListener('click', () => switchTab('conteo'));
  document.getElementById('btn-tab-reconteo').addEventListener('click', () => switchTab('reconteo'));

  document.getElementById('btn-clear-voice-bar').addEventListener('click', () => {
    const wasTyped = Boolean(state.voicePending && state.voicePending.fromTypedSearch);
    state.voicePending = null;
    showLiveVoiceBar('');
    if (wasTyped && state.searchRaw) {
      state.ignoreTypedQtyPrefix = true;
      state.searchQuery = state.searchRaw;
    }
    renderTable();
  });

  document.getElementById('btn-toast-undo').addEventListener('click', undoLastSavedCount);

  // --- Buscador con debounce (~90ms) + soporte "cantidad + producto" ---
  const searchInput = document.getElementById('search-input');
  const clearSearchBtn = document.getElementById('btn-clear-search');

  searchInput.addEventListener('input', () => {
    state.lastSearchInputAt = Date.now();
    state.ignoreTypedQtyPrefix = false;
    const val = searchInput.value;
    clearSearchBtn.classList.toggle('hidden', !val.trim());

    if (state.searchDebounceTimer) clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = setTimeout(() => {
      state.searchDebounceTimer = null;
      applyParsedSearch(searchInput.value, false);
    }, CONFIG.SEARCH_DEBOUNCE_MS);
  });

  searchInput.addEventListener('keydown', (e) => {
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (state.searchDebounceTimer) {
        clearTimeout(state.searchDebounceTimer);
        state.searchDebounceTimer = null;
        applyParsedSearch(searchInput.value, false);
      }
      if (state.activeTab === 'conteo' && state.lastRenderedResults.length > 0) {
        e.preventDefault();
        moveSearchKeyboardHighlight(e.key === 'ArrowDown' ? 1 : -1);
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      if (state.searchDebounceTimer || searchInput.value.trim() !== state.searchRaw) {
        if (state.searchDebounceTimer) {
          clearTimeout(state.searchDebounceTimer);
          state.searchDebounceTimer = null;
        }
        applyParsedSearch(searchInput.value, false);
      }
      const targetIdx = state.activeSearchIndex >= 0
        ? state.activeSearchIndex
        : (state.lastRenderedResults.length === 1 ? 0 : -1);
      if (state.activeTab === 'conteo' && targetIdx >= 0 && state.lastRenderedResults[targetIdx]) {
        const vp = state.voicePending;
        pinProduct(state.lastRenderedResults[targetIdx], {
          ronda: 1,
          initialQty: vp ? vp.quantity : null,
          initialFormula: vp ? vp.calculo : '',
          initialCondicion: vp ? vp.condicion : 'BUENO',
          audioTexto: vp ? vp.audioTexto : ''
        });
      } else if (!state.isDesktop) {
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

  // --- Motor de voz híbrido (Dock principal + Panel/Sheet) ---
  document.getElementById('btn-voice-fast').addEventListener('click', toggleFastSpeech);
  document.getElementById('btn-panel-voice').addEventListener('click', toggleFastSpeech);
  bindIAButtonEvents(document.getElementById('btn-voice-ia'));
  bindIAButtonEvents(document.getElementById('btn-panel-ia'));

  // --- Delegación en tabla compacta ---
  document.getElementById('view-conteo').addEventListener('click', (e) => {
    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;

    const action = actionEl.getAttribute('data-action');
    const code = actionEl.getAttribute('data-code');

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
    if (action === 'show-more') {
      state.resultLimit += 10;
      renderTable();
      return;
    }
    if (action === 'expand-maestro') {
      state.includeAllMaestro = true;
      state.resultLimit = 10;
      state.pendingKbReset = true;
      renderTable();
      return;
    }
    if (action === 'collapse-maestro') {
      state.includeAllMaestro = false;
      state.resultLimit = 10;
      state.pendingKbReset = true;
      renderTable();
      return;
    }
    if (action === 'open-sin-codigo') {
      openSinCodigoModal(state.searchQuery || '', state.voicePending ? String(state.voicePending.quantity) : '');
      return;
    }
    if (action === 'toggle-recent-box') {
      state.recentCollapsed = !state.recentCollapsed;
      renderTable();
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

    const navKeys = ['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Tab'];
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

  document.getElementById('btn-pinned-photo').addEventListener('click', () => {
    if (!state.pinned) return;
    const item = state.pinned.item;
    if (item.ft === 1 && item.uf) openPhotoViewerModal(item.c);
    else triggerCamera({ mode: 'catalog', codigo: item.c, reemplazar: false });
  });

  document.getElementById('btn-pinned-price').addEventListener('click', () => {
    if (state.pinned) openSuggestPriceModal(state.pinned.item.c);
  });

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

  // --- Toggle Teclado Numérico 123 / ⌨ (preserva state.pinned.expr) ---
  document.getElementById('btn-toggle-keypad').addEventListener('click', () => {
    if (!state.pinned) return;
    state.keypadUserToggled = true;
    state.keypadOpen = !state.keypadOpen;
    syncKeypadAndInputMode({ focusAfterToggle: true });
  });

  document.getElementById('numeric-keypad-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-num-key]');
    if (!btn || btn.disabled) return;
    handleKeypadPress(btn.getAttribute('data-num-key'));
  });

  document.getElementById('btn-panel-save').addEventListener('click', () => savePinnedProduct(false));
  document.getElementById('btn-keypad-save').addEventListener('click', () => savePinnedProduct(false));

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

  document.getElementById('btn-modal-foto-replace').addEventListener('click', () => {
    const code = state.modalFotoCodigo;
    closeModal('modal-foto');
    if (code) triggerCamera({ mode: 'catalog', codigo: code, reemplazar: true });
  });

  document.getElementById('btn-save-precio').addEventListener('click', submitSuggestPrice);
  document.getElementById('btn-confirm-corregir').addEventListener('click', confirmCorregirSheetEntry);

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
    navigator.serviceWorker.register('./sw.js').catch(() => {});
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
  } catch (_) {}

  state.zonaActiva = localStorage.getItem(STORAGE_KEYS.ZONA_ACTIVA) || state.zonas[0];
  if (!state.zonas.includes(state.zonaActiva)) state.zonas.push(state.zonaActiva);
  state.familiaActiva = localStorage.getItem(STORAGE_KEYS.FAMILIA_ACTIVA) || 'TODAS';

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
