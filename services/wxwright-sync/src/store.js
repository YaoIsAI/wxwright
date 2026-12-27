// JSON 文件存储：DATA_DIR/state.json，原子写（临时文件 + rename），权限 600。
// state 里含 refreshToken 等敏感凭据，文件权限与目录权限都要收紧，日志永不打印 state 内容。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function defaultState() {
  return {
    componentVerifyTicket: null,
    componentAccessToken: { value: null, expiresAt: 0 },
    preAuthCode: { value: null, expiresAt: 0 },
    kdfSalt: null,
    authorizers: {},
    syncRecords: [],
  };
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'state.json');
    this.state = defaultState();
    this.loaded = false;
  }

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    let raw = null;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (raw && raw.trim()) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // 损坏时拒绝启动，绝不覆盖原文件（里面可能有授权凭据，可人工修复）
        throw new Error(`状态文件损坏，拒绝覆盖，请人工检查：${this.file}`);
      }
      const base = defaultState();
      this.state = {
        ...base,
        ...parsed,
        componentAccessToken: { ...base.componentAccessToken, ...(parsed.componentAccessToken || {}) },
        preAuthCode: { ...base.preAuthCode, ...(parsed.preAuthCode || {}) },
        authorizers: parsed.authorizers || {},
        syncRecords: Array.isArray(parsed.syncRecords) ? parsed.syncRecords : [],
      };
    }
    this.loaded = true;
    return this.state;
  }

  get() {
    if (!this.loaded) this.load();
    return this.state;
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(
      this.dataDir,
      `.state.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
    );
    const data = JSON.stringify(this.state, null, 2);
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      // Windows 等平台 chmod 语义有限，忽略
    }
  }

  update(fn) {
    const state = this.get();
    fn(state);
    this.save();
    return state;
  }
}
