/* ============================================================
   constants.js — App-wide constants and shared utilities
   ============================================================ */

/** localStorage keys */
export const KEYS = {
  CONFIGS:        'ai_chat_configs',
  ACTIVE_CONFIG:  'ai_chat_active_config',
  CONVERSATIONS:  'ai_chat_conversations',
  ACTIVE_CONV:    'ai_chat_active_conv',
  // 画图配置与对话配置完全独立：各有一套列表 + 各记一个「当前选中」
  IMAGE_CONFIGS:  'ai_chat_image_configs',
  ACTIVE_IMAGE_CONFIG: 'ai_chat_active_image_config',
};

/** Default config blueprint */
export const DEFAULT_CONFIG = Object.freeze({
  id:           '',
  name:         '默认配置',
  apiType:      'openai',
  url:          'https://api.openai.com/v1',
  key:          '',
  defaultModel: 'gpt-4o',
  models:       ['gpt-4o', 'gpt-4o-mini', 'gpt-3.5-turbo'],
  useProxy:     false,
  // 中转服务器地址，例如 http://192.168.1.10:5200（手机填电脑的局域网地址）。
  // 留空表示使用当前页面所在的服务，即桌面版默认的 /api/proxy。
  proxyUrl:     '',
  // 'auto' 按模型名自动决定是否发送 temperature / top_p；'always' 强制发送；'never' 从不发送
  samplingMode: 'auto',
});

/**
 * 独立的画图配置。
 * 结构与对话配置同形（同样有 url/key/models/默认模型，同样可用 CORS 代理），
 * 所以画图可以指向和对话完全不同的服务商。
 */
export const DEFAULT_IMAGE_CONFIG = Object.freeze({
  id:           '',
  name:         '默认画图配置',
  apiType:      'openai',
  url:          'https://api.openai.com/v1',
  key:          '',
  defaultModel: 'gpt-image-1',
  models:       ['gpt-image-1', 'dall-e-3'],
  useProxy:     false,
  // 相对 Base URL 的接口路径；Gemini 原生会忽略这两项（走 models/{模型}:generateContent）
  generationPath: '/images/generations',
  editPath:       '/images/edits',
});

/* ------------------------------------------------------------
   图片附件（主页上传 / 粘贴，以及生图页参考图）
   ------------------------------------------------------------
   格式白名单是「对话模型视觉输入」与「画图接口参考图」两边的交集：
   OpenAI 视觉支持 png/jpeg/webp/gif（不接受动图内容），Gemini 支持
   png/jpeg/webp/heic/heif。取交集并去掉浏览器侧少见的 HEIC。
   ------------------------------------------------------------ */

/** 可上传的图片 MIME 白名单 */
export const SUPPORTED_IMAGE_MIME = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

/** 白名单的人类可读写法（提示文案用，别写死在各处） */
export const SUPPORTED_IMAGE_LABEL = 'PNG / JPEG / WebP / GIF';

/** 单次最多附带几张图（同时作为识图与图生图参考图的上限） */
export const MAX_IMAGE_ATTACHMENTS = 4;

/** 单张图片体积上限 */
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

/** 按 MIME / 扩展名判断是否是可用的图片 */
export function isSupportedImage({ mime, name } = {}) {
  const normalized = String(mime || '').toLowerCase();
  if (SUPPORTED_IMAGE_MIME.includes(normalized)) return true;
  const ext = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  return ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext);
}

/** 统一 mime（image/jpg → image/jpeg），接口侧只认标准写法 */
export function normalizeImageMime(mime, fallback = 'image/png') {
  const value = String(mime || '').toLowerCase().trim();
  if (value === 'image/jpg') return 'image/jpeg';
  return value.startsWith('image/') ? value : fallback;
}

/** Generate a unique short ID */
export function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

/** Escape HTML entities */
export function escapeHtml(text) {
  const d = document.createElement('div');
  d.textContent = text;
  return d.innerHTML;
}

/** Convert visible newline markers from imported or model-generated text. */
export function normalizeVisibleNewlines(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\n|\/n/g, '\n');
}

/** Split a textarea list while accepting old visible newline markers. */
export function splitVisibleLines(text) {
  return normalizeVisibleNewlines(text)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

/** Truncate text for auto-titling */
export function autoTitle(text) {
  const t = text.replace(/\n/g, ' ').trim();
  return t.length > 30 ? t.substring(0, 30) + '...' : (t || '新对话');
}
