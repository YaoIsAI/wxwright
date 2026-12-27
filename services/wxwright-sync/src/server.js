// HTTP 服务与路由：微信回调（授权事件/消息事件）、工作台 API、静态文件。
// 安全红线：日志只打方法/路径（不含 query）/状态码，绝不打印 secret/token/ticket/授权码；
// session cookie HttpOnly+SameSite=Lax；登录限速；远程图下载 SSRF 防护（逐跳复检）。
import http from 'node:http';
import { spawn } from 'node:child_process';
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
// 仓库根：共享设计系统 design/tokens.css 与 design/primitives.css 的唯一事实源
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const STATIC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

const SESSION_COOKIE = 'wxsession';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10 * 1000;
const MAX_REDIRECTS = 3;
const MARKDOWN_MAX_BYTES = 2 * 1024 * 1024;
const CONTENT_MAX_BYTES = 2 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 60 * 1000;
const CLI_OUTPUT_LIMIT = 10 * 1024 * 1024;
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

// ---------- wxwright 引擎 CLI 桥 ----------
// 统一以 WXWRIGHT_MP_DISABLE=1 与隔离配置目录调用 CLI：纯转换/校验绝不触发
// 本机公众号凭据的自动上传，也不读取同机其他用途的 config.toml。
function cliEnv(config) {
  const env = { ...process.env, WXWRIGHT_MP_DISABLE: '1' };
  if (process.platform === 'win32') env.APPDATA = path.join(config.dataDir, 'cli-appdata');
  else env.XDG_CONFIG_HOME = path.join(config.dataDir, 'cli-xdg');
  return env;
}

function spawnCli(config, args, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(config.wxwrightCli, args, { env: cliEnv(config), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let overflow = false;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      reject(Object.assign(new Error('wxwright CLI 执行超时（60 秒）'), { status: 504 }));
    }, CONVERT_TIMEOUT_MS);
    const collect = (chunk, which) => {
      if (overflow) return;
      if (stdout.length + stderr.length + chunk.length > CLI_OUTPUT_LIMIT) {
        overflow = true;
        child.kill('SIGKILL');
        return;
      }
      if (which === 'out') stdout += chunk;
      else stderr += chunk;
    };
    child.stdout.on('data', (d) => collect(d, 'out'));
    child.stderr.on('data', (d) => collect(d, 'err'));
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(`无法启动 wxwright CLI：${err.code || '未知错误'}`), { status: 502 }));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (overflow) {
        reject(Object.assign(new Error('CLI 输出超过 10MB 上限'), { status: 502 }));
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

function withTempFile(config, ext, buf, fn) {
  const tmpDir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const file = path.join(tmpDir, `cli-${process.pid}-${crypto.randomBytes(8).toString('hex')}.${ext}`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return Promise.resolve()
    .then(() => fn(file))
    .finally(() => { try { fs.unlinkSync(file); } catch { /* 已清理或不存在 */ } });
}

function parseCliJson(result) {
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    throw Object.assign(
      new Error(`wxwright CLI 输出不是合法 JSON（退出码 ${result.code}）`),
      { status: 502 },
    );
  }
}

// CLI 的 `html` 字段是带 head/meta/body 的预览整文档；公众号草稿正文只应发
// <body> 内片段（与 MCP draft_create 用 result.html 片段一致，也避免 meta 被微信拒）。
const WRAP_SECTION_OPEN = /^<section style="max-width: 677px; margin: 0 auto; padding: 24px 16px;">/;

export function extractContentFragment(input) {
  const s = String(input || '');
  if (!/<html[\s>]|<!doctype/i.test(s)) return s.trim();
  const m = s.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i);
  let body = (m ? m[1] : s).trim();
  // wrap_document 的外层 677px 预览容器不属于草稿正文（会被 R-1.4 判违规）
  if (WRAP_SECTION_OPEN.test(body) && body.endsWith('</section>')) {
    body = body.replace(WRAP_SECTION_OPEN, '').replace(/<\/section>$/, '').trim();
  }
  return body;
}

export async function convertMarkdown(config, markdown, spawnImpl = spawn) {
  if (!config.wxwrightCli) {
    throw Object.assign(
      new Error('未配置 WXWRIGHT_CLI：请在环境变量中设置 wxwright 可执行文件路径，或在工作台粘贴已排版 HTML'),
      { status: 400 },
    );
  }
  const buf = Buffer.from(String(markdown), 'utf8');
  if (!buf.length) throw Object.assign(new Error('Markdown 内容为空'), { status: 400 });
  if (buf.length > MARKDOWN_MAX_BYTES) {
    throw Object.assign(new Error('Markdown 超过 2MB 上限'), { status: 413 });
  }
  return withTempFile(config, 'md', buf, async (mdPath) => {
    const result = await spawnCli(config, ['convert', mdPath, '--platform', 'wechat', '--out', '-', '--json'], spawnImpl);
    const data = parseCliJson(result);
    return {
      // 新版 CLI 直接给未包裹片段 content_html；旧版回退到从整文档剥离
      contentHtml: data.content_html || extractContentFragment(data.html || ''),
      title: data.title || '',
      violations: Array.isArray(data.violations) ? data.violations : [],
      blockingCount: Number(data.blocking_count || 0),
      ok: Boolean(data.ok),
    };
  });
}

// 对已排版 HTML 做微信官方规范校验（blocking_count 为阻塞级违规数）。
// 未配置 CLI 时返回 available=false，由调用方决定降级策略。
export async function validateHtml(config, html, spawnImpl = spawn) {
  if (!config.wxwrightCli) return { available: false, violations: [], blockingCount: 0 };
  return withTempFile(config, 'html', Buffer.from(extractContentFragment(html), 'utf8'), async (file) => {
    const result = await spawnCli(config, ['validate', file, '--platform', 'wechat', '--json'], spawnImpl);
    const data = parseCliJson(result);
    return {
      available: true,
      violations: Array.isArray(data.violations) ? data.violations : [],
      blockingCount: Number(data.blocking_count || 0),
    };
  });
}

// 剥离不可信 HTML 里的脚本/事件属性/伪协议（微信草稿不接受这些）。
export function sanitizeContentHtml(input) {
  let html = String(input);
  const removed = [];
  const strip = (re, replacement) => {
    const before = html;
    html = html.replace(re, replacement);
    if (html !== before) return true;
    return false;
  };
  if (strip(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')) removed.push('script');
  if (strip(/<script\b[^>]*\/>/gi, '')) removed.push('script');
  if (strip(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')) removed.push('event-handler');
  if (strip(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"')) removed.push('javascript-url');
  return { html, removed: [...new Set(removed)] };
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

  function clientIp(req) {
    if (config.trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) return xff;
    }
    return req.socket.remoteAddress || 'unknown';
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
    const force = body.force === true;
    if (!appid || !title || !contentHtml) {
      return sendJson(res, 400, { error: '缺少 appid/title/contentHtml' });
    }
    if (Buffer.byteLength(String(contentHtml), 'utf8') > CONTENT_MAX_BYTES) {
      return sendJson(res, 413, { error: '正文 HTML 超过 2MB 上限' });
    }
    if (!store.get().authorizers[appid]) {
      return sendJson(res, 400, { error: `公众号未绑定：${appid}` });
    }
    const accessToken = await auth.getAuthorizerToken(appid);
    const warnings = [];
    const cleaned = sanitizeContentHtml(contentHtml);
    if (cleaned.removed.length) warnings.push(`已移除不安全内容：${cleaned.removed.join(', ')}`);
    let content = extractContentFragment(cleaned.html);

    // 合规阻断：配置 CLI 时服务端独立校验（不信任前端）；阻塞违规需显式 force
    const verdict = await validateHtml(config, content);
    if (verdict.available && verdict.blockingCount > 0) {
      if (!force) {
        return sendJson(res, 409, {
          error: `内容存在 ${verdict.blockingCount} 项阻塞级合规违规，请先修复或显式确认强制同步`,
          blockingCount: verdict.blockingCount,
          violations: verdict.violations,
        });
      }
      warnings.push(`已强制同步 ${verdict.blockingCount} 项阻塞级合规违规`);
    }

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
      warnings,
      forced: force || undefined,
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

  async function tokenForBoundAppid(appid, res) {
    if (!appid || !store.get().authorizers[appid]) {
      sendJson(res, 400, { error: appid ? `公众号未绑定：${appid}` : '缺少 appid' });
      return null;
    }
    return auth.getAuthorizerToken(appid);
  }

  // 微信发表是异步的：submit 返回 publish_id 后须用 get 轮询真实结果
  async function handlePublishStatus(req, res) {
    const body = await readJson(req);
    const { appid, publishId } = body;
    if (!publishId) return sendJson(res, 400, { error: '缺少 publishId' });
    const accessToken = await tokenForBoundAppid(appid, res);
    if (!accessToken) return;
    const result = await wechat.freepublishGet(accessToken, publishId);
    const state = Number(result.publish_status ?? result.publishStatus ?? -1);
    const published = state === 0;
    store.update((s) => {
      const r = s.syncRecords.find((x) => x.publishId === publishId && x.appid === appid);
      if (r) {
        r.publishState = state;
        r.publishStatusText = published ? '已发布' : (result.errmsg || `发表状态 ${state}`);
      }
    });
    return sendJson(res, 200, {
      publishId,
      publishStatus: state,
      published,
      articleUrl:
        result.article_url ??
        result.articleUrl ??
        result.article_detail?.item?.[0]?.article_url ??
        null,
      errmsg: result.errmsg || null,
    });
  }

  // 草稿箱管理：列表（no_content=1 轻列表）/ 取详情 / 更新 / 删除
  async function handleDraftsList(req, res, url) {
    const appid = url.searchParams.get('appid');
    const accessToken = await tokenForBoundAppid(appid, res);
    if (!accessToken) return;
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
    const count = Math.min(20, Math.max(1, Number(url.searchParams.get('count') || 20) || 20));
    const data = await wechat.listDrafts(accessToken, offset, count, 1);
    return sendJson(res, 200, {
      totalCount: Number(data.total_count ?? 0),
      itemCount: Number(data.item_count ?? 0),
      items: Array.isArray(data.item) ? data.item : [],
    });
  }

  async function handleDraftGet(req, res, url, mediaId) {
    const appid = url.searchParams.get('appid');
    const accessToken = await tokenForBoundAppid(appid, res);
    if (!accessToken) return;
    return sendJson(res, 200, await wechat.getDraft(accessToken, mediaId));
  }

  async function handleDraftUpdate(req, res, url, mediaId) {
    const appid = url.searchParams.get('appid');
    const accessToken = await tokenForBoundAppid(appid, res);
    if (!accessToken) return;
    const body = await readJson(req);
    const index = Math.max(0, Number(url.searchParams.get('index') ?? body.index ?? 0) || 0);
    const current = await wechat.getDraft(accessToken, mediaId);
    const newsItem = Array.isArray(current.news_item) ? current.news_item[index] : null;
    if (!newsItem) return sendJson(res, 404, { error: '草稿不存在或索引越界' });
    const article = {
      ...newsItem,
      title: body.title ?? newsItem.title,
      author: body.author ?? newsItem.author,
      digest: body.digest ?? newsItem.digest,
      content: body.contentHtml ?? body.content ?? newsItem.content,
      thumb_media_id: body.thumbMediaId ?? newsItem.thumb_media_id,
      need_open_comment: newsItem.need_open_comment ?? 0,
      only_fans_can_comment: newsItem.only_fans_can_comment ?? 0,
    };
    await wechat.updateDraft(accessToken, mediaId, index, article);
    return sendJson(res, 200, { ok: true, mediaId, index });
  }

  async function handleDraftDelete(req, res, url, mediaId) {
    const appid = url.searchParams.get('appid');
    const accessToken = await tokenForBoundAppid(appid, res);
    if (!accessToken) return;
    await wechat.deleteDraft(accessToken, mediaId);
    store.update((s) => {
      for (const r of s.syncRecords) {
        if (r.appid === appid && r.draftMediaId === mediaId) r.status = 'deleted';
      }
    });
    return sendJson(res, 200, { ok: true, mediaId });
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
    // 共享设计系统白名单（严格两个文件名，杜绝目录穿越）
    if (pathname === '/design/tokens.css' || pathname === '/design/primitives.css') {
      const file = path.join(REPO_ROOT, pathname.slice(1));
      return fs.readFile(file, (err, data) => {
        if (err) return sendText(res, 404, 'Not Found');
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': data.length,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': STATIC_CSP,
        });
        res.end(data);
      });
    }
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
        'Content-Security-Policy': STATIC_CSP,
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
        const ip = clientIp(req);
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

      // 工作台 API（表驱动，需登录；精确路径优先，动态段在后）
      if (pathname.startsWith('/api/')) {
        if (!requireLogin(req, res)) return;
        const routes = [
          ['POST', '/api/logout', () => {
            const id = sessionId(req);
            if (id) sessions.delete(id);
            res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
            return sendJson(res, 200, { ok: true });
          }],
          ['GET', '/api/me', () => sendJson(res, 200, { authenticated: true })],
          ['GET', '/api/status', async () => {
            const state = store.get();
            let componentTokenReady = false;
            if (state.componentVerifyTicket) {
              try { await auth.getComponentToken(); componentTokenReady = true; } catch { /* 未就绪 */ }
            }
            return sendJson(res, 200, {
              ticketReceived: Boolean(state.componentVerifyTicket),
              componentTokenReady,
              authorizers: auth.listAuthorizers(),
            });
          }],
          ['GET', '/api/auth-url', async () => sendJson(res, 200, { url: await auth.buildAuthUrl(`${config.publicBaseUrl}/auth/callback`) })],
          ['POST', '/api/convert', async () => {
            const body = await readJson(req);
            if (!body.markdown) return sendJson(res, 400, { error: '缺少 markdown' });
            return sendJson(res, 200, await convertMarkdown(config, body.markdown));
          }],
          ['POST', '/api/sync', () => handleSync(req, res)],
          ['POST', '/api/publish', () => handlePublish(req, res)],
          ['POST', '/api/publish-status', () => handlePublishStatus(req, res)],
          ['GET', '/api/drafts', () => handleDraftsList(req, res, url)],
          ['GET', '/api/records', () => sendJson(res, 200, { records: store.get().syncRecords })],
          ['DELETE', /^\/api\/authorizers\/([^/]+)$/, (m) =>
            sendJson(res, 200, { ok: true, existed: auth.removeAuthorizer(decodeURIComponent(m[1])) })],
          ['GET', /^\/api\/drafts\/([^/]+)$/, (m) => handleDraftGet(req, res, url, decodeURIComponent(m[1]))],
          ['PUT', /^\/api\/drafts\/([^/]+)$/, (m) => handleDraftUpdate(req, res, url, decodeURIComponent(m[1]))],
          ['DELETE', /^\/api\/drafts\/([^/]+)$/, (m) => handleDraftDelete(req, res, url, decodeURIComponent(m[1]))],
        ];
        for (const [method, pattern, handler] of routes) {
          if (req.method !== method) continue;
          const m = typeof pattern === 'string' ? (pathname === pattern ? [] : null) : pathname.match(pattern);
          if (m) return await handler(m);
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
