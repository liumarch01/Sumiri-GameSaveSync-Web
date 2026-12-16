/**
 * GameSS Web - 文件系统访问层
 *
 * 这是整个项目里**唯一**和浏览器 File System Access API 打交道的地方。
 * 对应安卓项目里的：
 *   gss/data/local/LocalFileEngine.kt    -> scanTree / scanLocalManifest
 *   gss/data/remote/StorageClient.kt     -> 读清单 / 扫描远端树
 *   gss/sync/SyncController.buildRemoteManifest -> scanRemoteState
 *
 * Web 版把「远端」换成了「你选的目标目录」。名字仍然用 remote，
 * 是为了让 diff 逻辑可以逐行对照安卓版。
 *
 * 全部 API 都是 File System Access API（Chromium 内核专有），
 * 且必须在 https:// 或 http://localhost 下才能使用；file:// 会直接失败。
 */

import {
  MANIFEST_FILE_NAME,
  makeFileEntry,
  makeManifest,
  normalizeManifest,
  manifestToJSON,
} from './model.js';
import { md5Bytes, md5File } from './md5.js';

// ==================== 环境检测 ====================

/**
 * 当前是否支持 File System Access API。
 * @returns {boolean}
 */
export function isFileSystemAccessSupported() {
  return typeof window !== 'undefined' &&
    typeof window.showDirectoryPicker === 'function' &&
    window.isSecureContext === true;
}

/**
 * 检查当前页面环境，返回给界面判断用。
 *
 * 注意：file:// 下 isSecureContext 为 false，showDirectoryPicker 不可用，
 * 这是浏览器的硬限制，不是代码问题。
 *
 * @returns {{ok: boolean, isFileProtocol: boolean, isChromium: boolean, reason: string}}
 */
export function checkEnvironment() {
  const isFileProtocol = typeof location !== 'undefined' && location.protocol === 'file:';
  const isChromium = /Chrome|Chromium|Edg\//.test(navigator.userAgent) && !/Firefox/.test(navigator.userAgent);
  const supported = isFileSystemAccessSupported();

  let reason = '';
  if (isFileProtocol) {
    reason = '当前通过 file:// 打开，浏览器禁止调用目录选择器。请改用 http(s) 访问（例如 GitHub Pages / Cloudflare Pages）。';
  } else if (!supported) {
    reason = '当前浏览器不支持 File System Access API。请使用 Chrome / Edge 等 Chromium 内核浏览器。';
  }

  return { ok: supported, isFileProtocol, isChromium, reason };
}

// ==================== 目录选择与权限 ====================

/**
 * 弹出目录选择器。
 * @param {Object} [options]
 * @param {string} [options.id]       记忆用的 id（同一个 id 下次会打开上次的位置）
 * @param {'read'|'readwrite'} [options.mode]
 * @returns {Promise<FileSystemDirectoryHandle|null>} 用户取消时返回 null
 */
export async function pickDirectory(options = {}) {
  try {
    return await window.showDirectoryPicker({
      id: options.id,
      mode: options.mode || 'readwrite',
    });
  } catch (err) {
    // 用户主动取消（AbortError）不算错误
    if (err && err.name === 'AbortError') return null;
    throw err;
  }
}

/**
 * 询问并获取目录权限。
 *
 * handle 存进 IndexedDB 后，下次打开页面需要重新确认权限，
 * 而且 requestPermission 必须由用户手势触发。
 *
 * @param {FileSystemHandle} handle
 * @param {'read'|'readwrite'} [mode]
 * @returns {Promise<boolean>}
 */
export async function ensurePermission(handle, mode = 'readwrite') {
  const options = { mode };
  if ((await handle.queryPermission(options)) === 'granted') return true;
  if ((await handle.requestPermission(options)) === 'granted') return true;
  return false;
}

// ==================== 扫描 ====================

/**
 * 递归扫描一个目录，返回 相对路径 -> RemoteFileItem。
 *
 * 对应安卓版 StorageClient.scanRemoteTree：
 *  - 只返回真实存在的文件
 *  - 跳过 manifest.json 本身（安卓版同样跳过，否则每次都会把清单当成存档文件）
 *  - 路径统一用 '/' 分隔
 *
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {Object} [options]
 * @param {string} [options.rootPath]  结果里 path 字段的起始前缀，默认 ''
 * @param {(count: number) => void} [options.onProgress]
 * @returns {Promise<Map<string, import('./model.js').RemoteFileItem>>}
 */
export async function scanTree(dirHandle, options = {}) {
  const rootPath = options.rootPath || '';
  /** @type {Map<string, import('./model.js').RemoteFileItem>} */
  const result = new Map();

  await walk(dirHandle, '', rootPath, result, options);
  return result;
}

/**
 * 递归遍历内部实现。
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {string} relativeDir  相对扫描根的目录（'' 表示根）
 * @param {string} rootPath
 * @param {Map<string, import('./model.js').RemoteFileItem>} result
 * @param {{onProgress?: (count: number) => void}} options
 */
async function walk(dirHandle, relativeDir, rootPath, result, options) {
  for await (const entry of dirHandle.values()) {
    // 安卓版：清单文件及其临时文件都不参与文件同步
    if (entry.kind === 'file' && (entry.name === MANIFEST_FILE_NAME || entry.name === MANIFEST_FILE_NAME + '.tmp')) {
      continue;
    }

    const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;

    if (entry.kind === 'directory') {
      await walk(entry, relative, rootPath, result, options);
    } else {
      const file = await entry.getFile();
      result.set(relative, {
        name: entry.name,
        path: rootPath ? `${rootPath}/${relative}` : relative,
        isDirectory: false,
        size: file.size,
        lastModified: file.lastModified,
      });
      if (options.onProgress) options.onProgress(result.size);
    }
  }
}

/**
 * 扫描本地目录并生成完整 Manifest（每个文件真实计算 MD5）。
 *
 * 对应安卓版 LocalFileEngine.generateManifest：
 * 目录不存在时返回空清单，不报错。
 *
 * @param {string} taskId
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {Object} [options]
 * @param {(done: number, total: number, currentPath: string) => void} [options.onProgress]
 * @returns {Promise<import('./model.js').Manifest>}
 */
export async function scanLocalManifest(taskId, dirHandle, options = {}) {
  const items = await scanTree(dirHandle);
  return buildManifestWithMd5(taskId, items, { ...options, dirHandle });
}

/**
 * 把「相对路径 -> RemoteFileItem」补上 MD5，生成 Manifest。
 *
 * @param {string} taskId
 * @param {Map<string, import('./model.js').RemoteFileItem>} items
 * @param {Object} [options]
 * @param {(done: number, total: number, currentPath: string) => void} [options.onProgress]
 * @param {FileSystemDirectoryHandle} [options.dirHandle] 读取文件用，不传则无法计算 MD5
 * @returns {Promise<import('./model.js').Manifest>}
 */
export async function buildManifestWithMd5(taskId, items, options = {}) {
  const files = [];
  const total = items.size;
  let done = 0;

  for (const [relativePath, item] of items) {
    let md5 = '';
    if (options.dirHandle) {
      const file = await readFileAt(options.dirHandle, relativePath);
      if (file) {
        // 永远真实计算，不复用任何缓存结果
        md5 = await md5File(file);
      }
    }
    files.push(
      makeFileEntry({
        relativePath,
        size: item.size,
        lastModified: item.lastModified,
        md5,
      })
    );
    done += 1;
    if (options.onProgress) options.onProgress(done, total, relativePath);
  }

  return makeManifest(taskId, files);
}

/**
 * 按相对路径读取文件。
 * @param {FileSystemDirectoryHandle} rootDir
 * @param {string} relativePath
 * @returns {Promise<File|null>}
 */
export async function readFileAt(rootDir, relativePath) {
  try {
    const segments = splitPath(relativePath);
    const fileName = segments.pop();
    let dir = rootDir;
    for (const seg of segments) {
      dir = await dir.getDirectoryHandle(seg);
    }
    const fileHandle = await dir.getFileHandle(fileName);
    return await fileHandle.getFile();
  } catch {
    return null;
  }
}

/**
 * 判断相对路径下是否存在文件/目录。
 * @param {FileSystemDirectoryHandle} rootDir
 * @param {string} relativePath
 * @returns {Promise<boolean>}
 */
export async function existsAt(rootDir, relativePath) {
  try {
    const segments = splitPath(relativePath);
    const fileName = segments.pop();
    let dir = rootDir;
    for (const seg of segments) {
      dir = await dir.getDirectoryHandle(seg);
    }
    if (!fileName) return true;
    await dir.getFileHandle(fileName);
    return true;
  } catch {
    return false;
  }
}

// ==================== 远端状态构建 ====================

/**
 * 构建「远端真实 Manifest」。
 *
 * 对应安卓版 SyncController.buildRemoteManifest，步骤一致：
 *  1. 递归扫描远端真实文件（真实存在为准）
 *  2. 读取远端 manifest.json 作为 MD5 缓存
 *  3. 逐文件决定 MD5：
 *     ① json 里没有该文件            -> 下载校验（这里就是读文件算）
 *     ② json 有记录，但 size 不同     -> 校验
 *     ③ json 有记录，size 相同        -> 直接信任 json 里的 MD5，不读文件
 *     ④ json 有记录，但 md5 为空/无效 -> 校验
 *  4. 只以真实文件为准：manifest 里有、磁盘上没有的文件不会出现在结果中
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {Object} [params.options]
 * @param {(done: number, total: number, currentPath: string, reason: string) => void} [params.options.onProgress]
 * @param {(note: string) => void} [params.options.onNote] 额外日志输出（清单缺失等）
 * @param {(path: string) => void} [params.options.onModifiedOutside] 检测到外部修改时的回调
 * @returns {Promise<import('./model.js').RemoteManifestState>}
 */
export async function scanRemoteState(params) {
  const { taskId, remoteDir } = params;
  const options = params.options || {};

  // 1. 扫描远端真实文件
  const realFiles = await scanTree(remoteDir);

  // 2. 读取 manifest.json 作为 MD5 缓存（读不到不影响正确性）
  const storedManifest = await readManifest(remoteDir);
  const storedMap = new Map();
  const storedByNameSize = new Map();
  if (storedManifest) {
    for (const entry of storedManifest.files) {
      storedMap.set(entry.relativePath, entry);
      // 兜底索引：文件名 + 大小。与安卓版一致，大小不同则不会命中
      const fileName = entry.relativePath.substring(entry.relativePath.lastIndexOf('/') + 1);
      storedByNameSize.set(`${fileName}|${entry.size}`, entry);
    }
  }

  // 3. 逐文件确定 MD5
  const entries = [];
  const md5Failures = [];
  let reusedFromJson = 0;
  let downloadedForMd5 = 0;
  // 远端磁盘文件与远端 manifest.json 记录大小不一致的路径（绕过 App 改过）
  const modifiedOutsideApp = [];
  let done = 0;
  const total = realFiles.size;

  for (const [relativePath, item] of realFiles) {
    const fileName = relativePath.substring(relativePath.lastIndexOf('/') + 1);
    // 先按相对路径精确匹配；对不上时再按「文件名 + 大小」兜底匹配
    const stored =
      storedMap.get(relativePath) ||
      storedByNameSize.get(`${fileName}|${item.size}`);

    // 只在「按路径精确匹配到清单记录」时，才判断大小是否被改过。
    // 兜底匹配（文件名+大小）不会命中大小不同的条目，不能用来下这个结论。
    const exactStored = storedMap.get(relativePath);
    if (exactStored !== undefined && exactStored.size !== item.size) {
      modifiedOutsideApp.push(relativePath);
      if (options.onModifiedOutside) options.onModifiedOutside(relativePath);
    }

    const trustJson =
      stored !== undefined &&
      stored !== null &&
      stored.size === item.size &&
      typeof stored.md5 === 'string' &&
      stored.md5.length > 0;

    let md5;
    if (trustJson) {
      reusedFromJson += 1;
      md5 = stored.md5;
    } else {
      // 说明为什么这个文件没有被信任，便于定位「明明没改却在重新校验」的问题
      let reason;
      if (!stored) reason = '远端清单无记录';
      else if (stored.size !== item.size) reason = `大小不同（清单=${stored.size}，远端=${item.size}）`;
      else reason = '清单中 MD5 为空';

      downloadedForMd5 += 1;
      const file = await readFileAt(remoteDir, relativePath);
      if (!file) {
        md5Failures.push(relativePath);
        done += 1;
        continue;
      }
      md5 = await md5File(file);

      if (options.onProgress) {
        options.onProgress(done + 1, total, relativePath, reason);
      }
    }

    entries.push(
      makeFileEntry({
        relativePath,
        size: item.size,
        lastModified: item.lastModified,
        md5,
      })
    );
    done += 1;
  }

  // 远端 manifest 里记录过、但磁盘上已经不存在的文件 -> 外部删除
  const remotelyDeletedOutsideApp = storedManifest
    ? storedManifest.files
        .map((f) => f.relativePath)
        .filter((p) => !realFiles.has(p))
    : [];

  // 远端磁盘上有、但 manifest 里没记录 -> 不是通过本 App 添加的
  const remotelyAddedOutsideApp = storedManifest
    ? [...realFiles.keys()].filter((p) => !storedMap.has(p))
    : [];

  return {
    manifest: makeManifest(taskId, entries),
    hasStoredManifest: storedManifest !== null,
    realFileCount: realFiles.size,
    md5FailedFiles: md5Failures,
    md5ReusedFromJson: reusedFromJson,
    md5Downloaded: downloadedForMd5,
    // Web 版不需要「下载缓存复用」：要下载时直接读目标目录即可
    cachedFiles: new Map(),
    remotelyDeletedOutsideApp,
    remotelyAddedOutsideApp,
    // 远端磁盘上的文件大小与 manifest 记录的大小对不上 —— 被绕过 App 改过
    remotelyModifiedOutsideApp: modifiedOutsideApp,
  };
}

// ==================== 清单读写 ====================

/**
 * 读取远端目录下的 manifest.json。
 * 对应安卓版 StorageClient.readManifest：不存在时返回 null，不报错。
 *
 * @param {FileSystemDirectoryHandle} remoteDir
 * @returns {Promise<import('./model.js').Manifest|null>}
 */
export async function readManifest(remoteDir) {
  try {
    const handle = await remoteDir.getFileHandle(MANIFEST_FILE_NAME);
    const file = await handle.getFile();
    const text = await file.text();
    const parsed = JSON.parse(text);
    // 不丢原始字段，只做类型兜底
    return normalizeManifest(parsed);
  } catch {
    // 404 / JSON 损坏 / 权限问题一律按「没有清单」处理，与安卓版一致
    return null;
  }
}

/**
 * 写入 manifest.json 到远端目录根。
 * 对应安卓版 StorageClient.writeManifest：直接覆盖写。
 *
 * 只写 taskId / timestamp / files 三个字段。
 *
 * @param {FileSystemDirectoryHandle} remoteDir
 * @param {import('./model.js').Manifest} manifest
 */
export async function writeManifest(remoteDir, manifest) {
  const handle = await remoteDir.getFileHandle(MANIFEST_FILE_NAME, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(JSON.stringify(manifestToJSON(manifest), null, 2));
  } finally {
    await writable.close();
  }
}

/**
 * 按相对路径读取文件内容为文本，失败返回 null。
 * @param {FileSystemDirectoryHandle} rootDir
 * @param {string} relativePath
 * @returns {Promise<string|null>}
 */
export async function readTextAt(rootDir, relativePath) {
  const file = await readFileAt(rootDir, relativePath);
  if (!file) return null;
  return file.text();
}

/**
 * 写任意文本文件（内部用）。
 * @param {FileSystemDirectoryHandle} rootDir
 * @param {string} relativePath
 * @param {string} text
 */
export async function writeTextAt(rootDir, relativePath, text) {
  const { dir, fileName } = await ensureParentDir(rootDir, relativePath);
  const handle = await dir.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
  } finally {
    await writable.close();
  }
}

// ==================== 写入 / 删除（供第 2 步执行用） ====================

/**
 * 把源目录里的文件写到目标目录（对应安卓版 uploadFile）。
 *
 * @param {FileSystemDirectoryHandle} targetRoot
 * @param {string} relativePath
 * @param {File|Blob} blob
 */
export async function writeFileAt(targetRoot, relativePath, blob) {
  const { dir, fileName } = await ensureParentDir(targetRoot, relativePath);
  const handle = await dir.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(blob);
  } finally {
    await writable.close();
  }
}

/**
 * 删除文件（对应安卓版 deleteItem，isDirectory = false）。
 * 不存在时静默成功，与安卓版「404 视为已删除」一致。
 *
 * @param {FileSystemDirectoryHandle} rootDir
 * @param {string} relativePath
 */
export async function deleteFileAt(rootDir, relativePath) {
  try {
    const segments = splitPath(relativePath);
    const fileName = segments.pop();
    let dir = rootDir;
    for (const seg of segments) {
      dir = await dir.getDirectoryHandle(seg);
    }
    await dir.removeEntry(fileName);
  } catch {
    // 文件本来就不存在，或父目录不存在 -> 视为已删除
  }
}

/**
 * 确保父目录存在，返回父目录 handle 与文件名。
 * @param {FileSystemDirectoryHandle} rootDir
 * @param {string} relativePath
 */
async function ensureParentDir(rootDir, relativePath) {
  const segments = splitPath(relativePath);
  const fileName = segments.pop();
  if (!fileName) throw new Error(`非法路径: ${relativePath}`);
  let dir = rootDir;
  for (const seg of segments) {
    dir = await dir.getDirectoryHandle(seg, { create: true });
  }
  return { dir, fileName };
}

/**
 * 按 '/' 拆路径，过滤掉空串和 .. / .，防止路径逃出根目录。
 * 对应安卓版 cacheFileOf 里的过滤逻辑。
 *
 * @param {string} path
 * @returns {string[]}
 */
export function splitPath(path) {
  return String(path ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '..' && seg !== '.');
}

/**
 * 计算字节的 MD5，给界面做小工具用。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export { md5Bytes };
