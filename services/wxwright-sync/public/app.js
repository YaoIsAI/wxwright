'use strict';

// wxwright-sync workbench - built on design/tokens.css + design/primitives.css.
// Panel geometry is transient (never persisted); only theme preference is stored.

const I18N = {
  zh: {
    subtitle: '公众号扫码授权 · 草稿同步 · 发布',
    theme: '主题', logout: '退出登录', newTask: '新建同步', refresh: '刷新',
    sectionService: '服务状态', sectionAccounts: '公众号', sectionRecent: '最近同步',
    sectionRecords: '同步记录', navOverview: '概览与绑定',
    loginTitle: '工作台登录', loginHint: '输入部署时设置的 ADMIN_PASSWORD。',
    password: '登录口令', login: '登录', bind: '扫码绑定公众号',
    ticket: '验证票据', componentToken: '第三方平台令牌', boundCount: '已绑定公众号',
    ticketHint: '微信每 10 分钟推送一次验证票据；就绪后才能发起扫码授权。',
    colAccount: '公众号', colType: '类型', colVerify: '认证', colPublish: '可否接口发布',
    colAuthorizedAt: '授权时间', colActions: '操作', colTime: '时间', colTitle: '标题',
    colDraftId: '草稿 ID', colStatus: '状态',
    composeTitle: '同步文章', modeMarkdown: 'Markdown', modeHtml: 'HTML',
    composeHint: 'Markdown 模式复用 wxwright 引擎生成微信方言 HTML；正文远程图会下载并上传至微信图床后替换链接。',
    targetAccount: '目标公众号', author: '作者（可选）', title: '标题',
    digest: '摘要（可选）', coverUrl: '封面图 URL（可选）', markdownSource: 'Markdown 原文',
    convert: '用引擎转换为微信 HTML', convertHint: '转换后可直接同步，或切到 HTML 模式微调',
    contentHtml: '正文 HTML', syncDraft: '同步到草稿箱', publish: '发布刚同步的草稿',
    checkPublishStatus: '查询发布状态', refreshRecords: '刷新记录',
    details: '详情', close: '关闭', cancel: '取消', confirm: '确认',
    unbind: '解绑', view: '查看', loadDrafts: '草稿箱', edit: '编辑', delete: '删除',
    statusDraft: '草稿', statusPublished: '已发布', statusDeleted: '已删除',
    canPublish: '可以', draftOnly: '仅草稿箱',
    ok: '已收到', notOk: '未收到', ready: '已就绪', notReady: '未就绪',
    unknown: '未知', verified: '已认证', unverified: '未认证',
  },
  en: {
    subtitle: 'WeChat QR auth · Draft sync · Publish',
    theme: 'Theme', logout: 'Sign out', newTask: 'New sync', refresh: 'Refresh',
    sectionService: 'Service', sectionAccounts: 'Accounts', sectionRecent: 'Recent',
    sectionRecords: 'Sync records', navOverview: 'Overview & binding',
    loginTitle: 'Workbench sign in', loginHint: 'Enter the ADMIN_PASSWORD set at deployment.',
    password: 'Password', login: 'Sign in', bind: 'Bind via QR',
    ticket: 'Verify ticket', componentToken: 'Component token', boundCount: 'Bound accounts',
    ticketHint: 'WeChat pushes the verify ticket every 10 minutes; QR binding unlocks once ready.',
    colAccount: 'Account', colType: 'Type', colVerify: 'Verified', colPublish: 'API publish',
    colAuthorizedAt: 'Authorized', colActions: 'Actions', colTime: 'Time', colTitle: 'Title',
    colDraftId: 'Draft ID', colStatus: 'Status',
    composeTitle: 'Compose', modeMarkdown: 'Markdown', modeHtml: 'HTML',
    composeHint: 'Markdown uses the wxwright engine for WeChat dialect HTML; remote images are uploaded to WeChat.',
    targetAccount: 'Target account', author: 'Author (optional)', title: 'Title',
    digest: 'Digest (optional)', coverUrl: 'Cover URL (optional)', markdownSource: 'Markdown source',
    convert: 'Convert with engine', convertHint: 'Convert then sync, or switch to HTML to fine-tune',
    contentHtml: 'Content HTML', syncDraft: 'Sync to draft box', publish: 'Publish synced draft',
    checkPublishStatus: 'Check publish status', refreshRecords: 'Refresh records',
    details: 'Details', close: 'Close', cancel: 'Cancel', confirm: 'Confirm',
    unbind: 'Unbind', view: 'View', loadDrafts: 'Drafts', edit: 'Edit', delete: 'Delete',
    statusDraft: 'Draft', statusPublished: 'Published', statusDeleted: 'Deleted',
    canPublish: 'Yes', draftOnly: 'Drafts only',
    ok: 'Received', notOk: 'Missing', ready: 'Ready', notReady: 'Not ready',
    unknown: 'Unknown', verified: 'Verified', unverified: 'Unverified',
  },
};

let lang = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
const t = (key) => I18N[lang][key] || I18N.zh[key] || key;
const $ = (id) => document.getElementById(id);

const state = {
  authorizers: [],
  records: [],
  lastDraft: null, // { appid, draftMediaId, publishId }
  mode: 'markdown',
  convertedHtml: '',
};

function applyI18n() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.getAttribute('data-i18n'));
  });
}

async function api(path, options) {
  const res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, options || {}));
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
  if (!res.ok) {
    const err = new Error((data && (data.error || data.message)) || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return data || {};
}

function show(el, text, tone) {
  el.textContent = text;
  if (tone) el.className = `ds-notice ds-notice--${tone}`;
  el.hidden = false;
}
function hide(el) { el.hidden = true; el.textContent = ''; }

function toast(text, tone) {
  const node = document.createElement('div');
  node.className = `ds-toast${tone ? ` ds-toast--${tone}` : ''}`;
  node.textContent = text;
  $('toastRegion').appendChild(node);
  setTimeout(() => node.remove(), 5000);
}

function confirmDialog(title, message) {
  return new Promise((resolve) => {
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    $('confirmBackdrop').hidden = false;
    const cleanup = (result) => {
      $('confirmBackdrop').hidden = true;
      $('confirmOk').removeEventListener('click', onOk);
      $('confirmCancel').removeEventListener('click', onCancel);
      resolve(result);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    $('confirmOk').addEventListener('click', onOk);
    $('confirmCancel').addEventListener('click', onCancel);
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function pill(text, tone) {
  const node = el('span', `ds-pill${tone ? ` ds-pill--${tone}` : ''}`, text);
  return node;
}

function setPill(node, ok, okText, badText) {
  node.textContent = ok ? okText : badText;
  node.className = `ds-pill ${ok ? 'ds-pill--ok' : 'ds-pill--warn'}`;
}

function accountTypeText(a) {
  const map = { 0: '订阅号', 1: '订阅号（旧）', 2: '服务号' };
  if (typeof a.accountType === 'string' && a.accountType) return a.accountType;
  return map[a.accountType] || t('unknown');
}
function verifyText(a) {
  if (typeof a.verifyType === 'string' && a.verifyType) return a.verifyType;
  if (a.verifyType === -1) return t('unverified');
  if (typeof a.verifyType === 'number' && a.verifyType >= 0) return t('verified');
  return t('unknown');
}
function fmtTime(v) {
  if (!v) return '-';
  const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v);
  return isNaN(d.getTime()) ? String(v) : d.toLocaleString('zh-CN', { hour12: false });
}
function statusText(r) {
  if (r.publishStatusText) return r.publishStatusText;
  if (r.status === 'published') return t('statusPublished');
  if (r.status === 'deleted') return t('statusDeleted');
  return t('statusDraft');
}
function statusTone(r) {
  if (r.status === 'deleted') return 'err';
  if (r.publishState === 0 || r.status === 'published') return 'ok';
  return 'accent';
}

// ---------- Theme (reversible presentation, preference only) ----------
function applyTheme(theme) {
  document.documentElement.setAttribute('data-ds-theme', theme);
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--ds-alias-background').trim();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && bg) meta.setAttribute('content', bg);
}
function initTheme() {
  let saved = 'light';
  try { saved = localStorage.getItem('wxwright-sync-theme') || 'light'; } catch { /* 忽略 */ }
  if (saved !== 'light' && saved !== 'dark') saved = 'light';
  applyTheme(saved);
  $('themeToggle').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-ds-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { localStorage.setItem('wxwright-sync-theme', next); } catch { /* 忽略 */ }
  });
}

// ---------- AppFrame geometry (transient) ----------
function initFrame() {
  $('sidebarToggle').addEventListener('click', () => {
    $('app').setAttribute('data-sidebar', $('app').getAttribute('data-sidebar') === 'collapsed' ? 'expanded' : 'collapsed');
  });
  $('detailsClose').addEventListener('click', closeDetails);
  document.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.getAttribute('data-action');
      if (action === 'expand-sidebar') $('app').setAttribute('data-sidebar', 'expanded');
      if (action === 'new-task') resetComposer();
      if (action === 'refresh') refreshAll();
    });
  });
  const resizer = document.querySelector('.ds-sidebar-resizer');
  let dragging = false;
  resizer.addEventListener('mousedown', (ev) => {
    if ($('app').getAttribute('data-sidebar') === 'collapsed') return;
    dragging = true;
    ev.preventDefault();
  });
  window.addEventListener('mousemove', (ev) => {
    if (!dragging) return;
    const width = Math.max(264, Math.min(420, ev.clientX));
    $('app').style.setProperty('--ds-sidebar-w', `${width}px`);
  });
  window.addEventListener('mouseup', () => { dragging = false; });
}

function closeDetails() {
  $('app').setAttribute('data-details', 'closed');
}
function openDetails(title, builder) {
  $('detailsTitle').textContent = title;
  const body = $('detailsBody');
  body.textContent = '';
  builder(body);
  $('app').setAttribute('data-details', 'open');
}

// ---------- Data loading ----------
async function loadStatus() {
  hide($('statusError'));
  const s = await api('/api/status');
  $('healthDot').className = 'ds-state-dot ds-state-dot--ok';
  setPill($('ticketState'), !!s.ticketReceived, t('ok'), t('notOk'));
  setPill($('sidebarTicketState'), !!s.ticketReceived, t('ok'), t('notOk'));
  $('ticketDot').className = `ds-state-dot${s.ticketReceived ? ' ds-state-dot--ok' : ' ds-state-dot--warn'}`;
  setPill($('tokenState'), !!s.componentTokenReady, t('ready'), t('notReady'));
  $('tokenDot').className = `ds-state-dot${s.componentTokenReady ? ' ds-state-dot--ok' : ' ds-state-dot--warn'}`;
  const list = s.authorizers || [];
  state.authorizers = list;
  setPill($('authorizerCount'), list.length > 0, String(list.length), '0');

  const rows = $('authorizerRows');
  rows.textContent = '';
  if (!list.length) {
    const tr = el('tr');
    const td = el('td', 'ds-muted', t('sectionAccounts') + ': -');
    td.colSpan = 6;
    tr.appendChild(td);
    rows.appendChild(tr);
  }
  const select = $('syncAppid');
  const prev = select.value;
  select.textContent = '';
  const sidebarAccounts = $('sidebarAccounts');
  sidebarAccounts.textContent = '';

  list.forEach((a) => {
    const tr = el('tr');
    const name = el('td');
    name.appendChild(el('div', '', a.nickName || a.appid));
    name.appendChild(el('div', 'ds-mono ds-muted', a.appid));
    tr.appendChild(name);
    [accountTypeText(a), verifyText(a), a.canPublish ? t('canPublish') : t('draftOnly'), fmtTime(a.authorizedAt)]
      .forEach((text) => tr.appendChild(el('td', '', text)));
    const op = el('td');
    const btn = el('button', 'ds-btn ds-btn--sm ds-btn--danger', t('unbind'));
    btn.type = 'button';
    btn.addEventListener('click', async () => {
      const yes = await confirmDialog(t('unbind'), `${a.nickName || a.appid} (${a.appid})`);
      if (!yes) return;
      try {
        await api(`/api/authorizers/${encodeURIComponent(a.appid)}`, { method: 'DELETE' });
        await refreshAll();
        toast(t('unbind'), 'ok');
      } catch (e) { show($('statusError'), e.message, 'err'); }
    });
    op.appendChild(btn);
    tr.appendChild(op);
    rows.appendChild(tr);

    const opt = el('option', '', `${a.nickName || a.appid}${a.canPublish ? '' : ` (${t('draftOnly')})`}`);
    opt.value = a.appid;
    select.appendChild(opt);

    const nav = el('div', 'ds-sidebar-row');
    nav.setAttribute('role', 'button');
    nav.tabIndex = 0;
    nav.appendChild(el('span', `ds-state-dot${a.canPublish ? ' ds-state-dot--ok' : ' ds-state-dot--warn'}`));
    nav.appendChild(el('span', 'ds-row-main', a.nickName || a.appid));
    nav.appendChild(pill(a.canPublish ? 'API' : 'DRAFT', a.canPublish ? 'ok' : 'warn'));
    const selectAccount = () => {
      select.value = a.appid;
      showAccountDetails(a);
    };
    nav.addEventListener('click', selectAccount);
    nav.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') selectAccount(); });
    sidebarAccounts.appendChild(nav);
  });
  if (prev && list.some((a) => a.appid === prev)) select.value = prev;
}

async function loadRecords() {
  const data = await api('/api/records');
  const list = Array.isArray(data) ? data : (data.records || []);
  state.records = list;
  const rows = $('recordRows');
  rows.textContent = '';
  const sidebarRecords = $('sidebarRecords');
  sidebarRecords.textContent = '';
  if (!list.length) {
    const tr = el('tr');
    const td = el('td', 'ds-muted', '-');
    td.colSpan = 6;
    tr.appendChild(td);
    rows.appendChild(tr);
    return;
  }
  list.forEach((r) => {
    const tr = el('tr');
    [fmtTime(r.createdAt), r.appid || '-', r.title || '-', r.draftMediaId || '-']
      .forEach((text, idx) => tr.appendChild(el('td', idx === 3 ? 'ds-mono' : '', text)));
    tr.appendChild((() => {
      const td = el('td');
      td.appendChild(pill(statusText(r), statusTone(r)));
      return td;
    })());
    const op = el('td');
    const btn = el('button', 'ds-btn ds-btn--sm', t('view'));
    btn.type = 'button';
    btn.addEventListener('click', () => showRecordDetails(r));
    op.appendChild(btn);
    tr.appendChild(op);
    rows.appendChild(tr);
  });
  list.slice(0, 10).forEach((r) => {
    const nav = el('div', 'ds-sidebar-row');
    nav.setAttribute('role', 'button');
    nav.tabIndex = 0;
    nav.appendChild(el('span', `ds-state-dot ds-state-dot--${statusTone(r) === 'ok' ? 'ok' : 'accent'}`));
    nav.appendChild(el('span', 'ds-row-main', r.title || r.draftMediaId || '-'));
    nav.addEventListener('click', () => showRecordDetails(r));
    nav.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') showRecordDetails(r); });
    sidebarRecords.appendChild(nav);
  });
}

async function refreshAll() {
  await loadStatus();
  await loadRecords().catch(() => {});
}

// ---------- Details panel ----------
function showRecordDetails(r) {
  openDetails(r.title || t('details'), (body) => {
    const card = el('div', 'ds-card');
    card.appendChild(el('div', 'ds-field-hint', fmtTime(r.createdAt)));
    card.appendChild(el('div', 'ds-row'));
    card.lastChild.appendChild(pill(statusText(r), statusTone(r)));
    if (Array.isArray(r.warnings) && r.warnings.length) {
      r.warnings.forEach((w) => card.appendChild(el('p', 'ds-muted', w)));
    }
    const rows = [
      ['AppID', r.appid], ['Draft ID', r.draftMediaId], ['Publish ID', r.publishId],
      ['Publish state', r.publishStatusText],
    ];
    rows.forEach(([label, value]) => {
      if (!value) return;
      const field = el('div', 'ds-field');
      field.appendChild(el('span', 'ds-field-label', label));
      field.appendChild(el('div', 'ds-mono', value));
      card.appendChild(field);
    });
    if (r.publishId) {
      const btn = el('button', 'ds-btn ds-btn--sm', t('checkPublishStatus'));
      btn.type = 'button';
      btn.addEventListener('click', () => checkPublishStatus(r.appid, r.publishId));
      card.appendChild(btn);
    }
    body.appendChild(card);
  });
}

function showAccountDetails(a) {
  openDetails(a.nickName || a.appid, (body) => {
    const card = el('div', 'ds-card');
    card.appendChild(el('div', 'ds-mono ds-muted', a.appid));
    card.appendChild(el('div', 'ds-row'));
    card.lastChild.appendChild(pill(verifyText(a), a.canPublish ? 'ok' : 'warn'));
    card.lastChild.appendChild(pill(a.canPublish ? t('canPublish') : t('draftOnly'), a.canPublish ? 'ok' : 'warn'));
    card.appendChild(el('div', 'ds-field-hint', fmtTime(a.authorizedAt)));
    body.appendChild(card);
    const draftsCard = el('div', 'ds-card');
    const head = el('div', 'ds-card-head');
    head.appendChild(el('strong', '', t('loadDrafts')));
    const btn = el('button', 'ds-btn ds-btn--sm', t('refresh'));
    btn.type = 'button';
    head.appendChild(btn);
    draftsCard.appendChild(head);
    const listNode = el('div', 'ds-stack');
    draftsCard.appendChild(listNode);
    btn.addEventListener('click', () => loadDraftsInto(a.appid, listNode));
    body.appendChild(draftsCard);
    loadDraftsInto(a.appid, listNode);
  });
}

async function loadDraftsInto(appid, container) {
  container.textContent = '';
  try {
    const data = await api(`/api/drafts?appid=${encodeURIComponent(appid)}`);
    const items = data.items || [];
    if (!items.length) {
      container.appendChild(el('span', 'ds-muted', '-'));
      return;
    }
    items.forEach((item) => {
      const news = item.content?.news_item?.[0] || {};
      const row = el('div', 'ds-row');
      row.appendChild(el('span', 'ds-row-main', news.title || item.media_id));
      const edit = el('button', 'ds-btn ds-btn--sm', t('edit'));
      edit.type = 'button';
      edit.addEventListener('click', () => editDraftTitle(appid, item.media_id, container, news.title || ''));
      const del = el('button', 'ds-btn ds-btn--sm ds-btn--danger', t('delete'));
      del.type = 'button';
      del.addEventListener('click', async () => {
        const yes = await confirmDialog(t('unbind'), news.title || item.media_id);
        if (!yes) return;
        await api(`/api/drafts/${encodeURIComponent(item.media_id)}?appid=${encodeURIComponent(appid)}`, { method: 'DELETE' });
        await refreshAll();
        loadDraftsInto(appid, container);
      });
      row.appendChild(edit);
      row.appendChild(del);
      container.appendChild(row);
    });
  } catch (e) {
    container.appendChild(el('span', 'ds-muted', e.message));
  }
}

async function editDraftTitle(appid, mediaId, container, currentTitle) {
  const form = el('div', 'ds-card');
  const input = el('input', 'ds-input');
  input.value = currentTitle;
  const save = el('button', 'ds-btn ds-btn--sm ds-btn--primary', t('confirm'));
  save.type = 'button';
  const cancel = el('button', 'ds-btn ds-btn--sm', t('cancel'));
  cancel.type = 'button';
  const row = el('div', 'ds-row');
  row.appendChild(save);
  row.appendChild(cancel);
  form.appendChild(input);
  form.appendChild(row);
  container.textContent = '';
  container.appendChild(form);
  cancel.addEventListener('click', () => loadDraftsInto(appid, container));
  save.addEventListener('click', async () => {
    if (!input.value.trim()) return;
    try {
      await api(`/api/drafts/${encodeURIComponent(mediaId)}?appid=${encodeURIComponent(appid)}`, {
        method: 'PUT',
        body: JSON.stringify({ title: input.value.trim() }),
      });
      await refreshAll();
      await loadDraftsInto(appid, container);
    } catch (e) { toast(e.message, 'err'); }
  });
}

// ---------- Composer ----------
function setMode(mode) {
  state.mode = mode;
  $('markdownPanel').hidden = mode !== 'markdown';
  $('htmlPanel').hidden = mode !== 'html';
  $('syncContent').required = mode === 'html';
  document.querySelectorAll('.mode-tab').forEach((btn) => {
    const active = btn.getAttribute('data-mode') === mode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}
function resetComposer() {
  $('syncForm').reset();
  hide($('syncResult'));
  hide($('syncWarnings'));
  hide($('syncError'));
  hide($('convertResult'));
  $('publishBtn').hidden = true;
  $('publishStatusBtn').hidden = true;
  state.lastDraft = null;
  state.convertedHtml = '';
  setMode('markdown');
}

async function convertMarkdown() {
  hide($('convertResult'));
  $('convertBtn').disabled = true;
  try {
    const data = await api('/api/convert', {
      method: 'POST',
      body: JSON.stringify({ markdown: $('syncMarkdown').value }),
    });
    state.convertedHtml = data.contentHtml || '';
    if (data.title && !$('syncTitle').value.trim()) $('syncTitle').value = data.title;
    const notes = (data.violations || []).slice(0, 5).map((v) => `${v.rule_id || v.rule || ''} ${v.message || ''}`.trim());
    if (notes.length) {
      show($('convertResult'), `${t('convert')}: ${notes.join('; ')}`, data.blockingCount > 0 ? 'warn' : 'ok');
    } else {
      show($('convertResult'), `${t('convert')}: ${state.convertedHtml.length} chars`, 'ok');
    }
    if (!state.convertedHtml) throw new Error('引擎未返回 HTML');
  } catch (e) {
    show($('convertResult'), e.message, 'err');
  } finally {
    $('convertBtn').disabled = false;
  }
}

async function checkPublishStatus(appid, publishId) {
  try {
    const data = await api('/api/publish-status', {
      method: 'POST',
      body: JSON.stringify({ appid, publishId }),
    });
    const detail = data.published
      ? `${t('statusPublished')}${data.articleUrl ? `: ${data.articleUrl}` : ''}`
      : `publish_status=${data.publishStatus}${data.errmsg ? ` (${data.errmsg})` : ''}`;
    show($('syncResult'), detail, data.published ? 'ok' : 'warn');
    await loadRecords();
  } catch (e) {
    show($('syncError'), e.message, 'err');
  }
}

// ---------- Events ----------
function initEvents() {
  $('themeToggle').textContent = lang === 'zh' ? '主题' : 'Theme';
  document.querySelectorAll('.mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.getAttribute('data-mode')));
  });
  $('convertBtn').addEventListener('click', convertMarkdown);

  $('loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    hide($('loginError'));
    try {
      await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
      $('password').value = '';
      await enterWorkbench();
    } catch (e) {
      show($('loginError'), e.status === 401 ? t('password') : e.message, 'err');
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST', body: '{}' }); } catch { /* 忽略 */ }
    enterLogin();
  });

  $('recordsBtn').addEventListener('click', () => loadRecords().catch((e) => toast(e.message, 'err')));

  $('bindBtn').addEventListener('click', async () => {
    hide($('statusError'));
    $('bindBtn').disabled = true;
    try {
      const data = await api('/api/auth-url');
      if (!data.url) throw new Error('未获取到授权地址，请确认验证票据已收到且配置正确');
      location.href = data.url;
    } catch (e) {
      show($('statusError'), e.message, 'err');
      $('bindBtn').disabled = false;
    }
  });

  $('syncForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    hide($('syncError'));
    hide($('syncResult'));
    hide($('syncWarnings'));
    $('publishBtn').hidden = true;
    $('publishStatusBtn').hidden = true;
    const appid = $('syncAppid').value;
    if (!appid) { show($('syncError'), t('sectionAccounts'), 'err'); return; }
    const contentHtml = state.mode === 'markdown' ? state.convertedHtml : $('syncContent').value;
    if (!contentHtml) {
      show($('syncError'), state.mode === 'markdown' ? t('convert') : t('contentHtml'), 'err');
      return;
    }
    const payload = {
      appid,
      title: $('syncTitle').value.trim(),
      author: $('syncAuthor').value.trim(),
      digest: $('syncDigest').value.trim(),
      contentHtml,
    };
    const thumb = $('syncThumb').value.trim();
    if (thumb) payload.thumbUrl = thumb;
    $('syncBtn').disabled = true;
    try {
      const data = await api('/api/sync', { method: 'POST', body: JSON.stringify(payload) });
      state.lastDraft = { appid, draftMediaId: data.draftMediaId };
      show($('syncResult'), `${t('statusDraft')}: ${data.draftMediaId}`, 'ok');
      if (Array.isArray(data.warnings) && data.warnings.length) {
        show($('syncWarnings'), data.warnings.join('\n'), 'warn');
      }
      $('publishBtn').hidden = false;
      await loadRecords();
    } catch (e) {
      show($('syncError'), e.message, 'err');
    } finally {
      $('syncBtn').disabled = false;
    }
  });

  $('publishBtn').addEventListener('click', async () => {
    if (!state.lastDraft) return;
    hide($('syncError'));
    const yes = await confirmDialog(t('publish'), t('publish'));
    if (!yes) return;
    $('publishBtn').disabled = true;
    try {
      const data = await api('/api/publish', { method: 'POST', body: JSON.stringify(state.lastDraft) });
      state.lastDraft.publishId = data.publishId;
      show($('syncResult'), `${t('publish')}: ${data.publishId || 'ok'}`, 'ok');
      $('publishBtn').hidden = true;
      $('publishStatusBtn').hidden = false;
      await loadRecords();
    } catch (e) {
      show($('syncError'), e.message, 'err');
    } finally {
      $('publishBtn').disabled = false;
    }
  });

  $('publishStatusBtn').addEventListener('click', () => {
    if (state.lastDraft?.publishId) checkPublishStatus(state.lastDraft.appid, state.lastDraft.publishId);
  });
}

async function enterWorkbench() {
  $('loginCard').hidden = true;
  $('workbench').hidden = false;
  $('logoutBtn').hidden = false;
  const bound = new URLSearchParams(location.search).get('bound');
  if (bound) {
    show($('boundNotice'), `${t('sectionAccounts')}: ${bound}`, 'ok');
    history.replaceState(null, '', '/');
  }
  try { await refreshAll(); } catch (e) { show($('statusError'), e.message, 'err'); }
}

function enterLogin() {
  $('loginCard').hidden = false;
  $('workbench').hidden = true;
  $('logoutBtn').hidden = true;
  closeDetails();
}

(async () => {
  initTheme();
  applyI18n();
  initFrame();
  initEvents();
  setMode('markdown');
  try {
    await api('/api/me');
    await enterWorkbench();
  } catch {
    enterLogin();
  }
})();
