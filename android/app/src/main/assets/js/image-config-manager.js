/* ============================================================
   image-config-manager.js — 独立的画图 API 配置
   ------------------------------------------------------------
   与对话配置（config-manager.js）完全分开存储：画图可以指向和对话
   不同的服务商、不同的 Key、不同的模型，并且像对话模型一样有
   「配置 + 模型」两级可选。
   ============================================================ */

import { KEYS, DEFAULT_IMAGE_CONFIG, generateId } from './constants.js?v=1213';
import { load, save, loadRaw, saveRaw } from './storage.js?v=1213';

let configs = load(KEYS.IMAGE_CONFIGS, []);
if (!Array.isArray(configs)) configs = [];

/**
 * 一次性迁移：本版本早期把画图字段（imageModel/imagePath/imageEditPath）
 * 内嵌在对话配置里，这里把它们抽成独立配置，避免用户重填。
 */
(function migrateLegacyInlineFields() {
  if (configs.length) return;
  const chatConfigs = load(KEYS.CONFIGS, []);
  if (!Array.isArray(chatConfigs)) return;
  const legacy = chatConfigs.find(c => c && (c.imageModel || c.imagePath || c.imageEditPath));
  if (!legacy) return;
  const legacyModel = String(legacy.imageModel || '').trim();
  configs = [{
    ...DEFAULT_IMAGE_CONFIG,
    id: generateId(),
    name: legacyModel ? `${legacyModel}（自对话配置迁移）` : DEFAULT_IMAGE_CONFIG.name,
    apiType: legacy.apiType === 'gemini' ? 'gemini' : 'openai',
    url: legacy.url || DEFAULT_IMAGE_CONFIG.url,
    key: legacy.key || '',
    defaultModel: legacyModel || DEFAULT_IMAGE_CONFIG.defaultModel,
    models: legacyModel
      ? [legacyModel, ...DEFAULT_IMAGE_CONFIG.models.filter(m => m !== legacyModel)]
      : [...DEFAULT_IMAGE_CONFIG.models],
    useProxy: !!legacy.useProxy,
    generationPath: legacy.imagePath || DEFAULT_IMAGE_CONFIG.generationPath,
    editPath: legacy.imageEditPath || DEFAULT_IMAGE_CONFIG.editPath,
  }];
  save(KEYS.IMAGE_CONFIGS, configs);
})();

let activeConfigId = loadRaw(KEYS.ACTIVE_IMAGE_CONFIG, '');

// ---- Public getters ----

export function getImageConfigs()        { return configs; }
export function getActiveImageConfigId() { return activeConfigId; }
export function hasImageConfigs()        { return configs.length > 0; }

export function getActiveImageConfig() {
  const config = configs.find(c => c.id === activeConfigId) || configs[0] || null;
  if (config && !['openai', 'gemini'].includes(config.apiType)) config.apiType = 'openai';
  return config;
}

export function getActiveImageModels() {
  const cfg = getActiveImageConfig();
  return Array.isArray(cfg?.models) ? cfg.models : [];
}

export function getDefaultImageModel() {
  const cfg = getActiveImageConfig();
  return cfg?.defaultModel || cfg?.models?.[0] || '';
}

/** 画图配置是否已可用（有 Key 才算真正配好）。 */
export function isImageConfigReady() {
  const cfg = getActiveImageConfig();
  return Boolean(cfg && cfg.key && (cfg.url || cfg.apiType === 'gemini'));
}

// ---- Lifecycle ----

export function ensureImageConfigs() {
  if (configs.length === 0) {
    const c = { ...DEFAULT_IMAGE_CONFIG, id: generateId() };
    configs = [c];
    persist();
    activateImageConfig(c.id);
    return c.id;
  }
  if (!configs.find(c => c.id === activeConfigId)) {
    activateImageConfig(configs[0].id);
  }
  return null;
}

// ---- CRUD ----

export function addImageConfig(data) {
  const c = { ...data, id: generateId() };
  configs.push(c);
  persist();
  return c;
}

export function updateImageConfig(id, data) {
  const idx = configs.findIndex(c => c.id === id);
  if (idx < 0) return false;
  configs[idx] = { ...data, id };
  persist();
  return true;
}

export function deleteImageConfig(id) {
  if (configs.length <= 1) return false;
  configs = configs.filter(c => c.id !== id);
  if (activeConfigId === id) {
    activateImageConfig(configs[0].id);
  }
  persist();
  return true;
}

// ---- Activation ----

export function activateImageConfig(id) {
  activeConfigId = id;
  saveRaw(KEYS.ACTIVE_IMAGE_CONFIG, id);
}

// ---- Internal ----

function persist() {
  save(KEYS.IMAGE_CONFIGS, configs);
}
