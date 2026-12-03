import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// Precomputed CRC32 table
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const isDir = Boolean(entry.isDir);
    const entryName = isDir
      ? entry.name.endsWith('/')
        ? entry.name
        : `${entry.name}/`
      : entry.name;
    const nameBuf = Buffer.from(entryName, 'utf8');
    const rawBuf = isDir ? Buffer.alloc(0) : entry.data || Buffer.alloc(0);
    const crc = isDir ? 0 : crc32(rawBuf);
    let payload = rawBuf;
    let method = 0;
    if (!isDir && rawBuf.length > 0) {
      const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
      if (deflated.length < rawBuf.length) {
        payload = deflated;
        method = 8;
      }
    }
    const flags = /[^\x00-\x7f]/.test(entryName) ? 0x0800 : 0x0000;
    const externalAttrs = isDir ? 0x10 : 0x20;
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime || new Date());

    // Local file header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by (DOS/FAT)
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(externalAttrs, 38); // external attrs (dir=0x10, archive=0x20)
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

const FULL_ROOT_FILES = [
  'manifest.json',
  'package.json',
  'README.md',
  '一键开启浏览器托管服务.bat',
  '卸载浏览器托管服务.bat',
];

const EXCLUDE_FILES = new Set([
  'scripts/generate-icons.mjs',
  'scripts/package-zip.mjs',
  'server/com.maillens.imap_host.json',
  'server/native-host.cmd',
  'server/.bridge.pid',
]);

function collectTreeEntries({ baseDir = rootDir, rootFiles = [], dirs = [], exclude = new Set() }) {
  const entries = [];

  for (const file of rootFiles) {
    const abs = path.join(baseDir, file);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    entries.push({
      name: file,
      isDir: false,
      data: fs.readFileSync(abs),
      mtime: stat.mtime,
    });
  }

  const walkDir = (dirRel) => {
    const absDir = path.join(baseDir, dirRel);
    if (!fs.existsSync(absDir)) return;
    const dirStat = fs.statSync(absDir);
    entries.push({
      name: `${dirRel.replace(/\\/g, '/')}/`,
      isDir: true,
      mtime: dirStat.mtime,
    });

    const items = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const rel = `${dirRel}/${item.name}`.replace(/\\/g, '/');
      if (item.isDirectory()) {
        walkDir(rel);
      } else if (item.isFile() && !exclude.has(rel)) {
        const abs = path.join(baseDir, rel);
        const stat = fs.statSync(abs);
        entries.push({
          name: rel,
          isDir: false,
          data: fs.readFileSync(abs),
          mtime: stat.mtime,
        });
      }
    }
  };

  for (const dir of dirs) {
    walkDir(dir);
  }

  return entries;
}

export function collectChromeExtensionEntries(baseDir = rootDir) {
  return collectTreeEntries({
    baseDir,
    rootFiles: ['manifest.json'],
    dirs: ['assets', 'src'],
  });
}

export function collectFullPackageEntries(baseDir = rootDir) {
  return collectTreeEntries({
    baseDir,
    rootFiles: FULL_ROOT_FILES,
    dirs: ['assets', 'src', 'server', 'scripts'],
    exclude: EXCLUDE_FILES,
  });
}

export function runPack(baseDir = rootDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(baseDir, 'manifest.json'), 'utf8'));
  const version = manifest.version || '1.0.8';
  const distDir = path.join(baseDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  const legacyPath = path.join(distDir, `邮简AI-邮件整理侧边栏-v${version}.zip`);
  if (fs.existsSync(legacyPath)) {
    fs.unlinkSync(legacyPath);
  }

  const chromeEntries = collectChromeExtensionEntries(baseDir);
  const chromeZipBuf = buildZipBuffer(chromeEntries);
  const chromeZipPath = path.join(distDir, `emailunion-chrome-v${version}.zip`);
  fs.writeFileSync(chromeZipPath, chromeZipBuf);

  const fullEntries = collectFullPackageEntries(baseDir);
  const fullZipBuf = buildZipBuffer(fullEntries);
  const fullZipPath = path.join(distDir, `邮简AI-完整版-含IMAP托管服务-v${version}.zip`);
  fs.writeFileSync(fullZipPath, fullZipBuf);

  console.log(`Packed Chrome/Edge extension ZIP (${chromeEntries.length} entries, ${chromeZipBuf.length} bytes): ${chromeZipPath}`);
  console.log(`Packed Full portable ZIP (${fullEntries.length} entries, ${fullZipBuf.length} bytes): ${fullZipPath}`);
  return { chromeZipPath, fullZipPath };
}

const isCli =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  runPack();
}
