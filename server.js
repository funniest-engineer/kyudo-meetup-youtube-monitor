'use strict';
// YouTube Live 配信モニター: OBS と UD-LTA を監視し、LAN 内のブラウザにグラフを出す。
// 依存パッケージなし（Node.js 22 以上）。起動: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Router } = require('./router');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8').replace(/^﻿/, ''));
const INTERVAL = Math.max(1, cfg.sampleIntervalSec || 2) * 1000;
const MAX_SAMPLES = Math.ceil(((cfg.historyMinutes || 180) * 60000) / INTERVAL);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64sha = (s) => crypto.createHash('sha256').update(s).digest('base64');

// ---------------------------------------------------------------- OBS
class Obs {
  constructor(c) {
    this.cfg = c;
    this.ws = null;
    this.ready = false;
    this.error = '未接続';
    this.pending = new Map();
    this.seq = 0;
    this.connect();
  }

  // パスワード未指定なら、このPCの OBS 設定ファイルから読む
  creds() {
    let port = this.cfg.port, password = this.cfg.password;
    try {
      const f = path.join(process.env.APPDATA || '', 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json');
      const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
      port = port || j.server_port;
      if (password == null) password = j.auth_required ? j.server_password : '';
    } catch { /* 設定ファイルなし */ }
    return { port: port || 4455, password: password || '' };
  }

  connect() {
    const { port, password } = this.creds();
    let ws;
    try { ws = new WebSocket(`ws://${this.cfg.host || '127.0.0.1'}:${port}`); } catch (e) { this.error = e.message; return this.retry(); }
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.op === 0) {
        const id = { rpcVersion: 1, eventSubscriptions: 0 };
        const a = m.d.authentication;
        if (a) id.authentication = b64sha(b64sha(password + a.salt) + a.challenge);
        ws.send(JSON.stringify({ op: 1, d: id }));
      } else if (m.op === 2) {
        this.ready = true;
        this.error = null;
        console.log('[OBS] 接続しました');
      } else if (m.op === 7) {
        const p = this.pending.get(m.d.requestId);
        if (!p) return;
        this.pending.delete(m.d.requestId);
        clearTimeout(p.timer);
        if (m.d.requestStatus.result) p.resolve(m.d.responseData || {});
        else p.reject(new Error(m.d.requestStatus.comment || `OBS エラー ${m.d.requestStatus.code}`));
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      if (this.ready) console.log('[OBS] 切断されました');
      this.ready = false;
      this.error = ev.code === 4009
        ? 'OBS WebSocket の認証に失敗（パスワード不一致）'
        : 'OBS に接続できません。OBS の「ツール → WebSocketサーバー設定」で「WebSocketサーバーを有効にする」をONにしてください';
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('OBS 切断')); }
      this.pending.clear();
      this.retry();
    };
    ws.onerror = () => {};
  }

  retry() { setTimeout(() => this.connect(), 3000); }

  call(requestType, requestData) {
    if (!this.ready) return Promise.reject(new Error('OBS 未接続'));
    const requestId = String(++this.seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('OBS 応答なし')); }, 4000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }
}

// ---------------------------------------------------------------- サンプリング
const obs = new Obs(cfg.obs || {});
const router = new Router(cfg.router || {});
router.start();
const samples = [];
const status = {
  obs: { connected: false, error: obs.error },
  router: { connected: false, error: router.error },
  setting: { profile: null, preset: null, vbitrate: null, res: null, fps: null },
  busy: null,
};
const PRESETS = cfg.presets || [];
let prevObs = null;
let tick = 0;

const delta = (cur, prev) => (prev == null || cur == null || cur < prev ? null : cur - prev);

// 現在の OBS プロファイルがどのプリセットか（プリセット以外のプロファイルなら preset は null）
async function readSetting() {
  const pl = await obs.call('GetProfileList');
  const vs = await obs.call('GetVideoSettings');
  const p = PRESETS.find((x) => x.profile === pl.currentProfileName) || null;
  status.setting = {
    profile: pl.currentProfileName,
    preset: p ? p.id : null,
    vbitrate: p ? p.kbps : null,
    res: `${vs.outputWidth}x${vs.outputHeight}`,
    fps: Math.round((vs.fpsNumerator / vs.fpsDenominator) * 100) / 100,
  };
}

async function sampleObs(s) {
  if (!obs.ready) { status.obs = { connected: false, error: obs.error }; prevObs = null; return; }
  const [st, gs] = await Promise.all([obs.call('GetStreamStatus'), obs.call('GetStats')]);
  if (tick % 5 === 0 || !status.setting.profile) await readSetting().catch(() => {});
  const cur = {
    t: s.t, active: st.outputActive, bytes: st.outputBytes,
    net: st.outputSkippedFrames, netTotal: st.outputTotalFrames,
    enc: gs.outputSkippedFrames, render: gs.renderSkippedFrames,
  };
  status.obs = {
    connected: true, error: null,
    active: st.outputActive, reconnecting: st.outputReconnecting, timecode: st.outputTimecode,
    dropTotal: st.outputSkippedFrames, frameTotal: st.outputTotalFrames,
  };
  s.fps = Math.round(gs.activeFps * 10) / 10;
  s.cpu = Math.round(gs.cpuUsage * 10) / 10;
  s.set = status.setting.vbitrate;
  s.live = st.outputActive ? (st.outputReconnecting ? 2 : 1) : 0;
  if (st.outputActive && prevObs && prevObs.active) {
    const db = delta(cur.bytes, prevObs.bytes);
    if (db != null) s.kbps = Math.round((db * 8) / (s.t - prevObs.t));
    s.cong = Math.round(st.outputCongestion * 100);
    s.nd = delta(cur.net, prevObs.net);
    s.nf = delta(cur.netTotal, prevObs.netTotal);
  }
  if (prevObs) {
    s.ed = delta(cur.enc, prevObs.enc);
    s.rd = delta(cur.render, prevObs.render);
  }
  prevObs = cur;
}

async function sampleRouter(s) {
  const r = router.poll();
  status.router = { connected: !!r, error: router.error, info: r && r.info };
  if (!r) return;
  for (const k of ['up', 'down', 'rsrp', 'rsrq', 'sinr', 'rssi']) if (r[k] != null) s[k] = r[k];
}

// 直近60秒の合計（単位時間あたりのドロップ数）
function rolling(s) {
  const from = s.t - 60000;
  let nd = 0, nf = 0, ed = 0, rd = 0, any = false;
  for (let i = samples.length - 1; i >= 0 && samples[i].t > from; i--) {
    const p = samples[i];
    if (p.nd != null) { nd += p.nd; nf += p.nf || 0; any = true; }
    ed += p.ed || 0; rd += p.rd || 0;
  }
  if (any) { s.nd60 = nd; s.np60 = nf ? Math.round((nd / nf) * 1000) / 10 : 0; }
  if (s.live != null) { s.ed60 = ed; s.rd60 = rd; }
}

let logDay = null, logStream = null;
const LOG_COLS = ['kbps', 'set', 'cong', 'nd', 'nd60', 'ed', 'rd', 'fps', 'cpu', 'up', 'down', 'rsrp', 'rsrq', 'sinr', 'rssi'];
function logCsv(s) {
  const d = new Date(s.t);
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  if (day !== logDay) {
    if (logStream) logStream.end();
    fs.mkdirSync(path.join(__dirname, 'logs'), { recursive: true });
    const f = path.join(__dirname, 'logs', `${day}.csv`);
    const isNew = !fs.existsSync(f);
    logStream = fs.createWriteStream(f, { flags: 'a' });
    if (isNew) logStream.write(`time,${LOG_COLS.join(',')}\n`);
    logDay = day;
  }
  logStream.write(`${d.toLocaleTimeString('ja-JP', { hour12: false })},${LOG_COLS.map((k) => s[k] ?? '').join(',')}\n`);
}

let sampling = false;
async function sample() {
  if (sampling) return;
  sampling = true;
  const s = { t: Date.now() };
  try {
    await Promise.all([
      sampleObs(s).catch((e) => { status.obs = { connected: false, error: e.message }; prevObs = null; }),
      sampleRouter(s).catch((e) => { status.router = { connected: false, error: e.message }; }),
    ]);
    samples.push(s);
    rolling(s);
    if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
    if (s.live != null || s.up != null || s.rsrp != null) logCsv(s);
  } finally {
    tick++;
    sampling = false;
  }
}
setInterval(sample, INTERVAL);

// ---------------------------------------------------------------- 画質プリセット切替
// OBS は解像度・fps・エンコーダ設定を配信中に変えられないため、
// 「配信停止 → OBS プロファイル切替 → 配信再開」を自動で行う（数秒途切れる）。
// プロファイルは setup-profiles.js で作成済みのもの。失敗したら元のプロファイルに戻して配信を再開する。
async function waitStreamActive(want, ms) {
  for (let t = 0; t < ms; t += 500) {
    if ((await obs.call('GetStreamStatus')).outputActive === want) return true;
    await sleep(500);
  }
  return false;
}

async function applyPreset(id) {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) throw new Error('不明なプリセットです');
  if (status.busy) throw new Error('別の操作を実行中です');
  status.busy = `${p.label} に切替中…`;
  const t0 = Date.now();
  try {
    await readSetting();
    const prev = status.setting.profile;
    if (prev === p.profile) return { preset: p.id, switched: false };
    const { profiles } = await obs.call('GetProfileList');
    if (!profiles.includes(p.profile)) {
      throw new Error(`OBS がプロファイル「${p.profile}」を認識していません。OBS はプロファイル一覧を起動時にしか読み込みません。配信が止まっているときに OBS を再起動してから、もう一度押してください（未作成なら node setup-profiles.js を実行）`);
    }
    const svc = await obs.call('GetStreamServiceSettings');
    const wasLive = (await obs.call('GetStreamStatus')).outputActive;
    console.log(`[操作] ${prev} → ${p.profile}${wasLive ? '（配信を再接続します）' : ''}`);

    if (wasLive) {
      status.busy = '配信を停止中…';
      await obs.call('StopStream');
      if (!(await waitStreamActive(false, 20000))) throw new Error('配信を停止できませんでした');
    }
    try {
      status.busy = `${p.label} のプロファイルに切替中…`;
      await obs.call('SetCurrentProfile', { profileName: p.profile });
      // 配信先（ストリームキー）は切替前のものを引き継ぐ
      const now = await obs.call('GetStreamServiceSettings');
      if (now.streamServiceType !== svc.streamServiceType || JSON.stringify(now.streamServiceSettings) !== JSON.stringify(svc.streamServiceSettings)) {
        await obs.call('SetStreamServiceSettings', svc);
      }
      if (wasLive) {
        status.busy = '配信を再開中…';
        await sleep(500);
        await obs.call('StartStream');
        if (!(await waitStreamActive(true, 20000))) throw new Error('配信を再開できませんでした（エンコーダの起動に失敗した可能性があります）');
      }
    } catch (e) {
      console.log('[操作] 切替に失敗。元に戻します:', e.message);
      status.busy = '失敗したため元の設定に戻しています…';
      try {
        await obs.call('SetCurrentProfile', { profileName: prev });
        await obs.call('SetStreamServiceSettings', svc);
        if (wasLive && !(await obs.call('GetStreamStatus')).outputActive) await obs.call('StartStream');
      } catch (e2) {
        console.log('[操作] 復旧にも失敗:', e2.message);
        throw new Error(`${e.message} ／ 元に戻す操作にも失敗しました。OBS を直接確認してください（${e2.message}）`);
      }
      throw new Error(`${e.message}（元のプロファイル ${prev} に戻しました）`);
    }
    await readSetting();
    const ms = Date.now() - t0;
    console.log(`[操作] ${p.label} に切替完了（${(ms / 1000).toFixed(1)} 秒）`);
    return { preset: p.id, switched: true, restarted: wasLive, ms };
  } finally {
    status.busy = null;
  }
}

// ---------------------------------------------------------------- HTTP
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    const file = STATIC[url.pathname];
    if (req.method === 'GET' && file) {
      res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', file[0])));
    }
    if (req.method === 'GET' && url.pathname === '/api/data') {
      const since = Number(url.searchParams.get('since')) || 0;
      let i = samples.length;
      while (i > 0 && samples[i - 1].t > since) i--;
      return json(res, 200, {
        now: Date.now(), interval: INTERVAL, status, samples: samples.slice(i),
        presets: PRESETS.map(({ id, label, kbps, width, height }) => ({ id, label, kbps, width, height })),
        fps: (cfg.presetCommon && cfg.presetCommon.fps) || 60,
        confirmSwitch: cfg.confirmSwitch !== false,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/preset') {
      if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'JSON のみ' });
      let body = '';
      for await (const c of req) { body += c; if (body.length > 1000) throw new Error('too large'); }
      return json(res, 200, await applyPreset(String(JSON.parse(body).id)));
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

server.listen(cfg.port || 8080, '0.0.0.0', () => {
  console.log('配信モニターを起動しました。LAN 内のブラウザで開いてください:');
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list) if (a.family === 'IPv4' && !a.internal) console.log(`  http://${a.address}:${cfg.port || 8080}/`);
  }
});
