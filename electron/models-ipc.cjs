const fs = require('node:fs');
const path = require('node:path');

const TINYASR_FILES = Object.freeze(['fa.tzf', 'en-ru-uk.tzf', 'tinylid.bin', 'silero_vad.onnx']);
const ALLOWED_TINYASR_SET = new Set(TINYASR_FILES);

function resolveTinyasrDir({ isPackaged = false, resourcesPath = process.resourcesPath } = {}) {
  if (process.env.SIBCUT_TINYASR_DIR && fs.existsSync(process.env.SIBCUT_TINYASR_DIR)) {
    return process.env.SIBCUT_TINYASR_DIR;
  }
  if (isPackaged && resourcesPath) {
    const packagedDir = path.join(resourcesPath, 'models', 'tinyasr');
    if (fs.existsSync(packagedDir)) return packagedDir;
  }
  return path.resolve(__dirname, '..', 'build', 'tinyasr');
}

function getTinyasrStatus(opts = {}) {
  const dir = resolveTinyasrDir(opts);
  const files = {};
  const missing = [];
  for (const name of TINYASR_FILES) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.size > 0) {
        files[name] = { exists: true, size: st.size };
        continue;
      }
    } catch {
      // missing
    }
    files[name] = { exists: false, size: 0 };
    missing.push(name);
  }
  return {
    available: missing.length === 0,
    dir,
    files,
    missing,
  };
}

function missingModelError(name, dir) {
  return new Error(
    `Offline caption model "${name}" is missing from ${dir}. Run "npm run fetch:tinyasr" to download it.`,
  );
}

async function readTinyasrModel(name, opts = {}) {
  const fileName = String(name || '');
  if (!ALLOWED_TINYASR_SET.has(fileName)) {
    throw new Error(`Unsupported tinyasr model file: ${fileName}`);
  }
  const dir = resolveTinyasrDir(opts);
  const full = path.join(dir, fileName);
  try {
    const buf = await fs.promises.readFile(full);
    if (!buf.byteLength) throw missingModelError(fileName, dir);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw missingModelError(fileName, dir);
    }
    throw err;
  }
}

function registerModelsIpc({ ipcMain, app } = {}) {
  const opts = () => ({
    isPackaged: Boolean(app?.isPackaged),
    resourcesPath: process.resourcesPath,
  });

  ipcMain.handle('sibcut:models-status', () => getTinyasrStatus(opts()));
  ipcMain.handle('sibcut:models-read', (_event, name) => readTinyasrModel(name, opts()));

  return {
    getTinyasrStatus: () => getTinyasrStatus(opts()),
    readTinyasrModel: (name) => readTinyasrModel(name, opts()),
  };
}

module.exports = {
  TINYASR_FILES,
  resolveTinyasrDir,
  getTinyasrStatus,
  readTinyasrModel,
  registerModelsIpc,
};
