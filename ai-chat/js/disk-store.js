import { workspaceHeaders } from './storage.js?v=1213';

export const desktop = location.protocol.startsWith('http') && location.hostname !== 'appassets.androidplatform.net';
const confirmed = new Map();

export async function disk(path, body, remote) {
  const headers = remote?.headers || workspaceHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`${remote?.url || ''}/api/data/${path}`, {
    headers, cache: 'no-store', method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  });
  if (res.status === 404 && path.startsWith('images?')) return null;
  const result = await res.json().catch(() => null);
  if (!res.ok || !result || (body && !result.ok)) throw new Error(result?.error || `存储请求失败 HTTP ${res.status}`);
  if (!body && result.storageVersion !== 2) throw new Error('请先重启电脑端新版服务');
  return result;
}

export async function readDisk() {
  const rows = Object.values((await disk('conversations')).conversations);
  confirmed.clear();
  for (const row of rows) confirmed.set(row.id, structuredClone(row));
  return rows;
}

export async function writeDelta(rows, deletes = [], backup = false) {
  if (!rows.length && !deletes.length) return;
  const upserts = Object.fromEntries(rows.map(row => [row.id, row]));
  const expected = Object.fromEntries([...Object.keys(upserts), ...deletes].map(id => [id, confirmed.get(id)]));
  await disk('conversations', { upserts, deletes, expected, backup });
  for (const row of rows) confirmed.set(row.id, structuredClone(row));
  for (const id of deletes) confirmed.delete(id);
}

export function replaceDisk(rows) {
  const keep = new Set(rows.map(row => row.id));
  return writeDelta(rows, [...confirmed.keys()].filter(id => !keep.has(id)), true);
}

export function mergeNew(source, destination) {
  const index = new Map(destination.map(row => [row.id, row]));
  const added = [];
  for (const row of source) {
    if (!row?.id || !Array.isArray(row.messages)) throw new Error('会话格式有误，已停止合并');
    let candidate = row;
    let n = 0;
    while (index.has(candidate.id) && JSON.stringify(index.get(candidate.id)) !== JSON.stringify(candidate)) {
      candidate = { ...row, id: `${row.id.slice(0, 95)}-copy-${++n}`, title: `${row.title || '新对话'}（冲突副本）` };
    }
    if (index.has(candidate.id)) continue;
    added.push(candidate);
    index.set(candidate.id, candidate);
  }
  return added;
}

export async function diskImage(id, remote) {
  const record = await disk(`images?id=${encodeURIComponent(id)}`, undefined, remote);
  if (!record) return null;
  const bytes = Uint8Array.from(atob(record.data), c => c.charCodeAt(0));
  return { ...record.meta, blob: new Blob([bytes], { type: record.meta.mime }) };
}

export async function saveDiskImage(record, remote) {
  const { blob, ...meta } = record;
  meta.mime ||= blob.type;
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  await disk('images', { meta, data }, remote);
  return record;
}

export async function migrateBrowserData(rows, ids, readImage) {
  const target = await readDisk();
  for (const id of ids) await saveDiskImage(await readImage(id));
  await writeDelta(mergeNew(rows, target), [], true);
}
