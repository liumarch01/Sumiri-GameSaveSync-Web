/**
 * GameSS Web - 日志区
 *
 * 行为约定（按需求）：
 *  - 多行追加：每一条依次写进 #log-list，历史保留、可向上滚动查看
 *  - 视口始终停在最新一条（自动滚到底）
 *  - 文案：来自安卓版 statusText / strings.xml 的，原样输出，不改写；
 *    只有内部判断过程（扫描、diff 结果、决策）才带 [分类] 前缀
 *
 * 本文件只管「往哪里写、写成什么级别」，不关心日志内容怎么来的。
 */

/** 日志级别 */
export const LogLevel = Object.freeze({
  /** 普通进度（安卓版 statusText 原样） */
  INFO: 'info',
  /** 成功 / 完成 */
  SUCCESS: 'success',
  /** 需要用户注意（冲突、基准缺失等） */
  WARN: 'warn',
  /** 错误 */
  ERROR: 'error',
  /** 调试细节（扫描、判定结果等），默认显示，可用开关隐藏 */
  DEBUG: 'debug',
});

export class Logger {
  /**
   * @param {Object} [options]
   * @param {string} [options.listId]   日志行容器 id，默认 'log-list'
   * @param {string} [options.boxId]    滚动容器 id，默认 'log-box'
   * @param {number} [options.maxLines] 最多保留多少行，超出时丢弃最早的，防止长时间运行撑爆 DOM
   */
  constructor(options = {}) {
    this.listId = options.listId || 'log-list';
    this.boxId = options.boxId || 'log-box';
    this.maxLines = options.maxLines || 2000;

    /** @type {HTMLElement|null} */
    this.listEl = null;
    /** @type {HTMLElement|null} */
    this.boxEl = null;

    /** 是否显示 DEBUG 级别，对应界面上的调试开关 */
    this.showDebug = true;

    /** 内存里保留的日志条目，供「导出日志」使用 */
    /** @type {{time: number, level: string, text: string}[]} */
    this.entries = [];
  }

  /** 绑定 DOM 节点。调用后日志才有地方输出。 */
  attach() {
    this.listEl = document.getElementById(this.listId);
    this.boxEl = document.getElementById(this.boxId);
    return this;
  }

  /**
   * 写一行普通进度日志（安卓版 statusText 用这个级别）
   * @param {string} text
   */
  info(text) {
    this.append(LogLevel.INFO, text);
  }

  /**
   * 写一行成功日志
   * @param {string} text
   */
  success(text) {
    this.append(LogLevel.SUCCESS, text);
  }

  /**
   * 写一行警告（需要用户注意但不算失败）
   * @param {string} text
   */
  warn(text) {
    this.append(LogLevel.WARN, text);
  }

  /**
   * 写一行错误。安卓版 SyncProgress.error 用这个级别。
   * @param {string} text
   */
  error(text) {
    this.append(LogLevel.ERROR, text);
  }

  /**
   * 写一行内部调试信息（扫描、diff 结果、决策）。格式为 `[分类] 内容`。
   * @param {string} category
   * @param {string} text
   */
  debug(category, text) {
    this.append(LogLevel.DEBUG, `[${category}] ${text}`);
  }

  /**
   * 追加一条日志。
   * @param {string} level LogLevel 之一
   * @param {string} text
   */
  append(level, text) {
    const message = String(text ?? '');
    if (message.length === 0) return;

    this.entries.push({ time: Date.now(), level, text: message });
    if (this.entries.length > this.maxLines) {
      this.entries.splice(0, this.entries.length - this.maxLines);
    }

    // DEBUG 级别被关闭时不写进 DOM，但保留在 entries 里，导出时仍可见
    if (level === LogLevel.DEBUG && !this.showDebug) return;
    if (!this.listEl) return;

    const line = document.createElement('div');
    // class 钩子：log-line + log-<级别>，CSS 用这两个类区分样式
    line.className = `log-line log-${level}`;
    line.textContent = message;
    this.listEl.appendChild(line);

    // 超出上限时同步删除最早的 DOM 行
    while (this.listEl.childElementCount > this.maxLines) {
      this.listEl.removeChild(this.listEl.firstElementChild);
    }

    // 视口停在最新一条
    this.scrollToBottom();
  }

  /** 滚到最新一条 */
  scrollToBottom() {
    const el = this.boxEl || this.listEl;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }

  /**
   * 切换 DEBUG 显示。会重建 DOM 列表。
   * @param {boolean} show
   */
  setShowDebug(show) {
    this.showDebug = !!show;
    this.rebuild();
  }

  /** 按当前过滤条件重建 DOM 列表 */
  rebuild() {
    if (!this.listEl) return;
    this.listEl.textContent = '';
    for (const entry of this.entries) {
      if (entry.level === LogLevel.DEBUG && !this.showDebug) continue;
      const line = document.createElement('div');
      line.className = `log-line log-${entry.level}`;
      line.textContent = entry.text;
      this.listEl.appendChild(line);
    }
    this.scrollToBottom();
  }

  /** 清空日志 */
  clear() {
    this.entries = [];
    if (this.listEl) this.listEl.textContent = '';
  }

  /**
   * 导出全部日志为纯文本（含 DEBUG，不受开关影响）。
   * @returns {string}
   */
  exportText() {
    return this.entries
      .map((e) => `[${formatClock(e.time)}] ${e.text}`)
      .join('\n');
  }

  /**
   * 把安卓版 SyncProgress 事件写进日志。
   *
   * 对应 HomeScreen.kt 里 runPush / runPull 的 collect 块：
   *   logText = progress.error?.let { "任务 %s 推送失败: %s" } ?: progress.statusText
   *
   * @param {import('./model.js').SyncProgress} progress
   * @param {{taskId: string, direction: 'push'|'pull'}} ctx
   */
  progress(progress, ctx) {
    if (progress.error) {
      const prefix = ctx.direction === 'push'
        ? `任务 ${ctx.taskId} 推送失败`
        : `任务 ${ctx.taskId} 同步失败`;
      this.error(`${prefix}: ${progress.error}`);
      return;
    }
    if (progress.statusText) {
      if (progress.isCompleted) this.success(progress.statusText);
      else this.info(progress.statusText);
    }
  }
}

/** 时间格式化，只用于导出日志，不显示在界面上 */
function formatClock(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 全局单例，main.js 直接复用 */
export const logger = new Logger();
