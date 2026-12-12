/* ============================================================
   image-attachments.js — 图片附件的校验、入库与「附件条」组件
   ------------------------------------------------------------
   同一份逻辑服务三处：
     · 主页输入框（kind='attachment'）—— 识图 + 图生图的素材来源
     · 生图页参考图（kind='reference'）—— 图生图
     · 消息气泡里的回显（只读，不经过这里渲染）

   图片本体一律以 Blob 存进 IndexedDB（conversation-store 的 images store），
   这里只维护「顺序 + 元数据」，需要送给模型时才临时转 base64 —— 千万别
   把 base64 存进会话数据（历史上运行数据曾因此膨胀到 54MB）。
   ============================================================ */

import {
  generateId, isSupportedImage, normalizeImageMime,
  SUPPORTED_IMAGE_MIME, SUPPORTED_IMAGE_LABEL, MAX_IMAGE_ATTACHMENTS, MAX_ATTACHMENT_BYTES,
} from './constants.js?v=1213';
import { putStoredImage, deleteStoredImage, getStoredImage } from './conversation-store.js?v=1213';
import { primeImage, releaseImage } from './image-cache.js?v=1213';

export { SUPPORTED_IMAGE_LABEL, MAX_IMAGE_ATTACHMENTS, MAX_ATTACHMENT_BYTES };

/** base64 缓存：同一张图在一次会话里反复发给模型（历史回放）不必反复解码 */
const payloadCache = new Map();
const PAYLOAD_CACHE_MAX = 6;

/* ---------------- 基础工具 ---------------- */

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
}

/** 读实际像素尺寸；失败也不阻塞（返回 0×0） */
export async function probeImageSize(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close?.();
    return size;
  } catch {
    return { width: 0, height: 0 };
  }
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

/* ---------------- 从剪贴板 / 拖放里取图 ---------------- */

/**
 * 值不值得当候选图片收下。
 * type 明确时按白名单；type 缺失（安卓系统选择器常见）也放行 ——
 * 最终由 storeImageFile 读字节后用魔数定夺，别在这里静默丢掉用户的图。
 */
function keepAsCandidateImage(file) {
  if (!file) return false;
  if (!file.type) return true;
  return isSupportedImage({ mime: file.type, name: file.name });
}

/** 粘贴事件里的图片（截图粘贴走这里） */
export function extractImageFilesFromClipboard(clipboardData) {
  if (!clipboardData) return [];
  const files = [];
  for (const item of Array.from(clipboardData.items || [])) {
    if (item.kind !== 'file' || !String(item.type || '').startsWith('image/')) continue;
    const file = item.getAsFile();
    if (keepAsCandidateImage(file)) files.push(file);
  }
  if (!files.length) {
    for (const file of Array.from(clipboardData.files || [])) {
      if (keepAsCandidateImage(file)) files.push(file);
    }
  }
  return files;
}

/** 拖放事件里的图片文件 */
export function extractImageFilesFromDataTransfer(dataTransfer) {
  if (!dataTransfer) return [];
  const files = [];
  for (const item of Array.from(dataTransfer.items || [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (keepAsCandidateImage(file)) files.push(file);
  }
  if (!files.length) {
    for (const file of Array.from(dataTransfer.files || [])) {
      if (keepAsCandidateImage(file)) files.push(file);
    }
  }
  return files;
}

/** 拖进来的东西里是否含文件（用于决定要不要 preventDefault） */
export function dragHasFiles(dataTransfer) {
  return Array.from(dataTransfer?.types || []).includes('Files');
}

/* ---------------- 入库 / 读取 ---------------- */

/** 校验并落库；返回附件条目（不含 base64） */
/** 扩展名 → MIME（安卓返回的 File 常常没有 type，只能靠名字猜） */
const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
};

/** 字节魔数 → MIME（连扩展名都没有时的最后一道判断） */
function sniffImageMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return '';
}

/**
 * 把用户选中的文件落成一条附件记录（含 Blob 入库）。
 * @returns {Promise<{item?:Object, error?:string}>}
 */
export async function storeImageFile(file, kind = 'attachment', index = 0) {
  if (!file) return { error: '没有读到图片文件' };

  const rawType = String(file.type || '').toLowerCase().trim();
  const name = file.name || `图片 ${index + 1}`;
  const ext = String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  // 安卓 WebView 从系统选择器拿到的文件经常没有 type、name 也可能是空的。
  // 先按扩展名猜一次，猜不出来也别急着拒绝 —— 等读完字节用魔数再判。
  let mime = normalizeImageMime(rawType, '') || MIME_BY_EXT[ext] || '';

  const declaredSize = Number(file.size) || 0;
  if (declaredSize > MAX_ATTACHMENT_BYTES) {
    return { error: `${name} 太大了（${formatBytes(declaredSize)}，单张上限 ${formatBytes(MAX_ATTACHMENT_BYTES)}）` };
  }

  // ⚠️ 必须「现在」就把字节读进内存：安卓 WebView 交给页面的是 content:// 懒引用，
  // 若拖到异步写 IndexedDB 时才读，临时授权往往已经失效 —— 表现正是
  // 「选择图片后没有任何反应」。先落成纯内存 Blob，之后就跟来源无关了。
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    return { error: `读取图片失败：${error?.message || error}` };
  }
  if (!bytes.length) return { error: `读取图片失败：${name} 读出来是空的` };
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    return { error: `${name} 太大了（${formatBytes(bytes.length)}，单张上限 ${formatBytes(MAX_ATTACHMENT_BYTES)}）` };
  }

  if (!SUPPORTED_IMAGE_MIME.includes(mime)) {
    mime = sniffImageMime(bytes) || mime;
  }
  if (!SUPPORTED_IMAGE_MIME.includes(mime)) {
    return { error: `不支持的格式：${name}（仅支持 ${SUPPORTED_IMAGE_LABEL}）` };
  }

  const blob = new Blob([bytes], { type: mime });
  const { width, height } = await probeImageSize(blob);
  const item = {
    id: generateId(),
    kind,
    name,
    mime,
    size: bytes.length,
    width,
    height,
    blob,
  };
  try {
    await putStoredImage({ id: item.id, kind, name: item.name, mime: item.mime, size: item.size, width, height, blob, createdAt: Date.now() });
  } catch (error) {
    return { error: `保存图片失败：${error?.message || error}` };
  }
  primeImage(item.id, blob);
  return { item };
}

/** 读一张图并转成 base64（带小缓存）。返回 { mime, base64, name } | null */
export async function loadImagePayload(id) {
  const key = id ? String(id) : '';
  if (!key) return null;
  if (payloadCache.has(key)) {
    const cached = payloadCache.get(key);
    payloadCache.delete(key);
    payloadCache.set(key, cached);
    return cached;
  }
  try {
    const record = await getStoredImage(key);
    if (!record?.blob) return null;
    const value = {
      mime: normalizeImageMime(record.mime || record.blob.type),
      base64: await blobToBase64(record.blob),
      name: record.name || '',
    };
    payloadCache.set(key, value);
    if (payloadCache.size > PAYLOAD_CACHE_MAX) payloadCache.delete(payloadCache.keys().next().value);
    return value;
  } catch {
    return null;
  }
}

/** 批量读（按传入顺序保序，失败的跳过） */
export async function loadImagePayloads(refs) {
  const out = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const id = typeof ref === 'string' ? ref : ref?.id;
    const payload = await loadImagePayload(id);
    if (payload) out.push({ mime: payload.mime, base64: payload.base64, name: payload.name });
  }
  return out;
}

/* ---------------- 「附件条」组件 ---------------- */

/**
 * 可复用的附件条：编号徽标 + 缩略图 + 删除 + 拖拽排序。
 * @param {Object} options
 *   strip   缩略图容器（必需）
 *   hint    提示行容器（可选）
 *   kind    'attachment' | 'reference'
 *   max     最多几张
 *   label   提示文案前缀（如「参考图」）
 *   onChange(items) 任何变化后回调
 */
export function createImageTray({ strip, hint, kind = 'attachment', max = MAX_IMAGE_ATTACHMENTS, label = '图片', onChange }) {
  const items = [];
  let error = '';
  let draggingId = null;
  /** 调用方覆盖提示行用（如「点亮生图」引导），空串表示用默认文案 */
  let hintOverride = '';

  function hintText() {
    if (error) return error;
    if (hintOverride) return hintOverride;
    if (!items.length) {
      return `${label}：支持 ${SUPPORTED_IMAGE_LABEL}，单张 ≤ ${formatBytes(MAX_ATTACHMENT_BYTES)}，最多 ${max} 张。`;
    }
    const total = items.reduce((sum, item) => sum + (item.size || 0), 0);
    return `已选 ${items.length}/${max} 张 · 合计 ${formatBytes(total)} · 编号即顺序，可拖动缩略图调整。`;
  }

  function render() {
    if (!strip) return;
    strip.innerHTML = items.map((item, index) => {
      const url = primeImage(item.id, item.blob);
      return `<div class="attach-chip" data-attach-id="${item.id}" draggable="true" title="${item.name}">
        <span class="attach-num">${index + 1}</span>
        ${url ? `<img src="${url}" alt="">` : '<span class="attach-blank"></span>'}
        <button class="attach-remove" type="button" data-attach-remove="${item.id}" title="移除" aria-label="移除第 ${index + 1} 张">&#10005;</button>
      </div>`;
    }).join('');
    strip.hidden = items.length === 0;
    if (hint) {
      hint.textContent = hintText();
      hint.classList.toggle('error', Boolean(error));
    }
  }

  async function addFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    error = '';
    const failures = [];
    for (const file of list) {
      if (items.length >= max) {
        failures.push(`最多 ${max} 张，多余的没有加入。`);
        break;
      }
      // 单个文件出错不能让整批中断：以前这里没有兜底，安卓端一次读取失败就会把
      // 异常抛出去，界面停在「选了图但什么都没发生」，用户完全不知道哪里出了问题。
      try {
        const result = await storeImageFile(file, kind, items.length);
        if (result.error) { failures.push(result.error); continue; }
        items.push(result.item);
      } catch (err) {
        failures.push(String(err?.message || err || '读取图片失败'));
      }
    }
    if (failures.length) error = failures.join('；');
    render();
    onChange?.(items);
  }

  function remove(id) {
    const index = items.findIndex(item => item.id === id);
    if (index < 0) return;
    items.splice(index, 1);
    releaseImage(id);
    deleteStoredImage(id).catch(() => {});
    render();
    onChange?.(items);
  }

  /** 清空选择。keepStored=true 用于「已发送」——图片已归消息引用，不能删 */
  function clear({ keepStored = false } = {}) {
    const removed = items.splice(0, items.length);
    removed.forEach(item => {
      if (!keepStored) {
        releaseImage(item.id);
        deleteStoredImage(item.id).catch(() => {});
      }
    });
    error = '';
    render();
    onChange?.(items);
  }

  function move(fromIndex, toIndex) {
    if (fromIndex < 0 || fromIndex >= items.length) return;
    const [moved] = items.splice(fromIndex, 1);
    const target = Math.max(0, Math.min(items.length, toIndex));
    items.splice(target, 0, moved);
    render();
    onChange?.(items);
  }

  function setError(message) {
    error = message || '';
    render();
  }

  function getItems() {
    return items.map(({ id, name, mime, size, width, height }) => ({ id, name, mime, size, width, height }));
  }

  // ---- 交互：删除 + 拖拽排序 ----
  if (strip) {
    strip.addEventListener('click', event => {
      const button = event.target.closest('[data-attach-remove]');
      if (button) {
        event.preventDefault();
        remove(button.dataset.attachRemove);
      }
    });

    strip.addEventListener('dragstart', event => {
      const chip = event.target.closest('[data-attach-id]');
      if (!chip) return;
      draggingId = chip.dataset.attachId;
      chip.classList.add('dragging');
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', draggingId); } catch { /* 某些浏览器只允许有限类型 */ }
    });

    strip.addEventListener('dragover', event => {
      // 内部排序与外部拖入都要吃掉默认行为，否则浏览器会直接打开图片
      event.preventDefault();
      event.dataTransfer.dropEffect = draggingId ? 'move' : 'copy';
    });

    strip.addEventListener('drop', event => {
      event.preventDefault();
      if (draggingId) {
        const from = items.findIndex(item => item.id === draggingId);
        const chip = event.target.closest('[data-attach-id]');
        const movedId = draggingId;
        draggingId = null;
        if (from >= 0) {
          const rest = items.filter(item => item.id !== movedId);
          let to = rest.length;
          if (chip) {
            const idx = rest.findIndex(item => item.id === chip.dataset.attachId);
            if (idx >= 0) {
              const rect = chip.getBoundingClientRect();
              to = event.clientX > rect.left + rect.width / 2 ? idx + 1 : idx;
            }
          }
          const [moved] = items.splice(from, 1);
          items.splice(Math.max(0, Math.min(items.length, to)), 0, moved);
          render();
          onChange?.(items);
        } else {
          render();
        }
        return;
      }
      const files = extractImageFilesFromDataTransfer(event.dataTransfer);
      if (files.length) addFiles(files);
    });

    strip.addEventListener('dragend', () => {
      draggingId = null;
      strip.querySelectorAll('.attach-chip.dragging').forEach(chip => chip.classList.remove('dragging'));
    });
  }

  render();

  return {
    addFiles,
    remove,
    clear,
    move,
    setError,
    getItems,
    count: () => items.length,
    render,
    /** 调用方临时改写提示行（传空串恢复默认文案）。附录用「点亮生图」就是这样提示的。 */
    setHintOverride: text => {
      hintOverride = String(text || '');
      render();
    },
  };
}
