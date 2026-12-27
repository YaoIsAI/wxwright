// 授权与 token 中控：component_verify_ticket -> component_access_token -> pre_auth_code
// -> 管理员扫码授权 -> authorizer_access_token / refresh_token 落库与刷新。
// 红线：任何 token/ticket/secret 都不进日志。

import { newSalt, deriveKey, encryptString, decryptString } from './secretbox.js';

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000; // 提前 5 分钟刷新
const PRE_AUTH_REFRESH_MARGIN_MS = 60 * 1000; // pre_auth_code 有效期约 800 秒，提前 60 秒

// wechat.js 各方法返回形状做宽容归一（字符串 / 驼峰 / 微信原始下划线字段都认）
function pickToken(result, keys) {
  if (!result) return { value: null, expiresIn: null };
  if (typeof result === 'string') return { value: result, expiresIn: null };
  let value = null;
  for (const k of keys) {
    if (result[k]) {
      value = result[k];
      break;
    }
  }
  const expiresIn = result.expiresIn ?? result.expires_in ?? null;
  return { value, expiresIn: expiresIn != null ? Number(expiresIn) : null };
}

const SERVICE_TYPE_LABELS = { 0: '订阅号', 1: '订阅号', 2: '服务号' };

function parseAuthorizerInfo(info) {
  // 兼容微信原始结构 {authorizer_info, authorization_info} 与归一结构
  const ai = info?.authorizer_info || info?.authorizerInfo || info || {};
  const authInfo = info?.authorization_info || info?.authorizationInfo || {};
  const serviceTypeId =
    ai.service_type_info?.id ?? ai.serviceTypeInfo?.id ?? ai.serviceTypeId ?? null;
  const verifyType =
    ai.verify_type_info?.id ?? ai.verifyTypeInfo?.id ?? ai.verifyType ?? null;
  let funcInfo = authInfo.func_info ?? authInfo.funcInfo ?? ai.funcInfo ?? null;
  if (Array.isArray(funcInfo)) {
    funcInfo = funcInfo.map((f) => f?.funcscope_category?.id ?? f?.id ?? f);
  }
  return {
    nickName: ai.nick_name ?? ai.nickName ?? null,
    alias: ai.alias ?? null,
    accountTypeId: serviceTypeId != null ? Number(serviceTypeId) : null,
    accountType:
      serviceTypeId != null
        ? SERVICE_TYPE_LABELS[Number(serviceTypeId)] || `类型${serviceTypeId}`
        : (ai.accountType ?? null),
    verifyType: verifyType != null ? Number(verifyType) : null,
    funcInfo,
  };
}

export class AuthManager {
  constructor({ config, store, wechat }) {
    this.config = config;
    this.store = store;
    this.wechat = wechat;
    this._componentTokenPromise = null;
    this._preAuthPromise = null;
    // 凭据加密：口令派生密钥（随机盐存 state），旧明文记录启动时自动迁移。
    if (!this.store.get().kdfSalt) {
      this.store.update((s) => { s.kdfSalt = newSalt(); });
    }
    this._key = deriveKey(config.adminPassword, this.store.get().kdfSalt);
    this.#migratePlaintext();
  }

  #migratePlaintext() {
    const auths = this.store.get().authorizers || {};
    if (!Object.values(auths).some((r) => r.accessToken || r.refreshToken)) return;
    this.store.update((s) => {
      for (const r of Object.values(s.authorizers || {})) {
        if (r.refreshToken) { r.refreshTokenEnc = encryptString(this._key, r.refreshToken); delete r.refreshToken; }
        if (r.accessToken) { r.accessTokenEnc = encryptString(this._key, r.accessToken); delete r.accessToken; }
      }
    });
    console.log('[auth] 已将旧明文授权令牌迁移为加密存储');
  }

  #readSecret(box, legacy, appid) {
    if (box) {
      try { return decryptString(this._key, box); }
      catch {
        throw new Error(`已保存的公众号授权令牌无法解密（ADMIN_PASSWORD 可能已变更）：${appid}，请重新扫码绑定或恢复原口令`);
      }
    }
    return legacy || null;
  }

  handleTicket(ticket) {
    if (!ticket) return;
    this.store.update((s) => {
      s.componentVerifyTicket = ticket;
    });
  }

  async getComponentToken() {
    const cached = this.store.get().componentAccessToken;
    if (cached?.value && cached.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return cached.value;
    }
    if (this._componentTokenPromise) return this._componentTokenPromise;
    this._componentTokenPromise = (async () => {
      const ticket = this.store.get().componentVerifyTicket;
      if (!ticket) {
        throw new Error('尚未收到 component_verify_ticket：请确认授权事件接收URL已配置且服务公网可达');
      }
      const result = await this.wechat.getComponentAccessToken(ticket);
      const { value, expiresIn } = pickToken(result, [
        'componentAccessToken',
        'component_access_token',
        'accessToken',
        'access_token',
        'value',
      ]);
      if (!value) throw new Error('换取 component_access_token 失败：微信未返回令牌');
      const expiresAt = Date.now() + (expiresIn || 7200) * 1000;
      this.store.update((s) => {
        s.componentAccessToken = { value, expiresAt };
      });
      return value;
    })();
    try {
      return await this._componentTokenPromise;
    } finally {
      this._componentTokenPromise = null;
    }
  }

  async getPreAuthCode() {
    const cached = this.store.get().preAuthCode;
    if (cached?.value && cached.expiresAt - Date.now() > PRE_AUTH_REFRESH_MARGIN_MS) {
      return cached.value;
    }
    if (this._preAuthPromise) return this._preAuthPromise;
    this._preAuthPromise = (async () => {
      const componentToken = await this.getComponentToken();
      const result = await this.wechat.createPreAuthCode(componentToken);
      const { value, expiresIn } = pickToken(result, [
        'preAuthCode',
        'pre_auth_code',
        'value',
      ]);
      if (!value) throw new Error('创建 pre_auth_code 失败：微信未返回预授权码');
      const expiresAt = Date.now() + (expiresIn || 800) * 1000;
      this.store.update((s) => {
        s.preAuthCode = { value, expiresAt };
      });
      return value;
    })();
    try {
      return await this._preAuthPromise;
    } finally {
      this._preAuthPromise = null;
    }
  }

  async buildAuthUrl(redirectUri) {
    const preAuthCode = await this.getPreAuthCode();
    const params = new URLSearchParams({
      component_appid: this.config.componentAppId,
      pre_auth_code: preAuthCode,
      redirect_uri: redirectUri,
      auth_type: '1', // 1=公众号
    });
    return `https://mp.weixin.qq.com/cgi-bin/componentloginpage?${params.toString()}`;
  }

  async handleAuthCallback(authorizationCode) {
    if (!authorizationCode) throw new Error('缺少 authorization_code');
    const componentToken = await this.getComponentToken();
    const auth = await this.wechat.queryAuth(componentToken, authorizationCode);
    const authorizerAppid =
      auth?.authorizerAppid || auth?.authorizer_appid || auth?.authorization_info?.authorizer_appid;
    if (!authorizerAppid) throw new Error('授权失败：微信未返回 authorizer_appid');
    const accessToken =
      auth.authorizerAccessToken ||
      auth.authorizer_access_token ||
      auth.authorization_info?.authorizer_access_token ||
      null;
    const refreshToken =
      auth.authorizerRefreshToken ||
      auth.authorizer_refresh_token ||
      auth.authorization_info?.authorizer_refresh_token ||
      null;
    const expiresIn = Number(auth.expiresIn ?? auth.expires_in ?? 7200);
    let funcInfo = auth.funcInfo ?? auth.func_info ?? auth.authorization_info?.func_info ?? null;
    if (Array.isArray(funcInfo)) {
      funcInfo = funcInfo.map((f) => f?.funcscope_category?.id ?? f?.id ?? f);
    }

    // 基本信息拉取失败不阻断绑定（昵称/类型可后补），但要留痕
    let info = { nickName: null, alias: null, accountType: null, accountTypeId: null, verifyType: null, funcInfo: null };
    try {
      const rawInfo = await this.wechat.getAuthorizerInfo(componentToken, authorizerAppid);
      info = parseAuthorizerInfo(rawInfo);
    } catch {
      console.log(`[auth] 获取公众号基本信息失败 appid=${authorizerAppid}（绑定继续）`);
    }

    const now = new Date().toISOString();
    const existing = this.store.get().authorizers[authorizerAppid];
    const record = {
      refreshTokenEnc: refreshToken ? encryptString(this._key, refreshToken) : null,
      accessTokenEnc: accessToken ? encryptString(this._key, accessToken) : null,
      accessTokenExpiresAt: accessToken ? Date.now() + expiresIn * 1000 : 0,
      nickName: info.nickName,
      alias: info.alias,
      accountType: info.accountType,
      accountTypeId: info.accountTypeId,
      verifyType: info.verifyType,
      funcInfo: funcInfo ?? info.funcInfo,
      authorizedAt: existing?.authorizedAt || now,
      updatedAt: now,
    };
    this.store.update((s) => {
      s.authorizers[authorizerAppid] = record;
    });
    console.log(`[auth] 公众号授权绑定成功 appid=${authorizerAppid}`);
    return { appid: authorizerAppid, ...record };
  }

  async getAuthorizerToken(appid) {
    const record = this.store.get().authorizers[appid];
    if (!record) throw new Error(`公众号未绑定：${appid}`);
    const accessToken = this.#readSecret(record.accessTokenEnc, record.accessToken, appid);
    if (accessToken && record.accessTokenExpiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return accessToken;
    }
    const refreshToken = this.#readSecret(record.refreshTokenEnc, record.refreshToken, appid);
    if (!refreshToken) throw new Error(`公众号授权已失效，请重新扫码绑定：${appid}`);
    const componentToken = await this.getComponentToken();
    const result = await this.wechat.refreshAuthorizerToken(
      componentToken,
      appid,
      refreshToken,
    );
    const { value, expiresIn } = pickToken(result, [
      'authorizerAccessToken',
      'authorizer_access_token',
      'accessToken',
      'access_token',
      'value',
    ]);
    if (!value) throw new Error('刷新 authorizer_access_token 失败：微信未返回令牌');
    const newRefresh =
      result?.authorizerRefreshToken || result?.authorizer_refresh_token || null;
    this.store.update((s) => {
      const r = s.authorizers[appid];
      if (!r) return;
      r.accessTokenEnc = encryptString(this._key, value);
      r.accessTokenExpiresAt = Date.now() + (expiresIn || 7200) * 1000;
      delete r.accessToken;
      if (newRefresh) {
        r.refreshTokenEnc = encryptString(this._key, newRefresh);
        delete r.refreshToken;
      }
      r.updatedAt = new Date().toISOString();
    });
    return value;
  }

  removeAuthorizer(appid) {
    let existed = false;
    this.store.update((s) => {
      existed = Boolean(s.authorizers[appid]);
      delete s.authorizers[appid];
    });
    if (existed) console.log(`[auth] 公众号解绑 appid=${appid}`);
    return existed;
  }

  listAuthorizers() {
    const authorizers = this.store.get().authorizers || {};
    return Object.entries(authorizers).map(([appid, r]) => ({
      appid,
      nickName: r.nickName ?? null,
      alias: r.alias ?? null,
      accountType: r.accountType ?? null,
      accountTypeId: r.accountTypeId ?? null,
      verifyType: r.verifyType ?? null,
      authorizedAt: r.authorizedAt ?? null,
      // verify_type_info.id: -1=未认证，>=0 为各类认证。2025-07 起个人/未认证号发布接口被回收。
      canPublish: r.verifyType != null && Number(r.verifyType) >= 0,
    }));
  }
}
