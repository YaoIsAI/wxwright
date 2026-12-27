// HTTP 服务与路由：微信回调（授权事件/消息事件）、工作台 API、静态文件。
// 安全红线：日志只打方法/路径（不含 query）/状态码，绝不打印 secret/token/ticket/授权码；
// session cookie HttpOnly+SameSite=Lax；登录限速；远程图下载 SSRF 防护（逐跳复检）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig } from './config.js';
import { Store } from './store.js';
import { AuthManager } from './auth.js';
import * as wxcryptoModule from './wxcrypto.js';
import * as wechatModule from './wechat.js';

const WxCrypto = wxcryptoModule.WxCrypto || wxcryptoModule.default;
const WechatClient = wechatModule.WechatClient || wechatModule.default;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const SESSION_COOKIE = 'wxsession';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10 * 1000;
const MAX_REDIRECTS = 3;
// 微信全网发布检测专用测试公众号
const TEST_ACCOUNT_USERNAME = 'gh_3c884a361561';
const TEST_ACCOUNT_APPID = 'wx570bc396a51b8ff8';

// ---------- 通用工具 ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 10 * 1024 * 1024);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('JSON 格式错误'), { status: 400 });
  }
}

// 极简 XML 字段提取（微信推送结构固定，不引入解析库）；支持 CDATA 与普通文本
function xmlField(xml, tag) {
  const re = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${tag}>`);
  const m = xml.match(re);
  if (!m) return null;
  return (m[1] ?? m[2] ?? '').trim();
}

function cdata(s) {
  return `<![CDATA[${String(s).replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

// ---------- SSRF 防护 ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / 云元数据
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // CGNAT/benchmark
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // link-local fe80::/10
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
    if (lower.startsWith('ff')) return true; // multicast
    const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  return true; // 解析不了的一律按不安全处理
}

async function assertPublicUrl(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('仅允许 http/https 图片地址');
  }
  if (url.username || url.password) throw new Error('图片地址不允许携带凭据');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('图片地址缺少主机名');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('拒绝内网图片地址');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('拒绝内网/保留 IP 图片地址');
    return;
  }
  // 域名：全部解析结果都必须是公网地址（注：fetch 再次解析存在 DNS rebinding TOCTOU 残余，
  // 严格场景需按已验证 IP 连接并校验 Host/SNI，此处为简化实现）
  const records = await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!records.length) throw new Error('图片域名解析失败');
  for (const r of records) {
    if (isPrivateIp(r.address)) throw new Error('拒绝解析到内网的图片域名');
  }
}

async function downloadImage(rawUrl) {
  let url = new URL(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(url, { redirect: 'manual', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) throw new Error('图片重定向缺少 Location');
      if (hop === MAX_REDIRECTS) throw new Error('图片重定向次数过多');
      url = new URL(location, url); // 下一跳循环顶部逐跳复检
      continue;
    }
    if (!resp.ok) throw new Error(`图片下载失败 HTTP ${resp.status}`);
    const contentType = (resp.headers.get('content-type') || '').split(';')[0].trim();
    if (contentType && !contentType.startsWith('image/')) {
      throw new Error(`远程地址不是图片（${contentType}）`);
    }
    const declared = Number(resp.headers.get('content-length') || 0);
    if (declared > IMAGE_MAX_BYTES) throw new Error('图片超过 10MB 上限');
    const chunks = [];
    let size = 0;
    for await (const chunk of resp.body) {
      size += chunk.length;
      if (size > IMAGE_MAX_BYTES) throw new Error('图片超过 10MB 上限');
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    const extByType = {
      'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
      'image/webp': 'webp', 'image/bmp': 'bmp',
    };
    let ext = extByType[contentType];
    if (!ext) {
      const m = url.pathname.match(/\.(jpe?g|png|gif|webp|bmp)$/i);
      ext = m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
    }
    return {
      buffer,
      filename: `image.${ext}`,
      contentType: contentType || `image/${ext === 'jpg' ? 'jpeg' : ext}`,
    };
  }
  throw new Error('图片下载失败');
}

// 微信接口返回形状宽容归一
function pickField(result, keys) {
  if (!result) return null;
  if (typeof result === 'string') return result;
  for (const k of keys) if (result[k]) return result[k];
  return null;
}

// ---------- 服务 ----------
export function createServer({ config, store, auth, wechat, wxCrypto }) {
  const sessions = new Map(); // id -> expiresAt
  const loginFails = new Map(); // ip -> {count, firstAt, lockedUntil}

  function sessionId(req) {
    const id = parseCookies(req)[SESSION_COOKIE];
    if (!id) return null;
    const expiresAt = sessions.get(id);
    if (!expiresAt || expiresAt < Date.now()) {
      sessions.delete(id);
      return null;
    }
    return id;
  }

  function requireLogin(req, res) {
    if (sessionId(req)) return true;
    sendJson(res, 401, { error: '未登录' });
    return false;
  }

  // 解密微信回调：验签 -> 解密 -> 返回明文 XML；失败抛带 status 的错误
  async function decryptCallback(req, url) {
    const buf = await readBody(req, 1024 * 1024);
    const xml = buf.toString('utf8');
    const encrypt = xmlField(xml, 'Encrypt');
    if (!encrypt) throw Object.assign(new Error('回调缺少 Encrypt'), { status: 400 });
    const msgSignature = url.searchParams.get('msg_signature') || '';
    const timestamp = url.searchParams.get('timestamp') || '';
    const nonce = url.searchParams.get('nonce') || '';
    if (!wxCrypto.verifySignature(msgSignature, timestamp, nonce, encrypt)) {
      throw Object.assign(new Error('回调签名校验失败'), { status: 403 });
    }
    const { message, appId } = wxCrypto.decrypt(encrypt);
    // WXBizMsgCrypt 要求核对内嵌 appId，防止错投/伪造密文
    if (appId !== config.componentAppId) {
      throw Object.assign(new Error('回调 appId 不匹配'), { status: 403 });
    }
    return message;
  }

  // 微信配置第三方平台回调 URL 时的 GET 校验：加密模式下 echostr 是密文，
  // 验签解密后必须回明文；明文模式（无 msg_signature）原样回 echostr。
  function handleWxVerification(req, res, url) {
    const echostr = url.searchParams.get('echostr') || '';
    const msgSignature = url.searchParams.get('msg_signature');
    if (msgSignature && echostr) {
      const timestamp = url.searchParams.get('timestamp') || '';
      const nonce = url.searchParams.get('nonce') || '';
      if (!wxCrypto.verifySignature(msgSignature, timestamp, nonce, echostr)) {
        return sendText(res, 403, 'Forbidden');
      }
      let decrypted;
      try {
        decrypted = wxCrypto.decrypt(echostr);
      } catch {
        return sendText(res, 403, 'Forbidden');
      }
      if (decrypted.appId !== config.componentAppId) return sendText(res, 403, 'Forbidden');
      return sendText(res, 200, decrypted.message);
    }
    return sendText(res, 200, echostr);
  }

  function encryptedReply(res, replyXml) {
    const enc = wxCrypto.encrypt(replyXml);
    const encrypt = enc.encrypt ?? enc.Encrypt;
    const msgSignature = enc.msgSignature ?? enc.MsgSignature;
    const timeStamp = enc.timeStamp ?? enc.TimeStamp ?? enc.timestamp;
    const nonce = enc.nonce ?? enc.Nonce;
    const body =
      `<xml><Encrypt>${cdata(encrypt)}</Encrypt>` +
      `<MsgSignature>${cdata(msgSignature)}</MsgSignature>` +
      `<TimeStamp>${timeStamp}</TimeStamp>` +
      `<Nonce>${cdata(nonce)}</Nonce></xml>`;
    sendText(res, 200, body, 'application/xml; charset=utf-8');
  }

  function textReplyXml(incoming, content) {
    return (
      `<xml><ToUserName>${cdata(xmlField(incoming, 'FromUserName') || '')}</ToUserName>` +
      `<FromUserName>${cdata(xmlField(incoming, 'ToUserName') || '')}</FromUserName>` +
      `<CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime>` +
      `<MsgType>${cdata('text')}</MsgType><Content>${cdata(content)}</Content></xml>`
    );
  }

  async function handleAuthEvents(req, res, url) {
    if (req.method === 'GET') return handleWxVerification(req, res, url);
    const xml = await decryptCallback(req, url);
    const infoType = xmlField(xml, 'InfoType') || '';
    if (infoType === 'component_verify_ticket') {
      const ticket = xmlField(xml, 'ComponentVerifyTicket');
      if (ticket) auth.handleTicket(ticket);
      console.log('[wx] 收到 component_verify_ticket（已保存）');
    } else if (infoType === 'authorized' || infoType === 'updateauthorized') {
      // 仅记录；落库由 /auth/callback 用 auth_code 完成，避免授权码被重复消费
      console.log(`[wx] 授权事件 ${infoType} appid=${xmlField(xml, 'AuthorizerAppid') || ''}`);
    } else if (infoType === 'unauthorized') {
      const appid = xmlField(xml, 'AuthorizerAppid');
      if (appid) auth.removeAuthorizer(appid);
      console.log(`[wx] 取消授权 appid=${appid || ''}`);
    } else {
      console.log(`[wx] 授权事件 ${infoType || '(未知)'}`);
    }
    return sendText(res, 200, 'success');
  }

  async function handleMessages(req, res, url, appid) {
    if (req.method === 'GET') return handleWxVerification(req, res, url);
    const xml = await decryptCallback(req, url);
    const msgType = (xmlField(xml, 'MsgType') || '').toLowerCase();
    const toUserName = xmlField(xml, 'ToUserName') || '';
    const isTestAccount = toUserName === TEST_ACCOUNT_USERNAME || appid === TEST_ACCOUNT_APPID;

    // 全网发布接入检测（官方规则）：
    // 1) 事件消息 -> 文本回复 event + "from_callback"（仅检测专用测试号，避免真实粉丝收到怪回复）
    // 2) 文本 TESTCOMPONENT_MSG_TYPE_TEXT -> 回复 TESTCOMPONENT_MSG_TYPE_TEXT_callback
    // 3) 文本 QUERY_AUTH_CODE:<code> -> 立即回空串，再用 code 换 authorizer token，
    //    调客服消息接口发文本 <code>_from_api
    if (msgType === 'event' && isTestAccount) {
      const event = xmlField(xml, 'Event') || '';
      return encryptedReply(res, textReplyXml(xml, `${event}from_callback`));
    }
    if (msgType === 'text') {
      const content = (xmlField(xml, 'Content') || '').trim();
      if (content === 'TESTCOMPONENT_MSG_TYPE_TEXT') {
        return encryptedReply(res, textReplyXml(xml, 'TESTCOMPONENT_MSG_TYPE_TEXT_callback'));
      }
      if (content.startsWith('QUERY_AUTH_CODE:')) {
        const queryAuthCode = content.slice('QUERY_AUTH_CODE:'.length).trim();
        const fromUser = xmlField(xml, 'FromUserName') || '';
        sendText(res, 200, ''); // 5 秒内先回空串，客服消息异步发送
        (async () => {
          try {
            const componentToken = await auth.getComponentToken();
            const authResult = await wechat.queryAuth(componentToken, queryAuthCode);
            const authorizerToken = pickField(authResult, [
              'authorizerAccessToken', 'authorizer_access_token',
            ]) || authResult?.authorization_info?.authorizer_access_token;
            if (!authorizerToken) throw new Error('未取得 authorizer token');
            const data = await wechat.sendCustomText(
              authorizerToken,
              fromUser,
              `${queryAuthCode}_from_api`,
            );
            if (data?.errcode) {
              console.log(`[wx] 全网发布检测客服消息发送失败 errcode=${data.errcode}`);
            }
          } catch (err) {
            console.log(`[wx] 全网发布检测 QUERY_AUTH_CODE 处理失败：${err.message}`);
          }
        })();
        return;
      }
    }
    // 普通消息：本产品不做粉丝回复，回 success 表示已收到
    return sendText(res, 200, 'success');
  }

  async function handleSync(req, res) {
    const body = await readJson(req);
    const { appid, title, author, digest, contentHtml, coverMediaId, thumbUrl, images } = body;
    if (!appid || !title || !contentHtml) {
      return sendJson(res, 400, { error: '缺少 appid/title/contentHtml' });
    }
    if (!store.get().authorizers[appid]) {
      return sendJson(res, 400, { error: `公众号未绑定：${appid}` });
    }
    const accessToken = await auth.getAuthorizerToken(appid);
    const warnings = [];
    let content = String(contentHtml);

    // 收集正文远程图（img src）+ 显式 images 列表，去重；跳过已是微信图床与 data: 图
    const urls = new Set();
    for (const m of content.matchAll(/<img[^>]+src\s*=\s*["']([^"']+)["']/gi)) urls.add(m[1]);
    if (Array.isArray(images)) {
      for (const img of images) if (img?.url) urls.add(String(img.url));
    }
    for (const rawUrl of urls) {
      if (!/^https?:\/\//i.test(rawUrl)) continue;
      let host = '';
      try { host = new URL(rawUrl).hostname; } catch { continue; }
      if (host.endsWith('mmbiz.qpic.cn') || host.endsWith('mmbiz.qlogo.cn')) continue;
      try {
        const img = await downloadImage(rawUrl);
        const uploaded = await wechat.uploadImg(accessToken, img.buffer, img.filename, img.contentType);
        const newUrl = pickField(uploaded, ['url']);
        if (!newUrl) throw new Error('uploadimg 未返回 url');
        content = content.split(rawUrl).join(newUrl);
      } catch (err) {
        warnings.push(`正文图片同步失败（已保留原地址，微信可能不显示）：${err.message}`);
      }
    }

    // 封面：coverMediaId 优先，否则 thumbUrl 下载后 addMaterial
    let thumbMediaId = coverMediaId || '';
    if (!thumbMediaId && thumbUrl) {
      const img = await downloadImage(String(thumbUrl));
      const material = await wechat.addMaterial(accessToken, img.buffer, img.filename, img.contentType);
      thumbMediaId = pickField(material, ['mediaId', 'media_id']) || '';
      if (!thumbMediaId) throw new Error('封面素材上传失败：微信未返回 media_id');
    }
    if (!thumbMediaId) warnings.push('未提供封面（coverMediaId/thumbUrl），微信草稿可能被拒');

    const draft = await wechat.addDraft(accessToken, [
      {
        title: String(title),
        author: author ? String(author) : '',
        digest: digest ? String(digest) : '',
        content,
        thumb_media_id: thumbMediaId,
        need_open_comment: 0,
        only_fans_can_comment: 0,
      },
    ]);
    const draftMediaId = pickField(draft, ['mediaId', 'media_id']);
    if (!draftMediaId) throw new Error('新建草稿失败：微信未返回 media_id');

    const record = {
      id: crypto.randomBytes(8).toString('hex'),
      appid,
      title: String(title),
      draftMediaId,
      status: 'draft',
      createdAt: new Date().toISOString(),
    };
    store.update((s) => {
      s.syncRecords.unshift(record);
      s.syncRecords = s.syncRecords.slice(0, 200);
    });
    console.log(`[sync] 草稿同步成功 appid=${appid}`);
    return sendJson(res, 200, { draftMediaId, warnings });
  }

  async function handlePublish(req, res) {
    const body = await readJson(req);
    const { appid, draftMediaId } = body;
    if (!appid || !draftMediaId) {
      return sendJson(res, 400, { error: '缺少 appid/draftMediaId' });
    }
    if (!store.get().authorizers[appid]) {
      return sendJson(res, 400, { error: `公众号未绑定：${appid}` });
    }
    const accessToken = await auth.getAuthorizerToken(appid);
    try {
      const result = await wechat.freepublishSubmit(accessToken, draftMediaId);
      const publishId = pickField(result, ['publishId', 'publish_id']);
      store.update((s) => {
        const r = s.syncRecords.find((x) => x.draftMediaId === draftMediaId && x.appid === appid);
        if (r) {
          r.status = 'published';
          r.publishId = publishId;
          r.publishedAt = new Date().toISOString();
        }
      });
      console.log(`[publish] 发布提交成功 appid=${appid}`);
      return sendJson(res, 200, { publishId });
    } catch (err) {
      if (err && Number(err.errcode) === 48001) {
        return sendJson(res, 403, {
          error: '该公众号无发布接口权限（个人/未认证号只能同步草稿）',
          errcode: 48001,
        });
      }
      throw err;
    }
  }

  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
  };

  function handleStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
    const filePath = path.resolve(PUBLIC_DIR, rel);
    if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
      return sendText(res, 403, 'Forbidden');
    }
    fs.readFile(filePath, (err, data) => {
      if (err) return sendText(res, 404, 'Not Found');
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': data.length,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      });
      res.end(data);
    });
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendText(res, 400, 'Bad Request');
    }
    const pathname = url.pathname;
    res.on('finish', () => {
      // 只打路径不打 query（query 里可能有 auth_code/echostr）
      console.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
    });

    try {
      // 微信回调（无需登录，靠签名+加密校验）
      if (pathname === '/wx/auth-events') return await handleAuthEvents(req, res, url);
      const msgMatch = pathname.match(/^\/wx\/messages\/([^/]+)$/);
      if (msgMatch) return await handleMessages(req, res, url, decodeURIComponent(msgMatch[1]));

      // 登录
      if (pathname === '/api/login' && req.method === 'POST') {
        const ip = req.socket.remoteAddress || 'unknown';
        const fail = loginFails.get(ip);
        if (fail?.lockedUntil && fail.lockedUntil > Date.now()) {
          return sendJson(res, 429, { error: '登录失败次数过多，请稍后再试' });
        }
        const body = await readJson(req);
        if (!body.password || !timingSafeEqualStr(body.password, config.adminPassword)) {
          const now = Date.now();
          const entry =
            fail && now - fail.firstAt < LOGIN_WINDOW_MS
              ? fail
              : { count: 0, firstAt: now, lockedUntil: 0 };
          entry.count += 1;
          if (entry.count >= LOGIN_MAX_FAILS) entry.lockedUntil = now + LOGIN_WINDOW_MS;
          loginFails.set(ip, entry);
          return sendJson(res, 401, { error: '口令错误' });
        }
        loginFails.delete(ip);
        const id = crypto.randomBytes(32).toString('hex');
        sessions.set(id, Date.now() + SESSION_TTL_MS);
        const secure = config.publicBaseUrl.startsWith('https:') ? '; Secure' : '';
        res.setHeader(
          'Set-Cookie',
          `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
        );
        return sendJson(res, 200, { ok: true });
      }

      // 授权回调（浏览器跳转，带工作台 session cookie）
      if (pathname === '/auth/callback' && req.method === 'GET') {
        if (!requireLogin(req, res)) return;
        const authCode = url.searchParams.get('auth_code');
        if (!authCode) return sendJson(res, 400, { error: '缺少 auth_code' });
        const bound = await auth.handleAuthCallback(authCode);
        res.writeHead(302, { Location: `/?bound=${encodeURIComponent(bound.appid)}` });
        return res.end();
      }

      // 工作台 API（需登录）
      if (pathname.startsWith('/api/')) {
        if (!requireLogin(req, res)) return;

        if (pathname === '/api/logout' && req.method === 'POST') {
          const id = sessionId(req);
          if (id) sessions.delete(id);
          res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
          return sendJson(res, 200, { ok: true });
        }
        if (pathname === '/api/me' && req.method === 'GET') {
          return sendJson(res, 200, { authenticated: true });
        }
        if (pathname === '/api/status' && req.method === 'GET') {
          const state = store.get();
          let componentTokenReady = false;
          if (state.componentVerifyTicket) {
            try {
              await auth.getComponentToken();
              componentTokenReady = true;
            } catch {
              componentTokenReady = false;
            }
          }
          return sendJson(res, 200, {
            ticketReceived: Boolean(state.componentVerifyTicket),
            componentTokenReady,
            authorizers: auth.listAuthorizers(),
          });
        }
        if (pathname === '/api/auth-url' && req.method === 'GET') {
          const authUrl = await auth.buildAuthUrl(`${config.publicBaseUrl}/auth/callback`);
          return sendJson(res, 200, { url: authUrl });
        }
        const delMatch = pathname.match(/^\/api\/authorizers\/([^/]+)$/);
        if (delMatch && req.method === 'DELETE') {
          const existed = auth.removeAuthorizer(decodeURIComponent(delMatch[1]));
          return sendJson(res, 200, { ok: true, existed });
        }
        if (pathname === '/api/sync' && req.method === 'POST') return await handleSync(req, res);
        if (pathname === '/api/publish' && req.method === 'POST') return await handlePublish(req, res);
        if (pathname === '/api/records' && req.method === 'GET') {
          return sendJson(res, 200, { records: store.get().syncRecords });
        }
        return sendJson(res, 404, { error: '接口不存在' });
      }

      if (req.method === 'GET') return handleStatic(req, res, pathname);
      return sendText(res, 404, 'Not Found');
    } catch (err) {
      const status = err.status || (err.errcode != null ? 502 : 500);
      const message =
        err.errcode != null
          ? `微信接口错误 ${err.errcode}：${err.errmsg || err.message || ''}`
          : err.message || '服务器错误';
      if (status >= 500) console.log(`[error] ${req.method} ${pathname} ${message}`);
      if (!res.headersSent) return sendJson(res, status, { error: message, errcode: err.errcode });
      return res.end();
    }
  });

  return server;
}

export function start(config = loadConfig()) {
  const store = new Store(config.dataDir);
  store.load();
  const wechat = new WechatClient({
    apiBase: config.wechatApiBase,
    componentAppId: config.componentAppId,
    componentAppSecret: config.componentAppSecret,
  });
  const auth = new AuthManager({ config, store, wechat });
  const wxCrypto = new WxCrypto(
    config.componentToken,
    config.componentEncodingAesKey,
    config.componentAppId,
  );
  const server = createServer({ config, store, auth, wechat, wxCrypto });
  server.listen(config.port, () => {
    console.log(`wxwright-sync 已启动 http://localhost:${config.port}（公开地址 ${config.publicBaseUrl}）`);
  });
  return server;
}

// 直接运行时启动监听；被 import 时只导出 createServer/start
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    start();
  } catch (err) {
    console.error(`启动失败：${err.message}`);
    process.exit(1);
  }
}
