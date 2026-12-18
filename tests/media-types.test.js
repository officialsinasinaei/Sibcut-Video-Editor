import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { MEDIA_ACCEPT, ACCEPT_FOR, IMAGE_EXT, AUDIO_EXT, VIDEO_EXT, guessKind, mediaMime } from '../src/media/media-types.js';
import { Library } from '../src/storage/library.js';
import { memoryBackend } from '../src/storage/backends.js';
import { Home } from '../src/ui/home.js';

const require = createRequire(import.meta.url);
const mediaFormats = require('../electron/media-formats.json');
const launchArgs = require('../electron/launch-args.cjs');
const mediaIpc = require('../electron/media-ipc.cjs');

describe('media file pickers', () => {
  it('Home offers the same files as the media panel', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const home = new Home(root, { library: new Library(memoryBackend()), account: {}, onOpen() {}, onCreate() {}, onImportFiles() {} });
    const input = [...root.querySelectorAll('input[type=file]')].find((i) => !i.accept.includes('zip'));
    expect(input.accept).toBe(MEDIA_ACCEPT);
    expect(MEDIA_ACCEPT.split(',')).toEqual(expect.arrayContaining(['video/*', 'audio/*', 'image/*', '.mkv', '.mov', '.flac', '.opus']));
    home.dispose();
    root.remove();
  });

  it('a replacement file is picked from the same kind', () => {
    expect(ACCEPT_FOR.video.split(',')).toEqual(expect.arrayContaining(['video/*', '.mkv']));
    expect(ACCEPT_FOR.audio.split(',')).toEqual(expect.arrayContaining(['audio/*', '.flac']));
    expect(ACCEPT_FOR.image).toBe('image/*');
  });
});

describe('camera and phone video files', () => {
  it('imports AVCHD and transport stream files whatever type the system gives them', () => {
    const mts = new File(['x'], 'CLIP0001.MTS', { type: 'model/vnd.mts' });
    expect(guessKind(mts)).toBe('video');
    expect(mediaMime(mts)).toBe('video/mp2t');
    expect(guessKind(new File(['x'], 'a.m2ts'))).toBe('video');
    expect(mediaMime(new File(['x'], 'a.m2ts'))).toBe('video/mp2t');
    expect(guessKind(new File(['x'], 'phone.3gp'))).toBe('video');
    expect(mediaMime(new File(['x'], 'phone.3gp'))).toBe('video/3gpp');
    expect(mediaMime(new File(['x'], 'clip.mp4', { type: 'video/mp4' }))).toBe('video/mp4');
    expect(MEDIA_ACCEPT.split(',')).toEqual(expect.arrayContaining(['.mts', '.m2ts', '.ts', '.3gp']));
  });
});

describe('canonical media format definitions', () => {
  it('keeps media-types.js, launch-args.cjs, and media-ipc.cjs 100% aligned', () => {
    const sort = (arr) => [...arr].sort();
    expect(sort(mediaIpc.VIDEO_EXTS)).toEqual(sort(mediaFormats.video));
    expect(sort(mediaIpc.AUDIO_EXTS)).toEqual(sort(mediaFormats.audio));
    expect(sort(mediaIpc.IMAGE_EXTS)).toEqual(sort(mediaFormats.image));

    expect(sort([...launchArgs.VIDEO_EXTS])).toEqual(sort(mediaFormats.video.map((e) => `.${e}`)));
    expect(sort([...launchArgs.AUDIO_EXTS])).toEqual(sort(mediaFormats.audio.map((e) => `.${e}`)));
    expect(sort([...launchArgs.IMAGE_EXTS])).toEqual(sort(mediaFormats.image.map((e) => `.${e}`)));

    for (const [kind, exts, re] of [
      ['video', mediaFormats.video, VIDEO_EXT],
      ['audio', mediaFormats.audio, AUDIO_EXT],
      ['image', mediaFormats.image, IMAGE_EXT],
    ]) {
      for (const ext of exts) {
        expect(re.test(`sample.${ext}`)).toBe(true);
        expect(guessKind(new File(['x'], `sample.${ext}`))).toBe(kind);
        expect(launchArgs.classifyLaunchPath(`sample.${ext}`)).toEqual({ kind: 'media', mediaKind: kind, ext: `.${ext}` });
        expect(launchArgs.getMimeTypeForPath(`sample.${ext}`)).toBe(mediaFormats.mimeByExt[ext]);
        expect(mediaMime(new File(['x'], `sample.${ext}`))).toBe(mediaFormats.mimeByExt[ext]);
      }
    }
    expect(guessKind(new File(['x'], 'legacy.wma'))).toBeNull();
    expect(mediaIpc.AUDIO_EXTS).not.toContain('wma');
  });
});
