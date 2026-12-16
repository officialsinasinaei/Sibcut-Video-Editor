const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function isNotFound(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

function windowFrom(event, BrowserWindowRef) {
  if (!event?.sender || !BrowserWindowRef?.fromWebContents) return null;
  return BrowserWindowRef.fromWebContents(event.sender);
}

async function atomicWriteFile(filePath, data, encoding) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const tmpPath = `${filePath}.tmp-${suffix}`;
  try {
    await fs.promises.writeFile(tmpPath, data, encoding);
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  throw new TypeError('Stream chunk data must be a Buffer, TypedArray, or ArrayBuffer.');
}

async function writeAll(handle, buf, position) {
  let offset = 0;
  let pos = position;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset, pos);
    if (bytesWritten <= 0) {
      throw new Error('Failed to write bytes to stream.');
    }
    offset += bytesWritten;
    if (pos != null) pos += bytesWritten;
  }
}

module.exports = {
  isNotFound,
  windowFrom,
  atomicWriteFile,
  toBuffer,
  writeAll,
};
