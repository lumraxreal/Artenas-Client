const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { Client, Authenticator } = require('minecraft-launcher-core');
const { autoUpdater } = require('electron-updater');

// ---- Sunucu ayarların (burayı düzenle) ----
const SERVER = { host: 'play.artenas.net', port: '25565' };
const UA = { 'User-Agent': `ArtenasLauncher/${app.getVersion()} (https://github.com/lumraxreal/Artenas-Client)`, Accept: 'application/json' };

let win;
const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
const defaults = () => ({ setup: false, name: '', users: [], ram: 4, ramMode: 'auto', profiles: [], activeProfile: 'default', updateRepo: 'lumraxreal/Artenas-Client', root: path.join(app.getPath('appData'), '.artenas') });
const load = () => { try { return { ...defaults(), ...JSON.parse(fs.readFileSync(cfgFile())) }; } catch { return defaults(); } };
const save = (c) => fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2));
const validUserName = (name) => /^[A-Za-z0-9_]{3,16}$/.test(String(name || ''));
function normalizeUserNames(names, current = '') {
  const result = [];
  for (const value of [...(Array.isArray(names) ? names : []), current]) {
    const name = String(value || '').trim();
    if (validUserName(name) && !result.some((existing) => existing.toLowerCase() === name.toLowerCase())) result.push(name);
  }
  return result;
}
function ensureUsers(c) { c.users = normalizeUserNames(c.users, c.name); return c; }
function userStateFile(gameDir) { return path.join(gameDir, '.artenas-users.json'); }
function syncGameUsers(c, gameDir) {
  const file = userStateFile(gameDir);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const removed = new Set((Array.isArray(state.removedUsers) ? state.removedUsers : []).map((name) => String(name).toLowerCase()));
  c.users = normalizeUserNames([...(c.users || []), ...(Array.isArray(state.users) ? state.users : [])], c.name)
    .filter((name) => !removed.has(name.toLowerCase()));
  const pending = String(state.pendingUser || '').trim();
  if (validUserName(pending)) c.name = pending;
  if (c.name && removed.has(c.name.toLowerCase())) c.name = c.users[0] || '';
  c.users = normalizeUserNames(c.users, c.name);
  state = { users: c.users, activeUser: c.name };
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
  save(c);
  return c;
}
function memoryPlan() {
  const totalGB = os.totalmem() / (1024 ** 3);
  const maxGB = Math.max(2, Math.min(12, Math.floor(totalGB * 0.7)));
  const recommendedGB = Math.min(maxGB, Math.max(2, Math.min(8, Math.floor(totalGB * 0.5))));
  return { totalGB: Math.round(totalGB), recommendedGB, maxGB };
}
function configuredRam(c) {
  const plan = memoryPlan();
  if (c.ramMode !== 'manual') return plan.recommendedGB;
  return Math.max(2, Math.min(plan.maxGB, Math.round(Number(c.ram) || plan.recommendedGB)));
}
function decodeMutf8(bytes) {
  const units = [];
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i++];
    if ((a & 0x80) === 0) units.push(a);
    else if ((a & 0xe0) === 0xc0 && i < bytes.length) units.push(((a & 0x1f) << 6) | (bytes[i++] & 0x3f));
    else if ((a & 0xf0) === 0xe0 && i + 1 < bytes.length) units.push(((a & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    else throw new Error('Invalid NBT string');
  }
  let result = '';
  for (let i = 0; i < units.length; i += 4096) result += String.fromCharCode(...units.slice(i, i + 4096));
  return result;
}
function encodeMutf8(value) {
  const bytes = [];
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 1 && c <= 0x7f) bytes.push(c);
    else if (c <= 0x7ff) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  if (bytes.length > 65535) throw new Error('NBT string is too long');
  return Buffer.from(bytes);
}
class NbtReader {
  constructor(buffer) { this.buffer = buffer; this.offset = 0; }
  take(size) { if (size < 0 || this.offset + size > this.buffer.length) throw new Error('Truncated NBT data'); const start = this.offset; this.offset += size; return this.buffer.subarray(start, this.offset); }
  byte() { return this.take(1).readInt8(0); }
  ubyte() { return this.take(1).readUInt8(0); }
  short() { return this.take(2).readInt16BE(0); }
  int() { return this.take(4).readInt32BE(0); }
  long() { return this.take(8).readBigInt64BE(0); }
  string() { const size = this.take(2).readUInt16BE(0); return decodeMutf8(this.take(size)); }
  payload(type, depth = 0) {
    if (depth > 64) throw new Error('NBT nesting is too deep');
    if (type === 1) return this.byte();
    if (type === 2) return this.short();
    if (type === 3) return this.int();
    if (type === 4) return this.long();
    if (type === 5) return this.take(4).readFloatBE(0);
    if (type === 6) return this.take(8).readDoubleBE(0);
    if (type === 7) { const n = this.int(); if (n < 0 || n > 16_000_000) throw new Error('Invalid NBT array size'); return this.take(n); }
    if (type === 8) return this.string();
    if (type === 9) {
      const itemType = this.ubyte(), n = this.int();
      if (n < 0 || n > 1_000_000) throw new Error('Invalid NBT list size');
      const items = []; for (let i = 0; i < n; i++) items.push(this.payload(itemType, depth + 1));
      return { itemType, items };
    }
    if (type === 10) {
      const entries = [];
      for (;;) { const childType = this.ubyte(); if (childType === 0) break; entries.push({ type: childType, name: this.string(), value: this.payload(childType, depth + 1) }); }
      return entries;
    }
    if (type === 11 || type === 12) {
      const n = this.int(); if (n < 0 || n > 1_000_000) throw new Error('Invalid NBT array size');
      const values = []; for (let i = 0; i < n; i++) values.push(type === 11 ? this.int() : this.long());
      return values;
    }
    throw new Error(`Unsupported NBT tag ${type}`);
  }
}
class NbtWriter {
  constructor() { this.parts = []; }
  add(buffer) { this.parts.push(buffer); }
  number(size, method, value) { const buffer = Buffer.alloc(size); buffer[method](value, 0); this.add(buffer); }
  byte(value) { this.number(1, 'writeInt8', value); }
  ubyte(value) { this.number(1, 'writeUInt8', value); }
  short(value) { this.number(2, 'writeInt16BE', value); }
  int(value) { this.number(4, 'writeInt32BE', value); }
  long(value) { const buffer = Buffer.alloc(8); buffer.writeBigInt64BE(BigInt(value)); this.add(buffer); }
  string(value) { const bytes = encodeMutf8(value); this.number(2, 'writeUInt16BE', bytes.length); this.add(bytes); }
  payload(type, value) {
    if (type === 1) this.byte(value);
    else if (type === 2) this.short(value);
    else if (type === 3) this.int(value);
    else if (type === 4) this.long(value);
    else if (type === 5) { const b = Buffer.alloc(4); b.writeFloatBE(value); this.add(b); }
    else if (type === 6) { const b = Buffer.alloc(8); b.writeDoubleBE(value); this.add(b); }
    else if (type === 7) { this.int(value.length); this.add(Buffer.from(value)); }
    else if (type === 8) this.string(value);
    else if (type === 9) { this.ubyte(value.itemType); this.int(value.items.length); for (const item of value.items) this.payload(value.itemType, item); }
    else if (type === 10) { for (const entry of value) { this.ubyte(entry.type); this.string(entry.name); this.payload(entry.type, entry.value); } this.ubyte(0); }
    else if (type === 11 || type === 12) { this.int(value.length); for (const item of value) type === 11 ? this.int(item) : this.long(item); }
    else throw new Error(`Unsupported NBT tag ${type}`);
  }
  finish(root) { this.ubyte(10); this.string(root.name); this.payload(10, root.value); return Buffer.concat(this.parts); }
}
function ensurePinnedServerList(gameDir) {
  const file = path.join(gameDir, 'servers.dat');
  let root = { name: '', value: [] };
  if (fs.existsSync(file)) {
    try {
      const reader = new NbtReader(zlib.gunzipSync(fs.readFileSync(file)));
      if (reader.ubyte() !== 10) throw new Error('Expected root compound');
      root = { name: reader.string(), value: reader.payload(10) };
    } catch (error) {
      send('progress', { label: `Sunucu listesi okunamadı, dosyan korundu: ${error.message}`, pct: null });
      return;
    }
  }
  let listTag = root.value.find((entry) => entry.name === 'servers' && entry.type === 9);
  if (!listTag) { listTag = { type: 9, name: 'servers', value: { itemType: 10, items: [] } }; root.value.push(listTag); }
  if (listTag.value.itemType !== 10) listTag.value = { itemType: 10, items: [] };
  const address = `${SERVER.host}:${SERVER.port}`.toLowerCase();
  const getString = (entry, field) => entry.find((tag) => tag.type === 8 && tag.name === field)?.value;
  const matching = listTag.value.items.find((entry) => getString(entry, 'ip')?.toLowerCase() === address);
  const sameAddressEntries = listTag.value.items.filter((entry) => getString(entry, 'ip')?.toLowerCase() === address);
  const wasAlreadyPinned = !!matching && listTag.value.items[0] === matching && sameAddressEntries.length === 1 &&
    getString(matching.value, 'name') === 'Artenas Network' && getString(matching.value, 'ip') === address;
  const pinned = matching || { type: 10, name: '', value: [] };
  for (const [field, value] of [['name', 'Artenas Network'], ['ip', address]]) {
    const tag = pinned.value.find((entry) => entry.name === field && entry.type === 8);
    if (tag) tag.value = value;
    else pinned.value.push({ type: 8, name: field, value });
  }
  const others = listTag.value.items.filter((entry) => getString(entry, 'ip')?.toLowerCase() !== address);
  listTag.value.value.items = [pinned, ...others];
  if (wasAlreadyPinned) return;
  const temp = `${file}.tmp`;
  try {
    fs.writeFileSync(temp, zlib.gzipSync(new NbtWriter().finish(root)));
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
const send = (ch, d) => win && !win.isDestroyed() && win.webContents.send(ch, d);
const getJSON = async (u) => {
  const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(20000) });
  if (!r.ok) {
    let detail = '';
    try { const body = await r.json(); detail = body.description || body.error || ''; } catch {}
    throw new Error(`Modrinth/API ${r.status}${detail ? `: ${detail}` : ''}`);
  }
  return r.json();
};

async function download(url, dest, label) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`İndirme hatası ${r.status}`);
  const total = +r.headers.get('content-length') || 0;
  let got = 0;
  const rs = Readable.fromWeb(r.body);
  rs.on('data', (c) => { got += c.length; send('progress', { label, pct: total ? Math.round((got / total) * 100) : null }); });
  await pipeline(rs, fs.createWriteStream(dest));
}

function isValidZipFile(filePath) {
  let fd;
  try {
    const size = fs.statSync(filePath).size;
    if (size < 22) return false;
    fd = fs.openSync(filePath, 'r');
    const first = Buffer.alloc(4);
    fs.readSync(fd, first, 0, first.length, 0);
    if (first[0] !== 0x50 || first[1] !== 0x4b) return false;
    const tailSize = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailSize);
    fs.readSync(fd, tail, 0, tailSize, size - tailSize);
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function repairLegacyLwjglPlatform(root, profile) {
  const lib = profile.libraries?.find((item) => item.name?.startsWith('org.lwjgl.lwjgl:lwjgl-platform:'));
  if (!lib) return;
  const [group, artifact, version] = lib.name.split(':');
  const file = path.join(root, 'libraries', ...group.split('.'), artifact, version, `${artifact}-${version}.jar`);
  if (fs.existsSync(file) && !isValidZipFile(file)) {
    fs.rmSync(file, { force: true });
  }
  // Legacy Fabric publishes native classifier jars only. MCLC otherwise requests
  // a base jar that does not exist and saves the repository's HTML 404 as a JAR.
  const baseUrl = lib.url || 'https://repo.legacyfabric.net/legacyfabric/';
  const relativePath = `${group.replace(/\./g, '/')}/${artifact}/${version}`;
  lib.downloads = {
    classifiers: Object.fromEntries(['windows', 'linux', 'osx'].map((os) => {
      const name = `${artifact}-${version}-natives-${os}.jar`;
      return [`natives-${os}`, {
        path: `${relativePath}/${name}`,
        url: `${baseUrl}${relativePath}/${name}`
      }];
    }))
  };
  delete lib.url;
}

async function ensureFabricApi(gameDir, version) {
  const modsDir = path.join(gameDir, 'mods');
  const query = `game_versions=${encodeURIComponent(JSON.stringify([version]))}&loaders=${encodeURIComponent(JSON.stringify(['fabric']))}`;
  const versions = await getJSON(`https://api.modrinth.com/v2/project/fabric-api/version?${query}`);
  const selected = versions.find((v) => v.version_type === 'release') || versions[0];
  const file = selected && (selected.files.find((f) => f.primary) || selected.files[0]);
  if (!file) throw new Error(`Minecraft ${version} için uyumlu Fabric API bulunamadı.`);

  const existing = fs.readdirSync(modsDir).find((name) => name.toLowerCase() === file.filename.toLowerCase());
  if (existing) return;
  const destination = path.join(modsDir, file.filename);
  const temp = `${destination}.part`;
  try {
    await download(file.url, temp, `Fabric API indiriliyor: ${file.filename}`);
    fs.renameSync(temp, destination);
    for (const name of fs.readdirSync(modsDir)) {
      if (name !== file.filename && name.toLowerCase().startsWith('fabric-api-') && name.toLowerCase().endsWith('.jar')) {
        fs.rmSync(path.join(modsDir, name), { force: true });
      }
    }
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function profileList(c) {
  const custom = Array.isArray(c.profiles) ? c.profiles.filter((p) => p && /^[a-f0-9]{16}$/.test(p.id) && typeof p.name === 'string') : [];
  return [{ id: 'default', name: 'Varsayılan' }, ...custom];
}
function requireProfile(c, id) {
  const profileId = id || c.activeProfile || 'default';
  if (!profileList(c).some((p) => p.id === profileId)) throw new Error('Oyun profili bulunamadı.');
  return profileId;
}
const instanceDir = (c, version, loader, profileId) => {
  const active = requireProfile(c, profileId);
  return active === 'default'
    ? path.join(c.root, 'instances', `${version}-${loader}`)
    : path.join(c.root, 'instances', 'profiles', active, `${version}-${loader}`);
};
const modManifestPath = (gameDir) => path.join(gameDir, '.modrinth-downloads.json');
function readModManifest(gameDir) {
  try {
    const value = JSON.parse(fs.readFileSync(modManifestPath(gameDir), 'utf8'));
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}
function writeModManifest(gameDir, records) {
  fs.mkdirSync(gameDir, { recursive: true });
  fs.writeFileSync(modManifestPath(gameDir), JSON.stringify(records, null, 2));
}

function normalizeGitHubRepo(input) {
  const value = String(input || '').trim();
  const match = value.match(/^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (!match) throw new Error('GitHub deposunu kullanıcı/depo biçiminde gir. Örnek: melih/artenas-client');
  return `${match[1]}/${match[2]}`;
}

function compareVersions(a, b) {
  const parse = (value) => String(value).replace(/^v/i, '').split(/[+-]/)[0].split('.').map((part) => Number(part) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) - (right[i] || 0);
  }
  return 0;
}

let updaterState = { state: 'idle', current: app.getVersion(), message: 'Güncelleme kontrolü bekleniyor.' };
let updateCheckPromise = null;
let updateTimer = null;

function setUpdaterState(state, extra = {}) {
  updaterState = { state, current: app.getVersion(), ...extra };
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('updates:status', updaterState);
  }
  return updaterState;
}

function updaterErrorMessage(error) {
  const message = String(error?.message || error || 'Bilinmeyen hata');
  if (/404|latest\.yml|no published version|cannot find.*release/i.test(message)) {
    return 'GitHub’da henüz otomatik güncelleme yayını yok. Yeni sürüm yayınlandığında buradan güncellenir.';
  }
  return `Güncelleme kontrol edilemedi: ${message.slice(0, 240)}`;
}

function configureAutoUpdater() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.autoRunAppAfterInstall = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  if ('crossOriginHeaders' in autoUpdater) autoUpdater.crossOriginHeaders = () => [];
  autoUpdater.on('checking-for-update', () => setUpdaterState('checking', { message: 'GitHub güncellemeleri kontrol ediliyor…' }));
  autoUpdater.on('update-available', (info) => setUpdaterState('available', {
    latest: info.version, message: `Yeni sürüm bulundu: v${info.version}. İndiriliyor…`,
  }));
  autoUpdater.on('update-not-available', (info) => setUpdaterState('current', {
    latest: info.version || app.getVersion(), message: `Güncelsin · v${app.getVersion()}`,
  }));
  autoUpdater.on('download-progress', (progress) => setUpdaterState('downloading', {
    latest: updaterState.latest, percent: Math.max(0, Math.min(100, Math.round(progress.percent || 0))),
    message: `Güncelleme indiriliyor · %${Math.round(progress.percent || 0)}`,
  }));
  autoUpdater.on('update-downloaded', (info) => setUpdaterState('downloaded', {
    latest: info.version, percent: 100, message: `v${info.version} indirildi. Uygulamayı kapatınca kurulacak.`,
  }));
  autoUpdater.on('error', (error) => setUpdaterState('error', { message: updaterErrorMessage(error) }));
}

async function checkAutoUpdate() {
  if (!app.isPackaged) {
    return setUpdaterState('current', { latest: app.getVersion(), message: 'Geliştirme sürümü; otomatik güncelleme paketli uygulamada çalışır.' });
  }
  if (updateCheckPromise) return updateCheckPromise;
  updateCheckPromise = (async () => {
    setUpdaterState('checking', { message: 'GitHub güncellemeleri kontrol ediliyor…' });
    try {
      const result = await autoUpdater.checkForUpdates();
      const latest = result?.updateInfo?.version || app.getVersion();
      const newer = compareVersions(latest, app.getVersion()) > 0;
      if (!newer && !['downloading', 'downloaded'].includes(updaterState.state)) {
        setUpdaterState('current', { latest, message: `Güncelsin · v${app.getVersion()}` });
      }
      return { ...updaterState, current: app.getVersion(), latest, newer };
    } catch (error) {
      const message = updaterErrorMessage(error);
      setUpdaterState('error', { message });
      throw new Error(message);
    }
  })();
  try { return await updateCheckPromise; }
  finally { updateCheckPromise = null; }
}

app.whenReady().then(() => {
  configureAutoUpdater();
  win = new BrowserWindow({
    width: 1100, height: 680, minWidth: 900, minHeight: 600, backgroundColor: '#0d0f1c',
    title: 'Artenas Client', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.loadFile('index.html');
  if (app.isPackaged) {
    setTimeout(() => checkAutoUpdate().catch(() => {}), 3000);
    updateTimer = setInterval(() => checkAutoUpdate().catch(() => {}), 6 * 60 * 60 * 1000);
    updateTimer.unref?.();
  }
});
app.on('before-quit', () => { if (updateTimer) clearInterval(updateTimer); });
app.on('window-all-closed', () => app.quit());

ipcMain.handle('config:get', () => { const c = ensureUsers(load()); save(c); return c; });
ipcMain.handle('profiles:list', () => {
  const c = load();
  const profiles = profileList(c);
  if (!profiles.some((p) => p.id === c.activeProfile)) c.activeProfile = 'default';
  return { profiles, activeProfile: c.activeProfile };
});
ipcMain.handle('profiles:select', (_, id) => {
  const c = load();
  c.activeProfile = requireProfile(c, id);
  save(c);
  return { profiles: profileList(c), activeProfile: c.activeProfile };
});
ipcMain.handle('profiles:create', (_, input) => {
  const c = load();
  const name = String(input || '').trim();
  if (name.length < 2 || name.length > 24 || /[\\/<>:"|?*\u0000-\u001f]/.test(name)) throw new Error('Profil adı 2-24 karakter olmalı; dosya yolu karakterleri kullanılamaz.');
  if (profileList(c).some((p) => p.name.toLocaleLowerCase('tr-TR') === name.toLocaleLowerCase('tr-TR'))) throw new Error('Bu profil adı zaten kullanılıyor.');
  const profile = { id: crypto.randomBytes(8).toString('hex'), name };
  c.profiles = [...(Array.isArray(c.profiles) ? c.profiles : []), profile];
  c.activeProfile = profile.id;
  save(c);
  return { profiles: profileList(c), activeProfile: c.activeProfile };
});
ipcMain.handle('config:set', (_, patch) => {
  const c = { ...load(), ...patch };
  c.name = String(patch.name ?? c.name ?? '').trim();
  if (c.name && !validUserName(c.name)) throw new Error('Kullanıcı adı 3-16 karakter olmalı; yalnızca İngilizce harf, rakam ve _ kullanılabilir.');
  c.users = normalizeUserNames([...(Array.isArray(c.users) ? c.users : []), ...(Array.isArray(patch.users) ? patch.users : [])], c.name);
  c.ramMode = patch.ramMode === 'manual' ? 'manual' : 'auto';
  c.ram = configuredRam(c);
  save(c);
  return c;
});
ipcMain.handle('users:sync', (_, { version, loader, profileId }) => {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) || !['fabric', 'legacyfabric', 'vanilla'].includes(loader)) throw new Error('Sürüm veya yükleyici seçimi geçersiz.');
  const c = ensureUsers(load());
  const gameDir = instanceDir(c, version, loader, profileId);
  fs.mkdirSync(gameDir, { recursive: true });
  syncGameUsers(c, gameDir);
  return { name: c.name, users: c.users };
});
ipcMain.handle('users:select', (_, { name, version, loader, profileId }) => {
  const c = ensureUsers(load());
  const chosen = String(name || '').trim();
  if (!validUserName(chosen) || !c.users.some((user) => user.toLowerCase() === chosen.toLowerCase())) throw new Error('Bu kullanıcı adı kayıtlı değil.');
  c.name = c.users.find((user) => user.toLowerCase() === chosen.toLowerCase());
  if (/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) && ['fabric', 'legacyfabric', 'vanilla'].includes(loader)) {
    const gameDir = instanceDir(c, version, loader, profileId);
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(userStateFile(gameDir), JSON.stringify({ users: c.users, activeUser: c.name }, null, 2));
  }
  save(c);
  return { name: c.name, users: c.users };
});
ipcMain.handle('users:add', (_, { name, version, loader, profileId }) => {
  const c = ensureUsers(load());
  const chosen = String(name || '').trim();
  if (!validUserName(chosen)) throw new Error('Kullanıcı adı 3-16 karakter olmalı; yalnızca İngilizce harf, rakam ve _ kullanılabilir.');
  const existing = c.users.find((user) => user.toLowerCase() === chosen.toLowerCase());
  c.name = existing || chosen;
  c.users = normalizeUserNames(c.users, c.name);
  if (/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) && ['fabric', 'legacyfabric', 'vanilla'].includes(loader)) {
    const gameDir = instanceDir(c, version, loader, profileId);
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(userStateFile(gameDir), JSON.stringify({ users: c.users, activeUser: c.name }, null, 2));
  }
  save(c);
  return { name: c.name, users: c.users };
});
ipcMain.handle('users:remove', (_, { name, version, loader, profileId }) => {
  const c = ensureUsers(load());
  const chosen = String(name || '').trim();
  if (!c.users.some((user) => user.toLowerCase() === chosen.toLowerCase())) throw new Error('Bu kullanıcı adı kayıtlı değil.');
  c.users = c.users.filter((user) => user.toLowerCase() !== chosen.toLowerCase());
  if (c.name.toLowerCase() === chosen.toLowerCase()) c.name = c.users[0] || '';
  if (/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) && ['fabric', 'legacyfabric', 'vanilla'].includes(loader)) {
    const gameDir = instanceDir(c, version, loader, profileId);
    fs.mkdirSync(gameDir, { recursive: true });
    const file = userStateFile(gameDir);
    let state = {}; try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    const removedUsers = [...new Set([...(Array.isArray(state.removedUsers) ? state.removedUsers : []), chosen])];
    fs.writeFileSync(file, JSON.stringify({ ...state, users: c.users, activeUser: state.activeUser || c.name, pendingUser: state.pendingUser || c.name, removedUsers }, null, 2));
  }
  save(c);
  return { name: c.name, users: c.users };
});
ipcMain.handle('memory:info', () => ({ ...memoryPlan(), mode: load().ramMode, ram: configuredRam(load()) }));
ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('folders:open', async (_, { kind, version, loader, profileId }) => {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) || !['fabric', 'legacyfabric', 'vanilla'].includes(loader)) {
    throw new Error('Sürüm veya yükleyici seçimi geçersiz.');
  }
  const c = load();
  const gameDir = instanceDir(c, version, loader, profileId);
  const folderNames = {
    game: '', mods: 'mods', shaders: 'shaderpacks', resourcepacks: 'resourcepacks',
    screenshots: 'screenshots', config: 'config',
  };
  if (!Object.hasOwn(folderNames, kind)) throw new Error('Klasör seçimi geçersiz.');
  const target = path.join(gameDir, folderNames[kind]);
  fs.mkdirSync(target, { recursive: true });
  const error = await shell.openPath(target);
  if (error) throw new Error(error);
  return target;
});

ipcMain.handle('updates:check', () => checkAutoUpdate());
ipcMain.handle('updates:status', () => updaterState);
ipcMain.handle('updates:install', () => {
  if (updaterState.state !== 'downloaded') throw new Error('Önce güncellemenin indirilmesini bekle.');
  autoUpdater.quitAndInstall(false, true);
  return true;
});

ipcMain.handle('updates:open', async (_, url) => {
  const parsed = new URL(String(url));
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') throw new Error('Güvenli olmayan güncelleme bağlantısı.');
  await shell.openExternal(parsed.toString());
});

ipcMain.handle('versions', async () => {
  const [man, fab] = await Promise.all([
    getJSON('https://launchermeta.mojang.com/mc/game/version_manifest_v2.json'),
    getJSON('https://meta.fabricmc.net/v2/versions/game').catch(() => []),
  ]);
  const fabSet = new Set(fab.map((v) => v.version));
  return man.versions.filter((v) => v.type === 'release').map((v) => ({ id: v.id, fabric: fabSet.has(v.id), legacy: v.id === '1.8.9' }));
});

ipcMain.handle('launch', async (_, { version, loader, profileId }) => {
  const c = ensureUsers(load());
  c.ram = configuredRam(c);
  if (c.ramMode !== 'manual') c.ramMode = 'auto';
  save(c);
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) || !['fabric', 'legacyfabric', 'vanilla'].includes(loader)) throw new Error('Minecraft sürümü veya yükleyici seçimi geçersiz.');
  const gameDir = instanceDir(c, version, loader, profileId);
  fs.mkdirSync(path.join(gameDir, 'mods'), { recursive: true });
  syncGameUsers(c, gameDir);
  if (!validUserName(c.name)) throw new Error('Önce geçerli bir oyuncu adı seç veya oluştur.');
  try { ensurePinnedServerList(gameDir); }
  catch (error) { send('progress', { label: `Artenas sunucusu listeye eklenemedi: ${error.message}`, pct: null }); }
  let custom;

  if (loader === 'fabric') {
    send('progress', { label: 'Fabric hazırlanıyor', pct: null });
    await ensureFabricApi(gameDir, version);
    const list = await getJSON(`https://meta.fabricmc.net/v2/versions/loader/${version}`);
    const lv = list[0].loader.version;
    const prof = await getJSON(`https://meta.fabricmc.net/v2/versions/loader/${version}/${lv}/profile/json`);
    const vdir = path.join(c.root, 'versions', prof.id);
    fs.mkdirSync(vdir, { recursive: true });
    fs.writeFileSync(path.join(vdir, `${prof.id}.json`), JSON.stringify(prof));
    custom = prof.id;
    // Her Minecraft sürümü için ayrı derlenmiş ArteMod JAR'ı kullanılır.
    // Paket içi ad: artemod-versions/<minecraft sürümü>.jar
    const versionedMod = path.join(__dirname, 'artemod-versions', `${version}.jar`);
    const legacy1201Mod = path.join(__dirname, 'artemod.jar');
    const modJar = fs.existsSync(versionedMod) ? versionedMod : (version === '1.20.1' && fs.existsSync(legacy1201Mod) ? legacy1201Mod : null);
    const installedMod = path.join(gameDir, 'mods', 'artemod.jar');
    if (modJar) {
      if (!fs.existsSync(installedMod) || fs.statSync(installedMod).size !== fs.statSync(modJar).size) {
        fs.copyFileSync(modJar, installedMod);
      }
      send('progress', { label: `ArteMod ${version} için kuruldu`, pct: 100 });
    } else {
      fs.rmSync(installedMod, { force: true });
      send('progress', { label: `ArteMod için ${version} sürüm paketi bulunamadı`, pct: 100 });
    }
  } else if (loader === 'legacyfabric') {
    if (version !== '1.8.9') throw new Error('Legacy Fabric bu başlatıcıda yalnızca Minecraft 1.8.9 için ayarlı.');
    send('progress', { label: 'Legacy Fabric 1.8.9 hazırlanıyor', pct: null });
    const list = await getJSON(`https://meta.legacyfabric.net/v2/versions/loader/${version}`);
    if (!list.length) throw new Error('1.8.9 için Legacy Fabric Loader bulunamadı.');
    const lv = list[0].loader.version;
    const prof = await getJSON(`https://meta.legacyfabric.net/v2/versions/loader/${version}/${lv}/profile/json`);
    repairLegacyLwjglPlatform(c.root, prof);
    const vdir = path.join(c.root, 'versions', prof.id);
    fs.mkdirSync(vdir, { recursive: true });
    fs.writeFileSync(path.join(vdir, `${prof.id}.json`), JSON.stringify(prof));
    custom = prof.id;
    const modJar = path.join(__dirname, 'artemod-versions', '1.8.9.jar');
    const installedMod = path.join(gameDir, 'mods', 'artemod.jar');
    if (!fs.existsSync(modJar)) throw new Error('ArteMod 1.8.9 JAR paketi bulunamadı.');
    if (!fs.existsSync(installedMod) || fs.statSync(installedMod).size !== fs.statSync(modJar).size) fs.copyFileSync(modJar, installedMod);
    send('progress', { label: 'ArteMod 1.8.9 Legacy kuruldu', pct: 100 });
  }

  const l = new Client();
  l.on('progress', (e) => send('progress', { label: `Hazırlanıyor: ${e.type}`, pct: e.total ? Math.round((e.task / e.total) * 100) : null }));
  l.on('download-status', (e) => send('progress', { label: `İndiriliyor: ${e.name}`, pct: e.total ? Math.round((e.current / e.total) * 100) : null }));
  l.on('data', () => send('progress', { label: 'Oyun çalışıyor', pct: 100 }));
  l.on('close', () => {
    syncGameUsers(c, gameDir);
    send('user-profile-updated', { name: c.name, users: c.users });
    send('closed');
  });
  l.on('debug', (m) => console.log(m));

  await l.launch({
    authorization: Authenticator.getAuth(c.name),   // çevrimdışı mod; premium sunucu için msmc ile Microsoft girişi ekle
    root: c.root,
    overrides: { gameDirectory: gameDir },
    version: { number: version, type: 'release', ...(custom ? { custom } : {}) },
    memory: { max: `${c.ram}G`, min: '1G' },
  });
  return true;
});

ipcMain.handle('mods:search', async (_, { q, version, profileId }) => {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(version))) throw new Error('Minecraft sürümü geçersiz.');
  const params = new URLSearchParams({
    query: String(q || '').trim(),
    index: 'downloads',
    limit: '20',
    facets: JSON.stringify([['project_type:mod'], ['categories:fabric'], [`versions:${version}`]]),
  });
  const r = await getJSON(`https://api.modrinth.com/v2/search?${params}`);
  const gameDir = instanceDir(load(), version, 'fabric', profileId);
  const installed = readModManifest(gameDir).filter((item) => item.version === version && fs.existsSync(path.join(gameDir, 'mods', item.filename)));
  const installedIds = new Set(installed.map((item) => item.id));
  return r.hits.map((h) => ({ id: h.project_id, title: h.title, desc: h.description, icon: h.icon_url, downloads: h.downloads, installed: installedIds.has(h.project_id) }));
});

ipcMain.handle('mods:list', (_, { version, loader, profileId }) => {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) || !['fabric', 'legacyfabric', 'vanilla'].includes(loader)) throw new Error('Sürüm veya yükleyici seçimi geçersiz.');
  const dir = path.join(instanceDir(load(), version, loader, profileId), 'mods');
  fs.mkdirSync(dir, { recursive: true });
  const files = fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jar'))
    .map((entry) => ({ filename: entry.name, bytes: fs.statSync(path.join(dir, entry.name)).size }))
    .sort((a, b) => a.filename.localeCompare(b.filename));
  return { folder: dir, files };
});

ipcMain.handle('mods:remove', (_, { filename, version, loader, profileId }) => {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) || !['fabric', 'legacyfabric', 'vanilla'].includes(loader) || typeof filename !== 'string' || path.basename(filename) !== filename || !filename.toLowerCase().endsWith('.jar')) {
    throw new Error('Mod dosyası seçimi geçersiz.');
  }
  const file = path.join(instanceDir(load(), version, loader, profileId), 'mods', filename);
  if (!fs.existsSync(file)) throw new Error('Bu mod dosyası zaten bulunamadı.');
  fs.rmSync(file);
  const gameDir = instanceDir(load(), version, loader, profileId);
  writeModManifest(gameDir, readModManifest(gameDir).filter((item) => item.filename !== filename || item.version !== version));
  return true;
});

ipcMain.handle('mods:install', async (_, { id, version, loader, profileId }) => {
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || !/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) || loader !== 'fabric') throw new Error('Mod veya sürüm seçimi geçersiz.');
  const c = load();
  const gameDir = instanceDir(c, version, loader, profileId);
  const modsDir = path.join(gameDir, 'mods');
  const manifest = readModManifest(gameDir);
  const existingRecord = manifest.find((item) => item.id === id && item.version === version && fs.existsSync(path.join(modsDir, item.filename)));
  if (existingRecord) return { filename: existingRecord.filename, alreadyInstalled: true };
  const vs = await getJSON(`https://api.modrinth.com/v2/project/${id}/version?game_versions=${encodeURIComponent(JSON.stringify([version]))}&loaders=${encodeURIComponent(JSON.stringify(['fabric']))}`);
  if (!vs.length) throw new Error('Bu sürüm için uygun dosya yok.');
  const selected = vs.find((v) => v.version_type === 'release') || vs[0];
  const f = selected.files.find((x) => x.primary) || selected.files[0];
  if (!f || !f.filename.toLowerCase().endsWith('.jar')) throw new Error('Modrinth geçerli bir JAR dosyası döndürmedi.');
  fs.mkdirSync(modsDir, { recursive: true });
  const dest = path.join(modsDir, f.filename);
  if (fs.existsSync(dest)) {
    const records = manifest.filter((item) => item.id !== id || item.version !== version);
    records.push({ id, title: selected.name, version, filename: f.filename, installedAt: new Date().toISOString() });
    writeModManifest(gameDir, records);
    return { filename: f.filename, alreadyInstalled: true };
  }
  const temp = `${dest}.part`;
  try {
    await download(f.url, temp, `Mod indiriliyor: ${f.filename}`);
    if (fs.existsSync(dest)) fs.rmSync(temp, { force: true });
    else fs.renameSync(temp, dest);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  const records = manifest.filter((item) => item.id !== id || item.version !== version);
  records.push({ id, title: selected.name, version, filename: f.filename, installedAt: new Date().toISOString() });
  writeModManifest(gameDir, records);
  send('progress', { label: 'Mod kuruldu', pct: 100 });
  return { filename: f.filename, alreadyInstalled: false };
});

// OptiFine'ın resmi API'si yok; indirme sayfası açılır, jar'ı mods klasörüne atarsın.
ipcMain.handle('optifine', async (_, { version, loader, profileId }) => {
  const c = load();
  const dir = path.join(instanceDir(c, version, loader, profileId), 'mods');
  fs.mkdirSync(dir, { recursive: true });
  shell.openExternal('https://optifine.net/downloads');
  shell.openPath(dir);
});
