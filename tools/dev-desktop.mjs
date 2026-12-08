import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEV_URL = 'http://127.0.0.1:5517';
const VITE_BIN = path.join(ROOT_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
const ELECTRON_CLI = path.join(ROOT_DIR, 'node_modules', 'electron', 'cli.js');

function runNode(script, args = [], env = process.env) {
  return spawn(process.execPath, [script, ...args], {
    cwd: ROOT_DIR,
    env,
    stdio: 'inherit',
  });
}

function runAndWait(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = runNode(script, args);
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(script)} exited with code ${code}`));
    });
  });
}

async function waitForServer(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* waiting for Vite */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Vite dev server at ${url}`);
}

async function main() {
  await runAndWait(VITE_BIN, ['build', '--config', 'vite.worker.config.js']);

  const vite = runNode(VITE_BIN, ['--host', '127.0.0.1', '--port', '5517', '--strictPort']);
  let shuttingDown = false;
  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (!vite.killed) vite.kill();
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  try {
    await waitForServer(DEV_URL);
  } catch (err) {
    cleanup();
    throw err;
  }

  const electron = runNode(ELECTRON_CLI, ['.'], {
    ...process.env,
    ELECTRON_RENDERER_URL: DEV_URL,
  });

  electron.on('exit', (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
