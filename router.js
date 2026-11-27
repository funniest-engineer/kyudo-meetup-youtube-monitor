'use strict';
// I-O DATA UD-LTA (LuCI) クライアント。読み取り専用。
const crypto = require('crypto');

const sha256hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

class Router {
  constructor(cfg) {
    this.cfg = cfg;
    this.base = `http://${cfg.host}`;
    this.cookies = new Map();
    this.loggedIn = false;
    this.loginFailed = false; // パスワード誤りでのロックアウトを避けるため、失敗したら再試行しない
    this.error = cfg.password ? '未接続' : 'config.json にルーターのパスワードが未設定';
    this.prev = null;
    this.latest = null;
  }

  get enabled() { return !!this.cfg.password && !this.loginFailed; }

  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(res) {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      if (i > 0) this.cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
  }

  async req(path, opts = {}) {
    const res = await fetch(this.base + path, {
      redirect: 'manual',
      signal: AbortSignal.timeout(4000),
      ...opts,
      headers: { Cookie: this.cookieHeader(), ...(opts.headers || {}) },
    });
    this.storeCookies(res);
    return res;
  }

  async login() {
    this.cookies.clear();
    this.loggedIn = false;
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
    const page = await (await this.req('/cgi-bin/luci/')).text();
    const csrf = (page.match(/name="_csrf"[^>]*value="([^"]*)"/) || [])[1] || '';
    const user = this.cfg.username || 'admin';
    let d;
    try {
      d = await (await this.req('/cgi-bin/luci/admin/login', {
        method: 'POST', headers: form, body: new URLSearchParams({ username: user }),
      })).json();
    } catch {
      this.retryAt = Date.now() + 30000;
      throw new Error(`${this.cfg.host} は UD-LTA ではないようです（別のルーターに繋がっている？ 30秒後に再試行）`);
    }
    if (!d.nonce) throw new Error('ルーターのパスワードが初期設定されていません');

    let pass = this.cfg.password;
    if (d.salt) {
      let h = d.kdfiter > 0
        ? crypto.pbkdf2Sync(pass, Buffer.from(d.salt, 'hex'), d.kdfiter, 32, 'sha256').toString('hex')
        : sha256hex(pass + d.salt);
      h = sha256hex(h + d.nonce);
      pass = crypto.publicEncrypt({
        key: Buffer.from(d.key, 'base64').toString('utf8'),
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      }, Buffer.from(h, 'utf8')).toString('base64');
    }
    const res = await this.req('/cgi-bin/luci/', {
      method: 'POST', headers: form,
      body: new URLSearchParams({
        _csrf: csrf, zonename: 'Asia/Tokyo', timeclock: String(Math.floor(Date.now() / 1000)),
        luci_language: 'auto', luci_username: user, luci_password: pass,
      }),
    });
    await res.arrayBuffer();
    if (res.status === 403 || res.status === 401) {
      if (this.everLoggedIn) {
        // 一度は通ったパスワードなので一時的な失敗とみなし、間隔を空けて再試行
        this.retryAt = Date.now() + 30000;
        throw new Error('ルーターへの再ログインに失敗（30秒後に再試行）');
      }
      this.loginFailed = true;
      throw new Error('ルーターへのログインに失敗（パスワード誤り？）。config.json を直してサーバーを再起動してください');
    }
    this.loggedIn = true;
    this.everLoggedIn = true;
    this.error = null;
  }

  // 1サンプル取得。{ up, down (kbps), rsrp, rsrq, sinr, rssi, info } を返す
  // ルーターの応答は遅い（電波情報は 2 秒以上）ので、独立したループで取得して最新値を保持する
  poll() { return this.latest; }

  async start() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let sigAt = 0;
    while (this.enabled) {
      if (!this.retryAt || Date.now() >= this.retryAt) {
        try {
          if (!this.loggedIn) await this.login();
          const traffic = await this.fetchTraffic();
          if (Date.now() - sigAt > 6000) { this.signal = await this.fetchSignal(); sigAt = Date.now(); }
          this.error = null;
          this.latest = { ...traffic, ...this.signal };
        } catch (e) {
          this.loggedIn = false;
          this.signal = null;
          this.latest = null;
          this.error = e.message;
          console.log('[ルーター]', e.message);
          await sleep(3000);
        }
      }
      await sleep(1500);
    }
    this.latest = null;
  }

  async get(path) {
    const res = await this.req(path);
    const text = await res.text();
    if (res.status !== 200) throw new Error(`ルーター応答 ${res.status}（セッション切れ？再ログインします）`);
    return text;
  }

  // 4G 回線 (wwan0) の累積バイト数 [時刻µs, rx, rxpkt, tx, txpkt] から速度を計算
  async fetchTraffic() {
    // ルーターはこの問い合わせが続いている間だけ通信量を記録する
    await this.get('/cgi-bin/luci/admin/status/checkbandwidth');
    const rows = JSON.parse(await this.get(`/cgi-bin/luci/admin/status/bandwidth?iface=${this.cfg.wanIface || 'wwan0'}`));
    const last = rows[rows.length - 1];
    if (!last) return {};
    const p = this.prev;
    if (p && last[0] > p[0] && last[1] >= p[1] && last[3] >= p[3]) {
      const sec = (last[0] - p[0]) / 1e6;
      this.rate = { down: Math.round(((last[1] - p[1]) * 8) / sec / 1000), up: Math.round(((last[3] - p[3]) * 8) / sec / 1000) };
    } else if (!p || last[0] < p[0] || Date.now() - this.prevAt > 10000) {
      this.rate = {};
    }
    if (!p || last[0] !== p[0]) { this.prev = last; this.prevAt = Date.now(); }
    return this.rate || {};
  }

  async fetchSignal() {
    const html = await this.get(`/cgi-bin/luci/admin/network/gcom/status?detail=1&iface=${this.cfg.iface || '4g'}`);
    const text = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
    const num = (label) => {
      const m = text.match(new RegExp(`${label} ${label} (-?\\d+(?:\\.\\d+)?)`));
      return m ? Number(m[1]) : null;
    };
    const str = (label) => (text.match(new RegExp(`${label} ${label} (\\S+)`)) || [])[1] || null;
    return {
      rsrp: num('RSRP'), rsrq: num('RSRQ'), sinr: num('SINR'), rssi: num('RSSI'),
      info: { band: str('Band'), pcid: str('PCID'), cell: str('Cell ID'), connected: /Status Connected/.test(text) },
    };
  }
}

module.exports = { Router };
