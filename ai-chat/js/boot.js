/* ============================================================
   boot.js — 启动引导
   ------------------------------------------------------------
   顺序很重要：main.js 及其依赖一旦被 import，就会立刻读 localStorage。
   所以先把磁盘里的设置回填到缓存，再加载主模块。
   这里刻意不 import storage.js —— 避免同一模块带不同 ?v= 被实例化两次。

   首次运行（磁盘还没有数据）时反向做一次：把本地已有的设置整体写进磁盘，
   这样老用户升级后，原来的数据立刻就有了一份磁盘副本。
   ============================================================ */

const USE_DISK = location.protocol.startsWith('http')
  && location.hostname !== 'appassets.androidplatform.net';

const WORKSPACE_ID = (() => {
  let id = localStorage.getItem('ai_chat_workspace');
  if (!id) {
    id = /Edg\//.test(navigator.userAgent) ? 'edge' : 'chrome';
    localStorage.setItem('ai_chat_workspace', id);
  }
  return id;
})();

if (USE_DISK) {
  const readLocalSettings = () => {
    const kv = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('ai_chat_')) continue;
      const raw = localStorage.getItem(key);
      try { kv[key] = JSON.parse(raw); } catch { kv[key] = raw; }
    }
    return kv;
  };

  try {
    const res = await fetch('/api/data/kv', { cache: 'no-store', headers: { 'X-AI-Chat-Workspace': WORKSPACE_ID } });
    if (res.ok) {
      const { kv } = await res.json();
      const diskKeys = Object.keys(kv || {});
      if (!diskKeys.length) {
        // 磁盘还是空的 → 把本地已有的设置全量搬过去
        const local = readLocalSettings();
        if (Object.keys(local).length) {
          await fetch('/api/data/kv', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-AI-Chat-Workspace': WORKSPACE_ID },
            body: JSON.stringify({ kv: local }),
          });
          console.info('[boot] 首次把', Object.keys(local).length, '项设置写入磁盘');
        }
      } else {
        // 磁盘已有数据 → 只补本地缺失的键（本地的值更新，不反向覆盖）
        let restored = 0;
        for (const [key, value] of Object.entries(kv)) {
          if (localStorage.getItem(key) !== null) continue;
          localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
          restored += 1;
        }
        if (restored) console.info('[boot] 已从磁盘恢复', restored, '项设置');
      }
    }
  } catch (error) {
    console.warn('[boot] 磁盘数据同步失败', error);
  }
}

// 版本号跟着 main.js 走：改了 main.js 就把它递增，否则安卓 WebView 会吃缓存
await import('./main.js?v=1213');
