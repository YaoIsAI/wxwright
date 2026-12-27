'use strict';

const $ = (id) => document.getElementById(id);
let lastDraft = null; // { appid, draftMediaId }

async function api(path, options) {
  const res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, options || {}));
  let data = null;
  try { data = await res.json(); } catch (e) { /* 非 JSON 响应 */ }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || ('请求失败（HTTP ' + res.status + '）');
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data || {};
}

function show(el, text) { el.textContent = text; el.hidden = false; }
function hide(el) { el.hidden = true; el.textContent = ''; }

function setPill(el, ok, okText, badText) {
  el.textContent = ok ? okText : badText;
  el.className = 'pill ' + (ok ? 'pill-ok' : 'pill-bad');
}

function accountTypeText(a) {
  const map = { 0: '订阅号', 1: '订阅号（旧）', 2: '服务号' };
  if (typeof a.accountType === 'string' && a.accountType) return a.accountType;
  return map[a.accountType] || '未知';
}
function verifyText(a) {
  if (typeof a.verifyType === 'string' && a.verifyType) return a.verifyType;
  if (a.verifyType === -1) return '未认证';
  if (typeof a.verifyType === 'number' && a.verifyType >= 0) return '已认证';
  return '未知';
}
function fmtTime(v) {
  if (!v) return '-';
  const d = new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v);
  return isNaN(d.getTime()) ? String(v) : d.toLocaleString('zh-CN', { hour12: false });
}

async function loadStatus() {
  hide($('statusError'));
  const s = await api('/api/status');
  setPill($('ticketState'), !!s.ticketReceived, '已收到', '未收到');
  setPill($('tokenState'), !!s.componentTokenReady, '已就绪', '未就绪');
  const list = s.authorizers || [];
  $('authorizerCount').textContent = String(list.length);
  $('authorizerCount').className = 'pill ' + (list.length ? 'pill-ok' : 'pill-wait');

  const rows = $('authorizerRows');
  rows.textContent = '';
  if (!list.length) {
    rows.innerHTML = '<tr><td colspan="6" class="muted">尚未绑定公众号，点击「扫码绑定公众号」开始</td></tr>';
  }
  const select = $('syncAppid');
  const prev = select.value;
  select.textContent = '';
  list.forEach((a) => {
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    name.textContent = a.nickName || a.appid;
    const sub = document.createElement('div');
    sub.className = 'mono muted';
    sub.textContent = a.appid;
    name.appendChild(sub);
    tr.appendChild(name);
    [accountTypeText(a), verifyText(a), a.canPublish ? '可以' : '仅草稿箱', fmtTime(a.authorizedAt)].forEach((t) => {
      const td = document.createElement('td');
      td.textContent = t;
      tr.appendChild(td);
    });
    const op = document.createElement('td');
    const btn = document.createElement('button');
    btn.className = 'btn btn-small btn-danger';
    btn.textContent = '解绑';
    btn.addEventListener('click', async () => {
      if (!confirm('确定解绑「' + (a.nickName || a.appid) + '」？仅删除本服务记录，公众号后台的授权需管理员自行取消。')) return;
      try {
        await api('/api/authorizers/' + encodeURIComponent(a.appid), { method: 'DELETE' });
        await loadStatus();
      } catch (e) { show($('statusError'), e.message); }
    });
    op.appendChild(btn);
    tr.appendChild(op);
    rows.appendChild(tr);

    const opt = document.createElement('option');
    opt.value = a.appid;
    opt.textContent = (a.nickName || a.appid) + (a.canPublish ? '' : '（仅草稿箱）');
    select.appendChild(opt);
  });
  if (prev) select.value = prev;
}

async function loadRecords() {
  const data = await api('/api/records');
  const list = Array.isArray(data) ? data : (data.records || []);
  const rows = $('recordRows');
  rows.textContent = '';
  if (!list.length) {
    rows.innerHTML = '<tr><td colspan="5" class="muted">暂无记录</td></tr>';
    return;
  }
  list.slice().reverse().forEach((r) => {
    const tr = document.createElement('tr');
    const cells = [
      fmtTime(r.createdAt || r.time || r.at),
      r.nickName || r.appid || '-',
      r.title || '-',
      r.draftMediaId || '-',
      r.status || (r.draftMediaId ? '已同步草稿' : '-')
    ];
    cells.forEach((t, i) => {
      const td = document.createElement('td');
      if (i === 3) td.className = 'mono';
      td.textContent = t;
      tr.appendChild(td);
    });
    rows.appendChild(tr);
  });
}

async function enterWorkbench() {
  $('loginCard').hidden = true;
  $('workbench').hidden = false;
  $('logoutBtn').hidden = false;
  const bound = new URLSearchParams(location.search).get('bound');
  if (bound) {
    show($('boundNotice'), '公众号绑定完成（' + bound + '），已出现在下方列表中。');
    history.replaceState(null, '', '/');
  }
  try { await loadStatus(); } catch (e) { show($('statusError'), e.message); }
  try { await loadRecords(); } catch (e) { /* 记录加载失败不阻塞 */ }
}

function enterLogin() {
  $('loginCard').hidden = false;
  $('workbench').hidden = true;
  $('logoutBtn').hidden = true;
}

$('loginForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  hide($('loginError'));
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    $('password').value = '';
    await enterWorkbench();
  } catch (e) {
    show($('loginError'), e.status === 401 ? '口令不正确' : e.message);
  }
});

$('logoutBtn').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST', body: '{}' }); } catch (e) { /* 忽略 */ }
  enterLogin();
});

$('refreshBtn').addEventListener('click', () => loadStatus().catch((e) => show($('statusError'), e.message)));
$('recordsBtn').addEventListener('click', () => loadRecords().catch((e) => show($('statusError'), e.message)));

$('bindBtn').addEventListener('click', async () => {
  hide($('statusError'));
  $('bindBtn').disabled = true;
  try {
    const data = await api('/api/auth-url');
    if (!data.url) throw new Error('未获取到授权地址，请确认验证票据已收到且配置正确');
    location.href = data.url;
  } catch (e) {
    show($('statusError'), e.message);
    $('bindBtn').disabled = false;
  }
});

$('syncForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  hide($('syncError'));
  hide($('syncResult'));
  $('publishBtn').hidden = true;
  const appid = $('syncAppid').value;
  if (!appid) { show($('syncError'), '请先绑定公众号'); return; }
  const payload = {
    appid,
    title: $('syncTitle').value.trim(),
    author: $('syncAuthor').value.trim(),
    digest: $('syncDigest').value.trim(),
    contentHtml: $('syncContent').value
  };
  const thumb = $('syncThumb').value.trim();
  if (thumb) payload.thumbUrl = thumb;
  $('syncBtn').disabled = true;
  $('syncBtn').textContent = '同步中，请稍候';
  try {
    const data = await api('/api/sync', { method: 'POST', body: JSON.stringify(payload) });
    lastDraft = { appid, draftMediaId: data.draftMediaId };
    show($('syncResult'), '已同步到草稿箱，草稿 ID：' + data.draftMediaId + '。可在公众号后台草稿箱查看。');
    $('publishBtn').hidden = false;
    loadRecords().catch(() => {});
  } catch (e) {
    show($('syncError'), e.message);
  } finally {
    $('syncBtn').disabled = false;
    $('syncBtn').textContent = '同步到草稿箱';
  }
});

$('publishBtn').addEventListener('click', async () => {
  if (!lastDraft) return;
  hide($('syncError'));
  if (!confirm('确定通过接口发布这篇草稿？个人主体或未认证公众号无发布接口权限，将返回明确错误。')) return;
  $('publishBtn').disabled = true;
  try {
    const data = await api('/api/publish', { method: 'POST', body: JSON.stringify(lastDraft) });
    show($('syncResult'), '发布请求已提交' + (data.publishId ? '，发布 ID：' + data.publishId : '') + '，请在公众号后台确认发表状态。');
    $('publishBtn').hidden = true;
    loadRecords().catch(() => {});
  } catch (e) {
    show($('syncError'), e.message);
  } finally {
    $('publishBtn').disabled = false;
  }
});

(async () => {
  try {
    await api('/api/me');
    await enterWorkbench();
  } catch (e) {
    enterLogin();
  }
})();
