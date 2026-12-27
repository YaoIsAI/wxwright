// run-tests.js — wxwright-sync 端到端测试（D路）
// 启动 mock 微信服务器 + 被测服务子进程（临时 DATA_DIR、全部假配置、
// WECHAT_API_BASE 指向 mock），跑通 SPEC 测试清单：
//   ticket 接收 -> component token -> auth url 生成 -> 授权回调落库 ->
//   同步草稿（含图片替换）-> 发布 -> 48001 错误分支 ->
//   消息被动回复解密校验 -> 未登录 401
// 打印 PASS/FAIL 汇总，退出码反映结果。零第三方依赖，Node>=18 ESM。
//
// 图片下载说明：被测服务有 SSRF 防护（拒绝内网 IP），而 mock 在 127.0.0.1。
// 测试通过 NODE_OPTIONS preload 把假域名 images.example.test 的 DNS 解析
// 伪装成公网 IP、并把该域名的 fetch 转发到 mock，从而在不放松被测服务
// SSRF 防护的前提下测通图片下载与替换。preload 文件生成在临时目录，不入库。

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMockWechat, FAKE, AUTHORIZERS } from './mock-wechat.js';
import { WxCrypto } from '../src/wxcrypto.js';
import {
  convertMarkdown,
  validateHtml,
  sanitizeContentHtml,
  extractContentFragment,
} from '../src/server.js';
import { newSalt, deriveKey, encryptString, decryptString } from '../src/secretbox.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE_HOST = 'images.example.test';

let passCount = 0;
let failCount = 0;
const failures = [];

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function test(name, fn) {
  try {
    await fn();
    passCount += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failCount += 1;
    failures.push(`${name}: ${err.message}`);
    console.log(`FAIL  ${name} — ${err.message}`);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// preload：仅作用于被测服务子进程，见文件头说明
function writePreload(dir, mockBase) {
  const file = path.join(dir, 'test-preload.mjs');
  const code = `
import dns from 'node:dns';
const MOCK_BASE = ${JSON.stringify(mockBase)};
const IMAGE_HOST = ${JSON.stringify(IMAGE_HOST)};
// SSRF 校验若做 DNS 解析，看到的是公网 IP
const origLookup = dns.lookup.bind(dns);
dns.lookup = (hostname, options, callback) => {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (hostname === IMAGE_HOST) {
    if (options && options.all) return callback(null, [{ address: '93.184.216.34', family: 4 }]);
    return callback(null, '93.184.216.34', 4);
  }
  return origLookup(hostname, options, callback);
};
if (dns.promises && dns.promises.lookup) {
  const origPromisesLookup = dns.promises.lookup.bind(dns.promises);
  dns.promises.lookup = async (hostname, options) => {
    if (hostname === IMAGE_HOST) {
      if (options && options.all) return [{ address: '93.184.216.34', family: 4 }];
      return { address: '93.184.216.34', family: 4 };
    }
    return origPromisesLookup(hostname, options);
  };
}
// 实际取图转发到本地 mock
const origFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  try {
    const u = new URL(typeof input === 'string' ? input : (input.href || input.url));
    if (u.hostname === IMAGE_HOST) {
      return origFetch(MOCK_BASE + u.pathname + u.search, init);
    }
  } catch {}
  return origFetch(input, init);
};
`;
  fs.writeFileSync(file, code);
  return file;
}

async function main() {
  const mock = createMockWechat();
  const mockBase = await mock.listen();
  const port = await freePort();
  const serviceBase = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxwright-sync-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const preload = writePreload(tmpDir, mockBase);

  const env = {
    ...process.env,
    PORT: String(port),
    PUBLIC_BASE_URL: serviceBase,
    COMPONENT_APPID: FAKE.componentAppId,
    COMPONENT_APPSECRET: FAKE.componentAppSecret,
    COMPONENT_TOKEN: FAKE.componentToken,
    COMPONENT_ENCODING_AES_KEY: FAKE.encodingAesKey,
    ADMIN_PASSWORD: FAKE.adminPassword,
    DATA_DIR: dataDir,
    // 服务侧未配置 CLI；convertMarkdown 的注入测试单独验证真实参数与环境变量
    WXWRIGHT_CLI: '',
    WECHAT_API_BASE: mockBase,
    // 反证测试：即使注入历史后门变量，SSRF 防护也必须生效
    ALLOW_PRIVATE_IMAGE_DOWNLOAD: '1',
    NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
  };

  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childLog = '';
  child.stdout.on('data', (d) => { childLog += d; });
  child.stderr.on('data', (d) => { childLog += d; });
  let childExited = null;
  child.on('exit', (code) => { childExited = code; });

  // 等服务起来（轮询首页，超时或子进程退出则报错）
  let up = false;
  for (let i = 0; i < 100 && !up; i += 1) {
    if (childExited !== null) break;
    try {
      const r = await fetch(`${serviceBase}/`);
      if (r.status < 500) up = true;
    } catch { /* 还没起来 */ }
    if (!up) await sleep(100);
  }
  if (!up) {
    console.log(`FAIL  服务启动 — 子进程退出码=${childExited}`);
    console.log('--- 子进程输出（假配置，无真实密钥）---');
    console.log(childLog.slice(-4000));
    child.kill('SIGKILL');
    await mock.close();
    process.exit(1);
  }

  let cookie = '';
  const api = async (method, p, body, useCookie = true) => {
    const resp = await fetch(`${serviceBase}${p}`, {
      method,
      redirect: 'manual',
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(useCookie && cookie ? { cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: resp.status, headers: resp.headers, text, json };
  };

  const certified = AUTHORIZERS['test-auth-code'];
  const nopublish = AUTHORIZERS['test-auth-code-nopublish'];
  let draftMediaId = null;

  try {
    await test('未登录访问工作台 API 返回 401', async () => {
      for (const p of ['/api/status', '/api/auth-url', '/api/records', '/api/me']) {
        const r = await api('GET', p, undefined, false);
        assert(r.status === 401, `GET ${p} 未登录应 401，实际 ${r.status}`);
      }
      const r = await api('POST', '/api/sync', { appid: certified.appid }, false);
      assert(r.status === 401, `POST /api/sync 未登录应 401，实际 ${r.status}`);
    });

    await test('错误口令登录被拒、正确口令登录成功并下发 HttpOnly cookie', async () => {
      const bad = await api('POST', '/api/login', { password: 'wrong-password' }, false);
      assert(bad.status === 401 || bad.status === 403, `错误口令应 401/403，实际 ${bad.status}`);
      const ok = await api('POST', '/api/login', { password: FAKE.adminPassword }, false);
      assert(ok.status === 200, `正确口令应 200，实际 ${ok.status}: ${ok.text}`);
      const setCookie = ok.headers.get('set-cookie') || '';
      assert(/httponly/i.test(setCookie), 'session cookie 应带 HttpOnly');
      cookie = setCookie.split(';')[0];
      assert(cookie.includes('='), '应下发 session cookie');
      const me = await api('GET', '/api/me');
      assert(me.status === 200, `登录后 /api/me 应 200，实际 ${me.status}`);
    });

    await test('ticket 接收：加密推送 component_verify_ticket 后状态变为已接收', async () => {
      const before = await api('GET', '/api/status');
      assert(before.status === 200, `/api/status 应 200，实际 ${before.status}`);
      assert(before.json.ticketReceived === false, '推送前 ticketReceived 应为 false');
      const pushed = await mock.pushTicket(serviceBase);
      assert(pushed.status === 200, `ticket 推送应 200，实际 ${pushed.status}: ${pushed.text}`);
      assert(pushed.text.trim() === 'success', `ticket 推送应回 success，实际: ${pushed.text}`);
      const after = await api('GET', '/api/status');
      assert(after.json.ticketReceived === true, '推送后 ticketReceived 应为 true');
    });

    await test('component token 换取 + auth url 生成', async () => {
      const r = await api('GET', '/api/auth-url');
      assert(r.status === 200, `/api/auth-url 应 200，实际 ${r.status}: ${r.text}`);
      const url = new URL(r.json.url);
      assert(
        url.origin + url.pathname === 'https://mp.weixin.qq.com/cgi-bin/componentloginpage',
        `授权页地址不对: ${r.json.url}`,
      );
      assert(url.searchParams.get('component_appid') === FAKE.componentAppId, 'component_appid 不对');
      assert(url.searchParams.get('pre_auth_code') === FAKE.preAuthCode, 'pre_auth_code 不对');
      assert(
        url.searchParams.get('redirect_uri') === `${serviceBase}/auth/callback`,
        `redirect_uri 不对: ${url.searchParams.get('redirect_uri')}`,
      );
      assert(url.searchParams.get('auth_type') === '1', 'auth_type 应为 1（公众号）');
      const tokenCall = mock.state.calls.find((c) => c.path === '/cgi-bin/component/api_component_token');
      assert(tokenCall, 'mock 应收到 api_component_token 调用');
      assert(
        tokenCall.json.component_verify_ticket === FAKE.ticket,
        '换 token 时应带上刚推送的 ticket',
      );
      const status = await api('GET', '/api/status');
      assert(status.json.componentTokenReady === true, 'componentTokenReady 应为 true');
    });

    await test('授权回调落库（已认证号）', async () => {
      const r = await api('GET', '/auth/callback?auth_code=test-auth-code');
      assert(r.status === 302, `授权回调应 302，实际 ${r.status}: ${r.text}`);
      const loc = r.headers.get('location') || '';
      assert(loc.includes(`bound=${certified.appid}`), `302 应带 bound=${certified.appid}，实际 ${loc}`);
      const status = await api('GET', '/api/status');
      const found = (status.json.authorizers || []).find((a) => a.appid === certified.appid);
      assert(found, '状态里应出现已绑定的公众号');
      assert(found.nickName === certified.nickName, `nickName 不对: ${found.nickName}`);
      assert(found.canPublish === true, '已认证号 canPublish 应为 true');
      const infoCall = mock.state.calls.find((c) => c.path === '/cgi-bin/component/api_get_authorizer_info');
      assert(infoCall, 'mock 应收到 api_get_authorizer_info 调用');
    });

    await test('授权回调落库（未认证号，canPublish=false）', async () => {
      const r = await api('GET', '/auth/callback?auth_code=test-auth-code-nopublish');
      assert(r.status === 302, `授权回调应 302，实际 ${r.status}: ${r.text}`);
      const status = await api('GET', '/api/status');
      const found = (status.json.authorizers || []).find((a) => a.appid === nopublish.appid);
      assert(found, '状态里应出现未认证号');
      assert(found.canPublish === false, '未认证号 canPublish 应为 false');
    });

    await test('同步草稿（含正文图替换与封面上传）', async () => {
      const contentHtml =
        `<p>正文第一段</p><p><img src="http://${IMAGE_HOST}/test-image.jpg" alt="图"></p><p>结尾</p>`;
      const r = await api('POST', '/api/sync', {
        appid: certified.appid,
        title: '测试文章标题',
        author: '测试作者',
        digest: '测试摘要',
        contentHtml,
        thumbUrl: `http://${IMAGE_HOST}/cover.jpg`,
      });
      assert(r.status === 200, `/api/sync 应 200，实际 ${r.status}: ${r.text}`);
      draftMediaId = r.json.draftMediaId;
      assert(draftMediaId === 'test-draft-media-id', `draftMediaId 不对: ${draftMediaId}`);
      assert(mock.state.uploads.length >= 1, 'mock 应收到 uploadimg 调用');
      assert(mock.state.materials.length >= 1, 'mock 应收到 add_material（封面）调用');
      const articles = mock.state.drafts.get(draftMediaId);
      assert(Array.isArray(articles) && articles.length === 1, 'mock 草稿箱应有 1 篇文章');
      const art = articles[0];
      assert(art.title === '测试文章标题', `草稿标题不对: ${art.title}`);
      assert(art.content.includes('mmbiz.qpic.cn'), '正文图 src 应替换为微信图床 URL');
      assert(!art.content.includes(IMAGE_HOST), '正文不应残留原始图片域名');
      assert(art.thumb_media_id === 'test-cover-media-id', `封面 thumb_media_id 不对: ${art.thumb_media_id}`);
    });

    await test('同步记录可查', async () => {
      const r = await api('GET', '/api/records');
      assert(r.status === 200, `/api/records 应 200，实际 ${r.status}`);
      const list = Array.isArray(r.json) ? r.json : r.json.records;
      assert(Array.isArray(list) && list.length >= 1, '应至少有一条同步记录');
      assert(JSON.stringify(list).includes('测试文章标题'), '记录应包含刚同步的标题');
    });

    await test('凭据加密落盘：state.json 不含明文授权令牌', async () => {
      const raw = fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8');
      assert(raw.includes('refreshTokenEnc'), '应保存加密的 refreshToken');
      assert(
        !raw.includes(AUTHORIZERS['test-auth-code'].refreshToken),
        'state.json 不得出现明文 refreshToken',
      );
      assert(
        !raw.includes(AUTHORIZERS['test-auth-code'].accessToken),
        'state.json 不得出现明文 accessToken',
      );
      assert(!/"refreshToken"\s*:/.test(raw), '不得残留明文 refreshToken 字段');
    });

    await test('正文 HTML 清洗：script 与事件属性被移除并提示', async () => {
      const r = await api('POST', '/api/sync', {
        appid: certified.appid,
        title: '清洗测试',
        contentHtml: '<p onclick="steal()">正文</p><script>alert(1)</script>',
      });
      assert(r.status === 200, `/api/sync 应 200，实际 ${r.status}: ${r.text}`);
      assert(
        (r.json.warnings || []).some((w) => w.includes('已移除不安全内容')),
        `应提示已移除不安全内容: ${JSON.stringify(r.json.warnings)}`,
      );
      const art = mock.state.drafts.get(r.json.draftMediaId)?.[0] || {};
      assert(!String(art.content).includes('<script'), '草稿中不得含 script');
      assert(!/onclick/i.test(String(art.content)), '草稿中不得含事件属性');
    });

    await test('正文 HTML 超过 2MB 被拒', async () => {
      const r = await api('POST', '/api/sync', {
        appid: certified.appid,
        title: '超大正文',
        contentHtml: `<p>${'a'.repeat(2 * 1024 * 1024)}</p>`,
      });
      assert(r.status === 413, `超大正文应 413，实际 ${r.status}: ${r.text.slice(0, 100)}`);
    });

    await test('发布成功（已认证号）', async () => {
      assert(draftMediaId, '前置：草稿应已同步');
      const r = await api('POST', '/api/publish', { appid: certified.appid, draftMediaId });
      assert(r.status === 200, `/api/publish 应 200，实际 ${r.status}: ${r.text}`);
      assert(
        r.text.includes('test-publish-id') || r.json?.ok === true || r.json?.success === true,
        `发布响应应含 publish_id 或成功标记: ${r.text}`,
      );
      const pub = mock.state.publishes.find((p) => p.appid === certified.appid);
      assert(pub && pub.mediaId === draftMediaId, 'mock 应收到对应草稿的 freepublish/submit');
    });

    await test('48001 错误分支（未认证号发布返回明确中文错误）', async () => {
      const r = await api('POST', '/api/publish', { appid: nopublish.appid, draftMediaId: draftMediaId || 'test-draft-media-id' });
      assert(r.status >= 400, `未认证号发布应返回错误状态，实际 ${r.status}: ${r.text}`);
      assert(
        r.text.includes('无发布接口权限') || r.text.includes('48001'),
        `错误信息应说明无发布接口权限: ${r.text}`,
      );
    });

    await test('消息被动回复解密校验（全网发布检测文本）', async () => {
      const pushed = await mock.pushTextMessage(
        serviceBase,
        certified.appid,
        'TESTCOMPONENT_MSG_TYPE_TEXT',
      );
      assert(pushed.status === 200, `消息推送应 200，实际 ${pushed.status}: ${pushed.text}`);
      const encMatch = pushed.text.match(/<Encrypt>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/Encrypt>/);
      assert(encMatch, `被动回复应为加密 XML，实际: ${pushed.text.slice(0, 200)}`);
      const crypto = new WxCrypto(FAKE.componentToken, FAKE.encodingAesKey, FAKE.componentAppId);
      const { message } = crypto.decrypt(encMatch[1].trim());
      assert(message.includes('<MsgType><![CDATA[text]]>') || message.includes('text'), '回复应为文本消息');
      assert(
        message.includes('TESTCOMPONENT_MSG_TYPE_TEXT_callback'),
        `检测文本应回 TESTCOMPONENT_MSG_TYPE_TEXT_callback，实际解密: ${message}`,
      );
      assert(message.includes('test-openid-1'), '回复 ToUserName 应为发送者 openid');
    });

    await test('微信回调 URL GET 校验：加密 echostr 验签解密后回明文，错签 403', async () => {
      const plain = 'wx-verify-echostr-plain';
      const enc = mock.crypto.encrypt(plain);
      const u = new URL(`${serviceBase}/wx/auth-events`);
      u.searchParams.set('msg_signature', enc.msgSignature);
      u.searchParams.set('timestamp', enc.timeStamp);
      u.searchParams.set('nonce', enc.nonce);
      u.searchParams.set('echostr', enc.encrypt);
      const ok = await fetch(u);
      assert(ok.status === 200, `GET 校验应 200，实际 ${ok.status}`);
      assert((await ok.text()) === plain, '加密 echostr 应解密后回明文');
      u.searchParams.set('msg_signature', 'bad-signature');
      const bad = await fetch(u);
      assert(bad.status === 403, `错签应 403，实际 ${bad.status}`);
    });

    await test('回调密文 appId 校验：错 appId 拒绝', async () => {
      const other = new WxCrypto(FAKE.componentToken, FAKE.encodingAesKey, 'wrong-component-appid');
      const enc = other.encrypt('<xml><InfoType><![CDATA[component_verify_ticket]]></InfoType></xml>');
      const u = new URL(`${serviceBase}/wx/auth-events`);
      u.searchParams.set('msg_signature', enc.msgSignature);
      u.searchParams.set('timestamp', enc.timeStamp);
      u.searchParams.set('nonce', enc.nonce);
      u.searchParams.set('encrypt_type', 'aes');
      const r = await fetch(u, {
        method: 'POST',
        headers: { 'content-type': 'text/xml' },
        body: `<xml><Encrypt><![CDATA[${enc.encrypt}]]></Encrypt></xml>`,
      });
      assert(r.status === 403, `错 appId 密文应 403，实际 ${r.status}`);
    });

    await test('正文图片 SSRF 防护：内网地址被拒且不上传', async () => {
      const uploadsBefore = mock.state.uploads.length;
      const r = await api('POST', '/api/sync', {
        appid: certified.appid,
        title: 'SSRF 测试',
        contentHtml: '<p><img src="http://127.0.0.1/secret.jpg"></p>',
      });
      assert(r.status === 200, `/api/sync 应 200，实际 ${r.status}: ${r.text}`);
      assert(
        (r.json.warnings || []).some((w) => w.includes('拒绝内网')),
        `应给出拒绝内网告警: ${JSON.stringify(r.json.warnings)}`,
      );
      assert(mock.state.uploads.length === uploadsBefore, '内网图片不得发生上传');
      const art = mock.state.drafts.get(r.json.draftMediaId);
      assert(art[0].content.includes('127.0.0.1'), '失败图片应保留原地址');
    });

    await test('unauthorized 事件删除授权方', async () => {
      const pushed = await mock.pushUnauthorized(serviceBase, nopublish.appid);
      assert(pushed.status === 200 && pushed.text.trim() === 'success', `unauthorized 应回 success，实际 ${pushed.status}: ${pushed.text}`);
      const status = await api('GET', '/api/status');
      const found = (status.json.authorizers || []).find((a) => a.appid === nopublish.appid);
      assert(!found, 'unauthorized 后状态里不应再有该公众号');
    });

    await test('发布状态轮询 /api/publish-status', async () => {
      const r = await api('POST', '/api/publish-status', {
        appid: certified.appid,
        publishId: 'test-publish-id',
      });
      assert(r.status === 200, `/api/publish-status 应 200，实际 ${r.status}: ${r.text}`);
      assert(r.json.published === true && r.json.publishStatus === 0, `应返回已发布状态: ${r.text}`);
      assert(String(r.json.articleUrl || '').includes('mp.weixin.qq.com'), '应返回文章链接');
      const rec = await api('GET', '/api/records');
      const hit = (rec.json.records || []).find((x) => x.publishId === 'test-publish-id');
      assert(hit && hit.publishState === 0, '同步记录应回写发布状态');
      assert(Array.isArray(hit.warnings), '同步记录应包含 warnings 数组');
    });

    await test('草稿箱管理：列表 / 详情 / 更新 / 删除', async () => {
      const list = await api('GET', `/api/drafts?appid=${certified.appid}`);
      assert(list.status === 200 && list.json.items.length >= 1, `草稿列表应非空: ${list.text}`);
      const mediaId = list.json.items[0].media_id;
      const get = await api('GET', `/api/drafts/${mediaId}?appid=${certified.appid}`);
      assert(get.status === 200 && get.json.news_item?.length === 1, `草稿详情应 200: ${get.text}`);
      const upd = await api('PUT', `/api/drafts/${mediaId}?appid=${certified.appid}`, {
        title: '更新后的草稿标题',
      });
      assert(upd.status === 200, `草稿更新应 200: ${upd.text}`);
      assert(mock.state.drafts.get(mediaId)[0].title === '更新后的草稿标题', 'mock 草稿标题应已更新');
      const del = await api('DELETE', `/api/drafts/${mediaId}?appid=${certified.appid}`);
      assert(del.status === 200 && !mock.state.drafts.has(mediaId), '草稿删除应生效');
    });

    await test('未配置 WXWRIGHT_CLI 时 /api/convert 给出明确提示', async () => {
      const r = await api('POST', '/api/convert', { markdown: '# 标题\n正文' });
      assert(r.status === 400 && r.json.error.includes('WXWRIGHT_CLI'), `应给出配置提示: ${r.text}`);
      const bad = await api('POST', '/api/convert', { markdown: '' });
      assert(bad.status === 400, `空 markdown 应 400，实际 ${bad.status}`);
    });

    await test('共享设计系统静态资源可访问且无穿越', async () => {
      const ok = await api('GET', '/design/tokens.css', undefined, false);
      assert(ok.status === 200 && ok.text.includes('--ds-alias-accent'), 'tokens.css 应正常返回');
      const prim = await api('GET', '/design/primitives.css', undefined, false);
      assert(prim.status === 200 && prim.text.includes('.ds-appframe'), 'primitives.css 应正常返回');
      const bad = await fetch(`${serviceBase}/design/../.env`);
      assert(bad.status === 404 || bad.status === 403, `目录穿越应拒绝，实际 ${bad.status}`);
    });

    await test('登出后恢复 401', async () => {
      const out = await api('POST', '/api/logout', {});
      assert(out.status === 200, `/api/logout 应 200，实际 ${out.status}`);
      const me = await api('GET', '/api/me');
      assert(me.status === 401, `登出后 /api/me 应 401，实际 ${me.status}`);
    });

    await test('登录限速按 socket IP，不信任未配置的 X-Forwarded-For', async () => {
      const attempt = async (xff) => {
        const r = await fetch(`${serviceBase}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
          body: JSON.stringify({ password: 'wrong-password' }),
        });
        return r.status;
      };
      // 5 次错误口令触发上限（每次换 XFF 也不得绕过；成功登录会清空计数）
      let last = 0;
      for (let i = 0; i < 5; i += 1) last = await attempt(`203.0.113.${i + 1}`);
      assert(last === 401, `第 5 次错误口令应 401，实际 ${last}`);
      const blocked = await attempt('203.0.113.99');
      assert(blocked === 429, `换 XFF 仍应 429（未开 TRUST_PROXY），实际 ${blocked}`);
    });
  } finally {
    child.kill('SIGTERM');
    await sleep(200);
    if (childExited === null) child.kill('SIGKILL');
    await mock.close();
    if (failCount === 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } else {
      console.log(`临时目录保留供排查: ${tmpDir}`);
      console.log('--- 子进程输出尾部（假配置，无真实密钥）---');
      console.log(childLog.slice(-2000));
    }
  }

  try {
    await testConvertMarkdownWithInjectedSpawn();
    passCount += 1;
    console.log('PASS  convertMarkdown 注入测试（CLI 参数 / 禁用 MP 上传 / 临时文件清理）');
  } catch (err) {
    failCount += 1;
    failures.push(`convertMarkdown 注入测试: ${err.message}`);
    console.log(`FAIL  convertMarkdown 注入测试 — ${err.message}`);
  }

  try {
    await testCliAndSanitizeUnits();
    passCount += 1;
    console.log('PASS  单元测试（validateHtml 注入 / sanitizeContentHtml / secretbox 往返）');
  } catch (err) {
    failCount += 1;
    failures.push(`单元测试: ${err.message}`);
    console.log(`FAIL  单元测试 — ${err.message}`);
  }

  console.log(`\n汇总: PASS ${passCount} / FAIL ${failCount}`);
  if (failures.length) {
    console.log('失败项:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exit(failCount === 0 ? 0 : 1);
}

async function testCliAndSanitizeUnits() {
  // validateHtml 注入：非零退出码仍应解析 JSON 里的 blocking_count
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxwright-validate-test-'));
  let captured = null;
  const fakeSpawn = (cmd, args, opts) => {
    captured = { cmd, args, env: opts.env };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit(
        'data',
        Buffer.from(JSON.stringify({ blocking_count: 2, violations: [{ rule_id: 'R-1.4' }] })),
      );
      child.emit('close', 1);
    });
    return child;
  };
  try {
    const out = await validateHtml(
      { wxwrightCli: 'fake-wxwright', dataDir: tmpDir },
      '<section style="width:600px">x</section>',
      fakeSpawn,
    );
    assert(out.available === true && out.blockingCount === 2, 'validateHtml 应透传 blocking_count');
    assert(captured.args[0] === 'validate' && captured.args.includes('--json'), 'CLI 参数应为 validate');
    assert(captured.env.WXWRIGHT_MP_DISABLE === '1', 'validate 必须关闭 MP 凭据');
    assert(fs.readdirSync(path.join(tmpDir, 'tmp')).length === 0, '临时 HTML 文件必须清理');
    const unavailable = await validateHtml({ wxwrightCli: '', dataDir: tmpDir }, '<p>x</p>');
    assert(unavailable.available === false && unavailable.blockingCount === 0, '未配置 CLI 应降级');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const doc = '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"><section><p>正文</p></section></body></html>';
  const frag = extractContentFragment(doc);
  assert(frag === '<section><p>正文</p></section>', `应提取 body 片段: ${frag}`);
  assert(extractContentFragment('<section><p>片段</p></section>') === '<section><p>片段</p></section>', '片段应原样保留');
  const wrapDoc = '<!doctype html><html><body style="margin:0"><section style="max-width: 677px; margin: 0 auto; padding: 24px 16px;"><section><p>内层</p></section></section></body></html>';
  assert(
    extractContentFragment(wrapDoc) === '<section><p>内层</p></section>',
    '应剥离 677px 预览外壳 section',
  );

  const dirty = '<p onclick="x()">a</p><script>alert(1)</script><a href="javascript:evil()">b</a>';
  const clean = sanitizeContentHtml(dirty);
  assert(!/script/i.test(clean.html) && !/onclick/i.test(clean.html) && !/javascript:/i.test(clean.html), '清洗不彻底');
  assert(clean.removed.includes('script') && clean.removed.includes('event-handler'), '清理项应可报告');

  const salt = newSalt();
  const key = deriveKey('test-admin-password', salt);
  const box = encryptString(key, 'secret-token');
  assert(!JSON.stringify(box).includes('secret-token'), '密文不得含明文');
  assert(decryptString(key, box) === 'secret-token', '解密应还原');
  let failed = false;
  try { decryptString(deriveKey('other-password', salt), box); } catch { failed = true; }
  assert(failed, '错误口令解密必须失败');
}

async function testConvertMarkdownWithInjectedSpawn() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxwright-convert-test-'));
  let captured = null;
  const cliJson = JSON.stringify({
    ok: false,
    html: '<section><p>转换结果</p></section>',
    title: '测试标题',
    violations: [{ rule: 'R-1', message: '块级限制' }],
    blocking_count: 1,
  });
  const fakeSpawn = (cmd, args, opts) => {
    captured = { cmd, args, env: opts.env };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(cliJson));
      child.emit('close', 1);
    });
    return child;
  };
  try {
    const out = await convertMarkdown(
      { wxwrightCli: 'fake-wxwright', dataDir: tmpDir },
      '# 测试标题\n正文',
      fakeSpawn,
    );
    assert(out.contentHtml.includes('转换结果'), '应返回 CLI 产出的 HTML');
    assert(out.blockingCount === 1 && out.violations.length === 1, '应透传合规规则命中');
    assert(captured.args[0] === 'convert' && captured.args.includes('wechat'), 'CLI 参数应为 wechat 转换');
    assert(captured.env.WXWRIGHT_MP_DISABLE === '1', '必须关闭 CLI 的 MP 凭据自动上传');
    assert(fs.readdirSync(path.join(tmpDir, 'tmp')).length === 0, '临时 Markdown 文件必须清理');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`测试运行器异常: ${err.stack || err.message}`);
  process.exit(1);
});
