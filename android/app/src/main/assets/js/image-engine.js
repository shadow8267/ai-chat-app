/* ============================================================
   image-engine.js — 画图接口调用（OpenAI 兼容 / Gemini 原生）
   ------------------------------------------------------------
   与对话请求共用 chat-engine 的三条通道（原生桥 / 本地代理 / 直连），
   但走的是 requestJson（一次性 JSON），不是流式累加器。

   两条协议：
   · OpenAI 兼容
       文生图  POST {base}{imagePath}       JSON      { model, prompt, n, size }
       图生图  POST {base}{imageEditPath}   multipart 带参考图（二进制）
   · Gemini 原生
       POST {base}/models/{model}:generateContent
       parts: [inlineData(参考图)?, text(提示词)]
       generationConfig.responseModalities = ["IMAGE"]
   ============================================================ */

import { getActiveImageConfig } from './image-config-manager.js?v=1213';
import { logEvent } from './logger.js?v=1213';
import { requestJson, isGeminiConfig, normalizeBaseUrl } from './chat-engine.js?v=1213';

const OPENAI_DEFAULT_BASE = 'https://api.openai.com/v1';
const GEMINI_DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const UNSUPPORTED_FIELD_PATTERN = /(unsupported|not\s+supported|does\s*not\s+support|不支持|无法识别|unrecognized|unknown\s+(?:field|parameter|name)|invalid\s+(?:field|parameter|argument))/i;

/* ---------------- 网络失败自动重试 ----------------
   生图动辄几十秒，服务商偶发抽风很常见（实测约一半请求 TCP 超时），
   让用户手动重发体验很差。这里只重试「网络/服务端临时故障」：
   · 有 HTTP 状态码 → 只看 408/425/429/5xx（4xx 参数或鉴权问题重试也没用）
   · 没有状态码 → 根本没拿到响应（连不上 / DNS / 超时 / CORS / 代理层异常）
   用户主动停止（AbortError）永远不重试。
   ------------------------------------------------------------ */
const MAX_NETWORK_RETRIES = 2;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [1200, 2800];

function isRetryableImageError(error, ac) {
  if (!error) return false;
  if (error.name === 'AbortError') return false;
  if (ac?.signal?.aborted) return false;
  const status = Number(error.status) || 0;
  if (status) return RETRYABLE_STATUS.has(status);
  if (error.code === 'network_error') return true;
  // 兜底：信息里带这些字样的多半是链路问题
  return /无法连接|连接失败|网络|超时|timed?\s*out|failed\s+to\s+fetch|network|502|503|504/i.test(String(error.message || error));
}

/** 可被 abort 打断的等待；中止时立即返回，由调用方检查 signal 决定去留。 */
function sleepAbortable(ms, ac) {
  return new Promise(resolve => {
    if (ac?.signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      ac?.signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    ac?.signal?.addEventListener('abort', onAbort, { once: true });
  });
}


/** Gemini 的尺寸映射：把像素尺寸换算成宽高比。 */
const GEMINI_ASPECT_BY_SIZE = {
  '1024x1024': '1:1',
  '1536x1024': '3:2',
  '1024x1536': '2:3',
  '1792x1024': '16:9',
  '1024x1792': '9:16',
};

/* ---------------- 编解码工具 ---------------- */

export function base64ToBytes(base64) {
  const binary = atob(String(base64 || '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function utf8Bytes(text) {
  return new TextEncoder().encode(text);
}

function detectMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return 'image/png';
}

/** 把 data URL / base64 统一成 { mime, base64 } */
export function normalizeReference(reference) {
  if (!reference) return null;
  const base64 = String(reference.base64 || '').replace(/\s+/g, '');
  if (!base64) return null;
  return { mime: reference.mime || 'image/png', base64 };
}

/**
 * 参考图统一成数组。图生图支持多张：数组顺序 = 界面上的编号顺序，
 * 直接决定各家接口收到的图片顺序（用户说「图2」时才对得上）。
 * 兼容旧的单张写法（imageReference → reference）。
 */
export function normalizeReferences(input) {
  const list = Array.isArray(input)
    ? input
    : (input ? [input] : []);
  return list.map(normalizeReference).filter(Boolean);
}

function extensionOf(mime) {
  const value = String(mime || 'image/png').split('/')[1] || 'png';
  if (value === 'jpeg') return 'jpg';
  if (value === 'svg+xml') return 'svg';
  return value;
}

/* ---------------- multipart 组装 ---------------- */

/**
 * 组装 multipart/form-data。
 * 图片部分是**原始二进制**，所以整个 body 以字节数组返回，
 * 上层再 base64 化后经 bodyBase64 通道送给代理 / 原生桥
 * （两条通道都按 UTF-8 文本传 body，直接塞二进制会被改写）。
 *
 * 多张参考图时字段名用 image[]（与 OpenAI 官方 SDK 对 gpt-image-1
 * 多图编辑的写法一致）；单张仍用 image，兼容只认旧写法的服务商。
 */
function buildMultipart(fields, files) {
  const list = Array.isArray(files) ? files.filter(Boolean) : (files ? [files] : []);
  const boundary = `----AIChatImage${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const fieldName = list.length > 1 ? 'image[]' : 'image';
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(utf8Bytes(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  list.forEach(file => {
    parts.push(utf8Bytes(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${file.filename}"\r\n` +
      `Content-Type: ${file.mime}\r\n\r\n`,
    ));
    parts.push(file.bytes);
    parts.push(utf8Bytes('\r\n'));
  });
  parts.push(utf8Bytes(`--${boundary}--\r\n`));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  parts.forEach(part => { merged.set(part, offset); offset += part.length; });
  return { bytes: merged, contentType: `multipart/form-data; boundary=${boundary}` };
}

/* ---------------- 响应解析 ---------------- */

function joinUrl(base, path) {
  if (!path) return base;
  const normalized = String(path).trim();
  if (/^https?:\/\//i.test(normalized)) return normalized;
  return base + (normalized.startsWith('/') ? normalized : `/${normalized}`);
}

function extractOpenAiImages(json) {
  const list = Array.isArray(json?.data) ? json.data : [];
  return list.map(item => {
    if (item?.b64_json) {
      const bytes = base64ToBytes(item.b64_json);
      return { bytes, mime: detectMime(bytes), revisedPrompt: item.revised_prompt || '' };
    }
    if (item?.url) return { url: String(item.url), revisedPrompt: item.revised_prompt || '' };
    return null;
  }).filter(Boolean);
}

function extractGeminiImages(json) {
  const candidates = Array.isArray(json?.candidates) ? json.candidates : [];
  const images = [];
  for (const candidate of candidates) {
    const parts = candidate?.content?.parts || [];
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data;
      if (inline?.data) {
        const bytes = base64ToBytes(inline.data);
        images.push({ bytes, mime: inline.mimeType || inline.mime_type || detectMime(bytes) });
      }
    }
  }
  return images;
}

function describeEmptyResponse(json, provider) {
  const blockReason = json?.promptFeedback?.blockReason || json?.prompt_feedback?.blockReason;
  if (blockReason) return `请求被服务商阻止（${blockReason}）。可调整提示词或安全设置后重试。`;
  const textPart = (json?.candidates?.[0]?.content?.parts || [])
    .map(part => part?.text)
    .filter(Boolean)
    .join(' ')
    .trim();
  if (textPart) return `模型只返回了文字没有图片：${textPart.slice(0, 300)}`;
  if (json?.error) return String(json.error.message || json.error);
  return `${provider} 没有返回图片数据`;
}

/* ---------------- 请求构造 ---------------- */

function buildOpenAiRequest(cfg, { model, prompt, size, count, references }) {
  const base = normalizeBaseUrl(cfg.url, OPENAI_DEFAULT_BASE);
  const safeSize = size && size !== 'auto' ? size : '';

  const referenceImages = normalizeReferences(references);
  if (referenceImages.length) {
    const path = cfg.editPath?.trim() || '/images/edits';
    const multipart = buildMultipart(
      { model, prompt, n: String(count), size: safeSize },
      referenceImages.map((reference, index) => ({
        filename: `reference-${index + 1}.${extensionOf(reference.mime)}`,
        mime: reference.mime,
        bytes: base64ToBytes(reference.base64),
      })),
    );
    return {
      provider: 'openai',
      targetUrl: joinUrl(base, path),
      headers: { 'Content-Type': multipart.contentType, Authorization: `Bearer ${cfg.key}` },
      rawBody: '',
      bodyBase64: bytesToBase64(multipart.bytes),
      useProxy: !!cfg.useProxy, proxyUrl: cfg.proxyUrl,
      logRequest: { model, prompt, n: count, size: safeSize, multipart: true, referenceCount: referenceImages.length },
    };
  }

  const body = { model, prompt, n: count };
  if (safeSize) body.size = safeSize;
  return {
    provider: 'openai',
    targetUrl: joinUrl(base, cfg.generationPath?.trim() || '/images/generations'),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
    rawBody: JSON.stringify(body),
    useProxy: !!cfg.useProxy, proxyUrl: cfg.proxyUrl,
    logRequest: body,
  };
}

function buildGeminiRequest(cfg, { model, prompt, size, count, references, extras = true }) {
  const base = normalizeBaseUrl(cfg.url, GEMINI_DEFAULT_BASE);
  const modelName = String(model || '').replace(/^models\//, '');
  const parts = [];
  const referenceImages = normalizeReferences(references);
  // 多张参考图 → 多个 inlineData，顺序即编号顺序
  referenceImages.forEach(reference => {
    parts.push({ inlineData: { mimeType: reference.mime, data: reference.base64 } });
  });
  parts.push({ text: prompt });

  const generationConfig = { responseModalities: ['IMAGE'] };
  if (extras) {
    const aspectRatio = GEMINI_ASPECT_BY_SIZE[size];
    if (aspectRatio) generationConfig.imageConfig = { aspectRatio };
    if (count > 1) generationConfig.candidateCount = count;
  }

  const body = { contents: [{ role: 'user', parts }], generationConfig };
  // 参考图最大可达数 MB，base64 后放进日志会撑爆日志文件，这里只记摘要。
  return {
    provider: 'gemini',
    targetUrl: `${base}/models/${encodeURIComponent(modelName)}:generateContent`,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
    rawBody: JSON.stringify(body),
    useProxy: !!cfg.useProxy, proxyUrl: cfg.proxyUrl,
    logRequest: {
      model: modelName,
      prompt,
      responseModalities: generationConfig.responseModalities,
      aspectRatio: generationConfig.imageConfig?.aspectRatio || '',
      candidateCount: generationConfig.candidateCount || 1,
      hasReferenceImage: referenceImages.length > 0,
      referenceCount: referenceImages.length,
    },
  };
}

/* ---------------- 主入口 ---------------- */

/**
 * 生成图片。
 * @param {Object} options
 *   prompt     提示词（必填）
 *   model      画图模型；留空回退到配置的 defaultModel → models[0]
 *   size       尺寸，'auto' / '1024x1024' / ...
 *   count      数量 1..4
 *   references [{ mime, base64 }] —— 参考图（图生图，可多张，顺序即编号顺序）
 *   reference  单张写法，等价于 references:[reference]（兼容旧调用）
 *   ac         AbortController
 * @returns {Promise<{status:'success'|'error'|'aborted', images:Array, error?:string, durationMs:number}>}
 */
export async function generateImages(options = {}) {
  const cfg = getActiveImageConfig();
  const startedAt = Date.now();
  const requestId = `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const prompt = String(options.prompt || '').trim();
  const model = String(options.model || cfg?.defaultModel || cfg?.models?.[0] || '').trim();
  const size = options.size || 'auto';
  const count = Math.max(1, Math.min(4, Number(options.count) || 1));
  const references = normalizeReferences(options.references ?? options.reference);
  const ac = options.ac;

  if (!cfg || !cfg.key) {
    return { status: 'error', images: [], error: '请先在设置 →「画图模型」里配置画图 API Key', durationMs: 0 };
  }
  if (!prompt) {
    return { status: 'error', images: [], error: '请输入提示词', durationMs: 0 };
  }
  if (!model) {
    return { status: 'error', images: [], error: '请先选择画图模型（设置 →「画图模型」→ 可选模型列表）', durationMs: 0 };
  }

  const provider = isGeminiConfig(cfg) ? 'gemini' : 'openai';
  const build = extra =>
    provider === 'gemini'
      ? buildGeminiRequest(cfg, { model, prompt, size, count, references, extras: extra })
      : buildOpenAiRequest(cfg, { model, prompt, size, count, references });

  logEvent('image', 'image_request_started', {
    requestId, provider, model, size, count,
    hasReferenceImage: references.length > 0, referenceCount: references.length,
  }, `开始生图：${prompt.slice(0, 60)}` + (references.length ? `（参考图 ${references.length} 张）` : ''));

  let strippedOptional = false;
  let networkAttempts = 0;
  try {
    let request = build(true);
    let response;
    // 两层重试：① 摘可选字段（参数兼容）② 网络/服务端临时故障（自动重发）
    for (;;) {
      try {
        response = await requestJson(request, ac);
        break;
      } catch (error) {
        // ① 部分网关/模型不接受 imageConfig、candidateCount 这类可选字段，摘掉重试一次。
        if (!strippedOptional && provider === 'gemini' && UNSUPPORTED_FIELD_PATTERN.test(String(error.message || ''))) {
          strippedOptional = true;
          request = build(false);
          continue;
        }
        // ② 网络类失败：自动重试，别让用户为一次抖动手动重发。
        if (networkAttempts < MAX_NETWORK_RETRIES && isRetryableImageError(error, ac)) {
          const delayMs = RETRY_DELAYS_MS[Math.min(networkAttempts, RETRY_DELAYS_MS.length - 1)];
          networkAttempts += 1;
          const detail = String(error?.message || error).slice(0, 200);
          logEvent('image', 'image_request_retry', { requestId, attempt: networkAttempts, max: MAX_NETWORK_RETRIES, delayMs, message: detail }, `连接不稳定，正在自动重试（${networkAttempts}/${MAX_NETWORK_RETRIES}）`);
          try { options.onRetry?.({ attempt: networkAttempts, max: MAX_NETWORK_RETRIES, delayMs, message: detail }); } catch { /* UI 回调出错不影响重试 */ }
          await sleepAbortable(delayMs, ac);
          if (ac?.signal?.aborted) throw error;
          continue;
        }
        throw error;
      }
    }

    const json = response.json;
    if (!json) {
      const error = new Error(`${provider === 'gemini' ? 'Gemini API' : 'API'} 返回的不是 JSON：${String(response.text || '').slice(0, 200)}`);
      error.status = Number(response?.status) || 0;   // 原生桥 5xx 也走这里，带上状态码才能重试
      throw error;
    }

    let images = provider === 'gemini' ? extractGeminiImages(json) : extractOpenAiImages(json);
    if (!images.length) throw new Error(describeEmptyResponse(json, provider === 'gemini' ? 'Gemini API' : 'API'));

    images = await resolveImageBytes(images, cfg, ac);
    const durationMs = Date.now() - startedAt;
    logEvent('image', 'image_request_succeeded', {
      requestId, provider, model, size, count, imageCount: images.length, durationMs,
    }, `生图完成：${images.length} 张，用时 ${(durationMs / 1000).toFixed(1)}s`);
    return { status: 'success', images, error: '', durationMs, model, provider, requestId };
  } catch (error) {
    const aborted = error?.name === 'AbortError' || ac?.signal?.aborted;
    const durationMs = Date.now() - startedAt;
    const message = aborted ? '已停止生成' : String(error?.message || error || '生成失败');
    logEvent(aborted ? 'image' : 'error', aborted ? 'image_request_aborted' : 'image_request_failed', {
      requestId, provider, model, size, count, durationMs, message: message.slice(0, 300),
    }, aborted ? '生图已中止' : `生图失败：${message}`);
    return { status: aborted ? 'aborted' : 'error', images: [], error: message, durationMs };
  }
}

/** OpenAI 兼容接口可能返回图片 URL，这里把 URL 拉成字节。 */
async function resolveImageBytes(images, cfg, ac) {
  const resolved = [];
  for (const image of images) {
    if (image.bytes) { resolved.push(image); continue; }
    const bytes = await fetchRemoteImage(image.url, cfg, ac);
    resolved.push({ bytes, mime: detectMime(bytes), revisedPrompt: image.revisedPrompt || '' });
  }
  return resolved;
}

async function fetchRemoteImage(url, cfg, ac) {
  const tryFetch = async target => {
    const resp = await fetch(target, { signal: ac?.signal });
    if (!resp.ok) throw new Error(`下载生成的图片失败：HTTP ${resp.status}`);
    return new Uint8Array(await resp.arrayBuffer());
  };
  if (!cfg.useProxy) {
    try {
      return await tryFetch(url);
    } catch (error) {
      if (!/^https?:\/\//i.test(url)) throw error;
      // 直连被 CORS 拦下时退回本地代理
      return fetchRemoteImageViaProxy(url, ac);
    }
  }
  return fetchRemoteImageViaProxy(url, ac);
}

async function fetchRemoteImageViaProxy(url, ac) {
  const resp = await fetch('/api/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, method: 'GET', headers: {}, body: '' }),
    signal: ac?.signal,
  });
  if (!resp.ok) throw new Error(`下载生成的图片失败：HTTP ${resp.status}`);
  return new Uint8Array(await resp.arrayBuffer());
}

/** 读取图片实际像素尺寸，用于按真实长宽比排版。 */
export async function readImageSize(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close?.();
    return size;
  } catch {
    return { width: 0, height: 0 };
  }
}
