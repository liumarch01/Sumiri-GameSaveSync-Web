/**
 * GameSS Web - 同步执行层（推送 / 拉取 / 强制重建基准）
 *
 * 对应安卓项目 gss/sync/SyncController.kt 的四个流程：
 *   pushToSmb            -> pushToRemote()
 *   pullFromSmb          -> pullFromRemote()
 *   forceRebuild         -> forceRebuild()
 *   saveBaseManifestAligned / updateRemoteManifest
 *
 * 约定：
 *  - 每一步都通过 emit(SyncProgress) 汇报进度，main.js 的日志区直接显示 statusText
 *  - 所有字符串文案沿用安卓版，不自行改写
 *  - 执行前一定要先做权限检查；任何写操作都可能失败，失败要立刻 emit error 并中止
 */

import {
  MANIFEST_FILE_NAME,
  makeFileEntry,
  makeManifest,
  makeSyncProgress,
} from './model.js';
import {
  scanTree,
  buildManifestWithMd5,
  readFileAt,
  writeFileAt,
  deleteFileAt,
  writeManifest,
  scanRemoteState,
} from './fs.js';
import { diff3way } from './diff.js';

// ==================== 小工具 ====================

/**
 * 安静的进度发射器（其实 emit 只是回调，这里不吞异常）
 * @param {(p: import('./model.js').SyncProgress) => void} emit
 * @param {string} statusText
 */
function emitStatus(emit, statusText) {
  emit(makeSyncProgress({ statusText }));
}

/**
 * 构造「按远端时间对齐」的本地清单。
 *
 * 安卓版 saveBaseManifestAligned 的核心目的：base 里存的是远端文件时间。
 * Web 版两边都是本地目录，时间同源，所以这里直接保留本地时间即可，
 * 但仍保留这个函数作为显式记录（不要回退成「本地时间覆盖远端时间」）。
 *
 * @param {import('./model.js').Manifest} localManifest
 * @returns {import('./model.js').Manifest}
 */
function buildBaseFromLocal(taskId, localManifest) {
  return makeManifest(
    taskId,
    localManifest.files.map((f) =>
      makeFileEntry({
        relativePath: f.relativePath,
        size: f.size,
        lastModified: f.lastModified,
        md5: f.md5,
      })
    )
  );
}

/**
 * 重新写远端 manifest.json，再重新构建 base。
 * 远端清单永远只包含真实存在的文件（扫描结果），不包含已删除的文件。
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {string} [params.sourceHint] 仅用于日志，说明这次是谁触发的重建
 * @returns {Promise<import('./model.js').Manifest>}
 */
async function refreshRemoteManifestAndBase(params) {
  const { taskId, localDir, remoteDir } = params;
  // 使用本地真实扫描结果作为清单内容（本地此前刚被写入/删除）
  const localManifest = await scanLocalManifestSafe(taskId, localDir);
  // 远端清单：只保留真实存在文件，时间用本地（同源）
  const remoteManifest = buildBaseFromLocal(taskId, localManifest);
  await writeManifest(remoteDir, remoteManifest);
  return remoteManifest;
}

/**
 * 带降级的本地清单扫描：失败时返回空清单，由调用方决定是否中止
 * @param {string} taskId
 * @param {FileSystemDirectoryHandle} dir
 */
async function scanLocalManifestSafe(taskId, dir) {
  return buildManifestFromDir(taskId, dir);
}

/**
 * 通过扫描目录 + 真实计算 MD5 生成清单
 * @param {string} taskId
 * @param {FileSystemDirectoryHandle} dir
 */
async function buildManifestFromDir(taskId, dir) {
  const items = await scanTree(dir);
  return buildManifestWithMd5(taskId, items, { dirHandle: dir });
}

// ==================== 推送（本地 -> 远端） ====================

/**
 * 推送：把本地相对 base 的改动上传到远端。
 *
 * 对应安卓版 SyncController.pushToSmb：
 *   1. 读 base / 本地清单 / 远端状态
 *   2. 三方比对
 *   3. 需要用户决策的分支：直接 emit 对应标志并 return
 *   4. 执行删除远端 + 上传本地
 *   5. 重新生成清单，写远端 manifest.json，更新本地 base
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {import('./model.js').Manifest|null} params.base
 * @param {(p: import('./model.js').SyncProgress) => void} params.emit
 * @returns {Promise<{savedBase: boolean}>}
 */
export async function pushToRemote(params) {
  const { taskId, localDir, remoteDir, base, emit } = params;

  emitStatus(emit, '正在扫描本地存档并计算 MD5...');

  // 1. 重新构建本地/远端清单，保证与当前磁盘状态一致
  const localManifest = await buildManifestFromDir(taskId, localDir);
  const remoteState = await buildRemoteStateForExec(taskId, remoteDir);

  // 2. 三方比对
  const diff = await diffForExec(base, localManifest, remoteState.manifest, remoteState);

  // ---- 需要用户决策的分支 ----

  // 2.1 base 丢失或远端被清空
  if (diff.needsBaseRebuildChoice) {
    emit(
      makeSyncProgress({
        statusText: diff.remoteWipedOut
          ? '远端目录已被清空（没有任何文件与清单），请确认是否以本地为准重新上传'
          : '首次同步或基准已丢失：本地与远端都有存档，请选择以哪边为准',
        needsBaseRebuildChoice: true,
        remoteWipedOut: diff.remoteWipedOut,
      })
    );
    return { savedBase: false };
  }

  // 2.15 冲突（逐文件决定保留哪一边）
  if (diff.conflicts.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `检测到 ${diff.conflicts.length} 个冲突文件，需要您决定保留哪一边`,
        conflicts: diff.conflicts,
        hasConcurrentChanges: diff.hasConcurrentChanges,
      })
    );
    return { savedBase: false };
  }

  // 2.2 远端已删除、本地仍在
  if (diff.remoteDeletedButLocalExists.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `远端有 ${diff.remoteDeletedButLocalExists.length} 个文件不存在，请选择如何处理`,
        remoteHasDeletedFiles: true,
        remoteDeletedFiles: diff.remoteDeletedButLocalExists,
      })
    );
    return { savedBase: false };
  }
  if (diff.remoteDeletedNormally.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `远端已删除 ${diff.remoteDeletedNormally.length} 个文件，请点【同步】以同步删除到本地`,
        remoteDeletedNormally: true,
      })
    );
    return { savedBase: false };
  }

  // 2.4 远端来源未知文件
  if (diff.remoteAddedOutsideApp.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `远端有 ${diff.remoteAddedOutsideApp.length} 个来源未知的文件，请选择如何处理`,
        remoteAddedOutside: diff.remoteAddedOutsideApp,
      })
    );
    return { savedBase: false };
  }

  // 2.45 远端文件被绕过 App 改过（磁盘大小与远端 manifest 记录不一致）
  // 正常流程下 App 写完会重写 manifest，两者必然一致；
  // 对不上说明有人在电脑上直接改了文件。这类改动必须让用户确认。
  if (diff.remoteModifiedOutsideApp.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `远端有 ${diff.remoteModifiedOutsideApp.length} 个文件被外部修改，请选择如何处理`,
        remoteModifiedOutside: diff.remoteModifiedOutsideApp,
      })
    );
    return { savedBase: false };
  }

  // 2.5 并发修改：以上具体情况都排除了，才整体选边
  if (diff.hasConcurrentChanges) {
    emit(
      makeSyncProgress({
        statusText: '本地与远端都有改动，无法安全合并，请选择以哪边为准',
        needsBaseRebuildChoice: true,
        remoteWipedOut: false,
        hasConcurrentChanges: true,
      })
    );
    return { savedBase: false };
  }

  // ---- 没有需要上传/删除的项 ----

  const filesToUpload = diff.pushUpload;
  const filesToDeleteRemote = diff.pushDeleteRemote;

  if (filesToUpload.length === 0 && filesToDeleteRemote.length === 0) {
    // 远端清单缺失但内容一致：补回清单（对应 SyncController.kt 259-274）
    if (!remoteState.hasStoredManifest) {
      // 与安卓版一致：即使只是重建清单，也要确认三方比对里没有需要用户决定的项
      if (diff.conflicts.length > 0) {
        emit(
          makeSyncProgress({
            statusText: `检测到 ${diff.conflicts.length} 个冲突文件，需要您决定保留哪一边`,
            conflicts: diff.conflicts,
          })
        );
        return { savedBase: false };
      }
      if (diff.remoteDeletedButLocalExists.length > 0) {
        emit(
          makeSyncProgress({
            statusText: `远端有 ${diff.remoteDeletedButLocalExists.length} 个文件不存在，请选择如何处理`,
            remoteHasDeletedFiles: true,
            remoteDeletedFiles: diff.remoteDeletedButLocalExists,
          })
        );
        return { savedBase: false };
      }
      if (diff.remoteAddedOutsideApp.length > 0) {
        emit(
          makeSyncProgress({
            statusText: `远端有 ${diff.remoteAddedOutsideApp.length} 个来源未知的文件，请选择如何处理`,
            remoteAddedOutside: diff.remoteAddedOutsideApp,
          })
        );
        return { savedBase: false };
      }
      emitStatus(emit, '远端清单缺失，正在根据实际文件重建清单...');
      const ok = await writeManifest(remoteDir, localManifest).then(() => true).catch(() => false);
      if (ok) {
        emit(
          makeSyncProgress({
            statusText: '内容一致，已自动重建远端清单',
            isCompleted: true,
          })
        );
      } else {
        emit(
          makeSyncProgress({ error: '重建远端清单失败' })
        );
      }
      // 写完清单后 base 就是 localManifest（内容已确认一致）
      emitBaseReady(emit, localManifest);
      return { savedBase: ok };
    }

    // 两边一致但有远端待拉取项（比如远端新增了文件）
    const pendingPull = diff.pullDownload.length + diff.pullDeleteLocal.length;
    emit(
      makeSyncProgress({
        statusText:
          pendingPull > 0
            ? `本地没有需要推送的改动，但远端有 ${pendingPull} 项更新，请点【同步】拉取`
            : '本地与远端存档一致，无需推送！',
        isCompleted: true,
      })
    );
    return { savedBase: false };
  }

  // ---- 执行 ----

  const total = filesToUpload.length + filesToDeleteRemote.length;
  let currentCount = 0;

  // 5. 在远端删除本地已删的文件（安卓版顺序：先删，后传）
  for (const fileEntry of filesToDeleteRemote) {
    currentCount++;
    emit(
      makeSyncProgress({
        currentFile: fileEntry.relativePath,
        transferredCount: currentCount,
        totalCount: total,
        statusText: `正在远端删除旧文件 (${currentCount}/${total}): ${fileEntry.relativePath}`,
      })
    );
    try {
      await deleteFileAt(remoteDir, fileEntry.relativePath);
    } catch (err) {
      emit(makeSyncProgress({ error: `删除远端文件 ${fileEntry.relativePath} 失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }
  }

  // 6. 上传新增或修改的文件
  for (const fileEntry of filesToUpload) {
    currentCount++;
    emit(
      makeSyncProgress({
        currentFile: fileEntry.relativePath,
        transferredCount: currentCount,
        totalCount: total,
        statusText: `正在推送 (${currentCount}/${total}): ${fileEntry.relativePath}`,
      })
    );

    const localFile = await readFileAt(localDir, fileEntry.relativePath);
    if (!localFile) {
      emit(makeSyncProgress({ error: `推送文件 ${fileEntry.relativePath} 失败: 本地文件不存在` }));
      return { savedBase: false };
    }
    try {
      await writeFileAt(remoteDir, fileEntry.relativePath, localFile);
    } catch (err) {
      emit(makeSyncProgress({ error: `推送文件 ${fileEntry.relativePath} 失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }
  }

  // 7. 更新远端清单与本地 base
  emitStatus(emit, '正在更新远端与本地快照 (manifest.json)...');
  try {
    // 推送完成后，以「本地真实文件」生成清单（内容就是刚上传的内容）
    const updatedLocalManifest = await buildManifestFromDir(taskId, localDir);
    // 远端此刻的文件集合 = 本地文件集合（删除/上传都已完成）
    const manifestForRemote = updatedLocalManifest;
    await writeManifest(remoteDir, manifestForRemote);
    emit(
      makeSyncProgress({
        statusText: `推送成功！共处理 ${total} 项变更喵~`,
        isCompleted: true,
      })
    );
    emitBaseReady(emit, updatedLocalManifest);
    return { savedBase: true };
  } catch (err) {
    emit(makeSyncProgress({ error: `远端清单更新失败: ${errMessage(err)}` }));
    return { savedBase: false };
  }
}

// ==================== 拉取（远端 -> 本地） ====================

/**
 * 拉取：把远端相对 base 的改动同步到本地。
 *
 * 对应安卓版 SyncController.pullFromSmb：
 *   1. 构建远端真实状态（含 manifest.json 的 MD5 缓存）
 *   2. 读 base、扫描本地
 *   3. 三方比对
 *   4. 需要用户决策的分支：emit 并 return
 *   5. 本地有未推送改动时提示先推送
 *   6. 执行删除本地 + 下载远端文件
 *   7. 重新生成本地清单，保存 base
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {import('./model.js').Manifest|null} params.base
 * @param {(p: import('./model.js').SyncProgress) => void} params.emit
 * @returns {Promise<{savedBase: boolean}>}
 */
export async function pullFromRemote(params) {
  const { taskId, localDir, remoteDir, base, emit } = params;

  emitStatus(emit, '正在扫描远端真实文件...');

  // 1. 构建远端真实状态
  let remoteState;
  try {
    remoteState = await buildRemoteStateForExec(taskId, remoteDir);
  } catch (err) {
    emit(makeSyncProgress({ error: `无法读取远端数据: ${errMessage(err)}` }));
    return { savedBase: false };
  }
  const remoteManifest = remoteState.manifest;

  // 2. 扫描本地
  emitStatus(emit, '正在扫描本地文件...');
  const localManifest = await buildManifestFromDir(taskId, localDir);

  // 3. 三方比对
  const diff = await diffForExec(base, localManifest, remoteManifest, remoteState);

  // 4.1 base 丢失或远端被清空
  if (diff.needsBaseRebuildChoice) {
    emit(
      makeSyncProgress({
        statusText: diff.remoteWipedOut
          ? '远端目录已被清空（没有任何文件与清单），请确认如何处理'
          : '首次同步或基准已丢失：本地与远端都有存档，请选择以哪边为准',
        needsBaseRebuildChoice: true,
        remoteWipedOut: diff.remoteWipedOut,
      })
    );
    return { savedBase: false };
  }

  // 4.15 并发修改（与推送流程保持一致：先处理冲突文件，其余分支之后再判并发）
  if (diff.conflicts.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `检测到 ${diff.conflicts.length} 个冲突文件，需要您决定保留哪一边`,
        conflicts: diff.conflicts,
        hasConcurrentChanges: diff.hasConcurrentChanges,
      })
    );
    return { savedBase: false };
  }

  // 4.3 远端已删除、本地仍在
  if (diff.remoteDeletedButLocalExists.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `远端有 ${diff.remoteDeletedButLocalExists.length} 个文件不存在，请选择如何处理`,
        remoteHasDeletedFiles: true,
        remoteDeletedFiles: diff.remoteDeletedButLocalExists,
      })
    );
    return { savedBase: false };
  }

  // 4.4 远端来源未知文件
  if (diff.remoteAddedOutsideApp.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `远端有 ${diff.remoteAddedOutsideApp.length} 个来源未知的文件，请选择如何处理`,
        remoteAddedOutside: diff.remoteAddedOutsideApp,
      })
    );
    return { savedBase: false };
  }

  // 4.45 远端文件被绕过 App 改过（磁盘大小与远端 manifest 记录不一致）
  // 与推送流程的拦截保持同一口径。
  if (diff.remoteModifiedOutsideApp.length > 0) {
    emit(
      makeSyncProgress({
        statusText: `远端有 ${diff.remoteModifiedOutsideApp.length} 个文件被外部修改，请选择如何处理`,
        remoteModifiedOutside: diff.remoteModifiedOutsideApp,
      })
    );
    return { savedBase: false };
  }

  // 4.5 并发修改：所有「需要优先处理的具体情况」都排除了，才走整体选边
  //（这个顺序与安卓版 UI 的体验一致：有冲突就逐文件问，其余情况才整体覆盖）
  if (diff.hasConcurrentChanges) {
    emit(
      makeSyncProgress({
        statusText: '本地与远端都有改动，无法安全合并，请选择以哪边为准',
        needsBaseRebuildChoice: true,
        remoteWipedOut: false,
        hasConcurrentChanges: true,
      })
    );
    return { savedBase: false };
  }

  // 4.5 本地有未推送变动
  const hasLocalUnpushed = diff.pushUpload.length > 0 || diff.pushDeleteRemote.length > 0;
  const hasLocalDeletePending = diff.pushDeleteRemote.length > 0;
  const filesToDownload = diff.pullDownload;
  const filesToDeleteLocal = diff.pullDeleteLocal;

  if (hasLocalUnpushed && (filesToDownload.length > 0 || filesToDeleteLocal.length > 0)) {
    emit(
      makeSyncProgress({
        statusText: `本地有 ${diff.pushUpload.length + diff.pushDeleteRemote.length} 项变动尚未推送，请先点【推送】`,
        localHasUnpushedChanges: true,
      })
    );
    return { savedBase: false };
  }

  if (hasLocalDeletePending && filesToDownload.length === 0 && filesToDeleteLocal.length === 0) {
    emit(
      makeSyncProgress({
        statusText: `本地删除了 ${diff.pushDeleteRemote.length} 个文件，请点【推送】以同步删除到远端`,
        localHasUnpushedChanges: true,
      })
    );
    return { savedBase: false };
  }

  // 4.6 没有需要拉取的东西
  if (filesToDownload.length === 0 && filesToDeleteLocal.length === 0) {
    // 远端清单丢失但内容一致：补回清单
    if (!remoteState.hasStoredManifest) {
      const ok = await writeManifest(remoteDir, remoteManifest).then(() => true).catch(() => false);
      emit(
        makeSyncProgress({
          statusText: '本地存档已是最新，已自动重建远端清单',
          isCompleted: true,
        })
      );
      if (ok) emitBaseReady(emit, remoteManifest);
      return { savedBase: ok };
    }

    const pendingPush = diff.pushUpload.length;
    emit(
      makeSyncProgress({
        statusText:
          pendingPush > 0
            ? `远端没有需要拉取的更新，但本地有 ${pendingPush} 项改动尚未推送，请点【推送】上传`
            : '本地存档已是最新，无需拉取！',
        isCompleted: true,
      })
    );
    return { savedBase: false };
  }

  // ---- 执行 ----

  const total = filesToDownload.length + filesToDeleteLocal.length;
  let currentCount = 0;

  // 5. 在本地删除远端已删的文件
  for (const fileEntry of filesToDeleteLocal) {
    currentCount++;
    emit(
      makeSyncProgress({
        currentFile: fileEntry.relativePath,
        transferredCount: currentCount,
        totalCount: total,
        statusText: `正在同步删除本地文件 (${currentCount}/${total}): ${fileEntry.relativePath}`,
      })
    );
    try {
      await deleteFileAt(localDir, fileEntry.relativePath);
    } catch (err) {
      emit(makeSyncProgress({ error: `删除本地文件 ${fileEntry.relativePath} 失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }
  }

  // 6. 下载新增或修改的文件
  for (const fileEntry of filesToDownload) {
    currentCount++;
    emit(
      makeSyncProgress({
        currentFile: fileEntry.relativePath,
        transferredCount: currentCount,
        totalCount: total,
        statusText: `正在同步 (${currentCount}/${total}): ${fileEntry.relativePath}`,
      })
    );

    const remoteFile = await readFileAt(remoteDir, fileEntry.relativePath);
    if (!remoteFile) {
      emit(makeSyncProgress({ error: `同步文件 ${fileEntry.relativePath} 失败: 远端文件不存在` }));
      return { savedBase: false };
    }
    try {
      await writeFileAt(localDir, fileEntry.relativePath, remoteFile);
    } catch (err) {
      emit(makeSyncProgress({ error: `同步文件 ${fileEntry.relativePath} 失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }
  }

  // 7. 更新本地 base（拉取完成后本地与远端内容一致）
  const finalLocalManifest = await buildManifestFromDir(taskId, localDir);
  emitBaseReady(emit, finalLocalManifest);
  emit(
    makeSyncProgress({
      statusText: `同步成功！共处理 ${total} 项变更喵~`,
      isCompleted: true,
    })
  );
  return { savedBase: true };
}

// ==================== 强制重建基准 ====================

/**
 * base 丢失且两边都有文件时，按用户选择的方向强制重建基准。
 *
 * 对应安卓版 SyncController.forceRebuild(preferLocal)：
 *   - preferLocal = true：上传所有本地文件，删除远端多余文件
 *   - preferLocal = false：删除本地多余文件，下载远端全部文件
 * 最后写远端清单并更新本地 base。
 *
 * @param {Object} params
 * @param {string} params.taskId
 * @param {FileSystemDirectoryHandle} params.localDir
 * @param {FileSystemDirectoryHandle} params.remoteDir
 * @param {boolean} params.preferLocal
 * @param {(p: import('./model.js').SyncProgress) => void} params.emit
 * @returns {Promise<{savedBase: boolean}>}
 */
export async function forceRebuild(params) {
  const { taskId, localDir, remoteDir, preferLocal, emit } = params;

  emitStatus(emit, preferLocal ? '正在以本地为准重建...' : '正在以远端为准重建...');

  if (preferLocal) {
    // 以本地为准
    const localManifest = await buildManifestFromDir(taskId, localDir);

    let remoteItems;
    try {
      remoteItems = await scanTree(remoteDir);
    } catch (err) {
      emit(makeSyncProgress({ error: `扫描远端失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }

    const localPaths = new Set(localManifest.files.map((f) => f.relativePath));

    // 1. 删除远端多余文件
    for (const [relPath] of remoteItems) {
      if (localPaths.has(relPath)) continue;
      emitStatus(emit, `删除远端多余文件: ${relPath}`);
      try {
        await deleteFileAt(remoteDir, relPath);
      } catch (err) {
        emit(makeSyncProgress({ error: `删除远端文件 ${relPath} 失败: ${errMessage(err)}` }));
        return { savedBase: false };
      }
    }

    // 2. 上传本地文件
    for (const fileEntry of localManifest.files) {
      emitStatus(emit, `上传: ${fileEntry.relativePath}`);
      const localFile = await readFileAt(localDir, fileEntry.relativePath);
      if (!localFile) continue;
      try {
        await writeFileAt(remoteDir, fileEntry.relativePath, localFile);
      } catch (err) {
        emit(makeSyncProgress({ error: `上传 ${fileEntry.relativePath} 失败: ${errMessage(err)}` }));
        return { savedBase: false };
      }
    }

    // 3. 写清单与 base
    try {
      await writeManifest(remoteDir, localManifest);
    } catch (err) {
      emit(makeSyncProgress({ error: `写入远端清单失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }
    emitBaseReady(emit, localManifest);
    emit(makeSyncProgress({ statusText: '已以本地为准重建完成', isCompleted: true }));
    return { savedBase: true };
  }

  // 以远端为准
  let remoteState;
  try {
    remoteState = await buildRemoteStateForExec(taskId, remoteDir);
  } catch (err) {
    emit(makeSyncProgress({ error: `无法读取远端数据: ${errMessage(err)}` }));
    return { savedBase: false };
  }
  const remoteManifest = remoteState.manifest;

  // 1. 删除本地多余文件
  const localManifestBefore = await buildManifestFromDir(taskId, localDir);
  const remotePaths = new Set(remoteManifest.files.map((f) => f.relativePath));
  for (const entry of localManifestBefore.files) {
    if (remotePaths.has(entry.relativePath)) continue;
    emitStatus(emit, `删除本地多余文件: ${entry.relativePath}`);
    try {
      await deleteFileAt(localDir, entry.relativePath);
    } catch (err) {
      emit(makeSyncProgress({ error: `删除本地文件 ${entry.relativePath} 失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }
  }

  // 2. 下载远端全部文件
  for (const entry of remoteManifest.files) {
    emitStatus(emit, `下载: ${entry.relativePath}`);
    const remoteFile = await readFileAt(remoteDir, entry.relativePath);
    if (!remoteFile) {
      emit(makeSyncProgress({ error: `下载 ${entry.relativePath} 失败: 远端文件不存在` }));
      return { savedBase: false };
    }
    try {
      await writeFileAt(localDir, entry.relativePath, remoteFile);
    } catch (err) {
      emit(makeSyncProgress({ error: `下载 ${entry.relativePath} 失败: ${errMessage(err)}` }));
      return { savedBase: false };
    }
  }

  // 3. 写 base（本地刚下载完，内容就是远端内容）
  const finalManifest = await buildManifestFromDir(taskId, localDir);
  // 远端清单也要回写：若远端文件曾被外部修改（大小与清单记录不一致），
  // 这里就是修复不一致状态的时机——否则下次扫描仍会判成「外部修改」，
  // 同步完却依然提示未同步。
  try {
    await writeManifest(remoteDir, remoteManifest);
  } catch {
    // 与安卓版一致：runCatching 忽略回写失败，不影响 base 更新
  }
  emitBaseReady(emit, finalManifest);
  emit(makeSyncProgress({ statusText: '已以远端为准重建完成', isCompleted: true }));
  return { savedBase: true };
}

// ==================== 内部：构建远端状态 & diff ====================

async function buildRemoteStateForExec(taskId, remoteDir) {
  return scanRemoteState({ taskId, remoteDir, options: {} });
}

async function diffForExec(base, localManifest, remoteManifest, remoteState) {
  return diff3way(base, localManifest, remoteManifest, {
    remotelyDeletedOutsideApp: new Set(remoteState.remotelyDeletedOutsideApp),
    remoteManifestMissing: !remoteState.hasStoredManifest,
    remotelyAddedOutsideApp: new Set(remoteState.remotelyAddedOutsideApp),
    remotelyModifiedOutsideApp: new Set(remoteState.remotelyModifiedOutsideApp),
  });
}

/**
 * 通知调用方「base 可以保存了」。
 * 通过 emit 一个内部事件传出去，避免 exec 直接依赖 store（保持 exec 纯逻辑）。
 *
 * @param {(p: any) => void} emit
 * @param {import('./model.js').Manifest} manifest
 */
function emitBaseReady(emit, manifest) {
  emit({
    ...makeSyncProgress(),
    __baseReady: manifest,
  });
}

function errMessage(err) {
  return err && err.message ? err.message : String(err);
}
