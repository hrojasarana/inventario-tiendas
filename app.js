/* ============================================================================
 * INVENTARIO IA — PWA MÓVIL DE ALTA DENSIDAD (V3)
 * Conectada a backend/Code.gs (Google Apps Script Web App)
 *
 * - POST con Content-Type: text/plain;charset=utf-8 y JSON.stringify(...)
 * - Tabla ERP compacta (7-10 filas visibles): Producto | Sist. | Cont. + cámara
 * - Voz híbrida: Web Speech API local (<0.2s) + respaldo IA Gemini (16kbps mono)
 * - Buscador ferretero estricto (AND -> N-1) con normalizarFerreteria()
 * - Colaboración en vivo: resumen_bloque (cada 60s) + log_producto en segundo plano
 * - Guardado optimista cero esperas (registrar_conteo + client_tx_id en localStorage)
 * - Identidad de dispositivo: device_id (DEV-XXXXXX), device_alias, device_info
 * ============================================================================ */

'use strict';

const CONFIG = {
  // URL vacía por defecto para repositorio público; se pide 1 vez y se guarda en localStorage
  API_URL: '',
  DEFAULT_ZONAS: ['Mostrador', 'Patio', 'Altillo', 'Exhibición'],
  PHOTO_MAX_SIDE: 1024,
  PHOTO_QUALITY: 0.72,
  TOAST_MS: 4000,
  RESUMEN_INTERVAL_MS: 60000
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

  zonas: [...CONFIG.DEFAULT_ZONAS],
  zonaActiva: CONFIG.DEFAULT_ZONAS[0],
  familiaActiva: 'TODAS',
  activeTab: 'conteo', // 'conteo' | 'reconteo'
  activeFilter: 'todos', // 'todos' | 'pendientes' | 'contados'

  // Estado de búsqueda en tabla principal
  searchQuery: '',
  searchExactCode: null,
  includeAllMaestro: false,
  resultLimit: 10,
  // Cantidad detectada por voz Todo-en-Uno (para botón rápido en fila)
  voicePending: null, // { quantity, calculo, condicion, audioTexto }

  // Colas persistentes (txQueue en localStorage; fotos/sinCodigo en IndexedDB)
  txQueue: [],
  txUploading: 0,
  txFailed: false,
  lastTxError: '',
  offlineFotos: [],
  offlineSinCodigo: [],
  isSyncingTx: false,
  isOnline: navigator.onLine,

  // Paso 2 (Producto fijado)
  pinned: null, // { item, ronda, ubicacionesRonda1, condicion, partials: [{id, value, formula}], draft: '', decWarning: '', audioTexto: '', logData: null, logExpanded: false }
  keypadOpen: false,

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
  return Number.isInteger(n) ? String(n) : String(n);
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
      headerClass: 'bg-slate-900',
      themeColor: '#0f172a',
      label: almacen === 'TIENDA_2_FERRETERIA'
        ? 'SUP · TIENDA 2'
        : (almacen === 'TIENDA_4_PERFILES' ? 'SUP · TIENDA 4' : 'SUPERVISOR')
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
 * 3. NORMALIZACIÓN FERRETERA Y PARSER LOCAL DE VOZ (< 0.2s)
 * ============================================================================ */

const CONECTORES_FERRETERIA = new Set([
  'de', 'del', 'la', 'el', 'los', 'las', 'en', 'para', 'con', 'pulgada', 'pulgadas', 'pulg'
]);

const SINGULAR_EXCEPCIONES = new Set([
  'mts', 'cms', 'mms', 'kgs', 'gls', 'lbs', 'pcs', 'und', 'pza',
  'gris', 'plus', 'gas', 'mas', 'dos', 'tres', 'seis', 'siete', 'diez', 'acero', 'fierro'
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
 * Evaluador aritmético seguro (sin eval) para cálculos hablados: +, -, *, /
 */
function evaluarExpresionSegura(expr) {
  const limpia = String(expr || '').replace(/\s+/g, '');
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
    while (pos < limpia.length && /[0-9.]/.test(limpia[pos])) pos++;
    if (start === pos) return NaN;
    return Number(limpia.slice(start, pos));
  }

  const res = parseExpr();
  if (pos !== limpia.length || !isFinite(res)) return null;
  return roundNum(res, 4);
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
  // Proteger frases de medidas antes de convertir números hablados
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
      // No convertir "un" / "una" si le sigue una palabra de producto que no es número ni operador
      if ((w === 'un' || w === 'una') && i > 0 && !['mas', 'menos', 'por', 'hay', 'son', 'tengo', 'quedan'].includes(words[i - 1])) {
        // Solo convertir si está al inicio o seguido de operador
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
 * Extrae: intencion, codigo_explicitado, cantidad, calculo, condicion, zona, busqueda.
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

  // 1. Comandos puros
  if (/^(confirmar|guardar|listo|conforme|ok|grabar)$/.test(s)) {
    return { intencion: 'CONFIRMAR', codigo_explicitado: null, cantidad: null, calculo: '', condicion: 'BUENO', zona: null, busqueda: '' };
  }
  if (/^(borra|borrar|elimina|eliminar|anula|anular)\s+(el\s+)?(ultimo|anterior)$/.test(s)) {
    return { intencion: 'BORRAR_ULTIMO', codigo_explicitado: null, cantidad: null, calculo: '', condicion: 'BUENO', zona: null, busqueda: '' };
  }

  // 2. Detectar zona mencionada ("en patio", "en mostrador", "en altillo", "en exhibicion", "en almacen")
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

  // 3. Detectar condición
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

  // 4. Código explicitado ("código 004512")
  let codigoExp = null;
  const codMatch = s.match(/\bcodigo\s+([a-z0-9\-]+)\b/);
  if (codMatch) {
    codigoExp = codMatch[1].toUpperCase();
    s = s.replace(codMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  // 5. Convertir números hablados a dígitos sin tocar fracciones de medidas
  s = reemplazarNumerosHablados(s);

  // 6. Proteger medidas ferreteras (1/2, 3/4, 2x14, #16, 42.5kg, 100mts, 18w, 220v, etc.)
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

  // Si hay texto de producto antes de "2 por 14" (medida de cable/tubo), protegerlo como medida
  // En cambio, "5 por 14" al inicio o en modo cantidad/operación es cálculo multiplicativo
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

  // Normalizar operadores hablados en expresiones aritméticas
  // Ej: "5 filas de 14 tubos mas 6" -> extraer expresión al inicio o al final
  const exprRegexStart = /^(\d+(?:\.\d+)?(?:\s*(?:por|filas?\s+de|paquetes?\s+de|cajas?\s+de|\*|mas|\+|menos|\-)\s*\d+(?:\.\d+)?)*)\b/;
  const exprRegexEnd = /\b(\d+(?:\.\d+)?(?:\s*(?:por|\*|mas|\+|menos|\-)\s*\d+(?:\.\d+)?)*)$/;

  let rawExpr = null;
  let rest = s;

  // Intentar primero al inicio (ej. "356 cintas __M0__", "5 por 14 mas 6 tubos")
  const mStart = s.match(exprRegexStart);
  if (mStart) {
    rawExpr = mStart[1];
    rest = s.slice(mStart[0].length).trim();
  } else {
    // Intentar al final (ej. "cinta aislante __M0__ 25", "tubo __M0__ 5 por 14 mas 6")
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

  // Si además quedó "mas N" o "menos N" al final del resto (ej. "5 filas de 14 tubos mas 6")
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

  // Restaurar medidas protegidas en el texto de búsqueda
  let busquedaRest = rest;
  medidasProtegidas.forEach((orig, idx) => {
    busquedaRest = busquedaRest.replace(`__M${idx}__`, orig);
  });

  // Quitar palabras de relleno de cantidad al inicio ("unidades de", "rollos de", "bolsas de", etc.)
  busquedaRest = busquedaRest
    .replace(/^(?:unidades|unidad|piezas|pieza|bolsas|bolsa|rollos|rollo|cajas|caja|paquetes|paquete|hay|son|tengo)\s+(?:de\s+)?/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Si hay producto fijado y no mencionó producto nuevo, pero dijo solo cantidad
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
 * 5. INDEXACIÓN Y BUSCADOR ESTRICTO (AND -> N-1, MEDIDA EXACTA, 2 NIVELES)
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

  // Prioridades: inicio de frase, coincidencia exacta de medida, familia activa, st === 1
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

function passesQuickFilter(item, filterMode) {
  if (filterMode === 'todos') return true;
  const serverEntry = state.acumuladoMap[item.c];
  const hasConfirmed = Boolean(serverEntry && Number(serverEntry.n) > 0);
  if (filterMode === 'contados') return hasConfirmed;
  if (filterMode === 'pendientes') return !hasConfirmed;
  return true;
}

function queryCatalogView() {
  const includeAll = state.includeAllMaestro;
  const filterMode = state.activeFilter;
  const fam = state.familiaActiva;
  const query = state.searchQuery.trim();
  const exactCode = state.searchExactCode;

  // 1. Código exacto explicitado por voz
  if (exactCode) {
    const clean = String(exactCode).replace(/\s+/g, '').trim();
    const direct = state.catalogoMap.get(clean);
    if (direct) {
      return {
        results: [direct],
        totalMatches: 1,
        hiddenMaestroCount: 0,
        isRelaxed: false,
        topExact: true
      };
    }
  }

  // 2. Sin texto de búsqueda: listar universo activo (familia + Nivel 1 o Maestro + filtro chip)
  if (!query) {
    const list = [];
    let hiddenMaestro = 0;
    for (let i = 0; i < state.catalogo.length; i++) {
      const it = state.catalogo[i];
      if (fam !== 'TODAS' && it.f !== fam) continue;
      if (!passesQuickFilter(it, filterMode)) continue;
      if (includeAll || it.st === 1) list.push(it);
      else hiddenMaestro++;
    }
    return {
      results: list.slice(0, state.resultLimit),
      totalMatches: list.length,
      hiddenMaestroCount: hiddenMaestro,
      isRelaxed: false,
      topExact: false
    };
  }

  // 3. Búsqueda por texto/voz con normalizarFerreteria + AND estricto (relajado a N-1 solo si AND == 0)
  const rawCleanCode = query.replace(/\s+/g, '').toLowerCase();
  const normQuery = normalizarFerreteria(query);
  const tokens = Array.from(new Set((normQuery || rawCleanCode).split(' ').filter(Boolean)));

  const strictPool = [];
  const relaxedPool = [];
  let hiddenStrict = 0;
  let hiddenRelaxed = 0;

  for (let i = 0; i < state.catalogo.length; i++) {
    const it = state.catalogo[i];
    if (!passesQuickFilter(it, filterMode)) continue;

    const ev = evaluateCatalogItem(it, normQuery, rawCleanCode, tokens, fam);
    if (!ev) continue;

    if (includeAll || it.st === 1) {
      if (ev.allMatched) strictPool.push(ev);
      else if (ev.relaxedEligible) relaxedPool.push(ev);
    } else {
      if (ev.allMatched) hiddenStrict++;
      else if (ev.relaxedEligible) hiddenRelaxed++;
    }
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
    topExact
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
    if (serverEntry && Number(serverEntry.n) > 0) {
      contados++;
    }
  }
  return { todos, contados, pendientes: Math.max(0, todos - contados) };
}

/* ============================================================================
 * 6. COLA OPTIMISTA EN localStorage (registrar_conteo) + RESUMEN EN VIVO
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
    acumulado_map: state.acumuladoMap,
    updatedAt: Date.now()
  });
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

function updateSyncStatusUI() {
  const elText = document.getElementById('sync-status-text');
  const elBtn = document.getElementById('btn-sync-status');
  if (!elText || !elBtn) return;

  const pendingTotal = state.txQueue.length + state.offlineFotos.length + state.offlineSinCodigo.length;

  if (state.isSyncingTx && state.txQueue.length > 0) {
    elText.textContent = `⏳ ${state.txQueue.length} subiendo...`;
    elBtn.className = 'h-7 px-2 rounded bg-blue-500 text-white text-[10px] font-black flex items-center gap-1';
    elBtn.title = 'Enviando registros al servidor...';
    return;
  }

  if (pendingTotal > 0) {
    if (!state.isOnline) {
      elText.textContent = `🟠 ${pendingTotal} offline`;
      elBtn.className = 'h-7 px-2 rounded bg-amber-400 text-slate-950 text-[10px] font-black flex items-center gap-1';
      elBtn.title = 'Sin señal. Se enviarán al reconectar.';
    } else if (state.txFailed || state.lastTxError) {
      elText.textContent = `⚠ ${pendingTotal} pend. (reintentar)`;
      elBtn.className = 'h-7 px-2 rounded bg-red-600 text-white text-[10px] font-black flex items-center gap-1';
      elBtn.title = state.lastTxError || 'Toca para ver el error y reintentar';
    } else {
      elText.textContent = `🟠 ${pendingTotal} pend. (reintentar)`;
      elBtn.className = 'h-7 px-2 rounded bg-amber-400 text-slate-950 text-[10px] font-black flex items-center gap-1';
      elBtn.title = 'Toca para reintentar el envío';
    }
    return;
  }

  if (!state.isOnline) {
    elText.textContent = '🟠 Sin señal';
    elBtn.className = 'h-7 px-2 rounded bg-amber-400 text-slate-950 text-[10px] font-black flex items-center gap-1';
    elBtn.title = 'Sin conexión a internet';
    return;
  }

  elText.textContent = '🟢 Al día';
  elBtn.className = 'h-7 px-2 rounded bg-white/15 active:bg-white/30 text-white text-[10px] font-extrabold flex items-center gap-1';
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

  try {
    // 1. Enviar conteos pendientes a registrar_conteo (idempotente por client_tx_id)
    //    Usamos copia de IDs y filtramos por client_tx_id (nunca shift() para evitar race conditions)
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

        // Remover exactamente esta transacción por client_tx_id
        state.txQueue = state.txQueue.filter((q) => String(q.client_tx_id || q.uuid) !== targetId);
        saveTxQueue();

        // Actualizar el mapa confirmado del servidor solo si el servidor devolvió el total real
        const stillPendingForCode = state.txQueue.some((other) => other.codigo === tx.codigo);
        if (typeof res.total === 'number') {
          const prevServer = state.acumuladoMap[tx.codigo];
          const tomasReal = (typeof res.tomas === 'number' && res.tomas > 0)
            ? res.tomas
            : (prevServer ? prevServer.n : 1);
          state.acumuladoMap[tx.codigo] = {
            t: roundNum(res.total, 4),
            n: tomasReal,
            u: state.session.usuario,
            z: payloadTx.zona || ''
          };
        } else if (!stillPendingForCode) {
          // Si un backend antiguo no devolvió total/tomas, refrescar resumen_bloque
          await fetchResumenBloque(true);
        }

        renderFilterChips();
        renderTable();
      } catch (err) {
        hadError = true;
        errorMsg = err && err.message ? err.message : String(err);
        tx.lastError = errorMsg;
        state.txFailed = true;
        state.lastTxError = errorMsg;
        saveTxQueue();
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

    await persistCatalogCache();
    if (hadError && errorMsg) {
      // Nunca fallar en silencio: mostrar error real al usuario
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
 * Reemplaza completamente state.acumuladoMap con la verdad del Sheet (sin residuos viejos).
 */
async function fetchResumenBloque(silent = true) {
  if (!state.session || !navigator.onLine) return;
  const idBloque = state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '';
  if (!idBloque) return;

  try {
    const res = await callGasApi('resumen_bloque', { id_bloque: idBloque });
    if (res && res.resumen && typeof res.resumen === 'object') {
      state.acumuladoMap = normalizeServerMap(res.resumen);
      await persistCatalogCache();
      renderFilterChips();
      renderTable();
      if (!silent) {
        const entries = Object.values(state.acumuladoMap);
        const totalTomas = entries.reduce((acc, e) => acc + (Number(e.n) || 0), 0);
        const pendTxt = state.txQueue.length > 0 ? ` · ${state.txQueue.length} pend.` : '';
        showToast(`✓ Sheet: ${entries.length} ítems (${totalTomas} tomas)${pendTxt}`);
      }
    }
  } catch (err) {
    if (!silent) showToast('No se pudo refrescar avance: ' + err.message);
  }
}

function startResumenPolling() {
  if (state.resumenTimer) clearInterval(state.resumenTimer);
  state.resumenTimer = setInterval(async () => {
    if (state.session && document.visibilityState === 'visible' && navigator.onLine) {
      if (state.txQueue.length > 0) await processTxQueue(false);
      await fetchResumenBloque(true);
    }
  }, CONFIG.RESUMEN_INTERVAL_MS);
}

/**
 * Consulta colaborativa en segundo plano (action: "log_producto") sin bloquear el teclado.
 */
async function fetchLogProducto(codigo, target = 'pinned') {
  if (!state.session || !codigo) return;

  if (target === 'modal') {
    const item = state.catalogoMap.get(codigo);
    state.modalLogCodigo = codigo;
    document.getElementById('modal-log-title').textContent = item ? `${item.c} · ${item.d}` : codigo;
    document.getElementById('modal-log-subtitle').textContent = 'Cargando tomas...';
    document.getElementById('modal-log-body').innerHTML = '<div class="p-3 text-center text-slate-500 font-bold">Consultando servidor...</div>';
    openModal('modal-log-producto');
  }

  if (!navigator.onLine) {
    if (target === 'modal') {
      const local = state.acumuladoMap[codigo];
      document.getElementById('modal-log-subtitle').textContent = local
        ? `Local (offline): ${formatQty(local.t)} (${local.n} ${local.n === 1 ? 'toma' : 'tomas'})`
        : 'Sin tomas locales (offline)';
      document.getElementById('modal-log-body').innerHTML = '<div class="p-3 text-center text-slate-500 font-semibold">Sin conexión para ver el detalle de otros equipos.</div>';
    }
    return;
  }

  try {
    const idBloque = state.session.bloque_activo ? state.session.bloque_activo.id_bloque : '';
    const res = await callGasApi('log_producto', { codigo, id_bloque: idBloque });

    if (target === 'pinned') {
      if (!state.pinned || state.pinned.item.c !== codigo) return;
      state.pinned.logData = res;
      renderPinnedLogBanner();
    } else if (target === 'modal') {
      if (state.modalLogCodigo !== codigo) return;
      renderLogModalContent(res);
    }
  } catch (err) {
    if (target === 'modal') {
      document.getElementById('modal-log-subtitle').textContent = 'Error al consultar';
      document.getElementById('modal-log-body').innerHTML = `<div class="p-3 text-red-700 font-bold">${escapeHtml(err.message)}</div>`;
    }
  }
}

function formatLogItemRowHtml(it) {
  const hora = formatHoraCorta(it.fecha_hora);
  const aliasPart = it.device_alias ? ` [${it.device_alias}]` : '';
  const zonaPart = it.zona || 'Sin zona';
  const calcPart = it.calculo ? ` (${it.calculo})` : '';
  return `
    <div class="px-2 py-1 flex items-center justify-between gap-2">
      <div class="min-w-0 flex-1 truncate">
        <span class="font-extrabold text-slate-700">${escapeHtml(hora)}</span>
        <span class="text-slate-400"> · </span>
        <span class="font-bold text-slate-900">${escapeHtml(it.usuario || 'Op')}${escapeHtml(aliasPart)}</span>
        <span class="text-slate-400"> · </span>
        <span class="text-slate-600">${escapeHtml(zonaPart)}</span>
      </div>
      <div class="shrink-0 font-black text-green-800 tabular-nums">
        ${escapeHtml(formatQty(it.cantidad))}<span class="text-[9.5px] font-bold text-slate-500">${escapeHtml(calcPart)}</span>
      </div>
    </div>`;
}

function renderPinnedLogBanner() {
  const banner = document.getElementById('pinned-log-banner');
  const summaryEl = document.getElementById('pinned-log-summary');
  const listEl = document.getElementById('pinned-log-list');
  const chevEl = document.getElementById('pinned-log-chevron');

  if (!state.pinned || !state.pinned.logData || state.pinned.logData.tomas <= 0) {
    banner.classList.add('hidden');
    return;
  }

  const log = state.pinned.logData;
  const labelTomas = log.tomas === 1 ? '1 toma' : `${log.tomas} tomas`;
  summaryEl.textContent = `Ya contado: ${formatQty(log.total)} (${labelTomas})`;
  listEl.innerHTML = (log.items || []).map(formatLogItemRowHtml).join('');

  if (state.pinned.logExpanded) {
    listEl.classList.remove('hidden');
    chevEl.textContent = '▴';
  } else {
    listEl.classList.add('hidden');
    chevEl.textContent = '▾';
  }

  banner.classList.remove('hidden');
}

function renderLogModalContent(res) {
  const sub = document.getElementById('modal-log-subtitle');
  const body = document.getElementById('modal-log-body');

  const pendingForCode = state.modalLogCodigo ? (getPendingByCode()[state.modalLogCodigo] || null) : null;
  let pendingHtml = '';
  if (pendingForCode && pendingForCode.items.length > 0) {
    pendingHtml = pendingForCode.items.map((tx) => `
      <div class="px-2 py-1 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-2">
        <div class="min-w-0 flex-1 truncate">
          <span class="font-black text-amber-800">⏳ Pendiente</span>
          <span class="text-slate-400"> · </span>
          <span class="font-semibold text-slate-700">${escapeHtml(tx.zona || 'Sin zona')}</span>
          ${tx.lastError ? `<div class="text-[9.5px] font-bold text-red-700 truncate">⚠ ${escapeHtml(tx.lastError)}</div>` : ''}
        </div>
        <div class="shrink-0 font-black text-amber-800 tabular-nums">${escapeHtml(formatQty(tx.cantidad))}</div>
      </div>`).join('');
  }

  if (!res || res.tomas <= 0) {
    sub.textContent = pendingForCode
      ? `Sin confirmar en Sheet · ⏳ ${formatQty(pendingForCode.t)} pendiente`
      : 'Aún sin tomas registradas en este bloque';
    body.innerHTML = pendingHtml || '<div class="p-3 text-center text-slate-500 font-semibold">Sin registros activos para este código.</div>';
    return;
  }

  const labelTomas = res.tomas === 1 ? '1 toma' : `${res.tomas} tomas`;
  const pendSuffix = pendingForCode ? ` · ⏳ +${formatQty(pendingForCode.t)} pend.` : '';
  sub.textContent = `Sheet: ${formatQty(res.total)} (${labelTomas})${pendSuffix}`;
  body.innerHTML = pendingHtml + (res.items || []).map(formatLogItemRowHtml).join('');
}

/* ============================================================================
 * 7. AUTENTICACIÓN Y RENDERIZADO DE CABECERA, FILTROS Y TABLA COMPACTA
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

  // Guardar alias de equipo si fue ingresado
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
    indexCatalog(Array.isArray(data.catalogo) ? data.catalogo : []);

    await persistCatalogCache();
    enterMainApp();
    // Vaciar cola pendiente primero (si existe) y refrescar avance liviano exacto
    await processTxQueue(false);
    fetchResumenBloque(true);
  } catch (err) {
    const cachedSessionRaw = localStorage.getItem(STORAGE_KEYS.SESSION);
    const cachedCatalog = await idbGet('catalogo_cache');
    if (cachedSessionRaw && cachedCatalog && !navigator.onLine) {
      const cachedSession = JSON.parse(cachedSessionRaw);
      if (cachedSession.pin === cleanPin) {
        state.apiUrl = apiUrl;
        state.session = cachedSession;
        state.familias = cachedCatalog.familias || [];
        state.colaReconteo = cachedCatalog.cola_reconteo || [];
        state.acumuladoMap = normalizeServerMap(cachedCatalog.acumulado_map || {});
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
  renderFilterChips();
  switchTab('conteo');
  startResumenPolling();
}

function renderHeader() {
  const { almacen, rol, usuario, bloque_activo } = state.session;
  const meta = getStoreMeta(almacen, rol);

  const header = document.getElementById('top-header');
  header.className = `shrink-0 ${meta.headerClass} text-white px-2 py-1 shadow-sm`;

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

  // Respetar array familias intacto del backend (sin split por comas)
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

function renderFilterChips() {
  const counts = computeFilterCounts();
  const labels = {
    todos: `Todos (${counts.todos})`,
    pendientes: `Pendientes (${counts.pendientes})`,
    contados: `Ya contados (${counts.contados})`
  };

  document.querySelectorAll('#filter-chips-bar .filter-chip').forEach((btn) => {
    const mode = btn.getAttribute('data-filter');
    btn.textContent = labels[mode] || mode;
    if (mode === state.activeFilter) {
      btn.className = 'filter-chip flex-1 h-7 px-1.5 rounded border border-slate-900 bg-slate-900 text-white text-[10.5px] font-black truncate';
    } else {
      btn.className = 'filter-chip flex-1 h-7 px-1.5 rounded border border-slate-300 bg-white active:bg-slate-200 text-slate-800 text-[10.5px] font-extrabold truncate';
    }
  });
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
    btnConteo.className = 'shrink-0 h-7 px-2 rounded bg-white text-slate-900 border border-slate-400 text-[10px] font-extrabold uppercase';
    btnReconteo.className = 'shrink-0 h-7 px-2 rounded bg-red-700 text-white text-[10px] font-black uppercase border border-slate-900';
    renderReconteoList();
  } else {
    viewReconteo.classList.add('hidden');
    viewConteo.classList.remove('hidden');
    btnConteo.className = 'shrink-0 h-7 px-2 rounded bg-slate-900 text-white text-[10px] font-extrabold uppercase';
    if (state.colaReconteo.length > 0) {
      btnReconteo.className = 'shrink-0 h-7 px-2 rounded bg-red-600 active:bg-red-700 text-white text-[10px] font-black uppercase border border-red-800';
    }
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

function renderTable() {
  const container = document.getElementById('view-conteo');
  if (!container || !state.session) return;

  const pendingByCode = getPendingByCode();
  const isSupervisor = state.session.rol === 'SUPERVISOR';
  const verStock = state.session.ver_stock === true;
  const res = queryCatalogView();
  const vp = state.voicePending;
  const hasVoiceQty = Boolean(vp && vp.quantity !== null && !isNaN(Number(vp.quantity)));
  const qtyNum = hasVoiceQty ? roundNum(Number(vp.quantity), 4) : null;

  let html = '';

  // Encabezado liviano de contexto de resultados
  const nivelLabel = state.includeAllMaestro ? 'Todo el Maestro' : 'Nivel 1';
  const relaxTag = res.isRelaxed ? ' · Parcial' : '';
  const queryTitle = state.searchQuery
    ? `"${state.searchQuery}" (${res.totalMatches})`
    : `${state.familiaActiva === 'TODAS' ? 'Catálogo' : state.familiaActiva} (${res.totalMatches})`;

  html += `
    <div class="flex items-center justify-between gap-1 px-0.5">
      <span class="text-[10.5px] font-black text-slate-600 truncate">${escapeHtml(queryTitle)}</span>
      <span class="shrink-0 text-[9.5px] font-extrabold bg-slate-200 text-slate-800 px-1.5 py-0.5 rounded">${nivelLabel}${relaxTag}</span>
    </div>`;

  if (res.results.length === 0) {
    html += `
      <div class="border border-slate-300 bg-slate-50 rounded-lg px-3 py-4 text-center space-y-1">
        <p class="text-[12px] font-black text-slate-900">Sin coincidencias en ${nivelLabel}</p>
        <p class="text-[10.5px] font-semibold text-slate-600">
          ${!state.includeAllMaestro ? 'Toca "Buscar en todo el Maestro" o cambia el filtro.' : 'Puedes registrarlo con "+ Sin código".'}
        </p>
      </div>`;
  } else {
    html += `
      <div class="border border-slate-300 rounded-lg overflow-hidden bg-white">
        <table class="w-full table-fixed border-collapse">
          <thead>
            <tr class="bg-slate-100 border-b border-slate-300 text-[10px] font-extrabold uppercase tracking-wider text-slate-600">
              <th class="text-left px-2 py-1">Producto</th>
              ${verStock ? `<th class="text-right px-1.5 py-1 ${isSupervisor ? 'w-[58px]' : 'w-[46px]'}">Sist.</th>` : ''}
              <th class="text-right px-1.5 py-1 ${hasVoiceQty ? 'w-[106px]' : 'w-[84px]'}">Cont.</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-200">`;

    res.results.forEach((item, idx) => {
      const acum = state.acumuladoMap[item.c];
      const hasConfirmed = Boolean(acum && Number(acum.n) > 0);
      const pend = pendingByCode[item.c] || null;
      const isExactRow = idx === 0 && res.topExact;
      const isPinnedRow = state.pinned && state.pinned.item.c === item.c;

      const rowBg = isPinnedRow
        ? 'bg-green-50 border-l-4 border-l-green-700'
        : (isExactRow
          ? 'bg-blue-50/90 border-l-4 border-l-blue-700'
          : (pend ? 'bg-amber-50/60' : (item.st === 0 ? 'bg-slate-50/70' : 'bg-white')));

      const microParts = [item.c, item.m, item.u].filter(Boolean).join(' · ');
      const sistText = verStock ? formatStockSistema(item, isSupervisor) : '';

      let contHtml = '';
      if (hasConfirmed && !pend) {
        const tomasSub = acum.n > 1 ? `<div class="text-[9px] font-bold text-blue-700 leading-none">${acum.n}t</div>` : '';
        contHtml = `<div class="text-[12px] font-black text-green-800 tabular-nums leading-tight">${escapeHtml(formatQty(acum.t))}</div>${tomasSub}`;
      } else if (hasConfirmed && pend) {
        const pendIcon = pend.hasError ? '⚠' : '⏳';
        const pendColor = pend.hasError ? 'text-red-700' : 'text-amber-700';
        const tomasLabel = acum.n > 1 ? `${acum.n}t ` : '';
        contHtml = `<div class="text-[11.5px] font-black text-green-800 tabular-nums leading-tight">${escapeHtml(formatQty(acum.t))}</div><div class="text-[9px] font-black ${pendColor} tabular-nums leading-none">${tomasLabel}${pendIcon}+${escapeHtml(formatQty(pend.t))}</div>`;
      } else if (!hasConfirmed && pend) {
        const pendIcon = pend.hasError ? '⚠' : '⏳';
        const pendColor = pend.hasError ? 'text-red-700' : 'text-amber-700';
        const pendTomas = pend.n > 1 ? `<div class="text-[9px] font-bold ${pendColor} leading-none">${pend.n}p</div>` : '';
        contHtml = `<div class="text-[11.5px] font-black ${pendColor} tabular-nums leading-tight whitespace-nowrap">${pendIcon}${escapeHtml(formatQty(pend.t))}</div>${pendTomas}`;
      } else {
        contHtml = `<div class="text-[12px] font-black text-slate-400 tabular-nums leading-tight">-</div>`;
      }

      const photoBtnHtml = item.ft === 1
        ? `<button type="button" data-action="view-photo" data-code="${escapeHtml(item.c)}" title="Ver foto" class="h-7 w-7 rounded border border-green-600 bg-green-50 active:bg-green-100 text-green-800 text-[10.5px] font-black inline-flex items-center justify-center shrink-0">✓</button>`
        : `<button type="button" data-action="take-photo" data-code="${escapeHtml(item.c)}" title="Tomar foto" class="h-7 w-7 rounded border border-amber-500 bg-amber-100 active:bg-amber-200 text-amber-950 text-[11.5px] inline-flex items-center justify-center shrink-0">📷</button>`;

      const quickSaveHtml = hasVoiceQty
        ? `<button type="button" data-action="quick-save-voice" data-code="${escapeHtml(item.c)}" title="Guardar directo" class="h-7 px-1.5 rounded bg-green-700 active:bg-green-800 text-white text-[10px] font-black tabular-nums shrink-0">✓${escapeHtml(formatQty(qtyNum))}</button>`
        : '';

      const priceTagHtml = isSupervisor
        ? `<button type="button" data-action="suggest-price" data-code="${escapeHtml(item.c)}" class="px-1 rounded bg-slate-900 text-amber-300 text-[9px] font-black shrink-0">S/</button>`
        : '';

      const statusMicroBadge = hasConfirmed
        ? '<span class="shrink-0 bg-green-600 text-white px-1 rounded text-[9px] font-black">✓</span>'
        : (pend
          ? `<span class="shrink-0 ${pend.hasError ? 'bg-red-600' : 'bg-amber-500'} text-white px-1 rounded text-[9px] font-black">${pend.hasError ? '⚠' : '⏳'}</span>`
          : '');

      html += `
            <tr data-action="select-row" data-code="${escapeHtml(item.c)}" class="${rowBg} active:bg-slate-100 cursor-pointer">
              <td class="px-2 py-1 align-middle">
                <div class="text-[12px] leading-[1.18] font-bold text-slate-900 line-clamp-2">
                  ${isExactRow ? '<span class="text-blue-700 font-black mr-0.5">★</span>' : ''}${escapeHtml(item.d)}
                </div>
                <div class="text-[10px] leading-[1.2] font-semibold text-slate-500 truncate mt-0.5 flex items-center gap-1">
                  ${statusMicroBadge}
                  <span class="truncate">${escapeHtml(microParts)}</span>
                  ${item.a === 0 ? '<span class="shrink-0 bg-red-600 text-white px-1 rounded text-[9px] font-black">INACT</span>' : ''}
                  ${item.st === 0 ? '<span class="shrink-0 bg-slate-200 text-slate-700 px-1 rounded text-[9px] font-extrabold">M</span>' : ''}
                  ${priceTagHtml}
                </div>
              </td>
              ${verStock ? `<td class="px-1.5 py-1 text-right align-middle text-[11.5px] font-semibold text-slate-400 tabular-nums whitespace-nowrap">${escapeHtml(sistText)}</td>` : ''}
              <td class="px-1.5 py-1 text-right align-middle">
                <div class="flex items-center justify-end gap-1">
                  ${quickSaveHtml}
                  <button
                    type="button"
                    data-action="open-log"
                    data-code="${escapeHtml(item.c)}"
                    title="Ver tomas del producto"
                    class="min-w-[28px] text-right px-0.5 py-0.5 rounded active:bg-blue-100"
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

  // Controles compactos al pie: Ver más + Buscar en todo el Maestro + Sin código
  const remaining = res.totalMatches - res.results.length;
  html += `<div class="flex flex-wrap items-center gap-1 pt-0.5 pb-1">`;
  if (remaining > 0) {
    html += `
      <button type="button" data-action="show-more" class="h-7 px-2.5 rounded border border-slate-400 bg-white active:bg-slate-100 text-slate-800 text-[10.5px] font-extrabold">
        Ver más (+${remaining})
      </button>`;
  }
  if (!state.includeAllMaestro) {
    const extraLabel = res.hiddenMaestroCount > 0 ? ` (+${res.hiddenMaestroCount})` : '';
    html += `
      <button type="button" data-action="expand-maestro" class="flex-1 min-w-[145px] h-7 px-2 rounded border border-blue-700 bg-blue-50 active:bg-blue-100 text-blue-900 text-[10.5px] font-black">
        🔍 Buscar en todo el Maestro${extraLabel}
      </button>`;
  } else {
    html += `
      <button type="button" data-action="collapse-maestro" class="h-7 px-2 rounded border border-slate-400 bg-slate-100 text-slate-800 text-[10.5px] font-extrabold">
        Solo Nivel 1
      </button>`;
  }
  html += `
    <button type="button" data-action="open-sin-codigo" class="h-7 px-2 rounded border border-dashed border-slate-500 bg-white active:bg-slate-100 text-slate-700 text-[10.5px] font-black">
      + Sin código
    </button>
  </div>`;

  container.innerHTML = html;
}

function renderReconteoList() {
  const container = document.getElementById('view-reconteo');
  if (state.colaReconteo.length === 0) {
    container.innerHTML = `
      <div class="border border-green-500 bg-green-50 rounded-lg p-3 text-center space-y-1">
        <p class="text-sm font-black text-green-900">✓ Sin reconteos pendientes</p>
        <p class="text-[11px] font-bold text-green-800">Todos los ítems de la cola han sido recontados.</p>
      </div>`;
    return;
  }

  let html = `
    <div class="bg-red-50 border border-red-300 rounded-lg px-2 py-1">
      <p class="text-[10.5px] font-black text-red-900 uppercase">Cola de Reconteo Ciego (${state.colaReconteo.length})</p>
      <p class="text-[10px] font-bold text-red-800">Toca una fila para abrir Ronda 2 (sin cantidades previas).</p>
    </div>
    <div class="border border-red-300 rounded-lg overflow-hidden divide-y divide-slate-200 bg-white">`;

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
        class="w-full text-left px-2 py-1.5 active:bg-red-50 flex items-center justify-between gap-2"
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
 * 8. PASO 2: PRODUCTO FIJADO, CHIPS DE ZONA Y TECLADO 123 (CERO BORRADOR FANTASMA)
 * ============================================================================ */

function renderZonasChips() {
  const container = document.getElementById('pinned-zonas-chips');
  if (!container) return;
  let html = '';
  state.zonas.forEach((z) => {
    const active = z === state.zonaActiva;
    const cls = active
      ? 'bg-slate-900 border-slate-900 text-white'
      : 'bg-white border-slate-300 text-slate-800 active:bg-slate-200';
    html += `<button type="button" data-zona-chip="${escapeHtml(z)}" class="shrink-0 h-6 px-2 rounded border text-[10px] font-black ${cls}">${escapeHtml(z)}</button>`;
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
      decWarning = `⚠ Unidad ${item.u} solo admite enteros. Corrige ${formatQty(q)}.`;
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
    audioTexto,
    logData: null,
    logExpanded: false
  };

  if (state.activeTab !== 'conteo') {
    switchTab('conteo');
  }

  renderPinnedPanel();
  renderTable();

  // Disparar log_producto en segundo plano (~0.5s) sin bloquear el teclado
  fetchLogProducto(item.c, 'pinned');
}

function unpinProduct() {
  state.pinned = null;
  state.keypadOpen = false;
  renderPinnedPanel();
  renderDockMode();
  renderTable();
}

function parseDraftNumber(draftStr) {
  const s = String(draftStr || '').trim();
  if (!s || s === '.' || s === '-' || s === '-.') return null;
  const n = Number(s);
  return isNaN(n) ? null : n;
}

function getPinnedEffectiveTotal() {
  if (!state.pinned) return 0;
  let total = state.pinned.partials.reduce((acc, p) => acc + p.value, 0);
  const d = parseDraftNumber(state.pinned.draft);
  if (d !== null) total += d;
  return roundNum(total, 4);
}

function commitDraftAsPartial(sign = 1) {
  if (!state.pinned) return false;
  const n = parseDraftNumber(state.pinned.draft);
  if (n === null || n === 0) return false;
  state.pinned.partials.push({ id: generateUUID(), value: roundNum(Math.abs(n) * sign, 4), formula: '' });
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
    state.pinned.decWarning = `⚠ Unidad ${item.u} no admite decimales (dec=0). Total: ${formatQty(total)}.`;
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
    updateVoiceButtonsUI();
    renderDockMode();
    return;
  }

  const { item, ronda, ubicacionesRonda1, condicion, partials, draft, decWarning } = state.pinned;
  const total = getPinnedEffectiveTotal();
  const isSupervisor = state.session && state.session.rol === 'SUPERVISOR';

  panel.classList.remove('hidden');
  btnOpenKeypad.classList.remove('hidden');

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

  const photoBtn = document.getElementById('btn-pinned-photo');
  if (item.ft === 1) {
    photoBtn.textContent = '✓ Foto';
    photoBtn.className = 'h-7 px-1.5 rounded border border-green-600 bg-white text-green-900 text-[10px] font-black flex items-center justify-center';
  } else {
    photoBtn.textContent = '📷 Foto';
    photoBtn.className = 'h-7 px-1.5 rounded border border-amber-500 bg-amber-100 text-amber-950 text-[10px] font-black flex items-center justify-center';
  }

  const priceBtn = document.getElementById('btn-pinned-price');
  if (isSupervisor) priceBtn.classList.remove('hidden');
  else priceBtn.classList.add('hidden');

  renderPinnedLogBanner();

  const warnEl = document.getElementById('pinned-dec-warning');
  if (decWarning) {
    warnEl.textContent = decWarning;
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  document.querySelectorAll('#pinned-condiciones .cond-btn').forEach((btn) => {
    const val = btn.getAttribute('data-cond');
    if (val === condicion) {
      const style = val === 'BUENO' ? 'bg-green-700 border-green-900 text-white' : 'bg-amber-600 border-amber-900 text-white';
      btn.className = `cond-btn h-6 rounded border text-[10px] font-black ${style}`;
    } else {
      btn.className = 'cond-btn h-6 rounded border border-slate-300 bg-white text-slate-800 text-[10px] font-black';
    }
  });

  const partialsEl = document.getElementById('pinned-partials');
  if (partials.length === 0 && !draft) {
    partialsEl.innerHTML = '<span class="text-[10.5px] font-semibold text-slate-400">Dicta cantidad o toca 123...</span>';
  } else {
    let pHtml = '';
    partials.forEach((p) => {
      const sign = p.value >= 0 ? '+' : '-';
      const chipColor = p.value >= 0 ? 'bg-green-100 border-green-600 text-green-950' : 'bg-red-100 border-red-500 text-red-950';
      const label = `${sign}${formatQty(Math.abs(p.value))}${p.formula ? ' (' + p.formula + ')' : ''} ×`;
      pHtml += `<button type="button" data-remove-partial="${escapeHtml(p.id)}" class="h-6 px-2 rounded-full border ${chipColor} text-[10.5px] font-black active:scale-95">${escapeHtml(label)}</button>`;
    });
    if (draft) {
      pHtml += `<span class="h-6 px-2 rounded-full border border-dashed border-blue-600 bg-blue-50 text-blue-900 text-[10.5px] font-black inline-flex items-center">+${escapeHtml(draft)}</span>`;
    }
    partialsEl.innerHTML = pHtml;
  }

  document.getElementById('pinned-total-display').textContent = formatQty(total);

  if (total !== 0 || ronda >= 2) {
    btnQuickSave.classList.remove('hidden');
    btnQuickSave.textContent = `✓ ${formatQty(total)}`;
  } else {
    btnQuickSave.classList.add('hidden');
  }

  document.getElementById('keypad-draft-display').textContent = draft || '0';
  document.getElementById('btn-keypad-dot').disabled = item.dec === 0;
  document.getElementById('btn-keypad-save').textContent = `✓ Guardar ${formatQty(total)}`;

  renderZonasChips();
  updateVoiceButtonsUI();
  renderDockMode();
}

function renderDockMode() {
  const dockNormal = document.getElementById('dock-normal');
  const dockKeypad = document.getElementById('dock-keypad');
  if (state.pinned && state.keypadOpen) {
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
    if (state.pinned.draft === '0') state.pinned.draft = key;
    else if (state.pinned.draft.length < 10) state.pinned.draft += key;
  }

  checkPinnedDecimalWarning();
  renderPinnedPanel();
}

/* ============================================================================
 * 9. GUARDADO OPTIMISTA (CERO ESPERAS + client_tx_id + COLA localStorage)
 * ============================================================================ */

function saveCountOptimistic({ item, cantidad, condicion = 'BUENO', ronda = 1, formula = '', audioTexto = '' }) {
  if (!state.session) return;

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
    fecha_hora: nowPeruString(),
    device_id: state.deviceId,
    device_alias: state.deviceAlias || state.deviceId,
    device_info: state.deviceInfo || ''
  };

  // 1. Guardar en cola persistente localStorage (sin contaminar state.acumuladoMap confirmado)
  //    La tabla mostrará ⏳ en ámbar hasta que el servidor confirme el guardado real.
  state.txQueue.push(record);
  saveTxQueue();

  // Si es reconteo ronda >= 2, quitar de la lista visual local de reconteos pendientes
  if (ronda >= 2) {
    state.colaReconteo = state.colaReconteo.filter((r) => r.codigo !== item.c);
    renderReconteoTabBadge();
    if (state.activeTab === 'reconteo') renderReconteoList();
  }

  // 2. Limpiar buscador, cerrar Paso 2 y dejar app lista al instante
  clearSearchState();
  state.pinned = null;
  state.keypadOpen = false;
  renderPinnedPanel();
  renderFilterChips();
  renderTable();

  playBeep('success');
  vibrate([30, 25, 30]);
  showToast(`⏳ Enviando ${formatQty(qty)} ${item.u} (${item.c}) · ${zona}`, {
    uuid: txId,
    codigo: item.c
  });

  // 3. Enviar cola en segundo plano sin bloquear
  processTxQueue(false);
}

function savePinnedProduct(forceZeroReconteo = false) {
  if (!state.pinned) return;
  const { item, ronda, condicion, audioTexto } = state.pinned;

  if (forceZeroReconteo && ronda >= 2) {
    saveCountOptimistic({ item, cantidad: 0, condicion, ronda, formula: 'CONFIRMAR_0', audioTexto });
    return;
  }

  // Absorber borrador automáticamente (cero borrador fantasma)
  if (state.pinned.draft) {
    commitDraftAsPartial(1);
  }

  const total = getPinnedEffectiveTotal();
  const formulaStr = state.pinned.partials.length > 1
    ? state.pinned.partials.map((p, idx) => (idx === 0 ? formatQty(p.value) : (p.value >= 0 ? '+' + formatQty(p.value) : formatQty(p.value)))).join('')
    : (state.pinned.partials[0] ? state.pinned.partials[0].formula : '');

  saveCountOptimistic({ item, cantidad: total, condicion, ronda, formula: formulaStr, audioTexto });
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
      await fetchResumenBloque(true);
    } catch (err) {
      playBeep('error');
      showToast('Error al anular en servidor: ' + err.message);
      return;
    }
  }

  renderFilterChips();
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

  if (undoPayload) undoBtn.classList.remove('hidden');
  else undoBtn.classList.add('hidden');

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
  state.searchQuery = '';
  state.searchExactCode = null;
  state.resultLimit = 10;
  state.voicePending = null;
  const input = document.getElementById('search-input');
  if (input) input.value = '';
  const clearBtn = document.getElementById('btn-clear-search');
  if (clearBtn) clearBtn.classList.add('hidden');
  showLiveVoiceBar('');
}

/* ============================================================================
 * 10. MOTOR DE VOZ HÍBRIDO (WEB SPEECH API LOCAL + RESPALDO IA 16kbps)
 * ============================================================================ */

function updateVoiceButtonsUI() {
  const btnFast = document.getElementById('btn-voice-fast');
  const iconFast = document.getElementById('voice-fast-icon');
  const labelFast = document.getElementById('voice-fast-label');
  const btnIA = document.getElementById('btn-voice-ia');
  const labelIA = document.getElementById('voice-ia-label');

  // Si el navegador no soporta Web Speech API (ej. iOS Safari), el botón principal usa IA
  if (!state.speechSupported) {
    btnIA.classList.add('hidden');
    if (state.isRecordingIA) {
      btnFast.className = 'flex-1 h-10 px-2.5 rounded-lg bg-red-600 text-white text-[12px] font-black flex items-center justify-center gap-1 ptt-recording';
      iconFast.textContent = '🔴';
      labelFast.textContent = 'GRABANDO IA... TOCA';
    } else if (state.isInterpretingIA) {
      btnFast.className = 'flex-1 h-10 px-2.5 rounded-lg bg-slate-700 text-white text-[12px] font-black flex items-center justify-center gap-1';
      iconFast.textContent = '⏳';
      labelFast.textContent = 'INTERPRETANDO...';
    } else {
      btnFast.className = 'flex-1 h-10 px-2.5 rounded-lg bg-indigo-700 active:bg-indigo-800 text-white text-[12px] font-black flex items-center justify-center gap-1 shadow-sm';
      iconFast.textContent = '🎤';
      labelFast.textContent = state.pinned ? 'DICTAR CANTIDAD (IA)' : 'HABLAR (VOZ IA)';
    }
    return;
  }

  // Navegador con Web Speech API: botón principal rápido + botón secundario IA
  btnIA.classList.remove('hidden');

  if (state.isListeningFast) {
    btnFast.className = 'flex-1 h-10 px-2.5 rounded-lg bg-red-600 text-white text-[12px] font-black flex items-center justify-center gap-1 ptt-recording';
    iconFast.textContent = '🔴';
    labelFast.textContent = 'ESCUCHANDO...';
  } else {
    btnFast.className = 'flex-1 h-10 px-2.5 rounded-lg bg-blue-700 active:bg-blue-800 text-white text-[12px] font-black flex items-center justify-center gap-1 shadow-sm';
    iconFast.textContent = '🎤';
    labelFast.textContent = state.pinned ? 'DICTAR CANTIDAD' : 'VOZ RÁPIDA';
  }

  if (state.isRecordingIA) {
    btnIA.className = 'shrink-0 h-10 px-2.5 rounded-lg bg-red-600 text-white text-[11.5px] font-black flex items-center justify-center gap-1 ptt-recording';
    labelIA.textContent = 'STOP';
  } else if (state.isInterpretingIA) {
    btnIA.className = 'shrink-0 h-10 px-2.5 rounded-lg bg-slate-700 text-white text-[11.5px] font-black flex items-center justify-center gap-1';
    labelIA.textContent = '...';
  } else {
    btnIA.className = 'shrink-0 h-10 px-2.5 rounded-lg bg-indigo-700 active:bg-indigo-800 text-white text-[11.5px] font-black flex items-center justify-center gap-1';
    labelIA.textContent = 'IA';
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
      // Filtrado instantáneo en vivo mientras habla si no hay producto fijado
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
    // Mono comprimido a 16 kbps para reducir 4x el peso y acelerar la subida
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

  // Comandos sobre producto fijado (Paso 2)
  if (state.pinned) {
    if (intencion === 'CONFIRMAR') {
      savePinnedProduct(false);
      return;
    }
    if (intencion === 'BORRAR_ULTIMO') {
      if (state.pinned.draft) state.pinned.draft = '';
      else if (state.pinned.partials.length > 0) state.pinned.partials.pop();
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('stop');
      return;
    }
    if (intencion === 'SUMAR' && cantidad !== null) {
      if (condicion !== 'BUENO') state.pinned.condicion = condicion;
      state.pinned.partials.push({ id: generateUUID(), value: roundNum(Math.abs(cantidad), 4), formula: calculo });
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('success');
      showLiveVoiceBar(`🎤 +${formatQty(cantidad)}${calculo ? ' (' + calculo + ')' : ''}`);
      return;
    }
    if (intencion === 'RESTAR' && cantidad !== null) {
      state.pinned.partials.push({ id: generateUUID(), value: -roundNum(Math.abs(cantidad), 4), formula: calculo });
      state.pinned.audioTexto = [state.pinned.audioTexto, transcripcion].filter(Boolean).join(' | ');
      checkPinnedDecimalWarning();
      renderPinnedPanel();
      playBeep('stop');
      showLiveVoiceBar(`🎤 -${formatQty(cantidad)}`);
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
      showLiveVoiceBar(`🎤 Total = ${formatQty(cantidad)}`);
      return;
    }
  } else if (intencion === 'BORRAR_ULTIMO' && state.lastSavedForUndo) {
    undoLastSavedCount();
    return;
  }

  // Búsqueda en tabla (Caso A con cantidad o Caso B solo producto)
  if (codigo_explicitado || busqueda) {
    state.searchQuery = busqueda || codigo_explicitado;
    state.searchExactCode = codigo_explicitado;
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

    // Si hay coincidencia exacta única (código exacto o 1 resultado), pre-seleccionar y disparar log_producto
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
 * 11. FOTOS COLABORATIVAS (CANVAS 1024px JPEG 0.72) Y MODALES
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

/* ============================================================================
 * 12. HELPERS DE LOGIN UI Y EVENT LISTENERS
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
  state.keypadOpen = false;
  clearSearchState();
  localStorage.removeItem(STORAGE_KEYS.SESSION);

  const pinInput = document.getElementById('login-pin');
  if (pinInput) { pinInput.value = ''; pinInput.type = 'password'; }
  document.getElementById('btn-toggle-pin').textContent = '👁';
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
}

function bindEvents() {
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

  // Refresco liviano de avance (resumen_bloque): primero vacía cola si existe, luego lee verdad del Sheet
  document.getElementById('btn-refresh-avance').addEventListener('click', async () => {
    if (!navigator.onLine) {
      showToast('Sin señal para consultar avance.');
      return;
    }
    if (state.txQueue.length > 0) await processTxQueue(false);
    await fetchResumenBloque(false);
  });

  document.getElementById('btn-sync-status').addEventListener('click', () => {
    if (!navigator.onLine) {
      const extra = state.lastTxError ? ' | Último error: ' + state.lastTxError : '';
      showToast('Sin conexión. Conteos guardados en local.' + extra);
      return;
    }
    if (state.txQueue.length > 0 && state.lastTxError) {
      showToast('Reintentando... último error: ' + state.lastTxError);
    }
    processTxQueue(true);
  });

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

  // --- Contexto y Filtros rápidos ---
  document.getElementById('select-familia').addEventListener('change', (e) => {
    state.familiaActiva = e.target.value;
    state.resultLimit = 10;
    localStorage.setItem(STORAGE_KEYS.FAMILIA_ACTIVA, state.familiaActiva);
    renderFilterChips();
    renderTable();
  });

  document.getElementById('filter-chips-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    state.activeFilter = btn.getAttribute('data-filter');
    state.resultLimit = 10;
    renderFilterChips();
    renderTable();
  });

  document.getElementById('btn-tab-conteo').addEventListener('click', () => switchTab('conteo'));
  document.getElementById('btn-tab-reconteo').addEventListener('click', () => switchTab('reconteo'));

  document.getElementById('btn-clear-voice-bar').addEventListener('click', () => {
    state.voicePending = null;
    showLiveVoiceBar('');
    renderTable();
  });

  document.getElementById('btn-toast-undo').addEventListener('click', undoLastSavedCount);

  // --- Buscador en vivo por teclado ---
  const searchInput = document.getElementById('search-input');
  const clearSearchBtn = document.getElementById('btn-clear-search');

  const applySearchInput = () => {
    const q = searchInput.value.trim();
    state.searchQuery = q;
    state.searchExactCode = null;
    state.resultLimit = 10;
    if (q) clearSearchBtn.classList.remove('hidden');
    else clearSearchBtn.classList.add('hidden');
    if (state.activeTab !== 'conteo') switchTab('conteo');
    renderTable();
  };

  searchInput.addEventListener('input', applySearchInput);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applySearchInput();
      searchInput.blur();
    }
  });

  clearSearchBtn.addEventListener('click', () => {
    clearSearchState();
    renderTable();
    searchInput.focus();
  });

  document.getElementById('btn-text-search').addEventListener('click', () => {
    applySearchInput();
    searchInput.blur();
  });

  // --- Motor de voz híbrido ---
  document.getElementById('btn-voice-fast').addEventListener('click', toggleFastSpeech);

  const btnIA = document.getElementById('btn-voice-ia');
  btnIA.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (state.isRecordingIA) {
      stopIARecording();
      return;
    }
    state.iaDownAt = Date.now();
    startIARecording();
  });
  btnIA.addEventListener('pointerup', (e) => {
    e.preventDefault();
    if (state.isRecordingIA && Date.now() - state.iaDownAt > 350) {
      stopIARecording();
    }
  });
  btnIA.addEventListener('pointercancel', () => {
    if (state.isRecordingIA && Date.now() - state.iaDownAt > 350) {
      stopIARecording();
    }
  });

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
      fetchLogProducto(code, 'modal');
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
      renderFilterChips();
      renderTable();
      return;
    }
    if (action === 'collapse-maestro') {
      state.includeAllMaestro = false;
      state.resultLimit = 10;
      renderFilterChips();
      renderTable();
      return;
    }
    if (action === 'open-sin-codigo') {
      openSinCodigoModal(state.searchQuery || '', state.voicePending ? String(state.voicePending.quantity) : '');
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

  // --- Paso 2 (Producto Fijado + Log + Zonas) ---
  document.getElementById('btn-unpin').addEventListener('click', unpinProduct);
  document.getElementById('btn-confirmar-cero').addEventListener('click', () => savePinnedProduct(true));

  document.getElementById('btn-toggle-pinned-log').addEventListener('click', () => {
    if (!state.pinned) return;
    state.pinned.logExpanded = !state.pinned.logExpanded;
    renderPinnedLogBanner();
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

  document.getElementById('pinned-partials').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-partial]');
    if (!btn || !state.pinned) return;
    const id = btn.getAttribute('data-remove-partial');
    state.pinned.partials = state.pinned.partials.filter((p) => p.id !== id);
    vibrate(15);
    checkPinnedDecimalWarning();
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

  document.getElementById('btn-save-zona').addEventListener('click', () => {
    const val = document.getElementById('input-nueva-zona').value.trim();
    if (!val) return;
    setOrAddZona(val);
    closeModal('modal-zona');
  });

  // --- Teclado exclusivo 123 ---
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

  // Identidad de dispositivo
  state.deviceId = getOrCreateDeviceId();
  state.deviceAlias = localStorage.getItem(STORAGE_KEYS.DEVICE_ALIAS) || '';
  state.deviceInfo = await detectDeviceInfo();

  document.getElementById('login-device-id').textContent = state.deviceId;
  if (state.deviceAlias) {
    document.getElementById('login-device-alias').value = state.deviceAlias;
  }

  // URL del servidor (vacía por defecto)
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

  // Zonas y familia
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
      state.acumuladoMap = normalizeServerMap(
        cachedCatalog.acumulado_map || cachedCatalog.acumulado_tienda || {}
      );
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
