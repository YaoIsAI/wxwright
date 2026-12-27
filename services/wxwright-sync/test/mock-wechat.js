// mock-wechat.js — 模拟微信开放平台第三方平台相关 API（D路测试专用）
// 零第三方依赖，Node>=18 ESM。所有凭据均为明显假值，仅供本地测试。
//
// 覆盖 SPEC 中 wechat.js 的全部端点：
//   component token / preauthcode / query_auth / authorizer_token /
//   get_authorizer_info / uploadimg / add_material / draft 增删改查列 /
//   freepublish submit+get / 客服消息 custom/send（全网发布检测用）
// 并能用 A 路的 wxcrypto 加密推送 component_verify_ticket、
// authorized / unauthorized 事件与粉丝文本消息到被测服务。
//
// 两个预置授权方：
//   auth_code=test-auth-code            -> wx-test-authorizer（已认证，可发布）
//   auth_code=test-auth-code-nopublish  -> wx-test-nopublish（未认证，发布回 48001）

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WxCrypto } from '../src/wxcrypto.js';

export const FAKE = {
  componentAppId: 'test-component-appid',
  componentAppSecret: 'test-component-appsecret',
  componentToken: 'test-component-token',
  // 43 位假 EncodingAESKey
  encodingAesKey: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
  ticket: 'test-verify-ticket-123456',
  componentAccessToken: 'test-component-access-token',
  preAuthCode: 'test-pre-auth-code',
  adminPassword: 'test-admin-password',
};

export const AUTHORIZERS = {
  'test-auth-code': {
    appid: 'wx-test-authorizer',
    accessToken: 'test-authorizer-access-token',
    refreshToken: 'test-authorizer-refresh-token',
    nickName: '测试公众号',
    alias: 'test-alias',
    serviceType: 2, // 服务号
    verifyType: 0, // 微信认证
    canPublish: true,
  },
  'test-auth-code-nopublish': {
    appid: 'wx-test-nopublish',
    accessToken: 'test-nopublish-access-token',
    refreshToken: 'test-nopublish-refresh-token',
    nickName: '测试未认证号',
    alias: 'test-nopublish-alias',
    serviceType: 0, // 订阅号
    verifyType: -1, // 未认证
    canPublish: false,
  },
};

const byAppid = new Map(Object.values(AUTHORIZERS).map((a) => [a.appid, a]));
const byAccessToken = new Map(Object.values(AUTHORIZERS).map((a) => [a.accessToken, a]));

// 1x1 JPEG 的最小字节（内容不重要，mock 只看请求形态）
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

export function createMockWechat(options = {}) {
  const fake = { ...FAKE, ...(options.fake || {}) };
  const state = {
    calls: [], // {method, path, query, json?, contentType?, bodyLength}
    drafts: new Map(), // media_id -> articles
    uploads: [], // uploadimg 记录
    materials: [], // add_material 记录
    publishes: [], // freepublish/submit 记录
    customMessages: [], // custom/send 记录
    draftSeq: 0,
    uploadSeq: 0,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      const raw = await readBody(req);
      let json = null;
      if (raw.length) {
        try { json = JSON.parse(raw.toString('utf8')); } catch { /* multipart 等非 JSON */ }
      }
      state.calls.push({
        method: req.method,
        path,
        query: Object.fromEntries(url.searchParams),
        json,
        contentType: req.headers['content-type'] || '',
        bodyLength: raw.length,
      });

      // 测试图片（供被测服务下载正文图/封面图；经 run-tests 的 preload 映射进来）
      if (req.method === 'GET' && /\.(jpe?g|png)$/i.test(path)) {
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': TINY_JPEG.length });
        res.end(TINY_JPEG);
        return;
      }

      const needComponentToken = () =>
        url.searchParams.get('component_access_token') === fake.componentAccessToken;
      const authorizerByToken = () => byAccessToken.get(url.searchParams.get('access_token') || '');

      switch (path) {
        case '/cgi-bin/component/api_component_token': {
          if (
            json?.component_appid !== fake.componentAppId ||
            json?.component_appsecret !== fake.componentAppSecret ||
            json?.component_verify_ticket !== fake.ticket
          ) {
            return sendJson(res, { errcode: 40125, errmsg: 'invalid appsecret or ticket (mock)' });
          }
          return sendJson(res, { component_access_token: fake.componentAccessToken, expires_in: 7200 });
        }
        case '/cgi-bin/component/api_create_preauthcode': {
          if (!needComponentToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid component token (mock)' });
          return sendJson(res, { pre_auth_code: fake.preAuthCode, expires_in: 600 });
        }
        case '/cgi-bin/component/api_query_auth': {
          if (!needComponentToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid component token (mock)' });
          const a = AUTHORIZERS[json?.authorization_code];
          if (!a) return sendJson(res, { errcode: 40029, errmsg: 'invalid authorization code (mock)' });
          return sendJson(res, {
            authorization_info: {
              authorizer_appid: a.appid,
              authorizer_access_token: a.accessToken,
              authorizer_refresh_token: a.refreshToken,
              expires_in: 7200,
              func_info: [
                { funcscope_category: { id: 11 } },
                { funcscope_category: { id: 7 } },
              ],
            },
          });
        }
        case '/cgi-bin/component/api_authorizer_token': {
          if (!needComponentToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid component token (mock)' });
          const a = byAppid.get(json?.authorizer_appid);
          if (!a) return sendJson(res, { errcode: 61003, errmsg: 'authorizer not found (mock)' });
          return sendJson(res, {
            authorizer_access_token: a.accessToken,
            expires_in: 7200,
            authorizer_refresh_token: a.refreshToken,
          });
        }
        case '/cgi-bin/component/api_get_authorizer_info': {
          if (!needComponentToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid component token (mock)' });
          const a = byAppid.get(json?.authorizer_appid);
          if (!a) return sendJson(res, { errcode: 61003, errmsg: 'authorizer not found (mock)' });
          return sendJson(res, {
            authorizer_info: {
              nick_name: a.nickName,
              head_img: 'https://mmbiz.qpic.cn/test/head.jpg',
              service_type_info: { id: a.serviceType },
              verify_type_info: { id: a.verifyType },
              user_name: `gh_${a.appid}`,
              alias: a.alias,
              business_info: {},
              qrcode_url: 'https://mmbiz.qpic.cn/test/qrcode.jpg',
            },
            authorization_info: {
              authorizer_appid: a.appid,
              func_info: [
                { funcscope_category: { id: 11 } },
                { funcscope_category: { id: 7 } },
              ],
            },
          });
        }
        case '/cgi-bin/media/uploadimg': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          state.uploadSeq += 1;
          const imgUrl = `https://mmbiz.qpic.cn/test/uploaded-${state.uploadSeq}.jpg`;
          state.uploads.push({ url: imgUrl, contentType: req.headers['content-type'] || '', bodyLength: raw.length });
          return sendJson(res, { url: imgUrl });
        }
        case '/cgi-bin/material/add_material': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          const mediaId = 'test-cover-media-id';
          state.materials.push({ mediaId, type: url.searchParams.get('type'), bodyLength: raw.length });
          return sendJson(res, { media_id: mediaId, url: 'https://mmbiz.qpic.cn/test/cover.jpg' });
        }
        case '/cgi-bin/draft/add': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          state.draftSeq += 1;
          const mediaId = state.draftSeq === 1 ? 'test-draft-media-id' : `test-draft-media-id-${state.draftSeq}`;
          state.drafts.set(mediaId, json?.articles || []);
          return sendJson(res, { media_id: mediaId });
        }
        case '/cgi-bin/draft/update': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          const list = state.drafts.get(json?.media_id) || [];
          if (json?.articles) list[json.index || 0] = json.articles;
          state.drafts.set(json?.media_id, list);
          return sendJson(res, { errcode: 0, errmsg: 'ok' });
        }
        case '/cgi-bin/draft/get': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          const list = state.drafts.get(json?.media_id);
          if (!list) return sendJson(res, { errcode: 40007, errmsg: 'invalid media_id (mock)' });
          return sendJson(res, { news_item: list });
        }
        case '/cgi-bin/draft/delete': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          state.drafts.delete(json?.media_id);
          return sendJson(res, { errcode: 0, errmsg: 'ok' });
        }
        case '/cgi-bin/draft/batchget': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          const item = [...state.drafts.entries()].map(([media_id, articles]) => ({
            media_id,
            content: { news_item: articles },
            update_time: Math.floor(Date.now() / 1000),
          }));
          return sendJson(res, { total_count: item.length, item_count: item.length, item });
        }
        case '/cgi-bin/freepublish/submit': {
          const a = authorizerByToken();
          if (!a) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          state.publishes.push({ appid: a.appid, mediaId: json?.media_id });
          if (!a.canPublish) {
            return sendJson(res, { errcode: 48001, errmsg: 'api unauthorized rid: mock' });
          }
          return sendJson(res, {
            errcode: 0,
            errmsg: 'ok',
            publish_id: 'test-publish-id',
            msg_data_id: 'test-msg-data-id',
          });
        }
        case '/cgi-bin/freepublish/get': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          return sendJson(res, {
            errcode: 0,
            errmsg: 'ok',
            publish_id: json?.publish_id || 'test-publish-id',
            publish_status: 0,
            article_id: 'test-article-id',
            article_detail: { count: 1, item: [{ idx: 1, article_url: 'https://mp.weixin.qq.com/s/test-article' }] },
          });
        }
        case '/cgi-bin/message/custom/send': {
          if (!authorizerByToken()) return sendJson(res, { errcode: 40001, errmsg: 'invalid access_token (mock)' });
          state.customMessages.push(json);
          return sendJson(res, { errcode: 0, errmsg: 'ok' });
        }
        default:
          return sendJson(res, { errcode: 40404, errmsg: `mock: unknown endpoint ${path}` }, 404);
      }
    } catch (err) {
      sendJson(res, { errcode: 50000, errmsg: `mock internal error: ${err.message}` }, 500);
    }
  });

  const crypto = new WxCrypto(fake.componentToken, fake.encodingAesKey, fake.componentAppId);

  // 按微信回调格式加密推送一段明文 XML 到被测服务
  async function pushEncrypted(targetUrl, plainXml) {
    const { encrypt, msgSignature, timeStamp, nonce } = crypto.encrypt(plainXml);
    const u = new URL(targetUrl);
    u.searchParams.set('msg_signature', msgSignature);
    u.searchParams.set('timestamp', String(timeStamp));
    u.searchParams.set('nonce', nonce);
    u.searchParams.set('encrypt_type', 'aes');
    const body =
      `<xml><AppId><![CDATA[${fake.componentAppId}]]></AppId>` +
      `<Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`;
    const resp = await fetch(u, {
      method: 'POST',
      headers: { 'content-type': 'text/xml; charset=utf-8' },
      body,
    });
    return { status: resp.status, text: await resp.text() };
  }

  const nowSec = () => Math.floor(Date.now() / 1000);

  return {
    server,
    state,
    fake,
    crypto,
    baseUrl: null,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      this.baseUrl = `http://127.0.0.1:${server.address().port}`;
      return this.baseUrl;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
    // 推送 component_verify_ticket（微信每 10 分钟推一次的那条）
    pushTicket(serviceBase) {
      const xml =
        `<xml><AppId><![CDATA[${fake.componentAppId}]]></AppId>` +
        `<CreateTime>${nowSec()}</CreateTime>` +
        `<InfoType><![CDATA[component_verify_ticket]]></InfoType>` +
        `<ComponentVerifyTicket><![CDATA[${fake.ticket}]]></ComponentVerifyTicket></xml>`;
      return pushEncrypted(`${serviceBase}/wx/auth-events`, xml);
    },
    pushAuthorized(serviceBase, authorizerAppid, authCode = 'test-auth-code') {
      const xml =
        `<xml><AppId><![CDATA[${fake.componentAppId}]]></AppId>` +
        `<CreateTime>${nowSec()}</CreateTime>` +
        `<InfoType><![CDATA[authorized]]></InfoType>` +
        `<AuthorizerAppid><![CDATA[${authorizerAppid}]]></AuthorizerAppid>` +
        `<AuthorizationCode><![CDATA[${authCode}]]></AuthorizationCode>` +
        `<AuthorizationCodeExpiredTime>${nowSec() + 600}</AuthorizationCodeExpiredTime>` +
        `<PreAuthCode><![CDATA[${fake.preAuthCode}]]></PreAuthCode></xml>`;
      return pushEncrypted(`${serviceBase}/wx/auth-events`, xml);
    },
    pushUnauthorized(serviceBase, authorizerAppid) {
      const xml =
        `<xml><AppId><![CDATA[${fake.componentAppId}]]></AppId>` +
        `<CreateTime>${nowSec()}</CreateTime>` +
        `<InfoType><![CDATA[unauthorized]]></InfoType>` +
        `<AuthorizerAppid><![CDATA[${authorizerAppid}]]></AuthorizerAppid></xml>`;
      return pushEncrypted(`${serviceBase}/wx/auth-events`, xml);
    },
    // 粉丝文本消息推送到 /wx/messages/:appid（全网发布检测同款形态）
    pushTextMessage(serviceBase, authorizerAppid, content, fromUser = 'test-openid-1') {
      const xml =
        `<xml><ToUserName><![CDATA[gh_${authorizerAppid}]]></ToUserName>` +
        `<FromUserName><![CDATA[${fromUser}]]></FromUserName>` +
        `<CreateTime>${nowSec()}</CreateTime>` +
        `<MsgType><![CDATA[text]]></MsgType>` +
        `<Content><![CDATA[${content}]]></Content>` +
        `<MsgId>1234567890123456</MsgId></xml>`;
      return pushEncrypted(`${serviceBase}/wx/messages/${authorizerAppid}`, xml);
    },
    pushEvent(serviceBase, authorizerAppid, event = 'subscribe', fromUser = 'test-openid-1') {
      const xml =
        `<xml><ToUserName><![CDATA[gh_${authorizerAppid}]]></ToUserName>` +
        `<FromUserName><![CDATA[${fromUser}]]></FromUserName>` +
        `<CreateTime>${nowSec()}</CreateTime>` +
        `<MsgType><![CDATA[event]]></MsgType>` +
        `<Event><![CDATA[${event}]]></Event></xml>`;
      return pushEncrypted(`${serviceBase}/wx/messages/${authorizerAppid}`, xml);
    },
  };
}

// 直接运行：node test/mock-wechat.js（手动联调用，端口随机并打印）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = createMockWechat();
  const base = await mock.listen();
  console.log(`mock-wechat listening at ${base}`);
}
