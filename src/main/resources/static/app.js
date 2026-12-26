/* ---------------------------------------------------------------------
   Talk to Textbook 前端逻辑(原生 JS,无框架)

   它只干三件事:
     1. 把用户输入(文字 / 一批图片)塞进 HTTP 请求
     2. 把响应渲染成气泡 —— 文字提问走 SSE 流式(边生成边显示,可中途停止),
        图片提问仍走老的一次性接口
     3. 管好"待发送图片"这份小状态(选、压缩、删、发)
   业务全在后端 —— 前端就是个"遥控器"。
   --------------------------------------------------------------------- */

const messagesEl = document.getElementById('messages');
const formEl = document.getElementById('ask-form');
const questionEl = document.getElementById('question');
const imagesEl = document.getElementById('images');
const pickLabel = document.getElementById('pickLabel');
const previewsEl = document.getElementById('previews');
const thumbsEl = document.getElementById('thumbs');
const imgCountEl = document.getElementById('imgCount');
const previewMsgEl = document.getElementById('previewMsg');
const clearBtn = document.getElementById('clearImages');
const webSearchToggle = document.getElementById('webSearch');
const sendBtn = document.getElementById('send');
const stopBtn = document.getElementById('stop');
const convListEl = document.getElementById('convList');
const newConvBtn = document.getElementById('newConv');

/* Shared line icons; labels and user content remain text nodes. */
function setDeskIcon(element, name, label) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'desk-icon'); svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '/study-icons.svg?v=20261024#' + name);
    svg.appendChild(use); element.replaceChildren(svg);
    element.setAttribute('aria-label', label);
    if (element.tagName !== 'BUTTON') element.setAttribute('role', 'img');
}
pickLabel.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ' ') && !pickLabel.classList.contains('disabled')) {
        event.preventDefault(); imagesEl.click();
    }
});

/* ---------------- 可调参数 ---------------- */

const MAX_IMAGES = 10;                       // 一次最多几张(和后端 AgentController.MAX_IMAGES 保持一致)
const MAX_RAW_BYTES = 20 * 1024 * 1024;      // 单张原图上限 20MB
const MAX_EDGE = 2560;                       // 压缩后长边上限(像素)
const JPEG_QUALITY = 0.95;                   // 压缩质量
const KEEP_AS_IS_BYTES = 512 * 1024;         // 又小又不超长边的图,不折腾,原样发

/**
 * 待发送的图片。每一项 = { file: File(压缩后的), url: 预览用的 objectURL }
 * ⚠️ url 是 URL.createObjectURL 产生的,**不用了必须 revoke**,否则内存泄漏。
 */
let picked = [];
let imageProcessing = 0;
let generating = false;

/** 正在进行的流式请求:非 null 就说明"正在生成",用它来防重复提交 / 实现停止。 */
let streamCtrl = null;
let activeUserOp = null;
function beginUserOp() {
    const op = { epoch: authEpoch, navigation };
    activeUserOp = op;
    return op;
}
function opAlive(op) {
    return op && activeUserOp === op && op.epoch === authEpoch && op.navigation === navigation && identityReady;
}

/* ---------------- 通用对话框(重命名 / 删除确认) ----------------

   以前直接用 window.prompt / window.confirm —— 样式完全不能控,跟页面两个画风。
   这里做一个小对话框:白底卡片 + 主题蓝按钮(破坏性操作用红)。
   回车 = 确定、Esc / 点灰底 / 关闭 = 取消。两种用法:

     要用户填字:const name = await uiDialog({ title, input: '原名字', okText: '保存' })
                 → 返回字符串(确定)或 null(取消 / 关掉)
     只确认一下:const ok   = await uiDialog({ title, text, okText: '删除', danger: true })
                 → 返回 true / false
   ------------------------------------------------------------------ */

const uiModal = document.getElementById('uiModal');
const uiTitleEl = document.getElementById('uiTitle');
const uiTextEl = document.getElementById('uiText');
const uiInputEl = document.getElementById('uiInput');
const uiOkBtn = document.getElementById('uiOk');
const uiCancelBtn = document.getElementById('uiCancel');
const uiCloseBtn = document.getElementById('uiClose');

/** 当前这次对话的"收尾":确定/取消/Esc/点灰底都走它 —— 保证 Promise 只结算一次。 */
let uiSettle = null;

function uiDialog({ title, text = '', input = null, okText = '确定', danger = false }) {
    uiTitleEl.textContent = title;
    uiTextEl.textContent = text;
    uiTextEl.style.overflowY = 'auto';
    uiTextEl.style.overflowWrap = 'anywhere';
    uiTextEl.hidden = !text;
    uiInputEl.hidden = input === null;
    uiInputEl.value = input ?? '';
    uiOkBtn.textContent = okText;
    uiOkBtn.classList.toggle('danger', !!danger);
    uiModal.hidden = false;
    if (input !== null) { uiInputEl.focus(); uiInputEl.select(); }

    return new Promise(resolve => {
        uiSettle = (ok) => {
            uiSettle = null;
            uiModal.hidden = true;
            resolve(ok ? (input !== null ? uiInputEl.value.trim() : true)
                       : (input !== null ? null : false));
        };
    });
}

function uiClose(ok) { if (uiSettle) uiSettle(ok); }

uiOkBtn.addEventListener('click', () => uiClose(true));
uiCancelBtn.addEventListener('click', () => uiClose(false));
uiCloseBtn.addEventListener('click', () => uiClose(false));
uiModal.addEventListener('click', (e) => { if (e.target === uiModal) uiClose(false); });   // 点灰底 = 取消
uiInputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); uiClose(true); } });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !uiModal.hidden) uiClose(false); });

/* ---------------- 会话状态 ---------------- */

/** 当前会话 id:存在 localStorage,刷新页面还停在原来那个框 */
let CONV_STORAGE_KEY = 'fa.conversationId';
let currentConversationId = null;
// 三个序号分别保护用户选择、侧栏刷新、正文重绘。A → B → A 时仅比较 id 不够。
let navigation = 0, listRequest = 0, threadRequest = 0;
let threadReady = false;
let authEpoch = 0;
let authUserId = null;
let identityReady = false;
let identityCheckTask = null;
class IdentityChangedError extends Error {
    constructor() { super('身份已切换，丢弃旧结果'); this.name = 'IdentityChangedError'; }
}

function clearPrivateDom() {
    clearPicked();
    for (const id of ['messages','convList','kb','thumbs','question',
        'coreText','memList','memScope','memScopeHint','noteList','noteDetail']) {
        const el = document.getElementById(id);
        if (el) {
            if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') el.value = '';
            else el.replaceChildren();
        }
    }
    document.querySelectorAll('button, input, textarea, form').forEach(el => {
        if (el.closest('.desk-actions')) return;
        el.disabled = true;
    });
    for (const id of ['memoryModal','notebookModal','noteModal']) {
        const el = document.getElementById(id);
        if (el) el.hidden = true;
    }
    noteSelectMode = false;
    noteSelected.clear();
    currentNoteId = null;
    document.body.classList.add('identity-invalid');
}

let balanceTimer, balanceRequest = 0;
function clearBalance() {
    clearInterval(balanceTimer);
    balanceTimer = null;
    balanceRequest++;
    const notice = document.getElementById('balanceNotice');
    if (notice) notice.hidden = true;
}
async function checkBalanceNotice() {
    const notice = document.getElementById('balanceNotice');
    if (!notice || !identityReady || document.hidden || !balanceTimer) return;
    const request = ++balanceRequest;
    const epoch = authEpoch;
    let state;
    try {
        const res = await authFetch('/api/admin/accounts/balance', {cache:'no-store'});
        state = res.ok ? (await res.json()).state : 'unknown';
    } catch (_) {
        state = 'unknown';
    }
    if (request !== balanceRequest || epoch !== authEpoch || !identityReady) return;
    const labels = {
        low: 'DeepSeek 余额偏低，前往管理后台查看 ↗',
        empty: 'DeepSeek 余额不足，充值后可继续提问。查看详情 ↗',
        unknown: '暂时查不到 DeepSeek 余额，前往管理后台重查 ↗'
    };
    const label = labels[state];
    notice.hidden = !label;
    notice.dataset.state = state;
    document.getElementById('balanceLink').textContent = label || '';
}
function bumpAuthEpoch(redirect = false) {
    clearBalance();
    authEpoch++;
    navigation++;
    threadReady = false;
    identityReady = false;
    authUserId = null;
    webSearchToggle.checked = false;
    if (streamCtrl) streamCtrl.abort();
    streamCtrl = null;
    clearPrivateDom();
    if (redirect) redirectToLogin();
}

function webSearchStorageKey() {
    return 'fa.webSearch.' + authUserId;
}

webSearchToggle.addEventListener('change', () => {
    if (!identityReady) return;
    localStorage.setItem(webSearchStorageKey(), webSearchToggle.checked ? '1' : '0');
});

function notifyAuthChange() {
    try {
        localStorage.setItem('fa.authSignal', String(Date.now()) + ':' + Math.random());
    } catch (_) {}
}

async function initUserStorage() {
    const startEpoch = authEpoch;
    try {
        const res = await window.fetch('/api/auth/me', {headers: {'Accept': 'application/json'}});
        if (!res.ok) throw new Error('身份确认失败');
        const me = await res.json();
        if (startEpoch !== authEpoch) return false;
        if (!me.authenticated || !me.userId) throw new Error('身份未确认');
        authUserId = me.userId;
        const adminLink = document.getElementById('adminLink');
        if (adminLink) adminLink.hidden = me.role !== 'ADMIN';
        webSearchToggle.checked = localStorage.getItem(webSearchStorageKey()) === "1";
        CONV_STORAGE_KEY = 'fa.conversationId.' + authUserId;
        currentConversationId = localStorage.getItem(CONV_STORAGE_KEY);
        localStorage.removeItem('fa.conversationId');
        authEpoch++;
        identityReady = true;
        if (me.role === 'ADMIN') {
            balanceTimer = setInterval(checkBalanceNotice, 60000);
            checkBalanceNotice();
        }
        notifyAuthChange();
        return true;
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        bumpAuthEpoch();
        document.body.classList.add('identity-invalid');
        return false;
    }
}
let defaultConversationId = 'default';

/* ---- 📝 存笔记(勾选模式)状态 ---- */
let noteSelectMode = false;          // 是否正处在「勾选提问」模式
let noteSelected = new Set();        // 勾中的消息下标(只可能是 role=user 的)
let noteSavedThisRound = false;      // 这一轮勾选里已经保存过了吗(决定退出时要不要问)

const GREETING = '你好!我是教材问答助手。直接提问,或者上传题目图片(一次最多 10 张)—— 我会自己去知识库里查资料,再回答你。新对话默认独立记忆,想另起一个话题就点左上角「＋ 新建」。';

/* ---------------- 小工具 ---------------- */

function escapeHtml(s) {
    return (s ?? '').replace(/[&<>"']/g,
        c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 兜底显示(不渲染 Markdown/公式时的"老样子"):纯文本 + 换行。 */
function plainTextHtml(src) {
    return escapeHtml(String(src ?? '')).replace(/\n/g, '<br>');
}

function addBubble(className, html) {
    const div = document.createElement('div');
    div.className = 'bubble ' + className;
    div.innerHTML = html;
    messagesEl.appendChild(div);
    scrollToBottom(true);
    return div;
}

/**
 * 滚到底部。
 *
 * `force = false`(流式边生成边滚时用)只在**人本来就贴着底部**时才滚 ——
 * 否则你正往回翻历史,一条 delta 就把你拽回最底下,什么也看不成。
 */
function scrollToBottom(force) {
    const slack = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    if (force || slack < 80) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function showQuestionError(bubble, err) {
    const message = err.message || '';
    bubble.textContent = err instanceof TypeError || /^(Failed to fetch|NetworkError|Load failed)/i.test(message)
        ? '连接中断，请检查网络后重试。'
        : message || '这次没能完成回答，请稍后重试。';
    checkBalanceNotice();
}

async function readError(res) {
    try {
        const j = await res.json();
        return typeof j.error === 'string' ? j.error : '请求未完成，请稍后重试。';
    } catch {
        return res.status === 413 ? '上传内容过大，请缩小图片或减少张数。' : '服务暂时不可用，请稍后重试。';
    }
}

let hintTimer = null;
function setHint(text) {
    previewMsgEl.textContent = text || '';
    clearTimeout(hintTimer);
    if (text) hintTimer = setTimeout(() => { previewMsgEl.textContent = ''; }, 5000);
}

/** 生成中:藏起"提问"、亮出"停止",防止重复提交。 */
function setStreaming(on) {
    generating = on;
    sendBtn.disabled = on || imageProcessing > 0 || !identityReady || !threadReady;
    stopBtn.hidden = !on;
}

/* ---------------- 数学公式 + Markdown 渲染 ----------------

   模型是按 Markdown + LaTeX 输出的(`**粗体**`、`- 列表`、`$$\Delta\varphi=...$$` 都是)。
   浏览器不认这两样,直接显示就满屏 `**` 和 `$$` —— 这里把它们渲染成真的排版。

   流水线:抠公式 → 转义 → Markdown → 把公式塞回去(交给 KaTeX 渲染)。
   ⚠️ 顺序不能换:公式里 `(\omega_2-\omega_1)` 的下划线会被 Markdown 当成 *斜体*,
      `\varphi` 的反斜杠会被当转义符 —— 必须先把公式抠出来换成占位符,
      等 Markdown 跑完再把占位符换回来。
   --------------------------------------------------------------------- */

const MATH_TOKEN = '@@MATH';
const MATH_DELIMITERS = [
    { open: '$$', close: '$$', display: true },      // 块级公式(独占一行)
    { open: '\\[', close: '\\]', display: true },   // 块级(LaTeX 原生写法)
    { open: '\\(', close: '\\)', display: false },  // 行内
    { open: '$', close: '$', display: false },       // 行内(最常用)
];

/** `$` 太容易误伤(价格、货币),得比 `$$` 多守两道门。 */
function looksLikeMath(text, open, close) {
    if (open !== '$') return true;
    const afterOpen = text[open.length];
    return afterOpen !== undefined && !/\s/.test(afterOpen);   // `$ 5` 不是公式
}

/** 找到合法的收尾位置:`$` 前面不能是空白、后面不能紧跟数字。 */
function findMathEnd(text, from, close) {
    let at = from;
    while (true) {
        const idx = text.indexOf(close, at);
        if (idx < 0) return -1;
        if (close !== '$') return idx;
        const before = text[idx - 1];
        const after = text[idx + 1];
        if (before !== undefined && !/\s/.test(before) && !/^[0-9]/.test(after || ' ')) return idx;
        at = idx + 1;
    }
}

/** 把公式抠成占位符,返回剩下的文本 + 公式清单(含 KaTeX 源码与原文,便于回退)。 */
function extractMath(src) {
    const found = [];
    let out = '';
    let i = 0;
    while (i < src.length) {
        const hit = MATH_DELIMITERS.find(d => src.startsWith(d.open, i)
            && !(i > 0 && src[i - 1] === '\\')              // `\$`、`\\(` 是转义,不是公式
            && looksLikeMath(src.slice(i), d.open, d.close));
        if (!hit) { out += src[i++]; continue; }

        const bodyStart = i + hit.open.length;
        const end = findMathEnd(src, bodyStart, hit.close);
        if (end < 0 || end === bodyStart) { out += src[i++]; continue; }   // 没闭合 / 空公式 → 当普通字符

        out += MATH_TOKEN + found.length + '@@';
        found.push({
            tex: src.slice(bodyStart, end),
            display: hit.display,
            raw: src.slice(i, end + hit.close.length),
        });
        i = end + hit.close.length;
    }
    return { text: out, found };
}

/** 交给 KaTeX;渲染不了就返回 null(由调用方回退显示原文,总比一片红好)。 */
function katexHtml(tex, display) {
    try {
        return window.katex.renderToString(tex, {
            displayMode: display,
            throwOnError: true,      // 抛出来才好回退到原文
            trust: false,            // 不执行 \\htmlClass 之类的危险指令
            strict: false,
        });
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        return null;
    }
}

/**
 * 把代码块 / 行内代码先掩起来。
 *
 * 不是为了渲染 —— 是为了 **别误伤**:
 *   ① ``` 里的 `$$...$$` 是例子,不是公式;
 *   ② `$PATH` 这种行内代码不该被当成公式。
 * 抿完之后立刻恢复原文(交给 Markdown 正常处理代码块),只是「挖公式」那一步看不见它们。
 */
function protectCode(src) {
    const parts = [];
    const text = src.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g, m => {
        parts.push(m);
        return '@@CODE' + (parts.length - 1) + '@@';
    });
    return { text, parts };
}

function restoreCode(text, parts) {
    return text.replace(/@@CODE(\d+)@@/g, (whole, n) => parts[Number(n)] ?? whole);
}

/**
 * Markdown 解析前的转义:**只挡 `<` 和 `&`**。
 * 挡住 `<` 就够把标签堵死(`<script>`、`<img onerror>` 都得从 `<` 开始);
 * 而 `>` 必须留着 —— 否则 `> 引用` 就不是引用块了。
 */
function escapeForMarkdown(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

/** 一段模型输出(含 Markdown + LaTeX)→ 安全可插入的 HTML。 */
function renderRichText(raw) {
    const src = String(raw ?? '');
    if (!src.trim()) return '<p>(空回答)</p>';
    if (!window.marked || !window.katex) return plainTextHtml(src);   // 库没加载上(缓存/文件缺)→ 退化成纯文本,别把回答弄丢

    try {
        const code = protectCode(src);                        // ① 代码块先拿到一边
        const { text, found } = extractMath(code.text);       // ② 抠公式
        const markdownSrc = escapeForMarkdown(restoreCode(text, code.parts));   // ③ 代码放回 + 转义
        let html = window.marked.parse(markdownSrc, { breaks: true, gfm: true });   // ④ Markdown

        // 块级公式会被 Markdown 裹上一层 <p>,拆掉这层壳(katex-display 本身就是块级元素)
        found.forEach((m, i) => {
            if (!m.display) return;
            const token = MATH_TOKEN + i + '@@';
            html = html.replace(new RegExp('<p>\\s*' + token + '\\s*</p>', 'g'), token);
        });

        const links = document.createElement('template');
        links.innerHTML = html;
        links.content.querySelectorAll('a[href]').forEach(link => {
            if (!/^https?:\/\//i.test(link.getAttribute('href'))) {
                link.removeAttribute('href');
            } else {
                link.rel = 'noopener noreferrer';
                link.target = '_blank';
            }
        });
        html = links.innerHTML;
        return html.replace(new RegExp(MATH_TOKEN + '(\\d+)@@', 'g'), (whole, n) => {   // ⑤ 公式换回真排版
            const m = found[Number(n)];
            if (!m) return whole;
            const rendered = katexHtml(m.tex, m.display);
            return rendered !== null ? rendered : escapeHtml(m.raw);
        });
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        // 渲染只是"锦上添花":它炸了不能把答案一起炸掉 → 退回纯文本
        console.warn('[renderRichText] 渲染失败,退化成纯文本', e);
        return plainTextHtml(src);
    }
}

/* ---------------- 渲染回答(含工具轨迹) ---------------- */

function renderAnswer(res) {
    const answer = renderRichText(res.answer || '(空回答)');

    let trace = '<div class="muted small">(这题不需要查资料,直接回答)</div>';
    if (res.trace && res.trace.length) {
        const items = res.trace.map(t => `<li><code>${escapeHtml(t)}</code></li>`).join('');
        trace = `<details class="trace"><summary>它调用了 ${res.trace.length} 次工具(共 ${res.steps} 步)</summary>
                     <ol>${items}</ol></details>`;
    }
    return `<div class="answer rich">${answer}</div>${trace}`;
}

/* ---------------- 图片:压缩 ---------------- */

function loadImageElement(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
        img.src = url;
    });
}

/**
 * 上传前先在浏览器里压一遍:长边超过 MAX_EDGE 就等比缩小,再编成 JPEG。
 * 好处:体积能降 80%+,视觉模型识别更快、请求体更小。
 * 压不动(解码失败等)就原样返回,别让一张图毁掉整批。
 */
async function compressImage(file) {
    try {
        const img = await loadImageElement(file);
        const longEdge = Math.max(img.naturalWidth, img.naturalHeight);
        const scale = Math.min(1, MAX_EDGE / longEdge);
        if (scale === 1 && file.size <= KEEP_AS_IS_BYTES) return file;

        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);

        const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', JPEG_QUALITY));
        if (!blob || blob.size >= file.size) return file;      // 压完反而更大?那就用原图
        const name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
        return new File([blob], name, { type: 'image/jpeg' });
    } catch {
        return file;
    }
}

/* ---------------- 图片:增 / 删 / 渲染 ---------------- */

async function addFiles(list) {
    if (identityCheckTask) await identityCheckTask;
    if (!identityReady) return;
    const epoch = authEpoch;
    let notImage = 0, tooBig = 0, overflow = 0;
    imageProcessing++;
    sendBtn.disabled = true;
    try {
        for (const raw of list) {
            if (epoch !== authEpoch || !identityReady) return;
            if (!raw.type.startsWith('image/')) { notImage++; continue; }
            if (raw.size > MAX_RAW_BYTES) { tooBig++; continue; }
            if (picked.length >= MAX_IMAGES) { overflow++; continue; }

            // 先显示原图，压缩在后台完成；手机从相册返回后即可查看。
            const item = {file:raw, url:URL.createObjectURL(raw)};
            picked.push(item);
            renderPreviews();
            setHint('正在处理图片，点击缩略图可查看大图…');
            const compressed = await compressImage(raw);
            if (epoch !== authEpoch || !identityReady) return;
            if (picked.includes(item)) item.file = compressed; // 已移除的图不会重新出现。
        }
        const msgs = [];
        if (overflow) msgs.push(`最多 ${MAX_IMAGES} 张，有 ${overflow} 张没加进来`);
        if (notImage) msgs.push(`${notImage} 个文件不是图片`);
        if (tooBig) msgs.push(`${tooBig} 张超过 ${Math.round(MAX_RAW_BYTES / 1024 / 1024)}MB`);
        setHint(msgs.join('；'));
        renderPreviews();
    } finally {
        imageProcessing--;
        sendBtn.disabled = !identityReady || !threadReady || generating || imageProcessing > 0;
    }
}

function removeAt(index) {
    const [gone] = picked.splice(index, 1);
    closeStudyImage();
    if (gone) URL.revokeObjectURL(gone.url);        // 删了就把 URL 释放掉
    renderPreviews();
}

function clearPicked() {
    closeStudyImage();
    picked.forEach(p => URL.revokeObjectURL(p.url));
    picked = [];
    renderPreviews();
}

function renderPreviews() {
    thumbsEl.innerHTML = '';
    picked.forEach((item, i) => {
        const box = document.createElement('div');
        box.className = 'thumb';

        const img = document.createElement('img');
        img.src = item.url;
        img.alt = item.file.name;
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'thumb-open';
        open.setAttribute('aria-label', '查看第 ' + (i + 1) + ' 张图片：' + item.file.name);
        open.addEventListener('click', () => openStudyImage(item.url, item.file.name));
        open.appendChild(img);

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'del';
        del.title = '移除这张';
        del.setAttribute('aria-label', '移除第 ' + (i + 1) + ' 张图片');
        del.textContent = '×';
        del.addEventListener('click', () => removeAt(i));

        box.append(open, del);
        thumbsEl.appendChild(box);
    });

    previewsEl.hidden = picked.length === 0;
    imgCountEl.textContent = `${picked.length} / ${MAX_IMAGES}`;
    pickLabel.classList.toggle('disabled', picked.length >= MAX_IMAGES);
    pickLabel.setAttribute('aria-disabled', String(picked.length >= MAX_IMAGES));
}

imagesEl.addEventListener('change', async () => {
    const list = Array.from(imagesEl.files || []);
    imagesEl.value = '';               // 清空,这样再选同一个文件也能触发 change
    if (list.length) await addFiles(list);
});

clearBtn.addEventListener('click', () => { setHint(''); clearPicked(); });

/* ---------------- 会话(对话框) ---------------- */

/** 登录失效统一跳登录页;API 返回 401 时不让页面继续拿半个 JSON。 */
function redirectToLogin() {
    if (location.pathname.endsWith('/login.html')) return;
    location.href = '/login.html';
}

/** 从 XSRF-TOKEN Cookie 取 CSRF token(Spring Security CookieCsrfTokenRepository)。 */
function csrfToken() {
    const prefix = 'XSRF-TOKEN=';
    for (const part of document.cookie.split(';')) {
        const item = part.trim();
        if (item.startsWith(prefix)) {
            return decodeURIComponent(item.substring(prefix.length));
        }
    }
    return '';
}

async function authFetch(url, options) {
    if (identityCheckTask) await identityCheckTask;
    const opts = options ? Object.assign({}, options) : {};
    const method = (opts.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const token = csrfToken();
        const headers = Object.assign({}, opts.headers || {});
        if (token) headers['X-XSRF-TOKEN'] = token;
        if (authUserId && ['/api/conversations', '/api/memory', '/api/notes', '/api/agent']
                .some(p => String(url).startsWith(p))) {
            headers['X-Expected-User-Id'] = authUserId;
        }
        opts.headers = headers;
    }
    if (!identityReady) throw new IdentityChangedError();
    const epochAtStart = authEpoch;
    const res = await window.fetch(url, opts);
    if (identityCheckTask) await identityCheckTask;
    if (epochAtStart !== authEpoch || !identityReady) {
        throw new IdentityChangedError();
    }
    res.__authEpoch = epochAtStart;
    if (res.status === 409 && res.headers.get('X-Identity-Mismatch') === '1') {
        bumpAuthEpoch(true);
        throw new IdentityChangedError();
    }
    if (res.status === 401) {
        redirectToLogin();
        throw new Error('登录已过期，请重新登录');
    }
    if (res.status === 403) {
        throw new Error(await readError(res));
    }
    return res;
}

/** 退出登录是原生表单 POST,也要带 CSRF 隐藏字段。 */
function ensureLogoutCsrf() {
    const token = csrfToken();
    if (!token) return;
    document.querySelectorAll('form[action="/logout"]').forEach(form => {
        if (form.querySelector('input[name="_csrf"]')) return;
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = '_csrf';
        input.value = token;
        form.appendChild(input);
    });
}

/** 统一的 JSON 请求:非 2xx 就把后端给的 {"error":"..."} 抛出来。 */
async function apiJson(url, options) {
    const res = await authFetch(url, options);
    if (!res.ok) throw new Error(await readError(res));
    const data = await res.json();
    if (identityCheckTask) await identityCheckTask;
    if (res.__authEpoch !== authEpoch || !identityReady) throw new IdentityChangedError();
    return data;
}

/** 刷新侧栏只更新列表，切换正文统一由 switchConversation 完成。 */
async function loadConversations() {
    const nav = navigation, request = ++listRequest;
    const valid = () => nav === navigation && request === listRequest && identityReady;
    try {
        const data = await apiJson('/api/conversations');
        if (!valid()) return;
        defaultConversationId = data.defaultId || 'default';
        const convs = data.conversations || [];
        renderConversationList(convs, data.memoryRoots || {});
        return convs;
    } catch (e) {
        if (!valid() || e instanceof IdentityChangedError) return;
        convListEl.textContent = '加载失败:' + e.message;
    }
}

function renderConversationList(convs, roots) {
    const sizes = new Map();
    for (const c of convs) {
        const root = roots[c.id] || c.scopeId || c.id;
        sizes.set(root, (sizes.get(root) || 0) + 1);
    }
    convListEl.innerHTML = '';
    convs.forEach(c => {
        const item = document.createElement('div');
        item.dataset.conversationId = c.id;
        item.className = 'conv-item' + (c.id === currentConversationId ? ' active' : '');

        // 用 textContent 而不是 innerHTML —— 标题是用户自己输入的,不能当 HTML 解析(XSS)
        const title = document.createElement('button');
        title.type = 'button';
        title.className = 'conv-title';
        title.textContent = c.title || '(无标题)';
        title.title = `${c.title || ''}(${c.messageCount} 条)`;
        title.addEventListener('click', () => switchConversation(c.id));

        const tools = document.createElement('span');
        tools.className = 'conv-tools';

        const rename = document.createElement('button');
        rename.type = 'button';
        rename.className = 'mini';
        setDeskIcon(rename, 'edit', '重命名对话');
        rename.title = '重命名';
        rename.addEventListener('click', (e) => { e.stopPropagation(); renameConversation(c); });
        tools.append(rename);

        if (c.id !== defaultConversationId) {          // 默认对话留着兜底,不给删
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'mini danger';
            setDeskIcon(del, 'close', '删除这个对话');
            del.title = '删除这个对话';
            del.addEventListener('click', (e) => { e.stopPropagation(); deleteConversation(c); });
            tools.append(del);
        }

        const badge = [];
        const root = roots[c.id] || c.scopeId || c.id;
        if (sizes.get(root) > 1 || root !== c.id) {         // 长期记忆正和别的对话共用
            const share = document.createElement('span');
            share.className = 'conv-share';
            setDeskIcon(share, 'link', '共用长期记忆');
            share.title = sizes.get(root) > 1 ? '共 ' + sizes.get(root) + ' 个对话使用这份记忆' : '使用已删除对话的记忆';
            badge.push(share);
        }
        item.append(title, ...badge, tools);
        convListEl.appendChild(item);
    });
}

/** 每次切换先移除旧正文和勾选，迟到的成功响应和报错都不能改动新页面。 */
async function switchConversation(id, refreshList = true) {
    if (!identityReady || !id || (id === currentConversationId && threadReady && !noteSelectMode)) return;
    const nav = ++navigation;
    if (noteSelectMode) {
        noteSelectMode = false;
        noteSelected.clear();
        noteSavedThisRound = false;
        renderNoteButton();
    }
    if (streamCtrl) streamCtrl.abort();
    streamCtrl = null;
    activeUserOp = null;
    currentConversationId = id;
    threadReady = false;
    setStreaming(false);
    localStorage.setItem(CONV_STORAGE_KEY, id);
    messagesEl.textContent = '加载中…';
    document.getElementById('memoryLabel').textContent = '记忆';
    for (const row of convListEl.querySelectorAll('.conv-item')) {
        row.classList.toggle('active', row.dataset.conversationId === id);
    }
    if (!memoryModal.hidden) closeMemory();
    if (refreshList) loadConversations();
    await loadThread(id);
    return nav === navigation && threadReady;
}

function renderStoredMessage(m, index) {
    if (m.role === 'user') {
        addUserBubble(m.content, index, m.images);          // 存笔记模式下会带上勾选框
    } else if (m.role === 'assistant') {
        const trace = m.trace || [];
        addBubble('bot', renderAnswer({ answer: m.content, trace, steps: trace.length }));
    }
}

/** 读某个对话的历史,画进消息区(空对话就显示欢迎语)。 */
async function loadThread(id) {
    if (id !== currentConversationId || !identityReady) return false;
    const nav = navigation, request = ++threadRequest;
    const valid = () => nav === navigation && request === threadRequest && id === currentConversationId && identityReady;
    threadReady = false;
    sendBtn.disabled = true;
    let conv;
    try {
        conv = await apiJson('/api/conversations/' + encodeURIComponent(id));
        if (!valid()) return false;
        if (conv.id !== id) throw new Error('会话编号不一致，请重新选择对话');
    } catch (e) {
        if (!valid() || e instanceof IdentityChangedError) return false;
        messagesEl.innerHTML = '';
        addBubble('bot error', '聊天记录读不出来:' + escapeHtml(e.message));
        await fallBackToDefaultConversation(e);
        return false;
    }
    threadReady = true;
    sendBtn.disabled = generating || imageProcessing > 0;
    messagesEl.innerHTML = '';
    const msgs = conv.messages || [];
    if (!msgs.length) {
        addBubble('bot', GREETING);
    } else {
        msgs.forEach((m, i) => renderStoredMessage(m, i));
    }
    loadMemoryCount();
    return true;
}

async function newConversation() {
    const nav = navigation;
    try {
        const created = await apiJson('/api/conversations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        if (nav !== navigation) { loadConversations(); return; }
        if (await switchConversation(created.id)) questionEl.focus();
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('新建对话失败:' + e.message);
    }
}

async function renameConversation(conv) {
    const name = await uiDialog({
        title: '重命名对话',
        input: conv.title || '',
        okText: '保存'
    });
    if (name === null) return;                  // 取消 / 关掉 / 点灰底
    if (!name) return;                          // 空的就不改(别把名字清没了)
    if (name === conv.title) return;            // 名字没变,省一次请求
    try {
        await apiJson('/api/conversations/' + encodeURIComponent(conv.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: name })
        });
        await loadConversations();
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('重命名失败:' + e.message);
    }
}

async function deleteConversation(conv) {
    const ok = await uiDialog({
        title: '删除对话',
        text: `「${conv.title || ''}」里的聊天记录会跟着一起删掉,删了拿不回来。`,
        okText: '删除',
        danger: true
    });
    if (!ok) return;
    try {
        await apiJson('/api/conversations/' + encodeURIComponent(conv.id), { method: 'DELETE' });
        if (conv.id === currentConversationId) {
            await switchConversation(defaultConversationId);
        } else {
            await loadConversations();
        }
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('删除失败:' + e.message);
    }
}

newConvBtn.addEventListener('click', newConversation);

/** 首次进页面:先拿列表(决定停在哪个对话),再画它的记录。 */
async function initConversations() {
    const nav = navigation;
    const convs = await loadConversations();
    if (nav !== navigation || !identityReady) return;
    const id = convs && !convs.some(c => c.id === currentConversationId) ? defaultConversationId : currentConversationId;
    await switchConversation(id || defaultConversationId, false);
}

/* ---------------- 提问 ---------------- */

function bubbleThumbsHtml() {
    // 注意:这里沿用 picked 里的 objectURL,把"所有权"交给气泡里的 <img>();
    // 发出去之后不再 revoke(否则气泡里的图会变空白)。
    const cells = picked.map(p => `<div class="thumb"><img src="${p.url}" alt=""></div>`).join('');
    return `<div class="thumbs">${cells}</div>`;
}

formEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!threadReady) { setHint('请先加载对话再提问'); return; }
    if (noteSelectMode) { setHint('先退出「存笔记」模式,再提问'); return; }
    if (imageProcessing > 0) { setHint('图片还在处理中，请稍候再发送'); return; }
    if (generating || streamCtrl) return;               // 正在生成,别叠着发
    const question = questionEl.value.trim();
    if (!question && !picked.length) return;

    const filesToSend = picked.map(p => p.file);
    const webSearch = !filesToSend.length && webSearchToggle.checked;
    const thumbs = picked.length ? bubbleThumbsHtml() : '';
    addBubble('user', thumbs + (question ? `<div>${escapeHtml(question)}</div>`
                                         : `<div>(${filesToSend.length} 张图片)</div>`));

    // 状态清掉:文字框、待发送数组、缩略图区
    questionEl.value = '';
    picked = [];                       // 不 revoke —— URL 已被上面的气泡接管
    renderPreviews();
    setHint('');

    const submitOp = beginUserOp();
    try {
        if (filesToSend.length) {
            await answerByImages(filesToSend, question);    // 逐张识别后一起回答
        } else if (!window.ReadableStream || !window.TextDecoder) {
            await answerByText(question, webSearch);                   // 浏览器太老,退化成一次性返回
        } else {
            await answerByStream(question, webSearch);
        }
    } finally {
        if (opAlive(submitOp)) loadConversations();      // 首条提问会自动改标题,刷新一下列表
    }
});

/* ---------------- 流式问答(SSE) ---------------- */

/** 把一段 SSE 报文(两个空行之间)解析成 { name, data }。 */
function parseSseEvent(raw) {
    let name = 'message';
    const dataLines = [];
    for (const line of raw.split('\n')) {
        if (!line || line.startsWith(':')) continue;       // ": ping" 是心跳注释,忽略
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') name = value;
        else if (field === 'data') dataLines.push(value);
    }
    if (!dataLines.length) return null;
    const text = dataLines.join('\n');
    try {
        return { name, data: JSON.parse(text) };
    } catch {
        return { name, data: { text } };
    }
}

/** 逐块读响应体,按空行切出事件,喂给 onEvent(name, data)。 */
async function readSse(body, onEvent) {
    const sseEpoch = authEpoch;
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    for (;;) {
        const { value, done } = await reader.read();
        if (identityCheckTask) await identityCheckTask;
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
            const ev = parseSseEvent(buf.slice(0, idx));
            buf = buf.slice(idx + 2);
            if (sseEpoch !== authEpoch) throw new IdentityChangedError();
            if (ev) onEvent(ev.name, ev.data);
        }
    }
    if (buf.trim()) {                                   // 收尾那一条可能没跟空行
        const ev = parseSseEvent(buf);
        if (sseEpoch !== authEpoch) throw new IdentityChangedError();
        if (ev) onEvent(ev.name, ev.data);
    }
}

/* ---- 流式增量渲染:别让人一路看着裸的 `**` 和 `$$` ---- */

const STREAM_RENDER_THROTTLE_MS = 150;   // 两次重画之间最少隔这么久
const STREAM_RENDER_MIN_CHARS = 12;      // 至少又长了这么多字才值得重画一遍

function countOf(text, needle) { return text.split(needle).length - 1; }

/**
 * 现在这段文字能不能安全地渲染?
 *
 * 只守一件事:**别渲染"半截"的块级结构** —— 没闭合的代码块、没闭合的块级公式
 * 会被 Markdown 当成普通文字,把整段排版弄乱。宁可先不重画(继续显示纯文本),
 * 等它闭合了再重画。行内公式(单 `$`)半截没关系:抠不出来就当普通字符显示。
 */
function safeToRenderPartial(text) {
    if (countOf(text, '```') % 2 !== 0) return false;                        // 代码块没闭合
    if (countOf(text, '$$') % 2 !== 0) return false;                         // 块级公式没闭合
    if (countOf(text, '\\[') !== countOf(text, '\\]')) return false;         // \[ 与 \] 不成对
    return true;
}

/**
 * 流式提问:答案边生成边显示,可中途"停止"。
 *
 * 事件:status(进度) / reset(刚才那半句作废) / delta(新正文) / done(最终答案) / error。
 *
 * 正文处理三段式:
 *   ① 每来一条 delta 先按**纯文本**贴上 —— 保证"看得见字在长",不卡顿;
 *   ② 节流(150ms)+ 安全检查后,把已有的文字**重画成排版好的 HTML**(公式、列表都当场成型);
 *   ③ 收到 done(或停止/断线)再整体重画一遍 —— 终稿一定是最准的。
 */
async function answerByStream(question, webSearch) {
    const op = activeUserOp || beginUserOp();
    const bubble = addBubble('bot',
        '<div class="answer"></div><div class="muted small stream-status">正在思考…</div>');
    const answerEl = bubble.querySelector('.answer');
    const statusEl = bubble.querySelector('.stream-status');

    const ctrl = new AbortController();
    streamCtrl = ctrl;
    setStreaming(true);

    let done = null;
    let failure = null;
    let answerText = '';                 // 已收到的正文(原样,未渲染)
    let renderedLen = 0;                 // 上次重画时的长度(用来节流)
    let renderTimer = null;

    const cancelRender = () => {
        if (renderTimer !== null) { clearTimeout(renderTimer); renderTimer = null; }
    };

    /** 把当前已收到的正文重画成排版好的 HTML(不满足条件就什么都不做)。 */
    const flushRender = () => {
        renderTimer = null;
        if (!window.marked || !window.katex) return;               // 库没加载上就老实显示纯文本
        if (answerText.length - renderedLen < STREAM_RENDER_MIN_CHARS
                && !answerText.endsWith('\n')) return;             // 才长了几个字,不值得重画
        if (!safeToRenderPartial(answerText)) return;              // 半截的代码块/公式,等闭合
        try {
            answerEl.classList.add('rich');
            answerEl.innerHTML = renderRichText(answerText);
            renderedLen = answerText.length;
            scrollToBottom();
        } catch (e) {
        if (e instanceof IdentityChangedError) return;
            console.warn('流式重画失败,继续用纯文本', e);
            renderedLen = answerText.length;                       // 别在同一段上反复撞
        }
    };

    const scheduleRender = () => {
        if (renderTimer === null) renderTimer = setTimeout(flushRender, STREAM_RENDER_THROTTLE_MS);
    };

    try {
        const res = await authFetch('/api/agent/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ question, conversationId: currentConversationId, webSearch }),
            signal: ctrl.signal
        });
        if (!res.ok) throw new Error(await readError(res));

        await readSse(res.body, (name, data) => {
            if (!opAlive(op)) return;
            switch (name) {
                case 'delta':
                    answerText += (data.text || '');
                    answerEl.textContent = answerText;          // ① 先把字贴上
                    statusEl.textContent = '';
                    statusEl.classList.add('done');
                    scheduleRender();                          // ② 再考虑重画成排版
                    break;
                case 'reset':                       // 那一轮其实是要调工具,吐出来的不算
                    cancelRender();
                    answerText = '';
                    renderedLen = 0;
                    answerEl.textContent = '';
                    answerEl.classList.remove('rich');
                    statusEl.classList.remove('done');
                    break;
                case 'status':
                    statusEl.textContent = data.text || '';
                    break;
                case 'done':
                    done = data;
                    break;
                case 'error':
                    failure = new Error(data.message || '服务端出错');
                    break;
            }
            scrollToBottom();
        });

        if (!opAlive(op)) return;
        if (failure) throw failure;
        cancelRender();                             // 别让迟到的重画盖掉终稿

        bubble.className = 'bubble bot';
        if (done) {
            bubble.innerHTML = renderAnswer(done);      // ③ 用最终答案重画一遍(带工具轨迹)
        } else {
            // 没收到 done 就断了(网络/服务重启):把已生成的部分留着(尽量排版),说清楚就行
            if (answerText) {
                answerEl.classList.add('rich');
                answerEl.innerHTML = renderRichText(answerText);
            }
            statusEl.textContent = '(连接中断,以上是已经生成的部分)';
        }
        scrollToBottom(true);
    } catch (err) {
        cancelRender();
        if (err instanceof IdentityChangedError || !opAlive(op)) return;
        if (err.name === 'AbortError') {
            if (answerText && window.marked && window.katex) {      // 停下来了也把已有的部分排版一下
                try {
                    answerEl.classList.add('rich');
                    answerEl.innerHTML = renderRichText(answerText);
                } catch (e) {
        if (e instanceof IdentityChangedError) return; /* 保留半截纯文本 */ }
            }
            statusEl.textContent = '(已停止生成)';
            statusEl.classList.add('done');
            return;                                     // 半截答案留着,不当错误处理
        }
        bubble.className = 'bubble bot error';
        showQuestionError(bubble, err);
        await fallBackToDefaultConversation(err);
    } finally {
        cancelRender();
        if (streamCtrl === ctrl) streamCtrl = null;
        if (opAlive(op)) setStreaming(false);
    }
}

/** 一次性问答(老接口):浏览器不支持流式读取时的退路。 */
async function answerByText(question, webSearch) {
    const op = activeUserOp || beginUserOp();
    const bubble = addBubble('bot thinking', '正在思考…');
    setStreaming(true);
    try {
        const result = await askText(question, webSearch);
        if (!opAlive(op)) return;
        bubble.className = 'bubble bot';
        bubble.innerHTML = renderAnswer(result);
    } catch (err) {
        if (err instanceof IdentityChangedError || !opAlive(op)) return;
        bubble.className = 'bubble bot error';
        showQuestionError(bubble, err);
        await fallBackToDefaultConversation(err);
    } finally {
        if (opAlive(op)) setStreaming(false);
    }
}

/** 图片问答:逐张识别要花时间,这里用"已等待 Ns"当进度(那条链路还没做流式)。 */
async function answerByImages(filesToSend, question) {
    const op = activeUserOp || beginUserOp();
    const bubble = addBubble('bot thinking', '正在思考…');
    const startedAt = Date.now();
    const timer = setInterval(() => {
        if (!opAlive(op)) return;
        const secs = Math.round((Date.now() - startedAt) / 1000);
        bubble.textContent = `正在识别 ${filesToSend.length} 张图…已等待 ${secs}s (大约需要 ${filesToSend.length * 12} 秒)`;
    }, 1000);

    setStreaming(true);
    try {
        const mode = document.getElementById('readMode').value;
        const result = mode === 'fast' ? await askImages(filesToSend, question)
            : await reviewedImages(filesToSend, question, op, msg => {
                clearInterval(timer);
                bubble.textContent = msg;
            });
        if (!opAlive(op)) return;
        if (!result) {
            bubble.className = 'bubble bot';
            bubble.textContent = '已取消解答，本次提问未加入对话记录。';
            return;
        }
        bubble.className = 'bubble bot';
        bubble.innerHTML = renderAnswer(result);
    } catch (err) {
        if (err instanceof IdentityChangedError || !opAlive(op)) return;
        bubble.className = 'bubble bot error';
        showQuestionError(bubble, err);
        await fallBackToDefaultConversation(err);
    } finally {
        clearInterval(timer);
        if (opAlive(op)) setStreaming(false);
    }
}

/** 会话在后端被删了(比如另一个标签页删的)-> 悄悄回落到默认对话,别让人卡死。 */
async function fallBackToDefaultConversation(err) {
    if (!String(err && err.message).includes('会话不存在')) return;
    if (currentConversationId !== defaultConversationId) await switchConversation(defaultConversationId);
}

stopBtn.addEventListener('click', () => {
    if (streamCtrl) streamCtrl.abort();      // 断开连接;服务端察觉连接断了会停下
});

/* ---------------- 两个接口调用 ---------------- */

async function askText(question, webSearch) {
    return apiJson('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, conversationId: currentConversationId, webSearch })
    });
}

async function reviewedImages(files, question, op, progress) {
    const conversationId = currentConversationId;
    const alive = () => opAlive(op) && conversationId === currentConversationId;
    const images = [];
    const auto = document.getElementById('readMode').value === 'auto';
    for (const file of files) {
        const label = '第 ' + (images.length + 1) + ' / ' + files.length + ' 张';
        const read = async name => {
            if (!alive()) throw new IdentityChangedError();
            const data = new FormData();
            if (name) data.append('name', name);
            else data.append('file', file);
            data.append('conversationId', conversationId);
            return apiJson('/api/agent/read-image', { method: 'POST', body: data });
        };
        progress('正在转写' + label + '…');
        const first = await read();
        if (!alive()) return null;
        progress('正在核对' + label);
        const text = await reviewReading(file, first.text, label, auto, alive, () => read(first.name));
        if (!text || !alive()) return null;
        images.push({ name: first.name, text });
    }
    progress('正在根据核对后的题目解答…');
    return apiJson('/api/agent/solve-images', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, question, images })
    });
}

// 仅消除公式排版差异，保留正文、运算符、上下标及多位数的分组。
function readingKey(raw) {
    const { text, found } = extractMath(raw.trim());
    return JSON.stringify([text, found.map(({ tex }) => {
        if (/\\(?:text|verb|operatorname)|%/.test(tex)) return tex;
        return tex.replace(/([_^])\s*\{([a-zA-Z0-9])\}/g, '$1$2')
            .match(/\\[a-zA-Z]+|\\.|[^\s]/gu)?.filter(t => !['\\displaystyle', '\\,', '\\;'].includes(t));
    })]);
}

function reviewReading(file, initial, label, auto, alive, reread) {
    const dialog = document.createElement('dialog');
    dialog.id = 'mathReview';
    dialog.setAttribute('aria-label', '核对题目');
    dialog.innerHTML = '<div class="reviewBody"><strong></strong> · 点图片放大'
        + '<div class="photo"><img alt="上传的题目"></div>'
        + '<label>核对题目，可直接修改<textarea rows="4" maxlength="16000"></textarea></label>'
        + '<div class="rendered"></div><div class="alternative" hidden><b>复核结果</b>'
        + '<div class="rendered"></div><button>采用复核结果</button></div></div>'
        + '<footer><div class="notice" role="status"></div><div class="actions">'
        + '<button autofocus class="cancel">取消</button><button class="pause">暂停</button>'
        + '<button class="retry">重新识别</button><button class="accept">确认继续</button></div></footer>';
    const get = selector => dialog.querySelector(selector);
    const input = get('textarea'), img = get('img'), notice = get('.notice');
    const pause = get('.pause'), retry = get('.retry'), alt = get('.alternative');
    const url = URL.createObjectURL(file);
    img.src = url;
    input.value = initial;
    get('strong').textContent = label;
    document.body.append(dialog);
    return new Promise(resolve => {
        let done = false, busy = false, seconds = 10, running = auto, touched = false;
        function finish(value) {
            if (done) return;
            done = true;
            clearInterval(timer);
            dialog.remove();
            URL.revokeObjectURL(url);
            resolve(value);
        }
        function stop(message) {
            running = false;
            pause.hidden = true;
            notice.textContent = message;
        }
        function hold() {
            touched = true;
            stop('已暂停自动提交，请核对后确认。');
        }
        function render() {
            get('.rendered').innerHTML = renderRichText(input.value);
            get('.accept').disabled = !input.value.trim() || input.value.length > 16000;
        }
        function countdown() {
            notice.textContent = seconds + ' 秒后自动复核，结果一致将继续。复核另计 1 次识图。';
        }
        async function check(automatic) {
            if (busy || done || !alive()) return;
            busy = retry.disabled = true;
            stop('正在复核原图，可随时修改或取消…');
            try {
                const other = await reread();
                if (done || !alive()) return;
                const same = readingKey(input.value) === readingKey(other.text);
                if (automatic && same && !touched && !document.hidden && !other.text.includes('待确认'))
                    return finish(input.value.trim());
                alt.hidden = same;
                if (!same) {
                    get('.alternative .rendered').innerHTML = renderRichText(other.text);
                    get('.alternative button').onclick = () => {
                        input.value = other.text;
                        alt.hidden = true;
                        render();
                        stop('已采用复核结果，请确认。');
                    };
                }
                stop(same ? '两次结果一致，请手动确认。' : '两次结果不同，请对照下方复核结果，修改后再确认。');
            } catch (err) {
                if (!alive() || err instanceof IdentityChangedError) return finish(null);
                stop('复核失败，已保留原文。可手动确认或重试。');
            } finally {
                busy = retry.disabled = false;
            }
        }
        const timer = setInterval(() => {
            if (!alive()) return finish(null);
            if (!running || document.hidden) return;
            if (--seconds <= 0) check(true);
            else countdown();
        }, 1000);
        get('.cancel').onclick = () => finish(null);
        dialog.oncancel = e => { e.preventDefault(); finish(null); };
        get('.accept').onclick = () => finish(input.value.trim());
        retry.onclick = () => check(false);
        pause.onclick = hold;
        img.onclick = () => { hold(); img.classList.toggle('large'); };
        input.onfocus = hold;
        input.oninput = () => { hold(); render(); };
        render();
        if (!auto || initial.includes('待确认') || get('.accept').disabled)
            stop('请核对后确认。重新识别另计 1 次识图。');
        else countdown();
        if (dialog.showModal) dialog.showModal();
        else dialog.setAttribute('open', '');
    });
}

async function askImages(files, question) {
    const fd = new FormData();
    files.forEach(f => fd.append('files', f));     // 字段名统一叫 files(可重复)
    if (question) fd.append('question', question);
    fd.append('conversationId', currentConversationId);   // 记到当前这个框里
    // 注意:用 FormData 时千万不要自己设 Content-Type,
    //       浏览器会自动带上 multipart 的 boundary
    const res = await authFetch('/api/agent', { method: 'POST', body: fd });
    if (!res.ok) throw new Error(await readError(res));
    const data = await res.json();
    if (identityCheckTask) await identityCheckTask;
    if (res.__authEpoch !== authEpoch || !identityReady) throw new IdentityChangedError();
    return data;
}

/* ---------------- 知识库概览 ---------------- */

async function loadKnowledge() {
    const box = document.getElementById('kb');
    try {
        const data = await apiJson('/api/knowledge?sample=5');
        const sources = (data.sources || []).map(escapeHtml).join('、') || '(空)';
        const sample = (data.sample || []).map(s => `<li>${escapeHtml(s)}</li>`).join('');
        box.innerHTML = `<div class="stat"><b>${data.count}</b> 条知识点</div>
                         <div class="muted small">来源:${sources}</div>
                         <ul class="sample">${sample}</ul>`;
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        box.textContent = '加载失败:' + e.message;
    }
}

/* ---------------- 长期记忆:看得见、改得动、删得掉 ---------------- */

const openMemoryBtn = document.getElementById('openMemory');
const memoryModal = document.getElementById('memoryModal');
const closeMemoryBtn = document.getElementById('closeMemory');
const memTextEl = document.getElementById('memText');
const memAddBtn = document.getElementById('memAdd');
const memListEl = document.getElementById('memList');
const memSummaryEl = document.getElementById('memSummary');
const memExportBtn = document.getElementById('memExport');
const memForgetBtn = document.getElementById('memForgetAll');
const memScopeEl = document.getElementById('memScope');
const memScopeHintEl = document.getElementById('memScopeHint');
const coreTextEl = document.getElementById('coreText');
const coreCountEl = document.getElementById('coreCount');
const coreSaveBtn = document.getElementById('coreSave');
const memHistoryEl = document.getElementById('memHistory');
const memConflictsEl = document.getElementById('memConflicts');
const memConflictCountEl = document.getElementById('memConflictCount');
const memConflictListEl = document.getElementById('memConflictList');

/** 记忆接口都要带上“当前会话”(后端按它找记忆域)。 */
function memQuery() {
    let q = 'conversationId=' + encodeURIComponent(currentConversationId || '');
    if (memHistoryEl && memHistoryEl.checked) {
        q += '&includeInactive=true';
    }
    return q;
}

/** 核心档案:全局一份,每轮注入。 */
async function loadCoreMemory() {
    try {
        const data = await apiJson('/api/memory/core');
        coreTextEl.value = data.text || '';
        coreCountEl.textContent = `${(data.text || '').length} / ${data.maxChars}`;
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        coreCountEl.textContent = '读不出来:' + e.message;
    }
}

async function saveCoreMemory() {
    const text = coreTextEl.value.trim();
    try {
        const data = await apiJson('/api/memory/core', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text })
        });
        coreTextEl.value = data.text || '';
        coreCountEl.textContent = `${(data.text || '').length} / ${data.maxChars}`;
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('没保存:' + e.message);
    }
}

/** 核心档案冲突:只提示,不自动改档案;用户自己决定改档案还是忽略。 */
async function loadConflicts() {
    if (!memConflictsEl) return;
    try {
        const data = await apiJson('/api/memory/conflicts');
        const list = data.conflicts || [];
        memConflictCountEl.textContent = list.length ? `(${list.length})` : '';
        memConflictsEl.hidden = list.length === 0;
        memConflictListEl.innerHTML = '';
        list.forEach(c => {
            const row = document.createElement('div');
            row.className = 'mem-conflict-item';

            const text = document.createElement('span');
            text.className = 'text';
            text.textContent = c.candidateText || '';
            text.title = '自动提炼和核心档案对不上;改完档案或点忽略即可';

            const edit = document.createElement('button');
            edit.type = 'button';
            edit.className = 'mini';
            edit.textContent = '去改档案';
            edit.addEventListener('click', () => {
                coreTextEl.focus();
                coreTextEl.scrollIntoView({ block: 'nearest' });
            });

            const ignore = document.createElement('button');
            ignore.type = 'button';
            ignore.className = 'mini';
            ignore.textContent = '忽略';
            ignore.addEventListener('click', () => dismissConflict(c));

            row.append(text, edit, ignore);
            memConflictListEl.appendChild(row);
        });
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        memConflictsEl.hidden = true;
    }
}

async function dismissConflict(c) {
    try {
        await apiJson('/api/memory/conflicts/' + encodeURIComponent(c.id), { method: 'DELETE' });
        await loadConflicts();
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('没忽略:' + e.message);
    }
}

function formatTime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 按钮上那个条数:加载失败也不打扰用户,静静退成不带数字的样子。 */
async function loadMemoryCount() {
    const nav = navigation;
    try {
        const data = await apiJson('/api/memory?' + memQuery());
        if (nav !== navigation) return;
        document.getElementById('memoryLabel').textContent = `记忆（${data.count || 0}）`;
    } catch {
        if (nav !== navigation) return;
        document.getElementById('memoryLabel').textContent = '记忆';
    }
}

function renderMemories(list) {
    memListEl.innerHTML = '';
    if (!list.length) {
        memListEl.innerHTML = '<p class="muted small">这个对话还没记住什么。</p>';
        return;
    }
    list.forEach(m => {
        const row = document.createElement('div');
        row.className = 'mem-item';

        // 记忆正文是用户/模型产出的自由文本 —— 一律 textContent,绝不当 HTML 解析(XSS)
        const text = document.createElement('span');
        text.className = 'mem-text';
        text.textContent = m.text;
        text.title = `${m.origin === 'user' ? '你亲手记的' : '助手提炼的'} · ${formatTime(m.createdAt)}`;

        const active = !m.status || m.status === 'active';
        if (!active) {
            row.classList.add('inactive');
            const badge = document.createElement('span');
            badge.className = 'mem-status';
            badge.textContent = m.status === 'deleted' ? '已删除' : '已覆盖';
            row.append(text, badge);
            memListEl.appendChild(row);
            return;
        }

        const pin = document.createElement('button');
        pin.type = 'button';
        pin.className = 'mini' + (m.pinned ? ' pinned' : '');
        setDeskIcon(pin, 'pin', m.pinned ? '取消固定记忆' : '固定记忆');
        pin.setAttribute('aria-pressed', String(!!m.pinned));
        pin.title = m.pinned ? '已钉住(不会被自动清理)—— 点一下取消' : '点一下钉住(不会被自动清理)';
        pin.addEventListener('click', () => togglePin(m));

        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'mini';
        setDeskIcon(edit, 'edit', '修改记忆');
        edit.title = '改一下';
        edit.addEventListener('click', () => editMemory(m));

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'mini danger';
        setDeskIcon(del, 'close', '删除这条记忆');
        del.title = '删掉这条';
        del.addEventListener('click', () => deleteMemory(m));

        const tools = document.createElement('span');
        tools.className = 'mem-tools';
        tools.append(edit, del);

        row.append(pin, text, tools);
        memListEl.appendChild(row);
    });
}

async function loadMemories() {
    const nav = navigation;
    memListEl.textContent = '加载中…';
    try {
        const data = await apiJson('/api/memory?' + memQuery());
        if (nav !== navigation) return;
        renderMemories(data.memories || []);
        document.getElementById('memoryLabel').textContent = `记忆（${data.count || 0}）`;
        if (memSummaryEl) memSummaryEl.textContent = data.count
            ? `当前对话已保存 ${data.count} 条记忆`
            : '当前对话还没有保存的记忆。';
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        memListEl.textContent = '读不出来:' + e.message;
    }
}

async function addMemory() {
    const text = memTextEl.value.trim();
    if (!text) return;
    try {
        await apiJson('/api/memory', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ conversationId: currentConversationId, text })
        });
        memTextEl.value = '';
        await loadMemories();
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('没记上:' + e.message);
    }
}

async function patchMemory(m, body) {
    try {
        await apiJson('/api/memory/' + encodeURIComponent(m.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(Object.assign({ conversationId: currentConversationId }, body))
        });
        await loadMemories();
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('没改成:' + e.message);
    }
}

function togglePin(m) {
    return patchMemory(m, { pinned: !m.pinned });
}

function editMemory(m) {
    const text = window.prompt('改成:', m.text || '');
    if (text === null) return;                    // 点了取消
    const clean = text.trim();
    if (!clean || clean === m.text) return;
    return patchMemory(m, { text: clean, pinned: m.pinned });
}

async function deleteMemory(m) {
    if (!window.confirm('删掉这条记忆?')) return;
    try {
        await apiJson('/api/memory/' + encodeURIComponent(m.id) + '?' + memQuery(), { method: 'DELETE' });
        await loadMemories();
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('没删掉:' + e.message);
    }
}

/**
 * 记忆域:这个对话的长期记忆是“自己一份”,还是跟另一个对话<b>共用</b>一份。
 *
 * 共享 = 指向同一份存档(不做复制同步),所以那边加一条、这边立刻也能看到;
 * 拆开时只是改指向,已共享的那份留在原处(不会把别人的记忆搬走)。
 */
let groupRequest = 0;
function groupNames(group) {
    return group.members.map(m => '「' + (m.title || m.id) + '」').join('、');
}

async function loadMemoryScope() {
    const me = currentConversationId, nav = navigation, request = ++groupRequest;
    const valid = () => request === groupRequest && nav === navigation && identityReady;
    memScopeEl.disabled = memForgetBtn.disabled = true;
    memScopeEl.replaceChildren();
    memScopeHintEl.textContent = '正在核对共享范围…';
    try {
        const [data, group] = await Promise.all([
            apiJson('/api/conversations'),
            apiJson('/api/memory/group?conversationId=' + encodeURIComponent(me))
        ]);
        if (!valid()) return;
        const root = group.scopeId;
        const shared = group.members.length > 1;
        const source = root === me && shared;
        const joined = root !== me;
        const ownLabel = source ? '本对话提供共享记忆' : joined ? '仅解除共享，恢复独立记忆' : '独立记忆';
        memScopeEl.add(new Option(ownLabel, ''));
        for (const c of data.conversations || []) {
            if (c.id === me || (c.id !== root && group.members.some(m => m.id === c.id))) continue;
            memScopeEl.add(new Option('和「' + (c.title || c.id) + '」共用', c.id));
        }
        if (joined && !Array.from(memScopeEl.options).some(o => o.value === root)) {
            memScopeEl.add(new Option('沿用已删除对话的记忆', root));
        }
        memScopeEl.value = joined ? root : '';
        const names = groupNames(group);
        memScopeHintEl.textContent = shared
            ? '共 ' + group.members.length + ' 个对话使用同一份记忆。' + names + '。修改和删除会影响所有成员。'
            : joined ? '仅此对话仍使用原共享记忆。' : '本对话的记忆独立保存。';
        if (source) {
            memScopeHintEl.append(' 如只想解除共享，请切到加入共享的对话，选择「仅解除共享」。');
        }
        memForgetBtn.textContent = shared ? '清空整组记忆' : '忘掉全部';
        memScopeEl.disabled = memForgetBtn.disabled = false;
    } catch (e) {
        if (valid() && !(e instanceof IdentityChangedError)) memScopeHintEl.textContent = '无法核对共享范围，已暂停清空。' + e.message;
    }
}

memScopeEl.addEventListener('change', async () => {
    const target = memScopeEl.value;
    memScopeEl.disabled = memForgetBtn.disabled = true;
    try {
        await apiJson('/api/conversations/' + encodeURIComponent(currentConversationId) + '/memory-scope', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scopeId: target || null })
        });
        await loadConversations();        // 侧栏那条链子标记要跟着变
        await loadMemoryScope();
        await loadMemories();
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('没改成:' + e.message);
        await loadMemoryScope();
    }
});

function openMemory() {
    if (!threadReady) { setHint('请先加载对话'); return; }
    memoryModal.hidden = false;
    memTextEl.focus();
    loadMemories();
    loadMemoryScope();
    loadCoreMemory();
    loadConflicts();
}

function closeMemory() {
    memoryModal.hidden = true;
}

openMemoryBtn.addEventListener('click', openMemory);
document.getElementById('openMemoryTop')?.addEventListener('click', openMemory);
// 深链接:/#memory 直接打开记忆抽屉(方便截图/收藏)
if (location.hash === '#memory') {
    setTimeout(openMemory, 300);
}
closeMemoryBtn.addEventListener('click', closeMemory);
memAddBtn.addEventListener('click', addMemory);
coreSaveBtn.addEventListener('click', saveCoreMemory);
memHistoryEl.addEventListener('change', loadMemories);
memTextEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addMemory(); }
});
memoryModal.addEventListener('click', (e) => { if (e.target === memoryModal) closeMemory(); });   // 点遮罩关闭
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !memoryModal.hidden) closeMemory(); });

memExportBtn.addEventListener('click', () => {
    // 后端带了 Content-Disposition,浏览器会当附件直接下载,这里就用最土也最稳的跳转
    window.location = '/api/memory/export?' + memQuery();
});

memForgetBtn.addEventListener('click', async () => {
    const nav = navigation, me = currentConversationId;
    const valid = () => nav === navigation && identityReady && !memoryModal.hidden;
    memForgetBtn.disabled = memScopeEl.disabled = true;
    try {
        const query = 'conversationId=' + encodeURIComponent(me);
        const group = await apiJson('/api/memory/group?' + query);
        if (!valid()) return;
        const shared = group.members.length > 1;
        const ok = await uiDialog({
            title: shared ? '确认清空整组记忆？' : '确认清空记忆？',
            text: '将清空 ' + group.members.length + ' 个对话使用的长期记忆。' + groupNames(group)
                 + '。聊天记录保留，已清空的记忆无法撤销。' + (shared ? '若只想解除共享，请取消。' : ''),
            okText: shared ? '确认清空整组' : '确认清空',
            danger: true
        });
        if (!ok || !valid()) return;
        await apiJson('/api/memory?' + query + '&confirmation=' + encodeURIComponent(group.confirmation), { method: 'DELETE' });
        if (valid()) await loadMemories();
    } catch (e) {
        if (valid() && !(e instanceof IdentityChangedError)) window.alert('未清空。' + e.message);
    } finally {
        if (valid()) await loadMemoryScope();
    }
});

/* ---------------- 📝 存笔记 / 📒 笔记本 ----------------

   用法:点「存笔记」→ 消息区里每条「你问过的问题」旁边出现勾选框 →
   勾几个 → 点「保存」→ 存进笔记本;再点「存笔记」= 退出。
   勾了但没保存就退出 → 问一句「要不要保存」。
   ------------------------------------------------------------------ */

const noteBtn = document.getElementById('noteBtn');
const noteSaveBtn = document.getElementById('noteSave');
const openNotebookBtn = document.getElementById('openNotebook');
const notebookModal = document.getElementById('notebookModal');
const closeNotebookBtn = document.getElementById('closeNotebook');
const noteListEl = document.getElementById('noteList');
const noteExportBtn = document.getElementById('noteExport');
const noteModal = document.getElementById('noteModal');
const closeNoteBtn = document.getElementById('closeNote');
const noteDetailEl = document.getElementById('noteDetail');

let currentNoteId = null;

/** 带「可勾选」能力的用户气泡:勾选模式下旁边多一个勾选框。 */
function addUserBubble(text, index, images) {
    const div = document.createElement('div');
    div.className = 'bubble user';
    if (noteSelectMode && typeof index === 'number') {
        div.classList.add('selectable');
        div.dataset.idx = String(index);
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'pick-box';
        box.checked = noteSelected.has(index);
        box.addEventListener('change', () => {
            if (box.checked) noteSelected.add(index);
            else noteSelected.delete(index);
            renderNoteButton();
        });
        div.appendChild(box);
    }
    if (images && images.length) {
        const strip = document.createElement('div');
        strip.className = 'thumbs';
        images.forEach((src, i) => {
            if (!String(src).startsWith('/api/images/')) return;
            const thumb = document.createElement('button');
            thumb.type = 'button';
            thumb.className = 'thumb';
            thumb.title = '查看已发送图片';
            const img = document.createElement('img');
            img.src = src; img.alt = `已发送图片 ${i + 1}`;
            thumb.appendChild(img);
            thumb.addEventListener('click', () => window.openStudyImage?.(src, `已发送图片 ${i + 1}`));
            strip.appendChild(thumb);
        });
        div.appendChild(strip);
    }
    const body = document.createElement('div');
    body.className = 'bubble-body';
    body.innerHTML = escapeHtml(String(text ?? ''));
    div.appendChild(body);
    messagesEl.appendChild(div);
    scrollToBottom(true);
    return div;
}

function renderNoteButton() {
    if (!noteSelectMode) {
        document.getElementById('noteButtonLabel').textContent = '存笔记';
        noteBtn.classList.remove('active');
        noteSaveBtn.hidden = true;
        return;
    }
    document.getElementById('noteButtonLabel').textContent = noteSelected.size ? `已完成(${noteSelected.size})` : '已完成';
    noteBtn.classList.add('active');
    noteSaveBtn.hidden = noteSelected.size === 0;
    noteSaveBtn.textContent = `保存 (${noteSelected.size})`;
}

async function toggleNoteSelect() {
    if (noteSelectMode) { await exitNoteSelect(true); return; }
    if (!threadReady) return;
    if (generating || streamCtrl) { setHint('等这次回答生成完,再存笔记'); return; }
    noteSelectMode = true;
    noteSelected = new Set();
    noteSavedThisRound = false;
    if (!await loadThread(currentConversationId) || !noteSelectMode) return;
    renderNoteButton();
    setHint('勾选你想存下来的提问,再点「保存」;再点「存笔记」= 退出');
}

/**
 * 退出勾选模式。
 *
 * @param askWhenDirty 勾了但没保存 → 弹框问一句「要不要保存」
 */
async function exitNoteSelect(askWhenDirty) {
    if (!noteSelectMode) return;
    const nav = navigation;
    if (askWhenDirty && noteSelected.size > 0 && !noteSavedThisRound) {
        const save = await uiDialog({
            title: '还没保存',
            text: `你还勾着 ${noteSelected.size} 个问题没有保存。点「确定」存进笔记本;点「取消」= 不保存退出。`,
            okText: '保存'
        });
        if (nav !== navigation) return;
        if (save) await saveNotes();
        if (nav !== navigation) return;
    }
    noteSelectMode = false;
    noteSelected = new Set();
    noteSavedThisRound = false;
    await loadThread(currentConversationId);
    renderNoteButton();
}

async function saveNotes() {
    if (!noteSelectMode || !threadReady) return;
    const nav = navigation;
    const indexes = Array.from(noteSelected).sort((a, b) => a - b);
    if (!indexes.length) return;
    try {
        const res = await apiJson('/api/notes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ conversationId: currentConversationId, indexes })
        });
        if (nav !== navigation || !noteSelectMode) return;
        noteSavedThisRound = true;
        setHint(`已存入笔记本 ${res.savedCount} 条`
            + (res.skippedCount ? `(跳过重复 ${res.skippedCount} 条)` : ''));
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('存笔记失败:' + e.message);
    }
}

async function openNotebook() {
    notebookModal.hidden = false;
    noteListEl.innerHTML = '加载中…';
    try {
        const data = await apiJson('/api/notes');
        renderNoteList(data.notes || []);
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        noteListEl.innerHTML = '<p class="muted small">读不出来:' + escapeHtml(e.message) + '</p>';
    }
}

function closeNotebook() { notebookModal.hidden = true; }

function renderNoteList(notes) {
    noteListEl.innerHTML = '';
    if (!notes.length) {
        noteListEl.innerHTML = '<p class="muted small">还没有笔记。在对话里点「存笔记」勾几个问题试试。</p>';
        return;
    }
    notes.forEach(n => {
        const row = document.createElement('div');
        row.className = 'note-row';

        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'note-open';
        open.innerHTML = `<span class="note-q">${escapeHtml(n.question)}</span>`
            + `<span class="note-meta muted small">${n.answerCount} 条回答 · ${formatTime(n.savedAt)}</span>`;
        open.addEventListener('click', () => openNote(n.id));

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'note-del';
        del.title = '删除这条笔记';
        del.setAttribute('aria-label', '删除');
        del.textContent = '×';
        del.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteNoteById(n.id);
        });

        row.appendChild(open);
        row.appendChild(del);
        noteListEl.appendChild(row);
    });
}

async function openNote(id) {
    noteModal.hidden = false;
    noteDetailEl.innerHTML = '加载中…';
    currentNoteId = id;
    try {
        const n = await apiJson('/api/notes/' + encodeURIComponent(id));
        const images = (n.images || []).filter(src => String(src).startsWith('/api/images/'));
        const imageHtml = images.length
            ? `<div class="thumbs">${images.map((src, i) =>
                `<button type="button" class="thumb" data-note-image="${escapeHtml(src)}" title="查看图片"><img src="${escapeHtml(src)}" alt="笔记图片 ${i + 1}"></button>`).join('')}</div>`
            : '';
        const answers = (n.answers || []).map(a =>
            '<div class="note-answer">'
            + renderAnswer({ answer: a.text, trace: a.trace, steps: (a.trace || []).length })
            + `<div class="muted small">${formatTime(a.at)}</div></div>`).join('');
        noteDetailEl.innerHTML =
            `<h3 class="note-q-h">${escapeHtml(n.question)}</h3>`
            + `<p class="muted small">存于 ${formatTime(n.savedAt)}</p>`
            + imageHtml
            + (answers || '<p class="muted small">这条问题当时还没有回答。</p>');
        noteDetailEl.querySelectorAll('[data-note-image]').forEach(button => {
            button.addEventListener('click', () => window.openStudyImage?.(button.dataset.noteImage, '笔记图片'));
        });
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        noteDetailEl.innerHTML = '<p class="muted small">读不出来:' + escapeHtml(e.message) + '</p>';
    }
}

function closeNote() { noteModal.hidden = true; }

async function deleteNoteById(id) {
    const ok = await uiDialog({ title: '删除笔记', text: '删了就真没了。', okText: '删除', danger: true });
    if (!ok) return;
    try {
        await apiJson('/api/notes/' + encodeURIComponent(id), { method: 'DELETE' });
        if (currentNoteId === id) closeNote();      // 正开着它的详情就一并关掉
        await openNotebook();                       // 列表立即刷新
    } catch (e) {
        if (e instanceof IdentityChangedError) return;
        window.alert('删除失败:' + e.message);
    }
}

noteBtn.addEventListener('click', toggleNoteSelect);
noteSaveBtn.addEventListener('click', async () => {
    const nav = navigation;
    await saveNotes();
    if (nav === navigation) await exitNoteSelect(false);
});
openNotebookBtn.addEventListener('click', openNotebook);
closeNotebookBtn.addEventListener('click', closeNotebook);
notebookModal.addEventListener('click', (e) => { if (e.target === notebookModal) closeNotebook(); });
closeNoteBtn.addEventListener('click', closeNote);
noteModal.addEventListener('click', (e) => { if (e.target === noteModal) closeNote(); });
noteExportBtn.addEventListener('click', () => { window.location = '/api/notes/export'; });   // 后端带 Content-Disposition,直接当附件下载
document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!noteModal.hidden) closeNote();
    else if (!notebookModal.hidden) closeNotebook();
});

ensureLogoutCsrf();
document.querySelectorAll('form[action="/logout"]').forEach(form => {
    form.addEventListener('submit', () => {
        notifyAuthChange();
        bumpAuthEpoch();
        if (streamCtrl) streamCtrl.abort();
    });
});
function recheckIdentity() {
    if (identityCheckTask) return identityCheckTask;
    if (!identityReady) return Promise.resolve(false);
    const expectedUser = authUserId, startEpoch = authEpoch;
    // focus / 从相册返回只核对账号；同一账号保留草稿、图片和当前回答。
    const task = (async () => {
        try {
            const r = await window.fetch('/api/auth/me', {cache:'no-store', headers:{'Accept':'application/json'}});
            const me = r.ok ? await r.json() : null;
            if (startEpoch !== authEpoch) return false;
            if (!me || !me.authenticated || me.userId !== expectedUser) {
                bumpAuthEpoch(true);
                return false;
            }
            return true;
        } catch (_) {
            if (startEpoch === authEpoch) bumpAuthEpoch(true);
            return false;
        }
    })();
    identityCheckTask = task;
    task.finally(() => { if (identityCheckTask === task) identityCheckTask = null; });
    return task;
}
window.addEventListener('pageshow', (event) => {
    if (!identityReady) return;
    if (event.persisted) {
        // 从浏览器前进后退缓存恢复时，先隐藏旧页面。普通相册返回仍保留草稿和选图。
        const epoch = authEpoch;
        const checking = recheckIdentity();
        identityReady = false;
        document.body.hidden = true;
        checking.then(ok => {
            if (!ok || epoch !== authEpoch) return;
            identityReady = true;
            document.body.hidden = false;
            sendBtn.disabled = !threadReady || generating || imageProcessing > 0;
        });
    } else if (document.visibilityState === 'visible') {
        recheckIdentity();
    }
});
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && identityReady) recheckIdentity().then(ok => { if (ok) checkBalanceNotice(); });
});
window.addEventListener('focus', () => {
    if (identityReady) recheckIdentity();
});
window.addEventListener('storage', (event) => {
    if (event.key === 'fa.authSignal' && identityReady) recheckIdentity();
});
(function unusedOldPageshow() {
    if (false) {
        window.fetch('/api/auth/me', {headers: {'Accept': 'application/json'}})
            .then(r => r.ok ? r.json() : null)
            .then(me => {
                if (!me || !me.authenticated || me.userId !== authUserId) {
                    bumpAuthEpoch(true);
                }
            }).catch(() => bumpAuthEpoch(true));
    }
});
(function setupMobileDrawer() {
    const drawer = document.getElementById('mobileDrawer');
    const backdrop = document.getElementById('mobileBackdrop');
    const content = document.getElementById('drawerContent');
    const menu = document.getElementById('mobileMenu');
    const close = document.getElementById('closeDrawer');
    const main = document.querySelector('main');
    const convs = main && main.querySelector('aside.convs');
    const side = main && main.querySelector('aside.side');
    const chat = main && main.querySelector('section.chat');
    if (!drawer || !backdrop || !content || !menu || !main || !convs || !side || !chat) return;
    const media = window.matchMedia('(max-width: 860px)');
    let open = false;

    function setOpen(next) {
        if (!media.matches) next = false;
        open = next;
        drawer.hidden = !open;
        backdrop.hidden = !open;
        document.body.classList.toggle('drawer-open', open);
        menu.setAttribute('aria-expanded', String(open));
        if (open) close.focus();
    }

    function syncLayout() {
        if (media.matches) {
            if (!content.contains(convs)) content.append(convs, side);
        } else {
            if (content.contains(convs)) {
                main.insertBefore(convs, chat);
                main.insertBefore(side, chat.nextSibling);
            }
            setOpen(false);
        }
    }

    menu.addEventListener('click', () => setOpen(!open));
    close.addEventListener('click', () => setOpen(false));
    backdrop.addEventListener('click', () => setOpen(false));
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && open) setOpen(false);
    });
    // 点新建/记忆/笔记本/对话/外链后自动收起抽屉。
    content.addEventListener('click', event => {
        if (event.target.closest('a, button, .conv-item')) setOpen(false);
    });
    if (typeof media.addEventListener === 'function') media.addEventListener('change', syncLayout);
    else media.addListener(syncLayout);
    syncLayout();
})();

initUserStorage().then(ok => { if (ok) { loadKnowledge(); initConversations(); } else bumpAuthEpoch(true); });
