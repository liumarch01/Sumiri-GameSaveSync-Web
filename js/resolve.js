/**
 * GameSS Web - 决策类操作
 *
 * 对应安卓版 SyncController.kt 里的三个「用户拍板之后」的流程：
 *   resolveConflict             -> resolveConflict()
 *   resolveRemoteDeleted        -> resolveRemoteDeleted()
 *   resolveRemoteAddedOutside   -> resolveRemoteAddedOutside()
 *
 * 每个流程完成后都会：
 *   1. 用本地真实扫描结果重新生成 manifest.json 写到远端
 *   2. 通过 emit({__baseReady}) 把新的 base 交给调用方保存到 IndexedDB
 */

import { makeFileEntry, makeManifest, makeSyncProgress } from './model.js';
import {
  scanTree,
  buildManifestWithMd5,
  readFileAt,
  writeFileAt,
  deleteFileAt,
  writeManifest,
} from './fs.js';

function emitStatus(emit, statusText) {
  emit(makeSyncProgress({ statusText }));
}

function emitBaseReady(emit, manifest) {
  emit({ ...makeSyncProgress(), __baseReady: manifest });
}

function errMessage(err) {
  return err && err.message ? err.message : String(err);
}

/**
 * 扫描本地目录并重新生成清单（真实计算 MD5）
 * @param {string} taskId
 * @param {FileSystemDirectoryHandle} localDir
 */
async function scanLocal(taskId, localDir) {
  const items = await scanTree(localDir);
  return buildManifestWithMd5(taskId, items, { dirHandle: localDir });
}

/**
 * 处理完成后刷新：重新生成清单、写远端清单、发出 base 更新。
 *
 * 对应安卓版 resolve* 流程末尾：
 *   saveBaseManifestAligned(...)
 *   clientFor(server).writeManifest(server, shareName, task.remotePath, ...)
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {(p: any) => void} params.emit
 */
async function refreshAfterAction({ taskId, localDir, remoteDir, emit }) {
  const localManifest = await scanLocal(taskId, localDir);
  try {
    await writeManifest(remoteDir, localManifest);
  } catch {
    // 远端清单写入失败不影响本地 base 更新；base 仍以本地真实状态为准
  }
  emitBaseReady(emit, localManifest);
}

// ==================== 冲突解决 ====================

/**
 * 解决单个文件冲突。
 *
 * 对应安卓版 SyncController.resolveConflict：
 *   keepLocal = true  -> 本地为准：上传覆盖远端，或本地已删则删除远端
 *   keepLocal = false -> 远端为准：下载覆盖本地，或远端已删则删除本地
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {import('./model.js').FileConflict} params.conflict
 * @param {boolean} params.keepLocal
 * @param {(p: import('./model.js').SyncProgress) => void} params.emit
 */
export async function resolveConflict(params) {
  const { taskId, localDir, remoteDir, conflict, keepLocal, emit } = params;
  const relativePath = conflict.relativePath;

  emitStatus(emit, `正在解决冲突: ${relativePath}（${keepLocal ? '保留本地' : '使用远端'}）`);

  try {
    if (keepLocal) {
      if (conflict.local !== null && (await readFileAt(localDir, relativePath))) {
        // 本地有文件 -> 上传覆盖远端
        const localFile = await readFileAt(localDir, relativePath);
        await writeFileAt(remoteDir, relativePath, localFile);
      } else {
        // 本地已删除 -> 删除远端
        await deleteFileAt(remoteDir, relativePath);
      }
    } else {
      if (conflict.remote !== null) {
        // 远端有文件 -> 下载覆盖本地
        const remoteFile = await readFileAt(remoteDir, relativePath);
        if (remoteFile) {
          await writeFileAt(localDir, relativePath, remoteFile);
        }
      } else {
        // 远端已删除 -> 删除本地
        await deleteFileAt(localDir, relativePath);
      }
    }
  } catch (err) {
    emit(makeSyncProgress({ error: `解决冲突 ${relativePath} 失败: ${errMessage(err)}` }));
    return;
  }

  await refreshAfterAction({ taskId, localDir, remoteDir, emit });
  emit(
    makeSyncProgress({
      statusText: `冲突已解决: ${relativePath}`,
      isCompleted: true,
    })
  );
}

// ==================== 远端文件缺失处理 ====================

/**
 * 处理「远端文件不存在、本地仍存在」的情况。
 *
 * 对应安卓版 SyncController.resolveRemoteDeleted：
 *   applyDelete = true  -> 以远端为准，删除本地文件
 *   applyDelete = false -> 以本地为准，把文件重新上传到远端
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {import('./model.js').FileEntry[]} params.deletedFiles
 * @param {boolean} params.applyDelete
 * @param {(p: import('./model.js').SyncProgress) => void} params.emit
 */
export async function resolveRemoteDeleted(params) {
  const { taskId, localDir, remoteDir, deletedFiles, applyDelete, emit } = params;

  let count = 0;
  for (const entry of deletedFiles) {
    count++;
    emit(
      makeSyncProgress({
        transferredCount: count,
        totalCount: deletedFiles.length,
        statusText: applyDelete
          ? `正在删除本地: ${entry.relativePath}`
          : `正在重新上传: ${entry.relativePath}`,
      })
    );

    try {
      if (applyDelete) {
        await deleteFileAt(localDir, entry.relativePath);
      } else {
        const localFile = await readFileAt(localDir, entry.relativePath);
        if (localFile) {
          await writeFileAt(remoteDir, entry.relativePath, localFile);
        }
      }
    } catch (err) {
      emit(makeSyncProgress({ error: `处理 ${entry.relativePath} 失败: ${errMessage(err)}` }));
      return;
    }
  }

  await refreshAfterAction({ taskId, localDir, remoteDir, emit });
  emit(
    makeSyncProgress({
      statusText: applyDelete
        ? `已按远端为准删除 ${deletedFiles.length} 个本地文件`
        : `已将 ${deletedFiles.length} 个文件重新上传到远端`,
      isCompleted: true,
    })
  );
}

// ==================== 来源未知文件处理 ====================

/**
 * 处理「远端存在来源未知文件」。
 *
 * 对应安卓版 SyncController.resolveRemoteAddedOutside：
 *   action = SYNC          -> 从远端下载到本地
 *   action = DELETE_REMOTE -> 从远端删除
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {import('./model.js').FileEntry[]} params.files
 * @param {'SYNC'|'DELETE_REMOTE'} params.action
 * @param {(p: import('./model.js').SyncProgress) => void} params.emit
 */
export async function resolveRemoteAddedOutside(params) {
  const { taskId, localDir, remoteDir, files, action, emit } = params;

  let count = 0;
  for (const entry of files) {
    count++;
    emit(
      makeSyncProgress({
        transferredCount: count,
        totalCount: files.length,
        statusText:
          action === 'SYNC'
            ? `正在下载: ${entry.relativePath}`
            : `正在删除远端: ${entry.relativePath}`,
      })
    );

    try {
      if (action === 'SYNC') {
        const remoteFile = await readFileAt(remoteDir, entry.relativePath);
        if (!remoteFile) {
          emit(makeSyncProgress({ error: `下载 ${entry.relativePath} 失败: 远端文件不存在` }));
          return;
        }
        await writeFileAt(localDir, entry.relativePath, remoteFile);
      } else {
        await deleteFileAt(remoteDir, entry.relativePath);
      }
    } catch (err) {
      emit(makeSyncProgress({ error: `处理 ${entry.relativePath} 失败: ${errMessage(err)}` }));
      return;
    }
  }

  await refreshAfterAction({ taskId, localDir, remoteDir, emit });
  emit(
    makeSyncProgress({
      statusText:
        action === 'SYNC'
          ? `已将 ${files.length} 个文件同步到本地`
          : `已删除远端 ${files.length} 个文件`,
      isCompleted: true,
    })
  );
}
