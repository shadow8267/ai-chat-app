/* ============================================================
   image-cache.js — 生图结果的 objectURL 缓存
   ------------------------------------------------------------
   图片本体存在 IndexedDB 的 images store（Blob），界面只引用 id。
   这里统一维护 id -> objectURL，供「生图页」与「对话消息里的图片」共用：
   同一张图不会被创建多个 objectURL，删除时也不会漏释放。
   ============================================================ */

import { getStoredImage } from './conversation-store.js?v=1213';

const urls = new Map();     // id -> objectURL
const loading = new Map();  // id -> Promise<url>

/** 同步取。没有缓存时返回空串，调用方随后用 ensureImage 补上。 */
export function imageUrlSync(id) {
  return (id && urls.get(id)) || '';
}

/** 已经有 Blob 时直接登记（生成后立刻用）。 */
export function primeImage(id, blob) {
  if (!id || !blob) return '';
  let url = urls.get(id);
  if (!url) {
    url = URL.createObjectURL(blob);
    urls.set(id, url);
  }
  return url;
}

export function releaseImage(id) {
  const url = id && urls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    urls.delete(id);
  }
}

export function releaseAllImages() {
  urls.forEach(url => URL.revokeObjectURL(url));
  urls.clear();
}

/** 异步取：缓存没有就从存储里读出来并登记。 */
export function ensureImage(id) {
  if (!id) return Promise.resolve('');
  const cached = urls.get(id);
  if (cached) return Promise.resolve(cached);
  const inflight = loading.get(id);
  if (inflight) return inflight;
  const task = getStoredImage(id)
    .then(record => (record?.blob ? primeImage(id, record.blob) : ''))
    .catch(() => '')
    .finally(() => loading.delete(id));
  loading.set(id, task);
  return task;
}
