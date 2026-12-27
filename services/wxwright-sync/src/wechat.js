// WeChat third-party platform API client. Zero dependencies, Node >= 18.
//
// Security: this module never logs. Error messages never contain URLs,
// tokens or secrets (query strings carry access tokens, so URLs are
// deliberately excluded from every error path).

export class WechatError extends Error {
  /**
   * @param {number} errcode WeChat errcode (non-zero)
   * @param {string} errmsg WeChat errmsg
   */
  constructor(errcode, errmsg) {
    super(`WeChat API error ${errcode}: ${errmsg || ''}`.trim());
    this.name = 'WechatError';
    this.errcode = errcode;
    this.errmsg = errmsg || '';
  }
}

export class WechatClient {
  /**
   * @param {{ apiBase?: string, componentAppId: string,
   *           componentAppSecret: string, fetchImpl?: Function }} opts
   */
  constructor({ apiBase, componentAppId, componentAppSecret, fetchImpl } = {}) {
    if (!componentAppId) throw new Error('WechatClient: componentAppId is required');
    if (!componentAppSecret) throw new Error('WechatClient: componentAppSecret is required');
    this.apiBase = (apiBase || 'https://api.weixin.qq.com').replace(/\/+$/, '');
    this.componentAppId = componentAppId;
    this.componentAppSecret = componentAppSecret;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('WechatClient: no fetch implementation available (Node >= 18 required)');
    }
  }

  // ---- low-level request helpers -------------------------------------------

  async #request(path, query, init) {
    const qs = new URLSearchParams(query).toString();
    const url = qs ? `${this.apiBase}${path}?${qs}` : `${this.apiBase}${path}`;
    let res;
    try {
      res = await this.fetchImpl(url, init);
    } catch (err) {
      // Do not leak the URL (it contains an access token) into the message.
      const wrapped = new Error('WeChat API network error');
      wrapped.cause = err;
      throw wrapped;
    }
    let text;
    try {
      text = await res.text();
    } catch (err) {
      const wrapped = new Error('WeChat API network error while reading response');
      wrapped.cause = err;
      throw wrapped;
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`WeChat API returned non-JSON response (HTTP ${res.status})`);
      }
    }
    if (data && typeof data.errcode === 'number' && data.errcode !== 0) {
      throw new WechatError(data.errcode, data.errmsg);
    }
    if (!res.ok) {
      throw new Error(`WeChat API HTTP error ${res.status}`);
    }
    return data || {};
  }

  #postJson(path, query, body) {
    return this.#request(path, query, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  #componentPost(path, componentToken, body) {
    return this.#postJson(path, { component_access_token: componentToken }, body);
  }

  #authorizerPost(path, accessToken, body, extraQuery = {}) {
    return this.#postJson(path, { access_token: accessToken, ...extraQuery }, body);
  }

  #upload(path, accessToken, buffer, filename, contentType, extraQuery = {}) {
    const form = new FormData();
    const blob = new Blob([buffer], { type: contentType || 'application/octet-stream' });
    form.append('media', blob, filename || 'upload.bin');
    return this.#request(path, { access_token: accessToken, ...extraQuery }, {
      method: 'POST',
      body: form,
    });
  }

  // ---- component (third-party platform) APIs -------------------------------

  /**
   * Exchange component_verify_ticket for component_access_token.
   * @returns raw fields plus { accessToken, expiresIn }
   */
  async getComponentAccessToken(ticket) {
    const data = await this.#postJson('/cgi-bin/component/api_component_token', {}, {
      component_appid: this.componentAppId,
      component_appsecret: this.componentAppSecret,
      component_verify_ticket: ticket,
    });
    return {
      ...data,
      accessToken: data.component_access_token,
      expiresIn: data.expires_in,
    };
  }

  /**
   * Create a pre-auth code for the authorization page.
   * @returns raw fields plus { preAuthCode, expiresIn }
   */
  async createPreAuthCode(componentToken) {
    const data = await this.#componentPost(
      '/cgi-bin/component/api_create_preauthcode',
      componentToken,
      { component_appid: this.componentAppId },
    );
    return {
      ...data,
      preAuthCode: data.pre_auth_code,
      expiresIn: data.expires_in,
    };
  }

  /**
   * Exchange an authorization_code from the auth callback.
   * @returns {{ authorizerAppid, authorizerAccessToken,
   *             authorizerRefreshToken, expiresIn, funcInfo, ...raw }}
   */
  async queryAuth(componentToken, authorizationCode) {
    const data = await this.#componentPost('/cgi-bin/component/api_query_auth', componentToken, {
      component_appid: this.componentAppId,
      authorization_code: authorizationCode,
    });
    const info = data.authorization_info || {};
    return {
      ...data,
      authorizerAppid: info.authorizer_appid,
      authorizerAccessToken: info.authorizer_access_token,
      authorizerRefreshToken: info.authorizer_refresh_token,
      expiresIn: info.expires_in,
      funcInfo: info.func_info,
    };
  }

  /**
   * Refresh an authorizer access token.
   * @returns raw fields plus { authorizerAccessToken,
   *          authorizerRefreshToken, expiresIn }
   */
  async refreshAuthorizerToken(componentToken, authorizerAppid, refreshToken) {
    const data = await this.#componentPost(
      '/cgi-bin/component/api_authorizer_token',
      componentToken,
      {
        component_appid: this.componentAppId,
        authorizer_appid: authorizerAppid,
        authorizer_refresh_token: refreshToken,
      },
    );
    return {
      ...data,
      authorizerAccessToken: data.authorizer_access_token,
      authorizerRefreshToken: data.authorizer_refresh_token,
      expiresIn: data.expires_in,
    };
  }

  /**
   * Get authorizer account info.
   * @returns raw response ({ authorizer_info, authorization_info })
   */
  async getAuthorizerInfo(componentToken, authorizerAppid) {
    return this.#componentPost('/cgi-bin/component/api_get_authorizer_info', componentToken, {
      component_appid: this.componentAppId,
      authorizer_appid: authorizerAppid,
    });
  }

  // ---- authorizer (official account) APIs ----------------------------------

  /** Upload an image for use inside article content. Returns { url }. */
  async uploadImg(accessToken, buffer, filename, contentType) {
    return this.#upload('/cgi-bin/media/uploadimg', accessToken, buffer, filename, contentType);
  }

  /** Upload a permanent image material (e.g. cover). Returns { media_id, url }. */
  async addMaterial(accessToken, buffer, filename, contentType) {
    return this.#upload('/cgi-bin/material/add_material', accessToken, buffer, filename, contentType, {
      type: 'image',
    });
  }

  /** Create a draft. articles: array of article objects. Returns { media_id }. */
  async addDraft(accessToken, articles) {
    return this.#authorizerPost('/cgi-bin/draft/add', accessToken, { articles });
  }

  /**
   * Update one article inside a draft.
   * Accepts updateDraft(token, mediaId, index, article) or
   * updateDraft(token, { media_id, index, articles }).
   */
  async updateDraft(accessToken, mediaId, index, article) {
    let body;
    if (mediaId && typeof mediaId === 'object') {
      body = mediaId;
    } else {
      body = {
        media_id: mediaId,
        index: index ?? 0,
        articles: Array.isArray(article) ? article[0] : article,
      };
    }
    return this.#authorizerPost('/cgi-bin/draft/update', accessToken, body);
  }

  /** Fetch a draft by media_id. */
  async getDraft(accessToken, mediaId) {
    return this.#authorizerPost('/cgi-bin/draft/get', accessToken, { media_id: mediaId });
  }

  /** Delete a draft by media_id. */
  async deleteDraft(accessToken, mediaId) {
    return this.#authorizerPost('/cgi-bin/draft/delete', accessToken, { media_id: mediaId });
  }

  /**
   * List drafts. Accepts listDrafts(token, offset, count, noContent) or
   * listDrafts(token, { offset, count, no_content }).
   */
  async listDrafts(accessToken, offset = 0, count = 20, noContent = 0) {
    let body;
    if (offset && typeof offset === 'object') {
      body = {
        offset: offset.offset ?? 0,
        count: offset.count ?? 20,
        no_content: offset.no_content ?? offset.noContent ?? 0,
      };
    } else {
      body = { offset, count, no_content: noContent };
    }
    return this.#authorizerPost('/cgi-bin/draft/batchget', accessToken, body);
  }

  /** Submit a draft for publishing. Returns { publish_id, msg_data_id }. */
  async freepublishSubmit(accessToken, mediaId) {
    return this.#authorizerPost('/cgi-bin/freepublish/submit', accessToken, { media_id: mediaId });
  }

  /** Query publish status by publish_id. */
  async freepublishGet(accessToken, publishId) {
    return this.#authorizerPost('/cgi-bin/freepublish/get', accessToken, { publish_id: publishId });
  }

  /** Send a custom customer-service text message (used by the network-wide release check). */
  async sendCustomText(accessToken, openid, text) {
    return this.#authorizerPost('/cgi-bin/message/custom/send', accessToken, {
      touser: openid,
      msgtype: 'text',
      text: { content: text },
    });
  }
}

export default WechatClient;
