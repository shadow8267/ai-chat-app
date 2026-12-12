import { disk, desktop, writeDelta, readDisk, replaceDisk, migrateBrowserData, diskImage, saveDiskImage } from './disk-store.js?v=1213';

const DB_NAME = 'ai_chat_content_db';
const DB_VERSION = 2;
const CONVERSATION_STORE = 'conversations';
const META_STORE = 'metadata';
const SNAPSHOT_STORE = 'snapshots';
const IMAGE_STORE = 'images';

let dbPromise = null;
let writeQueue = Promise.resolve();

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
  });
}

export function openConversationDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CONVERSATION_STORE)) {
        db.createObjectStore(CONVERSATION_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
        const store = db.createObjectStore(SNAPSHOT_STORE, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains(IMAGE_STORE)) {
        const store = db.createObjectStore(IMAGE_STORE, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt');
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('无法打开会话数据库'));
    };
    request.onblocked = () => reject(new Error('会话数据库升级被其他页面阻止'));
  });
  return dbPromise;
}

export async function getAllStoredConversations() {
  if (desktop) return readDisk();
  const db = await openConversationDatabase();
  const transaction = db.transaction(CONVERSATION_STORE, 'readonly');
  return requestResult(transaction.objectStore(CONVERSATION_STORE).getAll());
}

export async function getStoredConversation(id) {
  if (desktop) return (await readDisk()).find(item => item.id === id);
  const db = await openConversationDatabase();
  const transaction = db.transaction(CONVERSATION_STORE, 'readonly');
  return requestResult(transaction.objectStore(CONVERSATION_STORE).get(id));
}

export function enqueueConversationChanges(conversations, changedIds, deletedIds = []) {
  const snapshot = (Array.isArray(conversations) ? conversations : [])
    .filter(item => changedIds.has(item.id))
    .map(item => structuredClone(item));
  const removed = [...deletedIds];
  writeQueue = writeQueue.catch(() => {}).then(async () => {
    if (desktop) return writeDelta(snapshot, removed);
    const db = await openConversationDatabase();
    const transaction = db.transaction(CONVERSATION_STORE, 'readwrite');
    const store = transaction.objectStore(CONVERSATION_STORE);
    snapshot.forEach(item => store.put(item));
    removed.forEach(id => store.delete(id));
    await transactionDone(transaction);
  });
  return writeQueue;
}

export function replaceAllStoredConversations(conversations) {
  const snapshot = structuredClone(Array.isArray(conversations) ? conversations : []);
  writeQueue = writeQueue.catch(() => {}).then(async () => {
    if (desktop) return replaceDisk(snapshot);
    const db = await openConversationDatabase();
    const transaction = db.transaction(CONVERSATION_STORE, 'readwrite');
    const store = transaction.objectStore(CONVERSATION_STORE);
    store.clear();
    snapshot.forEach(item => store.put(item));
    await transactionDone(transaction);
  });
  return writeQueue;
}

export async function prepareContentStore() {
  if (!desktop) return;
  const marker = 'disk-v2:' + localStorage.getItem('ai_chat_workspace');
  if (await getContentMetadata(marker)) return;
  const db = await openConversationDatabase();
  const read = (store, key) => requestResult(db.transaction(store).objectStore(store)[key]());
  const conversations = await read(CONVERSATION_STORE, 'getAll');
  const ids = await read(IMAGE_STORE, 'getAllKeys');
  await migrateBrowserData(conversations, ids, id => requestResult(db.transaction(IMAGE_STORE).objectStore(IMAGE_STORE).get(id)));
  await setContentMetadata(marker, true);
}

export async function waitForConversationWrites() {
  return writeQueue;
}

export async function getContentMetadata(key, defaultValue = null) {
  const db = await openConversationDatabase();
  const transaction = db.transaction(META_STORE, 'readonly');
  const record = await requestResult(transaction.objectStore(META_STORE).get(key));
  return record ? record.value : defaultValue;
}

export async function setContentMetadata(key, value) {
  const db = await openConversationDatabase();
  const transaction = db.transaction(META_STORE, 'readwrite');
  transaction.objectStore(META_STORE).put({ key, value });
  await transactionDone(transaction);
}

export async function getStoredSnapshots() {
  const db = await openConversationDatabase();
  const transaction = db.transaction(SNAPSHOT_STORE, 'readonly');
  const snapshots = await requestResult(transaction.objectStore(SNAPSHOT_STORE).getAll());
  return snapshots.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function putStoredSnapshot(snapshot) {
  const db = await openConversationDatabase();
  const transaction = db.transaction(SNAPSHOT_STORE, 'readwrite');
  transaction.objectStore(SNAPSHOT_STORE).put(structuredClone(snapshot));
  await transactionDone(transaction);
}

export async function deleteStoredSnapshot(id) {
  const db = await openConversationDatabase();
  const transaction = db.transaction(SNAPSHOT_STORE, 'readwrite');
  transaction.objectStore(SNAPSHOT_STORE).delete(id);
  await transactionDone(transaction);
}

export async function trimStoredSnapshots(maxEntries) {
  const snapshots = await getStoredSnapshots();
  const stale = snapshots.slice(Math.max(0, Number(maxEntries) || 0));
  if (!stale.length) return;
  const db = await openConversationDatabase();
  const transaction = db.transaction(SNAPSHOT_STORE, 'readwrite');
  const store = transaction.objectStore(SNAPSHOT_STORE);
  stale.forEach(item => store.delete(item.id));
  await transactionDone(transaction);
}

/* ------------------------------------------------------------
   图片
   ------------------------------------------------------------
   图片以 Blob 单独存放，历史记录只引用 id —— 绝不把 base64 塞进
   会话数据（历史上运行数据曾因此膨胀到 54MB）。

   record.kind 用来区分用途：
     · 未设置 / 'generated' → 生图结果，进「生图历史」并参与淘汰
     · 'attachment'         → 主页用户上传/粘贴的图片（消息引用它）
     · 'reference'          → 生图页临时选的参考图
   后两类不进历史列表，单独按数量淘汰，避免互相挤掉。
   ------------------------------------------------------------ */

const TRANSIENT_KINDS = ['attachment', 'reference'];

export async function putStoredImage(record) {
  if (desktop) return saveDiskImage(record);
  const db = await openConversationDatabase();
  const transaction = db.transaction(IMAGE_STORE, 'readwrite');
  transaction.objectStore(IMAGE_STORE).put(record);
  await transactionDone(transaction);
  return record;
}

export async function getStoredImage(id) {
  if (desktop) return diskImage(id);
  const db = await openConversationDatabase();
  const transaction = db.transaction(IMAGE_STORE, 'readonly');
  return requestResult(transaction.objectStore(IMAGE_STORE).get(id));
}

export async function getAllStoredImages() {
  if (desktop) return (await disk('images')).images.sort((a,b) => b.createdAt - a.createdAt);
  const db = await openConversationDatabase();
  const transaction = db.transaction(IMAGE_STORE, 'readonly');
  const items = await requestResult(transaction.objectStore(IMAGE_STORE).getAll());
  return items.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

/** 只取「生图结果」，附件与参考图不算历史 */
export async function getAllStoredImageHistory() {
  const items = await getAllStoredImages();
  return items.filter(item => !TRANSIENT_KINDS.includes(item.kind));
}

/** 取某类附件记录（按新→旧） */
export async function getStoredImagesByKind(kind) {
  const items = await getAllStoredImages();
  return items.filter(item => item.kind === kind);
}

export async function deleteStoredImage(id) {
  if (desktop) return disk('images', { meta: { id }, remove: true });
  const db = await openConversationDatabase();
  const transaction = db.transaction(IMAGE_STORE, 'readwrite');
  transaction.objectStore(IMAGE_STORE).delete(id);
  await transactionDone(transaction);
}

async function trimByKind(items, maxEntries) {
  const stale = items.slice(Math.max(0, Number(maxEntries) || 0));
  if (!stale.length) return 0;
  const db = await openConversationDatabase();
  const transaction = db.transaction(IMAGE_STORE, 'readwrite');
  const store = transaction.objectStore(IMAGE_STORE);
  stale.forEach(item => store.delete(item.id));
  await transactionDone(transaction);
  return stale.length;
}

/** 超出上限的旧「生图结果」按创建时间淘汰，防止无限增长。 */
export async function trimStoredImages(maxEntries) {
  if (desktop) return 0;
  return trimByKind(await getAllStoredImageHistory(), maxEntries);
}

/**
 * 淘汰旧的附件 / 参考图。
 * 只淘汰「没有被任何会话消息引用」的那些，避免把历史消息里的图删成破图。
 */
export async function trimStoredImageAttachments(maxEntries, referencedIds = new Set()) {
  if (desktop) return 0;
  const items = (await getAllStoredImages())
    .filter(item => TRANSIENT_KINDS.includes(item.kind))
    .filter(item => !referencedIds.has(item.id));
  return trimByKind(items, maxEntries);
}


