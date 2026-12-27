// demo-harness.mjs - local real-service harness for browser E2E acceptance.
// Starts the mock WeChat API + the real wxwright-sync HTTP server bound to
// 127.0.0.1, with all fake credentials and a temporary DATA_DIR. Also wires
// the real wxwright CLI so /api/convert runs the actual Rust engine.
//
// No testing backdoors are added to the service: remote image downloads are
// routed by patching DNS + fetch in THIS harness process only, so the service's
// SSRF guard still sees a public IP and validates every URL normally.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(projectRoot, '..', '..');
const IMAGE_HOST = 'images.example.test';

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

let mockBase = '';
const origLookup = dns.promises.lookup.bind(dns.promises);
dns.promises.lookup = async (hostname, options) => {
  if (hostname === IMAGE_HOST) {
    if (options && options.all) return [{ address: '93.184.216.34', family: 4 }];
    return { address: '93.184.216.34', family: 4 };
  }
  return origLookup(hostname, options);
};
const origFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  try {
    const u = new URL(typeof input === 'string' ? input : (input.href || input.url));
    if (u.hostname === IMAGE_HOST) return origFetch(mockBase + u.pathname + u.search, init);
  } catch { /* fall through */ }
  return origFetch(input, init);
};

const { createMockWechat, FAKE } = await import('./mock-wechat.js');
const { start } = await import('../src/server.js');

const mock = createMockWechat();
mockBase = await mock.listen();
const port = await freePort();
const serviceBase = `http://127.0.0.1:${port}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxwright-sync-demo-'));
const cliPath = path.join(repoRoot, 'dist', 'wxwright.exe');

process.env.PORT = String(port);
process.env.PUBLIC_BASE_URL = serviceBase;
process.env.COMPONENT_APPID = FAKE.componentAppId;
process.env.COMPONENT_APPSECRET = FAKE.componentAppSecret;
process.env.COMPONENT_TOKEN = FAKE.componentToken;
process.env.COMPONENT_ENCODING_AES_KEY = FAKE.encodingAesKey;
process.env.ADMIN_PASSWORD = FAKE.adminPassword;
process.env.DATA_DIR = tmpDir;
process.env.WECHAT_API_BASE = mockBase;
process.env.WXWRIGHT_CLI = fs.existsSync(cliPath) ? cliPath : '';

const server = start();
await new Promise((resolve) => server.once('listening', resolve));

// WeChat pushes component_verify_ticket every 10 minutes on the real platform.
const pushed = await mock.pushTicket(serviceBase);
if (pushed.status !== 200 || pushed.text.trim() !== 'success') {
  throw new Error(`ticket push failed: ${pushed.status} ${pushed.text}`);
}

console.log(`DEMO_READY ${serviceBase}`);
console.log(`DEMO_PASSWORD ${FAKE.adminPassword}`);
console.log(`DEMO_CLI ${process.env.WXWRIGHT_CLI || '(disabled)'}`);
console.log(`DEMO_DATA ${tmpDir}`);

async function cleanup() {
  try { server.close(); } catch { /* ignore */ }
  try { await mock.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.on('SIGTERM', () => { cleanup().finally(() => process.exit(0)); });
process.on('SIGINT', () => { cleanup().finally(() => process.exit(0)); });
