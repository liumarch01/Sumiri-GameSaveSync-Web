/**
 * GameSS Web - 持久化存储
 *
 * 对应安卓项目：
 *   gss/data/local/PreferencesManager.kt  -> 任务列表 / 当前任务
 *   gss/sync/SyncController.kt            -> base 快照读写（loadBaseManifest / saveBaseManifest）
 *
 * 浏览器里用 IndexedDB：
 *  - 存目录 handle（这是唯一能跨会话记住目录授权的办法）
 *  - 存任务列表
 *  - 存 base 快照（同步基准，丢了就会弹「选择基准版本」）
 *
 * base 快照的键沿用安卓版命名规则：base:{taskId}
 * 安卓版文件名是 manifest_base_{smb|webdav}_{taskId}.json，
 * Web 版没有协议概念，所以只留 taskId。
 */

import { BASE_KEY_PREFIX, normalizeManifest, manifestToJSON } from './model.js';

const DB_NAME = 'gamess_web';
const DB_VERSION = 1;

/** 对象仓库名 */
const STORE_DIRS = 'dirs';       // key -> FileSystemDirectoryHandle
const STORE_TASKS = 'tasks';     // 'task_list' -> SyncTask[]
const STORE_BASE = 'base';       // 'base:{taskId}' -> Manifest
const STORE_META = 'meta';       // 杂项：activeTaskId 等

/** @type {Promise<IDBDatabase>|null} */
let dbPromise = null;

/**
 * 打开数据库（首次会建表）。
 * @returns {Promise<IDBDatabase>}
 */
function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_DIRS)) db.createObjectStore(STORE_DIRS);
      if (!db.objectStoreNames.contains(STORE_TASKS)) db.createObjectStore(STORE_TASKS);
      if (!db.objectStoreNames.contains(STORE_BASE)) db.createObjectStore(STORE_BASE);
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

/**
 * 通用读。
 * @param {string} storeName
 * @param {string} key
 */
async function get(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * 通用写。
 * @param {string} storeName
 * @param {string} key
 * @param {any} value
 */
async function put(storeName, key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * 通用删。
 * @param {string} storeName
 * @param {string} key
 */
async function del(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ==================== 目录 handle ====================

/** 目录 handle 的存储键前缀：local:{taskId} / remote:{taskId} */
const DIR_LOCAL_PREFIX = 'local:';
const DIR_REMOTE_PREFIX = 'remote:';

/** 旧版（单任务时代）使用的键，仅用于迁移 */
const LEGACY_DIR_LOCAL = 'local';
const LEGACY_DIR_REMOTE = 'remote';

function dirKey(which, taskId) {
  return (which === 'local' ? DIR_LOCAL_PREFIX : DIR_REMOTE_PREFIX) + taskId;
}

/**
 * 列出某个任务的两个目录 handle。
 * @param {string} taskId
 * @returns {Promise<{local: FileSystemDirectoryHandle|undefined, remote: FileSystemDirectoryHandle|undefined}>}
 */
export async function loadTaskDirs(taskId) {
  const [local, remote] = await Promise.all([
    get(STORE_DIRS, dirKey('local', taskId)),
    get(STORE_DIRS, dirKey('remote', taskId)),
  ]);
  return { local, remote };
}

/**
 * 任务重命名时，把两个目录 handle 的键也一起迁移，避免丢目录绑定。
 * @param {string} oldTaskId
 * @param {string} newTaskId
 */
export async function renameTaskDirs(oldTaskId, newTaskId) {
  for (const which of ['local', 'remote']) {
    const value = await get(STORE_DIRS, dirKey(which, oldTaskId));
    if (!value) continue;
    await put(STORE_DIRS, dirKey(which, newTaskId), value);
    await del(STORE_DIRS, dirKey(which, oldTaskId));
  }
}

/**
 * 删除任务时清理它的两个目录 handle。
 * @param {string} taskId
 */
export async function clearTaskDirs(taskId) {
  await Promise.all([
    del(STORE_DIRS, dirKey('local', taskId)),
    del(STORE_DIRS, dirKey('remote', taskId)),
  ]);
}

/**
 * 保存目录 handle。Web 版每个任务各自绑定一对目录，因此键里带任务名。
 * @param {'local'|'remote'} which
 * @param {string} taskId
 * @param {FileSystemDirectoryHandle} handle
 */
export async function saveDirHandle(which, taskId, handle) {
  await put(STORE_DIRS, dirKey(which, taskId), handle);
}

/**
 * 读取目录 handle（不保证仍有权访问，需配合 fs.ensurePermission）。
 * @param {'local'|'remote'} which
 * @param {string} taskId
 * @returns {Promise<FileSystemDirectoryHandle|undefined>}
 */
export async function loadDirHandle(which, taskId) {
  return get(STORE_DIRS, dirKey(which, taskId));
}

/**
 * 清除目录 handle。
 * @param {'local'|'remote'} which
 * @param {string} taskId
 */
export async function clearDirHandle(which, taskId) {
  return del(STORE_DIRS, dirKey(which, taskId));
}

/**
 * 迁移旧版单任务数据：如果存在旧键（'local' / 'remote'）且新键不存在，
 * 就把旧 handle 搬到默认任务名下。第一次运行新版本时执行一次即可。
 * @param {string} taskId 要迁移到的任务名（通常是旧版 taskId）
 */
export async function migrateLegacyDirHandles(taskId) {
  for (const [which, legacyKey] of [['local', LEGACY_DIR_LOCAL], ['remote', LEGACY_DIR_REMOTE]]) {
    const oldValue = await get(STORE_DIRS, legacyKey);
    if (!oldValue) continue;
    const exists = await get(STORE_DIRS, dirKey(which, taskId));
    if (!exists) await put(STORE_DIRS, dirKey(which, taskId), oldValue);
    await del(STORE_DIRS, legacyKey);
  }
}

// ==================== 任务列表 ====================

/**
 * 保存任务列表（对应 PreferencesManager.saveTaskList）。
 *
 * 任务结构（对应 android SyncTask，去掉了 Web 版不需要的字段）：
 * @typedef {Object} WebTask
 * @property {string} id          任务名（两台设备一致）
 * @property {string} note        备注（可选），例如「电脑存档」
 *
 * @param {WebTask[]} tasks
 */
export async function saveTaskList(tasks) {
  await put(STORE_TASKS, 'task_list', tasks);
}

/**
 * 读取任务列表。
 * @returns {Promise<WebTask[]>}
 */
export async function loadTaskList() {
  const value = await get(STORE_TASKS, 'task_list');
  return Array.isArray(value) ? value : [];
}

// ==================== base 快照 ====================

/**
 * base 快照的存储键。
 * @param {string} taskId
 */
export function baseKey(taskId) {
  return `${BASE_KEY_PREFIX}${taskId}`;
}

/**
 * 读取 base 快照（对应 SyncController.loadBaseManifest）。
 *
 * @param {string} taskId
 * @returns {Promise<import('./model.js').Manifest|null>} 没有则返回 null，
 *          触发 diff 的 needsBaseRebuildChoice
 */
export async function loadBaseManifest(taskId) {
  const raw = await get(STORE_BASE, baseKey(taskId));
  if (!raw) return null;
  return normalizeManifest(raw);
}

/**
 * 保存 base 快照（对应 SyncController.saveBaseManifest）。
 *
 * @param {string} taskId
 * @param {import('./model.js').Manifest} manifest
 */
export async function saveBaseManifest(taskId, manifest) {
  await put(STORE_BASE, baseKey(taskId), manifestToJSON(manifest));
}

/**
 * 删除 base 快照。
 * @param {string} taskId
 */
export async function deleteBaseManifest(taskId) {
  await del(STORE_BASE, baseKey(taskId));
}

/**
 * 任务改名时把 base 快照一起改名（对应 SyncController.renameBaseManifest）。
 *
 * 否则新任务名对应不到旧 base，会被判定为「基准丢失」，
 * 从而弹出「以本地为准还是以远端为准」的询问。
 *
 * @param {string} oldTaskId
 * @param {string} newTaskId
 */
export async function renameBaseManifest(oldTaskId, newTaskId) {
  const existing = await get(STORE_BASE, baseKey(oldTaskId));
  if (!existing) return;
  await put(STORE_BASE, baseKey(newTaskId), existing);
  await del(STORE_BASE, baseKey(oldTaskId));
}

// ==================== 杂项 ====================

/**
 * 保存「当前选中的任务」。
 * @param {string} taskId
 */
export async function saveActiveTaskId(taskId) {
  await put(STORE_META, 'active_task_id', taskId);
}

/**
 * 读取「当前选中的任务」。
 * @returns {Promise<string>}
 */
export async function loadActiveTaskId() {
  const value = await get(STORE_META, 'active_task_id');
  return typeof value === 'string' ? value : '';
}

/**
 * 清空全部数据（对应 PreferencesManager.clearAll）。
 */
export async function clearAll() {
  const db = await openDb();
  const storeNames = [STORE_DIRS, STORE_TASKS, STORE_BASE, STORE_META];
  await new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');
    for (const name of storeNames) tx.objectStore(name).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
