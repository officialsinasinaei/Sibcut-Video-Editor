/**
 * Optional Puter authentication and cloud backup for Sibcut Desktop.
 *
 * Local editing, smart tools, audio DSP, and native FFmpeg exports never
 * require Puter sign-in. Puter authentication is only triggered on demand
 * when the user invokes a Puter-powered feature (AI assistant, AI media
 * generation, cloud backup, or review sharing) or clicks Sign in.
 */
import { getDesktopBridge } from './bridge.js';
import { exportProjectBundle } from '../storage/bundle.js';
import { toast } from '../ui/dialog.js';

const PUTER_SDK_URL = 'https://js.puter.com/v2/';
let sdkLoadPromise = null;

/** Load the Puter.js SDK on demand if the app started offline and later connected. */
export async function ensurePuterSdk({ timeoutMs = 8000 } = {}) {
  if (typeof globalThis.puter !== 'undefined') return globalThis.puter;
  if (typeof document === 'undefined') {
    throw new Error('Puter SDK is not available in this environment.');
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('You appear to be offline. Connect to the internet to sign in to Puter.');
  }
  if (sdkLoadPromise) return sdkLoadPromise;

  sdkLoadPromise = new Promise((resolve, reject) => {
    const existing = [...document.querySelectorAll('script')].find((s) => s.src === PUTER_SDK_URL);
    if (existing && typeof globalThis.puter !== 'undefined') {
      resolve(globalThis.puter);
      return;
    }

    const timer = setTimeout(() => {
      sdkLoadPromise = null;
      reject(new Error('Could not reach Puter. Check your internet connection and try again.'));
    }, timeoutMs);

    const finish = () => {
      clearTimeout(timer);
      if (typeof globalThis.puter !== 'undefined') {
        resolve(globalThis.puter);
      } else {
        sdkLoadPromise = null;
        reject(new Error('Puter SDK loaded without initializing.'));
      }
    };

    const fail = () => {
      clearTimeout(timer);
      sdkLoadPromise = null;
      reject(new Error('Could not load Puter sign-in. Check your internet connection and try again.'));
    };

    if (existing) {
      existing.addEventListener('load', finish, { once: true });
      existing.addEventListener('error', fail, { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = PUTER_SDK_URL;
    script.async = true;
    script.addEventListener('load', finish, { once: true });
    script.addEventListener('error', fail, { once: true });
    document.head.append(script);
  });

  return sdkLoadPromise;
}

async function fetchProfilePicture(puterInstance) {
  try {
    return (await puterInstance?.auth?.getProfilePicture?.()) || null;
  } catch {
    return null;
  }
}

/**
 * Reactive optional Puter account manager for Sibcut Desktop.
 * Signing in or out updates `user`, `picture`, and `status` in-place
 * without reloading the page or touching local `.sibcut` Projects.
 */
export function createDesktopAccount({ bridge = getDesktopBridge(), ensureSdk = ensurePuterSdk } = {}) {
  const listeners = new Set();
  let signInPromise = null;

  const account = {
    user: null,
    picture: null,
    env: 'desktop',
    status: 'signed-out',

    get isSignedIn() {
      return Boolean(account.user);
    },

    onChange(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    async checkStatus() {
      try {
        const authBridge = bridge?.puterAuth;
        if (authBridge?.getStatus) {
          const info = await authBridge.getStatus();
          if (info?.signedIn && info.user) {
            account.user = info.user;
            account.picture = info.picture ?? null;
            account.status = 'signed-in';
            emit();
          }
          return account.user;
        }
        const P = globalThis.puter;
        if (!P?.auth?.isSignedIn?.()) return null;
        const user = await P.auth.getUser();
        const picture = await fetchProfilePicture(P);
        account.user = user || null;
        account.picture = picture;
        account.status = account.user ? 'signed-in' : 'signed-out';
        emit();
        return account.user;
      } catch {
        return null;
      }
    },

    async onSignIn() {
      if (account.user) return account.user;
      if (signInPromise) return signInPromise;

      signInPromise = (async () => {
        account.status = 'signing-in';
        emit();
        try {
          const authBridge = bridge?.puterAuth;
          let user = null;
          let picture = null;
          if (authBridge?.signIn) {
            const res = await authBridge.signIn();
            if (!res || res.canceled) {
              account.status = 'signed-out';
              emit();
              return null;
            }
            user = res.user || (globalThis.puter?.auth?.getUser ? await globalThis.puter.auth.getUser() : null);
            picture = res.picture ?? (await fetchProfilePicture(globalThis.puter));
          } else {
            const P = await ensureSdk();
            if (!P?.auth?.signIn) {
              throw new Error('Puter sign-in is unavailable.');
            }
            await P.auth.signIn();
            user = P.auth.getUser ? await P.auth.getUser() : null;
            picture = await fetchProfilePicture(P);
          }

          if (!user) {
            account.status = 'signed-out';
            emit();
            return null;
          }
          account.user = user;
          account.picture = picture;
          account.status = 'signed-in';
          emit();
          return account.user;
        } catch (err) {
          account.status = 'signed-out';
          emit();
          const msg = err?.message || '';
          const canceled = /cancel|closed|abort|dismiss/i.test(msg);
          if (!canceled && msg) {
            toast(msg, { kind: 'error' });
          }
          return null;
        } finally {
          signInPromise = null;
        }
      })();

      return signInPromise;
    },

    async onSignOut() {
      try {
        const authBridge = bridge?.puterAuth;
        if (authBridge?.signOut) {
          await authBridge.signOut();
        } else if (globalThis.puter?.auth?.signOut) {
          await globalThis.puter.auth.signOut();
        }
      } catch {
        /* best-effort sign out */
      }
      account.user = null;
      account.picture = null;
      account.status = 'signed-out';
      emit();
    },

    onSessionChange() {
      account.checkStatus();
    },
  };

  function emit() {
    for (const fn of [...listeners]) {
      try {
        fn(account);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  return account;
}

/**
 * Back up a local `.sibcut` Project as a Portable Bundle to the user's Puter cloud.
 * If the user is signed out, triggers the optional Puter sign-in flow first and
 * resumes cleanly once authenticated. Never modifies local `.sibcut` Projects.
 */
export async function backupProjectToPuter(library, projectId, { account, puter: puterArg, onProgress } = {}) {
  if (!account?.user) {
    const user = await account?.onSignIn?.();
    if (!user) return { ok: false, canceled: true };
  }

  const P = puterArg || globalThis.puter;
  if (!P?.fs?.write) {
    throw new Error('Puter cloud storage is unavailable.');
  }

  const { blob, fileName, missing } = await exportProjectBundle(library, projectId, { onProgress });
  const user = account?.user || (await P.auth?.getUser?.());
  const username = user?.username;
  if (!username) {
    throw new Error('Could not determine Puter account username.');
  }

  const targetPath = `/${username}/Documents/Sibcut Backups/${fileName}`;
  const item = await P.fs.write(targetPath, blob, {
    dedupeName: true,
    createMissingParents: true,
    overwrite: false,
  });
  return { ok: true, item, fileName, missing };
}
