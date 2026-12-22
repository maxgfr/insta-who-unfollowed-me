/**
 * Location of the persisted Instagram login sessions.
 *
 * Reusing a previously authenticated session — instead of logging in from a
 * freshly generated device on every run — is the single most effective way to
 * avoid Instagram's `checkpoint_required` challenges. instagrapi writes the
 * session (and its device identity) one file per account under the user's home
 * directory, never inside a repo, so auth cookies can't be committed by accident.
 */
import { createHash } from 'crypto';
import os from 'os';
import path from 'path';

const SESSION_DIR_NAME = '.insta-who-unfollowed-me';

/**
 * Directory holding the session files (default: `~/.insta-who-unfollowed-me`).
 *
 * `INSTA_SESSION_DIR` overrides the location — primarily so tests can point at a
 * throwaway temp directory instead of the real home folder.
 */
export function getSessionDir(): string {
  return (
    process.env.INSTA_SESSION_DIR || path.join(os.homedir(), SESSION_DIR_NAME)
  );
}

/** The email as Instagram compares it: neither case nor outer spaces matter. */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A readable, filesystem-safe form of the email. Several emails can share it. */
function safeName(email: string): string {
  const safe = normalizeEmail(email)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return safe || 'default';
}

/**
 * Resolve the instagrapi settings file for an account: a readable name, then a
 * hash of the email so that `a.b@…` and `a_b@…` never share a session (e.g.
 * `maxime_gmail_com-1f0c5a9e2b7d.instagrapi.json`).
 */
export function getSessionFilePath(email: string): string {
  const hash = createHash('sha256').update(normalizeEmail(email)).digest('hex');
  return path.join(
    getSessionDir(),
    `${safeName(email)}-${hash.slice(0, 12)}.instagrapi.json`,
  );
}

/**
 * The file used up to version 1.7.1, without the hash. It can hold the session
 * of another account, so its owner must be checked before it is used.
 */
export function getLegacySessionFilePath(email: string): string {
  return path.join(getSessionDir(), `${safeName(email)}.instagrapi.json`);
}
