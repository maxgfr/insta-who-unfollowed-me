import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import {
  getLegacySessionFilePath,
  getSessionDir,
  getSessionFilePath,
} from './session';

describe('session', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'iwum-session-'));
    process.env.INSTA_SESSION_DIR = tmpDir;
  });

  afterEach(async () => {
    delete process.env.INSTA_SESSION_DIR;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('stores sessions under the overridden directory', () => {
    expect(getSessionDir()).toBe(tmpDir);
  });

  it('derives a safe, per-account filename from an email', () => {
    const file = getSessionFilePath('Maxime.Golfier+test@Gmail.com');
    expect(path.dirname(file)).toBe(tmpDir);
    expect(path.basename(file)).toBe(
      'maxime_golfier_test_gmail_com-1e8c79719376.instagrapi.json',
    );
    expect(getSessionFilePath(' maxime.golfier+test@gmail.com ')).toBe(file);
  });

  it('never gives the same file to two emails', () => {
    const emails = ['a.b@example.org', 'a_b@example.org', 'é@@', '@@@'];
    expect(new Set(emails.map(getSessionFilePath)).size).toBe(emails.length);
  });

  it('knows the file names used up to 1.7.1', () => {
    expect(path.basename(getLegacySessionFilePath('A.b@Example.org'))).toBe(
      'a_b_example_org.instagrapi.json',
    );
    expect(path.basename(getLegacySessionFilePath('@@@'))).toBe(
      'default.instagrapi.json',
    );
  });

  it('falls back to a default filename when the email has no safe characters', () => {
    expect(path.basename(getSessionFilePath('@@@'))).toMatch(
      /^default-[0-9a-f]{12}\.instagrapi\.json$/,
    );
  });
});
