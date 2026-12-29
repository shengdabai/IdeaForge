/* IdeaForge Dashboard v2.0.0 — zero-dependency, DOM-safe UI (no raw HTML injection). */

const groupsEl = document.getElementById('groups');
const countEl = document.getElementById('count');
const emptyEl = document.getElementById('empty');
const statusEl = document.getElementById('status');
const qEl = document.getElementById('q');
const inpEl = document.getElementById('inp');
const engineEl = document.getElementById('engine');
const goEl = document.getElementById('go');
const cancelBtn = document.getElementById('cancelBtn');
const retryGenBtn = document.getElementById('retryGenBtn');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const totalPagesEl = document.getElementById('totalPages');
const totalCategoriesEl = document.getElementById('totalCategories');
const visiblePagesEl = document.getElementById('visiblePages');
const loadingBanner = document.getElementById('loadingBanner');
const offlineBanner = document.getElementById('offlineBanner');
const authBanner = document.getElementById('authBanner');
const onboardingBanner = document.getElementById('onboardingBanner');
const errorBanner = document.getElementById('errorBanner');
const errorBannerText = document.getElementById('errorBannerText');
const retryLoadBtn = document.getElementById('retryLoadBtn');
const loadSeedBtn = document.getElementById('loadSeedBtn');
const retryOnlineBtn = document.getElementById('retryOnlineBtn');
const genTimerEl = document.getElementById('genTimer');
const themeToggleBtn = document.getElementById('themeToggle');

const DEFAULT_CATEGORY = '炼金成品';
const BATCH_SIZE = 60;
const SEARCH_DEBOUNCE_MS = 150;
const DRAFT_STORAGE_KEY = 'ideaforge:draft';
const THEME_STORAGE_KEY = 'ideaforge:theme';

const groupState = new Map();
const groupLimit = new Map();
let allPages = [];
let isGenerating = false;
let activeTaskId = '';
let activeAbortController = null;
let timerInterval = null;
let searchDebounceTimer = null;
let isComposingSearch = false;
let isComposingInput = false;
let profileReady = true;
let loadFailed = false;

let dashboardToken = new URLSearchParams(location.hash.slice(1)).get('forge-token') || '';
if (dashboardToken && typeof history !== 'undefined' && typeof history.replaceState === 'function') {
  history.replaceState(null, '', location.pathname + location.search);
}

const SEED = [{
  slug: 'golden-reference',
  title: 'IdeaForge · 黄金范本 Golden Reference',
  type: 'demo',
  source: '示例 / demo',
  tags: ['IdeaForge', 'demo', '深度分析', '可视化'],
  category: DEFAULT_CATEGORY,
  createdAt: '2026-01-01',
  htmlPath: 'templates/golden.html',
}];

function safeStorageGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch (_) {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch (_) {
    // Ignore storage quota or privacy mode errors.
  }
}

function safeStorageRemove(key) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  } catch (_) {
    // Ignore storage errors.
  }
}

function toggleHidden(el, hidden) {
  if (!el || !el.classList) return;
  if (hidden) el.classList.add('hidden');
  else el.classList.remove('hidden');
}

function isOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function normalizePage(p) {
  return {
    ...p,
    category: String(p.category || DEFAULT_CATEGORY).trim() || DEFAULT_CATEGORY,
    tags: Array.isArray(p.tags) ? p.tags : [],
  };
}

function pageText(p) {
  return [p.title, p.category, (p.tags || []).join(' '), p.source || ''].join(' ').toLowerCase();
}

function hrefFor(htmlPath) {
  const value = String(htmlPath || '#').trim();
  if (value === '#' || !value) return '#';
  if (/[\u0000-\u001f\u007f]/.test(value)) return '#';
  // Reject protocol-relative URLs (//evil.example) that could redirect off-origin.
  if (value.startsWith('//')) return '#';
  // Reject executable or non-web/local schemes.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return /^(?:https?|file):\/\//i.test(value) ? value : '#';
  }
  // Encode each segment: imported file names may contain % or #, which would
  // otherwise be read as an escape sequence or a fragment by the browser.
  const encoded = value.split('/').map(encodeURIComponent).join('/');
  if (value.startsWith('/')) return 'file://' + encoded;
  return encoded;
}

function isExternalUrl(href) {
  return /^https?:\/\//i.test(String(href || ''));
}

function isPartialLocalLink(htmlPath) {
  const value = String(htmlPath || '');
  return value.startsWith('file://') || (value.startsWith('/') && !value.startsWith('//'));
}

function isExportableLocalPage(htmlPath) {
  const value = String(htmlPath || '');
  return (value.startsWith('pages/') || value.startsWith('templates/')) && value.endsWith('.html');
}

function typeName(type) {
  return ({ url: '网页', text: '想法', image: '图片', html: 'HTML', demo: '范本' })[type] || type || '页面';
}

function setStatusNodes(parts) {
  if (!statusEl) return;
  if (typeof document.createElement !== 'function' || typeof statusEl.replaceChildren !== 'function') {
    statusEl.textContent = parts.map((part) => (typeof part === 'string' ? part : part.text || '')).join('');
    return;
  }
  const nodes = parts.map((part) => {
    if (typeof part === 'string') return document.createTextNode(part);
    if (part.tag === 'code') {
      const code = document.createElement('code');
      code.textContent = part.text;
      return code;
    }
    if (part.tag === 'a') {
      const link = document.createElement('a');
      link.href = part.href;
      link.textContent = part.text;
      if (isExternalUrl(part.href)) {
        link.rel = 'noopener noreferrer';
        link.target = '_blank';
      }
      return link;
    }
    return document.createTextNode(part.text || '');
  });
  statusEl.replaceChildren(...nodes);
}

function showMissingTokenStatus() {
  setStatusNodes([
    '缺少本次服务的访问令牌。请从 ',
    { tag: 'code', text: 'forge serve' },
    ' 输出的本地链接重新打开 Dashboard（双击 ',
    { tag: 'code', text: 'start-dashboard.command' },
    ' 启动时，该链接显示在启动器的终端窗口里）。',
  ]);
}

function syncComposerState() {
  const offline = !isOnline();
  const missingToken = !dashboardToken;
  toggleHidden(offlineBanner, !offline);
  toggleHidden(authBanner, !missingToken);

  const controlsLocked = isGenerating || missingToken || offline;
  if (goEl) {
    goEl.disabled = controlsLocked;
    if (isGenerating) goEl.setAttribute('aria-busy', 'true');
    else goEl.removeAttribute('aria-busy');
    if (controlsLocked) goEl.setAttribute('aria-disabled', 'true');
    else goEl.removeAttribute('aria-disabled');
  }
  if (inpEl) inpEl.disabled = isGenerating;
  if (engineEl) engineEl.disabled = isGenerating;
  toggleHidden(cancelBtn, !isGenerating);
}

function startGenTimer() {
  const started = Date.now();
  if (genTimerEl) {
    genTimerEl.textContent = '已用时 00:00';
    toggleHidden(genTimerEl, false);
  }
  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    const secs = Math.floor((Date.now() - started) / 1000);
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    if (genTimerEl) genTimerEl.textContent = `已用时 ${mm}:${ss}`;
  }, 1000);
}

function stopGenTimer() {
  clearInterval(timerInterval);
  timerInterval = null;
  toggleHidden(genTimerEl, true);
}

function createTaskId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'task-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function sanitizeExportHtml(rawHtml) {
  // Strip local archive file links inside provenance footer before sharing externally.
  return String(rawHtml || '').replace(
    /<a\b[^>]*href=["']\.\.\/inputs\/[^"']+["'][^>]*>[\s\S]*?<\/a>/gi,
    '<span>已导出离线副本</span>',
  );
}

async function exportSanitizedPage(page) {
  if (!isExportableLocalPage(page.htmlPath)) return;
  try {
    setStatusNodes([`正在导出清洗后的离线 HTML：${page.title || page.slug}…`]);
    const res = await fetch(hrefFor(page.htmlPath), { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = sanitizeExportHtml(await res.text());
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(page.slug || 'ideaforge-page').replace(/[^\w\u4e00-\u9fa5-]+/g, '-')}-sanitized.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatusNodes([`已导出脱敏单文件 HTML：${page.title || page.slug}`]);
  } catch (err) {
    setStatusNodes([`导出失败：${err.message || '无法读取本地页面文件。'}`]);
  }
}

function buildCardElement(p) {
  const shell = document.createElement('article');
  shell.className = 'pcard-shell';

  const link = document.createElement('a');
  link.className = 'pcard';
  const href = hrefFor(p.htmlPath);
  link.href = href;
  if (isExternalUrl(href)) {
    link.rel = 'noopener noreferrer';
    link.target = '_blank';
  }

  const top = document.createElement('div');
  top.className = 'pcard-top';

  const typeEl = document.createElement('div');
  typeEl.className = 'type';
  typeEl.textContent = typeName(p.type);
  top.appendChild(typeEl);

  if (isPartialLocalLink(p.htmlPath)) {
    const partialBadge = document.createElement('span');
    partialBadge.className = 'badge-partial';
    partialBadge.textContent = '仅本地链接';
    partialBadge.title = '此条目通过 --link 登记本机路径；浏览器在 HTTP 模式下限制直接打开 file://，建议改用默认 --copy 导入。';
    top.appendChild(partialBadge);
  }
  link.appendChild(top);

  const titleEl = document.createElement('h3');
  titleEl.textContent = p.title || p.slug || '未命名页面';
  link.appendChild(titleEl);

  const tagsEl = document.createElement('div');
  tagsEl.className = 'tags';
  for (const t of (p.tags || []).slice(0, 4)) {
    const tagSpan = document.createElement('span');
    tagSpan.textContent = String(t);
    tagsEl.appendChild(tagSpan);
  }
  link.appendChild(tagsEl);
  shell.appendChild(link);

  const foot = document.createElement('div');
  foot.className = 'pcard-foot';

  const meta = document.createElement('div');
  meta.className = 'pcard-foot-meta';

  const srcSpan = document.createElement('span');
  const srcText = String(p.source || '本地');
  srcSpan.title = srcText;
  srcSpan.textContent = srcText;
  meta.appendChild(srcSpan);

  if (p.createdAt) {
    const dateSpan = document.createElement('span');
    dateSpan.textContent = String(p.createdAt);
    meta.appendChild(dateSpan);
  }
  foot.appendChild(meta);

  if (isExportableLocalPage(p.htmlPath)) {
    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'secondary small';
    exportBtn.textContent = '导出';
    exportBtn.setAttribute('aria-label', `导出脱敏 HTML：${p.title || p.slug}`);
    exportBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      exportSanitizedPage(p);
    });
    foot.appendChild(exportBtn);
  }

  shell.appendChild(foot);
  return shell;
}

function groupPages(list) {
  const map = new Map();
  for (const p of list) {
    const category = p.category || DEFAULT_CATEGORY;
    if (!map.has(category)) map.set(category, []);
    map.get(category).push(p);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-Hans'));
}

function defaultOpen(category, total, renderedSoFar) {
  if (groupState.has(category)) return groupState.get(category);
  if (total > 50) return false;
  return renderedSoFar + total <= BATCH_SIZE * 2;
}

function renderEmptyState(query) {
  if (!emptyEl) return;
  if (typeof document.createElement !== 'function' || typeof emptyEl.replaceChildren !== 'function') {
    emptyEl.textContent = query ? '没有匹配页面。' : '页面库为空。';
    return;
  }
  const heading = document.createElement('h3');
  const desc = document.createElement('p');
  const children = [heading, desc];

  if (query) {
    heading.textContent = '没有匹配的页面';
    desc.textContent = `未找到包含「${query}」的标题、标签或分类。`;
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'secondary small';
    resetBtn.textContent = '清空搜索';
    resetBtn.addEventListener('click', () => {
      if (qEl) qEl.value = '';
      groupLimit.clear();
      render();
    });
    children.push(resetBtn);
  } else {
    heading.textContent = '还没有炼成或导入任何页面';
    desc.textContent = profileReady
      ? '在上方输入一句想法、公开网页链接或工作区图片路径，点击「炼成页面」，或用命令行 import 导入已有 HTML。'
      : '首次生成前请先执行 cp profile.md profile.local.md 完成私有画像，然后刷新或直接导入已有 HTML 体验。';
    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'secondary small';
    previewBtn.textContent = '加载黄金范本示例';
    previewBtn.addEventListener('click', () => load(SEED));
    children.push(previewBtn);
  }
  emptyEl.replaceChildren(...children);
}

function render() {
  if (!groupsEl || typeof document.createElement !== 'function') return;
  const query = (qEl?.value || '').trim().toLowerCase();
  toggleHidden(clearSearchBtn, !query);

  const filtered = allPages
    .filter((p) => !query || pageText(p).includes(query))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')
      || (b.title || '').localeCompare(a.title || '', 'zh-Hans'));

  const groups = groupPages(filtered);
  const totalCategories = new Set(allPages.map((p) => p.category || DEFAULT_CATEGORY)).size;
  if (totalPagesEl) totalPagesEl.textContent = String(allPages.length);
  if (totalCategoriesEl) totalCategoriesEl.textContent = String(totalCategories);
  if (visiblePagesEl) visiblePagesEl.textContent = String(filtered.length);
  if (countEl) {
    countEl.textContent = query ? `匹配 ${filtered.length} / ${allPages.length} 篇` : `${filtered.length} 篇`;
  }

  toggleHidden(emptyEl, filtered.length > 0);
  if (!filtered.length) renderEmptyState(query);

  const fragment = typeof document.createDocumentFragment === 'function'
    ? document.createDocumentFragment()
    : null;
  const nodes = [];
  let renderedSoFar = 0;

  for (const [category, items] of groups) {
    const open = defaultOpen(category, items.length, renderedSoFar);
    const limit = groupLimit.get(category) || BATCH_SIZE;
    if (open) renderedSoFar += Math.min(limit, items.length);
    const visible = open ? items.slice(0, limit) : [];

    const group = document.createElement('section');
    group.className = 'group';

    const headBtn = document.createElement('button');
    headBtn.className = 'group-head';
    headBtn.type = 'button';
    headBtn.dataset.category = category;
    headBtn.setAttribute('aria-expanded', open ? 'true' : 'false');

    const titleWrap = document.createElement('span');
    titleWrap.className = 'group-title';
    const strong = document.createElement('strong');
    strong.textContent = category;
    const sub = document.createElement('span');
    sub.textContent = `${items.length} 篇${items.length > 50 ? ' · 大分类默认折叠' : ''}`;
    titleWrap.appendChild(strong);
    titleWrap.appendChild(sub);

    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = open ? '−' : '+';

    headBtn.appendChild(titleWrap);
    headBtn.appendChild(chev);
    group.appendChild(headBtn);

    if (open) {
      const grid = document.createElement('div');
      grid.className = 'grid';
      for (const item of visible) {
        grid.appendChild(buildCardElement(item));
      }
      group.appendChild(grid);

      if (items.length > visible.length) {
        const moreWrap = document.createElement('div');
        moreWrap.className = 'group-more';
        const moreBtn = document.createElement('button');
        moreBtn.className = 'secondary small';
        moreBtn.type = 'button';
        moreBtn.dataset.more = category;
        moreBtn.textContent = `再加载 ${Math.min(BATCH_SIZE, items.length - visible.length)} 篇`;
        moreWrap.appendChild(moreBtn);
        group.appendChild(moreWrap);
      }
    }

    if (fragment) fragment.appendChild(group);
    else nodes.push(group);
  }

  if (typeof groupsEl.replaceChildren === 'function') {
    if (fragment) groupsEl.replaceChildren(fragment);
    else groupsEl.replaceChildren(...nodes);
  }
}

function load(list) {
  allPages = (Array.isArray(list) ? list : []).map(normalizePage);
  render();
}

async function fetchHealth() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) return;
    const info = await res.json();
    profileReady = info?.profileReady !== false;
    toggleHidden(onboardingBanner, profileReady);
  } catch (_) {
    // Health endpoint unavailable (e.g., static preview without forge serve).
  }
}

async function loadPagesIndex() {
  toggleHidden(loadingBanner, false);
  toggleHidden(errorBanner, true);
  loadFailed = false;
  try {
    const [pagesResult] = await Promise.all([
      fetch('pages.json', { cache: 'no-store' }),
      fetchHealth(),
    ]);
    if (pagesResult.status === 404) {
      // First run before any page has been generated or imported: show golden seed cleanly.
      load(SEED);
      toggleHidden(onboardingBanner, profileReady && allPages.length > 0 ? true : false);
      return;
    }
    if (!pagesResult.ok) {
      throw new Error(`HTTP ${pagesResult.status}`);
    }
    const data = await pagesResult.json();
    if (!Array.isArray(data)) throw new Error('pages.json 格式无效（非数组）');
    load(data.length ? data : []);
  } catch (err) {
    loadFailed = true;
    if (errorBannerText) {
      errorBannerText.textContent = `加载 pages.json 失败（${err.message || '网络或服务异常'}）。你的草稿已保留，可重试或先预览黄金范本。`;
    }
    toggleHidden(errorBanner, false);
    if (!allPages.length) render();
  } finally {
    toggleHidden(loadingBanner, true);
    syncComposerState();
  }
}

async function handleCancel() {
  if (!isGenerating) return;
  const taskToCancel = activeTaskId;
  if (activeAbortController) {
    activeAbortController.abort();
  }
  if (taskToCancel && dashboardToken) {
    fetch(`/generate/${encodeURIComponent(taskToCancel)}/cancel`, {
      method: 'POST',
      headers: { 'X-Forge-Token': dashboardToken },
    }).catch(() => {});
  }
  setStatusNodes(['已取消本次生成，输入框中的草稿已完整保留。']);
}

async function handleGenerate() {
  const v = (inpEl?.value || '').trim();
  const engine = engineEl?.value || 'codex';
  toggleHidden(retryGenBtn, true);

  if (!v) {
    setStatusNodes(['先输入点东西。']);
    return;
  }
  if (!dashboardToken) {
    showMissingTokenStatus();
    return;
  }
  if (!isOnline()) {
    setStatusNodes(['当前处于离线状态，无法调用生成服务。草稿已保留，恢复连接后可重试。']);
    toggleHidden(retryGenBtn, false);
    return;
  }
  if (isGenerating) return;

  isGenerating = true;
  activeTaskId = createTaskId();
  activeAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  syncComposerState();
  startGenTimer();
  setStatusNodes(['炼制中…（需 forge serve 在运行，可随时点击「取消生成」）']);

  try {
    const res = await fetch('/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forge-Token': dashboardToken,
        'X-Forge-Task-Id': activeTaskId,
      },
      body: JSON.stringify({ input: v, engine }),
      ...(activeAbortController ? { signal: activeAbortController.signal } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = res.status === 401
        ? '令牌已失效，请从当前 forge serve 输出的链接重新打开。'
        : res.status === 429
          ? (data.error || '并发生成数已达上限，请稍候或先取消当前任务。')
          : (data.error || '生成失败，请检查本地服务日志。');
      throw new Error(msg);
    }
    setStatusNodes([
      '已生成：',
      { tag: 'a', href: hrefFor(data.htmlPath), text: data.title || '打开新页面' },
    ]);
    // Clear draft only after confirmed success.
    if (inpEl) inpEl.value = '';
    safeStorageRemove(DRAFT_STORAGE_KEY);
    const fresh = await fetch('pages.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null));
    if (Array.isArray(fresh)) load(fresh);
  } catch (e) {
    if (e && (e.name === 'AbortError' || activeAbortController?.signal?.aborted)) {
      setStatusNodes(['已取消本次生成，输入框中的草稿已保留。']);
      toggleHidden(retryGenBtn, false);
      return;
    }
    if (e instanceof TypeError || /failed to fetch/i.test(String(e?.message || ''))) {
      setStatusNodes([
        '无法连接本地服务。请在终端运行：',
        { tag: 'code', text: 'node engine/forge.mjs serve' },
        '，再打开命令输出的完整链接。（草稿已保留）',
      ]);
      toggleHidden(retryGenBtn, false);
      return;
    }
    setStatusNodes([`${e?.message || '本地服务未启动或生成失败。'}（草稿已保留）`]);
    toggleHidden(retryGenBtn, false);
  } finally {
    isGenerating = false;
    activeTaskId = '';
    activeAbortController = null;
    stopGenTimer();
    syncComposerState();
  }
}

// Wire DOM events safely (tolerates headless VM test harnesses with partial mocks).
if (groupsEl && typeof groupsEl.addEventListener === 'function') {
  groupsEl.addEventListener('click', (event) => {
    const head = event.target?.closest?.('[data-category]');
    const more = event.target?.closest?.('[data-more]');
    if (head) {
      const category = head.getAttribute('data-category');
      groupState.set(category, head.getAttribute('aria-expanded') !== 'true');
      if (!groupLimit.has(category)) groupLimit.set(category, BATCH_SIZE);
      render();
    } else if (more) {
      const category = more.getAttribute('data-more');
      groupLimit.set(category, (groupLimit.get(category) || BATCH_SIZE) + BATCH_SIZE);
      groupState.set(category, true);
      render();
    }
  });
}

function scheduleSearchRender() {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    groupLimit.clear();
    render();
  }, SEARCH_DEBOUNCE_MS);
}

if (qEl && typeof qEl.addEventListener === 'function') {
  qEl.addEventListener('compositionstart', () => { isComposingSearch = true; });
  qEl.addEventListener('compositionend', () => {
    isComposingSearch = false;
    scheduleSearchRender();
  });
  qEl.addEventListener('input', (event) => {
    if (isComposingSearch || event?.isComposing) return;
    scheduleSearchRender();
  });
}

if (clearSearchBtn && typeof clearSearchBtn.addEventListener === 'function') {
  clearSearchBtn.addEventListener('click', () => {
    if (qEl) qEl.value = '';
    groupLimit.clear();
    render();
    qEl?.focus?.();
  });
}

if (inpEl && typeof inpEl.addEventListener === 'function') {
  const savedDraft = safeStorageGet(DRAFT_STORAGE_KEY);
  if (savedDraft && !inpEl.value) {
    inpEl.value = savedDraft;
  }
  inpEl.addEventListener('compositionstart', () => { isComposingInput = true; });
  inpEl.addEventListener('compositionend', () => { isComposingInput = false; });
  inpEl.addEventListener('input', () => {
    const val = inpEl.value;
    if (val) safeStorageSet(DRAFT_STORAGE_KEY, val);
    else safeStorageRemove(DRAFT_STORAGE_KEY);
  });
  inpEl.addEventListener('keydown', (event) => {
    if (isComposingInput || event.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      handleGenerate();
    }
  });
}

if (goEl) goEl.onclick = handleGenerate;
if (cancelBtn && typeof cancelBtn.addEventListener === 'function') {
  cancelBtn.addEventListener('click', handleCancel);
}
if (retryGenBtn && typeof retryGenBtn.addEventListener === 'function') {
  retryGenBtn.addEventListener('click', handleGenerate);
}
if (retryLoadBtn && typeof retryLoadBtn.addEventListener === 'function') {
  retryLoadBtn.addEventListener('click', loadPagesIndex);
}
if (loadSeedBtn && typeof loadSeedBtn.addEventListener === 'function') {
  loadSeedBtn.addEventListener('click', () => {
    toggleHidden(errorBanner, true);
    load(SEED);
  });
}
if (retryOnlineBtn && typeof retryOnlineBtn.addEventListener === 'function') {
  retryOnlineBtn.addEventListener('click', () => {
    syncComposerState();
    if (isOnline() && loadFailed) loadPagesIndex();
  });
}

if (themeToggleBtn && typeof themeToggleBtn.addEventListener === 'function') {
  themeToggleBtn.addEventListener('click', () => {
    const root = document.documentElement;
    const next = root.dataset.theme === 'light' ? 'dark' : 'light';
    root.dataset.theme = next;
    safeStorageSet(THEME_STORAGE_KEY, next);
  });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('hashchange', () => {
    const nextToken = new URLSearchParams(location.hash.slice(1)).get('forge-token') || '';
    if (nextToken) {
      dashboardToken = nextToken;
      if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
        history.replaceState(null, '', location.pathname + location.search);
      }
      setStatusNodes(['已载入本地访问令牌，可以开始炼成页面。']);
      syncComposerState();
    }
  });
  window.addEventListener('online', () => {
    syncComposerState();
    if (loadFailed) loadPagesIndex();
  });
  window.addEventListener('offline', () => {
    syncComposerState();
  });
  window.addEventListener('beforeunload', (event) => {
    const hasUnsavedDraft = Boolean((inpEl?.value || '').trim());
    if (isGenerating || hasUnsavedDraft) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}

if (!dashboardToken) {
  showMissingTokenStatus();
}
syncComposerState();
loadPagesIndex();
