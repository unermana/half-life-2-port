// Bring-your-own game files: reads the player's local Half-Life 2 install
// (loose files + VPK archives) and serves it to the engine in the same packed
// format the DataLoader in index.js expects from chunks/<map>.data.
const VPK_SIG = 0x55aa1234;

function parseVpkDir(buf) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== VPK_SIG) throw new Error('not a VPK directory file');
  const version = dv.getUint32(4, true);
  const treeSize = dv.getUint32(8, true);
  const headerSize = version === 2 ? 28 : 12;
  const dec = new TextDecoder();
  let p = headerSize;

  const readStr = () => {
    const s = p;
    while (buf[p] !== 0) p++;
    const str = dec.decode(buf.subarray(s, p));
    p++;
    return str;
  };

  const entries = [];
  for (;;) {
    const ext = readStr();
    if (ext === '') break;
    for (;;) {
      const path = readStr();
      if (path === '') break;
      for (;;) {
        const name = readStr();
        if (name === '') break;
        const crc          = dv.getUint32(p, true); p += 4;
        const preloadBytes = dv.getUint16(p, true); p += 2;
        const archiveIndex = dv.getUint16(p, true); p += 2;
        const entryOffset  = dv.getUint32(p, true); p += 4;
        const entryLength  = dv.getUint32(p, true); p += 4;
        const term         = dv.getUint16(p, true); p += 2;
        if (term !== 0xffff) throw new Error(`bad terminator at ${p - 2}`);
        const preload = buf.subarray(p, p + preloadBytes); p += preloadBytes;

        const dir  = path === ' ' ? '' : path + '/';
        const file = name + (ext === ' ' ? '' : '.' + ext);
        entries.push({ path: '/' + dir + file, preload, archiveIndex, entryOffset, entryLength });
      }
    }
  }
  return { version, treeSize, headerSize, entries };
}


(function () {
  'use strict';

  const VPK_SIGNATURE = 0x55aa1234;
  const VPK_IN_DIR_ARCHIVE = 0x7fff;
  const VPK_PRIORITY = ['sound_vo', 'english', 'pak', 'textures', 'sound_misc', 'misc'];
  const HANDLE_DB = 'hl2-byo';
  const HANDLE_STORE = 'handles';
  const HANDLE_KEY = 'install-root';

  function vpkPriority(name) {
    const i = VPK_PRIORITY.findIndex((tag) => name.includes(tag));
    return i === -1 ? VPK_PRIORITY.length : i;
  }

  class GameFiles {
    constructor() {
      this.loose = new Map();
      this.vpkEntries = new Map();
      this.vpkCount = 0;
      // Each archive is opened once and reused, instead of once per file inside it.
      this.archiveCache = new Map();
    }

    openArchive(archiveKey, getArchive) {
      let file = this.archiveCache.get(archiveKey);
      if (!file) {
        file = getArchive();
        this.archiveCache.set(archiveKey, file);
        file.catch(() => this.archiveCache.delete(archiveKey));
      }
      return file;
    }

    get looseCount() {
      return this.loose.size;
    }

    async index(entries, onStatus, probePaths) {
      const layout = findInstallLayout(entries.map((e) => e.path), probePaths);
      if (layout === null) throw new InstallNotFoundError(entries.length === 0);
      const { gameDir, platformDir } = layout;
      this.gameDir = gameDir;
      onStatus?.(
        `Game folder: /${gameDir || ''} | platform folder: ${platformDir === null ? 'not found' : '/' + platformDir}`,
      );

      for (const entry of entries) {
        const lower = entry.path.toLowerCase();
        let rel = null;
        if (platformDir !== null && lower.startsWith(platformDir)) {
          rel = 'platform/' + lower.slice(platformDir.length);
        } else if (lower.startsWith(gameDir)) {
          rel = 'hl2/' + lower.slice(gameDir.length);
        }
        if (rel && !this.loose.has(rel)) this.loose.set(rel, entry.getFile);
      }
      this.hasPlatform = platformDir !== null;

      const dirVpks = [...this.loose.keys()]
        .filter((k) => k.endsWith('_dir.vpk') && k.split('/').length === 2)
        .sort((a, b) => vpkPriority(a) - vpkPriority(b));

      for (const key of dirVpks) {
        onStatus?.(`Indexing ${key}`);
        await this.indexVpk(key);
        this.vpkCount++;
      }
    }

    async indexVpk(dirKey) {
      const file = await this.loose.get(dirKey)();
      const buf = await file.arrayBuffer();
      const dv = new DataView(buf);
      if (dv.getUint32(0, true) !== VPK_SIGNATURE) return;

      const version = dv.getUint32(4, true);
      const treeSize = dv.getUint32(8, true);
      const headerSize = version === 2 ? 28 : 12;
      const folder = dirKey.slice(0, dirKey.indexOf('/') + 1);
      const archiveBase = dirKey.slice(0, -'_dir.vpk'.length);
      const bytes = new Uint8Array(buf);
      const decoder = new TextDecoder();
      let pos = headerSize;

      const readString = () => {
        const start = pos;
        while (bytes[pos] !== 0) pos++;
        const s = decoder.decode(bytes.subarray(start, pos));
        pos++;
        return s;
      };

      for (;;) {
        const ext = readString();
        if (!ext) break;
        for (;;) {
          const dir = readString();
          if (!dir) break;
          for (;;) {
            const name = readString();
            if (!name) break;
            const preloadBytes = dv.getUint16(pos + 4, true);
            const archiveIndex = dv.getUint16(pos + 6, true);
            const offset = dv.getUint32(pos + 8, true);
            const length = dv.getUint32(pos + 12, true);
            pos += 18;
            const preload = preloadBytes ? bytes.slice(pos, pos + preloadBytes) : null;
            pos += preloadBytes;

            const path =
              folder +
              (dir === ' ' ? '' : dir + '/') +
              name +
              (ext === ' ' ? '' : '.' + ext);
            const key = path.toLowerCase();
            if (this.vpkEntries.has(key)) continue;

            const archiveKey =
              archiveIndex === VPK_IN_DIR_ARCHIVE
                ? dirKey
                : `${archiveBase}_${String(archiveIndex).padStart(3, '0')}.vpk`;
            const base = archiveIndex === VPK_IN_DIR_ARCHIVE ? headerSize + treeSize : 0;
            this.vpkEntries.set(key, { archiveKey, offset: base + offset, length, preload });
          }
        }
      }
    }

    has(key) {
      return this.vpkEntries.has(key) || this.loose.has(key);
    }

    async read(key) {
      const entry = this.vpkEntries.get(key);
      if (entry) {
        const preloadLen = entry.preload ? entry.preload.length : 0;
        if (entry.length === 0) return entry.preload || new Uint8Array(0);
        const getArchive = this.loose.get(entry.archiveKey);
        if (!getArchive) return null;
        const archive = await this.openArchive(entry.archiveKey, getArchive);
        const body = new Uint8Array(
          await archive.slice(entry.offset, entry.offset + entry.length).arrayBuffer(),
        );
        if (!preloadLen) return body;
        const out = new Uint8Array(preloadLen + body.length);
        out.set(entry.preload, 0);
        out.set(body, preloadLen);
        return out;
      }
      const getLoose = this.loose.get(key);
      if (!getLoose) return null;
      return new Uint8Array(await (await getLoose()).arrayBuffer());
    }
  }

  class InstallNotFoundError extends Error {
    constructor(empty) {
      super(
        empty
          ? 'The selected folder is empty.'
          : 'Could not find Half-Life 2 content here. Select the "Half-Life 2" folder, or the "hl2" folder itself (VPK files or loose folders like models, materials and sound).',
      );
      this.name = 'InstallNotFoundError';
    }
  }

  const CONTENT_DIRS = new Set([
    'expressions', 'materials', 'models', 'maps', 'sound', 'scripts', 'scenes',
    'resource', 'particles', 'media', 'shaders', 'cfg',
  ]);

  const shallowest = (a, b) => (a === null || b.length < a.length ? b : a);

  // Locates the game directory (mounted as hl2/) and the platform directory
  // (mounted as platform/). Accepts retail installs with VPKs, as well as
  // extracted installs that only contain loose folders like models/ and
  // materials/, whether the user picked the install root or the hl2 folder.
  // Sibling game folders (cstrike, episodic, ep2, lostcoast, hl2_complete...)
  // also have gameinfo.txt and content folders, so every candidate is scored
  // by how many of the map's required files it holds as loose files.
  function findInstallLayout(paths, probePaths = []) {
    const lowered = paths.map((p) => p.toLowerCase());
    const pathSet = new Set(lowered);
    const marker = /^(.*\/)?(gameinfo\.txt|hl2_[a-z0-9_]*_dir\.vpk)$/;
    const candidates = new Map();
    const addCandidate = (dir, field) => {
      if (dir.split('/').includes('platform')) return;
      const c = candidates.get(dir) || { dir, marker: false, contentDirs: new Set() };
      if (field === true) c.marker = true;
      else c.contentDirs.add(field);
      candidates.set(dir, c);
    };

    for (const p of lowered) {
      const m = marker.exec(p);
      if (m) addCandidate(m[1] || '', true);
      const segs = p.split('/');
      for (let i = 0; i < segs.length - 1; i++) {
        if (CONTENT_DIRS.has(segs[i])) {
          addCandidate(segs.slice(0, i).map((s) => s + '/').join(''), segs[i]);
          break;
        }
      }
    }
    if (candidates.size === 0) return null;

    const probeRel = probePaths.map((p) => p.toLowerCase().replace(/^\/?hl2\//, ''));
    const baseName = (dir) => dir.replace(/\/$/, '').split('/').pop();
    const scored = [...candidates.values()]
      .filter((c) => c.marker || c.contentDirs.size > 0)
      .map((c) => ({
        ...c,
        score: probeRel.reduce((n, rel) => n + (pathSet.has(c.dir + rel) ? 1 : 0), 0),
        isHl2: baseName(c.dir) === 'hl2',
      }));
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.isHl2) - Number(a.isHl2) ||
        Number(b.marker) - Number(a.marker) ||
        b.contentDirs.size - a.contentDirs.size ||
        a.dir.length - b.dir.length,
    );
    const gameDir = scored[0].dir;

    const parentOfGame = gameDir.replace(/[^/]*\/$/, '');
    let platformDir = null;
    for (const p of lowered) {
      const idx = p.indexOf('platform/');
      if (idx === -1 || (idx > 0 && p[idx - 1] !== '/')) continue;
      const dir = p.slice(0, idx + 'platform/'.length);
      if (dir === parentOfGame + 'platform/') {
        platformDir = dir;
        break;
      }
      platformDir = shallowest(platformDir, dir);
    }
    return { gameDir, platformDir };
  }

  async function collectFromHandle(rootHandle, onStatus) {
    const entries = [];
    async function walk(handle, prefix) {
      for await (const child of handle.values()) {
        const path = prefix + child.name;
        if (child.kind === 'file') {
          entries.push({ path, getFile: () => child.getFile() });
        } else {
          await walk(child, path + '/');
        }
      }
    }
    const topLevel = [];
    for await (const child of rootHandle.values()) topLevel.push(child);
    const installDirs = topLevel.filter(
      (c) => c.kind === 'directory' && ['hl2', 'platform'].includes(c.name.toLowerCase()),
    );
    const hasGameDir = installDirs.some((c) => c.name.toLowerCase() === 'hl2');

    // Picked the install root: only scan hl2/ and platform/ so episode and
    // mod folders are skipped. Otherwise the picked folder is the content
    // itself (for example the hl2 folder, or an extracted dump).
    const prefix = rootHandle.name + '/';
    for (const child of hasGameDir ? installDirs : topLevel) {
      if (child.kind === 'file') {
        entries.push({ path: prefix + child.name, getFile: () => child.getFile() });
        continue;
      }
      onStatus?.(`Scanning ${child.name}/`);
      await walk(child, prefix + child.name + '/');
    }
    return entries;
  }

  // Android's file picker returns bare file names with no folder structure, so
  // place known Half-Life 2 files back into the folder the engine expects.
  function inferFlatPath(name) {
    const lower = name.toLowerCase();
    if (/^platform_[a-z0-9_]*\.vpk$/.test(lower)) return 'platform/' + name;
    if (/^hl2_[a-z0-9_]*\.vpk$/.test(lower) || lower === 'gameinfo.txt') return 'hl2/' + name;
    return 'hl2/' + name;
  }

  function collectFromFileList(fileList) {
    return Array.from(fileList, (file) => ({
      path: file.webkitRelativePath || inferFlatPath(file.name),
      getFile: () => Promise.resolve(file),
    }));
  }

  function isCrossOriginFrame() {
    if (window.self === window.top) return false;
    try {
      return !window.top.location.href;
    } catch {
      return true;
    }
  }

  const isAndroid = /Android/i.test(navigator.userAgent);
  const isChromeOS = /CrOS/.test(navigator.userAgent);
  const inFrame = isCrossOriginFrame();
  const input = document.createElement('input');
  const supportsFolderInput = 'webkitdirectory' in input && !isAndroid;

  function openHandleDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(HANDLE_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(HANDLE_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function handleStore(mode, fn) {
    const db = await openHandleDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, mode);
      const req = fn(tx.objectStore(HANDLE_STORE));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    });
  }

  const savedHandle = {
    load: () => handleStore('readonly', (s) => s.get(HANDLE_KEY)).catch(() => null),
    save: (h) => handleStore('readwrite', (s) => s.put(h, HANDLE_KEY)).catch(() => {}),
    clear: () => handleStore('readwrite', (s) => s.delete(HANDLE_KEY)).catch(() => {}),
  };

  async function buildPack(gameFiles, paths, onProgress) {
    const encoder = new TextEncoder();
    const parts = new Array(paths.length);
    const missing = [];
    const errors = [];
    let done = 0;
    let cursor = 0;

    async function worker() {
      while (cursor < paths.length) {
        const i = cursor++;
        const path = paths[i];
        let timer;
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('read timed out after 30s')), 30000);
        });
        const data = await Promise.race([gameFiles.read(path.slice(1).toLowerCase()), timeout]).catch((err) => {
          if (errors.length < 5) errors.push(`${path}: ${err && err.name ? err.name + ': ' : ''}${err && err.message ? err.message : String(err)}`);
          return null;
        });
        clearTimeout(timer);
        if (data) parts[i] = { pathBytes: encoder.encode(path), data };
        else missing.push(path);
        onProgress?.(++done, paths.length, path);
      }
    }
    await Promise.all(Array.from({ length: 6 }, worker));

    let total = 0;
    for (const p of parts) if (p) total += 8 + p.pathBytes.length + p.data.length;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    let offset = 0;
    for (const p of parts) {
      if (!p) continue;
      dv.setInt32(offset, p.pathBytes.length, true);
      dv.setInt32(offset + 4, p.data.length, true);
      out.set(p.pathBytes, offset + 8);
      out.set(p.data, offset + 8 + p.pathBytes.length);
      offset += 8 + p.pathBytes.length + p.data.length;
    }
    return { buffer: out.buffer, missing, errors };
  }

  function fallbackPathsForMap(gameFiles, mapName) {
    return [`/hl2/maps/${mapName}.bsp`, `/hl2/maps/graphs/${mapName}.ain`].filter((p) =>
      gameFiles.has(p.slice(1).toLowerCase()),
    );
  }

  window.HL2GameFiles = {
    GameFiles,
    InstallNotFoundError,
    collectFromHandle,
    collectFromFileList,
    savedHandle,
    buildPack,
    fallbackPathsForMap,
    supportsDirectoryPicker: typeof window.showDirectoryPicker === 'function' && !inFrame && !isAndroid,
    supportsFolderInput,
    isAndroid,
    isChromeOS,
    inFrame,
  };
})();
