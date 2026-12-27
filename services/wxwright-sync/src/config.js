// 配置：全部从环境变量读取。密钥只进内存，绝不打印、绝不落文件。
// 缺失必填项时启动报错，只列变量名，不打印任何值。

const REQUIRED = [
  'PUBLIC_BASE_URL',
  'COMPONENT_APPID',
  'COMPONENT_APPSECRET',
  'COMPONENT_TOKEN',
  'COMPONENT_ENCODING_AES_KEY',
  'ADMIN_PASSWORD',
];

export function loadConfig(env = process.env) {
  const missing = REQUIRED.filter((name) => !env[name] || !String(env[name]).trim());
  if (missing.length > 0) {
    throw new Error(`缺少必填环境变量：${missing.join(', ')}（见 .env.example）`);
  }

  const publicBaseUrl = String(env.PUBLIC_BASE_URL).trim().replace(/\/+$/, '');
  let parsedBase;
  try {
    parsedBase = new URL(publicBaseUrl);
  } catch {
    throw new Error('PUBLIC_BASE_URL 不是合法 URL');
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error('PUBLIC_BASE_URL 必须是 http/https URL');
  }

  const encodingAesKey = String(env.COMPONENT_ENCODING_AES_KEY).trim();
  if (encodingAesKey.length !== 43) {
    throw new Error('COMPONENT_ENCODING_AES_KEY 必须是 43 位');
  }

  const port = env.PORT ? Number(env.PORT) : 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT 不合法');
  }

  const wechatApiBase = String(env.WECHAT_API_BASE || 'https://api.weixin.qq.com')
    .trim()
    .replace(/\/+$/, '');

  return {
    port,
    publicBaseUrl,
    componentAppId: String(env.COMPONENT_APPID).trim(),
    componentAppSecret: String(env.COMPONENT_APPSECRET).trim(),
    componentToken: String(env.COMPONENT_TOKEN).trim(),
    componentEncodingAesKey: encodingAesKey,
    adminPassword: String(env.ADMIN_PASSWORD),
    dataDir: String(env.DATA_DIR || './data').trim(),
    wechatApiBase,
    // 可选：wxwright CLI 可执行文件绝对路径，用于 /api/convert 把 Markdown
    // 转成微信方言 HTML；未配置时不提供转换，工作台仍可粘贴已排版 HTML。
    wxwrightCli: String(env.WXWRIGHT_CLI || '').trim(),
    // 仅当服务部署在本机反向代理（nginx/Caddy）之后时设为 1，按 X-Forwarded-For 限速
    trustProxy: env.TRUST_PROXY === '1',
  };
}
