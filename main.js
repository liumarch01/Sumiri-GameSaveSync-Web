/**
 * GameSS Web - 界面接线
 *
 * 对应安卓项目 HomeScreen.kt + MainScreen.kt：
 *  - 连通性预检 + 3-Way 变动检测            -> refreshStatus()
 *  - 状态提示文案的 when 优先级              -> buildStatusTip()
 *  - runPush / runPull                      -> runPush() / runPull()
 *  - 4 个决策弹窗 + 并发二次确认             -> 同名 DOM 弹窗 + 事件绑定
 *
 * 执行层在 js/exec.js，决策后的处理在 js/resolve.js。
 */

import {
  diff3way,
  buildInspection,
  buildRebuiltInspection,
  canAutoRebuildManifest,
  summarizeDiff,
  decideAutoAction,
} from './js/diff.js';
import { ConflictType } from './js/model.js';
import {
  checkEnvironment,
  pickDirectory,
  ensurePermission,
  scanLocalManifest,
  scanRemoteState,
} from './js/fs.js';
import {
  saveDirHandle,
  loadTaskDirs,
  renameTaskDirs,
  clearTaskDirs,
  migrateLegacyDirHandles,
  loadBaseManifest,
  saveBaseManifest,
  deleteBaseManifest,
  renameBaseManifest,
  loadActiveTaskId,
  saveActiveTaskId,
  loadTaskList,
  saveTaskList,
} from './js/store.js';
import { logger, LogLevel } from './js/logger.js';
import { pushToRemote, pullFromRemote, forceRebuild } from './js/exec.js';
import {
  resolveConflict,
  resolveRemoteDeleted,
  resolveRemoteAddedOutside,
} from './js/resolve.js';

// ==================== 全局状态 ====================

/** 当前任务名（= IndexedDB 里 base 快照 / 目录 handle 的键后缀；同时会写入 manifest.json 的 taskId 字段） */
const DEFAULT_TASK_ID = 'default';

const state = {
  /** 环境检测结果 */
  env: { ok: false, isFileProtocol: false, isChromium: false, reason: '' },
  /** 任务列表：[{ id, note? }]，id 即任务名（仅本机识别用；同步时也写进 manifest.json 的 taskId 字段，但不参与判断） */
  tasks: [],
  /** @type {FileSystemDirectoryHandle|null} */
  localDir: null,
  /** @type {FileSystemDirectoryHandle|null} */
  remoteDir: null,
  taskId: DEFAULT_TASK_ID,
  /** 是否正在执行，用于禁用按钮 */
  busy: false,
  /** 最近一次检测的结论 */
  lastInspection: null,
  /** 弹窗状态：冲突队列（逐个处理） */
  pendingConflicts: [],
  /** 弹窗状态：远端缺失文件 */
  remoteDeletedList: null,
  /** 弹窗状态：来源未知文件 */
  remoteAddedList: null,
  /** 弹窗状态：远端被外部修改的文件 */
  remoteModifiedList: null,
  /** 弹窗状态：基准选择 { remoteWipedOut, concurrent } */
  rebuildDialog: null,
  /** 弹窗状态：并发修改二次确认 { preferLocal } */
  concurrentConfirm: null,
  /** 任务管理弹窗：正在操作的任务 */
  taskManageTaskId: null,
  /** 新建映射弹窗：临时选择的目录 */
  createLocalDir: null,
  createRemoteDir: null,
  /** 重命名弹窗：目标任务 */
  renameTaskId: null,
  /** 删除确认弹窗：目标任务 */
  deleteTaskId: null,
};

// ==================== DOM 引用 ====================

const dom = {
  taskName: document.getElementById('task-name'),
  taskLocal: document.getElementById('task-local'),
  taskRemote: document.getElementById('task-remote'),

  pickLocal: document.getElementById('btn-pick-local'),
  pickRemote: document.getElementById('btn-pick-remote'),

  statusCard: document.getElementById('status-card'),
  statusIcon: document.getElementById('status-icon'),
  statusText: document.getElementById('status-text'),
  statusRefresh: document.getElementById('status-refresh'),

  btnPush: document.getElementById('btn-push'),
  btnPull: document.getElementById('btn-pull'),

  logShowDebug: document.getElementById('log-show-debug'),
  logClear: document.getElementById('log-clear'),

  // 弹窗：冲突
  dialogConflict: document.getElementById('dialog-conflict'),
  conflictPath: document.getElementById('conflict-path'),
  conflictType: document.getElementById('conflict-type'),
  conflictLocalInfo: document.getElementById('conflict-local-info'),
  conflictRemoteInfo: document.getElementById('conflict-remote-info'),
  conflictRemaining: document.getElementById('conflict-remaining'),
  conflictKeepRemote: document.getElementById('conflict-keep-remote'),
  conflictKeepLocal: document.getElementById('conflict-keep-local'),
  conflictCancel: document.getElementById('conflict-cancel'),

  // 弹窗：远端缺失
  dialogRemoteDeleted: document.getElementById('dialog-remote-deleted'),
  remoteDeletedListEl: document.getElementById('remote-deleted-list'),
  remoteDeletedApply: document.getElementById('remote-deleted-apply'),
  remoteDeletedRestore: document.getElementById('remote-deleted-restore'),
  remoteDeletedCancel: document.getElementById('remote-deleted-cancel'),

  // 弹窗：来源未知
  dialogRemoteAdded: document.getElementById('dialog-remote-added'),
  remoteAddedListEl: document.getElementById('remote-added-list'),
  remoteAddedSync: document.getElementById('remote-added-sync'),
  remoteAddedDelete: document.getElementById('remote-added-delete'),
  remoteAddedCancel: document.getElementById('remote-added-cancel'),

  // 弹窗：远端被外部修改
  dialogRemoteModified: document.getElementById('dialog-remote-modified'),
  remoteModifiedListEl: document.getElementById('remote-modified-list'),
  remoteModifiedUseRemote: document.getElementById('remote-modified-use-remote'),
  remoteModifiedUseLocal: document.getElementById('remote-modified-use-local'),
  remoteModifiedCancel: document.getElementById('remote-modified-cancel'),

  // 弹窗：基准选择
  dialogRebuild: document.getElementById('dialog-rebuild'),
  rebuildTitle: document.getElementById('rebuild-title'),
  rebuildMessage: document.getElementById('rebuild-message'),
  rebuildUseLocal: document.getElementById('rebuild-use-local'),
  rebuildUseRemote: document.getElementById('rebuild-use-remote'),
  rebuildCancel: document.getElementById('rebuild-cancel'),

  // 弹窗：并发二次确认
  dialogConcurrentConfirm: document.getElementById('dialog-concurrent-confirm'),
  concurrentConfirmMessage: document.getElementById('concurrent-confirm-message'),
  concurrentConfirmOk: document.getElementById('concurrent-confirm-ok'),
  concurrentConfirmCancel: document.getElementById('concurrent-confirm-cancel'),

  // 任务管理
  taskNew: document.getElementById('task-new'),
  taskManageBtn: document.getElementById('task-manage'),

  // 弹窗：任务管理
  dialogTaskManage: document.getElementById('dialog-task-manage'),
  taskManageEmpty: document.getElementById('task-manage-empty'),
  taskManageList: document.getElementById('task-manage-list'),
  taskManageNew: document.getElementById('task-manage-new'),
  taskManageClose: document.getElementById('task-manage-close'),

  // 弹窗：新建映射
  dialogTaskCreate: document.getElementById('dialog-task-create'),
  taskCreateLocal: document.getElementById('task-create-local'),
  taskCreateRemote: document.getElementById('task-create-remote'),
  taskCreatePickLocal: document.getElementById('task-create-pick-local'),
  taskCreatePickRemote: document.getElementById('task-create-pick-remote'),
  taskCreateName: document.getElementById('task-create-name'),
  taskCreateError: document.getElementById('task-create-error'),
  taskCreateConfirm: document.getElementById('task-create-confirm'),
  taskCreateCancel: document.getElementById('task-create-cancel'),

  // 弹窗：重命名
  dialogTaskRename: document.getElementById('dialog-task-rename'),
  taskRenameInput: document.getElementById('task-rename-input'),
  taskRenameError: document.getElementById('task-rename-error'),
  taskRenameConfirm: document.getElementById('task-rename-confirm'),
  taskRenameCancel: document.getElementById('task-rename-cancel'),

  // 弹窗：删除确认
  dialogTaskDelete: document.getElementById('dialog-task-delete'),
  taskDeleteMessage: document.getElementById('task-delete-message'),
  taskDeleteConfirm: document.getElementById('task-delete-confirm'),
  taskDeleteCancel: document.getElementById('task-delete-cancel'),
};

// ==================== 启动 ====================

async function boot() {
  logger.attach();

  state.env = checkEnvironment();

  // 环境不可用时，日志里必须给出明确原因，否则用户只会看到「点了没反应」
  if (!state.env.ok) {
    logger.error(state.env.reason);
  }

  await loadTasksAndActive();
  bindEvents();
  updateTaskCard();
  updateButtons();

  logger.info('准备就绪！可在【同步任务管理器】中添加更多游戏存档映射喵~');

  if (state.tasks.length === 0) {
    showStatusTip('尚未创建任务，请先新建映射', LogLevel.INFO);
  } else if (state.localDir && state.remoteDir) {
    await refreshStatus();
  } else {
    showStatusTip('请先选择本地目录和远端目录', LogLevel.WARN);
  }
}

/**
 * 读取任务列表与当前任务，并恢复该任务的两个目录 handle。
 * handle 存在 IndexedDB 里，但每次页面加载后权限状态会重置，
 * 需要用户点一次按钮重新授权。
 */
async function loadTasksAndActive() {
  try {
    let tasks = await loadTaskList();
    const activeTaskId = await loadActiveTaskId();

    // 旧版单任务数据迁移：旧目录 handle 是全局键（'local' / 'remote'），
    // 搬进默认任务名下，避免升级后丢目录。
    const legacyTaskId = activeTaskId || DEFAULT_TASK_ID;
    await migrateLegacyDirHandles(legacyTaskId);

    state.tasks = tasks;

    // 没有任务时保持空状态：不自动创建占位任务
    if (tasks.length === 0) {
      state.taskId = '';
      state.localDir = null;
      state.remoteDir = null;
      return;
    }

    // 当前任务：优先用上次选中的，找不到就取第一个
    const found = tasks.find((t) => t.id === activeTaskId);
    const current = found || tasks[0];
    state.taskId = current.id;
    await saveActiveTaskId(state.taskId);

    await loadTaskDirsIntoState(state.taskId);

    for (const task of state.tasks) {
      logger.debug('任务', `已加载任务：${task.id}`);
    }
  } catch (err) {
    logger.warn(`读取任务列表失败：${err && err.message ? err.message : err}`);
  }
}

/**
 * 把某个任务的两个目录 handle 读进 state。
 * @param {string} taskId
 */
async function loadTaskDirsIntoState(taskId) {
  const { local, remote } = await loadTaskDirs(taskId);
  state.localDir = local || null;
  state.remoteDir = remote || null;
  if (local) logger.debug('恢复', `已记住本地目录：${local.name}（需重新授权后才能读取）`);
  if (remote) logger.debug('恢复', `已记住远端目录：${remote.name}（需重新授权后才能读取）`);
}

// ==================== 事件绑定 ====================

function bindEvents() {
  dom.pickLocal.addEventListener('click', () => onPickDirectory('local'));
  dom.pickRemote.addEventListener('click', () => onPickDirectory('remote'));

  dom.statusRefresh.addEventListener('click', () => {
    if (state.busy) return;
    refreshStatus();
  });

  // index.html 中该开关可能被注释掉（不存在此元素），用可选链避免启动时报错
  dom.logShowDebug?.addEventListener('change', () => {
    logger.setShowDebug(dom.logShowDebug.checked);
  });

  dom.logClear.addEventListener('click', () => logger.clear());

  // 推送 / 同步
  dom.btnPush.addEventListener('click', () => runPush());
  dom.btnPull.addEventListener('click', () => runPull());

  // 任务管理
  // 「新建映射」按钮可能被注释掉，入口在任务管理弹窗里也有一个
  dom.taskNew?.addEventListener('click', () => openTaskCreateDialog());
  dom.taskManageBtn.addEventListener('click', () => openTaskManageDialog());
  dom.taskManageNew.addEventListener('click', () => {
    hideDialog(dom.dialogTaskManage);
    openTaskCreateDialog();
  });
  dom.taskManageClose.addEventListener('click', () => hideDialog(dom.dialogTaskManage));

  // 新建映射弹窗
  dom.taskCreatePickLocal.addEventListener('click', () => onPickCreateDir('local'));
  dom.taskCreatePickRemote.addEventListener('click', () => onPickCreateDir('remote'));
  dom.taskCreateConfirm.addEventListener('click', () => onTaskCreateConfirm());
  dom.taskCreateCancel.addEventListener('click', () => hideDialog(dom.dialogTaskCreate));

  // 重命名弹窗
  dom.taskRenameConfirm.addEventListener('click', () => onTaskRenameConfirm());
  dom.taskRenameCancel.addEventListener('click', () => hideDialog(dom.dialogTaskRename));

  // 删除确认弹窗
  dom.taskDeleteConfirm.addEventListener('click', () => onTaskDeleteConfirm());
  dom.taskDeleteCancel.addEventListener('click', () => hideDialog(dom.dialogTaskDelete));

  // 冲突弹窗
  dom.conflictKeepRemote.addEventListener('click', () => onResolveConflict(false));
  dom.conflictKeepLocal.addEventListener('click', () => onResolveConflict(true));
  dom.conflictCancel.addEventListener('click', () => {
    if (state.busy) return;
    state.pendingConflicts = [];
    hideDialog(dom.dialogConflict);
  });

  // 远端缺失弹窗
  dom.remoteDeletedApply.addEventListener('click', () => onResolveRemoteDeleted(true));
  dom.remoteDeletedRestore.addEventListener('click', () => onResolveRemoteDeleted(false));
  dom.remoteDeletedCancel.addEventListener('click', () => {
    if (state.busy) return;
    state.remoteDeletedList = null;
    hideDialog(dom.dialogRemoteDeleted);
  });

  // 来源未知弹窗
  dom.remoteAddedSync.addEventListener('click', () => onResolveRemoteAdded('SYNC'));
  dom.remoteAddedDelete.addEventListener('click', () => onResolveRemoteAdded('DELETE_REMOTE'));
  dom.remoteAddedCancel.addEventListener('click', () => {
    if (state.busy) return;
    state.remoteAddedList = null;
    hideDialog(dom.dialogRemoteAdded);
  });

  // 远端被外部修改弹窗
  // 两个选项都复用「以哪边为准的整侧覆盖」（forceRebuild），与安卓版一致
  dom.remoteModifiedUseRemote.addEventListener('click', () => {
    if (state.busy) return;
    state.remoteModifiedList = null;
    hideDialog(dom.dialogRemoteModified);
    doRebuild(false);
  });
  dom.remoteModifiedUseLocal.addEventListener('click', () => {
    if (state.busy) return;
    state.remoteModifiedList = null;
    hideDialog(dom.dialogRemoteModified);
    doRebuild(true);
  });
  dom.remoteModifiedCancel.addEventListener('click', () => {
    if (state.busy) return;
    state.remoteModifiedList = null;
    hideDialog(dom.dialogRemoteModified);
  });

  // 基准选择弹窗
  dom.rebuildUseLocal.addEventListener('click', () => onRebuildChoice(true));
  dom.rebuildUseRemote.addEventListener('click', () => onRebuildChoice(false));
  dom.rebuildCancel.addEventListener('click', () => {
    if (state.busy) return;
    state.rebuildDialog = null;
    hideDialog(dom.dialogRebuild);
  });

  // 并发二次确认
  dom.concurrentConfirmOk.addEventListener('click', () => {
    if (state.busy) return;
    const preferLocal = state.concurrentConfirm?.preferLocal;
    state.concurrentConfirm = null;
    hideDialog(dom.dialogConcurrentConfirm);
    doRebuild(preferLocal);
  });
  dom.concurrentConfirmCancel.addEventListener('click', () => {
    if (state.busy) return;
    state.concurrentConfirm = null;
    hideDialog(dom.dialogConcurrentConfirm);
  });
}

/**
 * 为「当前任务」选择目录。
 * @param {'local'|'remote'} which
 */
async function onPickDirectory(which) {
  if (state.busy) return;

  if (!state.taskId) {
    showStatusTip('请先新建映射，再选择目录', LogLevel.WARN);
    return;
  }

  if (!state.env.ok) {
    logger.error(state.env.reason);
    return;
  }

  const label = which === 'local' ? '本地目录' : '远端目录';
  try {
    const handle = await pickDirectory({
      id: which === 'local' ? 'gamess-local' : 'gamess-remote',
      mode: which === 'local' ? 'read' : 'readwrite',
    });
    if (!handle) {
      logger.debug('选择', `已取消选择${label}`);
      return;
    }

    if (which === 'local') state.localDir = handle;
    else state.remoteDir = handle;

    await saveDirHandle(which, state.taskId, handle);
    logger.debug('选择', `${label}：${dirDisplayText(which, handle)}`);

    updateTaskCard();
    updateButtons();

    if (state.localDir && state.remoteDir) {
      await refreshStatus();
    }
  } catch (err) {
    logger.error(`选择${label}失败：${err && err.message ? err.message : err}`);
  }
}

// ==================== 任务管理 ====================
//
// 对应安卓版 HomeScreen 的「映射任务管理」弹窗与 MainScreen 的任务增删改：
//  - 任务名 id 会写入远端 manifest.json 的 taskId，因此改名时必须同步迁移 base 快照
//  - 每个任务各自绑定一对目录（local / remote handle），存在 IndexedDB

/**
 * 打开任务管理弹窗。
 */
function openTaskManageDialog() {
  if (state.busy) return;
  renderTaskManageList();
  showDialog(dom.dialogTaskManage);
}

/**
 * 渲染任务管理列表。
 * 每一项：任务名 / 当前标记 / 三个操作按钮（切换、改名、删除）
 */
function renderTaskManageList() {
  dom.taskManageList.textContent = '';

  if (state.tasks.length === 0) {
    dom.taskManageEmpty.hidden = false;
    return;
  }
  dom.taskManageEmpty.hidden = true;

  for (const task of state.tasks) {
    const row = document.createElement('div');
    row.className = 'task-manage-row';

    const nameBtn = document.createElement('button');
    nameBtn.type = 'button';
    nameBtn.className = 'task-manage-name';
    nameBtn.textContent = task.id + (task.id === state.taskId ? '（当前）' : '');
    nameBtn.addEventListener('click', () => {
      hideDialog(dom.dialogTaskManage);
      switchTask(task.id);
    });

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'task-manage-action';
    renameBtn.textContent = '重命名';
    renameBtn.addEventListener('click', () => {
      hideDialog(dom.dialogTaskManage);
      openTaskRenameDialog(task.id);
    });

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'task-manage-action task-manage-delete';
    deleteBtn.textContent = '删除';
    deleteBtn.addEventListener('click', () => {
      hideDialog(dom.dialogTaskManage);
      openTaskDeleteDialog(task.id);
    });

    row.appendChild(nameBtn);
    row.appendChild(renameBtn);
    row.appendChild(deleteBtn);
    dom.taskManageList.appendChild(row);
  }
}

/**
 * 切换当前任务。
 * @param {string} taskId
 */
async function switchTask(taskId) {
  if (state.busy) return;
  if (!state.tasks.some((t) => t.id === taskId)) return;

  state.taskId = taskId;
  await saveActiveTaskId(taskId);
  await loadTaskDirsIntoState(taskId);
  state.lastInspection = null;

  updateTaskCard();
  updateButtons();
  logger.debug('任务', `已切换到任务：${taskId}`);

  if (state.localDir && state.remoteDir) {
    await refreshStatus();
  } else {
    showStatusTip('当前任务的本地目录或远端目录尚未选择', LogLevel.WARN);
  }
}

/**
 * 校验任务名是否可用。
 * @param {string} name
 * @param {string|null} excludeId 改名时排除自己
 * @returns {string} 错误信息，空串表示可用
 */
function validateTaskName(name, excludeId) {
  const trimmed = name.trim();
  if (!trimmed) return '任务名称不能为空';
  // 任务名会作为 base 快照 / 目录 handle 的存储键后缀，禁止路径分隔符
  if (/[\\/:*?"<>|]/.test(trimmed)) return '任务名称不能包含 \\ / : * ? " < > | 等字符';
  if (trimmed === '__proto__' || trimmed === 'constructor') return '该任务名称不可用';
  if (state.tasks.some((t) => t.id === trimmed && t.id !== excludeId)) {
    return `任务「${trimmed}」已存在`;
  }
  return '';
}

// ---------- 新建映射 ----------

/**
 * 打开新建映射弹窗。
 */
function openTaskCreateDialog() {
  if (state.busy) return;
  state.createLocalDir = null;
  state.createRemoteDir = null;
  dom.taskCreateLocal.textContent = '（未选择）';
  dom.taskCreateRemote.textContent = '（未选择）';
  dom.taskCreateName.value = '';
  dom.taskCreateError.textContent = '';
  showDialog(dom.dialogTaskCreate);
  dom.taskCreateName.focus();
}

/**
 * 在新建映射弹窗里选择目录（只暂存，不写 IndexedDB）。
 * @param {'local'|'remote'} which
 */
async function onPickCreateDir(which) {
  if (state.busy) return;
  if (!state.env.ok) {
    logger.error(state.env.reason);
    return;
  }

  const label = which === 'local' ? '本地目录' : '远端目录';
  try {
    const handle = await pickDirectory({
      id: which === 'local' ? 'gamess-local' : 'gamess-remote',
      mode: which === 'local' ? 'read' : 'readwrite',
    });
    if (!handle) return;

    if (which === 'local') {
      state.createLocalDir = handle;
      dom.taskCreateLocal.textContent = handle.name;
    } else {
      state.createRemoteDir = handle;
      dom.taskCreateRemote.textContent = handle.name;
      // 任务名默认取远端文件夹名，用户可以再手动改。
      // 只有在任务名输入框为空（用户还没填）时才自动填充，避免覆盖用户已输入的内容。
      if (dom.taskCreateName.value.trim() === '') {
        dom.taskCreateName.value = handle.name;
      }
    }
  } catch (err) {
    logger.error(`选择${label}失败：${err && err.message ? err.message : err}`);
  }
}

/**
 * 确认新建映射：校验任务名与两个目录，写入任务列表 + 目录 handle，并切换过去。
 */
async function onTaskCreateConfirm() {
  if (state.busy) return;

  const name = dom.taskCreateName.value.trim();
  const error = validateTaskName(name, null);
  if (error) {
    dom.taskCreateError.textContent = error;
    return;
  }
  if (!state.createLocalDir || !state.createRemoteDir) {
    dom.taskCreateError.textContent = '请先选择本地目录和远端目录';
    return;
  }

  state.busy = true;
  updateButtons();
  try {
    const task = { id: name };
    const tasks = [...state.tasks.filter((t) => t.id !== name), task];
    await saveTaskList(tasks);
    await Promise.all([
      saveDirHandle('local', name, state.createLocalDir),
      saveDirHandle('remote', name, state.createRemoteDir),
    ]);
    state.tasks = tasks;

    hideDialog(dom.dialogTaskCreate);
    logger.debug('任务', `已创建任务：${name}`);

    state.taskId = name;
    await saveActiveTaskId(name);
    await loadTaskDirsIntoState(name);
    state.lastInspection = null;
    updateTaskCard();
    await refreshStatus();
  } catch (err) {
    dom.taskCreateError.textContent = `创建失败：${err && err.message ? err.message : err}`;
  } finally {
    state.busy = false;
    updateButtons();
  }
}

// ---------- 重命名 ----------

/**
 * 打开重命名弹窗。
 * @param {string} taskId
 */
function openTaskRenameDialog(taskId) {
  if (state.busy) return;
  state.renameTaskId = taskId;
  dom.taskRenameInput.value = taskId;
  dom.taskRenameError.textContent = '';
  showDialog(dom.dialogTaskRename);
  dom.taskRenameInput.focus();
  dom.taskRenameInput.select();
}

/**
 * 确认重命名：迁移 base 快照与目录 handle，任务列表同步更新。
 * 对应安卓版 MainScreen 的 onTaskRenamed：改名必须连带迁移 base 快照，
 * 否则新名字找不到旧基准，会被误判为「基准丢失」。
 */
async function onTaskRenameConfirm() {
  if (state.busy) return;

  const oldId = state.renameTaskId;
  if (!oldId) return;

  const newId = dom.taskRenameInput.value.trim();
  const error = validateTaskName(newId, oldId);
  if (error) {
    dom.taskRenameError.textContent = error;
    return;
  }
  if (newId === oldId) {
    hideDialog(dom.dialogTaskRename);
    return;
  }

  state.busy = true;
  updateButtons();
  try {
    // 1. 迁移 base 快照
    await renameBaseManifest(oldId, newId);
    // 2. 迁移目录 handle
    await renameTaskDirs(oldId, newId);
    // 3. 更新任务列表
    const tasks = state.tasks.map((t) => (t.id === oldId ? { ...t, id: newId } : t));
    await saveTaskList(tasks);
    state.tasks = tasks;

    const wasActive = state.taskId === oldId;
    if (wasActive) {
      state.taskId = newId;
      await saveActiveTaskId(newId);
    }

    hideDialog(dom.dialogTaskRename);
    state.renameTaskId = null;
    logger.debug('任务', `已重命名：${oldId} → ${newId}`);

    updateTaskCard();
    await refreshStatus();
  } catch (err) {
    dom.taskRenameError.textContent = `重命名失败：${err && err.message ? err.message : err}`;
  } finally {
    state.busy = false;
    updateButtons();
  }
}

// ---------- 删除 ----------

/**
 * 打开删除确认弹窗。
 * @param {string} taskId
 */
function openTaskDeleteDialog(taskId) {
  if (state.busy) return;
  state.deleteTaskId = taskId;
  dom.taskDeleteMessage.textContent = `确定要删除映射任务【${taskId}】吗？此操作无法撤销！`;
  showDialog(dom.dialogTaskDelete);
}

/**
 * 确认删除：从任务列表、目录 handle、base 快照中移除。
 * 若删的是当前任务，则切到第一个剩余任务；若删光了，则回到空状态（不保留占位任务）。
 */
async function onTaskDeleteConfirm() {
  if (state.busy) return;
  const id = state.deleteTaskId;
  if (!id) return;

  state.busy = true;
  updateButtons();
  try {
    const tasks = state.tasks.filter((t) => t.id !== id);

    await clearTaskDirs(id);
    await deleteBaseManifest(id);
    await saveTaskList(tasks);
    state.tasks = tasks;

    hideDialog(dom.dialogTaskDelete);
    state.deleteTaskId = null;
    logger.debug('任务', `已删除任务：${id}`);

    // 删除的是当前任务 → 切到剩余的第一个；如果删光了则回到空状态
    if (state.taskId === id) {
      const next = tasks[0];
      if (next) {
        state.taskId = next.id;
        await saveActiveTaskId(next.id);
        await loadTaskDirsIntoState(next.id);
      } else {
        state.taskId = '';
        state.localDir = null;
        state.remoteDir = null;
        await saveActiveTaskId('');
      }
      state.lastInspection = null;
    }

    updateTaskCard();

    if (state.tasks.length === 0) {
      showStatusTip('尚未创建任务，请先新建映射', LogLevel.INFO);
    } else if (state.localDir && state.remoteDir) {
      await refreshStatus();
    } else {
      showStatusTip('当前任务的本地目录或远端目录尚未选择', LogLevel.WARN);
    }
  } catch (err) {
    dom.taskDeleteMessage.textContent = `删除失败：${err && err.message ? err.message : err}`;
  } finally {
    state.busy = false;
    updateButtons();
  }
}

// ==================== 状态检测（对应 HomeScreen 的 LaunchedEffect） ====================

/**
 * 完整走一遍「连通性预检 → 扫描本地 → 扫描远端 → 三方比对」，把结论写进日志和状态卡。
 * 全程只读。
 */
async function refreshStatus() {
  if (state.busy) return;

  if (!state.taskId) {
    showStatusTip('尚未创建任务，请先新建映射', LogLevel.INFO);
    return;
  }

  if (!state.localDir || !state.remoteDir) {
    showStatusTip('请先选择本地目录和远端目录', LogLevel.WARN);
    return;
  }

  state.busy = true;
  updateButtons();

  try {
    showStatusTip('正在扫描存档文件...', LogLevel.INFO);

    if (!(await ensureLocalPermission()) || !(await ensureRemotePermission())) return;

    // ① 读取 base 快照（对应 SyncController.loadBaseManifest）
    const base = await loadBaseManifest(state.taskId);
    logger.debug('基准', base
      ? `已读取 ${base.files.length} 条记录`
      : '没有基准快照（首次同步或基准丢失）');

    // ② 扫描本地（对应 LocalFileEngine.generateManifest）
    const localT0 = performance.now();
    const localManifest = await scanLocalManifest(state.taskId, state.localDir, {
      onProgress: (done, total, path) => {
        if (done === total || done % 20 === 0) {
          logger.debug('扫描本地', `${done}/${total}${path ? `：${path}` : ''}`);
        }
      },
    });
    const localMs = Math.round(performance.now() - localT0);
    logger.debug('扫描本地', `共 ${localManifest.files.length} 个文件，用时 ${localMs}ms`);

    // ③ 构建远端真实状态（对应 SyncController.buildRemoteManifest）
    showStatusTip('正在扫描远端文件...', LogLevel.INFO);
    const remoteState = await scanRemoteState({
      taskId: state.taskId,
      remoteDir: state.remoteDir,
      options: {
        onProgress: (done, total, path, reason) => {
          logger.debug('校验远端', `${done}/${total} ${path}（${reason}）`);
        },
      },
    });
    logger.debug(
      '扫描远端',
      `共 ${remoteState.realFileCount} 个文件，复用清单 MD5 ${remoteState.md5ReusedFromJson} 个，重新校验 ${remoteState.md5Downloaded} 个`
    );
    if (remoteState.md5FailedFiles.length > 0) {
      logger.warn(`有 ${remoteState.md5FailedFiles.length} 个远端文件无法校验，已排除：${remoteState.md5FailedFiles.join('、')}`);
    }
    if (!remoteState.hasStoredManifest) {
      logger.debug('扫描远端', '远端没有 manifest.json');
    }
    if (remoteState.remotelyDeletedOutsideApp.length > 0) {
      logger.debug('扫描远端', `外部删除 ${remoteState.remotelyDeletedOutsideApp.length} 个：${remoteState.remotelyDeletedOutsideApp.join('、')}`);
    }
    if (remoteState.remotelyAddedOutsideApp.length > 0) {
      logger.debug('扫描远端', `来源未知 ${remoteState.remotelyAddedOutsideApp.length} 个：${remoteState.remotelyAddedOutsideApp.join('、')}`);
    }

    // ④ 三方比对（对应 DiffEngine.compare3Way）
    const diff = diff3way(base, localManifest, remoteState.manifest, {
      remotelyDeletedOutsideApp: new Set(remoteState.remotelyDeletedOutsideApp),
      remoteManifestMissing: !remoteState.hasStoredManifest,
      remotelyAddedOutsideApp: new Set(remoteState.remotelyAddedOutsideApp),
      remotelyModifiedOutsideApp: new Set(remoteState.remotelyModifiedOutsideApp || []),
    });

    logDiffSummary(diff);

    // ⑤ 远端清单丢失但内容一致：只提示，不在这里写远端
    if (canAutoRebuildManifest(remoteState, diff)) {
      state.lastInspection = buildRebuiltInspection(state.taskId);
      showStatusTip('已自动补回远端清单，存档内容一致', LogLevel.SUCCESS);
      return;
    }

    // ⑥ 组装结论（对应 SyncInspector.inspect 的返回部分）
    const inspection = buildInspection(state.taskId, diff);
    state.lastInspection = inspection;

    // ⑦ 智能同步会怎么做（对应 AutoSyncEngine 的方向决策），写进日志便于排查
    const decision = decideAutoAction(inspection);
    logger.debug('决策', `智能同步将执行：${decisionLabel(decision)}`);

    // ⑧ 状态提示文案（优先级与 HomeScreen 完全一致）
    showStatusTip(buildStatusTip(inspection), pickLevel(inspection));
  } catch (err) {
    console.error(err);
    logger.error(`检测失败：${err && err.message ? err.message : err}`);
    showStatusTip('检测失败，详情见日志', LogLevel.ERROR);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

/**
 * 把 diff 结果写进日志（这是替代自测页的观测手段）。
 * @param {import('./js/model.js').Diff3WayResult} diff
 */
function logDiffSummary(diff) {
  const s = summarizeDiff(diff);
  const list = (arr) => (arr.length > 0 ? arr.join('、') : '无');

  logger.debug('判定', `本地改动 ${s.pushUpload.length + s.pushDeleteRemote.length} 项`);
  if (s.pushUpload.length > 0) logger.debug('判定', `  待上传：${list(s.pushUpload)}`);
  if (s.pushDeleteRemote.length > 0) logger.debug('判定', `  待删除远端：${list(s.pushDeleteRemote)}`);

  logger.debug('判定', `远端改动 ${s.pullDownload.length + s.pullDeleteLocal.length} 项`);
  if (s.pullDownload.length > 0) logger.debug('判定', `  待下载：${list(s.pullDownload)}`);
  if (s.pullDeleteLocal.length > 0) logger.debug('判定', `  待删除本地：${list(s.pullDeleteLocal)}`);

  logger.debug('判定', `冲突 ${s.conflicts.length} 个`);
  if (s.conflicts.length > 0) logger.debug('判定', `  冲突文件：${list(s.conflicts)}`);

  if (s.remoteDeletedButLocalExists.length > 0) {
    logger.debug('判定', `远端已删、本地仍在（外部删除）：${list(s.remoteDeletedButLocalExists)}`);
  }
  if (s.remoteDeletedNormally.length > 0) {
    logger.debug('判定', `远端已删、本地仍在（正常删除）：${list(s.remoteDeletedNormally)}`);
  }
  if (s.remoteAddedOutsideApp.length > 0) {
    logger.debug('判定', `远端来源未知：${list(s.remoteAddedOutsideApp)}`);
  }
  if (s.remoteModifiedOutsideApp.length > 0) {
    logger.debug('判定', `远端被外部修改：${list(s.remoteModifiedOutsideApp)}`);
  }

  // 这三种是「全局拦截」，要单独标出来，否则只看到 pushUpload 全空会一头雾水
  if (s.needsBaseRebuildChoice) logger.debug('判定', '缺少基准，需要用户选择以哪边为准');
  if (s.remoteWipedOut) logger.debug('判定', '远端目录已被清空');
  if (s.remoteManifestMissing) logger.debug('判定', '远端清单缺失');
  logger.debug('判定', `并发修改：${s.hasConcurrentChanges ? '是' : '否'}`);
}

/**
 * 状态提示文案（对应 HomeScreen.kt 298-314 的 when 顺序，不要调整优先级）
 *
 * @param {import('./js/model.js').TaskInspection} inspection
 * @returns {string}
 */
function buildStatusTip(inspection) {
  const hasRemote = inspection.remoteChanges > 0;
  const hasLocal = inspection.localChanges > 0;

  if (inspection.conflicts > 0) {
    return `检测到 ${inspection.conflicts} 个冲突文件，点击【推送】或【同步】处理`;
  }
  if (inspection.needsBaseRebuildChoice) {
    return '缺少同步基准，需先选择以哪边为准';
  }
  if (inspection.remoteDeleted > 0 && !hasLocal) {
    return `远端已删除 ${inspection.remoteDeleted} 个文件，建议执行【同步】`;
  }
  if (inspection.remoteAddedOutside > 0 && !hasLocal) {
    return `远端有 ${inspection.remoteAddedOutside} 个非同步添加的文件，建议执行【同步】`;
  }
  if (inspection.remoteModifiedOutside > 0 && !hasLocal) {
    return `远端有 ${inspection.remoteModifiedOutside} 个文件被外部修改，请同步后确认`;
  }
  if (inspection.remoteManifestLost && !hasRemote && !hasLocal) {
    return '远端清单丢失，已通过实际文件重建基准';
  }
  if (hasRemote && hasLocal) {
    return '检测到本地与远端均有变动，请按需选择【推送】或【同步】';
  }
  if (hasRemote) {
    return `检测到远端有更新的存档变更 (${inspection.remoteChanges} 项)，建议执行【同步】`;
  }
  if (hasLocal) {
    return `检测到本地有未推送的最新存档 (${inspection.localChanges} 项)，建议执行【推送】`;
  }
  return '本地与远端存档完全同步，已是最新版本';
}

/**
 * 状态卡的级别（决定图标/配色），对应 HomeScreen 的 AutoCheckState
 * @param {import('./js/model.js').TaskInspection} inspection
 * @returns {string}
 */
function pickLevel(inspection) {
  if (inspection.conflicts > 0 || inspection.needsBaseRebuildChoice) return LogLevel.ERROR;
  if (
    inspection.localChanges > 0 ||
    inspection.remoteChanges > 0 ||
    inspection.remoteDeleted > 0 ||
    inspection.remoteAddedOutside > 0 ||
    inspection.remoteModifiedOutside > 0 ||
    inspection.remoteManifestLost
  ) {
    return LogLevel.INFO;
  }
  return LogLevel.SUCCESS;
}

/**
 * 内部原因 -> 可读说明，仅用于日志
 * @param {{action: string, reason: string}} decision
 */
function decisionLabel(decision) {
  const map = {
    conflictDetected: '需要用户处理冲突',
    rebuildNeeded: '需要用户选择基准',
    remoteDeleted: '需要用户处理远端删除',
    remoteAddedOutside: '需要用户处理来源未知文件',
    remoteModifiedOutside: '需要用户处理外部修改的远端文件',
    remoteManifestLost: '远端清单丢失，需要用户处理',
    bothChanged: '两边都有改动，需要用户选择方向',
    localChangesOnly: '推送',
    remoteChangesOnly: '同步（拉取）',
    fullySynced: '无需操作，已是最新',
  };
  return map[decision.reason] || decision.reason;
}

// ==================== 执行：推送 / 同步 ====================

/**
 * 执行推送或同步。负责：
 *  - 权限检查
 *  - 读 base
 *  - 调 exec 流程
 *  - 把 SyncProgress 写进日志区
 *  - 把 base 更新落到 IndexedDB
 *  - 处理弹窗事件
 */
async function runExecution(direction) {
  if (state.busy) return;

  if (!state.taskId) {
    showStatusTip('尚未创建任务，请先新建映射', LogLevel.INFO);
    return;
  }

  if (!state.localDir || !state.remoteDir) {
    showStatusTip('请先选择本地目录和远端目录', LogLevel.WARN);
    return;
  }
  if (!state.env.ok) {
    logger.error(state.env.reason);
    return;
  }

  state.busy = true;
  updateButtons();

  try {
    if (!(await ensureLocalPermission()) || !(await ensureRemotePermission())) return;

    const taskId = state.taskId;
    const base = await loadBaseManifest(taskId);

    let dialogShown = false;

    const onProgress = async (progress) => {
      // 内部事件：base 更新
      if (progress.__baseReady) {
        await saveBaseManifest(taskId, progress.__baseReady);
        logger.debug('基准', `已保存基准（${progress.__baseReady.files.length} 条记录）`);
        return;
      }

      // 日志区：原版文案
      logger.progress(progress, { taskId, direction });

      // 弹窗触发（与 HomeScreen.kt 的 collect 块一致）
      if (progress.conflicts && progress.conflicts.length > 0) {
        openConflictDialog(progress.conflicts);
        dialogShown = true;
      }
      if (progress.needsBaseRebuildChoice) {
        openRebuildDialog({
          remoteWipedOut: progress.remoteWipedOut,
          concurrent: !!progress.hasConcurrentChanges,
        });
        dialogShown = true;
      }
      if (progress.remoteHasDeletedFiles && progress.remoteDeletedFiles && progress.remoteDeletedFiles.length > 0) {
        openRemoteDeletedDialog(progress.remoteDeletedFiles);
        dialogShown = true;
      }
      if (progress.remoteAddedOutside && progress.remoteAddedOutside.length > 0) {
        openRemoteAddedDialog(progress.remoteAddedOutside);
        dialogShown = true;
      }
      if (progress.remoteModifiedOutside && progress.remoteModifiedOutside.length > 0) {
        openRemoteModifiedDialog(progress.remoteModifiedOutside);
        dialogShown = true;
      }
    };

    const result = direction === 'push'
      ? await pushToRemote({ taskId, localDir: state.localDir, remoteDir: state.remoteDir, base, emit: onProgress })
      : await pullFromRemote({ taskId, localDir: state.localDir, remoteDir: state.remoteDir, base, emit: onProgress });

    // 如果这次操作没有更新 base（例如只是提示「无需推送」/需要用户决策），
    // 把状态卡刷新到最新结论，避免显示旧提示
    if (result && result.savedBase) {
      logger.debug('基准', '操作完成，基准已更新');
    }

    // 执行完成后刷新状态卡（弹窗打开时由弹窗流程负责后续刷新）
    if (!dialogShown) {
      await refreshStatus();
    } else {
      // 弹窗打开期间也要把状态卡切到最新结论（例如「需要选择以哪边为准」）
      if (state.lastInspection) {
        showStatusTip(buildStatusTip(state.lastInspection), pickLevel(state.lastInspection));
      }
    }
  } catch (err) {
    console.error(err);
    logger.error(`${direction === 'push' ? '推送' : '同步'}失败：${err && err.message ? err.message : err}`);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

async function runPush() {
  await runExecution('push');
}

async function runPull() {
  await runExecution('pull');
}

// ==================== 弹窗 ====================

function showDialog(el) {
  el.hidden = false;
}
function hideDialog(el) {
  el.hidden = true;
}

function openConflictDialog(conflicts) {
  state.pendingConflicts = conflicts.slice();
  state.remoteDeletedList = null;
  state.remoteAddedList = null;
  state.rebuildDialog = null;
  renderConflictDialog();
  showDialog(dom.dialogConflict);
}

function renderConflictDialog() {
  const conflict = state.pendingConflicts[0];
  if (!conflict) {
    hideDialog(dom.dialogConflict);
    return;
  }
  dom.conflictPath.textContent = conflict.relativePath;
  dom.conflictType.textContent = conflictTypeLabel(conflict.type);
  dom.conflictLocalInfo.textContent = '本地: ' + (conflict.local ? `${formatSize(conflict.local.size)} / ${formatTime(conflict.local.lastModified)}` : '已删除');
  dom.conflictRemoteInfo.textContent = '远端: ' + (conflict.remote ? `${formatSize(conflict.remote.size)} / ${formatTime(conflict.remote.lastModified)}` : '已删除');
  dom.conflictRemaining.textContent = state.pendingConflicts.length > 1
    ? `还有 ${state.pendingConflicts.length - 1} 个冲突待处理`
    : '';
}

function conflictTypeLabel(type) {
  switch (type) {
    case ConflictType.BOTH_MODIFIED: return '两边都修改了';
    case ConflictType.LOCAL_DELETED_REMOTE_MODIFIED: return '本地已删除，远端修改过';
    case ConflictType.REMOTE_DELETED_LOCAL_MODIFIED: return '远端已删除，本地修改过';
    default: return String(type);
  }
}

function openRemoteDeletedDialog(files) {
  state.remoteDeletedList = files.slice();
  dom.remoteDeletedListEl.textContent = '';
  for (const entry of files.slice(0, 8)) {
    const line = document.createElement('div');
    line.textContent = entry.relativePath;
    dom.remoteDeletedListEl.appendChild(line);
  }
  if (files.length > 8) {
    const more = document.createElement('div');
    more.textContent = `... 共 ${files.length} 个文件`;
    dom.remoteDeletedListEl.appendChild(more);
  }
  showDialog(dom.dialogRemoteDeleted);
}

function openRemoteAddedDialog(files) {
  state.remoteAddedList = files.slice();
  dom.remoteAddedListEl.textContent = '';
  for (const entry of files.slice(0, 8)) {
    const line = document.createElement('div');
    line.textContent = `${entry.relativePath} (${formatSize(entry.size)})`;
    dom.remoteAddedListEl.appendChild(line);
  }
  if (files.length > 8) {
    const more = document.createElement('div');
    more.textContent = `... 共 ${files.length} 个文件`;
    dom.remoteAddedListEl.appendChild(more);
  }
  showDialog(dom.dialogRemoteAdded);
}

function openRemoteModifiedDialog(files) {
  state.remoteModifiedList = files.slice();
  dom.remoteModifiedListEl.textContent = '';
  for (const entry of files.slice(0, 8)) {
    const line = document.createElement('div');
    line.textContent = entry.relativePath;
    dom.remoteModifiedListEl.appendChild(line);
  }
  if (files.length > 8) {
    const more = document.createElement('div');
    more.textContent = `... 共 ${files.length} 个文件`;
    dom.remoteModifiedListEl.appendChild(more);
  }
  showDialog(dom.dialogRemoteModified);
}

function openRebuildDialog({ remoteWipedOut, concurrent }) {
  state.rebuildDialog = { remoteWipedOut, concurrent };
  dom.rebuildTitle.textContent = remoteWipedOut
    ? '远端存档已被清空'
    : concurrent
      ? '本地与远端都有改动'
      : '选择基准版本';
  dom.rebuildMessage.textContent = remoteWipedOut
    ? '远端目录中已没有任何文件与清单，可能是被误删、或共享路径配置有误。请选择如何处理（不会自动执行任何操作）：'
    : concurrent
      ? '两边都相对上次同步做过修改？逐文件合并会把两边的改动混在一起、得到两边都没做过的状态，因此需要整体以其中一边为准：'
      : '本地与远端都有存档，但缺少同步基准（首次同步或基准已丢失），请选择以哪一边为准：';
  dom.rebuildUseLocal.textContent = remoteWipedOut ? '重新上传' : '以本地为准';
  dom.rebuildUseRemote.textContent = '以远端为准';
  // 远端被清空时，远端没有任何文件，「以远端为准」等价于清空本地，因此不提供该选项
  dom.rebuildUseRemote.hidden = !!remoteWipedOut;
  dom.rebuildCancel.textContent = remoteWipedOut ? '暂不处理' : '取消';
  showDialog(dom.dialogRebuild);
}

function openConcurrentConfirm(preferLocal) {
  state.concurrentConfirm = { preferLocal };
  dom.concurrentConfirmMessage.textContent = preferLocal
    ? '将以【本地】为准，远端存档会被本地内容覆盖，另一台设备的改动会丢失。此操作无法撤销！'
    : '将以【远端】为准，本地存档会被远端内容覆盖，本设备的改动会丢失。此操作无法撤销！';
  showDialog(dom.dialogConcurrentConfirm);
}

// ==================== 弹窗回调 ====================

async function onResolveConflict(keepLocal) {
  if (state.busy) return;
  const conflict = state.pendingConflicts[0];
  if (!conflict) return;

  state.busy = true;
  updateButtons();
  try {
    const taskId = state.taskId;
    await resolveConflict({
      taskId,
      localDir: state.localDir,
      remoteDir: state.remoteDir,
      conflict,
      keepLocal,
      emit: (p) => {
        if (p.__baseReady) {
          saveBaseManifest(taskId, p.__baseReady);
          return;
        }
        logger.progress(p, { taskId, direction: 'push' });
      },
    });
    state.pendingConflicts = state.pendingConflicts.slice(1);
    if (state.pendingConflicts.length === 0) {
      hideDialog(dom.dialogConflict);
      await refreshStatus();
    } else {
      renderConflictDialog();
    }
  } catch (err) {
    logger.error(`解决冲突失败：${err && err.message ? err.message : err}`);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

async function onResolveRemoteDeleted(applyDelete) {
  if (state.busy) return;
  const files = state.remoteDeletedList;
  if (!files || files.length === 0) return;

  state.busy = true;
  updateButtons();
  try {
    const taskId = state.taskId;
    await resolveRemoteDeleted({
      taskId,
      localDir: state.localDir,
      remoteDir: state.remoteDir,
      deletedFiles: files,
      applyDelete,
      emit: (p) => {
        if (p.__baseReady) {
          saveBaseManifest(taskId, p.__baseReady);
          return;
        }
        logger.progress(p, { taskId, direction: 'pull' });
      },
    });
    state.remoteDeletedList = null;
    hideDialog(dom.dialogRemoteDeleted);
    await refreshStatus();
  } catch (err) {
    logger.error(`处理远端缺失文件失败：${err && err.message ? err.message : err}`);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

async function onResolveRemoteAdded(action) {
  if (state.busy) return;
  const files = state.remoteAddedList;
  if (!files || files.length === 0) return;

  state.busy = true;
  updateButtons();
  try {
    const taskId = state.taskId;
    await resolveRemoteAddedOutside({
      taskId,
      localDir: state.localDir,
      remoteDir: state.remoteDir,
      files,
      action,
      emit: (p) => {
        if (p.__baseReady) {
          saveBaseManifest(taskId, p.__baseReady);
          return;
        }
        logger.progress(p, { taskId, direction: 'pull' });
      },
    });
    state.remoteAddedList = null;
    hideDialog(dom.dialogRemoteAdded);
    await refreshStatus();
  } catch (err) {
    logger.error(`处理来源未知文件失败：${err && err.message ? err.message : err}`);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

function onRebuildChoice(preferLocal) {
  if (state.busy) return;
  const info = state.rebuildDialog;
  if (!info) return;

  // 并发修改场景：整体覆盖风险高，先弹二次确认
  if (info.concurrent) {
    hideDialog(dom.dialogRebuild);
    openConcurrentConfirm(preferLocal);
    return;
  }

  state.rebuildDialog = null;
  hideDialog(dom.dialogRebuild);
  doRebuild(preferLocal);
}

async function doRebuild(preferLocal) {
  if (state.busy) return;

  state.busy = true;
  updateButtons();
  try {
    const taskId = state.taskId;
    await forceRebuild({
      taskId,
      localDir: state.localDir,
      remoteDir: state.remoteDir,
      preferLocal,
      emit: (p) => {
        if (p.__baseReady) {
          saveBaseManifest(taskId, p.__baseReady);
          return;
        }
        logger.progress(p, { taskId, direction: preferLocal ? 'push' : 'pull' });
      },
    });
    await refreshStatus();
  } catch (err) {
    logger.error(`重建基准失败：${err && err.message ? err.message : err}`);
  } finally {
    state.busy = false;
    updateButtons();
  }
}

// ==================== 权限 ====================

async function ensureLocalPermission() {
  const ok = await ensurePermission(state.localDir, 'read');
  if (!ok) {
    logger.error('本地目录未授权，无法读取');
    showStatusTip('本地目录未授权，请重新选择', LogLevel.ERROR);
  }
  return ok;
}

async function ensureRemotePermission() {
  const ok = await ensurePermission(state.remoteDir, 'readwrite');
  if (!ok) {
    logger.error('远端目录未授权，无法读取');
    showStatusTip('远端目录未授权，请重新选择', LogLevel.ERROR);
  }
  return ok;
}

// ==================== 界面更新 ====================

/**
 * 更新状态提示卡。
 * @param {string} text
 * @param {LogLevel|string} level
 */
function showStatusTip(text, level) {
  dom.statusText.textContent = text;
  const isError = level === LogLevel.ERROR;
  dom.statusIcon.textContent = level === LogLevel.SUCCESS ? '✓' : isError ? '✗' : 'ⓘ';
  // 只有报错才切换成红色配色；正常 / 信息 / 成功都用默认的白色
  if (isError) dom.statusCard.id = 'status-card-error';
  else dom.statusCard.id = 'status-card';
  dom.statusCard.dataset.level = level;
}

/** 更新任务卡片上的目录名 */
function updateTaskCard() {
  dom.taskName.textContent = state.taskId || '尚未创建任务';
  dom.taskLocal.textContent = dirDisplayText('local', state.localDir);
  dom.taskRemote.textContent = dirDisplayText('remote', state.remoteDir);
}

/**
 * 把目录显示成可读的文本。
 *
 * File System Access API 不暴露父级目录，handle.name 只有最后一级
 * （选 D:\Administrator\Desktop\测试 只会得到 "测试"）。
 * 这是浏览器的安全限制，没有合法办法绕过；
 * 需要显示完整路径只能由用户主动提供（例如一个可选的备注字段），
 * 这里先用 handle.name。
 *
 * @param {string} which 'local' | 'remote'
 * @param {FileSystemDirectoryHandle|null} dir
 * @returns {string}
 */
function dirDisplayText(which, dir) {
  if (!dir) return '（未选择）';
  return dir.name;
}/** 忙碌时禁用所有会产生副作用的按钮 */
function updateButtons() {
  const disabled = state.busy;
  // 没有当前任务时，目录相关的操作无意义
  const noTask = !state.taskId;
  dom.pickLocal.disabled = disabled || noTask;
  dom.pickRemote.disabled = disabled || noTask;
  dom.statusRefresh.disabled = disabled || noTask;
  dom.btnPush.disabled = disabled;
  dom.btnPull.disabled = disabled;
  if (dom.taskNew) dom.taskNew.disabled = disabled;
  dom.taskManageBtn.disabled = disabled;
  // 弹窗按钮在执行中一律禁用，避免连续点击
  const dialogButtons = [
    dom.conflictKeepRemote, dom.conflictKeepLocal, dom.conflictCancel,
    dom.remoteDeletedApply, dom.remoteDeletedRestore, dom.remoteDeletedCancel,
    dom.remoteAddedSync, dom.remoteAddedDelete, dom.remoteAddedCancel,
    dom.rebuildUseLocal, dom.rebuildUseRemote, dom.rebuildCancel,
    dom.concurrentConfirmOk, dom.concurrentConfirmCancel,
    dom.taskCreatePickLocal, dom.taskCreatePickRemote, dom.taskCreateConfirm, dom.taskCreateCancel,
    dom.taskRenameConfirm, dom.taskRenameCancel,
    dom.taskDeleteConfirm, dom.taskDeleteCancel,
    dom.remoteModifiedUseRemote, dom.remoteModifiedUseLocal, dom.remoteModifiedCancel,
  ];
  for (const b of dialogButtons) { if (b) b.disabled = disabled; }
}

// ==================== 小工具 ====================

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatTime(millis) {
  const d = new Date(millis);
  if (isNaN(d.getTime())) return '未知时间';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ==================== 启动 ====================

boot();
