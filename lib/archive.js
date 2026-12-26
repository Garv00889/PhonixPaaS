const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_EXTRACTED_FILES = 1500;
const MAX_EXTRACTED_BYTES = 100 * 1024 * 1024; // 100 MB safety limit

function sanitizeRelativePath(relPath) {
  if (!relPath || typeof relPath !== 'string') return null;
  if (relPath.includes('\0')) return null;

  let cleaned = relPath.replace(/\\/g, '/').trim();
  // Reject Windows drive letters or absolute roots
  if (/^[a-zA-Z]:/.test(cleaned) || cleaned.startsWith('/')) {
    cleaned = cleaned.replace(/^\/+/, '');
    if (/^[a-zA-Z]:/.test(cleaned)) return null;
  }

  const segments = cleaned.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) return null;
  if (segments.some((s) => s === '..')) return null;
  if (segments[0] === '__MACOSX' || segments[0] === '.git') return null;

  return segments.join('/');
}

function stripCommonRootDirectory(entries) {
  const fileEntries = entries.filter((e) => !e.isDir && e.path);
  if (fileEntries.length === 0) return entries;

  const firstSegments = new Set(
    fileEntries.map((e) => {
      const idx = e.path.indexOf('/');
      return idx === -1 ? '' : e.path.slice(0, idx);
    })
  );

  // Only unwrap if every file lives inside the exact same single top-level directory
  if (firstSegments.size === 1) {
    const rootDir = [...firstSegments][0];
    if (rootDir) {
      const prefix = rootDir + '/';
      return entries
        .map((e) => {
          if (e.path === rootDir || e.path === prefix) return null;
          if (e.path.startsWith(prefix)) {
            return { ...e, path: e.path.slice(prefix.length) };
          }
          return e;
        })
        .filter((e) => e && e.path);
    }
  }
  return entries;
}

function parseZipEntries(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid ZIP archive buffer.');
  }

  // Find End of Central Directory (0x06054b50) scanning backward
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('ZIP End of Central Directory record not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_EXTRACTED_FILES) {
    throw new Error(`ZIP exceeds maximum allowed file count (${MAX_EXTRACTED_FILES}).`);
  }
  if (cdOffset + cdSize > zipBuffer.length) {
    throw new Error('Corrupted ZIP central directory bounds.');
  }

  const entries = [];
  let ptr = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries && ptr + 46 <= cdOffset + cdSize; i++) {
    const sig = zipBuffer.readUInt32LE(ptr);
    if (sig !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory signature.');
    }

    const compressionMethod = zipBuffer.readUInt16LE(ptr + 10);
    const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(ptr + 24);
    const nameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);

    const rawName = zipBuffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const isDir = rawName.endsWith('/');
    const safeRel = sanitizeRelativePath(rawName);
    if (!safeRel || isDir) continue;

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_EXTRACTED_BYTES) {
      throw new Error('ZIP uncompressed payload exceeds 100 MB safety limit.');
    }

    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for "${safeRel}".`);
    }

    const lfhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`Truncated ZIP entry data for "${safeRel}".`);
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let contentBuf;
    if (compressionMethod === 0) {
      contentBuf = Buffer.from(compressedSlice);
    } else if (compressionMethod === 8) {
      contentBuf = zlib.inflateRawSync(compressedSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${compressionMethod}) for "${safeRel}".`);
    }

    entries.push({ path: safeRel, isDir: false, buffer: contentBuf });
  }

  return stripCommonRootDirectory(entries);
}

function writeEntriesToDir(entries, targetDir, { cleanExisting = true } = {}) {
  const absRoot = path.resolve(targetDir);
  if (cleanExisting && fs.existsSync(absRoot)) {
    for (const item of fs.readdirSync(absRoot)) {
      if (item === '.env' || item === '.phonix-snapshots') continue;
      fs.rmSync(path.join(absRoot, item), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(absRoot, { recursive: true });

  let count = 0;
  let totalBytes = 0;
  for (const entry of entries) {
    const safeRel = sanitizeRelativePath(entry.path);
    if (!safeRel) continue;
    const dest = path.resolve(absRoot, safeRel);
    if (!dest.startsWith(absRoot + path.sep)) continue;

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const buf = Buffer.isBuffer(entry.buffer)
      ? entry.buffer
      : Buffer.from(entry.contentBase64 || '', 'base64');
    fs.writeFileSync(dest, buf);
    count++;
    totalBytes += buf.length;
  }

  return { fileCount: count, totalBytes };
}

function writeUploadedFiles(files, targetDir, { cleanExisting = true } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('No files provided.');
  }
  if (files.length > MAX_EXTRACTED_FILES) {
    throw new Error(`Too many files (${files.length}). Maximum is ${MAX_EXTRACTED_FILES}.`);
  }

  // If a single .zip file was uploaded, extract it automatically
  if (files.length === 1 && files[0].path && files[0].path.toLowerCase().endsWith('.zip')) {
    const zipBuf = Buffer.from(files[0].contentBase64 || '', 'base64');
    const zipEntries = parseZipEntries(zipBuf);
    return writeEntriesToDir(zipEntries, targetDir, { cleanExisting });
  }

  let normalized = [];
  for (const f of files) {
    const safeRel = sanitizeRelativePath(f.path || f.name);
    if (!safeRel) continue;
    const buf = Buffer.isBuffer(f.buffer)
      ? f.buffer
      : (typeof f.contentBase64 === 'string'
        ? Buffer.from(f.contentBase64, 'base64')
        : Buffer.from(String(f.content || ''), 'utf8'));
    normalized.push({ path: safeRel, isDir: false, buffer: buf });
  }

  normalized = stripCommonRootDirectory(normalized);
  return writeEntriesToDir(normalized, targetDir, { cleanExisting });
}

function extractZipBuffer(zipBuffer, targetDir, { cleanExisting = true } = {}) {
  const entries = parseZipEntries(zipBuffer);
  return writeEntriesToDir(entries, targetDir, { cleanExisting });
}

function detectProjectDefaults(projectDir) {
  const hasFile = (name) => fs.existsSync(path.join(projectDir, name));

  if (hasFile('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
      const scripts = pkg.scripts || {};
      const hasDeps = (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) ||
        (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0);
      const buildCmd = scripts.build ? (hasDeps ? 'npm install && npm run build' : 'npm run build') : (hasDeps ? 'npm install' : '');

      let startCmd = '';
      if (scripts.start) startCmd = 'npm start';
      else if (hasFile('server.js')) startCmd = 'node server.js';
      else if (hasFile('app.js')) startCmd = 'node app.js';
      else if (hasFile('index.js')) startCmd = 'node index.js';
      else if (hasFile('dist/index.html')) startCmd = '__static__:dist';
      else if (hasFile('build/index.html')) startCmd = '__static__:build';
      else if (hasFile('index.html')) startCmd = '__static__:.';

      return { detected: 'nodejs', buildCmd, startCmd };
    } catch {}
  }

  if (hasFile('requirements.txt') || hasFile('app.py') || hasFile('main.py')) {
    const buildCmd = hasFile('requirements.txt') ? 'pip install -r requirements.txt' : '';
    const startCmd = hasFile('main.py')
      ? 'python -m uvicorn main:app --host 0.0.0.0 --port $PORT'
      : 'python app.py';
    return { detected: 'python', buildCmd, startCmd };
  }

  if (hasFile('dist/index.html')) {
    return { detected: 'static-dist', buildCmd: '', startCmd: '__static__:dist' };
  }
  if (hasFile('build/index.html')) {
    return { detected: 'static-build', buildCmd: '', startCmd: '__static__:build' };
  }
  if (hasFile('index.html')) {
    return { detected: 'static', buildCmd: '', startCmd: '__static__:.' };
  }

  return { detected: 'custom', buildCmd: '', startCmd: '' };
}

function copyTreeFiltered(srcDir, destDir, skipNames = new Set(['node_modules', '.git', '.phonix-snapshots'])) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeFiltered(srcPath, destPath, skipNames);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function createDirectorySnapshot(projectDir, snapshotId, maxKeep = 5) {
  if (!fs.existsSync(projectDir)) return null;
  const snapshotsRoot = path.join(projectDir, '.phonix-snapshots');
  const snapDir = path.join(snapshotsRoot, snapshotId);
  copyTreeFiltered(projectDir, snapDir);

  // Prune old snapshots beyond maxKeep to protect phone storage
  try {
    const dirs = fs.readdirSync(snapshotsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({
        name: d.name,
        mtime: fs.statSync(path.join(snapshotsRoot, d.name)).mtimeMs
      }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of dirs.slice(maxKeep)) {
      fs.rmSync(path.join(snapshotsRoot, old.name), { recursive: true, force: true });
    }
  } catch {}
  return snapDir;
}

function restoreDirectorySnapshot(projectDir, snapshotId) {
  const snapDir = path.join(projectDir, '.phonix-snapshots', snapshotId);
  if (!fs.existsSync(snapDir)) {
    throw new Error(`Snapshot "${snapshotId}" not found on disk.`);
  }
  for (const entry of fs.readdirSync(projectDir)) {
    if (entry === '.phonix-snapshots' || entry === 'node_modules' || entry === '.git') continue;
    fs.rmSync(path.join(projectDir, entry), { recursive: true, force: true });
  }
  copyTreeFiltered(snapDir, projectDir, new Set(['.phonix-snapshots']));
  return true;
}

function listDirectoryFiles(projectDir, relSubdir = '') {
  const absRoot = path.resolve(projectDir);
  const safeSub = relSubdir ? sanitizeRelativePath(relSubdir) : '';
  const target = safeSub ? path.resolve(absRoot, safeSub) : absRoot;
  if (!target.startsWith(absRoot) || !fs.existsSync(target)) {
    return [];
  }
  const entries = fs.readdirSync(target, { withFileTypes: true })
    .filter((d) => d.name !== '.phonix-snapshots' && d.name !== '.git' && d.name !== 'node_modules')
    .map((d) => {
      const full = path.join(target, d.name);
      const st = fs.statSync(full);
      const relPath = path.relative(absRoot, full).replace(/\\/g, '/');
      return {
        name: d.name,
        path: relPath,
        isDirectory: d.isDirectory(),
        size: d.isDirectory() ? 0 : st.size,
        updatedAt: st.mtime.toISOString()
      };
    })
    .sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : (a.isDirectory ? -1 : 1)));
  return entries;
}

function readProjectFile(projectDir, relPath) {
  const absRoot = path.resolve(projectDir);
  const safeRel = sanitizeRelativePath(relPath);
  if (!safeRel) throw new Error('Invalid file path.');
  const full = path.resolve(absRoot, safeRel);
  if (!full.startsWith(absRoot + path.sep) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    throw new Error('File not found.');
  }
  const st = fs.statSync(full);
  if (st.size > 1024 * 1024) {
    throw new Error('File exceeds 1 MB preview limit.');
  }
  return {
    path: safeRel,
    size: st.size,
    content: fs.readFileSync(full, 'utf8')
  };
}

function writeProjectFile(projectDir, relPath, content) {
  const absRoot = path.resolve(projectDir);
  const safeRel = sanitizeRelativePath(relPath);
  if (!safeRel) throw new Error('Invalid file path.');
  const full = path.resolve(absRoot, safeRel);
  if (!full.startsWith(absRoot + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, String(content ?? ''), 'utf8');
  return { path: safeRel, size: Buffer.byteLength(String(content ?? ''), 'utf8') };
}

module.exports = {
  sanitizeRelativePath,
  parseZipEntries,
  extractZipBuffer,
  writeUploadedFiles,
  detectProjectDefaults,
  createDirectorySnapshot,
  restoreDirectorySnapshot,
  listDirectoryFiles,
  readProjectFile,
  writeProjectFile
};
