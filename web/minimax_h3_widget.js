import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

/**
 * MiniMax H3 Prompt Optimizer - 一体化素材+提示词 Widget
 * 支持空状态简化、拖拽排序、删除修复
 */

console.log("[MiniMax H3] Loading integrated widget...");

const TARGET_NODES = ["LP-MiniMaxH3PromptOptimizer", "LP-MiniMaxH3Studio", "LP-MiniMaxH3StudioPlus"];
const DATA_WIDGET = "h3_materials";
const DOM_WIDGET_NAME = "h3_materials_view";
const MODE_WIDGET = "mode";

const MODE_ASSET_RULES = {
    "T2VA": { image: 0, audio: 0, video: 0, label: "文生视频" },
    "I2VA": { image: 1, audio: 0, video: 0, label: "首帧生成" },
    "FL2VA": { image: 2, audio: 0, video: 0, label: "首尾帧生成" },
    "L2VA": { image: 1, audio: 0, video: 0, label: "尾帧生成" },
    // 对齐官方 MiniMaxH3ReferenceToVideo：ref_image ≤9 / ref_video ≤3 / ref_audio ≤3
    "Ref2VA": { image: 9, audio: 3, video: 3, label: "全能参考" },
};

// 统一素材卡尺寸（图片/音频/视频一致），不足部分黑底补齐
const CARD = 140;
const CARD_GAP = 8;
const GRID_COLS = 5;
// 节点默认宽度 = 5 卡 + 间隙 + 内边距（超出 5 个素材才换行）
const NODE_DEFAULT_W = GRID_COLS * CARD + (GRID_COLS - 1) * CARD_GAP + 88;
// 节点高度策略：内容全展开、节点自动增高，永不滚动、永不溢出
// 高度 = 上方控件区(由 last_y 决定，与节点高度无关) + 内容自然高度，单向计算无反馈循环
const NODE_DEFAULT_H = 440; // 空状态默认高度（兜底最小值）
// 资料库 DOM widget 高度下限（autoSizeNode 的 need 计算与 attachWidget 的 getMinHeight 必须一致，
// 否则 min 强制高度 > 节点分配高度时素材库会刺出节点底边）
// 不能设太大：LiteGraph 会用 DOM widget 的 minHeight 撑高节点（legacy _arrangeWidgets），
// 下限过大会让用户拖不动高度（拖小后立刻被撑回去）
const LIB_MIN_EXPANDED = 120;
const LIB_MIN_COLLAPSED = 46;
// 异常膨胀保护：仅当节点高度远超内容高度时一次性修正（正常拖拽绝不回弹）
const HEAL_EXTRA_H = 3000;

function extractModeKey(modeText) {
    if (!modeText) return "T2VA";
    if (modeText.includes("T2VA") || modeText.includes("纯文本") || modeText.includes("文生")) return "T2VA";
    if (modeText.includes("I2VA") || modeText.includes("首帧")) return "I2VA";
    if (modeText.includes("FL2VA") || modeText.includes("首尾帧")) return "FL2VA";
    if (modeText.includes("L2VA") || modeText.includes("尾帧")) return "L2VA";
    if (modeText.includes("Ref2VA") || modeText.includes("全能") || modeText.includes("多参")) return "Ref2VA";
    return "T2VA";
}

function el(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

function getThumbUrl(filename, subfolder = "") {
    let url = `/view?filename=${encodeURI(filename)}`;
    if (subfolder) url += `&subfolder=${encodeURI(subfolder)}`;
    url += `&type=input&t=${Date.now()}`;
    return api.apiURL(url);
}

async function uploadFile(file) {
    const formData = new FormData();
    formData.append("image", file);
    formData.append("type", "input");
    formData.append("overwrite", "true");
    const resp = await api.fetchApi("/upload/image", { method: "POST", body: formData });
    if (!resp.ok) throw new Error(`上传失败: ${resp.status}`);
    return await resp.json();
}

// 媒体文件（音频/视频）的 /view 访问 URL
function getMediaUrl(filename, subfolder = "") {
    let url = `/view?filename=${encodeURI(filename)}`;
    if (subfolder) url += `&subfolder=${encodeURI(subfolder)}`;
    url += `&type=input&t=${Date.now()}`;
    return api.apiURL(url);
}

function formatDur(sec) {
    if (!sec || !isFinite(sec) || sec <= 0) return "";
    const s = Math.round(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// 读取音频时长（mm:ss），失败返回空串
function fetchAudioDuration(url) {
    return new Promise((resolve) => {
        const a = new Audio();
        a.preload = "metadata";
        a.onloadedmetadata = () => resolve(formatDur(a.duration));
        a.onerror = () => resolve("");
        a.src = url;
    });
}

// ============ 音频试听：全局单例播放 ============
let _playing = null; // {audio, btn, prog}

function stopPlayback() {
    if (!_playing) return;
    try { _playing.audio.pause(); } catch {}
    _playing.btn.textContent = "▶";
    _playing.prog.style.width = "0";
    _playing = null;
}

// 生成唯一 ID（持久化 id：写入 JSON 存档，跨加载稳定；_uid 仅作进程内快速定位）
let _uid = 0;
function uid() { return ++_uid; }
// 素材稳定 ID：优先复用存档里的持久 id，缺失时生成一个（旧存档迁移）
function assetId() {
    try {
        if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
    } catch {}
    return "a" + Date.now().toString(36) + "_" + (++_uid).toString(36);
}

// 状态管理
function defaultState() {
    return { images: [], audios: [], videos: [], prompt: "", roles: "", libCollapsed: false };
}

function parseState(value) {
    if (!value) return defaultState();
    try {
        const data = typeof value === "string" ? JSON.parse(value) : (value || {});
        // 给每个素材确保有持久 id（旧存档没有则补发）+ 进程内 _uid（用于删除和排序时定位）
        const withId = (arr) => (arr || []).map((item) => ({
            ...item,
            id: item.id || item._id || assetId(),
            _uid: uid(),
        }));
        return {
            images: withId(data.images),
            audios: withId(data.audios),
            videos: withId(data.videos),
            prompt: typeof data.prompt === "string" ? data.prompt : "",
            roles: typeof data.roles === "string" ? data.roles : "",
            libCollapsed: !!data.libCollapsed,
        };
    } catch { return defaultState(); }
}

function serializeState(state) {
    // 序列化时保留持久 id（供引用绑定），丢弃 _uid/_localUrl/_dur 等内部字段
    const clean = (arr) => (arr || []).map(({ id, filename, subfolder }) => ({ id, filename, subfolder }));
    return JSON.stringify({
        images: clean(state.images),
        audios: clean(state.audios),
        videos: clean(state.videos),
        prompt: state.prompt,
        roles: state.roles,
        libCollapsed: !!state.libCollapsed,
    });
}

function setDataWidget(node, state) {
    const w = node.widgets?.find(item => item.name === DATA_WIDGET);
    if (!w) return;
    w.value = serializeState(state);
    w.callback?.(w.value);
    node.graph?.setDirtyCanvas?.(true, true);
}

function getAssetRules(node) {
    const modeWidget = node.widgets?.find(w => w.name === MODE_WIDGET);
    const modeKey = extractModeKey(modeWidget?.value || "");
    return MODE_ASSET_RULES[modeKey] || MODE_ASSET_RULES["T2VA"];
}

// ============================================================
// 可视化引用编辑器（chips）：contenteditable 富文本
// 底层存储仍是纯文本 @图[id]（后端兼容），显示层把 @图[id] 渲染成胶囊 chip
// ============================================================
const CHIP_MENTION_RE = /@(?:图|图片|pic|picture|img|image|音频|音|audio|sound|视频|视|video|vid)\s*\[([^\]\s]+)\]/gi;

// 由引用文本 @图[id] 反查素材（type + item），找不到返回 null（悬空引用）
function resolveChipAsset(state, tagText) {
    const m = tagText.match(/^@(图|图片|pic|picture|img|image|音频|音|audio|sound|视频|视|video|vid)\s*\[([^\]\s]+)\]$/i);
    if (!m) return null;
    const raw = m[1].toLowerCase();
    let type = "image";
    if (/音|audio|sound/.test(raw)) type = "audio";
    else if (/视|video|vid/.test(raw)) type = "video";
    const id = m[2];
    const arr = type === "image" ? state.images : type === "audio" ? state.audios : state.videos;
    const idx = arr.findIndex((it) => it.id === id);
    if (idx < 0) return null;
    return { type, item: arr[idx], index: idx + 1 };
}

function chipTypeMeta(type) {
    if (type === "image") return { label: "图", emoji: "🖼", color: "#6a8aba" };
    if (type === "audio") return { label: "音频", emoji: "🎵", color: "#e9a45e" };
    return { label: "视频", emoji: "🎬", color: "#7cc" };
}

// 把含 @图[id] 的纯文本渲染进 contenteditable：普通文本为文本节点，引用为 chip 元素
function renderRichMentions(editorEl, state, rawText) {
    editorEl.innerHTML = "";
    if (!rawText) return;

    // 用占位符切分，避免 HTML 注入；引用替换为带 data 的 span
    const parts = [];
    let last = 0;
    CHIP_MENTION_RE.lastIndex = 0;
    let m;
    while ((m = CHIP_MENTION_RE.exec(rawText)) !== null) {
        if (m.index > last) parts.push({ text: rawText.slice(last, m.index) });
        parts.push({ chip: m[0], type: null, item: null, index: null });
        last = m.index + m[0].length;
    }
    if (last < rawText.length) parts.push({ text: rawText.slice(last) });

    const frag = document.createDocumentFragment();
    for (const p of parts) {
        if (p.text !== undefined) {
            if (p.text) frag.appendChild(document.createTextNode(p.text));
        } else {
            const asset = resolveChipAsset(state, p.chip);
            const chipEl = buildChipEl(p.chip, asset);
            chipEl._h3Editor = editorEl._h3Editor;   // 删除按钮回调
            frag.appendChild(chipEl);
        }
    }
    editorEl.appendChild(frag);
}

function buildChipEl(chipText, asset) {
    const el = document.createElement("span");
    el.className = "h3-mention-chip";
    el.contentEditable = "false";          // chip 整体不可编辑（防止光标进入内部）
    el.dataset.mention = chipText;          // 存储原始 @图[id] 文本
    if (asset) {
        el.dataset.assetType = asset.type;
        el.dataset.assetId = asset.item.id;
    }
    el.setAttribute("draggable", "false");

    const meta = chipTypeMeta(asset ? asset.type : "image");
    const label = asset ? `${meta.label}${asset.index}` : chipText;

    // 悬空引用（素材已删）显示为红色失效态
    const dead = !asset;
    const borderC = dead ? "#e74c3c" : meta.color;

    el.style.cssText = `
        display:inline-flex; align-items:center; gap:4px;
        padding:1px 6px 1px 4px; margin:0 2px;
        border-radius:99px; border:1px solid ${borderC};
        background:${dead ? "rgba(231,76,60,0.15)" : "rgba(106,138,186,0.15)"};
        color:${dead ? "#ff8a80" : "#dce9ed"};
        font-size:12px; line-height:1.5; vertical-align:middle;
        white-space:nowrap; cursor:default; user-select:none;
    `;
    el.title = asset ? `${asset.item.filename}` : "引用已失效（素材已删除）";

    if (asset && asset.type === "image") {
        const img = document.createElement("img");
        img.src = asset.item._localUrl || getThumbUrl(asset.item.filename, asset.item.subfolder || "");
        img.style.cssText = "width:16px;height:16px;border-radius:3px;object-fit:cover;flex:0 0 auto;";
        img.onerror = () => { img.style.display = "none"; };
        el.appendChild(img);
    } else {
        const ico = document.createElement("span");
        ico.textContent = meta.emoji;
        ico.style.cssText = "font-size:12px;flex:0 0 auto;";
        el.appendChild(ico);
    }
    const txt = document.createElement("span");
    txt.textContent = label;
    el.appendChild(txt);

    // 删除引用（点 ×）：只删 chip，不删素材
    const x = document.createElement("span");
    x.textContent = "×";
    x.style.cssText = "font-size:13px;margin-left:2px;color:inherit;opacity:0.7;cursor:pointer;";
    x.title = "移除该引用";
    x.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    x.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        el.remove();
        el._h3Editor?.onChange?.();
    });
    el.appendChild(x);

    return el;
}

// 从 contenteditable 回读纯文本：chip 还原为 @图[id]，文本节点直接拼接
function readRichMentions(editorEl) {
    let out = "";
    const walk = (node) => {
        for (const child of node.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
                out += child.textContent;
            } else if (child.nodeType === Node.ELEMENT_NODE) {
                if (child.classList?.contains("h3-mention-chip")) {
                    out += child.dataset.mention || child.textContent || "";
                } else {
                    walk(child);
                }
            }
        }
    };
    walk(editorEl);
    return out;
}

// 在光标处插入一个 chip（供素材卡点击 / @补全 使用）
function insertChipAtCursor(editorEl, chipText, asset) {
    editorEl.focus();
    const sel = window.getSelection();
    let range;
    if (sel && sel.rangeCount > 0 && editorEl.contains(sel.anchorNode)) {
        range = sel.getRangeAt(0);
        range.collapse(false);
    } else {
        range = document.createRange();
        range.selectNodeContents(editorEl);
        range.collapse(false);
    }
    const chip = buildChipEl(chipText, asset);
    chip._h3Editor = editorEl._h3Editor;   // 让 chip 的删除按钮能回调编辑器 onChange
    // 插入后跟一个空格文本，方便继续输入
    const space = document.createTextNode("\u00A0");
    range.insertNode(space);
    range.insertNode(chip);
    range.setStartAfter(space);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    editorEl._h3Editor?.onChange?.();
}

// ============================================================
// 创建 DOM 界面
// ============================================================
function createWidgetDOM(node, isPlus) {
    let state = parseState(node.widgets?.find(w => w.name === DATA_WIDGET)?.value);
    let rules = getAssetRules(node);

    // Plus：提示词/角色定义改用 ComfyUI 原生文本框（可 Convert to input），
    // 自绘 textarea 不挂载（保持变量存在供旧代码路径引用，永远 detached 不会获得焦点）
    const nativeTextWidget = (name) => node.widgets?.find(w => w.name === name) || null;

    function migrateLegacyTexts() {
        // 旧工作流：把素材面板 JSON 里的提示词/角色定义迁移到原生文本框（一次性、幂等）
        const wp = nativeTextWidget("user_prompt");
        if (wp && !String(wp.value ?? "").trim() && state.prompt) {
            wp.value = state.prompt;
            if (wp.inputEl) wp.inputEl.value = state.prompt;
        }
        const rd = nativeTextWidget("role_definitions");
        if (rd && !String(rd.value ?? "").trim() && state.roles) {
            rd.value = state.roles;
            if (rd.inputEl) rd.inputEl.value = state.roles;
        }
        // 值可能被写入（不走 input 事件）→ 让高度缓存下次布局时重新按内容测量
        for (const w of [wp, rd]) {
            const ta = w?.element || w?.inputEl;
            if (!ta) continue;
            delete ta._h3FitH;
            delete ta._h3FitW;
        }
    }

    // 拖拽状态
    let dragSrc = null; // {type, uid}

    // 容器
    const container = el("div", "h3-widget-root");
    container.style.cssText = `
        width: 100%;
        position: relative;
        background: linear-gradient(180deg, #1c333d 0%, #172f39 100%);
        border: 1px solid #2c4d58;
        border-radius: 10px;
        padding: 10px;
        box-sizing: border-box;
        font-family: system-ui, -apple-system, "Microsoft YaHei", sans-serif;
        color: #ddd;
        display: flex;
        flex-direction: column;
        gap: 10px;
        overflow: visible;
        box-shadow: inset 0 1px 0 rgba(255,255,255,0.04);
    `;

    // 伪元素样式（占位符亮化 + 输入框聚焦光晕）
    const styleEl = document.createElement("style");
    styleEl.textContent = `
        .h3-widget-root textarea {
            outline: none;
            transition: border-color 0.15s, box-shadow 0.15s;
        }
        .h3-widget-root textarea::placeholder { color: #56788a; }
        .h3-widget-root textarea:focus {
            border-color: #3d8296;
            box-shadow: 0 0 0 2px rgba(61,130,150,0.25);
        }
        /* 富文本 chips 编辑器（contenteditable） */
        .h3-rich-editor {
            outline: none;
            transition: border-color 0.15s, box-shadow 0.15s;
        }
        .h3-rich-editor:focus {
            border-color: #3d8296;
            box-shadow: 0 0 0 2px rgba(61,130,150,0.25);
        }
        .h3-rich-editor .h3-mention-chip {
            pointer-events: auto;
        }
        .h3-rich-editor .h3-mention-chip:hover {
            filter: brightness(1.15);
        }
        .h3-rich-editor:empty::before {
            content: attr(data-placeholder);
            color: #56788a;
            pointer-events: none;
        }
        .h3-widget-root, .h3-thumbs-wrap {
            scrollbar-width: thin;
            scrollbar-color: #2c4d58 transparent;
        }
        .h3-widget-root::-webkit-scrollbar, .h3-thumbs-wrap::-webkit-scrollbar {
            width: 8px; height: 8px;
        }
        .h3-widget-root::-webkit-scrollbar-thumb, .h3-thumbs-wrap::-webkit-scrollbar-thumb {
            background: #2c4d58; border-radius: 4px;
        }
        .h3-widget-root::-webkit-scrollbar-track, .h3-thumbs-wrap::-webkit-scrollbar-track {
            background: transparent;
        }
        /* @ 素材补全弹层 */
        .h3-mention-pop {
            position: absolute;
            z-index: 100;
            min-width: 210px;
            max-height: 240px;
            overflow-y: auto;
            background: #10222b;
            border: 1px solid #2c4d58;
            border-radius: 8px;
            box-shadow: 0 8px 24px rgba(0,0,0,0.5);
            padding: 4px;
            scrollbar-width: thin;
            scrollbar-color: #2c4d58 transparent;
        }
        .h3-mention-item {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 5px 8px;
            border-radius: 6px;
            cursor: pointer;
            font-size: 12px;
            color: #cfe3ea;
        }
        .h3-mention-item:hover, .h3-mention-item.active {
            background: #1c3a46;
        }
        .h3-mention-item img {
            width: 26px; height: 26px;
            object-fit: cover;
            border-radius: 4px;
            background: #0a1a20;
            flex: 0 0 auto;
        }
        .h3-mention-icon {
            width: 26px; height: 26px;
            display: flex; align-items: center; justify-content: center;
            border-radius: 4px;
            background: #0a1a20;
            flex: 0 0 auto;
            font-size: 13px;
        }
        .h3-mention-tag {
            font-weight: 600;
            color: #7fd4e8;
            flex: 0 0 auto;
        }
        .h3-mention-name {
            color: #7a97a3;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .h3-lib-toggle {
            width: 20px; height: 20px;
            display: flex; align-items: center; justify-content: center;
            color: #9fc3cc; cursor: pointer; font-size: 12px; line-height: 1;
            background: rgba(79,209,197,0.12);
            border: 1px solid rgba(79,209,197,0.25);
            border-radius: 6px; user-select: none;
        }
        .h3-lib-toggle:hover { background: rgba(79,209,197,0.28); }
    `;
    container.appendChild(styleEl);

    // 通用小节标题（左侧色条 + 标题 + 弱化说明）
    function sectionHeader(accent, title, hint) {
        const h = el("div");
        h.style.cssText = `
            display: flex; align-items: center; gap: 6px;
            font-size: 12px; line-height: 18px;
        `;
        h.innerHTML = `
            <span style="display:inline-block;width:3px;height:12px;border-radius:2px;background:${accent};flex:0 0 auto;"></span>
            <span style="font-weight:600;color:#d8e8ec;letter-spacing:0.5px;">${title}</span>
            ${hint ? `<span style="font-weight:400;color:#6f8f99;font-size:11px;">${hint}</span>` : ""}
        `;
        return h;
    }

    // === 1. 资料库 ===
    const libSection = el("div");
    libSection.style.display = "flex";
    libSection.style.flexDirection = "column";
    libSection.style.gap = "6px";
    libSection.style.flex = "0 0 auto"; // 高度保持自然值，不随节点压缩

    // 标题栏（含右侧数量胶囊）
    const libHeader = el("div");
    libHeader.style.cssText = `
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 12px;
        line-height: 18px;
    `;
    libHeader.innerHTML = `
        <span style="display:flex;align-items:center;gap:6px;">
            <span style="display:inline-block;width:3px;height:12px;border-radius:2px;background:#4fd1c5;flex:0 0 auto;"></span>
            <span style="font-weight:600;color:#d8e8ec;letter-spacing:0.5px;">资料库</span>
            <span style="font-weight:400;color:#6f8f99;font-size:11px;">点击插入 @标签 · 拖拽排序</span>
        </span>
        <span style="display:flex;align-items:center;gap:8px;">
            <span class="h3-lib-count" style="font-size:11px;color:#9fc3cc;font-weight:500;background:rgba(79,209,197,0.12);border:1px solid rgba(79,209,197,0.25);padding:1px 8px;border-radius:99px;"></span>
            <div class="h3-lib-toggle" title="折叠 / 展开资料库">▾</div>
        </span>
    `;
    libSection.appendChild(libHeader);

    // 素材网格区域（自然展开，全部可见，不滚动）
    const thumbsWrap = el("div", "h3-thumbs-wrap");
    thumbsWrap.style.cssText = `
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        min-height: 54px;
        padding: 8px;
        background: #0e242c;
        border: 1px solid #27434d;
        border-radius: 8px;
        align-items: flex-start;
        align-content: flex-start;
        overflow: visible;
        box-sizing: border-box;
    `;
    libSection.appendChild(thumbsWrap);

    // 粘贴上传状态提示（粘贴/转换/上传过程中的可见反馈，避免静默失败）
    const pasteStatus = el("div", "h3-paste-status");
    pasteStatus.style.cssText = "display:none;margin:6px 2px 0;font-size:11px;line-height:1.4;color:#9fc3cc;";
    libSection.appendChild(pasteStatus);

    // 资料库折叠（AIMixer 式：默认展开全显，可一键收成标题条；状态存进 JSON 随工作流往返）
    let libCollapsed = !!state.libCollapsed;

    function applyLibCollapsed() {
        thumbsWrap.style.display = libCollapsed ? "none" : "flex";
        const t = libHeader.querySelector(".h3-lib-toggle");
        if (t) t.textContent = libCollapsed ? "▸" : "▾";
    }

    libHeader.querySelector(".h3-lib-toggle")?.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        libCollapsed = !libCollapsed;
        state.libCollapsed = libCollapsed;
        applyLibCollapsed();
        setDataWidget(node, state);
        autoSizeNode();
    });

    applyLibCollapsed();

    container.appendChild(libSection);

    // === 2. 提示词 ===
    const promptWrap = el("div");
    promptWrap.style.display = "flex";
    promptWrap.style.flexDirection = "column";
    promptWrap.style.gap = "4px";
    promptWrap.style.flex = "0 0 auto"; // 高度保持自然值，不随节点压缩

    promptWrap.appendChild(sectionHeader("#e9a45e", "提示词", "支持 @图N / @音N / @视N"));

    const promptTa = el("div", "h3-rich-editor");   // 富文本 chips 编辑器（原为 textarea）
    promptTa.setAttribute("contenteditable", "true");
    promptTa.style.cssText = `
        width: 100%;
        min-height: 120px;
        max-height: 220px;
        padding: 7px 10px;
        background: #0e242c;
        border: 1px solid #27434d;
        border-radius: 8px;
        color: #dce9ed;
        font-size: 13px;
        font-family: inherit;
        box-sizing: border-box;
        line-height: 1.7;
        overflow-y: auto;
        white-space: pre-wrap;
        word-break: break-word;
        outline: none;
    `;
    promptTa.dataset.placeholder = "描述你的视频创意，点击上方素材可插入参考标签...";
    promptTa.setAttribute("data-placeholder", "描述你的视频创意，点击上方素材可插入参考标签...");
    promptWrap.appendChild(promptTa);
    container.appendChild(promptWrap);   // Plus 也挂载富文本编辑器（chips 显示层），原生 textarea 隐藏

    // === 3. 角色定义 ===
    const rolesWrap = el("div");
    rolesWrap.style.display = "flex";
    rolesWrap.style.flexDirection = "column";
    rolesWrap.style.gap = "4px";
    rolesWrap.style.flex = "0 0 auto"; // 高度保持自然值，不随节点压缩

    rolesWrap.appendChild(sectionHeader("#b48ce0", "素材角色定义", "仅全能参考模式生效"));

    const rolesTa = el("div", "h3-rich-editor");   // 富文本 chips 编辑器
    rolesTa.setAttribute("contenteditable", "true");
    rolesTa.style.cssText = `
        width: 100%;
        min-height: 96px;
        max-height: 150px;
        padding: 7px 10px;
        background: #0e242c;
        border: 1px solid #27434d;
        border-radius: 8px;
        color: #dce9ed;
        font-size: 12px;
        font-family: inherit;
        box-sizing: border-box;
        line-height: 1.6;
        overflow-y: auto;
        white-space: pre-wrap;
        word-break: break-word;
        outline: none;
    `;
    rolesTa.dataset.placeholder = "如：\n图1：女主角，保留面部特征\n图2：白色连衣裙\n音频1：配音声线";
    rolesTa.setAttribute("data-placeholder", "如：图1：女主角 · 图2：白色连衣裙 · 音频1：配音声线");
    rolesWrap.appendChild(rolesTa);
    container.appendChild(rolesWrap);   // Plus 也挂载富文本编辑器

    // === 内部方法 ===

    // 给富文本编辑器加 .value 兼容层（后续代码沿用 promptTa.value 的读写习惯）
    function defineRichValue(editor) {
        Object.defineProperty(editor, "value", {
            get() { return readRichMentions(editor); },
            set(v) {
                renderRichMentions(editor, state, String(v ?? ""));
            },
            configurable: true,
        });
        editor._h3Editor = {
            onChange: () => {
                syncValue();
                fitTexts();
            },
        };
        // 输入/粘贴后同步（chips 本身由 DOM 维护，无需重渲染；只回写底层文本）
        editor.addEventListener("input", () => {
            syncValue();
            fitTexts();
        });
        editor.addEventListener("focus", () => { lastActiveTa = editor; });
    }

    defineRichValue(promptTa);
    defineRichValue(rolesTa);
    // 关键：scrollHeight 含 padding、不含 border；box-sizing:border-box 下要补边框差，
    // 且每次都从 height:auto 重新测量，避免把上一次的高度算进内容（累积漂移）
    function fitTextHeight(ta, minH, maxH) {
        try {
            if (!ta || !ta.isConnected) return;
            const w = ta.clientWidth;
            if (w <= 0) return;               // 未挂载 / 被隐藏：不测量（避免拿 0 宽算爆炸的折行）
            const prevH = ta.style.height;
            ta.style.height = "auto";
            const border = ta.offsetHeight - ta.clientHeight;
            const need = ta.scrollHeight + border;
            ta.style.height = prevH;
            const cur = ta.offsetHeight;
            const target = Math.max(minH, Math.min(need, maxH));
            if (Math.abs(target - cur) > 1) ta.style.height = `${target}px`;
            ta._h3FitWidth = w;               // 记录本次测量宽度，宽度变化时据此重算
        } catch {}
    }

    function fitTexts() {
        // Plus/非 Plus 现在都挂载富文本编辑器，统一自适应高度
        fitTextHeight(promptTa, 120, 220);
        fitTextHeight(rolesTa, 96, 150);
    }

    // 只有"用户真正输入"才调整高度（rAF 合并连续输入）
    let taFitRaf = 0;
    const scheduleFitTexts = () => {
        if (taFitRaf) return;
        taFitRaf = requestAnimationFrame(() => { taFitRaf = 0; fitTexts(); });
    };
    promptTa.addEventListener("input", scheduleFitTexts);
    rolesTa.addEventListener("input", scheduleFitTexts);

    // 宽度变化（拖节点宽）会改变折行数 → 需要重算；宽度没变就完全跳过，绝不改动高度。
    // 素材增删只改节点高度/资料库网格，宽度不变，因此不会走到这里。
    function refitTextsOnWidthChange() {
        const w1 = promptTa.clientWidth;
        const w2 = rolesTa.clientWidth;
        if (w1 <= 0 && w2 <= 0) return;
        if (promptTa._h3FitWidth === w1 && rolesTa._h3FitWidth === w2) return;
        fitTexts();
    }

    function getArray(type) {
        if (type === "image") return state.images;
        if (type === "audio") return state.audios;
        if (type === "video") return state.videos;
        return [];
    }

    function getMax(type) { return rules[type] ?? 0; }

    function getLabelPrefix(type) {
        if (type === "image") return "图";
        if (type === "audio") return "音频";
        if (type === "video") return "视频";
        return "";
    }

    // 生成引用标签：稳定 ID 版 @图[id]，后端按 id 查序号，删除/重排不再错位
    function getMentionTag(type, index, item) {
        const id = item?.id;
        // 有持久 id 用 id 引用（治本）；无 id 回退旧序号语法（兼容极端旧数据）
        return id ? `@${getLabelPrefix(type)}[${id}]` : `@${getLabelPrefix(type)}${index}`;
    }

    // 引用标签 → 显示名（图1/音频2/视频3），给卡片 title、badge 等展示用
    function getMentionDisplay(type, index) {
        return `@${getLabelPrefix(type)}${index}`;
    }

    function getTypeBg(type) {
        if (type === "audio") return "#3a2f1a";
        if (type === "video") return "#1a2f3a";
        return "#2a5560";
    }

    // === 引用重写引擎：删除/重排素材后，重写提示词/角色定义里的 @引用 ===
    // 稳定 ID 语法 @图[id] 直接按 id 重映射；旧序号语法 @图N 也一并按位置重映射，
    // 保证删除后序号不错位、不残留悬空引用。

    // 构建「类型 → (id → 当前序号1..n)」映射，供重写引用用
    function buildIdOrdinalMap() {
        const map = { image: {}, audio: {}, video: {} };
        ["image", "audio", "video"].forEach((type) => {
            getArray(type).forEach((it, i) => { map[type][it.id] = i + 1; });
        });
        return map;
    }

    // 标签前缀：图/音频/视频 及其英文别名（与后端 parse_mentions 一致）
    const MENTION_PREFIX = {
        image: ["图", "图片", "pic", "picture", "img", "image"],
        audio: ["音频", "音", "audio", "sound"],
        video: ["视频", "视", "video", "vid"],
    };

    // 把一段文本里的 @引用 按当前素材状态重写（删除的素材→移除引用；存活素材→序号对齐/换 id）
    // 返回 { text, removedCount }：removedCount 为被清除的悬空引用数
    function remapMentionsInText(text) {
        if (!text) return { text, removedCount: 0 };
        const ord = buildIdOrdinalMap();
        let removed = 0;

        // 统一前缀正则（图片/音频/视频）
        const prefixAlt = (type) => MENTION_PREFIX[type].join("|");
        const allPrefix = `(?:${["image", "audio", "video"].map(prefixAlt).join("|")})`;

        // 1) 稳定 ID 引用：@图[id]  /  @图 [id]
        const idRe = new RegExp(`@(${allPrefix})\\s*\\[([^\\]\\s]+)\\]`, "gi");
        text = text.replace(idRe, (m, pref, id) => {
            const type = Object.keys(MENTION_PREFIX).find((t) =>
                MENTION_PREFIX[t].some((a) => a.toLowerCase() === pref.toLowerCase())
            ) || "image";
            const ordNum = ord[type]?.[id];
            if (!ordNum) { removed += 1; return ""; }          // 素材已删：移除引用
            return `@${getLabelPrefix(type)}[${id}]`;           // 保留 id 引用（序号显示层处理）
        });

        // 2) 旧序号引用：@图N / @音频N / @视频N（无 [id]，按当前第 N 个素材映射到其 id）
        const numRe = new RegExp(`@(${allPrefix})\\s*(\\d+)`, "g");
        text = text.replace(numRe, (m, pref, numStr) => {
            const type = Object.keys(MENTION_PREFIX).find((t) =>
                MENTION_PREFIX[t].some((a) => a.toLowerCase() === pref.toLowerCase())
            ) || "image";
            const arr = getArray(type);
            const n = parseInt(numStr, 10);
            const target = arr[n - 1];
            if (!target) { removed += 1; return ""; }           // 序号越界：素材已删
            return `@${getLabelPrefix(type)}[${target.id}]`;    // 升级为 id 引用
        });

        return { text, removedCount: removed };
    }

    // 重写提示词与角色定义里的引用，并回写数据 widget；返回被清除的悬空引用总数
    function remapMentions() {
        let removedTotal = 0;
        // 值源统一为富文本编辑器（.value getter/setter 已兼容 Plus 原生 widget 同步）
        const r1 = remapMentionsInText(promptTa.value);
        promptTa.value = r1.text;
        removedTotal += r1.removedCount;

        const r2 = remapMentionsInText(rolesTa.value);
        rolesTa.value = r2.text;
        removedTotal += r2.removedCount;

        syncValue();
        return removedTotal;
    }

    function getTypeHoverColor(type) {
        if (type === "audio") return "#e9a45e";
        if (type === "video") return "#7cc";
        return "#6a8aba";
    }

    function getTypeEmoji(type) {
        if (type === "image") return "🖼️";
        if (type === "audio") return "🎵";
        if (type === "video") return "🎬";
        return "📄";
    }

    // 检查当前是否有任何素材
    function hasAnyAssets() {
        return state.images.length + state.audios.length + state.videos.length > 0;
    }

    // 检查当前是否允许上传任何类型
    function canUploadAny() {
        return ["image", "audio", "video"].some(t => {
            const max = getMax(t);
            return max > 0 && (max >= 99 || getArray(t).length < max);
        });
    }

    function updateCount() {
        const el = libHeader.querySelector(".h3-lib-count");
        if (!el) return;

        const parts = [];
        if (getMax("image") > 0) {
            const n = state.images.length;
            const m = getMax("image");
            parts.push(m >= 99 ? `${n}图` : `${n}/${m}图`);
        }
        if (getMax("audio") > 0) {
            const n = state.audios.length;
            const m = getMax("audio");
            parts.push(m >= 99 ? `${n}音` : `${n}/${m}音`);
        }
        if (getMax("video") > 0) {
            const n = state.videos.length;
            const m = getMax("video");
            parts.push(m >= 99 ? `${n}视` : `${n}/${m}视`);
        }
        el.textContent = parts.join(" · ");
        el.style.display = parts.length ? "" : "none";
    }

    // 构建添加按钮
    // 构建空状态的单个"+"按钮
    function buildEmptyAddButton() {
        const btn = el("div");
        btn.className = "h3-empty-add";
        btn.style.cssText = `
            width: 100%;
            height: 40px;
            border: 1.5px dashed #35606d;
            border-radius: 8px;
            display: flex;
            flex-direction: row;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            color: #6f8f99;
            transition: all 0.15s;
            gap: 8px;
        `;
        btn.innerHTML = `
            <span style="font-size:17px;line-height:1;color:#4fd1c5;">+</span>
            <span style="font-size:11px;">点击或拖拽上传素材</span>
        `;

        // 文件选择（根据当前允许的类型设置 accept）
        const fi = el("input");
        fi.type = "file";
        const accepts = [];
        if (getMax("image") > 0) accepts.push("image/*");
        if (getMax("audio") > 0) accepts.push("audio/*");
        if (getMax("video") > 0) accepts.push("video/*");
        fi.accept = accepts.join(",");
        fi.multiple = true;
        fi.style.display = "none";
        btn.appendChild(fi);

        btn.onmouseenter = () => {
            btn.style.borderColor = "#4fd1c5";
            btn.style.background = "rgba(79,209,197,0.06)";
            btn.style.color = "#9fd8d2";
        };
        btn.onmouseleave = () => {
            btn.style.borderColor = "#35606d";
            btn.style.background = "transparent";
            btn.style.color = "#6f8f99";
        };

        btn.onclick = (e) => { e.stopPropagation(); fi.click(); };
        fi.onchange = async (e) => {
            const files = Array.from(e.target.files || []);
            for (const file of files) {
                let type = null;
                if (file.type.startsWith("image/")) type = "image";
                else if (file.type.startsWith("audio/")) type = "audio";
                else if (file.type.startsWith("video/")) type = "video";
                if (type) await doUpload(file, type);
            }
            fi.value = "";
        };

        return btn;
    }

    // 图片卡：统一尺寸，object-fit: contain 黑底补齐（不裁切构图）
    function createImageCard(item, index) {
        const card = el("div", "h3-thumb");
        card.draggable = true;
        card.dataset.type = "image";
        card.dataset.uid = item._uid;
        card.style.cssText = `
            position: relative;
            width: ${CARD}px;
            height: ${CARD}px;
            border-radius: 8px;
            overflow: hidden;
            cursor: grab;
            border: 2px solid transparent;
            transition: all 0.15s;
            flex: 0 0 auto;
            background: #000;
        `;
        card.title = `点击插入 ${getMentionDisplay("image", index)}\n${item.filename}\n拖拽可排序`;

        const imgEl = el("img");
        // 优先使用本地 blob URL（避免中文/特殊字符文件名的服务端编码问题）
        // _localUrl 失效时回退到远程 URL
        const remoteUrl = getThumbUrl(item.filename, item.subfolder || "");
        const localUrl = item._localUrl;
        imgEl.src = localUrl || remoteUrl;
        imgEl.style.cssText = "width:100%;height:100%;object-fit:contain;display:block;pointer-events:none;";
        imgEl.draggable = false;
        imgEl.onerror = () => {
            // 本地加载失败 → 尝试远程 URL
            if (localUrl && imgEl.src === localUrl && remoteUrl) {
                imgEl.src = remoteUrl;
            } else if (!localUrl && remoteUrl && imgEl.src !== remoteUrl) {
                // 无本地 URL 且当前不是远程 URL → 尝试远程 URL
                imgEl.src = remoteUrl;
            } else {
                imgEl.style.display = "none";
            }
        };
        card.appendChild(imgEl);

        const badge = el("div");
        badge.style.cssText = `
            position:absolute;bottom:4px;left:4px;
            background:rgba(0,0,0,0.8);color:#fff;
            font-size:13px;padding:2px 8px;border-radius:5px;
            font-weight:600;white-space:nowrap;pointer-events:none;
        `;
        badge.textContent = `图${index}`;
        card.appendChild(badge);

        const typeBadge = el("div");
        typeBadge.style.cssText = `
            position:absolute;top:5px;left:5px;
            font-size:14px;
            text-shadow: 0 1px 3px rgba(0,0,0,0.9);
            pointer-events: none;z-index: 5;
        `;
        typeBadge.textContent = getTypeEmoji("image");
        card.appendChild(typeBadge);

        const del = buildDeleteBtn(item._uid, "image");
        del.style.cssText += "position:absolute;top:5px;right:5px;";
        card.appendChild(del);

        card.onmouseenter = () => {
            card.style.borderColor = getTypeHoverColor("image");
            del.style.display = "flex";
        };
        card.onmouseleave = () => {
            card.style.borderColor = "transparent";
            del.style.display = "none";
        };

        attachCardEvents(card, "image", item, index);
        return card;
    }
    function buildDeleteBtn(uid, type) {
        const del = el("div", "h3-del-btn");
        del.style.cssText = `
            width:26px;height:26px;flex:0 0 auto;
            background:rgba(231,76,60,0.92);color:#fff;
            border-radius:50%;display:none;align-items:center;justify-content:center;
            font-size:16px;font-weight:bold;line-height:1;
            cursor:pointer;z-index:10;
            border:2px solid rgba(0,0,0,0.4);box-sizing:border-box;
            box-shadow:0 2px 4px rgba(0,0,0,0.3);
        `;
        del.textContent = "×";
        del.title = "删除";
        del.onmousedown = (e) => { e.stopPropagation(); e.preventDefault(); };
        del.onclick = (e) => {
            e.stopPropagation();
            e.preventDefault();
            handleDelete(type, uid);
        };
        return del;
    }

    // 通用卡片交互：点击插入标签 + 同类型拖拽排序
    function attachCardEvents(card, type, item, index) {
        card.addEventListener("click", () => {
            if (card.dataset.justDragged === "1") {
                card.dataset.justDragged = "";
                return;
            }
            // 插入到最近激活的输入框（提示词 / 角色定义），默认提示词（富文本 chips 编辑器）
            const ta = lastActiveTa || promptTa;
            if (ta) insertAtCursor(ta, getMentionTag(type, index, item));
        });

        card.addEventListener("dragstart", (e) => {
            dragSrc = { type, uid: item._uid };
            card.style.opacity = "0.4";
            card.dataset.justDragged = "1";
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", `${type}:${item._uid}`);
            const v = card.querySelector("video");
            if (v) v.pause();
            setTimeout(() => { card.dataset.justDragged = ""; }, 50);
        });

        card.addEventListener("dragend", () => {
            card.style.opacity = "1";
            dragSrc = null;
            Array.from(thumbsWrap.querySelectorAll(".h3-drop-indicator")).forEach(n => n.remove());
        });

        card.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            if (!dragSrc || dragSrc.type !== type) return;

            const rect = card.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            const isAfter = e.clientX > midX;

            Array.from(thumbsWrap.querySelectorAll(".h3-drop-indicator")).forEach(n => n.remove());

            const indicator = el("div", "h3-drop-indicator");
            indicator.style.cssText = `
                width: 3px;
                height: ${card.offsetHeight}px;
                background: #6a8aba;
                border-radius: 2px;
                flex: 0 0 auto;
                margin: 0 -1px;
            `;
            if (isAfter) {
                card.parentNode.insertBefore(indicator, card.nextSibling);
            } else {
                card.parentNode.insertBefore(indicator, card);
            }
        });

        card.addEventListener("dragleave", (e) => {
            if (!thumbsWrap.contains(e.relatedTarget)) {
                Array.from(thumbsWrap.querySelectorAll(".h3-drop-indicator")).forEach(n => n.remove());
            }
        });

        card.addEventListener("drop", (e) => {
            e.preventDefault();
            e.stopPropagation();
            Array.from(thumbsWrap.querySelectorAll(".h3-drop-indicator")).forEach(n => n.remove());

            if (!dragSrc || dragSrc.type !== type) return;
            if (dragSrc.uid === item._uid) return;

            const rect = card.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            const insertAfter = e.clientX > midX;

            handleReorder(dragSrc.type, dragSrc.uid, item._uid, insertAfter);
        });
    }

    // 音频卡：统一尺寸黑底，可试听 + 文件名 + 时长
    function createAudioCard(item, index) {
        const localUrl = item._localUrl;
        const remoteUrl = getMediaUrl(item.filename, item.subfolder || "");
        const url = localUrl || remoteUrl;

        const card = el("div", "h3-thumb");
        card.draggable = true;
        card.dataset.type = "audio";
        card.dataset.uid = item._uid;
        card.style.cssText = `
            position: relative;
            width: ${CARD}px;
            height: ${CARD}px;
            display: flex; flex-direction: column;
            align-items: center; justify-content: center; gap: 4px;
            padding: 6px 6px 10px;
            background: #0d0d0d;
            border: 2px solid transparent;
            border-radius: 8px;
            cursor: grab;
            transition: all 0.15s;
            flex: 0 0 auto;
            overflow: hidden;
            box-sizing: border-box;
        `;
        card.title = `点击插入 ${getMentionDisplay("audio", index)}\n${item.filename}\n▶ 试听 · 拖拽排序`;

        const playBtn = el("div");
        playBtn.style.cssText = `
            width:30px;height:30px;flex:0 0 auto;border-radius:50%;
            background:#255C69;color:#fff;
            display:flex;align-items:center;justify-content:center;
            font-size:12px;cursor:pointer;border:1px solid #3d8296;
        `;
        playBtn.textContent = "▶";

        const badge = el("span");
        badge.style.cssText = "font-weight:600;font-size:12px;color:#e9a45e;";
        badge.textContent = `🎵 音${index}`;

        const name = el("span", "", item.filename);
        name.style.cssText = "font-size:10px;color:#bbb;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";

        const dur = el("span", "", item._dur || "");
        dur.style.cssText = "font-size:10px;color:#8a7a5a;";

        card.appendChild(playBtn);
        card.appendChild(badge);
        card.appendChild(name);
        card.appendChild(dur);

        // 播放进度条
        const prog = el("div");
        prog.style.cssText = "position:absolute;left:0;bottom:0;height:2px;background:#e9a45e;width:0;pointer-events:none;";
        card.appendChild(prog);

        const del = buildDeleteBtn(item._uid, "audio");
        del.style.cssText += "position:absolute;top:5px;right:5px;";
        card.appendChild(del);

        // 异步读取时长（结果缓存在内存）
        if (!item._dur) {
            fetchAudioDuration(url).then(d => {
                if (d) {
                    item._dur = d;
                    if (dur.isConnected) dur.textContent = d;
                }
            });
        }

        // 试听（全局单例：切歌自动停上一首）
        playBtn.onclick = (e) => {
            e.stopPropagation();
            if (_playing && _playing.btn === playBtn) {
                stopPlayback();
                return;
            }
            stopPlayback();
            const audio = new Audio(url);
            _playing = { audio, btn: playBtn, prog };
            playBtn.textContent = "⏸";
            audio.ontimeupdate = () => {
                if (audio.duration > 0) {
                    prog.style.width = (audio.currentTime / audio.duration * 100) + "%";
                }
            };
            audio.onended = () => stopPlayback();
            audio.onerror = () => stopPlayback();
            audio.play().catch(() => stopPlayback());
        };

        card.onmouseenter = () => {
            card.style.borderColor = getTypeHoverColor("audio");
            del.style.display = "flex";
        };
        card.onmouseleave = () => {
            card.style.borderColor = "transparent";
            del.style.display = "none";
        };

        attachCardEvents(card, "audio", item, index);
        return card;
    }

    // 视频卡：统一尺寸，首帧画面 contain 黑底 + hover 播放预览 + 名称时长
    function createVideoCard(item, index) {
        const card = el("div", "h3-thumb");
        card.draggable = true;
        card.dataset.type = "video";
        card.dataset.uid = item._uid;
        card.style.cssText = `
            position: relative;
            width: ${CARD}px;
            height: ${CARD}px;
            border-radius: 8px;
            cursor: grab;
            border: 2px solid transparent;
            transition: all 0.15s;
            flex: 0 0 auto;
            background: #000;
            overflow: hidden;
        `;
        card.title = `点击插入 ${getMentionDisplay("video", index)}\n${item.filename}\n悬停预览 · 拖拽排序`;

        // 首帧画面（contain 黑底补齐，hover 时静音播放）
        const vid = el("video");
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = "metadata";
        vid.draggable = false;
        vid.style.cssText = "width:100%;height:100%;object-fit:contain;display:block;background:#000;pointer-events:none;";
        const localUrl = item._localUrl;
        const remoteUrl = getMediaUrl(item.filename, item.subfolder || "");
        vid.src = localUrl || remoteUrl;
        vid.onerror = () => {
            if (localUrl && vid.src === localUrl && remoteUrl) {
                vid.src = remoteUrl;
            } else if (!localUrl && remoteUrl && vid.src !== remoteUrl) {
                vid.src = remoteUrl;
            }
        };
        card.appendChild(vid);

        // 底部信息浮层
        const overlay = el("div");
        overlay.style.cssText = `
            position:absolute;left:0;right:0;bottom:0;
            background:linear-gradient(transparent, rgba(0,0,0,0.88));
            padding:14px 6px 4px;
            pointer-events:none;
        `;
        const l1 = el("div");
        l1.style.cssText = "font-size:11px;font-weight:600;color:#7cc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
        l1.textContent = `🎬 视频${index}${item._dur ? " · " + item._dur : ""}`;
        const name = el("div", "", item.filename);
        name.style.cssText = "font-size:10px;color:#aaa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
        overlay.appendChild(l1);
        overlay.appendChild(name);
        card.appendChild(overlay);

        const del = buildDeleteBtn(item._uid, "video");
        del.style.cssText += "position:absolute;top:5px;right:5px;";
        card.appendChild(del);

        // 首帧 + 时长
        vid.onloadedmetadata = () => {
            try { vid.currentTime = 0.01; } catch {}
            if (!item._dur && vid.duration && isFinite(vid.duration)) {
                item._dur = formatDur(vid.duration);
                if (l1.isConnected) l1.textContent = `🎬 视频${index} · ${item._dur}`;
            }
        };

        card.onmouseenter = () => {
            card.style.borderColor = getTypeHoverColor("video");
            del.style.display = "flex";
            vid.play().catch(() => {});
        };
        card.onmouseleave = () => {
            card.style.borderColor = "transparent";
            del.style.display = "none";
            vid.pause();
            try { vid.currentTime = 0.01; } catch {}
        };

        attachCardEvents(card, "video", item, index);
        return card;
    }

    // 创建单个素材卡片（按类型分发）
    function createThumb(type, item, index) {
        if (type === "image") return createImageCard(item, index);
        if (type === "audio") return createAudioCard(item, index);
        return createVideoCard(item, index);
    }

    // 删除素材（通过 uid 定位，避免索引问题）
    function handleDelete(type, uid) {
        const arr = getArray(type);
        const idx = arr.findIndex(i => i._uid === uid);
        if (idx < 0) return;
        const removed = arr.splice(idx, 1)[0];
        if (removed?._localUrl) {
            try { URL.revokeObjectURL(removed._localUrl); } catch {}
        }
        // 联动：清除提示词/角色定义里指向该素材的引用，其余引用序号对齐
        const cleared = remapMentions();
        renderThumbs();
        syncValue();
        if (cleared > 0) {
            setPasteStatus(`已删除素材，同时清除 ${cleared} 处引用`, false, 4000);
        }
    }

    // 重新排序
    function handleReorder(type, srcUid, targetUid, insertAfter) {
        const arr = getArray(type);
        const srcIdx = arr.findIndex(i => i._uid === srcUid);
        const tgtIdx = arr.findIndex(i => i._uid === targetUid);

        if (srcIdx < 0 || tgtIdx < 0 || srcIdx === tgtIdx) return;

        const [srcItem] = arr.splice(srcIdx, 1);
        // 重新计算目标位置（因为删除了源，索引可能变化）
        let newTgtIdx = arr.findIndex(i => i._uid === targetUid);
        if (insertAfter) newTgtIdx += 1;
        arr.splice(newTgtIdx, 0, srcItem);

        // 联动：id 引用不动（id 不变），但旧序号引用需按新位置重写
        remapMentions();
        renderThumbs();
        syncValue();
    }

    // 构建统一的小尺寸"+"添加按钮（有素材时使用，与素材卡同尺寸）
    function buildSmallAddButton() {
        const btn = el("div");
        btn.className = "h3-small-add";
        btn.style.cssText = `
            width: ${CARD}px;
            height: ${CARD}px;
            border: 1.5px dashed #35606d;
            border-radius: 8px;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            color: #6f8f99;
            transition: all 0.15s;
            flex: 0 0 auto;
            font-size: 34px;
            line-height: 1;
            box-sizing: border-box;
            background: rgba(79,209,197,0.03);
        `;
        btn.textContent = "+";
        btn.title = "上传素材（图片/音频/视频）";

        const fi = el("input");
        fi.type = "file";
        const accepts = [];
        if (getMax("image") > 0) accepts.push("image/*");
        if (getMax("audio") > 0) accepts.push("audio/*");
        if (getMax("video") > 0) accepts.push("video/*");
        fi.accept = accepts.join(",");
        fi.multiple = true;
        fi.style.display = "none";
        btn.appendChild(fi);

        btn.onmouseenter = () => {
            btn.style.borderColor = "#4fd1c5";
            btn.style.color = "#9fd8d2";
            btn.style.background = "rgba(79,209,197,0.06)";
        };
        btn.onmouseleave = () => {
            btn.style.borderColor = "#35606d";
            btn.style.color = "#6f8f99";
            btn.style.background = "rgba(79,209,197,0.03)";
        };

        btn.onclick = (e) => { e.stopPropagation(); fi.click(); };
        fi.onchange = async (e) => {
            const files = Array.from(e.target.files || []);
            for (const file of files) {
                let type = null;
                if (file.type.startsWith("image/")) type = "image";
                else if (file.type.startsWith("audio/")) type = "audio";
                else if (file.type.startsWith("video/")) type = "video";
                if (type) await doUpload(file, type);
            }
            fi.value = "";
        };

        return btn;
    }

    // 检查是否还能上传任何类型
    function canStillUpload() {
        return ["image", "audio", "video"].some(t => {
            const max = getMax(t);
            return max > 0 && (max >= 99 || getArray(t).length < max);
        });
    }

    // 自然高度（内容决定）：上方控件区(last_y，与节点高度无关) + 内容自然高度
    // 未挂载/隐藏时返回 null（不参与任何尺寸判断）
    function naturalTarget() {
        // 内容自然高度 = 三个区块 + 区块间隙(2×10) + 容器内边距(2×10)
        const contentH =
            (libSection.offsetHeight || 0) +
            (promptWrap.offsetHeight || 0) +
            (rolesWrap.offsetHeight || 0) + 40;
        if (contentH <= 40) return null;
        // 上方控件区底边（常规 widget 的累计高度，与节点高度无关）
        const domW = node.widgets?.find(w => w.name === DOM_WIDGET_NAME);
        const aboveH = domW?.last_y ?? 0;
        // DOM widget 有 getMinHeight 下限：节点分配高度必须同时覆盖内容与下限
        const libMinH = libCollapsed ? LIB_MIN_COLLAPSED : LIB_MIN_EXPANDED;
        const need = Math.max(contentH, libMinH);
        // +20 = DOM widget 的上下 margin（ComfyUI domWidget.js draw 用 margin=10）
        return Math.max(NODE_DEFAULT_H, aboveH + need + 20);
    }

    // 按内容调整节点高度：**只增高、不缩小、绝不改宽度**
    function autoSizeNode() {
        try {
            if (!node.setSize) return;
            const target = naturalTarget();
            if (!target) return; // 未挂载/隐藏时不处理
            const curH = node.size?.[1] || 0;
            // 异常膨胀保护（旧无限增长存档）：远超内容高度时一次性修正
            if (curH > target + HEAL_EXTRA_H) {
                node.setSize([node.size[0], target]);
                console.log("[MiniMax H3] heal oversized height:", curH, "->", target);
                return;
            }
            // grow-only：用户拖高/拖小都不回弹，只有内容变高才增高
            if (target > curH + 2) {
                node.setSize([node.size[0], target]);
                console.log("[MiniMax H3] grow:", curH, "->", target);
            }
        } catch {}
    }

    // 渲染所有素材卡片（单容器混排：图→音→视，flex 自动换行）
    function renderThumbs() {
        stopPlayback();
        thumbsWrap.innerHTML = "";

        const total = state.images.length + state.audios.length + state.videos.length;

        if (total === 0) {
            // 空状态：一个大"+"按钮
            if (canUploadAny()) {
                const emptyBtn = buildEmptyAddButton();
                thumbsWrap.appendChild(emptyBtn);
            }
        } else {
            const types = [];
            if (getMax("image") > 0) types.push("image");
            if (getMax("audio") > 0) types.push("audio");
            if (getMax("video") > 0) types.push("video");

            types.forEach(type => {
                const arr = getArray(type);
                arr.forEach((item, idx) => {
                    const thumb = createThumb(type, item, idx + 1);
                    thumbsWrap.appendChild(thumb);
                });
            });

            // 末尾一个统一的小"+"按钮（只要还有任何类型能上传就显示）
            if (canStillUpload()) {
                const addBtn = buildSmallAddButton();
                thumbsWrap.appendChild(addBtn);
            }
        }

        updateCount();
        // 素材数量变化后按内容自动调整节点高度（全展开，不滚动）
        autoSizeNode();
    }

    // 在富文本编辑器光标处插入一个 @引用（素材卡点击 / 旧路径共用）
    // text 为 @图[id] 引用文本；若编辑器支持 chips（contenteditable）则插入 chip，否则回退纯文本
    function insertAtCursor(editor, text) {
        if (!editor) return;
        // 富文本 chips 编辑器：插入可视化 chip
        if (editor.getAttribute?.("contenteditable") === "true" || editor.isContentEditable) {
            const asset = resolveChipAsset(state, text);
            insertChipAtCursor(editor, text, asset);
            return;
        }
        // 回退：纯 textarea（极端旧路径，理论上已不存在）
        const start = editor.selectionStart ?? 0;
        const end = editor.selectionEnd ?? start;
        const val = editor.value ?? "";
        const before = val.substring(0, start);
        const after = val.substring(end);
        const prefix = (before.length > 0 && !/\s/.test(before[before.length - 1])) ? " " : "";
        editor.value = before + prefix + text + " " + after;
        const pos = before.length + prefix.length + text.length + 1;
        editor.selectionStart = editor.selectionEnd = pos;
        editor.focus();
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        syncValue();
    }

    async function doUpload(file, type) {
        const max = getMax(type);
        const arr = getArray(type);

        if (max <= 0) return;
        if (max < 99 && arr.length >= max) {
            const typeName = type === "image" ? "图片" : type === "audio" ? "音频" : "视频";
            alert(`${typeName}最多只能上传 ${max} 个`);
            return;
        }

        const item = {
            id: assetId(),   // 持久 ID：引用绑定，跨加载稳定
            _uid: uid(),     // 进程内定位（拖拽/删除）
            filename: file.name,
            subfolder: "",
        };

        // 本地预览（图片缩略图 / 音频试听 / 视频预览零延迟）
        item._localUrl = URL.createObjectURL(file);

        arr.push(item);
        renderThumbs();
        syncValue();

        try {
            const result = await uploadFile(file);
            item.filename = result.name;
            item.subfolder = result.subfolder || "";
            renderThumbs();
            syncValue();
        } catch (e) {
            console.error("[MiniMax H3] Upload error:", e);
            const idx = arr.findIndex(i => i._uid === item._uid);
            if (idx >= 0) {
                const [removed] = arr.splice(idx, 1);
                if (removed?._localUrl) { try { URL.revokeObjectURL(removed._localUrl); } catch {} }
            }
            renderThumbs();
            syncValue();
            alert("上传失败: " + e.message);
        }
    }

    function syncValue() {
        // Plus：值源是富文本编辑器（chips），同步写回原生 widget（保留 convert-to-input 能力）
        // 非 Plus：值源是富文本编辑器，直接写 JSON
        state.prompt = promptTa.value;
        state.roles = rolesTa.value;
        if (isPlus) {
            const wp = nativeTextWidget("user_prompt");
            const rd = nativeTextWidget("role_definitions");
            if (wp) { wp.value = state.prompt; if (wp.inputEl) wp.inputEl.value = state.prompt; }
            if (rd) { rd.value = state.roles; if (rd.inputEl) rd.inputEl.value = state.roles; }
        }
        setDataWidget(node, state);
    }

    // （富文本编辑器的 input→syncValue 已在 defineRichValue 里统一挂载，Plus/非 Plus 一致）

    // === @ 素材补全：两个输入框中输入 @ 即弹出已上传素材候选 ===
    let lastActiveTa = promptTa; // 素材卡片点击插入的目标框（默认提示词；聚焦时更新）
    let mentionActive = false;
    let mentionStart = -1;   // '@' 在输入框中的位置
    let mentionItems = [];   // 当前候选列表
    let mentionIdx = 0;      // 键盘高亮项
    let composing = false;   // 中文输入法组合状态（组合期间不弹层）
    const mentionPop = el("div", "h3-mention-pop");
    mentionPop.style.display = "none";
    container.appendChild(mentionPop);

    const MENTION_ALIAS = {
        image: ["图", "图片", "pic", "picture", "img", "image"],
        audio: ["音", "音频", "audio", "sound"],
        video: ["视", "视频", "video", "vid"],
    };

    // 候选列表：图→音→视，与后端编号一致
    function buildMentionItems() {
        const items = [];
        state.images.forEach((it, i) => items.push({ type: "image", index: i + 1, item: it }));
        state.audios.forEach((it, i) => items.push({ type: "audio", index: i + 1, item: it }));
        state.videos.forEach((it, i) => items.push({ type: "video", index: i + 1, item: it }));
        return items;
    }

    function mentionIcon(type) {
        return type === "audio" ? "🎵" : type === "video" ? "🎬" : "🖼";
    }

    function renderMentionList() {
        mentionPop.innerHTML = "";
        mentionItems.forEach((m, i) => {
            const row = el("div", "h3-mention-item" + (i === mentionIdx ? " active" : ""));
            if (m.type === "image") {
                const img = document.createElement("img");
                img.src = m.item._localUrl || getThumbUrl(m.item.filename, m.item.subfolder || "");
                img.onerror = () => { img.src = getThumbUrl(m.item.filename, m.item.subfolder || ""); };
                row.appendChild(img);
            } else {
                row.appendChild(el("span", "h3-mention-icon", mentionIcon(m.type)));
            }
            row.appendChild(el("span", "h3-mention-tag", getMentionDisplay(m.type, m.index)));
            row.appendChild(el("span", "h3-mention-name", m.item.filename));
            row.addEventListener("mousedown", (e) => {
                e.preventDefault(); // 不抢输入框焦点
                applyMention(m);
            });
            row.addEventListener("mouseenter", () => {
                if (mentionIdx !== i) { mentionIdx = i; updateMentionHighlight(); }
            });
            mentionPop.appendChild(row);
        });
    }

    function updateMentionHighlight() {
        Array.from(mentionPop.children).forEach((row, i) => {
            row.classList.toggle("active", i === mentionIdx);
        });
        mentionPop.children[mentionIdx]?.scrollIntoView({ block: "nearest" });
    }

    // 弹层锚定在激活输入框正下方
    function positionMentionPop(ta) {
        if (container.contains(ta)) {
            // 自绘 textarea（Studio / Optimizer）：容器内绝对定位
            if (mentionPop.parentElement !== container) container.appendChild(mentionPop);
            mentionPop.style.position = "";
            mentionPop.style.zIndex = "";
            mentionPop.style.left = ta.offsetLeft + "px";
            mentionPop.style.top = (ta.offsetTop + ta.offsetHeight + 4) + "px";
            mentionPop.style.width = Math.max(240, Math.round(ta.offsetWidth * 0.55)) + "px";
        } else {
            // Plus 原生文本框（节点widget区的textarea，不在本容器内）：
            // 挂到 body 用 fixed 定位，避免被 DOM widget 容器裁剪/遮挡
            if (mentionPop.parentElement !== document.body) document.body.appendChild(mentionPop);
            const r = ta.getBoundingClientRect();
            const w = Math.max(240, Math.round(r.width * 0.55));
            mentionPop.style.position = "fixed";
            mentionPop.style.zIndex = "100000";
            mentionPop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + "px";
            mentionPop.style.top = Math.round(r.bottom + 4) + "px";
            mentionPop.style.width = w + "px";
        }
    }

    function closeMention() {
        mentionActive = false;
        mentionPop.style.display = "none";
    }

    // 用完整引用替换光标前的 @部分输入
    function applyMention(m) {
        const ta = lastActiveTa;
        const tag = getMentionTag(m.type, m.index, m.item);
        // 富文本 chips 编辑器：删除已输入的 @前缀文本，再插入 chip
        if (ta?.isContentEditable) {
            removeMentionQueryFromEditor(ta);
            insertChipAtCursor(ta, tag, m.item ? { type: m.type, item: m.item, index: m.index } : resolveChipAsset(state, tag));
            closeMention();
            return;
        }
        // 原生 textarea（Plus）：沿用旧的光标文本替换
        const caret = ta.selectionStart;
        const val = ta.value;
        const before = val.substring(0, mentionStart);
        const after = val.substring(caret);
        const needSpace = after.length > 0 && !/\s/.test(after[0]);
        ta.value = before + tag + (needSpace ? " " : "") + after;
        const pos = before.length + tag.length + (needSpace ? 1 : 0);
        ta.selectionStart = ta.selectionEnd = pos;
        ta.focus();
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        syncValue();
        closeMention();
    }

    // 富文本：删除光标前刚输入的 @查询文本（@图 / @ / @2 等），为插入 chip 腾位置
    function removeMentionQueryFromEditor(editor) {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        if (node.nodeType !== Node.TEXT_NODE) return;
        const text = node.textContent;
        const offset = range.startOffset;
        const before = text.slice(0, offset);
        const m = before.match(/@([^\s@]{0,10})$/);
        if (!m) return;
        const cutLen = m[0].length;
        const newText = before.slice(0, before.length - cutLen) + text.slice(offset);
        node.textContent = newText;
        const newOffset = before.length - cutLen;
        range.setStart(node, newOffset);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    // 富文本：取光标前的文本片段（用于 @补全触发检测）
    function textBeforeCaretInEditor(editor) {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return "";
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        if (node.nodeType !== Node.TEXT_NODE) return "";
        return node.textContent.slice(0, range.startOffset);
    }

    // 根据光标前内容更新弹层（与后端 parse_mentions 的别名保持一致）
    function updateMention(ta) {
        if (composing) return; // 拼音组合期间不弹
        let before;
        if (ta?.isContentEditable) {
            before = textBeforeCaretInEditor(ta);
        } else {
            const caret = ta.selectionStart;
            before = ta.value.substring(0, caret);
        }
        const m = before.match(/@([^\s@]{0,10})$/);
        if (!m) { closeMention(); return; }
        const all = buildMentionItems();
        if (all.length === 0) { closeMention(); return; }
        const q = m[1].toLowerCase();
        const mm = q.match(/^([a-z一-鿿]*)(\d*)$/);
        if (!mm) { closeMention(); return; }
        const p = mm[1], n = mm[2];
        mentionItems = all.filter(it => {
            const okP = !p || MENTION_ALIAS[it.type].some(a => a.startsWith(p));
            const okN = !n || String(it.index).startsWith(n);
            return okP && okN;
        });
        if (mentionItems.length === 0) { closeMention(); return; }
        mentionStart = before.length - m[1].length - 1;
        mentionIdx = 0;
        mentionActive = true;
        renderMentionList();
        positionMentionPop(ta);
        mentionPop.style.display = "block";
    }

    function onTaKeydown(e) {
        if (!mentionActive) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            mentionIdx = (mentionIdx + (e.key === "ArrowDown" ? 1 : -1) + mentionItems.length) % mentionItems.length;
            updateMentionHighlight();
        } else if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            e.stopPropagation();
            applyMention(mentionItems[mentionIdx]);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeMention();
        }
    }

    // @补全事件挂接（自绘 textarea 与 Plus 原生文本框共用）：
    // 原生框的 input 事件由 ComfyUI 自动回写 widget.value，此处仅需镜像进 h3_materials JSON
    function attachMentionTo(ta, isNative) {
        ta.addEventListener("focus", () => { lastActiveTa = ta; });
        ta.addEventListener("compositionstart", () => { composing = true; });
        ta.addEventListener("compositionend", () => { composing = false; updateMention(ta); });
        ta.addEventListener("input", () => updateMention(ta));
        ta.addEventListener("click", () => updateMention(ta)); // 光标移动也刷新
        ta.addEventListener("keydown", onTaKeydown, true);    // 捕获阶段拦截，先于 ComfyUI
        ta.addEventListener("blur", () => setTimeout(closeMention, 120));
        if (isNative) ta.addEventListener("input", syncValue);
    }

    // Plus/非 Plus 都用富文本编辑器做 @补全
    attachMentionTo(promptTa, false);
    attachMentionTo(rolesTa, false);

    // 监听 mode 变化
    function onModeChanged() {
        rules = getAssetRules(node);

        // 截断超出限制的素材
        let truncated = false;
        ["image", "audio", "video"].forEach(type => {
            const max = getMax(type);
            const arr = getArray(type);
            if (max < 99 && arr.length > max) {
                // 释放多余图片的本地 URL
                for (let i = max; i < arr.length; i++) {
                    if (arr[i]._localUrl) { try { URL.revokeObjectURL(arr[i]._localUrl); } catch {} }
                }
                arr.length = max;
                truncated = true;
            }
        });

        if (truncated) syncValue();
        renderThumbs();
    }

    const modeWidget = node.widgets?.find(w => w.name === MODE_WIDGET);
    if (modeWidget) {
        const origCallback = modeWidget.callback;
        modeWidget.callback = function () {
            const result = origCallback?.apply(this, arguments);
            onModeChanged();
            return result;
        };
    }

    // 拖拽到整个区域也支持
    thumbsWrap.addEventListener("dragover", (e) => {
        // 如果是文件拖拽（不是内部排序）
        if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            thumbsWrap.style.borderColor = "#4fd1c5";
            thumbsWrap.style.background = "#123039";
        }
    });
    thumbsWrap.addEventListener("dragleave", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            thumbsWrap.style.borderColor = "#27434d";
            thumbsWrap.style.background = "#0e242c";
        }
    });
    thumbsWrap.addEventListener("drop", async (e) => {
        if (e.dataTransfer?.files?.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            thumbsWrap.style.borderColor = "#27434d";
            thumbsWrap.style.background = "#0e242c";
            const files = Array.from(e.dataTransfer.files);
            for (const file of files) {
                let type = null;
                if (file.type.startsWith("image/")) type = "image";
                else if (file.type.startsWith("audio/")) type = "audio";
                else if (file.type.startsWith("video/")) type = "video";
                if (type) await doUpload(file, type);
            }
        }
    });

    // === 剪贴板粘贴上传（截图/复制图片 → Ctrl+V，复用 doUpload 同一条上传链路） ===
    let pasteStatusTimer = 0;
    let pasteBusy = false;

    function setPasteStatus(text, isError = false, autoHide = 0) {
        pasteStatus.textContent = text || "";
        pasteStatus.style.display = text ? "block" : "none";
        pasteStatus.style.color = isError ? "#ff8a80" : "#9fc3cc";
        autoSizeNode();
        if (pasteStatusTimer) { clearTimeout(pasteStatusTimer); pasteStatusTimer = 0; }
        if (autoHide > 0) {
            pasteStatusTimer = setTimeout(() => {
                pasteStatus.style.display = "none";
                pasteStatus.textContent = "";
                autoSizeNode();
            }, autoHide);
        }
    }

    function isEditablePasteTarget(el) {
        if (!el) return false;
        const tag = el.tagName;
        return el.isContentEditable === true || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    }

    // 面板已展开 且（焦点/鼠标在面板内 或 当前选中了该节点）才接管粘贴
    function isPastePanelActive(evt) {
        if (libCollapsed) return false;
        const target = evt?.target;
        if (target && libSection.contains(target)) return true;
        const active = document.activeElement;
        if (active && libSection.contains(active)) return true;
        try { if (libSection.matches(":hover")) return true; } catch {}
        const selected = window.app?.canvas?.selected_nodes;
        return !!(selected && selected[node.id]) || node.is_selected === true;
    }

    // 常见位图直接上传；非常见位图（如 tiff）先转 PNG 再走同一上传链路
    const PASTE_IMAGE_OK = /^image\/(png|jpe?g|webp|gif|bmp)$/i;
    async function toPasteFile(rawFile, index, total, stamp) {
        const type = rawFile.type || "image/png";
        const extOf = (t) => (t.split("/")[1] || "png").toLowerCase().replace("jpeg", "jpg");
        let blob = rawFile;
        let ext = extOf(type);
        if (!PASTE_IMAGE_OK.test(type)) {
            try {
                const bitmap = await createImageBitmap(rawFile);
                const canvas = document.createElement("canvas");
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
                canvas.getContext("2d").drawImage(bitmap, 0, 0);
                blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
                try { bitmap.close?.(); } catch {}
                ext = "png";
            } catch (err) {
                console.warn("[MiniMax H3] 粘贴图片转 PNG 失败:", err);
                return null;
            }
        }
        if (!blob) return null;
        const suffix = total > 1 ? `-${index + 1}` : "";
        return new File([blob], `h3-paste-${stamp}${suffix}.${ext}`, { type: blob.type || type });
    }

    document.addEventListener("paste", async (e) => {
        const raw = [];
        for (const item of (e.clipboardData?.items || [])) {
            if (item.kind !== "file" || !/^image\//i.test(item.type || "")) continue;
            const f = item.getAsFile();
            if (f) raw.push(f);
        }
        // 没有图片：完全不干预，保留浏览器/其他节点的默认粘贴行为
        if (raw.length === 0) return;
        // 焦点在输入框/textarea/富文本：不拦截，避免破坏文本粘贴
        if (isEditablePasteTarget(e.target) || isEditablePasteTarget(document.activeElement)) return;
        if (!isPastePanelActive(e)) return;
        if (e.__h3PasteHandled) return;
        e.__h3PasteHandled = true;
        e.preventDefault();

        if (getMax("image") <= 0) {
            setPasteStatus("当前模式不支持图片素材，已忽略粘贴。", true, 4000);
            return;
        }
        if (pasteBusy) {
            setPasteStatus("上一批粘贴图片仍在上传，请稍候…", true, 3000);
            return;
        }

        pasteBusy = true;
        try {
            const stamp = Date.now().toString(36);
            let ok = 0;
            let fail = 0;
            for (let i = 0; i < raw.length; i++) {
                setPasteStatus(`正在粘贴上传 ${i + 1}/${raw.length}…`);
                const file = await toPasteFile(raw[i], i, raw.length, stamp);
                if (!file) { fail += 1; continue; }
                const before = getArray("image").length;
                await doUpload(file, "image");
                if (getArray("image").length > before) ok += 1;
                else fail += 1;
            }
            if (fail === 0) {
                setPasteStatus(`已粘贴 ${ok} 张图片`, false, 4000);
            } else {
                setPasteStatus(
                    `已粘贴 ${ok}/${raw.length} 张，${fail} 张失败（可能已达图片数量上限或格式不支持）`,
                    true
                );
            }
        } finally {
            pasteBusy = false;
        }
    });

    // 初始：确定提示词/角色定义的值源并渲染到富文本编辑器
    if (isPlus) {
        // Plus：优先原生 widget 的已保存值（含旧工作流迁移），回退 JSON 旧值
        migrateLegacyTexts();
        const wp = nativeTextWidget("user_prompt");
        const rd = nativeTextWidget("role_definitions");
        const wpVal = wp ? String(wp.value ?? "") : (state.prompt || "");
        const rdVal = rd ? String(rd.value ?? "") : (state.roles || "");
        promptTa.value = wpVal;
        rolesTa.value = rdVal;
        // 隐藏原生 textarea（chips 作为显示/编辑层，原生 widget 仅作值容器保留 convert-to-input）
        if (wp) { wp.hidden = true; wp.computeSize = () => [0, -4]; }
        if (rd) { rd.hidden = true; rd.computeSize = () => [0, -4]; }
    } else {
        promptTa.value = state.prompt;
        rolesTa.value = state.roles;
    }
    renderThumbs();

    return {
        element: container,
        autoSize: autoSizeNode,
        naturalHeight: naturalTarget,
        // 内容区块（不含 DOM widget 自身，它的高度随节点变化，纳入观察会形成反馈）
        contentSections: () => [libSection, promptWrap, rolesWrap],
        // 仅在宽度变化时重算文本框高度（素材增删不会触发）
        refitTexts: refitTextsOnWidthChange,
        refresh: () => {
            const s = parseState(node.widgets?.find(w => w.name === DATA_WIDGET)?.value);
            state = s;
            rules = getAssetRules(node);
            libCollapsed = !!s.libCollapsed;
            applyLibCollapsed();
            if (isPlus) {
                // Plus：优先原生 widget 值（加载后 ComfyUI 已回填），回退 JSON
                const wp = nativeTextWidget("user_prompt");
                const rd = nativeTextWidget("role_definitions");
                const wpVal = wp ? String(wp.value ?? "") : (s.prompt || "");
                const rdVal = rd ? String(rd.value ?? "") : (s.roles || "");
                promptTa.value = wpVal;
                rolesTa.value = rdVal;
                if (wp) { wp.hidden = true; wp.computeSize = () => [0, -4]; }
                if (rd) { rd.hidden = true; rd.computeSize = () => [0, -4]; }
            } else {
                promptTa.value = s.prompt;
                rolesTa.value = s.roles;
            }
            renderThumbs();
        },
        isCollapsed: () => libCollapsed,
        // Plus 原生文本框获得焦点时接入 @补全（inputEl 懒创建，由全局 focusin 钩子发现后调用）
        attachNativeMention: (ta) => {
            if (ta.dataset.h3MentionHooked === "1") { lastActiveTa = ta; return; }
            ta.dataset.h3MentionHooked = "1";
            attachMentionTo(ta, true);
            lastActiveTa = ta;
        },
    };
}

// ============================================================
// 附加 widget 到节点
// ============================================================
// ComfyUI 的 DOM overlay 用 (widget.width ?? node.width) - 2*margin 计算面板宽度，
// 不写 widget.width 时面板宽度完全取决于前端当帧状态（曾出现只占节点左半边、右侧全空）。
// 这里显式把宽度钉成节点宽度，外部写成旧值/半宽时也能自愈。
function syncDomWidgetWidth(node) {
    const w = node?.widgets?.find(x => x.name === DOM_WIDGET_NAME);
    if (!w) return;
    const fullW = node.size?.[0];
    if (!fullW) return;
    if (w.width !== fullW) w.width = fullW;
}

function attachWidget(node, isPlus) {
    const dataWidget = node.widgets?.find(w => w.name === DATA_WIDGET);
    if (!dataWidget) {
        console.warn("[MiniMax H3] Data widget not found:", DATA_WIDGET);
        return;
    }

    dataWidget.hidden = true;
    dataWidget.computeSize = () => [0, -4];

    if (node.widgets?.some(w => w.name === DOM_WIDGET_NAME)) return;

    const dom = createWidgetDOM(node, isPlus);
    const domWidget = node.addDOMWidget(
        "h3_materials_view",
        DOM_WIDGET_NAME,
        dom.element,
        {
            serialize: false,
            hideOnZoom: false,
            // 不传 getHeight → ComfyUI 将 DOM widget 视为 canGrow，自动填满节点剩余空间
            getMinHeight: () => (dom.isCollapsed?.() ? LIB_MIN_COLLAPSED : LIB_MIN_EXPANDED),
            // 每帧自愈宽度（只在值不对时写，代价极小）
            onDraw: (w) => {
                if (!w) return;
                const fullW = node.size?.[0];
                if (fullW && w.width !== fullW) w.width = fullW;
            },
        }
    );

    if (domWidget) {
        domWidget._h3_dom = dom;
        syncDomWidgetWidth(node);

        // rAF 节流（只做一次 settle，不再每帧 setSize）
        let _rafPending = false;
        const scheduleAutoSize = () => {
            if (_rafPending) return;
            _rafPending = true;
            requestAnimationFrame(() => {
                _rafPending = false;
                dom.autoSize();
            });
        };

        // 挂载后等首帧绘制（last_y 就绪）+ 字体/换行稳定后各校正一次
        scheduleAutoSize();
        setTimeout(scheduleAutoSize, 120);
        // 最后一次 settle 时按"已稳定宽度"重算文本框高度（宽度未变则不做事）
        setTimeout(() => { scheduleAutoSize(); dom.refitTexts?.(); }, 400);

        // 内容变化才重排：按三个内容区块的"自然高度"签名去抖。
        // 不观察 DOM widget 自身（它的高度随节点高度变化，纳入观察会与 setSize 形成反馈抖动）
        const contentSig = () => (dom.contentSections?.() || [])
            .map(sec => `${Math.round(sec.offsetHeight)}x${Math.round(sec.offsetWidth)}`)
            .join("|");
        if (window.ResizeObserver) {
            let lastSig = contentSig();
            const ro = new ResizeObserver(() => {
                const sig = contentSig();
                if (sig === lastSig) return;
                lastSig = sig;
                scheduleAutoSize();
            });
            for (const sec of dom.contentSections?.() || []) {
                if (sec instanceof HTMLElement) ro.observe(sec);
            }
        }
    }

    console.log("[MiniMax H3] Widget attached successfully");
}

// ============================================================
// H3 Studio Plus 三档下拉（prev_ref_seconds / prev_ref_scale）
// 后端保持 STRING（后端 combo 会硬校验 Value not in list，旧工作流保存的
// 纯数字值会直接验证失败），由前端把控件替换为下拉。
// 约定：档位标签中第一个数字即生效值，与后端 _parse_tier_value 正则解析对应。
// ============================================================
const PLUS_NODE_NAME = "LP-MiniMaxH3StudioPlus";
const PLUS_TIERS = {
    prev_ref_seconds: {
        values: ["高 · 2s（39帧）", "中 · 1s（22帧）", "低 · 0.5s（5帧）"],
        defaultValue: "中 · 1s（22帧）",
        tierOf: (v) => (v >= 1.5 ? 0 : v >= 0.75 ? 1 : 2),
    },
    prev_ref_scale: {
        values: ["高 · 1.0（原分辨率）", "中 · 0.5（半面积）", "低 · 0.35（约0.4MP）"],
        // 与后端 INPUT_TYPES 默认值保持一致（minimax_h3_prompt.py: prev_ref_scale="中 · 0.5（半面积）"）
        defaultValue: "中 · 0.5（半面积）",
        tierOf: (v) => (v >= 0.75 ? 0 : v >= 0.4 ? 1 : 2),
    },
};

function plusTierIndex(cfg, rawValue) {
    const s = String(rawValue ?? "");
    const idx = cfg.values.indexOf(s);
    if (idx >= 0) return idx;
    const m = s.match(/-?\d*\.?\d+/);
    if (!m) return cfg.values.indexOf(cfg.defaultValue);
    return cfg.tierOf(parseFloat(m[0]));
}

function upgradePlusTierWidgets(node) {
    if (!node.widgets) return;
    for (const name of Object.keys(PLUS_TIERS)) {
        const cfg = PLUS_TIERS[name];
        const w = node.widgets.find((x) => x.name === name);
        if (!w || w.type === "combo") continue;
        const idx = node.widgets.indexOf(w);
        const label = cfg.values[plusTierIndex(cfg, w.value)];
        node.widgets.splice(idx, 1);
        const combo = node.addWidget("combo", name, label, () => {}, { values: cfg.values.slice() });
        // addWidget 追加到末尾，挪回原位保持 widgets_values 顺序兼容旧存档
        node.widgets.splice(node.widgets.indexOf(combo), 1);
        node.widgets.splice(idx, 0, combo);
    }
}

function normalizePlusTierWidgets(node) {
    if (!node.widgets) return;
    for (const name of Object.keys(PLUS_TIERS)) {
        const cfg = PLUS_TIERS[name];
        const w = node.widgets.find((x) => x.name === name);
        if (!w || cfg.values.includes(w.value)) continue;
        w.value = cfg.values[plusTierIndex(cfg, w.value)];
    }
}

// ============================================================
// Plus：原生多行文本框高度钉死（内容驱动 + min/max 区间）
//
// Plus 的 user_prompt / role_definitions 是 ComfyUI 原生 customtext DOM widget
// （addMultilineWidget → DOMWidgetImpl，内部是 <textarea>）。DOMWidgetImpl.computeLayoutSize()
// 未给 getMaxHeight 时返回 maxHeight=undefined，LGraphNode._arrangeWidgets 会把它当作
// "可增长 widget"，用 distributeSpace 把节点剩余高度全部分给它们。
// 于是：素材多一行 → autoSizeNode 把节点加高 → 剩余空间变大 → 文本框被越拉越高（正反馈）。
//
// 这里把这两个 widget 的 minHeight/maxHeight 同时钉成"内容高度（夹在区间内）"，
// 使其 allocation 固定、不再吸收节点剩余高度；超出 max 的部分由 textarea 内部滚动。
// Studio 用的是自绘 textarea（由 fitTextHeight 控制），没有原生 widget，故必须分路径。
// ============================================================
const PLUS_TEXT_LIMITS = {
    user_prompt: { min: 120, max: 220 },
    role_definitions: { min: 96, max: 150 },
};
// DomWidgets.vue: 覆盖层高度 = widget.computedHeight - widget.margin*2（margin 默认 10）
const DOM_WIDGET_MARGIN = 10;
// 历史异常尺寸一次性纠正阈值（仅加载后做一次；之后用户拖拽完全自由）
const PLUS_HEAL_EXTRA_H = 800;

// 测量原生 textarea 的内容高度（被缓存；宽度变化或 input 时失效）
function measureNativeTextHeight(ta, minH, maxH) {
    try {
        if (!ta || !ta.isConnected) return minH;
        const w = ta.clientWidth;
        if (w <= 0) return minH;                       // 覆盖层未挂载/不可见：用下限
        if (ta._h3FitW === w && typeof ta._h3FitH === "number") return ta._h3FitH;
        // 必须临时置 auto 再量，否则 scrollHeight 会被当前（可能已被拉高的）高度撑住
        const prev = ta.style.height;
        ta.style.height = "auto";
        const border = ta.offsetHeight - ta.clientHeight;
        const need = ta.scrollHeight + border;
        ta.style.height = prev;
        const h = Math.max(minH, Math.min(need, maxH));
        ta._h3FitW = w;
        ta._h3FitH = h;
        return h;
    } catch {
        return minH;
    }
}

function clearNativeTextCache(node) {
    for (const name of Object.keys(PLUS_TEXT_LIMITS)) {
        const w = node?.widgets?.find((x) => x.name === name);
        const ta = w?.element || w?.inputEl;
        if (!ta) continue;
        delete ta._h3FitH;
        delete ta._h3FitW;
    }
}

// 把原生文本框的布局高度钉成"内容高度 + 上下 margin"，可重复调用（幂等）
function pinPlusTextWidgets(node) {
    if (!node?.widgets) return;
    for (const [name, lim] of Object.entries(PLUS_TEXT_LIMITS)) {
        const w = node.widgets.find((x) => x.name === name);
        if (!w || !w.computeLayoutSize) continue;      // 不是 DOM widget（旧版前端）：不处理
        const ta = w.element || w.inputEl;
        if (!ta) continue;
        if (w._h3PinnedEl === ta) continue;            // 已钉过且 widget 未被替换
        w._h3PinnedEl = ta;
        w.options = w.options || {};
        const allocation = () => measureNativeTextHeight(ta, lim.min, lim.max) + DOM_WIDGET_MARGIN * 2;
        w.options.getMinHeight = allocation;
        w.options.getMaxHeight = allocation;
        // 输入时内容可能变长/变短：失效缓存并请求一次重排（_arrangeWidgets 在绘制时执行）
        ta.addEventListener("input", () => {
            delete ta._h3FitH;
            delete ta._h3FitW;
            node.graph?.setDirtyCanvas?.(false, true);
        });
    }
}

// 历史异常尺寸一次性纠正：旧 bug 存下的节点高度远超内容时，加载后收回一次。
// 只在 Plus 生效；拖拽/后续布局不受影响（grow-only 依旧）。
function healPlusNodeHeight(node) {
    if (!node || node._h3PlusSized) return;
    node._h3PlusSized = true;
    setTimeout(() => {
        try {
            node.setDirtyCanvas?.(true);
            const dw = node.widgets?.find((x) => x.name === DOM_WIDGET_NAME);
            const natural = dw?._h3_dom?.naturalHeight?.();
            const cur = node.size?.[1] || 0;
            if (!natural || !cur) return;              // 未挂载/不可见：不判断
            if (cur - natural > PLUS_HEAL_EXTRA_H && cur > natural * 1.5) {
                node.setSize([node.size[0], natural]);
                console.log("[MiniMax H3] Plus heal saved height:", cur, "->", natural);
            }
        } catch {}
    }, 500);
}

// 注册扩展
// ============================================================
app.registerExtension({
    name: "comfy.minimax_h3_prompt.widget",

    init() {
        // 给 H3_OUTPUT 管道类型添加连线颜色
        if (LiteGraph.link_type_colors) {
            LiteGraph.link_type_colors["H3_OUTPUT"] = "#c084fc";
        }
    },

    async beforeRegisterNodeDef(nodeType, nodeData) {
        const nodeName = nodeData.name || "";
        if (!TARGET_NODES.includes(nodeName)) return;

        console.log("[MiniMax H3] Target node found:", nodeName);
        const isPlus = nodeName === PLUS_NODE_NAME;

        const origOnNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = origOnNodeCreated?.apply(this, arguments);
            try {
                attachWidget(this, isPlus);
                if (isPlus) upgradePlusTierWidgets(this);
                // 兜底默认尺寸（宽度只在此设一次；高度由 autoSizeNode 仅在内容更高时增长）
                if (this.size && this.size[0] < NODE_DEFAULT_W) {
                    this.setSize([NODE_DEFAULT_W, this.size[1] || NODE_DEFAULT_H]);
                }
                syncDomWidgetWidth(this);
            } catch (e) {
                console.error("[MiniMax H3] attachWidget failed:", e);
            }
            return result;
        };

        // 宽度只在创建时兜底设置一次；不再用 computeSize 夹最小宽度，
        // 否则会把"最小宽 820"写进布局系统，用户拖窄后会被宿主拉回
        const origOnResize = nodeType.prototype.onResize;
        nodeType.prototype.onResize = function (size) {
            const result = origOnResize?.apply(this, arguments);
            try {
                // 节点宽度变化时同步 DOM widget 宽度（overlay 宽度 = widget.width ?? node.width）
                syncDomWidgetWidth(this);
                // overlay 宽度下一帧才生效 → 等两帧再按新宽度重算 textarea 高度
                const self = this;
                requestAnimationFrame(() => requestAnimationFrame(() => {
                    const dw = self.widgets?.find(x => x.name === DOM_WIDGET_NAME);
                    dw?._h3_dom?.refitTexts?.();
                }));
            } catch (e) {
                console.error("[MiniMax H3] sync widget width failed:", e);
            }
            return result;
        };

        const origOnConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function (info) {
            const result = origOnConfigure?.apply(this, arguments);
            try {
                if (!this.widgets?.some(w => w.name === DOM_WIDGET_NAME)) {
                    attachWidget(this, isPlus);
                }
                const domW = this.widgets?.find(w => w.name === DOM_WIDGET_NAME);
                // 加载后恢复保存尺寸，并同步 DOM widget 宽度（避免半宽/旧值残留）
                syncDomWidgetWidth(this);
                // refresh → renderThumbs → autoSizeNode：仅在内容高于当前高度时增高
                if (domW?._h3_dom) {
                    domW._h3_dom.refresh();
                    domW._h3_dom.autoSize?.();
                    // 加载后宽度可能和保存值不同：等两帧按实际宽度重算文本框高度
                    const dom = domW._h3_dom;
                    requestAnimationFrame(() => requestAnimationFrame(() => dom.refitTexts?.()));
                }
                // 旧存档的纯数字值（"1.0"/"0.35"等）在 widgets_values 应用后归一为档位标签
                if (isPlus) normalizePlusTierWidgets(this);
            } catch (e) {
                console.error("[MiniMax H3] onConfigure refresh failed:", e);
            }
            return result;
        };
    },
});

// ============================================================
// Plus 原生文本框 @补全接入：原生 widget 的 textarea（inputEl）是懒创建的，
// 无法在 onNodeCreated 时挂事件，改为捕获阶段 focusin 全局监听、
// 焦点出现时反查归属 widget 并接入对应节点的素材面板逻辑
// ============================================================
document.addEventListener("focusin", (e) => {
    try {
        const ta = e.target;
        if (!ta || ta.tagName !== "TEXTAREA" || ta.dataset.h3MentionHooked === "1") return;
        const nodes = app.graph?._nodes || [];
        for (const n of nodes) {
            const w = (n.widgets || []).find((x) => x.inputEl === ta);
            if (!w) continue;
            if (w.name !== "user_prompt" && w.name !== "role_definitions") return;
            const domW = (n.widgets || []).find((x) => x.name === DOM_WIDGET_NAME && x._h3_dom);
            if (domW?._h3_dom?.attachNativeMention) domW._h3_dom.attachNativeMention(ta);
            return;
        }
    } catch (err) {
        console.error("[MiniMax H3] native mention focusin hook failed:", err);
    }
}, true);
