/**
 * Lazy-loaded project cover cache backed by IntersectionObserver.
 */
import { h } from '../lib/dom.js';
import { icon } from '../lib/icons.js';

export function createCoverCache(library, getRoot, isDisposed) {
  const coverUrls = new Map();
  const coverLoads = new Map();
  const noCover = new Set(); // projects without a cover, so redraws (search) don't ask again
  let coverObserver = null;
  let coverIds = null;

  async function loadCover(id, el) {
    if (isDisposed()) return;
    let url = coverUrls.get(id);
    if (!url) {
      if (noCover.has(id)) return;
      let pending = coverLoads.get(id);
      if (!pending) {
        pending = (async () => {
          const blob = await library.coverBlob(id);
          if (isDisposed()) return null;
          if (!blob) {
            noCover.add(id);
            return null;
          }
          const loaded = URL.createObjectURL(blob);
          coverUrls.set(id, loaded);
          return loaded;
        })();
        coverLoads.set(id, pending);
      }
      try {
        url = await pending;
      } finally {
        if (coverLoads.get(id) === pending) coverLoads.delete(id);
      }
      if (!url || isDisposed()) return;
    }
    el.replaceChildren(h('img', { src: url, alt: '', loading: 'lazy', decoding: 'async' }));
  }

  /**
   * Load a cover once its card is close to being scrolled into view: with
   * many projects, reading every cover at once (a download each from the
   * cloud) would hold up the ones on screen.
   */
  function watchCover(id, el) {
    if (coverUrls.has(id) || noCover.has(id) || typeof IntersectionObserver !== 'function') {
      loadCover(id, el);
      return;
    }
    coverIds ||= new WeakMap();
    coverIds.set(el, id);
    coverObserver ||= new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        coverObserver.unobserve(e.target);
        loadCover(coverIds.get(e.target), e.target);
      }
    }, { root: getRoot(), rootMargin: '400px 0px' });
    coverObserver.observe(el);
  }

  return {
    coverUrls,
    loadCover,
    cover(p) {
      const el = h('div.project-cover', h('span.cover-fallback', icon('film', 22)));
      watchCover(p.id, el);
      return el;
    },
    disconnect() {
      coverObserver?.disconnect();
    },
    dispose() {
      coverObserver?.disconnect();
      for (const u of coverUrls.values()) URL.revokeObjectURL(u);
      coverUrls.clear();
      coverLoads.clear();
      noCover.clear();
    },
  };
}
