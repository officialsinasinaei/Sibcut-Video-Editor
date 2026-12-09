import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

if (process.platform === 'win32' && existsSync(path.resolve('release', 'win-unpacked'))) {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Sibcut.exe', '/NH'], { encoding: 'utf8' });
    if (/Sibcut\.exe/i.test(out)) {
      console.error('Sibcut.exe is currently running and locks release\\win-unpacked. Close Sibcut before building.');
      process.exit(1);
    }
  } catch {
    // Ignore tasklist errors on restricted environments.
  }
}
