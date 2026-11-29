const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { Client, Authenticator } = require('minecraft-launcher-core');

// ---- Sunucu ayarların (burayı düzenle) ----
const SERVER = { host: 'play.artenas.net', port: '25565' };
const UA = { 'User-Agent': 'ArtenasLauncher/1.0' };

let win;
const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
const defaults = () => ({ setup: false, name: '', ram: 4, updateRepo: 'lumraxreal/Artenas-Client', root: path.join(app.getPath('appData'), '.artenas') });
const load = () => { try { return { ...defaults(), ...JSON.parse(fs.readFileSync(cfgFile())) }; } catch { return defaults(); } };
const save = (c) => fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2));
const send = (ch, d) => win && !win.isDestroyed() && win.webContents.send(ch, d);
const getJSON = async (u) => { const r = await fetch(u, { headers: UA }); if (!r.ok) throw new Error(`${r.status} ${u}`); return r.json(); };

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

async function ensureFabricApi(gameDir, version) {
  const modsDir = path.join(gameDir, 'mods');
  const query = `game_versions=${encodeURIComponent(JSON.stringify([version]))}&loaders=${encodeURIComponent(JSON.stringify(['fabric']))}`;
  const versions = await getJSON(`https://api.modrinth.com/v2/project/fabric-api/version?${query}`);
  const selected = versions.find((v) => v.version_type === 'release') || versions[0];
  const file = selected && (selected.files.find((f) => f.primary) || selected.files[0]);
  if (!file) throw new Error(`Minecraft ${version} için uyumlu Fabric API bulunamadı.`);

  const existing = fs.readdirSync(modsDir).find((name) => name.toLowerCase() === file.filename.toLowerCase());
  if (existing) return;
  for (const name of fs.readdirSync(modsDir)) {
    if (name.toLowerCase().startsWith('fabric-api-') && name.toLowerCase().endsWith('.jar')) {
      fs.rmSync(path.join(modsDir, name), { force: true });
    }
  }
  await download(file.url, path.join(modsDir, file.filename), `Fabric API indiriliyor: ${file.filename}`);
}

const instanceDir = (c, version, loader) => path.join(c.root, 'instances', `${version}-${loader}`);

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

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 1100, height: 680, minWidth: 900, minHeight: 600, backgroundColor: '#0d0f1c',
    title: 'Artenas Network', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.loadFile('index.html');
});
app.on('window-all-closed', () => app.quit());

ipcMain.handle('config:get', () => load());
ipcMain.handle('config:set', (_, patch) => { const c = { ...load(), ...patch }; save(c); return c; });
ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('folders:open', async (_, { kind, version, loader }) => {
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(String(version)) || !['fabric', 'vanilla'].includes(loader)) {
    throw new Error('Sürüm veya yükleyici seçimi geçersiz.');
  }
  const c = load();
  const gameDir = instanceDir(c, version, loader);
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

ipcMain.handle('updates:check', async () => {
  const repo = normalizeGitHubRepo(load().updateRepo);
  let release;
  try {
    release = await getJSON(`https://api.github.com/repos/${repo}/releases/latest`);
  } catch (error) {
    if (String(error.message).startsWith('404 ')) {
      throw new Error('Henüz GitHub Release yok. Önce v1.1.0 etiketiyle ilk sürüm yayınlanmalı.');
    }
    throw error;
  }
  if (!release || !release.tag_name || !release.html_url) throw new Error('GitHub deposunda yayınlanmış bir sürüm bulunamadı.');
  const current = app.getVersion();
  return {
    current,
    latest: release.tag_name,
    newer: compareVersions(release.tag_name, current) > 0,
    url: release.html_url,
    notes: String(release.name || release.body || '').slice(0, 500),
  };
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
  return man.versions.filter((v) => v.type === 'release').map((v) => ({ id: v.id, fabric: fabSet.has(v.id) }));
});

ipcMain.handle('launch', async (_, { version, loader }) => {
  const c = load();
  if (!c.name) throw new Error('Önce oyuncu adını ayarla.');
  const gameDir = instanceDir(c, version, loader);
  fs.mkdirSync(path.join(gameDir, 'mods'), { recursive: true });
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
    // Kendi ArteMod'un: launcher klasörüne artemod.jar koyarsan otomatik kopyalanır
    const am = path.join(__dirname, 'artemod.jar');
    if (version === '1.20.1' && fs.existsSync(am)) {
      fs.copyFileSync(am, path.join(gameDir, 'mods', 'artemod.jar'));
      send('progress', { label: 'ArteMod kuruldu', pct: 100 });
    } else if (version !== '1.20.1') {
      send('progress', { label: 'ArteMod yal\u0131zca Minecraft 1.20.1 ile uyumlu', pct: 100 });
    }
  }

  const l = new Client();
  l.on('progress', (e) => send('progress', { label: `Hazırlanıyor: ${e.type}`, pct: e.total ? Math.round((e.task / e.total) * 100) : null }));
  l.on('download-status', (e) => send('progress', { label: `İndiriliyor: ${e.name}`, pct: e.total ? Math.round((e.current / e.total) * 100) : null }));
  l.on('data', () => send('progress', { label: 'Oyun çalışıyor', pct: 100 }));
  l.on('close', () => send('closed'));
  l.on('debug', (m) => console.log(m));

  await l.launch({
    authorization: Authenticator.getAuth(c.name),   // çevrimdışı mod; premium sunucu için msmc ile Microsoft girişi ekle
    root: c.root,
    overrides: { gameDirectory: gameDir },
    version: { number: version, type: 'release', ...(custom ? { custom } : {}) },
    memory: { max: `${c.ram}G`, min: '1G' },
    server: SERVER,
  });
  return true;
});

ipcMain.handle('mods:search', async (_, { q, version }) => {
  const facets = encodeURIComponent(JSON.stringify([['project_type:mod'], ['categories:fabric'], [`versions:${version}`]]));
  const r = await getJSON(`https://api.modrinth.com/v2/search?query=${encodeURIComponent(q || '')}&facets=${facets}&limit=20`);
  return r.hits.map((h) => ({ id: h.project_id, title: h.title, desc: h.description, icon: h.icon_url, downloads: h.downloads }));
});

ipcMain.handle('mods:install', async (_, { id, version, loader }) => {
  const c = load();
  const vs = await getJSON(`https://api.modrinth.com/v2/project/${id}/version?game_versions=${encodeURIComponent(JSON.stringify([version]))}&loaders=${encodeURIComponent(JSON.stringify(['fabric']))}`);
  if (!vs.length) throw new Error('Bu sürüm için uygun dosya yok.');
  const f = vs[0].files.find((x) => x.primary) || vs[0].files[0];
  await download(f.url, path.join(instanceDir(c, version, loader), 'mods', f.filename), `Mod indiriliyor: ${f.filename}`);
  send('progress', { label: 'Mod kuruldu', pct: 100 });
  return f.filename;
});

// OptiFine'ın resmi API'si yok; indirme sayfası açılır, jar'ı mods klasörüne atarsın.
ipcMain.handle('optifine', async (_, { version, loader }) => {
  const c = load();
  const dir = path.join(instanceDir(c, version, loader), 'mods');
  fs.mkdirSync(dir, { recursive: true });
  shell.openExternal('https://optifine.net/downloads');
  shell.openPath(dir);
});
