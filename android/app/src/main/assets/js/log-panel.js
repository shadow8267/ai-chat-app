import { clearLogs, getLogs, getLogSettings, saveLogSettings, logEvent, summarizeCacheUsage, exportLogsData, importLogsData } from './logger.js?v=1213';
export function createLogPanel({ showModal, hideModal, appDialog }) {
// ---- Logs modal ----

let allLogs = [];

function escapeLogText(text) {
  const el = document.createElement('div');
  el.textContent = String(text ?? '');
  return el.innerHTML;
}

function formatLogDetails(details) {
  if (!details || typeof details !== 'object' || !Object.keys(details).length) return '';
  try { return JSON.stringify(details); } catch { return ''; }
}

function formatCachePercent(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '暂无数据';
}

function formatTokenCount(value) {
  return Number.isFinite(Number(value)) ? Math.max(0, Number(value)).toLocaleString('zh-CN') : '0';
}

function renderCacheStats() {
  const content = document.getElementById('cacheStatsContent');
  const summaryText = document.getElementById('cacheStatsSummaryText');
  if (!content || !summaryText) return;
  const summary = summarizeCacheUsage(allLogs);
  const availability = summary.measurableRequests
    ? `服务商提供了 ${summary.measurableRequests} 次可统计数据`
    : summary.completedRequests
      ? '服务商尚未提供可识别的缓存统计'
      : '暂无已完成的模型请求';
  summaryText.textContent = summary.measurableRequests
    ? `${summary.hitRequests}/${summary.measurableRequests} 次命中 · ${formatCachePercent(summary.requestHitRate)}`
    : availability;
  content.innerHTML = `<div class="cache-stats-heading"><div><span>${escapeLogText(availability)}</span></div><small>只统计服务商实际返回的数据</small></div>
    <div class="cache-stats-grid">
      <div class="cache-stat"><span>可统计请求</span><strong>${formatTokenCount(summary.measurableRequests)}</strong></div>
      <div class="cache-stat"><span>命中请求</span><strong>${formatTokenCount(summary.hitRequests)}</strong></div>
      <div class="cache-stat"><span>请求命中率</span><strong>${formatCachePercent(summary.requestHitRate)}</strong></div>
      <div class="cache-stat"><span>总输入 Tokens</span><strong>${formatTokenCount(summary.totalInputTokens)}</strong></div>
      <div class="cache-stat"><span>缓存读取 Tokens</span><strong>${formatTokenCount(summary.cachedReadTokens)}</strong></div>
      <div class="cache-stat"><span>Token 复用率</span><strong>${formatCachePercent(summary.tokenReuseRate)}</strong></div>
    </div>
    <div class="cache-stats-note">未提供缓存字段的请求不计入命中率；缓存写入 Tokens 仅在服务商明确返回时累计${summary.cacheWriteTokens ? `，当前为 ${formatTokenCount(summary.cacheWriteTokens)}` : ''}。</div>`;
}

function renderLogs() {
  const list = document.getElementById('logsList');
  const filter = document.getElementById('logFilter').value;
  const logs = filter === 'all' ? allLogs : allLogs.filter(item => item.kind === filter);
  if (!logs.length) {
    list.innerHTML = '<div class="logs-empty">暂无匹配日志</div>';
    return;
  }
  list.innerHTML = [...logs].reverse().map(item => {
    const detail = formatLogDetails(item.details);
    const content = [item.message, detail].filter(Boolean).join(detail && item.message ? ' · ' : '');
    const logId = String(item.id || '');
    const index = allLogs.indexOf(item);
    const detailBadge = item.contentMode === 'full' && item.payload?.detailAvailable !== false
      ? '<span class="log-detail-badge">完整</span>'
      : '<span class="log-detail-badge summary">摘要</span>';
    return `<div class="log-entry clickable" data-log-id="${escapeLogText(logId)}" data-log-index="${index}" role="button" tabindex="0" title="点击查看日志详情">
      <span class="log-time">${escapeLogText(item.time || '')}</span>
      <span class="log-kind">${escapeLogText(item.kind || 'operation')}</span>
      <span class="log-content"><span class="log-event">${escapeLogText(item.event || '')}</span>${escapeLogText(content)}${detailBadge}</span>
    </div>`;
  }).join('');
}

async function refreshLogs() {
  const list = document.getElementById('logsList');
  list.innerHTML = '<div class="logs-empty">正在读取日志…</div>';
  try {
    allLogs = await getLogs();
    renderCacheStats();
    renderLogs();
  } catch (error) {
    list.innerHTML = `<div class="logs-empty">读取本机日志失败：${escapeLogText(error?.message || '存储不可用')}</div>`;
  }
}

function openLogs() {
  showModal('logsModal');
  refreshLogs();
}

function closeLogs() {
  closeLogDetail();
  hideModal('logsModal');
}

function openLogDetail(index, id = '') {
  const entry = id
    ? allLogs.find(item => String(item?.id || '') === String(id))
    : allLogs[index];
  if (!entry) return;
  closeLogDetail();
  const title = document.getElementById('logDetailTitle');
  const meta = document.getElementById('logDetailMeta');
  const body = document.getElementById('logDetailBody');
  title.textContent = entry.event || '日志详情';
  meta.textContent = [entry.time, entry.kind].filter(Boolean).join(' · ');

  const details = entry.details && typeof entry.details === 'object' ? entry.details : {};
  const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
  const fullAvailable = entry.contentMode === 'full' && payload.detailAvailable !== false;
  const sections = [];
  if (entry.message) {
    sections.push(`<section class="log-detail-section"><h4>说明</h4><div class="log-detail-empty">${escapeLogText(entry.message)}</div></section>`);
  }
  if (Object.keys(details).length) {
    sections.push(`<section class="log-detail-section"><h4>摘要数据</h4><pre class="log-detail-code">${escapeLogText(JSON.stringify(details, null, 2))}</pre></section>`);
  }
  if (payload.request) {
    sections.push(`<section class="log-detail-section"><h4>发送内容或摘要</h4><pre class="log-detail-code">${escapeLogText(JSON.stringify(payload.request, null, 2))}</pre></section>`);
  }
  if (payload.response) {
    sections.push(`<section class="log-detail-section"><h4>收到内容或摘要</h4><pre class="log-detail-code">${escapeLogText(JSON.stringify(payload.response, null, 2))}</pre></section>`);
  }
  if (!payload.request && !payload.response) {
    sections.push(`<div class="log-detail-empty">${fullAvailable ? '已开启完整记录，但本次请求没有可读取的模型输入输出内容。' : '这条日志只保存了事件摘要。请先开启“记录完整模型输入输出”，再发起新的模型请求；历史日志不会补录。'}</div>`);
  }
  body.innerHTML = sections.join('');
  body.scrollTop = 0;
  showModal('logDetailModal');
}

function closeLogDetail() {
  hideModal('logDetailModal');
}
async function clearAllLogs() {
  const kind = document.getElementById('logCleanupKind')?.value || 'all';
  const daysValue = document.getElementById('logCleanupDays')?.value || '';
  const beforeDays = daysValue ? Number(daysValue) : null;
  const scope = `${kind === 'all' ? '全部类型' : kind}${beforeDays ? `、${beforeDays} 天前` : '、全部时间'}`;
  const confirmed = await appDialog.confirm(`将清理${scope}的本机日志。此操作不会影响聊天数据，但日志无法恢复。`, { title: '清理运行日志？', confirmText: '清理', danger: true });
  if (!confirmed) return;
  const remaining = await clearLogs({ kind, beforeDays });
  logEvent('operation', 'logs_cleaned', { kind, beforeDays, remaining }, `已按条件清理日志：${scope}`);
  allLogs = await getLogs();
  renderCacheStats();
  renderLogs();
}

return { renderLogs, refreshLogs, openLogs, closeLogs, openLogDetail, closeLogDetail, clearAllLogs, renderCacheStats, escapeLogText, formatTokenCount };
}
