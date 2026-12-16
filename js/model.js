/**
 * GameSS Web - 数据模型
 *
 * 对应安卓项目：
 *   gss/data/model/Manifest.kt        -> FileEntry / Manifest
 *   gss/data/model/RemoteFileItem.kt  -> RemoteFileItem
 *   gss/sync/SyncController.kt        -> SyncProgress / RemoteManifestState / RemoteAddedAction
 *   gss/sync/DiffEngine.kt            -> FileConflict / ConflictType / Diff3WayResult
 *   gss/sync/SyncInspector.kt         -> TaskInspection
 *
 * 约定（与安卓版保持一致，不要改）：
 *  - Manifest 序列化到 manifest.json 时只有 taskId / timestamp / files 三个字段
 *  - FileEntry 字段名 relativePath / size / lastModified / md5，顺序无关但名字必须一致
 *  - relativePath 一律使用 '/' 分隔，且相对「任务根目录」
 *  - lastModified 是毫秒时间戳
 *  - md5 是 32 位小写十六进制字符串
 *
 * 本文件是纯数据定义，不依赖浏览器 API，任何地方都可以直接引用。
 */

// ==================== 常量 ====================

/** 远端清单文件名（与安卓版 SmbStorageClient / WebdavStorageClient 的 MANIFEST_FILE_NAME 一致） */
export const MANIFEST_FILE_NAME = 'manifest.json';

/** base 快照在 IndexedDB 中的键前缀（安卓版存 filesDir/manifest_base_{协议}_{taskId}.json） */
export const BASE_KEY_PREFIX = 'base:';

/** 冲突类型（对应安卓版 ConflictType 枚举） */
export const ConflictType = Object.freeze({
  /** 两边都修改了同一个文件 */
  BOTH_MODIFIED: 'BOTH_MODIFIED',
  /** 本地删除，但远端修改过 */
  LOCAL_DELETED_REMOTE_MODIFIED: 'LOCAL_DELETED_REMOTE_MODIFIED',
  /** 远端删除，但本地修改过 */
  REMOTE_DELETED_LOCAL_MODIFIED: 'REMOTE_DELETED_LOCAL_MODIFIED',
});

/** 「来源未知的远端文件」的处理方式（对应安卓版 RemoteAddedAction 枚举） */
export const RemoteAddedAction = Object.freeze({
  /** 同步到本地：视为合法存档，下载到本地 */
  SYNC: 'SYNC',
  /** 删除远端文件：视为多余/垃圾文件，从远端删除 */
  DELETE_REMOTE: 'DELETE_REMOTE',
});

/** 快捷/智能同步未执行的原因（对应安卓版 SkipReason 枚举） */
export const SkipReason = Object.freeze({
  /** 目录未选择（对应安卓版「服务器地址为空」） */
  SERVER_NOT_CONFIGURED: 'SERVER_NOT_CONFIGURED',
  /** 远端连通性测试失败（浏览器里是目录不可访问） */
  CONNECTION_FAILED: 'CONNECTION_FAILED',
  /** 远端扫描失败（无法得出校验结论） */
  SCAN_FAILED: 'SCAN_FAILED',
});

// ==================== 数据结构 ====================

/**
 * 单条文件元数据（对应 android FileEntry）
 *
 * @typedef {Object} FileEntry
 * @property {string} relativePath 相对路径，如 "saves/slot1.sav"（'/' 分隔）
 * @property {number} size         文件大小 (bytes)
 * @property {number} lastModified 最后修改时间戳 (ms)
 * @property {string} md5          文件 MD5（32 位小写 hex）
 */

/**
 * 存档同步清单（对应 android Manifest，也就是 manifest.json 的内容）
 *
 * 注意：**不要往这里加协议字段**。manifest.json 表达的是「这个目录里有哪些文件」，
 * 与「通过什么协议访问这个目录」无关；加了会导致不同设备互相覆写。
 *
 * @typedef {Object} Manifest
 * @property {string} taskId
 * @property {number} timestamp
 * @property {FileEntry[]} files
 */

/**
 * 远端扫描得到的单个文件（对应 android RemoteFileItem）
 *
 * scanRemoteTree 返回 Map<relativePath, RemoteFileItem>，
 * 其中 path 是相对共享根/远端根的完整路径，供 forceRebuild 删除远端文件时使用。
 *
 * @typedef {Object} RemoteFileItem
 * @property {string} name
 * @property {string} path          相对远端根的完整路径
 * @property {boolean} isDirectory
 * @property {number} size
 * @property {number} lastModified
 */

/**
 * 单个文件的冲突信息（对应 android FileConflict）
 *
 * @typedef {Object} FileConflict
 * @property {string} relativePath
 * @property {FileEntry|null} local  本地已删除时为 null
 * @property {FileEntry|null} remote 远端已删除时为 null
 * @property {string} type          ConflictType 之一
 */

/**
 * 3-Way 三方增量 Diff 对比结果（对应 android Diff3WayResult）
 *
 * 字段名与安卓版严格一致，便于逐行对照迁移。
 *
 * @typedef {Object} Diff3WayResult
 * @property {FileEntry[]} pushUpload              本地新增或修改，推送时需上传到远端
 * @property {FileEntry[]} pushDeleteRemote        本地已删除，推送时需在远端删除
 * @property {FileEntry[]} pullDownload            远端新增或修改，拉取时需下载到本地
 * @property {FileEntry[]} pullDeleteLocal         远端已删除，拉取时需在本地删除
 * @property {FileConflict[]} conflicts            存在冲突的文件：不能自动处理
 * @property {boolean} needsBaseRebuildChoice      base 快照缺失且两边都有文件
 * @property {boolean} remoteWipedOut              远端被整体清空
 * @property {FileEntry[]} remoteDeletedButLocalExists 远端已删、本地仍在且未改动（外部删除）
 * @property {FileEntry[]} remoteDeletedNormally   远端已删、本地仍在且未改动（另一台设备正常推送的删除）
 * @property {FileEntry[]} remoteAddedOutsideApp   远端有、清单里没有记录的文件（绕过 App 加入的）
 * @property {FileEntry[]} remoteModifiedOutsideApp 远端磁盘大小与远端 manifest 记录不一致的文件（绕过 App 改过的）
 * @property {boolean} remoteManifestMissing       远端 manifest.json 丢失（但远端仍有文件）
 * @property {boolean} hasConcurrentChanges        本地与远端都相对 base 发生过改动
 * @property {boolean} canPushSafely               推送是否可安全执行
 * @property {boolean} canPullSafely               同步是否可安全执行
 */

/**
 * 单个任务的校验结论（对应 android TaskInspection）
 *
 * @typedef {Object} TaskInspection
 * @property {string} taskName
 * @property {number} localChanges   本地有未推送的变动数（新增 + 修改 + 删除）
 * @property {number} remoteChanges  远端有需要拉取的变动数（新增 + 修改 + 删除）
 * @property {number} conflicts      冲突文件数
 * @property {boolean} needsBaseRebuildChoice
 * @property {number} remoteDeleted  远端已删除、本地仍存在的文件数（外部删除）
 * @property {number} remoteAddedOutside 远端来源未知的文件数
 * @property {number} remoteModifiedOutside 远端文件被外部修改（磁盘大小与 manifest 记录不一致）的文件数
 * @property {boolean} remoteManifestRebuilt 远端清单丢失但内容一致，已静默补回
 * @property {boolean} remoteManifestLost    远端清单丢失
 * @property {boolean} hasConcurrentChanges
 * @property {boolean} needsUserDecision
 * @property {boolean} hasLocalChanges
 * @property {boolean} hasRemoteChanges
 */

/**
 * 3-Way 引擎进度事件（对应 android SyncProgress）
 *
 * statusText 原样来自安卓版文案（strings.xml / SyncController 内的字符串），
 * 日志区直接显示它，不要自行改写。
 *
 * @typedef {Object} SyncProgress
 * @property {string} currentFile
 * @property {number} transferredCount
 * @property {number} totalCount
 * @property {string} statusText
 * @property {boolean} isCompleted
 * @property {string|null} error
 * @property {FileConflict[]} conflicts
 * @property {boolean} needsBaseRebuildChoice
 * @property {boolean} remoteWipedOut
 * @property {boolean} localHasUnpushedChanges
 * @property {boolean} remoteHasDeletedFiles
 * @property {FileEntry[]} remoteDeletedFiles
 * @property {boolean} remoteDeletedNormally
 * @property {FileEntry[]} remoteAddedOutside
 * @property {FileEntry[]} remoteModifiedOutside
 * @property {boolean} hasConcurrentChanges
 */

/**
 * 远端真实状态构建结果（对应 android RemoteManifestState）
 *
 * @typedef {Object} RemoteManifestState
 * @property {Manifest} manifest                         由远端真实文件推导出的清单
 * @property {boolean} hasStoredManifest                 远端是否存在 manifest.json
 * @property {number} realFileCount                      远端实际扫描到的文件数
 * @property {string[]} md5FailedFiles                   读取 MD5 失败、已被排除的文件相对路径
 * @property {number} md5ReusedFromJson                  直接采信 json 记录而复用 MD5 的文件数（未下载）
 * @property {number} md5Downloaded                      因为新增/大小变化/json 缺 MD5 而校验的文件数
 * @property {Map<string, File>} cachedFiles             相对路径 -> 已在本地缓存好的远端文件
 * @property {string[]} remotelyDeletedOutsideApp        清单记录过、但远端磁盘上已不存在的文件路径
 * @property {string[]} remotelyAddedOutsideApp          远端磁盘上有、但清单里没有记录的文件路径
 * @property {string[]} remotelyModifiedOutsideApp       远端磁盘上的文件大小与清单记录不一致的路径
 */

// ==================== 构造函数 ====================

/**
 * 创建 FileEntry。不传的数值字段给 0，避免 undefined 进入比较逻辑。
 *
 * @param {{relativePath: string, size?: number, lastModified?: number, md5?: string}} raw
 * @returns {FileEntry}
 */
export function makeFileEntry(raw) {
  return {
    relativePath: String(raw.relativePath ?? ''),
    size: Number(raw.size ?? 0),
    lastModified: Number(raw.lastModified ?? 0),
    md5: String(raw.md5 ?? ''),
  };
}

/**
 * 创建 Manifest。
 *
 * @param {string} taskId
 * @param {FileEntry[]} files
 * @param {number} [timestamp] 不传则用当前时间
 * @returns {Manifest}
 */
export function makeManifest(taskId, files, timestamp) {
  return {
    taskId: String(taskId ?? ''),
    timestamp: Number(timestamp ?? Date.now()),
    files: (files || []).map(makeFileEntry),
  };
}

/**
 * 创建空的 Diff3WayResult（用于「需要用户先选基准」等提前返回的场景）。
 *
 * 对应安卓版 DiffEngine 里两个提前 return 的构造：
 *   return Diff3WayResult(pushUpload = emptyList(), ..., needsBaseRebuildChoice = true, ...)
 *
 * @returns {Diff3WayResult}
 */
export function makeEmptyDiffResult() {
  return {
    pushUpload: [],
    pushDeleteRemote: [],
    pullDownload: [],
    pullDeleteLocal: [],
    conflicts: [],
    needsBaseRebuildChoice: false,
    remoteWipedOut: false,
    remoteDeletedButLocalExists: [],
    remoteDeletedNormally: [],
    remoteAddedOutsideApp: [],
    remoteModifiedOutsideApp: [],
    remoteManifestMissing: false,
    hasConcurrentChanges: false,
  };
}

/**
 * 创建空的 SyncProgress。
 *
 * @param {Partial<SyncProgress>} [overrides]
 * @returns {SyncProgress}
 */
export function makeSyncProgress(overrides) {
  return {
    currentFile: '',
    transferredCount: 0,
    totalCount: 0,
    statusText: '',
    isCompleted: false,
    error: null,
    conflicts: [],
    needsBaseRebuildChoice: false,
    remoteWipedOut: false,
    localHasUnpushedChanges: false,
    remoteHasDeletedFiles: false,
    remoteDeletedFiles: [],
    remoteDeletedNormally: false,
    remoteAddedOutside: [],
    remoteModifiedOutside: [],
    hasConcurrentChanges: false,
    ...(overrides || {}),
  };
}

// ==================== 工具函数 ====================

/**
 * 按 relativePath 建索引。安卓版用的是 associateBy { it.relativePath }。
 *
 * @param {FileEntry[]|null|undefined} files
 * @returns {Map<string, FileEntry>}
 */
export function indexByPath(files) {
  /** @type {Map<string, FileEntry>} */
  const map = new Map();
  if (!files) return map;
  for (const file of files) {
    if (file && file.relativePath) map.set(file.relativePath, file);
  }
  return map;
}

/**
 * 按 relativePath 去重，保留首次出现的项。
 * 对应安卓版的 distinctBy { it.relativePath }。
 *
 * @param {FileEntry[]} list
 * @returns {FileEntry[]}
 */
export function distinctByPath(list) {
  const seen = new Set();
  /** @type {FileEntry[]} */
  const out = [];
  for (const item of list) {
    if (!item || !item.relativePath) continue;
    if (seen.has(item.relativePath)) continue;
    seen.add(item.relativePath);
    out.push(item);
  }
  return out;
}

/**
 * 拼接远端路径，处理任务目录为空的边界情况。
 * 对应安卓版 SyncController.joinRemotePath。
 *
 * @param {string} base
 * @param {string} child
 * @returns {string}
 */
export function joinRemotePath(base, child) {
  const cleanBase = String(base ?? '').trim().replace(/^\/+|\/+$/g, '');
  const cleanChild = String(child ?? '').trim().replace(/^\/+/, '');
  return cleanBase.length === 0 ? cleanChild : `${cleanBase}/${cleanChild}`;
}

/**
 * 规范化路径：统一分隔符并去掉首尾斜杠。
 * 对应安卓版 WebdavStorageClient.cleanPath。
 *
 * @param {string} path
 * @returns {string}
 */
export function cleanPath(path) {
  return String(path ?? '').replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '');
}

/**
 * 校验 manifest.json 解析出的对象，返回可安全使用的 Manifest 或 null。
 *
 * 安卓版用 Gson 反序列化，字段缺失时会得到 null/0，这里做等价兜底，
 * 避免一个损坏的清单让整个同步流程抛异常。
 *
 * @param {any} raw
 * @returns {Manifest|null}
 */
export function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.files)) return null;
  const files = [];
  for (const item of raw.files) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.relativePath !== 'string' || item.relativePath.length === 0) continue;
    files.push(makeFileEntry(item));
  }
  return {
    taskId: String(raw.taskId ?? ''),
    timestamp: Number(raw.timestamp ?? 0),
    files,
  };
}

/**
 * 输出为 manifest.json 的纯对象（保证不会把内部字段写进文件）。
 *
 * **只写这三个字段**，和安卓版 Gson 的序列化结果保持一致。
 *
 * @param {Manifest} manifest
 * @returns {{taskId: string, timestamp: number, files: FileEntry[]}}
 */
export function manifestToJSON(manifest) {
  return {
    taskId: manifest.taskId,
    timestamp: manifest.timestamp,
    files: manifest.files.map((f) => ({
      relativePath: f.relativePath,
      size: f.size,
      lastModified: f.lastModified,
      md5: f.md5,
    })),
  };
}
