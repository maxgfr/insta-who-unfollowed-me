import { mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { runCommand, securePasswordPromptError } from './cli';
import { getUnfollowers } from './insta';

jest.mock('./insta', () => ({ getUnfollowers: jest.fn() }));

const getUnfollowersMock = getUnfollowers as jest.Mock;

describe('securePasswordPromptError', () => {
  it('returns null when a password prompt is not needed (even with no interactive input)', () => {
    expect(securePasswordPromptError(false, false)).toBeNull();
  });

  it('returns null when a password is needed and an interactive terminal is available', () => {
    expect(securePasswordPromptError(true, true)).toBeNull();
  });

  it('returns an error when a password would be prompted with no interactive terminal', () => {
    const message = securePasswordPromptError(true, false);
    expect(message).not.toBeNull();
    // The whole point: warn that the password would otherwise be shown in clear text.
    expect(message).toMatch(/clear text/i);
    // And point the user at the secure alternatives.
    expect(message).toMatch(/INSTA_PASSWORD|-p/);
  });
});

describe('runCommand', () => {
  const argv = process.argv;
  let stdout: jest.SpyInstance;
  let stderr: jest.SpyInstance;

  const run = (...args: string[]) => {
    process.argv = ['node', 'cli', ...args];
    return runCommand();
  };
  const printed = (spy: jest.SpyInstance) =>
    spy.mock.calls.map(([line]) => line).join('\n');

  beforeEach(() => {
    stdout = jest.spyOn(console, 'log').mockImplementation();
    stderr = jest.spyOn(console, 'error').mockImplementation();
    getUnfollowersMock.mockReset().mockResolvedValue({
      unfollowers: ['bob', 'alice'],
      stats: {
        followers: 1,
        following: 3,
        unfollowers: 2,
        mutual: 1,
        ratio: 1 / 3,
      },
    });
  });

  afterEach(() => {
    process.argv = argv;
    jest.restoreAllMocks();
  });

  it('accepts the deprecated --username option', async () => {
    await run('-u', 'me@example.com', '-p', 'made-up');
    expect(getUnfollowersMock).toHaveBeenCalledWith(
      'me@example.com',
      'made-up',
      expect.anything(),
    );
  });

  it('prints nothing but JSON on stdout, even when saving to a file', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'insta-cli-'));
    const file = path.join(dir, 'results.json');
    await run('-e', 'a', '-p', 'b', '-f', 'json', '-v', '-o', file);
    expect(JSON.parse(printed(stdout)).unfollowers).toEqual(['bob', 'alice']);
    expect(JSON.parse(readFileSync(file, 'utf-8')).unfollowers).toHaveLength(2);
    expect(printed(stderr)).toContain('Results saved');
    rmSync(dir, { recursive: true });
  });

  it.each([
    ['colors a terminal', [], true, true],
    ['keeps piped output plain', [], undefined, false],
    ['honors --no-color', ['--no-color'], true, false],
    ['honors --theme none', ['--theme', 'none'], true, false],
  ])('%s', async (_name, args, isTTY, colored) => {
    const { CI, NO_COLOR } = process.env;
    const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    delete process.env.CI;
    delete process.env.NO_COLOR;
    Object.defineProperty(process.stdout, 'isTTY', {
      value: isTTY,
      configurable: true,
    });
    try {
      await run('-e', 'a', '-p', 'b', ...args);
      expect(printed(stdout).includes('\x1b[')).toBe(colored);
    } finally {
      if (CI !== undefined) process.env.CI = CI;
      if (NO_COLOR !== undefined) process.env.NO_COLOR = NO_COLOR;
      if (original) Object.defineProperty(process.stdout, 'isTTY', original);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  });

  it.each(['0', '-5', 'abc', '1.5'])('refuses --limit %s', async (limit) => {
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
    await expect(run('-e', 'a', '-p', 'b', `--limit=${limit}`)).rejects.toThrow(
      'exit',
    );
    expect(getUnfollowersMock).not.toHaveBeenCalled();
  });
});
