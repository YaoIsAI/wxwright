# wxwright-sync 公众号扫码同步 MVP 实现规格

目标：代码全量实现微信开放平台第三方平台扫码授权+草稿同步+发布，只剩配置与资质由用户填。零第三方依赖，Node>=18 内置模块。密钥只从环境变量读，仓库内只有 .env.example 占位符，禁止任何真实密钥/令牌落文件或日志（日志脱敏）。

## 目录与文件归属（并行开发，勿改他人文件）
- A路：src/wxcrypto.js（WXBizMsgCrypt 加解密签名）、src/wechat.js（微信API客户端）
- B路：src/config.js、src/store.js、src/server.js（HTTP服务与路由）、src/auth.js（授权/token中控）
- C路：public/index.html、public/app.js、public/style.css、README.md、docs/资质与配置清单.md、.env.example
- D路：test/mock-wechat.js、test/run-tests.js（自带mock微信服务器，端到端测试）

## 配置（环境变量，config.js 读取并校验，缺失时启动报错列明缺哪项但不打印值）
- PORT（默认 8787）、PUBLIC_BASE_URL（如 https://sync.example.com，无尾斜杠）
- COMPONENT_APPID、COMPONENT_APPSECRET、COMPONENT_TOKEN、COMPONENT_ENCODING_AES_KEY（43位）
- ADMIN_PASSWORD（工作台登录口令，用户自设）
- DATA_DIR（默认 ./data，存 JSON 状态，权限600）
- WECHAT_API_BASE（默认 https://api.weixin.qq.com，测试时指向mock）

## 核心模块契约
### wxcrypto.js
- class WxCrypto { constructor(token, encodingAesKey, appId) }
- decrypt(encryptedBase64) -> { message: string(xml), appId }
- encrypt(replyXml) -> { encrypt, msgSignature, timeStamp, nonce }（nonce随机生成）
- verifySignature(msgSignature, timestamp, nonce, encrypt) -> boolean
- 算法：AES-256-CBC，key=Base64Decode(aesKey+'=')，iv=key前16字节；明文=16随机字节+4字节大端长度+消息+appId，PKCS7填充块大小32；签名=sha1(sort(token,timestamp,nonce,encrypt)拼接)

### wechat.js
- class WechatClient { constructor({apiBase, componentAppId, componentAppSecret, fetchImpl}) }
- getComponentAccessToken(ticket) POST /cgi-bin/component/api_component_token
- createPreAuthCode(componentToken) POST /cgi-bin/component/api_create_preauthcode
- queryAuth(componentToken, authorizationCode) POST /cgi-bin/component/api_query_auth -> {authorizerAppid, authorizerAccessToken, authorizerRefreshToken, expiresIn, funcInfo}
- refreshAuthorizerToken(componentToken, authorizerAppid, refreshToken) POST /cgi-bin/component/api_authorizer_token
- getAuthorizerInfo(componentToken, authorizerAppid) POST /cgi-bin/component/api_get_authorizer_info
- uploadImg(accessToken, buffer, filename, contentType) POST /cgi-bin/media/uploadimg（multipart）
- addMaterial(accessToken, buffer, filename, contentType) POST /cgi-bin/material/add_material?type=image
- addDraft(accessToken, articles[]) POST /cgi-bin/draft/add
- updateDraft / getDraft / deleteDraft / listDrafts
- freepublishSubmit(accessToken, mediaId) POST /cgi-bin/freepublish/submit；freepublishGet(accessToken, publishId)
- 错误处理：微信返回 errcode!=0 抛 WechatError{errcode, errmsg}；网络错误抛普通Error。禁止日志打印token/secret。

### store.js
- JSON文件存储 DATA_DIR/state.json，原子写（临时文件+rename），权限600
- state: { componentVerifyTicket, componentAccessToken:{value,expiresAt}, preAuthCode:{value,expiresAt}, authorizers: { [appid]: {refreshToken, accessToken, accessTokenExpiresAt, nickName, alias, accountType, verifyType, funcInfo, authorizedAt, updatedAt} }, syncRecords: [] }
- 接口：load(), save(), get(), update(fn)

### auth.js
- class AuthManager { constructor({config, store, wechat}) }
- handleTicket(ticket) 保存票据
- getComponentToken() 缓存未过期直接用，否则用ticket换取并缓存（提前5分钟刷新）
- getPreAuthCode() 同上缓存
- buildAuthUrl(redirectUri) -> https://mp.weixin.qq.com/cgi-bin/componentloginpage?component_appid=..&pre_auth_code=..&redirect_uri=..&auth_type=1
- handleAuthCallback(authorizationCode) queryAuth+getAuthorizerInfo 落库
- getAuthorizerToken(appid) 未过期直接用，否则refresh并更新
- removeAuthorizer(appid)

### server.js 路由
微信回调（无需登录）：
- POST /wx/auth-events 授权事件接收：验签解密XML；component_verify_ticket 存票据；authorized/updateauthorized 记录；unauthorized 删除授权方；回纯文本 success
- GET /wx/auth-events 微信校验URL时原样回 echostr（若带）
- POST /wx/messages/:appid 消息事件接收：解密后按全网发布检测规则被动回复（文本消息回规定格式、事件回复、客服消息触发条件按官方检测说明实现并注释）；加密回包
- GET /wx/messages/:appid 回 echostr
工作台API（需 ADMIN_PASSWORD 登录，cookie session，HttpOnly，随机session id存内存）：
- POST /api/login {password} / POST /api/logout / GET /api/me
- GET /api/status -> {ticketReceived, componentTokenReady, authorizers:[{appid,nickName,accountType,verifyType,authorizedAt,canPublish}]}
- GET /api/auth-url -> {url}（redirect_uri=PUBLIC_BASE_URL/auth/callback）
- GET /auth/callback?auth_code=.. 授权回调页：完成落库后302回 /?bound=appid
- DELETE /api/authorizers/:appid 解绑（本地删除记录）
- POST /api/sync {appid, title, author, digest, contentHtml, coverMediaId?, thumbUrl?, images?:[{url}]} 流程：下载正文远程图（仅http/https、拒绝内网IP、限10MB）逐张 uploadImg 替换contentHtml中src；封面：coverMediaId优先，否则thumbUrl下载后addMaterial；addDraft；记syncRecords；返回{draftMediaId}
- POST /api/publish {appid, draftMediaId} freepublishSubmit，48001时返回明确中文错误「该公众号无发布接口权限（个人/未认证号只能同步草稿）」
- GET /api/records 同步记录列表
静态文件：/ -> public/index.html 等，防目录穿越，CSP头。

### 前端 public/
单页工作台：登录框、状态卡（票据/令牌/已绑公众号列表含类型与可否发布）、「扫码绑定公众号」按钮（跳auth-url）、同步表单（选公众号、标题、作者、摘要、封面图URL、正文HTML粘贴区）、同步按钮、发布按钮（同步成功后）、记录列表。中文界面，无外部资源。

### 测试 D路
mock-wechat.js：模拟上述微信API端点+回调推送（用wxcrypto加密ticket推送）。run-tests.js：启动mock+服务（临时DATA_DIR、测试用假配置），跑通：ticket接收->component token->auth url生成->授权回调落库->同步草稿（含图片替换）->发布->48001错误分支->消息被动回复解密校验->未登录401。全部断言，打印 PASS/FAIL 汇总，退出码反映结果。测试配置全是假值。

## 安全红线
- 无真实密钥进代码/测试/文档；.env 不入库（.gitignore 含 .env、data/）
- 日志不打印 secret/token/ticket/refreshToken（只打事件类型与appid）
- session cookie HttpOnly+SameSite=Lax；登录失败限速（简单内存计数）
- 远程图下载 SSRF 防护：拒绝 localhost/内网/保留IP、仅http/https、大小与超时限制、重定向逐跳复检（简化：最多3跳）
