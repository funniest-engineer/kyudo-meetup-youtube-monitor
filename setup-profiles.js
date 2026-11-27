'use strict';
// config.json の presets をもとに、OBS のプロファイルを作る（現在のプロファイルを複製して設定を上書き）。
// 実行中の OBS には触れない（新しいフォルダを作るだけ）。使い方: node setup-profiles.js [--force]
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8').replace(/^﻿/, ''));
const common = { fps: 60, rateControl: 'CBR', keyintSec: 2, amfPreset: 'quality', preAnalysis: true, bFrames: 2, encoder: 'h264_texture_amf', scaleType: 'lanczos', ...(cfg.presetCommon || {}) };
const force = process.argv.includes('--force');

const obsDir = path.join(process.env.APPDATA, 'obs-studio');
const profilesDir = path.join(obsDir, 'basic', 'profiles');
const user = fs.readFileSync(path.join(obsDir, 'user.ini'), 'utf8').replace(/^﻿/, '');
const baseDirName = (user.match(/^ProfileDir=(.*)$/m) || [])[1]?.trim();
if (!baseDirName) throw new Error('OBS の現在のプロファイルが user.ini から読めません');
const baseDir = path.join(profilesDir, baseDirName);
console.log(`複製元プロファイル: ${baseDirName}`);

// 最小限の INI 読み書き（順序とセクションを保つ）
function parseIni(text) {
  const sections = [];
  let cur = { name: null, lines: [] };
  sections.push(cur);
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^\[(.+)\]\s*$/);
    if (m) { cur = { name: m[1], lines: [] }; sections.push(cur); } else cur.lines.push(line);
  }
  return sections;
}
function setIni(sections, section, key, value) {
  let s = sections.find((x) => x.name === section);
  if (!s) { s = { name: section, lines: [''] }; sections.push(s); }
  const i = s.lines.findIndex((l) => l.startsWith(key + '='));
  if (i >= 0) s.lines[i] = `${key}=${value}`;
  else { let at = s.lines.length; while (at > 0 && s.lines[at - 1] === '') at--; s.lines.splice(at, 0, `${key}=${value}`); }
}
function serializeIni(sections) {
  return '﻿' + sections.filter((s) => s.name || s.lines.some((l) => l)).map((s) => (s.name ? `[${s.name}]\n` : '') + s.lines.join('\n')).join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
}

const baseIni = fs.readFileSync(path.join(baseDir, 'basic.ini'), 'utf8');

for (const p of cfg.presets) {
  const dir = path.join(profilesDir, p.profile);
  if (fs.existsSync(dir) && !force) { console.log(`スキップ（既にあります。作り直すには --force）: ${p.profile}`); continue; }
  fs.mkdirSync(dir, { recursive: true });

  const ini = parseIni(baseIni);
  setIni(ini, 'General', 'Name', p.profile);
  setIni(ini, 'Output', 'Mode', 'Advanced');
  setIni(ini, 'AdvOut', 'Encoder', common.encoder);
  setIni(ini, 'AdvOut', 'ApplyServiceSettings', 'false');
  setIni(ini, 'AdvOut', 'UseRescale', 'false');
  setIni(ini, 'AdvOut', 'TrackIndex', '1');
  setIni(ini, 'AdvOut', 'Track1Bitrate', '128');
  setIni(ini, 'Video', 'ScaleType', common.scaleType);
  setIni(ini, 'Video', 'OutputCX', String(p.width));
  setIni(ini, 'Video', 'OutputCY', String(p.height));
  setIni(ini, 'Video', 'FPSType', '0');
  const FPS_NAME = { 24: '24 NTSC', 25: '25 PAL', 48: '48 NTSC', 50: '50 PAL' }; // OBS の「FPS 共通値」の表記
  setIni(ini, 'Video', 'FPSCommon', FPS_NAME[common.fps] || String(common.fps));
  setIni(ini, 'Video', 'FPSInt', String(common.fps));
  setIni(ini, 'Video', 'FPSNum', String(common.fps));
  setIni(ini, 'Video', 'FPSDen', '1');
  fs.writeFileSync(path.join(dir, 'basic.ini'), serializeIni(ini), 'utf8');

  // AMD AMF H.264 の設定（NVENC の P5 / 2パス / Look-ahead に近いもの）
  fs.writeFileSync(path.join(dir, 'streamEncoder.json'), JSON.stringify({
    rate_control: common.rateControl,
    bitrate: p.kbps,
    keyint_sec: common.keyintSec,
    preset: common.amfPreset,
    preanalysis: common.preAnalysis,
    pre_analysis: common.preAnalysis,
    ...(common.encoder.startsWith('h264') ? { bf: common.bFrames } : {}),
    ...(common.encoder.startsWith('h264') ? { profile: 'high' } : {}),
  }, null, 4));

  // 配信先（ストリームキー）は現在のプロファイルのものをそのまま使う
  if (fs.existsSync(path.join(baseDir, 'service.json'))) fs.copyFileSync(path.join(baseDir, 'service.json'), path.join(dir, 'service.json'));
  console.log(`作成: ${p.profile}  (${p.width}x${p.height} ${common.fps}fps ${p.kbps}kbps)`);
}
console.log('完了。OBS はプロファイル一覧を起動時に読むので、OBS を再起動すると「プロファイル」メニューに表示されます。');
