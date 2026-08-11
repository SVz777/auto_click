// ==UserScript==
// @name         自动点击器
// @namespace    http://tampermonkey.net/
// @version      v0.1.0
// @description  自动点击器
// @author       SVz777
// @match        *://*/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  "use strict";

  // =====================================================================
  // 第一区：常量定义（顶层 const/let，无函数体）
  // =====================================================================

  // ---------- 基础标识 ----------
  const isTop = window.top === window.self;

  // ---------- 多 tab 隔离：每个 tab 一个 sessionId ----------
  const SESSION_ID = sessionStorage.getItem("ac_session_id") || (() => {
    const sid = "tab_" + Date.now() + "_" + Math.floor(Math.random() * 1e9);
    sessionStorage.setItem("ac_session_id", sid);
    return sid;
  })();
  const sk = (key) => key + "__" + SESSION_ID;

  // ---------- host 隔离：预设按 hostname[:非默认 port] 区分 ----------
  // 80/443 省略，其他端口保留（例：example.com、localhost:3000）
  // 仅 Storage 模块的预设相关 key 使用，不影响 tab 隔离的运行状态
  const HOST_KEY = (() => {
    try {
      const h = location.hostname || "unknown";
      const p = location.port || "";
      const isDefault = (p === "80" || p === "443" || p === "");
      return isDefault ? h : `${h}:${p}`;
    } catch (e) {
      return "unknown";
    }
  })();
  const hk = (key) => key + "__" + HOST_KEY;

  // ---------- 常量：GM 存储键 ----------
  const Keys = {
    REC:          "ac_recording",
    BUBBLE_HID:   "ac_bubble_hidden",
    BUBBLE_POS:   "ac_bubble_pos",
    PANEL_POS:    "ac_pos",
    PANEL_COLL:   "ac_panel_collapsed",
    PANEL_HID:    "ac_panel_hidden",
    REC_SIZE:     "ac_record_size",
    PRESETS:      "presets",
    CURRENT_PST:  "currentPreset",
    USE_SEQ:      "useSequence",
    SEQ_STR:      "clickSequence",
    ENABLED:      "clickEnabled",
    X:            "clickX",
    Y:            "clickY",
    INTERVAL:     "clickInterval",
    RUNS:         "clickRuns",
  };

  // ---------- 常量：DOM id ----------
  const Ids = {
    PANEL:  "ac-panel",
    BUBBLE: "ac-bubble",
    HANDLE: "ac-handle",
    CLOSE:  "ac-close",
    MASK:   "ac-mask",
    POPUP:  "ac-popup",
  };

  // ---------- 常量：默认值 ----------
  const Defaults = {
    x: 500, y: 300, interval: 1000,
    sequence:    "click 500,300\nwait 500\nclick 600,400",
    useSequence: false, enabled: false,
    presets: [], currentPreset: "", collapsed: false, hidden: false,
  };

  // ---------- 全局运行态（跨模块共享） ----------
  const state = {
    rec: {
      active:    GM_getValue(sk(Keys.REC), false),
      actions:   [],
      startTime: 0,
    },
    run: {
      active:  false,
      timerId: null,
      stopper: null,           // 替代原 seqStopper
    },
    ui: {
      panelShown:   false,
      bubbleHidden: false,
      popupWin:     null,      // 替代原 window._popupWin
    },
    iframeRecordHandler: null, // 录制时绑定的 iframe click 监听器引用
    recordViewportSize:   null, // 录制时的窗口尺寸（Storage 用于跨设备缩放）
  };

  // ---------- 事件总线 ----------
  // 同步事件 emit/on；异步跨域消息由 Bridge.installMessageBridge 接管
  const bus = {
    _listeners: new Map(),
    on(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    },
    off(type, fn) { this._listeners.get(type)?.delete(fn); },
    emit(type, data) {
      this._listeners.get(type)?.forEach((fn) => {
        try { fn(data); } catch (e) { console.error("[bus]", type, e); }
      });
    },
    installMessageBridge() { /* Bridge.install() 覆写本方法 */ },
  };

  // ---------- 软调用入口（UI mount 时填充，Storage 等模块使用） ----------
  window.__acBus = {
    updateUIStatus:  null,
    toggleSeqUI:     null,
    saveUI:          null,
    loadPresetList:  null,
    showResizeChoice: null,   // UI 提供的三按钮弹层：resolve 'newWindow' | 'scale' | 'loadAsIs'
    pushState:        null,   // 推送当前快照到独立弹窗（Recorder/Loop/Storage 变更时调用）
    getPresets:       null,   // 返回 [{name, sequence, ...}]；执行器 call 指令用
  };

  // ---------- 工具：推送状态快照到独立弹窗 ----------
  // 所有跨窗口状态变更只调这一条：弹窗侧只接收 sync 消息调 applyState。
  // 顺序不能换：必须先有 state 存在、Storage 底层已赋值，弹窗则能随时随时来推。
  function pushState() {
    const w = state.ui.popupWin;
    if (!w || w.closed) {
      console.log('[点击器] pushState 跳过：popupWin =', w, 'closed =', w ? w.closed : 'N/A');
      return;
    }
    // 以 Loop.getConfig() 为权威快照源（顶层所有 UI 输入都从这里读）。
    // 用 try/catch 避免 Loop/Storage 还未定义时 TDZ 报错。
    let cfg = {};
    try { cfg = Loop.getConfig(); } catch (e) { /* Loop 未定义时 fallback */ }
    const presets = (typeof getPresets === "function" ? getPresets() : Defaults.presets);  // 保留 viewport 字段供弹窗标注
    const current = (typeof getCurrentPresetName === "function" ? getCurrentPresetName() : "") || "";
    console.log('[点击器] pushState 发送 sync 到弹窗，seq.len =', (cfg.sequence || "").length, 'useSeq =', cfg.useSequence, 'x =', cfg.x, 'y =', cfg.y, 'presets.len =', presets.length);
    window.__pushStateCount = (window.__pushStateCount || 0) + 1;
    w.postMessage({
      type:   "sync",
      running:       state.run.active,
      recording:     state.rec.active,
      x:             cfg.x,
      y:             cfg.y,
      interval:      cfg.interval,
      sequence:      cfg.sequence || "",
      useSequence:   !!cfg.useSequence,
      presets:       presets,
      currentPreset: current,
      viewport:      state.recordViewportSize || { w: window.innerWidth, h: window.innerHeight },
      ts:            Date.now(),
    }, "*");
  }
  __acBus.pushState = pushState;

  // =====================================================================
  // 第二区：函数定义（按职责分块）
  // =====================================================================

  // ---------- 工具：递归穿透 iframe 取顶层元素 ----------
  // 仅顶层使用同源穿透；跨域走 postMessage（Clicker 调用）
  function getElementFromPointRecursive(
    x,
    y,
    doc = document,
    offsetX = 0,
    offsetY = 0,
  ) {
    const el = doc.elementFromPoint(x, y);
    if (!el) return null;
    if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
      try {
        const iframeDoc = el.contentDocument;
        if (iframeDoc) {
          const rect = el.getBoundingClientRect();
          const iframeX = x - rect.left;
          const iframeY = y - rect.top;
          if (
            iframeX >= 0 &&
            iframeY >= 0 &&
            iframeX <= rect.width &&
            iframeY <= rect.height
          ) {
            const inner = getElementFromPointRecursive(
              iframeX,
              iframeY,
              iframeDoc,
              offsetX + rect.left,
              offsetY + rect.top,
            );
            if (inner) return inner;
          }
        }
      } catch (e) {
        /* 跨域忽略，稍后通过 postMessage 处理 */
      }
    }
    return { element: el, offsetX, offsetY };
  }

  // ============================================================
  // ----- Clicker：点击穿透 + 序列执行 -----
  // ============================================================
  const Clicker = (() => {
    // ---------- 跨域点击：postMessage 派发到目标 iframe ----------
    function executeClickViaPostMessage(x, y, targetWindow) {
      if (!targetWindow) {
        // 未指定目标窗：自动找坐标下的 iframe
        const el = document.elementFromPoint(x, y);
        if (el && el.tagName === "IFRAME") {
          targetWindow = el.contentWindow;
          const rect = el.getBoundingClientRect();
          x -= rect.left;
          y -= rect.top;
        } else {
          // 没有 iframe → 尝试同源穿透
          const result = getElementFromPointRecursive(x, y);
          if (result) {
            return directClick(result.element, x - result.offsetX, y - result.offsetY);
          }
          console.warn("[点击] 无法找到目标元素");
          return false;
        }
      }
      if (!targetWindow) {
        console.warn("[点击] 未找到 iframe");
        return false;
      }
      targetWindow.postMessage({ type: "executeClick", x, y }, "*");
      console.log(`[点击] 已向 iframe 发送点击指令 (${x}, ${y})`);
      return true;
    }

    // ---------- 同源/本帧：直接合成 MouseEvent ----------
    function directClick(element, cx, cy) {
      if (!element) return false;
      console.log(`[点击] 直接点击元素 ${element.tagName} 坐标(${cx},${cy})`);
      const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy };
      element.dispatchEvent(new MouseEvent("mousedown", opts));
      element.dispatchEvent(new MouseEvent("mouseup", opts));
      element.dispatchEvent(new MouseEvent("click", opts));
      try { element.click(); } catch (e) {}
      return true;
    }

    // 包装原 directClick，对外暴露唯一入口（Recorder / UI 都调这里）
    function _dispatchClick(element, cx, cy) {
      return directClick(element, cx, cy);
    }

    // ---------- 顶层点击入口：穿透 → 跨域 → 兜底 ----------
    function clickAtTopCoords(x, y) {
      // 1. 先尝试同源穿透
      const result = getElementFromPointRecursive(x, y);
      if (result && result.element) {
        // 命中跨域 iframe（穿透失败被回退到 iframe 元素本身）
        if (result.element.tagName === "IFRAME" || result.element.tagName === "FRAME") {
          const rect = result.element.getBoundingClientRect();
          return executeClickViaPostMessage(
            x - rect.left,
            y - rect.top,
            result.element.contentWindow,
          );
        }
        // 同源元素，直接点击
        return directClick(result.element, x - result.offsetX, y - result.offsetY);
      }
      // 2. 兜底：检查当前文档顶层 iframe
      const topEl = document.elementFromPoint(x, y);
      if (topEl && topEl.tagName === "IFRAME") {
        const rect = topEl.getBoundingClientRect();
        return executeClickViaPostMessage(x - rect.left, y - rect.top, topEl.contentWindow);
      }
      console.warn("[点击] 未找到任何可点击元素");
      return false;
    }

    // ============================================================
    // ----- 指令系统：REGISTRY + 执行栈 (MVP: loop / call) -----
    // 形态：{ cmd, arg, block?: [items] }
    // ============================================================

    // ---- ctx：执行栈上下文 ----
    function _makeCtx(presets) {
      const stack = []; // 栈帧：{ items, idx, loopLeft?, returnIdx? }
      const ctx = {
        vars: {},               // 全局变量表：$name 读写，set/inc/dec/setr 指令维护
        presets: presets || [], // call 用
        cancelled: false,
        // 当前帧
        get frame() { return stack[stack.length - 1]; },
        // 弹出当前帧
        _pop() { stack.pop(); },
        // 推入新帧；执行完自动回到调用点
        _push(items, opts) {
          if (stack.length >= 16) { throw new Error('[指令] 嵌套超 16 层'); }
          stack.push({ items, idx: 0, loopLeft: opts && opts.loopLeft, returnIdx: opts && opts.returnIdx });
        },
        // 指令里取：当前 idx、压栈、停止
        curIdx: () => stack[stack.length - 1] ? stack[stack.length - 1].idx : 0,
        // 闭包变量，避开箭头函数 this 陷阱（严格模式下 this=undefined）
        stop: () => { ctx.cancelled = true; },
      };
      return ctx;
    }

    // ---- REGISTRY ----
    // handler: { exec: (item, ctx, env)=>delay }
    const REGISTRY = new Map();
    function _reg(name, handler) { REGISTRY.set(name, handler); }

    // ---- 变量系统：$name 引用 + set/inc/dec ----
    // _resolveVars(expr, vars) → 把 $x 替换成对应值，数字返回原值，字符串加引号
    function _resolveVars(expr, vars) {
      return expr.replace(/\$(\w+)/g, (m, name) => {
        const val = vars[name];
        if (val === undefined) { console.warn('[变量] $' + name + ' 未定义，视为 0'); return '0'; }
        return isNaN(val) ? '"' + val + '"' : val;
      });
    }
    // _evalRHS(expr, vars) → 求值右侧表达式，返回 string
    function _evalRHS(expr, vars) {
      if (!expr || !expr.trim()) return '';
      const resolved = _resolveVars(expr, vars);
      // 简单数值表达式（不含字符串字面量）直接 eval
      try {
        // 如果 resolved 里没有双引号（无字符串），用 Function 求值
        if (!resolved.includes('"')) {
          const f = new Function('return (' + resolved + ')');
          const r = f();
          return String(r);
        }
        // 含字符串：按 + 做拼接
        const parts = [];
        const segs = resolved.split(/"(.*?)"/); // 奇数段是字符串
        for (let i = 0; i < segs.length; i++) {
          const seg = segs[i];
          if (i % 2 === 1) { parts.push(seg); continue; } // 字符串段
          // 代码段：可能是 $var 求出的数字或表达式
          const code = seg.trim();
          if (!code) continue;
          const f = new Function('return (' + code + ')');
          parts.push(String(f()));
        }
        return parts.join('');
      } catch (e) {
        // 求值失败 → 原文返回（含 $var 走 fallback 替换）
        return resolved;
      }
    }
    // _resolveArg(arg, vars) → 替换指令参数里的 $name
    function _resolveArg(arg, vars) {
      if (!arg || !arg.includes('$')) return arg;
      return arg.replace(/\$(\w+)/g, (m, name) => {
        const v = vars[name];
        return v !== undefined ? v : m;
      });
    }

    // ---- 内置：set ----
    _reg('set', {
      exec(item, ctx) {
        // 格式: set varname expr
        // expr 支持: 100、100,200、"hello"
        const space = (item.arg || '').indexOf(' ');
        if (space < 0) { console.warn('[指令] set 格式错误，用法: set varname expr'); return 0; }
        const name = item.arg.slice(0, space).trim();
        const expr = item.arg.slice(space + 1).trim();
        if (!name.match(/^\w+$/)) { console.warn('[指令] set 变量名非法:', name); return 0; }
        // 特殊：expr 是 "x,y" 形式（无空格） → 存为 "x,y" 字符串，不求值
        // 例: set pos 500,300 → vars.pos = "500,300" → click $pos → click 500,300
        if (expr && !expr.startsWith('"') && !expr.startsWith("'") && !expr.includes(' ') && expr.match(/^-?[\d.]+,?-?[\d.]+$/)) {
          ctx.vars[name] = expr; // 坐标元组直接存字符串
        } else {
          ctx.vars[name] = _evalRHS(expr, ctx.vars);
        }
        return 0;
      },
    });

    // ---- 内置：inc / dec ----
    _reg('inc', {
      exec(item, ctx) {
        const parts = (item.arg || '').trim().split(/\s+/);
        const name = parts[0];
        const step = parseFloat(parts[1]) || 1;
        const cur = parseFloat(ctx.vars[name]) || 0;
        ctx.vars[name] = String(cur + step);
        return 0;
      },
    });
    _reg('dec', {
      exec(item, ctx) {
        const parts = (item.arg || '').trim().split(/\s+/);
        const name = parts[0];
        const step = parseFloat(parts[1]) || 1;
        const cur = parseFloat(ctx.vars[name]) || 0;
        ctx.vars[name] = String(cur - step);
        return 0;
      },
    });

    // ---- 内置：wait ----
    _reg('wait', {
      exec(item, ctx) { return Math.max(0, parseInt(_resolveArg(item.arg, ctx.vars)) || 100); },
    });

    // ---- 内置：click ----
    _reg('click', {
      exec(item, ctx, env) {
        const resolved = _resolveArg(item.arg, ctx.vars);
        const c = resolved.split(',').map(Number);
        if (c.length === 2 && !isNaN(c[0]) && !isNaN(c[1])) env.click(c[0], c[1]);
        else console.warn('[指令] 无效坐标:', resolved);
        return 200;
      },
    });

    // ---- 内置：loop N … end ----
    // 解析时识别块；执行时 push 新帧，loopLeft 控次数
    _reg('loop', {
      exec(item, ctx) {
        const n = parseInt(_resolveArg(item.arg, ctx.vars));
        if (isNaN(n) || n < 1) { console.warn('[指令] loop 参数非法:', item.arg); return 0; }
        const caller = ctx.frame;
        // returnIdx = caller.idx + 1：loop 本条之后的那条
        ctx._push(item.block, { loopLeft: n, returnIdx: caller.idx + 1 });
        return 0;
      },
    });
    // ---- 内置：end（仅保留警告，逻辑已搬到 step()）----
    _reg('end', {
      exec() { /* no-op: loop 帧收尾在 step() 统一处理 */ },
    });

    // ---- 内置：call presetName ----
    _reg('call', {
      exec(item, ctx) {
        // arg 形如 "name arg1 arg2" —— 第一段是 name，后续是参数
        const tokens = (item.arg || '').trim().split(/\s+/);
        const name = tokens[0] || '';
        const args = tokens.slice(1);
        const caller = ctx.frame;

        // 1) 用户自定义函数（func name(p1,p2)）
        if (ctx.funcs && ctx.funcs[name]) {
          const fn = ctx.funcs[name];
          if (args.length !== fn.params.length) {
            console.warn('[指令] call ' + name + ' 参数不匹配，期望 ' + fn.params.length + ' 实参 ' + args.length);
            return 0;
          }
          // 参数插值：$param 整体替换（\b 在 $name 之间不work，要匹配 $name）
          let bodyStr = fn.bodyStr;
          fn.params.forEach((p, i) => {
            const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const re = new RegExp('\\$' + esc + '\\b', 'g');
            bodyStr = bodyStr.replace(re, args[i]);
          });
          const items = parseSequence(bodyStr).actions;
          // 压栈：把函数参数也存入 vars（call 执行期间遮蔽全局同名变量）
          const _savedParams = {};
          fn.params.forEach((p, i) => {
            if (ctx.vars[p] !== undefined) _savedParams[p] = ctx.vars[p];
            ctx.vars[p] = args[i];
          });
          ctx._push(items, { returnIdx: caller.idx + 1, _savedParams });
          return 0;
        }

        // 2) 预设兑底（不支持参数）
        const p = ctx.presets.find(x => x.name === name);
        if (!p) { console.warn('[指令] call 找不到函数/预设:', name); return 0; }
        const items = parseSequence(p.sequence || '').actions;
        ctx._push(items, { returnIdx: caller.idx + 1 });
        return 0;
      },
    });

    // ---- 解析（两阶段）----
    // 输出：{ actions: [item], funcs: { name: {params:[], body:str, block:[items]} } }
    function parseSequence(seqStr) {
      const lines = seqStr.split('\n');
      const all = _parseBlock(lines, 0, lines.length, true); // 顶层允许 func 定义
      return { actions: all.actions, funcs: all.funcs };
    }
    function _parseBlock(lines, from, to, allowFunc) {
      const out = [];
      const funcs = {};
      let i = from;
      while (i < to) {
        const raw = (lines[i] || '').trim();
        if (!raw || raw.startsWith('#') || raw.startsWith('//')) { i++; continue; } // 注释
        const parts = raw.split(/\s+/);
        const head = parts[0].toLowerCase();
        const tail = parts.slice(1).join(' ');

        if (head === 'loop') {
          // 找配对 end
          let depth = 1, j = i + 1;
          while (j < to && depth > 0) {
            const c = (lines[j] || '').trim().split(/\s+/)[0];
            if (c === 'loop') depth++;
            else if (c === 'end' || c === 'func') depth--;
            if (depth === 0) break;
            j++;
          }
          if (depth !== 0) { console.warn('[指令] loop 缺 end，行', i + 1); i++; continue; }
          out.push({ cmd: 'loop', arg: tail, block: _parseBlock(lines, i + 1, j, false).actions });
          i = j + 1;
        } else if (head === 'func') {
          // func name(p1,p2,...) ... end
          // head 形如 "func" "name(a,b)"  → 从 tail 拆出 name 和括号参数
          const m = /^(\S+?)\s*\(([^)]*)\)\s*$/.exec(tail);
          if (!m) { console.warn('[指令] func 签名非法，行', i + 1, '：', tail); i++; continue; }
          const fname = m[1];
          const params = m[2].split(',').map(s => s.trim()).filter(Boolean);
          // 找配对 end
          let depth = 1, j = i + 1;
          while (j < to && depth > 0) {
            const c = (lines[j] || '').trim().split(/\s+/)[0];
            if (c === 'func' || c === 'loop') depth++;
            else if (c === 'end') depth--;
            if (depth === 0) break;
            j++;
          }
          if (depth !== 0) { console.warn('[指令] func 缺 end，行', i + 1); i++; continue; }
          const bodyStr = lines.slice(i + 1, j).join('\n');
          // body 解析（内部 func 暂不允许嵌套定义）
          const bodyParsed = _parseBlock(lines, i + 1, j, false);
          if (!allowFunc) console.warn('[指令] func 内部嵌套 func 暂不支持，行', i + 1);
          if (funcs[fname]) console.warn('[指令] func 重定义：', fname);
          funcs[fname] = { params, bodyStr, block: bodyParsed.actions };
          i = j + 1;
        } else if (head === 'end') {
          console.warn('[指令] 多余 end，行', i + 1); i++;
        } else {
          out.push({ cmd: head, arg: tail }); i++;
        }
      }
      return { actions: out, funcs };
    }

    // ---- 执行器：栈帧驱动 ----
    function executeSequence(seqStr, loop = false) {
      const parsed = parseSequence(seqStr);
      const actions = parsed.actions;
      if (!actions.length) return null;
      if (state.run.stopper) state.run.stopper();

      // 注入 presets（从 bus 拿，没有就给空）
      const presets = (window.__acBus && typeof window.__acBus.getPresets === 'function')
        ? window.__acBus.getPresets() : [];

      const ctx = _makeCtx(presets);
      ctx.funcs = parsed.funcs || {}; // 注入用户自定义函数
      // 顶层 frame：loop=true=无限，loop>0=有限次，false/0=单次
      if (loop === true) {
        ctx._push(actions, { loopLeft: Infinity, returnIdx: 0 });
      } else if (typeof loop === 'number' && loop > 0) {
        ctx._push(actions, { loopLeft: loop, returnIdx: 0 });
      } else {
        ctx._push(actions, {});
      }

      state.run.active = true;

      function step() {
        if (ctx.cancelled) { _finish(); return; }
        const f = ctx.frame;
        if (!f) { _finish(); return; }
        // 帧自然结束：处理 loop 续跑 / 弹栈 / 顶层本轮结束
        if (f.idx >= f.items.length) {
          // 顶层 loop 语义（包成 Infinity 那一帧）
          if (f.loopLeft === Infinity) { f.idx = 0; state.run.timerId = setTimeout(step, 100); return; }
          // loop 子帧：loopLeft-- 后决定续跑 / 弹栈
          if (typeof f.loopLeft === 'number' && f.loopLeft !== Infinity) {
            f.loopLeft--;
            if (f.loopLeft > 0) { f.idx = 0; state.run.timerId = setTimeout(step, 0); return; }
            // 结束：弹栈，调回 caller 的 returnIdx + 恢复函数参数
            const ret = f.returnIdx;
            if (f._savedParams) Object.keys(f._savedParams).forEach(k => { ctx.vars[k] = f._savedParams[k]; });
            ctx._pop();
            if (ctx.frame) ctx.frame.idx = ret;
            state.run.timerId = setTimeout(step, 0); return;
          }
          // 普通 call 子帧：弹栈回 caller + 恢复函数参数
          if (f.returnIdx !== undefined) {
            const ret = f.returnIdx;
            if (f._savedParams) Object.keys(f._savedParams).forEach(k => { ctx.vars[k] = f._savedParams[k]; });
            ctx._pop();
            if (ctx.frame) ctx.frame.idx = ret;
            state.run.timerId = setTimeout(step, 0); return;
          }
          _finish(); return;
        }
        const act = f.items[f.idx];
        // 统一 $var 替换（所有指令的 arg 均支持）
        if (act.arg && act.arg.includes('$')) {
          act.arg = _resolveArg(act.arg, ctx.vars);
        }
        const h = REGISTRY.get(act.cmd);
        let delay = 200;
        try {
          if (h) delay = h.exec(act, ctx, { click: clickAtTopCoords }) || delay;
          else { console.warn('[指令] 未知命令:', act.cmd); f.idx++; }
        } catch (e) { console.error('[指令] 执行异常', e); f.idx++; delay = 500; }
        // loop/call 会改写 frame，自身管 idx；普通指令这里自增
        if (ctx.frame && ctx.frame === f && !act.block) f.idx++;
        if (ctx.cancelled) { _finish(); return; }
        state.run.timerId = setTimeout(step, delay);
      }

      function _finish() {
        state.run.active = false;
        state.run.timerId = null;
      }

      // 启动立即跑第一条（不需要 100ms 前置 wait）
      state.run.timerId = setTimeout(step, 0);

      return (state.run.stopper = () => {
        ctx.stop();
        if (state.run.timerId) clearTimeout(state.run.timerId);
        state.run.timerId = null;
        state.run.active = false;
      });
    }

    function stopSequence() {
      if (state.run.stopper) state.run.stopper();
      state.run.stopper = null;
      state.run.active = false;
    }

    // 暴露给其他模块
    return { clickAtTopCoords, directClick: _dispatchClick, executeSequence, stopSequence };
  })();

  // ============================================================
  // ----- Recorder：录制 / 跨域 iframe 录制 / 生成序列 -----
  // ============================================================
  // 依赖：state.rec / state.iframeRecordHandler / M1.directClick
  // 不依赖：UI（DOM 操作通过 Ids 常量取元素，UI 模块未挂载时直接 return）

  // 幂等闸：油猴同上下文重注入 / 多实例会重复造出 Recorder.start/stop，
  // 状态被重复修改、弹窗双弹。用“第个 Recorder 胜出 + 后续 return”兜底。
  if (window.__acRecorderSentinel) {
    // 只留个空壳供依赖取，同名函数都走 no-op
    const _noop = () => {};
    return { start: _noop, stop: _noop, toggle: _noop, handleRecordFromIframe: _noop, isRecording: () => false };
  }
  window.__acRecorderSentinel = true;

  const Recorder = (() => {
    // ---------- 顶层 click 处理器（同源点击） ----------
    function _topClickHandler(e) {
      if (!state.rec.active) return;
      if (e.target.closest && e.target.closest("#" + Ids.PANEL)) return;

      const x = e.clientX, y = e.clientY;
      const now = Date.now();
      const prev = state.rec.actions.length
        ? state.rec.actions[state.rec.actions.length - 1].timestamp
        : state.rec.startTime;
      state.rec.actions.push({
        type: "click",
        x: Math.round(x),
        y: Math.round(y),
        timestamp: now,
        delta: now - prev,
      });

      // 视觉反馈：300ms 后仅在未被覆盖时回写原始 boxShadow
      const el = e.target;
      const prevShadow = el.dataset.acPrevShadow || "";
      el.dataset.acPrevShadow = prevShadow;
      el.style.boxShadow = "0 0 0 3px #ff0";
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (el.style.boxShadow === "0 0 0 3px #ff0") el.style.boxShadow = prevShadow;
        }, 300);
      });
      console.log(`[录制] 点击 (${x},${y}) 间隔 ${now - prev}ms`);
    }

    // ---------- iframe 内 click 处理器 ----------
    // 同源/部分跨域浏览器允许读 frameElement.getBoundingClientRect() 算绝对坐标；
    // 极端跨域时降级：上报 iframe 窗口坐标 + isRelative=true，顶层在 handleRecordFromIframe 反查修正
    function _iframeClickHandler(e) {
      if (!state.rec.active) return;
      if (e.target.closest && e.target.closest("#" + Ids.PANEL)) return;

      let isRelative = false;
      let offsetLeft = 0, offsetTop = 0;
      try {
        const frameEl = window.frameElement;
        if (frameEl && frameEl.getBoundingClientRect) {
          const rect = frameEl.getBoundingClientRect();
          offsetLeft = rect.left;
          offsetTop = rect.top;
          // 极端跨域下 rect 可能是 (0,0)；无法区分"iframe 紧贴左上角"vs"被拒"，
          // 按当前值用，顶层 isRelative=true 时会再修正
        } else {
          isRelative = true;
        }
      } catch (err) {
        isRelative = true;
      }

      const absX = Math.round(offsetLeft + e.clientX);
      const absY = Math.round(offsetTop + e.clientY);

      try {
        window.parent.postMessage({
          type: "recordFromIframe",
          x: absX,
          y: absY,
          isRelative,
          // 跨域 iframe 自己的 sessionStorage 隔离，必须用顶层下发的 sessionId
          sessionId: window._acActiveSessionId || SESSION_ID,
        }, "*");
      } catch (err) { /* parent 不可达 */ }
    }

    // ---------- 处理来自 iframe 的录制消息 ----------
    function handleRecordFromIframe(x, y) {
      if (!state.rec.active) return;
      const now = Date.now();
      const prev = state.rec.actions.length
        ? state.rec.actions[state.rec.actions.length - 1].timestamp
        : state.rec.startTime;
      state.rec.actions.push({
        type: "click",
        x: Math.round(x),
        y: Math.round(y),
        timestamp: now,
        delta: now - prev,
      });
      console.log(`[录制] 跨域点击 (${x},${y}) 间隔 ${now - prev}ms`);
      // 跨域无法高亮 iframe 内元素，视觉反馈留给顶层
    }

    // ---------- 把录制状态广播到所有 iframe ----------
    // window.postMessage 不会自动广播到子 frame（WHATWG 规范），必须遍历 window.frames 显式发
    function _broadcastRecordingState(recording) {
      try {
        for (let i = 0; i < window.frames.length; i++) {
          try {
            window.frames[i].postMessage({
              type: "broadcastRecordingState",
              recording,
              sessionId: SESSION_ID,
            }, "*");
          } catch (e) {}
        }
      } catch (err) {}
    }

    // ---------- 开始录制 ----------
    function start() {
      if (state.rec.active) return;
      state.rec.active = true;
      GM_setValue(sk(Keys.REC), true); // 按 tab 隔离
      state.rec.actions = [];
      state.rec.startTime = Date.now();

      // UI 状态（顶层）
      if (isTop) {
        const btn = document.getElementById("ac-record");
        const status = document.getElementById("ac-status");
        if (btn) { btn.textContent = "⏹ 停止录制"; btn.style.background = "#ff9800"; }
        if (status) { status.textContent = "● 录制中"; status.style.color = "#ff9800"; }
        window.addEventListener("click", _topClickHandler, true);
      } else {
        // iframe 内：先解绑再绑定（避免重复注册）
        if (state.iframeRecordHandler) {
          window.removeEventListener("click", state.iframeRecordHandler, true);
        }
        state.iframeRecordHandler = _iframeClickHandler;
        window.addEventListener("click", state.iframeRecordHandler, true);
      }

      // 顶层广播到所有 iframe，让跨域 iframe 也开始监听
      if (isTop) {
        _broadcastRecordingState(true);
        window._acSessionId = SESSION_ID;
      }

      console.log("🔴 录制开始");
      // 通知独立窗口（推一份完整快照）
      if (__acBus.pushState) __acBus.pushState();
    }

    // ---------- 停止录制 + 生成序列 ----------
    function stop() {
      if (!state.rec.active) return;
      const _hadLocalActions = state.rec.actions.length > 0; // 区分顶层录到 vs 同 context 被动广播来的空

      state.rec.active = false;
      GM_setValue(sk(Keys.REC), false); // 按 tab 隔离

      // 清理录制高亮残留
      document.querySelectorAll("[data-ac-prev-shadow]").forEach((el) => {
        el.style.boxShadow = el.dataset.acPrevShadow;
        delete el.dataset.acPrevShadow;
      });

      if (isTop) {
        window.removeEventListener("click", _topClickHandler, true);
        const btn = document.getElementById("ac-record");
        const status = document.getElementById("ac-status");
        if (btn) { btn.textContent = "⏺ 录制"; btn.style.background = "#d50000"; }
        // updateUIStatus() 由 UI 模块提供；UI 未挂载时跳过
        if (status && __acBus.updateUIStatus) __acBus.updateUIStatus();
        _broadcastRecordingState(false);
      } else {
        // iframe 内：解绑自身 click 监听
        if (state.iframeRecordHandler) {
          window.removeEventListener("click", state.iframeRecordHandler, true);
          state.iframeRecordHandler = null;
        }
      }

      // 空录制：只有顶层才弹提示，iframe 纯转发不弹
      if (!_hadLocalActions) {
        if (isTop) alert("没有录制到任何操作");
        if (__acBus.pushState) __acBus.pushState();
        return;
      }

      // 生成序列文本
      let seq = "";
      let prev = state.rec.startTime;
      for (const act of state.rec.actions) {
        const delay = act.timestamp - prev;
        if (delay > 100) seq += `wait ${Math.round(delay)}\n`;
        seq += `click ${act.x},${act.y}\n`;
        prev = act.timestamp;
      }

      if (isTop) {
        // 写回面板（UI 模块已挂载）
        const ta = document.getElementById("ac-sequence");
        const cb = document.getElementById("ac-use-seq");
        if (ta) ta.value = seq.trim();
        if (cb) { cb.checked = true; if (__acBus.toggleSeqUI) __acBus.toggleSeqUI(true); }
        if (__acBus.saveUI) __acBus.saveUI();

        // 面板边框闪烁（避免 panel 永久多出边框）
        const panel = document.getElementById(Ids.PANEL);
        if (panel) {
          const inner = panel.firstElementChild;
          if (inner) {
            const oldBorder = inner.style.border;
            inner.style.border = "2px solid #ff9800";
            setTimeout(() => { inner.style.border = oldBorder; }, 2000);
          }
        }
      } else {
        // iframe 内录制结束：把序列发给顶层
        try {
          window.parent.postMessage({ type: "recordingComplete", sequence: seq.trim() }, "*");
        } catch (err) {}
      }

      console.log("⏹ 录制结束，序列已生成");
      // alert 只在顶层弹：iframe 纯转发不弹，避免双弹
      if (isTop) alert(`录制完成，共 ${state.rec.actions.length} 个点击`);
      // 推一份完整快照（包含最新序列 + 状态）
      if (__acBus.pushState) __acBus.pushState();
    }

    function toggle() {
      if (state.rec.active) stop(); else start();
    }

    // 暴露：录制控制 + 跨域消息回调（被 Bridge 调用）
    return { start, stop, toggle, handleRecordFromIframe, isRecording: () => state.rec.active };
  })();

  // ============================================================
  // ----- Storage：GM 存储 / 预设 / 窗口缩放 -----
  // ============================================================
  // 依赖：Keys 常量、state.recordViewportSize（录制时记录当前窗口大小）
  const Storage = (() => {
    // ---------- 预设读写（按 host:port 隔离，写入新 key，读时双路回退到裸 key 兼容老预设） ----------
    const getPresets = () => {
      const v = GM_getValue(hk(Keys.PRESETS), null);
      if (v !== null) return v;
      // 回退到裸 key（老预设跨所有 host 共享，写入后会被覆盖到新 key）
      return GM_getValue(Keys.PRESETS, []);
    };
    const setPresets = (p) => GM_setValue(hk(Keys.PRESETS), p);
    const getCurrentPresetName = () => {
      const v = GM_getValue(hk(Keys.CURRENT_PST), null);
      if (v !== null && v !== "") return v;
      return GM_getValue(Keys.CURRENT_PST, "");
    };
    const setCurrentPresetName = (n) => GM_setValue(hk(Keys.CURRENT_PST), n);

    // ---------- 窗口坐标缩放（兼容老预设：按比例缩放当前窗口下的坐标） ----------
    function scaleSequenceInText(seqStr, fromW, fromH) {
      const curW = window.innerWidth, curH = window.innerHeight;
      if (!fromW || !fromH || !curW || !curH) return seqStr;
      const sx = curW / fromW, sy = curH / fromH;
      return seqStr
        .split("\n")
        .map((line) => {
          const m = line.match(/^(\s*)click\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/i);
          if (!m) return line;
          return `${m[1]}click ${Math.round(parseFloat(m[2]) * sx)},${Math.round(parseFloat(m[3]) * sy)}`;
        })
        .join("\n");
    }

    // ---------- 录制时记录窗口大小（供重放时校验） ----------
    function recordViewport() {
      state.recordViewportSize = { w: window.innerWidth, h: window.innerHeight };
    }

    // ---------- 保存预设 ----------
    function savePreset() {
      if (!isTop) return;
      const nameInput = document.getElementById("ac-preset-name");
      const name = nameInput?.value.trim();
      if (!name) { alert("请输入预设名称"); return; }
      const seq = document.getElementById("ac-sequence")?.value.trim();
      if (!seq) { alert("序列为空"); return; }

      const presets = getPresets();
      const exist = presets.find((p) => p.name === name);
      const viewport = { w: window.innerWidth, h: window.innerHeight };
      if (exist) {
        if (!confirm(`覆盖 "${name}" ？`)) return;
        exist.sequence = seq;
        exist.viewport = viewport;
      } else {
        presets.push({ name, sequence: seq, viewport });
      }
      setPresets(presets);
      setCurrentPresetName(name);
      if (__acBus.loadPresetList) __acBus.loadPresetList();
      alert(`预设 "${name}" 已保存`);
      // 同步预设列表到弹窗
      if (__acBus.pushState) __acBus.pushState();
    }

    // ---------- 加载预设（含窗口缩放提示） ----------
    // ---------- 加载预设（async：窗口大小不匹配时等用户从弹层选处理方式） ----------
    async function loadPreset() {
      if (!isTop) return;
      const sel = document.getElementById("ac-preset-select");
      const name = sel?.value;
      if (!name) { alert("请选择预设"); return; }
      const presets = getPresets();
      const found = presets.find((p) => p.name === name);
      if (!found) { alert("预设不存在"); return; }

      let sequence = found.sequence;
      const vp = found.viewport;
      if (vp && vp.w && vp.h) {
        const curW = window.innerWidth, curH = window.innerHeight;
        if (curW !== vp.w || curH !== vp.h) {
          // 调 UI 模块提供的三按钮弹层，返回 'newWindow' / 'scale' / 'loadAsIs'
          let choice = "loadAsIs";
          if (__acBus.showResizeChoice) {
            choice = await __acBus.showResizeChoice({
              savedW: vp.w, savedH: vp.h, curW, curH,
            });
          } else {
            // UI 未挂载（极少见）：降级走 scale
            console.warn("[预设] 弹层未注册，降级为按比例缩放");
            choice = "scale";
          }
          if (choice === "scale") {
            sequence = scaleSequenceInText(sequence, vp.w, vp.h);
            console.log(`[预设] 按比例缩放坐标加载: ${vp.w}x${vp.h} -> ${curW}x${curH}`);
          } else if (choice === "newWindow") {
            // window.open 打开新窗口到目标尺寸（resizeTo 被拦截时的兑底）
            try {
              const features = `width=${vp.w},height=${vp.h},left=${Math.max(0, Math.round((screen.width - vp.w) / 2))},top=${Math.max(0, Math.round((screen.height - vp.h) / 2))}`;
              const w = window.open(location.href, "_blank", features);
              if (!w) {
                alert("浏览器拦截了弹窗，请允许后重试");
                return;
              }
              console.log(`[预设] 已打开新窗口 ${vp.w}x${vp.h}，请在新窗口中点加载`);
              // 不在原窗口加载：直接 return
              return;
            } catch (e) {
              console.warn("[预设] window.open 失败:", e);
              alert(`打开新窗口失败：${e.message}\n请手动调整窗口大小后重试加载。`);
              return;
            }
          } else {
            // choice === "loadAsIs"：原坐标直接加载，不做额外处理
            console.log(`[预设] 原样加载 ${curW}x${curH}（预设 ${vp.w}x${vp.h}）`);
          }
        }
      }

      const ta = document.getElementById("ac-sequence");
      const cb = document.getElementById("ac-use-seq");
      if (ta) ta.value = sequence;
      if (cb) { cb.checked = true; if (__acBus.toggleSeqUI) __acBus.toggleSeqUI(true); }
      setCurrentPresetName(name);
      if (__acBus.loadPresetList) __acBus.loadPresetList();
      if (__acBus.saveUI) __acBus.saveUI();
      // 同步序列 + 预设列表到独立窗口
      if (__acBus.pushState) __acBus.pushState();
    }

    // ---------- 刷新预设下拉（UI 模块挂载后调用） ----------
    function refreshPresetList() {
      if (!isTop) return;
      const sel = document.getElementById("ac-preset-select");
      if (!sel) return;
      const curVp = state.recordViewportSize || (typeof recordViewport === 'function' ? null : null);
      // 当前窗口：录过用录制的，没录用当前 window
      const nowW = window.innerWidth, nowH = window.innerHeight;
      const cw = curVp ? curVp.w : nowW, ch = curVp ? curVp.h : nowH;
      sel.innerHTML = '<option value="">-- 选择预设 --</option>';
      getPresets().forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.name;
        let label = p.name;
        if (p.viewport && p.viewport.w && p.viewport.h) {
          const same = (p.viewport.w === cw && p.viewport.h === ch);
          label += same ? ' - ' + p.viewport.w + 'x' + p.viewport.h
                        : ' ⚠ ' + p.viewport.w + 'x' + p.viewport.h;
        }
        opt.textContent = label;
        opt.dataset.viewport = p.viewport ? (p.viewport.w + 'x' + p.viewport.h) : '';
        sel.appendChild(opt);
      });
      const cur = getCurrentPresetName();
      if (cur && getPresets().some((p) => p.name === cur)) sel.value = cur;
      else sel.value = "";
      // 同步更新"当前窗口大小"提示
      const hint = document.getElementById("ac-preset-hint");
      if (hint) hint.textContent = "当前窗口大小: " + cw + "x" + ch + (curVp ? "" : " (未录制，以实时尺寸为准)");
    }

    // ---------- 导出预设 ----------
    function exportPresets() {
      const data = {
        version: 1,
        host: HOST_KEY,
        exportedAt: Date.now(),
        exportedAtISO: new Date().toISOString(),
        presets: getPresets(),
      };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const ts = new Date(data.exportedAt);
      const pad = n => String(n).padStart(2, '0');
      const stamp = ts.getFullYear() + pad(ts.getMonth()+1) + pad(ts.getDate());
      a.href = url;
      a.download = `autoclick-presets-${HOST_KEY.replace(/[^a-z0-9.-]/gi,'_')}-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 100);
      return getPresets().length;
    }

    // ---------- 导入预设 ----------
    // 策略：仅导入当前 host；重名逐项 confirm（覆盖/重命名/跳过）；解析失败整体回滚
    function importPresets(file) {
      const reader = new FileReader();
      reader.onerror = () => alert("❌ 读取文件失败");
      reader.onload = (e) => {
        let doc;
        try { doc = JSON.parse(e.target.result); }
        catch (err) { alert("❌ JSON 解析失败: " + err.message); return; }
        if (!doc || !Array.isArray(doc.presets)) { alert("❌ 文件格式无效：缺少 presets 数组"); return; }
        if (doc.host && doc.host !== HOST_KEY) {
          alert(`❌ 文件 host=${doc.host}，当前 host=${HOST_KEY}\n仅导入当前 host 的预设。`);
          return;
        }
        // 逐项校验
        const incoming = [];
        const errors = [];
        doc.presets.forEach((p, i) => {
          if (!p || typeof p.name !== 'string' || !p.name.trim()) errors.push(`第 ${i+1} 条：name 缺失`);
          else if (typeof p.sequence !== 'string') errors.push(`第 ${i+1} 条 (${p.name})：sequence 必须是字符串`);
          else if (p.viewport && (typeof p.viewport.w !== 'number' || typeof p.viewport.h !== 'number'))
            errors.push(`第 ${i+1} 条 (${p.name})：viewport.w/h 必须是数字`);
          else incoming.push(p);
        });
        if (errors.length) { alert("❌ 校验失败：\n" + errors.join("\n")); return; }
        // 逐项 confirm 重名
        const existing = getPresets();
        const final = existing.slice();
        const renamed = [];
        let overwritten = 0, renamedCount = 0, skipped = 0;
        incoming.forEach((p) => {
          const idx = final.findIndex(x => x.name === p.name);
          if (idx === -1) { final.push(p); return; }
          const choice = confirm(`预设 "${p.name}" 已存在：\n确定 = 覆盖；取消 = 跳过\n（取消后输入新名字可重命名）`);
          if (choice) { final[idx] = p; overwritten++; return; }
          const newName = prompt(`为 "${p.name}" 起一个新名字（留空取消导入）：`, p.name + '_2');
          if (newName === null || newName.trim() === '') { skipped++; return; }
          const clean = newName.trim();
          if (final.some(x => x.name === clean)) { alert(`"${clean}" 也存在，跳过该条`); skipped++; return; }
          final.push({ ...p, name: clean });
          renamedCount++;
        });
        setPresets(final);
        refreshPresetList();
        alert(`✅ 导入完成\n新增 ${incoming.length - overwritten - renamedCount - skipped} / 覆盖 ${overwritten} / 重命名 ${renamedCount} / 跳过 ${skipped}`);
      };
      reader.readAsText(file, 'utf-8');
    }

    return {
      getPresets, setPresets, getCurrentPresetName, setCurrentPresetName,
      scaleSequenceInText, recordViewport,
      savePreset, loadPreset, refreshPresetList, exportPresets, importPresets,
    };
  })();

  // ============================================================
  // Loop  ── 单点/序列循环控制（依赖 Clicker + Storage 配置）
  // ============================================================
  // 迁移原 §7 "循环控制"：把裸变量 isRunning/timerId/seqStopper → state.run.*
  const Loop = (() => {
    // ---------- 读配置 ----------
    function getConfig() {
      return {
        x:          GM_getValue(sk(Keys.X), 500),
        y:          GM_getValue(sk(Keys.Y), 300),
        interval:   GM_getValue(sk(Keys.INTERVAL), 1000),
        sequence:   GM_getValue(sk(Keys.SEQ_STR), "click 500,300\nwait 500\nclick 600,400"),
        useSequence:GM_getValue(sk(Keys.USE_SEQ), false),
        enabled:    GM_getValue(sk(Keys.ENABLED), false),
        runs:      GM_getValue(sk(Keys.RUNS), 0),
      };
    }

    // ---------- 启动循环 ----------
    // runs: 0/空=无限，>0=有限次数
    function start(runs) {
      stop();
      const cfg = getConfig();
      const finite = runs > 0 ? runs : 0; // 0=无限
      if (cfg.useSequence) {
        state.run.stopper = Clicker.executeSequence(cfg.sequence, finite || true);
      } else {
        // 有限次数：计数器方式；无限：setInterval
        if (finite > 0) {
          let left = finite;
          Clicker.clickAtTopCoords(cfg.x, cfg.y);
          state.run.timerId = setInterval(() => {
            left--;
            if (left <= 0 || state.run.cancelled) { clearInterval(state.run.timerId); state.run.timerId = null; state.run.active = false; return; }
            Clicker.clickAtTopCoords(cfg.x, cfg.y);
          }, cfg.interval);
          state.run.stopper = () => { if (state.run.timerId) { clearInterval(state.run.timerId); state.run.timerId = null; state.run.active = false; } };
        } else {
          Clicker.clickAtTopCoords(cfg.x, cfg.y);
          state.run.timerId = setInterval(() => {
            Clicker.clickAtTopCoords(cfg.x, cfg.y);
          }, cfg.interval);
          state.run.stopper = () => { if (state.run.timerId) { clearInterval(state.run.timerId); state.run.timerId = null; } };
        }
      }
      state.run.active = true;
      GM_setValue(sk(Keys.ENABLED), true);
      if (isTop && __acBus.updateUIStatus) __acBus.updateUIStatus();
      console.log(cfg.useSequence ? "[序列循环] 已启动" : `[单点循环] (${cfg.x},${cfg.y}) 间隔 ${cfg.interval}ms`);
      // 推一份完整快照（running=true + 当前 sequence）
      if (__acBus.pushState) __acBus.pushState();
    }

    // ---------- 停止循环 ----------
    function stop() {
      if (state.run.timerId) { clearInterval(state.run.timerId); state.run.timerId = null; }
      if (state.run.stopper) { state.run.stopper(); state.run.stopper = null; }
      state.run.active = false;
      GM_setValue(sk(Keys.ENABLED), false);
      if (isTop && __acBus.updateUIStatus) __acBus.updateUIStatus();
      // 顺手停录制（保留原行为：stopLoop 隐含 stopRecording）
      if (state.rec.active) Recorder.stop();
      console.log("[循环] 已停止");
      // 推一份完整快照（running=false）
      if (__acBus.pushState) __acBus.pushState();
    }

    function toggle() {
      if (state.run.active) stop(); else start();
    }

    return { getConfig, start, stop, toggle };
  })();

  // ============================================================
  // ----- Popout：独立窗口（写入 HTML + 双向 postMessage） -----
  // ============================================================
  // 依赖：state.ui.popupWin / Storage / Loop / Recorder
  const Popout = (() => {
    // 弹窗 HTML 模板（保持原版样式不变；id 全部带 'x' 前缀以示区别）
    const POPUP_HTML = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>点击器</title>
<style>body{background:#1a1a2e;color:#eee;font-family:monospace;padding:12px;}
#panel{max-width:400px;margin:auto;background:#1a1a2e;border:1px solid #00bcd4;border-radius:10px;padding:14px;}
input,select,textarea{background:#222;color:#fff;border:1px solid #444;padding:2px 6px;font-family:monospace;}
textarea{width:100%;background:#111;color:#0f0;padding:4px;}
button{border:none;border-radius:4px;padding:4px 12px;cursor:pointer;font-weight:bold;}
</style></head>
<body>
<div id="panel">
<div style="display:flex;justify-content:space-between;border-bottom:1px solid #333;padding-bottom:6px;">
<strong style="color:#00bcd4;">🎯 点击器</strong>
<span id="status" style="color:#ff0;">● 停止</span>
</div>
<div id="body">
<div><label>X: <input id="x" type="number" style="width:60px;"></label> <label>Y: <input id="y" type="number" style="width:60px;"></label></div>
<div><label>间隔(ms): <input id="interval" type="number" style="width:70px;" value="1000"></label> <label>执行(次): <input id="runs" type="number" style="width:70px;" placeholder="空=无限" value=""></label></div>
<div><label><input type="checkbox" id="useSeq"> 序列模式</label></div>
<div id="seqRow" style="display:none;"><textarea id="sequence" rows="4" style="width:100%;"></textarea></div>
<div><input id="presetName" placeholder="预设名"> <button id="savePreset" style="background:#4caf50;color:#fff;">保存</button></div>
<div><select id="presetSelect"></select> <button id="loadPreset" style="background:#2196f3;color:#fff;">加载</button> <button id="delPreset" style="background:#f44336;color:#fff;">删除</button> <button id="exportPreset" style="background:#9c27b0;color:#fff;">📤导出</button> <button id="importPreset" style="background:#ff9800;color:#fff;">📥导入</button><input type="file" id="importFile" accept="application/json,.json" style="display:none;"></div>
<div style="font-size:10px;color:#666;" id="popupPresetHint">窗口大小: -</div>
<div><button id="startBtn" style="background:#00c853;color:#fff;">▶ 启动</button> <button id="stopBtn" style="background:#d50000;color:#fff;">⏹ 停止</button> <button id="recordBtn" style="background:#d50000;color:#fff;">⏺ 录制</button> <button id="captureBtn" style="background:#2962ff;color:#fff;">🎯 取坐标</button></div>
<div><button id="closeBtn" style="background:#555;color:#fff;">× 关闭</button></div>
</div>
</div>
<script>
(function() {
    const $ = (id) => document.getElementById(id);
    const status = $('status'), recordBtn = $('recordBtn');
    const startBtn = $('startBtn'), stopBtn = $('stopBtn'), captureBtn = $('captureBtn');
    const closeBtn = $('closeBtn'), useSeqCb = $('useSeq'), seqRow = $('seqRow');
    const xInp = $('x'), yInp = $('y'), intervalInp = $('interval'), seqText = $('sequence'), runsInp = $('runs');
    const presetName = $('presetName'), savePresetBtn = $('savePreset');
    const presetSelect = $('presetSelect'), loadPresetBtn = $('loadPreset'), delPresetBtn = $('delPreset');

    function sendMsg(type, data) { if (window.opener && !window.opener.closed) window.opener.postMessage({ type, data }, '*'); }

    // 诊断：弹窗启动时输出 opener 状态 + 接收同步消息计数
    window.__popupDiag = { openerExists: !!window.opener, msgReceived: 0, msgSent: 0 };
    console.log('[弹出窗口] 启动诊断：opener =', window.opener, 'closed =', window.opener ? window.opener.closed : 'N/A');

    // ---------- 状态快照接收：唯一入口 applyState(s) ----------
    // 顶层任一状态变更 → pushState() → sync 消息 → 弹窗调本函数
    function applyState(s) {
        if (!s) return;
        // 1. 运行/录制/停止三态
        if (s.recording) { status.textContent = '● 录制中'; status.style.color = '#ff9800'; recordBtn.textContent = '⏹ 停止录制'; recordBtn.style.background = '#ff9800'; }
        else if (s.running) { status.textContent = '● 运行中'; status.style.color = '#00c853'; recordBtn.textContent = '⏺ 录制'; recordBtn.style.background = '#d50000'; }
        else { status.textContent = '● 停止'; status.style.color = '#ff0'; recordBtn.textContent = '⏺ 录制'; recordBtn.style.background = '#d50000'; }
        startBtn.disabled = !!s.running; stopBtn.disabled = !s.running;
        // 2. X/Y/interval
        if (typeof s.x === 'number') xInp.value = s.x;
        if (typeof s.y === 'number') yInp.value = s.y;
        if (typeof s.interval === 'number') intervalInp.value = s.interval;
        if (typeof s.runs === 'number' && s.runs > 0) runsInp.value = s.runs; else if (s.runs === 0) runsInp.value = '';
        // 3. 序列内容 + 序列模式勾选
        if (typeof s.sequence === 'string') seqText.value = s.sequence;
        if (typeof s.useSequence === 'boolean') {
            if (useSeqCb.checked !== s.useSequence) useSeqCb.checked = s.useSequence;
            toggleSeq(s.useSequence);
        }
        // 4. 预设列表与当前选中（标注 viewport，不一致加 ⚠）
        const cw = (s.viewport && s.viewport.w) || 0, ch = (s.viewport && s.viewport.h) || 0;
        if (Array.isArray(s.presets)) {
            presetSelect.innerHTML = '<option value="">-- 选择预设 --</option>';
            s.presets.forEach(p => {
                const opt = document.createElement('option');
                opt.value = p.name;
                let label = p.name;
                if (p.viewport && p.viewport.w && p.viewport.h) {
                    const same = cw && (p.viewport.w === cw && p.viewport.h === ch);
                    label += same ? ' - ' + p.viewport.w + 'x' + p.viewport.h
                                  : ' ⚠ ' + p.viewport.w + 'x' + p.viewport.h;
                }
                opt.textContent = label;
                presetSelect.appendChild(opt);
            });
            if (s.currentPreset) presetSelect.value = s.currentPreset;
        } else if (s.currentPreset) {
            presetSelect.value = s.currentPreset;
        }
        // 窗口大小提示
        const hint = document.getElementById('popupPresetHint');
        if (hint && cw) hint.textContent = '顶层窗口大小: ' + cw + 'x' + ch;
    }

    window.addEventListener('message', function(e) {
        const msg = e.data;
        if (!msg || !msg.type) return;
        window.__popupDiag.msgReceived++;
        // 展开对象详情（而不是折叠显示 "Object"）
        if (window.__popupDiag.msgReceived <= 5 || window.__popupDiag.msgReceived % 10 === 0) {
          console.log('[弹出窗口] 收消息 #' + window.__popupDiag.msgReceived + ' type=' + msg.type + ' sequence.len=' + (msg.sequence ? msg.sequence.length : 'NONE') + ' x=' + msg.x + ' y=' + msg.y + ' useSeq=' + msg.useSequence + ' running=' + msg.running + ' recording=' + msg.recording + ' presets.len=' + (Array.isArray(msg.presets) ? msg.presets.length : 'NONE'));
        }
        if (msg.type === 'sync') { try { applyState(msg); console.log('[弹出窗口] applyState 执行成功，seqText.value.len=' + seqText.value.length); } catch (e) { console.error('[弹出窗口] applyState 抛出', e); } }
    });

    function toggleSeq(show) { seqRow.style.display = show ? 'block' : 'none'; }
    useSeqCb.addEventListener('change', function() { toggleSeq(this.checked); sendMsg('saveConfig', getUIValues()); });

    function getUIValues() {
        return { x: parseInt(xInp.value)||0, y: parseInt(yInp.value)||0, interval: parseInt(intervalInp.value)||1000, useSequence: useSeqCb.checked, sequence: seqText.value, runs: parseInt(runsInp.value)||0 };
    }

    [xInp, yInp, intervalInp].forEach(el => el.addEventListener('change', () => sendMsg('saveConfig', getUIValues())));
    // textarea 单独用 input 事件（change 在 textarea 只在失焦时触发，体感严重不同步）
    seqText.addEventListener('input', () => sendMsg('saveConfig', getUIValues()));
    startBtn.addEventListener('click', () => sendMsg('start', { runs: parseInt(runsInp.value)||0 }));
    stopBtn.addEventListener('click', () => sendMsg('stop'));
    recordBtn.addEventListener('click', () => sendMsg('toggleRecording'));
    captureBtn.addEventListener('click', () => sendMsg('captureCoordinate'));
    closeBtn.addEventListener('click', () => window.close());

    savePresetBtn.addEventListener('click', function() {
        const name = presetName.value.trim();
        if (!name) { alert('请输入名称'); return; }
        const seq = seqText.value.trim();
        if (!seq) { alert('序列为空'); return; }
        sendMsg('savePreset', { name, sequence: seq });
    });
    loadPresetBtn.addEventListener('click', function() { const name = presetSelect.value; if (!name) { alert('请选择'); return; } sendMsg('loadPreset', name); });
    delPresetBtn.addEventListener('click', function() { const name = presetSelect.value; if (!name) { alert('请选择'); return; } if (confirm('删除 "' + name + '" ？')) sendMsg('deletePreset', name); });
    // 导出/导入（popup 直接走顶层 bus）
    const exportBtn = $('exportPreset'), importBtn = $('importPreset'), importFile = $('importFile');
    if (exportBtn) exportBtn.addEventListener('click', () => {
      if (window.opener && window.opener.__acBus && window.opener.__acBus.exportPresets) {
        const n = window.opener.__acBus.exportPresets();
        console.log('[弹窗] 导出预设', n, '条');
      } else {
        alert('顶层不可达，无法导出');
      }
    });
    if (importBtn && importFile) {
      importBtn.addEventListener('click', () => importFile.click());
      importFile.addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        if (window.opener && window.opener.__acBus && window.opener.__acBus.importPresets) {
          window.opener.__acBus.importPresets(f);
        } else {
          alert('顶层不可达，无法导入');
        }
        importFile.value = '';
      });
    }

    // 刚打开时主动问顶层要一份快照
    setTimeout(() => {
      console.log('[弹出窗口] 发送 requestSync: opener =', window.opener);
      window.__popupDiag.msgSent++;
      sendMsg('requestSync');
    }, 100);
    // 窗口尺寸变化 → 重新请求同步（顶层会带回最新 viewport，popup 选项标注自动更新）
    let _vpResizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(_vpResizeTimer);
      _vpResizeTimer = setTimeout(() => { sendMsg('requestSync'); }, 150);
    });
    window.addEventListener('beforeunload', () => sendMsg('popupClosed'));
    console.log('[弹出窗口] 已加载');
})();
</script>
</body></html>`;

    function open() {
      if (state.ui.popupWin && !state.ui.popupWin.closed) {
        state.ui.popupWin.focus();
        return;
      }
      // 弹窗前先保存 UI 配置（避免上层 UI 模块未挂载时丢失）
      if (__acBus.saveUI) __acBus.saveUI();

      const w = window.open("", "_blank", "width=420,height=620,resizable=yes,scrollbars=yes");
      if (!w) { alert("请允许弹出窗口"); return; }
      state.ui.popupWin = w;

      // 强制设置弹窗尺寸 + 居中（features 被忽略/拦截器干预时兜底）
      try {
        w.resizeTo(420, 620);
        const left = Math.round((screen.width - 420) / 2);
        const top  = Math.round((screen.height - 620) / 2);
        w.moveTo(left, top);
      } catch (e) { /* resizeTo 在某些浏览器可能被禁用 */ }

      const doc = w.document;
      doc.write(POPUP_HTML);
      doc.close();

      // HTML 写入后再 resize 一次（部分"自动调整窗口大小"的浏览器需要）
      try { w.resizeTo(420, 620); } catch (e) {}

      // 打开弹窗后隐藏主面板
      if (isTop) {
        const panel = document.getElementById(Ids.PANEL);
        if (panel) panel.style.display = "none";
      }
      // 轮询检测弹窗关闭
      const check = setInterval(() => {
        if (!state.ui.popupWin || state.ui.popupWin.closed) {
          clearInterval(check);
          state.ui.popupWin = null;
          if (isTop) {
            const panel = document.getElementById(Ids.PANEL);
            if (panel) panel.style.display = "";
          }
          console.log("[弹出窗口] 已关闭");
        }
      }, 500);
    }

    return { open };
  })();

  // ============================================================
  // ----- Bridge：postMessage 信任策略 + iframe↔top 路由 -----
  // ============================================================
  // 所有帧都注册；按 isTop 分流路由目标
  // 信任策略：
  //   e.source === window         : 自己发的
  //   e.source === window.parent  : 父窗口
  //   e.source === window.top     : 顶层
  //   同源 frame                  : URL origin 一致
  //   跨域 frame                  : 顶层不放行，iframe 内可放宽（恶意站拿不到 window 引用）
  //   例外：recordFromIframe / broadcastRecordingState 携带合法 sessionId 时顶层也放行
  //         （恶意跨域站猜不到 sessionId）
  const Bridge = (() => {
    // ---------- 信任校验 ----------
    function _isTrusted(e) {
      const data = e.data;
      try {
        if (e.source === window) return true;
        if (e.source === window.parent) return true;
        if (e.source === window.top) return true;
        // 独立弹窗（window.open 出来）：e.source 是 popupWin 句柄、e.origin 是 "null" 字符串
        if (state.ui.popupWin && e.source === state.ui.popupWin) return true;
        if (e.origin && new URL(e.origin).origin === location.origin) return true;
        // 跨域：iframe 内放行；顶层除两个携带合法 sessionId 的消息外不放行
        if (!isTop) return true;
        if (data && data.type === "recordFromIframe" && data.sessionId === SESSION_ID) return true;
        if (data && data.type === "broadcastRecordingState" && data.sessionId === SESSION_ID) return true;
        return false;
      } catch (err) {
        return !isTop;
      }
    }

    // ---------- 顶层：iframe 内 executeClick 的回放 ----------
    function _onExecuteClick(data, e) {
      // 在 iframe 内执行点击（顶层收到此消息会忽略——这是顶层→iframe 的指令）
      if (!isTop) {
        const el = document.elementFromPoint(data.x, data.y);
        if (el) {
          const opts = { bubbles: true, cancelable: true, clientX: data.x, clientY: data.y };
          el.dispatchEvent(new MouseEvent("mousedown", opts));
          el.dispatchEvent(new MouseEvent("mouseup", opts));
          el.dispatchEvent(new MouseEvent("click", opts));
          try { el.click(); } catch (err) {}
          console.log(`[iframe] 点击坐标 (${data.x}, ${data.y}) 元素 ${el.tagName}`);
        } else {
          console.warn("[iframe] 坐标无元素");
        }
      }
    }

    // ---------- iframe 端响应顶层广播的录制状态 ----------
    function _onBroadcastRecordingState(data) {
      if (isTop) return;
      // sessionId 不一致时，采纳顶层下发的 sessionId 作为本帧的有效标识（跨域 sessionStorage 隔离场景）
      if (data.sessionId && data.sessionId !== SESSION_ID) {
        window._acActiveSessionId = data.sessionId;
      }
      // 直接调 M2.Recorder 的 start/stop，避免重复实现 click 监听逻辑
      if (data.recording) Recorder.start();
      else Recorder.stop();
    }

    // ---------- 顶层收到子帧的跨域录制上报 ----------
    function _onRecordFromIframe(data, e) {
      if (!isTop) return;
      if (data.sessionId && data.sessionId !== SESSION_ID) return;
      let x = data.x, y = data.y;
      // isRelative=true 说明 iframe 端拿不到 frameElement，顶层反查修正
      try {
        if (data.isRelative && e.source && e.source !== window) {
          let targetFrameEl = null;
          for (let i = 0; i < window.frames.length; i++) {
            if (window.frames[i] === e.source) {
              targetFrameEl =
                document.getElementsByTagName("iframe")[i] ||
                window.frames[i].frameElement;
              break;
            }
          }
          if (targetFrameEl && targetFrameEl.getBoundingClientRect) {
            const rect = targetFrameEl.getBoundingClientRect();
            x = Math.round(rect.left + x);
            y = Math.round(rect.top + y);
          }
        }
      } catch (rectErr) {
        console.warn("[点击器] 反查 iframe 位置失败:", rectErr);
      }
      if (typeof x === "number" && typeof y === "number") {
        Recorder.handleRecordFromIframe(x, y);
      }
    }

    // ---------- 顶层收到 iframe 发来的录制完成序列 ----------
    function _onRecordingComplete(data) {
      if (!isTop) return;
      const ta = document.getElementById("ac-sequence");
      const cb = document.getElementById("ac-use-seq");
      if (ta) {
        ta.value = ta.value.trim() ? ta.value.trim() + "\n" + data.sequence : data.sequence;
      }
      if (cb) cb.checked = true;
      if (__acBus.saveUI) __acBus.saveUI();
      alert("已接收到 iframe 录制的序列");
    }

    // ---------- 顶层接收弹窗的配置写入 ----------
    function _onSaveConfig(data) {
      if (!isTop || !data || !data.data) return;
      const d = data.data;
      GM_setValue(sk(Keys.X), d.x);
      GM_setValue(sk(Keys.Y), d.y);
      GM_setValue(sk(Keys.INTERVAL), d.interval);
      GM_setValue(sk(Keys.USE_SEQ), d.useSequence);
      GM_setValue(sk(Keys.SEQ_STR), d.sequence);
      GM_setValue(sk(Keys.RUNS), d.runs || 0);
      // 同步主面板 DOM（弹窗改完主面板要可见）
      const xEl = document.getElementById("ac-x");
      if (xEl && typeof d.x === "number") xEl.value = d.x;
      const yEl = document.getElementById("ac-y");
      if (yEl && typeof d.y === "number") yEl.value = d.y;
      const iEl = document.getElementById("ac-interval");
      if (iEl && typeof d.interval === "number") iEl.value = d.interval;
      const seqEl = document.getElementById("ac-sequence");
      if (seqEl && typeof d.sequence === "string") seqEl.value = d.sequence;
      const useEl = document.getElementById("ac-use-seq");
      if (useEl && typeof d.useSequence === "boolean") {
        if (useEl.checked !== d.useSequence) useEl.checked = d.useSequence;
        if (__acBus.toggleSeqUI) __acBus.toggleSeqUI(d.useSequence);
      }
      // 不调 pushState：弹窗已知道自己刚发出去的值，回环会打断光标位置
    }

    // ---------- 顶层：start/stop/toggleRecording/captureCoordinate 转发 ----------
    function _onStart(data) { if (isTop) Loop.start(data?.runs || 0); }
    function _onStop()     { if (isTop) Loop.stop(); }
    function _onToggleRec(){ if (isTop) Recorder.toggle(); }
    function _onCapture()  { if (isTop) { const btn = document.getElementById("ac-capture"); if (btn) btn.click(); } }

    // ---------- 弹窗预设操作转发 ----------
    function _onSavePreset(data) {
      if (!isTop) return;
      const name = data?.data?.name, seq = data?.data?.sequence;
      if (!name || !seq) return;
      const nameInput = document.getElementById("ac-preset-name");
      const ta = document.getElementById("ac-sequence");
      if (nameInput) nameInput.value = name;
      if (ta) ta.value = seq;
      Storage.savePreset();
    }
    function _onLoadPreset(data) {
      if (!isTop) return;
      const name = data?.data;
      const sel = document.getElementById("ac-preset-select");
      if (sel && name) { sel.value = name; Storage.loadPreset(); }
    }
    function _onDeletePreset(data) {
      if (!isTop) return;
      const name = data?.data;
      if (!name) return;
      // 复用 Storage 预设删除逻辑
      const presets = Storage.getPresets().filter((p) => p.name !== name);
      Storage.setPresets(presets);
      if (Storage.getCurrentPresetName() === name) Storage.setCurrentPresetName("");
      if (__acBus.loadPresetList) __acBus.loadPresetList();
      // 同步预设列表到弹窗
      if (__acBus.pushState) __acBus.pushState();
      alert(`已删除 "${name}"`);
    }

    // ---------- 主入口：注册 message 监听 ----------
    function install() {
      // 实现 M0.bus.installMessageBridge 的占位
      bus.installMessageBridge = () => bus;
      window.addEventListener("message", function (e) {
        const data = e.data;
        if (!data || !data.type) return;
        if (!_isTrusted(e)) {
          console.warn("[点击器] 拒绝可疑 postMessage，type:", data.type, "origin:", e.origin, "source:", e.source === window ? "self" : (e.source === window.parent ? "parent" : (state.ui.popupWin && e.source === state.ui.popupWin ? "popupWin" : "OTHER")));
          return;
        }
        switch (data.type) {
          case "executeClick":              _onExecuteClick(data, e); break;
          case "broadcastRecordingState":   _onBroadcastRecordingState(data); break;
          case "recordFromIframe":          _onRecordFromIframe(data, e); break;
          case "recordingComplete":         _onRecordingComplete(data); break;
          case "saveConfig":                _onSaveConfig(data); break;
          case "start":                     _onStart(); break;
          case "stop":                      _onStop(); break;
          case "toggleRecording":           _onToggleRec(); break;
          case "captureCoordinate":         _onCapture(); break;
          case "savePreset":                _onSavePreset(data); break;
          case "loadPreset":                _onLoadPreset(data); break;
          case "deletePreset":              _onDeletePreset(data); break;
          case "popupClosed":               state.ui.popupWin = null; break;
          case "requestSync":               console.log('[点击器] 收到弹窗 requestSync；__acBus =', typeof __acBus, 'pushState =', typeof (__acBus && __acBus.pushState), 'global pushState =', typeof pushState); try { pushState(); } catch (e) { console.error('[点击器] pushState 抛出', e); } break;
        }
      });
      console.log("[M5] postMessage bridge 已安装");
    }

    return { install };
  })();

  // ============================================================
  // ----- UI：面板/气泡 DOM + 显隐 + 拖拽 + 事件绑定 -----
  // ============================================================
  // 仅顶层挂载；依赖：state.ui.* / Loop / Recorder / Storage / Popout
  const UI = (() => {
    // ---------- 面板 HTML ----------
    const PANEL_HTML = `<div style="background:#1a1a2e;color:#eee;padding:10px 14px;border-radius:10px;font-family:monospace;font-size:13px;min-width:300px;max-width:400px;box-shadow:0 0 20px rgba(0,200,255,0.2);border:1px solid #00bcd4;">
            <div data-ac-drag-handle style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #333;padding-bottom:6px;margin-bottom:8px;">
                <strong style="color:#00bcd4;">🎯 点击器</strong>
                <div style="display:flex;align-items:center;gap:6px;">
                    <span id="ac-status" style="color:#ff0;font-size:12px;">● 停止</span>
                    <button id="ac-popout-btn" style="background:transparent;color:#ffa500;border:1px solid #ffa500;border-radius:3px;cursor:pointer;font-size:14px;padding:0 6px;" title="弹出独立窗口">🪟</button>
                    <button id="ac-toggle-btn" style="background:transparent;color:#00bcd4;border:1px solid #00bcd4;border-radius:3px;cursor:pointer;font-size:16px;padding:0 6px;">▼</button>
                    <button id="ac-close-btn" style="background:transparent;color:#ff4444;border:1px solid #ff4444;border-radius:3px;cursor:pointer;font-size:16px;padding:0 6px;">✕</button>
                </div>
            </div>
            <div id="ac-body">
                <div style="margin-bottom:6px;">
                    <label>X: <input id="ac-x" type="number" style="width:60px;background:#222;color:#fff;border:1px solid #444;padding:2px 4px;"></label>
                    <label>Y: <input id="ac-y" type="number" style="width:60px;background:#222;color:#fff;border:1px solid #444;padding:2px 4px;"></label>
                </div>
                <div style="margin-bottom:6px;">
                    <label style="margin-left:8px;">间隔(ms): <input id="ac-interval" type="number" style="width:70px;background:#222;color:#fff;border:1px solid #444;padding:2px 4px;" value="1000"></label>
                    <label style="margin-left:8px;">执行(次): <input id="ac-runs" type="number" style="width:70px;background:#222;color:#fff;border:1px solid #444;padding:2px 4px;" placeholder="空=无限" value=""></label>
                </div>
                <div style="margin-bottom:4px;border-top:1px dashed #333;padding-top:6px;">
                    <label style="color:#00bcd4;"><input type="checkbox" id="ac-use-seq"> 序列模式</label>
                </div>
                <div id="ac-seq-row" style="display:none;margin-bottom:4px;">
                    <textarea id="ac-sequence" rows="4" style="width:100%;background:#111;color:#0f0;border:1px solid #444;border-radius:3px;padding:4px;font-size:12px;resize:vertical;font-family:monospace;"></textarea>
                    <div style="font-size:11px;color:#666;">每行: click x,y 或 wait ms</div>
                    <div style="margin-top:6px;">
                        <button id="ac-cmd-help-toggle" style="background:#37474f;color:#90caf9;border:1px solid #546e7a;padding:2px 8px;border-radius:3px;cursor:pointer;font-size:11px;">📖 指令语法</button>
                        <div id="ac-cmd-help" style="display:none;margin-top:6px;background:#1a1a2e;border:1px solid #546e7a;border-radius:4px;padding:10px;font-size:11px;color:#cfd8dc;line-height:1.7;max-height:320px;overflow-y:auto;">
                            <div style="color:#80cbc4;font-weight:bold;margin-bottom:6px;">━━━ 基础指令 ━━━</div>
                            <div><span style="color:#ffcc02;">click x,y</span> — 点击坐标，如 <span style="color:#a5d6a7;">click 500,300</span></div>
                            <div><span style="color:#ffcc02;">wait ms</span> — 等待毫秒，如 <span style="color:#a5d6a7;">wait 1000</span></div>
                            <div style="margin-top:8px;color:#80cbc4;font-weight:bold;">━━━ 流程控制 ━━━</div>
                            <div><span style="color:#ffcc02;">loop n</span> — 循环 n 次，<span style="color:#ffcc02;">end</span> 结束块</div>
                            <div style="padding-left:10px;color:#b0bec5;">例: <span style="color:#a5d6a7;">loop 3 / click 100,200 / wait 500 / end</span></div>
                            <div><span style="color:#ffcc02;">func name(a,b)</span> — 定义函数，<span style="color:#ffcc02;">end</span> 结束</div>
                            <div style="padding-left:10px;color:#b0bec5;">例: <span style="color:#a5d6a7;">func f1(a,ms) / loop 3 / click $a / wait $ms / end / end</span></div>
                            <div><span style="color:#ffcc02;">call name args</span> — 调用函数（优先）或预设</div>
                            <div style="padding-left:10px;color:#b0bec5;">例: <span style="color:#a5d6a7;">call f1 500,600 300</span></div>
                            <div style="margin-top:8px;color:#80cbc4;font-weight:bold;">━━━ 变量 ━━━</div>
                            <div><span style="color:#ffcc02;">set x expr</span> — 赋值，如 <span style="color:#a5d6a7;">set x 100</span>、<span style="color:#a5d6a7;">set y $x+50</span></div>
                            <div><span style="color:#ffcc02;">inc x [n]</span> — 变量自增（默认+1），如 <span style="color:#a5d6a7;">inc cnt</span></div>
                            <div><span style="color:#ffcc02;">dec x [n]</span> — 变量自减（默认-1），如 <span style="color:#a5d6a7;">dec cnt 2</span></div>
                            <div><span style="color:#ffcc02;">$varname</span> — 运行时读变量，任意指令 arg 中可用</div>
                            <div style="padding-left:10px;color:#b0bec5;">例: <span style="color:#a5d6a7;">set n 3 / loop $n / click 100,200 / inc n / end</span></div>
                            <div style="margin-top:8px;color:#80cbc4;font-weight:bold;">━━━ 示例 ━━━</div>
                            <div style="background:#0d1b2a;border-radius:3px;padding:6px 8px;color:#a5d6a7;font-family:monospace;white-space:pre;line-height:1.6;">set x 100
loop 3
  click $x,200
  wait 500
  inc x
end
call f1 300,400 200</div>
                            <div style="margin-top:4px;font-size:10px;color:#78909c;">* # 或 // 开头为注释行</div>
                        </div>
                    </div>
                </div>
                <div style="margin-top:6px;border-top:1px dashed #333;padding-top:6px;">
                    <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:4px;">
                        <input id="ac-preset-name" type="text" style="flex:1;background:#222;color:#fff;border:1px solid #444;padding:2px 6px;min-width:80px;" placeholder="预设名称">
                        <button id="ac-preset-save" style="background:#4caf50;color:#fff;border:none;padding:2px 10px;border-radius:3px;cursor:pointer;">💾 保存</button>
                    </div>
                    <div style="display:flex;gap:4px;flex-wrap:wrap;">
                        <select id="ac-preset-select" style="flex:1;background:#222;color:#fff;border:1px solid #444;padding:2px;min-width:80px;">
                            <option value="">-- 选择预设 --</option>
                        </select>
                        <button id="ac-preset-load" style="background:#2196f3;color:#fff;border:none;padding:2px 10px;border-radius:3px;cursor:pointer;">📂 加载</button>
                        <button id="ac-preset-delete" style="background:#f44336;color:#fff;border:none;padding:2px 10px;border-radius:3px;cursor:pointer;">🗑 删除</button>
                    </div>
                    <div style="margin-top:2px;font-size:10px;color:#888;" id="ac-preset-hint">当前窗口大小: -</div>
                    <div style="display:flex;gap:4px;flex-wrap:wrap;">
                        <button id="ac-preset-export" style="background:#9c27b0;color:#fff;border:none;padding:2px 10px;border-radius:3px;cursor:pointer;">📤 导出</button>
                        <button id="ac-preset-import" style="background:#ff9800;color:#fff;border:none;padding:2px 10px;border-radius:3px;cursor:pointer;">📥 导入</button>
                        <input type="file" id="ac-preset-file" accept="application/json,.json" style="display:none;">
                    </div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;border-top:1px solid #333;padding-top:8px;">
                    <button id="ac-start" style="background:#00c853;color:#fff;border:none;padding:4px 14px;border-radius:4px;cursor:pointer;font-weight:bold;">▶ 启动</button>
                    <button id="ac-stop" style="background:#d50000;color:#fff;border:none;padding:4px 14px;border-radius:4px;cursor:pointer;font-weight:bold;">⏹ 停止</button>
                    <button id="ac-record" style="background:#d50000;color:#fff;border:none;padding:4px 10px;border-radius:4px;cursor:pointer;font-weight:bold;">⏺ 录制</button>
                    <button id="ac-capture" style="background:#2962ff;color:#fff;border:none;padding:4px 8px;border-radius:4px;cursor:pointer;">🎯 取坐标</button>
                </div>
                <div style="font-size:11px;color:#555;margin-top:5px;">🌐 支持跨域 iframe 点击与控制</div>
            </div>
        </div>`;

    // ---------- 通用拖拽（可拖 + 边界裁剪 + 位置记忆 + click 抑制） ----------
    function attachDraggable(el, handle, storageKey) {
      handle.style.cursor = "move";
      const saved = GM_getValue(sk(storageKey), null);
      if (saved && typeof saved.left === "number" && typeof saved.top === "number") {
        el.style.left = saved.left + "px";
        el.style.top = saved.top + "px";
        el.style.right = "auto";
        el.style.bottom = "auto";
      } else {
        el.style.right = "20px";
        el.style.bottom = "20px";
        el.style.left = "auto";
        el.style.top = "auto";
      }
      function clampToViewport() {
        const rect = el.getBoundingClientRect();
        const margin = 4;
        let left = parseFloat(el.style.left) || rect.left;
        let top = parseFloat(el.style.top) || rect.top;
        const maxLeft = window.innerWidth - rect.width - margin;
        const maxTop = window.innerHeight - rect.height - margin;
        if (left < margin) left = margin;
        if (top < margin) top = margin;
        if (left > maxLeft) left = maxLeft;
        if (top > maxTop) top = maxTop;
        el.style.left = left + "px";
        el.style.top = top + "px";
        el.style.right = "auto";
        el.style.bottom = "auto";
      }
      setTimeout(clampToViewport, 0);
      window.addEventListener("resize", clampToViewport);

      let dragging = false, dragMoved = false;
      let startX = 0, startY = 0, startLeft = 0, startTop = 0;
      const DRAG_THRESHOLD = 6;

      handle.addEventListener("mousedown", function (e) {
        if (e.button !== 0) return;
        if (el.__acDragCooldownUntil && Date.now() < el.__acDragCooldownUntil) return;
        if (el.id === Ids.PANEL && e.target.closest("button, a, input, select, textarea, label")) return;
        dragging = true;
        dragMoved = false;
        startX = e.clientX; startY = e.clientY;
        const rect = el.getBoundingClientRect();
        if (el.style.left === "" || el.style.left === "auto") el.style.left = rect.left + "px";
        if (el.style.top === "" || el.style.top === "auto") el.style.top = rect.top + "px";
        el.style.right = "auto";
        el.style.bottom = "auto";
        startLeft = parseFloat(el.style.left);
        startTop = parseFloat(el.style.top);
        const oldTrans = el.style.transition;
        el.style.transition = "none";
        el.__acOldTransition = oldTrans;
        e.preventDefault();
      });

      function onMove(e) {
        if (!dragging) return;
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (!dragMoved && Math.hypot(dx, dy) > DRAG_THRESHOLD) dragMoved = true;
        if (!dragMoved) return;
        const rect = el.getBoundingClientRect();
        const maxLeft = window.innerWidth - rect.width - 4;
        const maxTop = window.innerHeight - rect.height - 4;
        let newLeft = startLeft + dx;
        let newTop = startTop + dy;
        if (newLeft < 4) newLeft = 4;
        if (newTop < 4) newTop = 4;
        if (newLeft > maxLeft) newLeft = maxLeft;
        if (newTop > maxTop) newTop = maxTop;
        el.style.left = newLeft + "px";
        el.style.top = newTop + "px";
      }
      function onUp() {
        if (!dragging) return;
        dragging = false;
        el.style.transition = el.__acOldTransition || "";
        if (dragMoved) {
          clampToViewport();
          try {
            GM_setValue(sk(storageKey), {
              left: parseFloat(el.style.left) || 0,
              top: parseFloat(el.style.top) || 0,
            });
          } catch (e) {}
          el.__acJustDragged = true;
          setTimeout(() => { el.__acJustDragged = false; }, 80);
          const stop = function (ev) { ev.stopPropagation(); ev.preventDefault(); };
          document.addEventListener("click", stop, true);
          setTimeout(() => document.removeEventListener("click", stop, true), 80);
        }
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    }

    // ---------- UI 状态：loadUI / saveUI / updateUIStatus / toggleSeqUI / applyCollapse ----------
    function saveUI() {
      if (!isTop) return;
      const x = document.getElementById("ac-x");
      const y = document.getElementById("ac-y");
      const interval = document.getElementById("ac-interval");
      const useSeq = document.getElementById("ac-use-seq");
      const seq = document.getElementById("ac-sequence");
      if (x) GM_setValue(sk(Keys.X), parseInt(x.value) || 0);
      if (y) GM_setValue(sk(Keys.Y), parseInt(y.value) || 0);
      if (interval) GM_setValue(sk(Keys.INTERVAL), parseInt(interval.value) || 1000);
      if (useSeq) GM_setValue(sk(Keys.USE_SEQ), useSeq.checked);
      if (seq) GM_setValue(sk(Keys.SEQ_STR), seq.value);
    }

    function loadUI() {
      if (!isTop) return;
      const cfg = Loop.getConfig();
      const x = document.getElementById("ac-x");
      const y = document.getElementById("ac-y");
      const interval = document.getElementById("ac-interval");
      const useSeq = document.getElementById("ac-use-seq");
      const seq = document.getElementById("ac-sequence");
      if (x) x.value = cfg.x;
      if (y) y.value = cfg.y;
      if (interval) interval.value = cfg.interval;
      if (useSeq) useSeq.checked = cfg.useSequence;
      if (seq) seq.value = cfg.sequence;
      toggleSeqUI(cfg.useSequence);
      updateUIStatus();
      if (cfg.enabled) setTimeout(() => Loop.start(), 500); // cfg 来自 sk 版本,天然隔离
    }

    function updateUIStatus() {
      if (!isTop) return;
      const status = document.getElementById("ac-status");
      const startBtn = document.getElementById("ac-start");
      const stopBtn = document.getElementById("ac-stop");
      if (!status) return;
      if (state.rec.active) {
        status.textContent = "● 录制中";
        status.style.color = "#ff9800";
        if (startBtn) startBtn.disabled = true;
        if (stopBtn) stopBtn.disabled = false;
        return;
      }
      status.textContent = state.run.active ? "● 运行中" : "● 停止";
      status.style.color = state.run.active ? "#00c853" : "#ff0";
      if (startBtn) startBtn.disabled = state.run.active;
      if (stopBtn) stopBtn.disabled = !state.run.active;
    }

    function toggleSeqUI(show) {
      if (!isTop) return;
      const row = document.getElementById("ac-seq-row");
      if (row) row.style.display = show ? "block" : "none";
    }

    function applyCollapse(collapsed) {
      if (!isTop) return;
      const body = document.getElementById("ac-body");
      const toggleBtn = document.getElementById("ac-toggle-btn");
      if (!body || !toggleBtn) return;
      if (collapsed) { body.style.display = "none"; toggleBtn.textContent = "▼"; }
      else            { body.style.display = "";     toggleBtn.textContent = "▲"; }
    }

    // ---------- 面板显隐 ----------
    function showPanel(panel) {
      if (state.ui.panelShown) return;
      state.ui.panelShown = true;
      panel.style.display = "";
      panel.__acDragCooldownUntil = Date.now() + 200;
      requestAnimationFrame(() => {
        panel.style.opacity = "1";
        panel.style.transform = "scale(1) translateY(0)";
        panel.style.pointerEvents = "auto";
      });
    }
    function hidePanel(panel) {
      if (!state.ui.panelShown) return;
      state.ui.panelShown = false;
      panel.style.opacity = "0";
      panel.style.transform = "scale(0.95) translateY(8px)";
      panel.style.pointerEvents = "none";
      setTimeout(() => { if (!state.ui.panelShown) panel.style.display = "none"; }, 220);
    }
    function togglePanel(panel) {
      state.ui.panelShown ? hidePanel(panel) : showPanel(panel);
    }

    // ---------- 加载预设：三按钮弹层（newWindow / scale / loadAsIs） ----------
    // 返回 Promise，resolve 'newWindow' | 'scale' | 'loadAsIs'
    function showResizeChoice({ savedW, savedH, curW, curH }) {
      return new Promise((resolve) => {
        // overlay
        const overlay = document.createElement("div");
        overlay.style.cssText =
          "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.55);z-index:99999999;display:flex;align-items:center;justify-content:center;font-family:monospace;";

        // 弹层主体
        const box = document.createElement("div");
        box.style.cssText =
          "background:#1a1a2e;color:#eee;border:1px solid #00bcd4;border-radius:10px;padding:18px 22px;min-width:360px;max-width:90vw;box-shadow:0 0 30px rgba(0,188,212,0.4);";

        // 标题
        const title = document.createElement("div");
        title.textContent = "⚠ 窗口尺寸不匹配";
        title.style.cssText = "color:#ffa500;font-size:15px;font-weight:bold;margin-bottom:10px;";

        // 说明
        const desc = document.createElement("div");
        desc.style.cssText = "font-size:12px;line-height:1.6;margin-bottom:14px;";
        desc.innerHTML =
          `预设保存于 <span style="color:#0f0;">${savedW}x${savedH}</span>，` +
          `当前窗口为 <span style="color:#ff5252;">${curW}x${curH}</span>。<br>` +
          `请选择加载方式：`;

        // 按钮容器
        const btns = document.createElement("div");
        btns.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;";

        const makeBtn = (text, bg, hoverBg) => {
          const b = document.createElement("button");
          b.textContent = text;
          b.style.cssText = `flex:1;min-width:90px;background:${bg};color:#fff;border:none;padding:8px 10px;border-radius:4px;cursor:pointer;font-weight:bold;font-size:12px;font-family:monospace;`;
          b.addEventListener("mouseenter", () => { b.style.background = hoverBg; });
          b.addEventListener("mouseleave", () => { b.style.background = bg; });
          return b;
        };

        const btnNewWin   = makeBtn("🔧 新窗口打开",  "#00c853", "#00e676");
        const btnScale    = makeBtn("📐 缩放坐标",   "#2962ff", "#3d6cff");
        const btnLoadAsIs = makeBtn("↩ 原样加载",    "#555",    "#777");

        const close = (val) => {
          if (overlay.parentNode) overlay.remove();
          document.removeEventListener("keydown", onKey);
          resolve(val);
        };
        btnNewWin.addEventListener("click",   () => close("newWindow"));
        btnScale.addEventListener("click",    () => close("scale"));
        btnLoadAsIs.addEventListener("click", () => close("loadAsIs"));
        // overlay 点击不关闭（必须显式选）

        // ESC = 原样加载；Enter = 新窗口（默认）
        const onKey = (e) => {
          if (e.key === "Escape")      { e.preventDefault(); close("loadAsIs"); }
          else if (e.key === "Enter")  { e.preventDefault(); close("newWindow"); }
        };
        document.addEventListener("keydown", onKey);

        btns.appendChild(btnNewWin);
        btns.appendChild(btnScale);
        btns.appendChild(btnLoadAsIs);
        box.appendChild(title);
        box.appendChild(desc);
        box.appendChild(btns);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        // 默认聚焦新窗口按钮
        setTimeout(() => btnNewWin.focus(), 0);
      });
    }

    // ---------- 取坐标（全屏遮罩） ----------
    function startCapture(xInput, yInput) {
      if (state.rec.active) { alert("请先停止录制"); return; }

      const overlay = document.createElement("div");
      overlay.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.1);z-index:99999998;pointer-events:auto;cursor:crosshair;";
      document.body.appendChild(overlay);

      const msg = document.createElement("div");
      msg.textContent = "移动鼠标到目标位置，按 空格键 或 点击 确认坐标（ESC取消）";
      msg.style.cssText = "position:fixed;top:20px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,0.85);color:#0f0;font-size:18px;padding:10px 20px;border-radius:8px;z-index:99999999;pointer-events:none;font-family:sans-serif;";
      document.body.appendChild(msg);

      const label = document.createElement("div");
      label.style.cssText = "position:fixed;background:#000;color:#0f0;font-family:monospace;font-size:18px;padding:4px 12px;border-radius:4px;z-index:99999999;pointer-events:none;border:2px solid #0f0;display:none;box-shadow:0 0 10px rgba(0,255,0,0.5);";
      document.body.appendChild(label);

      let currentX = 0, currentY = 0;
      let capturing = true;

      function onMove(e) {
        currentX = e.clientX; currentY = e.clientY;
        label.style.display = "block";
        label.textContent = `🎯 ${Math.round(currentX)}, ${Math.round(currentY)}`;
        label.style.left = currentX + 15 + "px";
        label.style.top = currentY + 15 + "px";
      }
      overlay.addEventListener("mousemove", onMove);

      function finishCapture() {
        if (!capturing) return;
        if (currentX === 0 && currentY === 0) { alert("请移动鼠标到目标位置再确认"); return; }
        xInput.value = Math.round(currentX);
        yInput.value = Math.round(currentY);
        saveUI();
        cleanup();
        const innerPanel = document.getElementById(Ids.PANEL)?.firstElementChild;
        if (innerPanel) {
          const oldBorder = innerPanel.style.border;
          innerPanel.style.border = "2px solid #0f0";
          setTimeout(() => { innerPanel.style.border = oldBorder; }, 400);
        }
        // 推一份完整快照（弹窗取坐标后需要看到 x/y/interval 同步）
        if (__acBus.pushState) __acBus.pushState();
        console.log(`✅ 确认坐标 (${currentX},${currentY})`);
      }
      function cancelCapture() { if (!capturing) return; cleanup(); console.log("[取坐标] 已取消"); }
      function cleanup() {
        capturing = false;
        if (overlay.parentNode) overlay.remove();
        if (msg.parentNode) msg.remove();
        if (label.parentNode) label.remove();
        document.removeEventListener("keydown", onKey);
      }
      function onKey(e) {
        if (e.key === " " || e.key === "Space") { e.preventDefault(); e.stopPropagation(); finishCapture(); }
        else if (e.key === "Escape") { e.preventDefault(); cancelCapture(); }
      }
      document.addEventListener("keydown", onKey);
      overlay.addEventListener("click", function (e) {
        if (!capturing) return;
        if (currentX === 0 && currentY === 0) { currentX = e.clientX; currentY = e.clientY; }
        finishCapture();
      });
      setTimeout(() => { if (capturing) { cleanup(); alert("取坐标超时，请重试"); } }, 60000);
    }

    // ---------- 主入口：挂载面板 + 气泡 + 绑定事件 ----------
    function mount() {
      if (!isTop) return;
      const old = document.getElementById(Ids.PANEL);
      if (old) old.remove();

      const panel = document.createElement("div");
      panel.id = Ids.PANEL;
      panel.innerHTML = PANEL_HTML;
      panel.style.cssText =
        "position:fixed;z-index:9999999;top:auto;left:auto;right:auto;bottom:auto;height:auto;width:380px;max-width:420px;box-sizing:border-box;contain:layout;cursor:default;user-select:none;opacity:0;transform:scale(0.95) translateY(8px);transform-origin:bottom right;transition:transform .2s ease, opacity .2s ease;pointer-events:none;display:none;";
      document.body.appendChild(panel);

      const bubble = document.createElement("div");
      bubble.id = Ids.BUBBLE;
      bubble.textContent = "●";
      bubble.title = "点击器 · 点击展开/隐藏面板";
      bubble.style.cssText =
        "position:fixed;width:48px;height:48px;border-radius:50%;background:#00bcd4;color:#fff;display:flex;align-items:center;justify-content:center;font-size:24px;cursor:move;user-select:none;z-index:9999999;box-shadow:0 2px 12px rgba(0,188,212,0.5);border:2px solid rgba(255,255,255,0.3);line-height:1;";
      document.body.appendChild(bubble);
      try {
        if (GM_getValue(sk(Keys.BUBBLE_HID), false)) bubble.style.display = "none";
      } catch (e) {}
      state.ui.bubbleHidden = bubble.style.display === "none";

      const panelHandle = panel.querySelector("[data-ac-drag-handle]");
      if (panelHandle) attachDraggable(panel, panelHandle, Keys.PANEL_POS);
      attachDraggable(bubble, bubble, "ac_bubble_pos");

      bubble.addEventListener("click", function (e) {
        if (bubble.__acJustDragged) { bubble.__acJustDragged = false; return; }
        e.stopPropagation();
        togglePanel(panel);
      });

      const xInput = document.getElementById("ac-x");
      const yInput = document.getElementById("ac-y");
      const intervalInput = document.getElementById("ac-interval");
      const runsInput = document.getElementById("ac-runs");
      const useSeqCb = document.getElementById("ac-use-seq");
      const seqTextarea = document.getElementById("ac-sequence");
      const startBtn = document.getElementById("ac-start");
      const stopBtn = document.getElementById("ac-stop");
      const recordBtn = document.getElementById("ac-record");
      const captureBtn = document.getElementById("ac-capture");
      const toggleBtn = document.getElementById("ac-toggle-btn");
      const closeBtn = document.getElementById("ac-close-btn");
      const popoutBtn = document.getElementById("ac-popout-btn");
      const presetNameInput = document.getElementById("ac-preset-name");
      const presetSaveBtn = document.getElementById("ac-preset-save");
      const presetSelect = document.getElementById("ac-preset-select");
      const presetLoadBtn = document.getElementById("ac-preset-load");
      const presetDeleteBtn = document.getElementById("ac-preset-delete");

      // 折叠
      let collapsed = GM_getValue(sk(Keys.PANEL_COLL), false);
      function applyCollapseLocal() { applyCollapse(collapsed); }
      toggleBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        collapsed = !collapsed;
        GM_setValue(sk(Keys.PANEL_COLL), collapsed);
        applyCollapseLocal();
      });
      applyCollapseLocal();

      closeBtn.addEventListener("click", function (e) { e.stopPropagation(); hidePanel(panel); });
      popoutBtn.addEventListener("click", function (e) { e.stopPropagation(); Popout.open(); });

      useSeqCb.addEventListener("change", function () { toggleSeqUI(this.checked); saveUI(); });
      [xInput, yInput, intervalInput, seqTextarea].forEach((el) => {
        el.addEventListener("change", saveUI);
        if (el.tagName === "INPUT") el.addEventListener("input", saveUI);
      });

      startBtn.addEventListener("click", function () { saveUI(); const runs = parseInt(runsInput.value)||0; Loop.start(runs); });
      stopBtn.addEventListener("click", () => Loop.stop());
      recordBtn.addEventListener("click", () => Recorder.toggle());
      captureBtn.addEventListener("click", () => startCapture(xInput, yInput));
      // 指令语法帮助面板折叠
      const helpToggle = document.getElementById("ac-cmd-help-toggle");
      const helpPanel = document.getElementById("ac-cmd-help");
      if (helpToggle && helpPanel) {
        helpToggle.addEventListener("click", () => {
          const show = helpPanel.style.display === "none";
          helpPanel.style.display = show ? "block" : "none";
          helpToggle.textContent = show ? "📕 收起" : "📖 指令语法";
        });
      }

      // 预设
      presetSaveBtn.addEventListener("click", () => Storage.savePreset());
      presetLoadBtn.addEventListener("click", () => Storage.loadPreset());
      // 导出/导入
      const exportBtn = document.getElementById("ac-preset-export");
      const importBtn = document.getElementById("ac-preset-import");
      const importFile = document.getElementById("ac-preset-file");
      if (exportBtn) exportBtn.addEventListener("click", () => {
        const n = Storage.exportPresets();
        console.log("[预设] 导出", n, "条");
      });
      if (importBtn && importFile) {
        importBtn.addEventListener("click", () => importFile.click());
        importFile.addEventListener("change", (e) => {
          const f = e.target.files && e.target.files[0];
          if (!f) return;
          Storage.importPresets(f);
          importFile.value = ""; // 同名文件可重复导入
        });
      }
      presetDeleteBtn.addEventListener("click", () => {
        const sel = document.getElementById("ac-preset-select");
        const name = sel?.value;
        if (!name) { alert("请选择预设"); return; }
        if (!confirm(`删除 "${name}" ？`)) return;
        const presets = Storage.getPresets().filter((p) => p.name !== name);
        Storage.setPresets(presets);
        if (Storage.getCurrentPresetName() === name) Storage.setCurrentPresetName("");
        Storage.refreshPresetList();
        // 同步预设列表到弹窗
        if (__acBus.pushState) __acBus.pushState();
        alert(`已删除 "${name}"`);
      });
      presetSelect.addEventListener("change", function () { presetNameInput.value = this.value; });

      // 窗口尺寸变化 → 重渲选项（标注 ⚠/同步）+ 同步给 popup
      let _vpResizeTimer = null;
      window.addEventListener("resize", function () {
        clearTimeout(_vpResizeTimer);
        _vpResizeTimer = setTimeout(() => {
          Storage.refreshPresetList();
          if (__acBus.pushState) __acBus.pushState();
        }, 120); // 防抖：连续 resize 不爆刷
      });

      // 软调用入口（给 Clicker/Recorder/Storage 等非 UI 模块无 UI 时容错调用）
      window.__acBus = {
        updateUIStatus,
        toggleSeqUI,
        saveUI,
        loadPresetList: () => Storage.refreshPresetList(),
        showResizeChoice,  // Storage.loadPreset 窗口大小不匹配时调
        // 保留第一区 pushState 引用（UI.mount 会覆盖 window.__acBus，必须带上）
        pushState:        __acBus.pushState,
        getPresets:       () => Storage.getPresets(), // Clicker.call 指令用：返回 [{name, sequence, viewport, ...}]
        exportPresets:    () => Storage.exportPresets(), // 弹窗触发导出
        importPresets:    (file) => Storage.importPresets(file), // 弹窗触发导入
      };

      // 首次加载
      loadUI();
      Storage.refreshPresetList();
      console.log("[M6] 顶层 UI 已挂载");
    }

    return { mount };
  })();

  // ============================================================
  // ----- Entry：顶层/iframe 分流 + GM 菜单 + main() -----
  // ============================================================
  const Entry = (() => {
    function registerMenu() {
      if (!isTop) return;
      GM_registerMenuCommand("▶ 启动循环", () => Loop.start());
      GM_registerMenuCommand("⏹ 停止循环", () => Loop.stop());
      GM_registerMenuCommand("⏺ 开始/停止录制", () => Recorder.toggle());
      GM_registerMenuCommand("👁 显示/隐藏悬浮球", function () {
        const b = document.getElementById(Ids.BUBBLE);
        if (!b) return;
        const hidden = b.style.display === "none";
        b.style.display = hidden ? "flex" : "none";
        state.ui.bubbleHidden = !hidden;
        try { GM_setValue(sk(Keys.BUBBLE_HID), !hidden); } catch (e) {}
      });
      GM_registerMenuCommand("🪟 弹出独立窗口", () => Popout.open());
      GM_registerMenuCommand("ℹ 状态", function () {
        const bubble = document.getElementById(Ids.BUBBLE);
        const panel = document.getElementById(Ids.PANEL);
        const bubbleHidden = bubble ? bubble.style.display === "none" : true;
        const panelHidden = !panel || panel.style.display === "none";
        alert(
          `状态 (tab ${SESSION_ID.slice(-6)}):\n悬浮球: ${bubbleHidden ? "隐藏" : "显示"}\n面板: ${panelHidden ? "隐藏" : "显示"}\n运行: ${state.run.active}\n录制: ${state.rec.active}\n弹出窗: ${state.ui.popupWin && !state.ui.popupWin.closed ? "已开" : "未开"}`,
        );
      });
    }

    function main() {
      // 所有帧：先装 Bridge（信任校验 + 路由）
      Bridge.install();
      if (isTop) {
        UI.mount();          // 顶层：挂面板/气泡
        Storage.refreshPresetList();
        Entry.registerMenu();
      } else {
        // iframe：仅注册监听，UI 由顶层 postMessage 触发
        console.log("[点击器] 在 iframe 中运行，等待指令");
        GM_registerMenuCommand("🎬 当前帧录制", function () {
          try { window.parent.postMessage({ type: "toggleRecording" }, "*"); } catch (e) {}
        });
      }
      console.log("[点击器] 脚本初始化完成");
    }

    return { main, registerMenu };
  })();

  // 启动
  Entry.main();

})();