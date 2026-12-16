/**
 * GameSS Web - 三方判定核心
 *
 * 对应安卓项目：
 *   gss/sync/DiffEngine.kt      -> compare3Way（本文件 diff3way）
 *   gss/sync/SyncInspector.kt   -> TaskInspection 的组装（本文件 computeInspection）
 *   gss/sync/AutoSyncEngine.kt  -> 「该推送还是该同步」的决策（本文件 decideAutoAction）
 *
 * 本文件是**纯函数**，不读写文件、不依赖浏览器 API。
 * 所有判断分支必须与安卓版逐条对应，注释里标了安卓版行号，方便对照。
 *
 * 重要：这里的 remote 在 Web 版里就是「你选的目标目录」，
 * 名字仍然是 remote，是为了和安卓版 diff 逻辑保持逐行可对照，不要改名。
 */

import {
  ConflictType,
  SkipReason,
  distinctByPath,
  indexByPath,
  makeEmptyDiffResult,
} from './model.js';

// ==================== 三方判定 ====================

/**
 * 核心 3-Way 三方增量 Diff（对应安卓版 DiffEngine.compare3Way）
 *
 * @param {import('./model.js').Manifest|null} base
 *        上一次同步成功时的标准快照；没有则为 null
 * @param {import('./model.js').Manifest} local
 *        本地当前文件状态
 * @param {import('./model.js').Manifest} remote
 *        远端当前文件状态（由真实扫描 + 清单 MD5 缓存合并而来）
 * @param {Object} [options]
 * @param {Set<string>} [options.remotelyDeletedOutsideApp]
 *        远端 manifest 记录过、但磁盘上已不存在的文件路径（绕过 App 的外部删除）
 * @param {boolean} [options.remoteManifestMissing]
 *        远端 manifest.json 是否不存在
 * @param {Set<string>} [options.remotelyAddedOutsideApp]
 *        远端磁盘上有、但 manifest 里没有记录的文件路径（绕过 App 添加的）
 * @param {Set<string>} [options.remotelyModifiedOutsideApp]
 *        远端磁盘大小与 manifest 记录不一致的路径（被绕过 App 改过）
 * @returns {import('./model.js').Diff3WayResult}
 */
export function diff3way(base, local, remote, options = {}) {
  const {
    remotelyDeletedOutsideApp = new Set(),
    remoteManifestMissing = false,
    remotelyAddedOutsideApp = new Set(),
    remotelyModifiedOutsideApp = new Set(),
  } = options;

  const baseMap = indexByPath(base ? base.files : null);
  const localMap = indexByPath(local ? local.files : null);
  const remoteMap = indexByPath(remote ? remote.files : null);

  const pushUpload = [];
  const pushDeleteRemote = [];
  const pullDownload = [];
  const pullDeleteLocal = [];
  const conflicts = [];

  // 远端已删除、但本地仍存在且未改动的文件。
  // 推送时不能重新上传（否则会把远端删除「撤销掉」），正确做法是提示用户点【同步】。
  const remoteOnlyDeletedFiles = [];
  // 另一台设备正常推送造成的远端删除：只需提示用户点【同步】，不需要弹窗
  const remoteDeletedNormally = [];
  // 远端磁盘上有、但 manifest 里没有记录的文件（绕过 App 添加的）
  const remoteAddedOutsideList = [];
  // 远端磁盘大小与 manifest 记录对不上的文件（绕过 App 改过的）
  const remoteModifiedOutsideList = [];

  // 远端被整体清空的判定（DiffEngine.kt 134-136）：
  // 远端既没有 manifest.json，也没有任何真实文件，但本地有文件
  const remoteWipedOut =
    remoteManifestMissing && remoteMap.size === 0 && localMap.size > 0;

  // base 缺失且两边都有文件：无法判断谁更新，交给用户选择基准（DiffEngine.kt 139-141）
  const needsBaseRebuildChoice =
    base === null && localMap.size > 0 && remoteMap.size > 0;

  // 如果 base 缺失，直接用「全量对比」策略：不做单向推断，避免盲目覆盖（DiffEngine.kt 145-155）
  if (needsBaseRebuildChoice || remoteWipedOut) {
    const early = makeEmptyDiffResult();
    early.needsBaseRebuildChoice = true;
    early.remoteWipedOut = remoteWipedOut;
    return early;
  }

  // ==================== 1. 分析本地变动（Push 视角：Local vs Base，158-215） ====================

  for (const [relativePath, localFile] of localMap) {
    const baseFile = baseMap.get(relativePath);
    const remoteFile = remoteMap.get(relativePath);

    if (remoteFile === undefined) {
      // 远端没有这个文件，需要区分三种情况（162-188）
      if (baseFile === undefined) {
        // a) base 里也没有 -> 本地新加的文件 -> 正常上传
        pushUpload.push(localFile);
      } else if (localFile.md5 !== baseFile.md5) {
        // b) base 里有，且本地相对 base 改过 -> 冲突：远端删了，本地改了
        conflicts.push({
          relativePath,
          local: localFile,
          remote: null,
          type: ConflictType.REMOTE_DELETED_LOCAL_MODIFIED,
        });
      } else {
        // c) base 里有，且本地未改动 -> 远端单方面删除
        if (remotelyDeletedOutsideApp.has(relativePath)) {
          remoteOnlyDeletedFiles.push(localFile);
        } else {
          remoteDeletedNormally.push(localFile);
        }
      }
      continue;
    }

    if (baseFile === undefined) {
      // 情况 1：本地新增（远端也有同名文件则比较内容，190-194）
      if (localFile.md5 !== remoteFile.md5) {
        pushUpload.push(localFile);
      }
    } else {
      const localChanged = localFile.md5 !== baseFile.md5;
      const remoteChanged = remoteFile.md5 !== baseFile.md5;

      if (localChanged && remoteChanged) {
        // 两边都改了同一文件 -> 冲突；内容相同则视为已同步（199-208）
        if (localFile.md5 !== remoteFile.md5) {
          conflicts.push({
            relativePath,
            local: localFile,
            remote: remoteFile,
            type: ConflictType.BOTH_MODIFIED,
          });
        }
      } else if (localChanged) {
        // 仅本地修改 -> 上传
        pushUpload.push(localFile);
      }
      // 仅远端修改 -> 推送时不处理（应由同步下载）
    }
  }

  // 分析本地删除项：Base 中存在，但 Local 中被删除了（217-232）
  for (const [relativePath, baseFile] of baseMap) {
    if (localMap.has(relativePath)) continue;
    const remoteFile = remoteMap.get(relativePath);
    if (remoteFile === undefined) continue;
    if (remoteFile.md5 !== baseFile.md5) {
      // 本地删了，但远端也改过 -> 冲突
      conflicts.push({
        relativePath,
        local: null,
        remote: remoteFile,
        type: ConflictType.LOCAL_DELETED_REMOTE_MODIFIED,
      });
    } else {
      pushDeleteRemote.push(baseFile);
    }
  }

  // ==================== 2. 分析远端变动（Pull 视角：Remote vs Base，234-297） ====================

  for (const [relativePath, remoteFile] of remoteMap) {
    const baseFile = baseMap.get(relativePath);
    const localFile = localMap.get(relativePath);

    // 外部修改：远端磁盘大小和远端 manifest 记录不一致。
    // 与本地状态无关，任何人绕过 App 改了远端文件都会命中（DiffEngine.kt 251-255）
    if (remotelyModifiedOutsideApp.has(relativePath)) {
      remoteModifiedOutsideList.push(remoteFile);
    }

    if (localFile === undefined) {
      // 本地没有该文件：
      // a) base 里也没有 -> 远端单方面新增，必须下载
      // b) base 里有 -> 本地把它删掉了，由 pushDeleteRemote 处理，
      //    这里绝不能加入下载队列，否则会「删了又同步回来」（239-251）
      if (baseFile === undefined) {
        pullDownload.push(remoteFile);
        if (remotelyAddedOutsideApp.has(relativePath)) {
          remoteAddedOutsideList.push(remoteFile);
        }
      }
      continue;
    }

    if (baseFile === undefined) {
      // 情况 1：远端新增（254-258）
      if (remoteFile.md5 !== localFile.md5) {
        pullDownload.push(remoteFile);
      }
    } else {
      const localChanged = localFile.md5 !== baseFile.md5;
      const remoteChanged = remoteFile.md5 !== baseFile.md5;

      if (localChanged && remoteChanged) {
        // 两边都改 -> 已在推送侧记录为冲突，这里不重复加入下载（263-265）
      } else if (remoteChanged) {
        // 仅远端修改 -> 下载
        pullDownload.push(remoteFile);
      }
      // 仅本地修改 -> 同步时不处理（应由推送上传）
    }
  }

  // 分析远端删除项：Base 中存在，但 Remote 中被删除了（274-297）
  for (const [relativePath, baseFile] of baseMap) {
    if (remoteMap.has(relativePath)) continue;
    const localFile = localMap.get(relativePath);
    if (localFile === undefined) continue;

    if (localFile.md5 !== baseFile.md5) {
      // 远端删了，但本地也改过 -> 冲突已在上面记录，这里不加入删除队列
      continue;
    }
    if (remotelyDeletedOutsideApp.has(relativePath)) {
      // 外部删除，需要用户确认，不能直接删本地。
      // 必须与推送侧保持一致，否则同步路径会静默跳过，表现为「点同步什么都不发生」
      remoteOnlyDeletedFiles.push(localFile);
    } else {
      // 远端 manifest 已不包含它 -> 另一台设备正常的「同步删除」
      pullDeleteLocal.push(baseFile);
    }
  }

  // ==================== 3. 并发修改判定（299-321） ====================
  //
  // 只要本地和远端都相对 base 有过改动，就不允许逐文件合并——
  // 那会造出一个两台设备都没做过的「混合档」。
  // 这里直接统计「有没有任何一边改过」，比逐文件判断更严格也更安全。
  const localChangedAny =
    pushUpload.length > 0 ||
    pushDeleteRemote.length > 0 ||
    conflicts.length > 0 ||
    remoteDeletedNormally.length > 0 ||
    remoteOnlyDeletedFiles.length > 0;

  const remoteChangedAny =
    pullDownload.length > 0 ||
    pullDeleteLocal.length > 0 ||
    conflicts.length > 0 ||
    remoteDeletedNormally.length > 0 ||
    remoteOnlyDeletedFiles.length > 0 ||
    remoteAddedOutsideList.length > 0 ||
    remoteModifiedOutsideList.length > 0;

  const hasConcurrentChanges = localChangedAny && remoteChangedAny;

  return {
    pushUpload: distinctByPath(pushUpload),
    pushDeleteRemote: distinctByPath(pushDeleteRemote),
    pullDownload: distinctByPath(pullDownload),
    pullDeleteLocal: distinctByPath(pullDeleteLocal),
    conflicts: distinctByPath(conflicts),
    needsBaseRebuildChoice: false,
    remoteWipedOut: false,
    remoteDeletedButLocalExists: distinctByPath(remoteOnlyDeletedFiles),
    remoteDeletedNormally: distinctByPath(remoteDeletedNormally),
    remoteAddedOutsideApp: distinctByPath(remoteAddedOutsideList),
    remoteModifiedOutsideApp: distinctByPath(remoteModifiedOutsideList),
    remoteManifestMissing,
    hasConcurrentChanges,
  };
}

// ==================== 校验结论 ====================

/**
 * 判断是否可以「静默补回远端清单」（对应 SyncInspector.kt 121-131）
 *
 * 远端 manifest.json 缺失、且内容已校验一致 → 说明只是丢了清单文件，直接补回即可。
 * 注意这里用的是「缓存路径分析」，不涉及写远端，真正的写操作由调用方决定。
 *
 * @param {import('./model.js').RemoteManifestState} remoteState
 * @param {import('./model.js').Diff3WayResult} diff
 * @returns {boolean}
 */
export function canAutoRebuildManifest(remoteState, diff) {
  return (
    !remoteState.hasStoredManifest &&
    diff.conflicts.length === 0 &&
    !diff.needsBaseRebuildChoice &&
    diff.remoteAddedOutsideApp.length === 0 &&
    diff.remoteDeletedButLocalExists.length === 0 &&
    diff.pushUpload.length === 0 &&
    diff.pushDeleteRemote.length === 0 &&
    remoteState.manifest.files.length > 0
  );
}

/**
 * 把 3-Way 结果转成结构化校验结论（对应 SyncInspector.inspect 的组装部分）
 *
 * @param {string} taskId
 * @param {import('./model.js').Diff3WayResult} diff
 * @returns {import('./model.js').TaskInspection}
 */
export function buildInspection(taskId, diff) {
  const inspection = {
    taskName: taskId,
    // 冲突文件已被排除在 pushUpload / pullDownload 之外，必须单独统计，
    // 否则会出现「明明有冲突却提示已同步」的错误（SyncInspector.kt 154-155）
    localChanges: diff.pushUpload.length + diff.pushDeleteRemote.length,
    remoteChanges: diff.pullDownload.length + diff.pullDeleteLocal.length,
    conflicts: diff.conflicts.length,
    needsBaseRebuildChoice: diff.needsBaseRebuildChoice,
    remoteDeleted: diff.remoteDeletedButLocalExists.length,
    remoteAddedOutside: diff.remoteAddedOutsideApp.length,
    remoteModifiedOutside: diff.remoteModifiedOutsideApp.length,
    remoteManifestRebuilt: false,
    remoteManifestLost: diff.remoteManifestMissing,
    hasConcurrentChanges: diff.hasConcurrentChanges,
  };
  attachInspectionGetters(inspection);
  return inspection;
}

/**
 * 构造「清单已补回、视为已同步」的结论（对应 SyncInspector.kt 132-152）
 *
 * @param {string} taskId
 * @returns {import('./model.js').TaskInspection}
 */
export function buildRebuiltInspection(taskId) {
  const inspection = {
    taskName: taskId,
    localChanges: 0,
    remoteChanges: 0,
    conflicts: 0,
    needsBaseRebuildChoice: false,
    remoteDeleted: 0,
    remoteAddedOutside: 0,
    remoteModifiedOutside: 0,
    remoteManifestRebuilt: true,
    remoteManifestLost: false,
    hasConcurrentChanges: false,
  };
  attachInspectionGetters(inspection);
  return inspection;
}

/**
 * 给结论对象挂上三个派生属性（对应 TaskInspection 里的 val get()）。
 * 用 defineProperty 而不是普通属性，防止被意外写成不一致的值。
 *
 * @param {any} inspection
 */
function attachInspectionGetters(inspection) {
  Object.defineProperties(inspection, {
    // 是否存在必须由用户到应用内决策的情况（SyncInspector.kt 51-56）
    needsUserDecision: {
      enumerable: true,
      get() {
        return (
          this.conflicts > 0 ||
          this.needsBaseRebuildChoice ||
          this.remoteDeleted > 0 ||
          this.remoteAddedOutside > 0 ||
          this.remoteModifiedOutside > 0 ||
          this.hasConcurrentChanges
        );
      },
    },
    // 本地需要推送
    hasLocalChanges: {
      enumerable: true,
      get() {
        return this.localChanges > 0;
      },
    },
    // 远端需要拉取
    hasRemoteChanges: {
      enumerable: true,
      get() {
        return this.remoteChanges > 0;
      },
    },
  });
}

// ==================== 智能同步决策 ====================

/**
 * 智能同步 / 快捷同步的方向决策（对应 AutoSyncEngine.run）
 *
 * 只负责决定「该推送、该同步、还是需要用户处理」，不执行任何操作。
 *
 * @param {import('./model.js').TaskInspection} inspection
 * @returns {{action: 'push'|'pull'|'needUser'|'synced', reason: string}}
 *   action:
 *     'needUser' 需要用户决策（弹窗 / 到应用内处理）
 *     'push'     执行推送
 *     'pull'     执行同步（拉取）
 *     'synced'   两端一致，已是最新
 *   reason: 内部用的原因枚举字符串，用于日志，不是用户文案
 */
export function decideAutoAction(inspection) {
  // ② 需要用户决策的情况 → 中止（AutoSyncEngine.kt 119-125）
  if (inspection.needsUserDecision) {
    return { action: 'needUser', reason: describeBlockReason(inspection) };
  }

  // ③ 远端清单丢失：应用内刷新会静默补回（写远端），
  //    快捷方式在检测阶段不写任何远端数据（AutoSyncEngine.kt 127-134）
  if (inspection.remoteManifestLost) {
    return { action: 'needUser', reason: 'remoteManifestLost' };
  }

  // ④ 按校验结论定向执行（AutoSyncEngine.kt 136-163）
  const localChanges = inspection.localChanges;
  const remoteChanges = inspection.remoteChanges;

  if (localChanges > 0 && remoteChanges > 0) {
    // 两边都有改动：不替用户决定方向
    return { action: 'needUser', reason: 'bothChanged' };
  }
  if (localChanges > 0) {
    return { action: 'push', reason: 'localChangesOnly' };
  }
  if (remoteChanges > 0) {
    return { action: 'pull', reason: 'remoteChangesOnly' };
  }
  return { action: 'synced', reason: 'fullySynced' };
}

/**
 * 判定「为什么需要用户决策」的优先级（对应 AutoSyncEngine.describeBlocked 的 when 顺序）
 *
 * @param {import('./model.js').TaskInspection} inspection
 * @returns {string} 内部原因枚举
 */
export function describeBlockReason(inspection) {
  if (inspection.conflicts > 0) return 'conflictDetected';
  if (inspection.needsBaseRebuildChoice) return 'rebuildNeeded';
  if (inspection.remoteDeleted > 0) return 'remoteDeleted';
  if (inspection.remoteAddedOutside > 0) return 'remoteAddedOutside';
  if (inspection.remoteModifiedOutside > 0) return 'remoteModifiedOutside';
  if (inspection.remoteManifestLost) return 'remoteManifestLost';
  return 'bothChanged';
}

/**
 * 智能同步的前置校验（对应 AutoSyncEngine.run 的 1~3 步）
 *
 * @param {Object} env
 * @param {boolean} env.serverConfigured 两个目录是否都已选择
 * @param {boolean} env.connectionOk     远端目录是否可读
 * @param {boolean} env.scanOk           远端扫描是否成功
 * @returns {{action: 'skip', reason: string, detail: string}|null} null 表示检查通过
 */
export function precheckAutoSync(env) {
  if (!env.serverConfigured) {
    return {
      action: 'skip',
      reason: SkipReason.SERVER_NOT_CONFIGURED,
      detail: '源目录或目标目录尚未选择',
    };
  }
  if (!env.connectionOk) {
    return {
      action: 'skip',
      reason: SkipReason.CONNECTION_FAILED,
      detail: '目标目录不可访问',
    };
  }
  if (!env.scanOk) {
    return {
      action: 'skip',
      reason: SkipReason.SCAN_FAILED,
      detail: '扫描目标目录失败',
    };
  }
  return null;
}

// ==================== 日志辅助 ====================

/**
 * 把 Diff3WayResult 压成一行摘要，供日志区显示。
 * 只用于调试观测，不是用户文案。
 *
 * @param {import('./model.js').Diff3WayResult} diff
 * @returns {Object}
 */
export function summarizeDiff(diff) {
  return {
    pushUpload: diff.pushUpload.map((f) => f.relativePath),
    pushDeleteRemote: diff.pushDeleteRemote.map((f) => f.relativePath),
    pullDownload: diff.pullDownload.map((f) => f.relativePath),
    pullDeleteLocal: diff.pullDeleteLocal.map((f) => f.relativePath),
    conflicts: diff.conflicts.map((c) => `${c.relativePath}(${c.type})`),
    remoteDeletedButLocalExists: diff.remoteDeletedButLocalExists.map((f) => f.relativePath),
    remoteDeletedNormally: diff.remoteDeletedNormally.map((f) => f.relativePath),
    remoteAddedOutsideApp: diff.remoteAddedOutsideApp.map((f) => f.relativePath),
    remoteModifiedOutsideApp: diff.remoteModifiedOutsideApp.map((f) => f.relativePath),
    needsBaseRebuildChoice: diff.needsBaseRebuildChoice,
    remoteWipedOut: diff.remoteWipedOut,
    remoteManifestMissing: diff.remoteManifestMissing,
    hasConcurrentChanges: diff.hasConcurrentChanges,
  };
}
