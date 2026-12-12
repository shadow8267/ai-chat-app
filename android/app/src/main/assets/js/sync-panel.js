import { getSyncSettings, isSyncEnabled, saveSyncSettings, syncNow, pushSnapshot } from './sync-manager.js?v=1213';

export function bindSyncPanel({ showModal, hideModal, blocked }) {
  function updateSyncStatus(text, error = false) {
    const el = document.getElementById('syncStatus');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('error', error);
  }

  function openSyncModal() {
    const current = getSyncSettings();
    document.getElementById('syncEnabled').checked = Boolean(current.enabled);
    document.getElementById('syncWorkspace').value = current.workspace || (/Edg\//.test(navigator.userAgent) ? 'edge' : 'chrome');
    document.getElementById('syncMode').value = current.mode === 'push' ? 'push' : 'pull';
    document.getElementById('syncServerUrl').value = current.serverUrl || '';
    document.getElementById('syncToken').value = current.token || '';
    updateSyncStatus(isSyncEnabled() ? '已启用，点「执行」搬运数据' : '未启用');
    showModal('syncModal');
  }

  function closeSyncModal() { hideModal('syncModal'); }

  async function saveSyncModal() {
    const next = {
      enabled: document.getElementById('syncEnabled').checked,
      workspace: document.getElementById('syncWorkspace').value,
      mode: document.getElementById('syncMode').value,
      serverUrl: document.getElementById('syncServerUrl').value.trim(),
      token: document.getElementById('syncToken').value.trim(),
    };
    saveSyncSettings(next);
    // 保存只存设置，不顺手搬运 —— 打开弹窗就覆盖数据太危险了
    updateSyncStatus(next.enabled ? '设置已保存，点「执行」搬运数据' : '未启用');
  }

  document.getElementById('syncBtn').addEventListener('click', openSyncModal);
  document.getElementById('closeSyncBtn').addEventListener('click', closeSyncModal);
  document.getElementById('saveSyncBtn').addEventListener('click', saveSyncModal);
  document.getElementById('syncNowBtn').addEventListener('click', async () => {
    try {
      if (blocked()) return;
      await saveSyncModal();
      const { mode, workspace } = getSyncSettings();
      if (!isSyncEnabled()) throw new Error('请启用并填写地址');
      if (!window.confirm(`${mode === 'push' ? '推送至' : '拉取自'}电脑 ${workspace} 工作区，含会话引用图片，冲突另存副本。确认继续？`)) return;
      if (mode === 'push') {
        const result = await pushSnapshot();
        updateSyncStatus(`已推送到电脑（${result.conversations} 个会话）`);
      } else {
        const result = await syncNow();
        updateSyncStatus(`已从电脑拉取（${result.conversations} 个会话）`);
        if (blocked()) updateSyncStatus('已合并，请在任务完成后刷新查看');
        else location.reload();
      }
    } catch (error) {
      updateSyncStatus(error.message || '搬运失败，请检查电脑地址和口令', true);
    }
  });
  document.getElementById('syncModal').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeSyncModal();
  });
}
