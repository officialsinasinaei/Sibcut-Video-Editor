/**
 * Portable Bundle export/import and drag-and-drop file handling for Home.
 */
import { exportProjectBundle, importProjectBundle, downloadBlob } from '../storage/bundle.js';
import { toast } from './dialog.js';
import { fewNames, progressDialog } from './home-common.js';

export async function exportBundle(library, p) {
  const pr = progressDialog('Export project file', `Packing ${p.name}...`);
  let res;
  try {
    res = await exportProjectBundle(library, p.id, {
      onProgress: ({ done, total, name }) => pr.set(done, total, name ? `Packing ${name}...` : 'Finishing...'),
    });
  } catch (err) {
    console.error(err);
    pr.close();
    toast(err?.message || "Couldn't export the project.", { kind: 'error' });
    return;
  }
  pr.close();
  if (res.missing.length) toast(`${res.missing.length} file${res.missing.length === 1 ? ' was' : 's were'} missing and left out: ${fewNames(res.missing)}`, { kind: 'error' });
  downloadBlob(res.blob, res.fileName);
  toast(`Downloaded ${res.fileName}`, { kind: 'success' });
}

export async function importBundles(home, files) {
  let last = null;
  for (const file of files) {
    const pr = progressDialog('Open project file', `Reading ${file.name}...`);
    try {
      const { project, missing } = await importProjectBundle(home.library, file, {
        onProgress: ({ done, total, name }) => pr.set(done, total, name ? `Adding ${name}...` : 'Saving...'),
      });
      last = project;
      pr.close();
      if (missing.length) toast(`${project.name}: ${missing.length} file${missing.length === 1 ? ' is' : 's are'} not in the project file: ${fewNames(missing)}`, { kind: 'error' });
    } catch (err) {
      pr.close();
      toast(`${file.name}: ${err?.message || "Couldn't open this project file."}`, { kind: 'error' });
    }
  }
  if (!last) return;
  if (home.view !== 'home') home.show('home');
  await home.refreshLists();
  const p = last;
  toast(`Added ${p.name}`, { kind: 'success', action: { label: 'Open', onClick: () => home.onOpen(p.id) } });
}

export function installHomeDrop(page, { onBundles, onMedia }) {
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  page.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    page.classList.add('dropping');
  });
  page.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  page.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) page.classList.remove('dropping');
  });
  page.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    page.classList.remove('dropping');
    const files = [...e.dataTransfer.files];
    const bundles = files.filter((f) => /\.zip$/i.test(f.name));
    const media = files.filter((f) => !bundles.includes(f));
    // Both at once: the project files are added, then the media opens in a new project.
    if (bundles.length) await onBundles(bundles);
    if (media.length) onMedia(media);
  });
}
