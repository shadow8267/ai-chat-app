/* ============================================================
   config-manager.js — API configuration state & operations
   ============================================================ */

import { KEYS, DEFAULT_CONFIG, generateId } from './constants.js?v=1213';
import { load, save, loadRaw, saveRaw } from './storage.js?v=1213';

/** In-memory list of all config objects */
// 注意：`proxyUrl` 现在是「中转服务器地址」（手机填电脑的局域网地址），
// 不要再当成废弃字段剥掉 —— 之前这里会把它删掉，导致刚填好就被清空。
let configs = load(KEYS.CONFIGS, []);

/** ID of the currently active config */
let activeConfigId = loadRaw(KEYS.ACTIVE_CONFIG, '');

// ---- Public getters ----

export function getConfigs()                    { return configs; }
export function getActiveConfigId()             { return activeConfigId; }

export function getActiveConfig() {
  const config = configs.find(c => c.id === activeConfigId) || configs[0] || null;
  if (config && !['openai', 'gemini'].includes(config.apiType)) config.apiType = 'openai';
  return config;
}

// ---- Lifecycle ----

/** Ensure at least one config exists. Returns the new ID if created. */
export function ensureConfigs() {
  if (configs.length === 0) {
    const c = { ...DEFAULT_CONFIG, id: generateId() };
    configs = [c];
    persist();
    activate(c.id);
    return c.id;
  }
  if (!configs.find(c => c.id === activeConfigId)) {
    activate(configs[0].id);
  }
  return null;
}

// ---- CRUD ----

export function addConfig(data) {
  const c = { ...data, id: generateId() };
  configs.push(c);
  persist();
  return c;
}

export function updateConfig(id, data) {
  const idx = configs.findIndex(c => c.id === id);
  if (idx < 0) return false;
  configs[idx] = { ...data, id };
  persist();
  return true;
}

export function deleteConfig(id) {
  if (configs.length <= 1) return false;
  configs = configs.filter(c => c.id !== id);
  if (activeConfigId === id) {
    activate(configs[0].id);
  }
  persist();
  return true;
}

// ---- Activation ----

export function activate(id) {
  activeConfigId = id;
  saveRaw(KEYS.ACTIVE_CONFIG, id);
}

/** Get the default model string for the active config. */
export function getDefaultModel() {
  const cfg = getActiveConfig();
  return cfg?.defaultModel || cfg?.models?.[0] || 'gpt-4o';
}

/** Get model list for the active config. */
export function getActiveModels() {
  const cfg = getActiveConfig();
  return cfg?.models || [];
}

// ---- Internal ----

function persist() {
  save(KEYS.CONFIGS, configs);
}
