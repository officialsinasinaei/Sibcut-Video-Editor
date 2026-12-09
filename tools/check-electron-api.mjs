import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const electronDir = path.resolve('electron');
const files = readdirSync(electronDir).filter((f) => f.endsWith('.cjs') || f.endsWith('.js'));

const BANNED_ELECTRON_APIS = [
  { pattern: /\bclipboard\.(writeBuffer|readBuffer|availableFormats|writeHTML|readHTML|writeRTF|readRTF)\b/, reason: 'Removed in Electron 45; use ClipboardItem / OS-native bridge instead.' },
];

let failed = false;

for (const file of files) {
  const full = path.join(electronDir, file);
  execFileSync(process.execPath, ['--check', full], { stdio: 'inherit' });
  const src = readFileSync(full, 'utf8');
  for (const rule of BANNED_ELECTRON_APIS) {
    if (rule.pattern.test(src)) {
      console.error(`${path.relative(process.cwd(), full)}: banned Electron API (${rule.pattern}) — ${rule.reason}`);
      failed = true;
    }
  }
}

if (failed) process.exit(1);
console.log(`Electron check OK (${files.length} files).`);
