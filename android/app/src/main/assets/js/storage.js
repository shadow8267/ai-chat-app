/* ============================================================
   storage.js — 设置类数据的读写
   ------------------------------------------------------------
   桌面端（页面由 server.py 提供）：
     localStorage 只当「缓存」，真正的持久层是 <数据目录>/kv/<key>.json。
     每次写入在 800ms 防抖后同步到磁盘；启动时若本地为空（浏览器清过数据）
     就从磁盘回填 —— 这样 Chrome 清理站点数据不再等于丢设置。
   安卓 WebView（appassets 域）：没有本地服务，保持纯 localStorage。
   ============================================================ */

const USE_DISK = location.protocol.startsWith('http')
  && location.hostname !== 'appassets.androidplatform.net';

const pending = new Set();
let flushTimer = 0;

/**
 * 工作区标识：Chrome 与 Edge 各存一份数据，靠它区分目录。
 * 存在 localStorage 里，所以两个浏览器各自独立。
 */
export function getWorkspaceId() {
  let id = localStorage.getItem('ai_chat_workspace');
  if (!id) {
    id = /Edg\//.test(navigator.userAgent) ? 'edge' : 'chrome';
    localStorage.setItem('ai_chat_workspace', id);
  }
  return id;
}

/** 给 /api/data 请求用的头 */
export function workspaceHeaders(extra = {}) {
  return { ...extra, 'X-AI-Chat-Workspace': getWorkspaceId() };
}

/**
 * Read JSON from localStorage. Returns defaultValue if missing or corrupt.
 */
export function load(key, defaultValue = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw !== null ? JSON.parse(raw) : defaultValue;
  } catch {
    return defaultValue;
  }
}

/**
 * Write a JSON-serializable value to localStorage (and mirror it to disk).
 */
export function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    queueDiskWrite(key);
  } catch (e) {
    console.warn('localStorage write failed for', key, e);
  }
}

/**
 * Read a raw string from localStorage (no JSON parsing).
 */
export function loadRaw(key, defaultValue = '') {
  return localStorage.getItem(key) ?? defaultValue;
}

/**
 * Write a raw string to localStorage (and mirror it to disk).
 */
export function saveRaw(key, value) {
  try {
    localStorage.setItem(key, value);
    queueDiskWrite(key);
  } catch (e) {
    console.warn('localStorage write failed for', key, e);
  }
}

function queueDiskWrite(key) {
  if (!USE_DISK) return;
  pending.add(key);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flushPending, 800);
}

async function flushPending() {
  if (!pending.size) return;
  const keys = [...pending];
  pending.clear();
  const kv = {};
  for (const key of keys) {
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    try { kv[key] = JSON.parse(raw); } catch { kv[key] = raw; }
  }
  if (!Object.keys(kv).length) return;
  try {
    await fetch('/api/data/kv', {
      method: 'POST',
      headers: workspaceHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ kv }),
    });
  } catch {
    // 磁盘暂时写不进去（服务没起、网络抖动）：留着下次一起写
    for (const key of keys) pending.add(key);
  }
}

/**
 * 启动时从磁盘回填。只补「本地没有」的键 —— 本地的值更新，绝不反向覆盖。
 */
export async function restoreFromDisk() {
  if (!USE_DISK) return { restored: 0 };
  try {
    const res = await fetch('/api/data/kv', { cache: 'no-store', headers: workspaceHeaders() });
    if (!res.ok) return { restored: 0 };
    const { kv } = await res.json();
    let restored = 0;
    for (const [key, value] of Object.entries(kv || {})) {
      if (localStorage.getItem(key) !== null) continue;
      localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
      restored += 1;
    }
    return { restored };
  } catch {
    return { restored: 0 };
  }
}

/** 设置页据此显示「数据保存在哪」 */
export function isDiskBacked() {
  return USE_DISK;
}

/**
 * 兜底镜像：主题、阅读设置等地方是直接调 localStorage.setItem 的，
 * 绕过了上面的 save()。这里统一挂一层，保证它们也会落到磁盘。
 */
const nativeSetItem = Storage.prototype.setItem;
Storage.prototype.setItem = function setItemWithDiskMirror(key, value) {
  nativeSetItem.call(this, key, value);
  if (this === localStorage && String(key).startsWith('ai_chat_')) queueDiskWrite(key);
};
