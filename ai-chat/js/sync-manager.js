import { disk, diskImage, saveDiskImage, mergeNew, desktop, writeDelta } from './disk-store.js?v=1213';
import { getStoredImage, putStoredImage, enqueueConversationChanges, putStoredSnapshot } from './conversation-store.js?v=1213';
import { getConversations, getActiveConvId, flushConversationWrites } from './conversation-manager.js?v=1213';
import { load, save } from './storage.js?v=1213';
import { logEvent } from './logger.js?v=1213';

const SETTINGS_KEY = 'ai_chat_sync_settings';
const DEVICE_KEY = 'ai_chat_sync_device_id';

let settings = load(SETTINGS_KEY, {});
let busy = false;

function baseUrl() {
  return String(settings.serverUrl || '').trim().replace(/\/+$/, '');
}

function headers() {
  const result = { 'X-AI-Chat-Workspace': settings.workspace === 'edge' ? 'edge' : 'chrome', 'Content-Type': 'application/json' };
  const token = String(settings.token || '').trim();
  if (token) result['X-AI-Chat-Token'] = token;
  return result;
}

export function getSyncSettings() {
  return { ...settings, mode: settings.mode === 'push' ? 'push' : 'pull' };
}

export function isSyncEnabled() {
  return Boolean(settings.enabled && baseUrl());
}

export function getSyncServerUrl() {
  return baseUrl();
}

export function getSyncHeaders() {
  return headers();
}

export function saveSyncSettings(next) {
  settings = { ...settings, ...next, enabled: Boolean(next.enabled) };
  save(SETTINGS_KEY, settings);
}

/** 本机所有 ai_chat_* 设置（排除同步自身和设备 ID） */
function collectLocalSettings() {
  const kv = {};
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith('ai_chat_')) continue;
    if (key === SETTINGS_KEY || key === DEVICE_KEY || /workspace|device_logs|conversations|snapshots|sync/.test(key)) continue;
    const raw = localStorage.getItem(key);
    try { kv[key] = JSON.parse(raw); } catch { kv[key] = raw; }
  }
  return kv;
}

async function transfer(push) {
  if (!isSyncEnabled() || busy) throw new Error('请检查同步设置或等待上次同步完成');
  busy = true;
  const remote = { url: baseUrl(), headers: headers() };
  try {
    await flushConversationWrites();
    const local = structuredClone(getConversations());
    const payload = await disk('all', undefined, remote);
    const other = Object.values(payload.conversations);
    const source = push ? local : other;
    const added = mergeNew(source, push ? other : local);
    const ids = new Set();
    for (const conv of source) for (const msg of conv.messages) {
      if (msg.imageId) ids.add(msg.imageId);
      for (const ref of msg.images || []) if (ref.id) ids.add(ref.id);
    }
    const remoteIndex = new Map((await disk('images', undefined, remote)).images.map(item => [item.id, item]));
    let missing = 0;
    for (const id of ids) {
      const localImage = await getStoredImage(id);
      const meta = remoteIndex.get(id);
      if (meta && localImage) {
        const bytes = await localImage.blob.arrayBuffer();
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
        if (digest !== meta.sha256) throw new Error('图片编号冲突，已停止同步并保留双方原件');
      } else if (push && localImage) await saveDiskImage(localImage, remote);
      else if (!push && meta) await putStoredImage(await diskImage(id, remote));
      else if (!meta && !localImage) missing++;
    }
    const localKV = collectLocalSettings();
    const kv = Object.fromEntries(Object.entries(push ? localKV : payload.kv).filter(([key]) =>
      key.startsWith('ai_chat_') && !/workspace|device_logs|conversations|snapshots|sync|active_conv/.test(key) &&
      (push ? !Object.hasOwn(payload.kv, key) : localStorage.getItem(key) === null)));
    if (push) {
      await disk('all', { kv, upserts: Object.fromEntries(added.map(row => [row.id, row])), backup: true }, remote);
    } else {
      if (JSON.stringify(local) !== JSON.stringify(getConversations())) throw new Error('同步期间会话有变化，请重试');
      if (added.length) {
        if (desktop) await writeDelta(added, [], true);
        else {
          await putStoredSnapshot({ id: 'sync-' + Date.now(), createdAt: new Date().toISOString(), name: '同步前', data: { conversations: local, activeConv: getActiveConvId(), configs: load('ai_chat_configs', []), activeConfig: localStorage.getItem('ai_chat_active_config'), params: load('ai_chat_params', {}) } });
          await enqueueConversationChanges(added, new Set(added.map(row => row.id)));
        }
      }
      for (const [key, value] of Object.entries(kv)) localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    if (missing) window.alert(`有 ${missing} 张历史图片在两端均缺失，仅保留消息引用。`);
    logEvent('sync', push ? 'pushed' : 'pulled', { added: added.length, missing }, '手动合并');
    return { conversations: added.length, settings: Object.keys(kv).length };
  } finally { busy = false; }
}
export const syncNow = () => transfer(false);
export const pushSnapshot = () => transfer(true);
