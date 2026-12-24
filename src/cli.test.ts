import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import prompts from 'prompts';
import { runCommand, securePasswordPromptError } from './cli';
import { getUnfollowers } from './insta';

jest.mock('./insta', () => ({ getUnfollowers: jest.fn() }));
jest.mock('prompts', () => jest.fn());

const getUnfollowersMock = getUnfollowers as jest.Mock;
const promptsMock = prompts as unknown as jest.Mock;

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

  const stopOnExit = () =>
    jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });

  describe('in a terminal', () => {
    const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const { INSTA_EMAIL, INSTA_PASSWORD } = process.env;

    beforeEach(() => {
      delete process.env.INSTA_EMAIL;
      delete process.env.INSTA_PASSWORD;
      promptsMock.mockReset();
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
    });
    afterEach(() => {
      if (INSTA_EMAIL !== undefined) process.env.INSTA_EMAIL = INSTA_EMAIL;
      if (INSTA_PASSWORD !== undefined)
        process.env.INSTA_PASSWORD = INSTA_PASSWORD;
      if (original) Object.defineProperty(process.stdin, 'isTTY', original);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    });

    it.each([
      ['both', [], ['email', 'password']],
      ['the password', ['-e', 'me@example.com'], ['password']],
      ['the email', ['-p', 'made-up'], ['email']],
    ])('asks only for what is missing: %s', async (_name, args, asked) => {
      promptsMock.mockResolvedValue({
        email: 'me@example.com',
        password: 'made-up',
      });
      await run(...args);
      const names = promptsMock.mock.calls.flatMap(([list]) =>
        list.map(({ name }: { name: string }) => name),
      );
      expect(names).toEqual(asked);
      expect(getUnfollowersMock).toHaveBeenCalledWith(
        'me@example.com',
        'made-up',
        expect.anything(),
      );
    });

    it.each([
      ['Ctrl+C', {}],
      ['an empty code', { code: ' ' }],
    ])('gives up a login on %s at the code prompt', async (_name, answer) => {
      stopOnExit();
      promptsMock.mockResolvedValue(answer);
      let code: string | undefined;
      getUnfollowersMock.mockImplementation(async (_email, _password, opts) => {
        // An empty code would keep the login asking again for minutes
        code = await opts.onPrompt('Instagram sent a code.');
      });
      await expect(run('-e', 'a', '-p', 'b')).rejects.toThrow('exit 1');
      expect(code).toBeUndefined();
      expect(getUnfollowersMock).toHaveBeenCalledTimes(1);
      expect(printed(stderr)).toContain('No verification code was provided.');
    });
  });

  it('does not present a partial check as a full one', async () => {
    getUnfollowersMock.mockResolvedValue({
      unfollowers: [],
      partial: true,
      stats: {
        followers: 2,
        following: 1,
        unfollowers: 0,
        mutual: 1,
        ratio: null,
      },
    });
    await run('-e', 'a', '-p', 'b', '-l', '1', '-s');
    expect(printed(stdout)).not.toContain('Everyone');
    expect(printed(stdout)).toContain('among the first 1 accounts you follow');
    expect(printed(stdout)).toContain('unknown with --limit');

    stdout.mockClear();
    await run('-e', 'a', '-p', 'b', '-l', '1', '-f', 'json');
    expect(JSON.parse(printed(stdout))).toMatchObject({
      partial: true,
      stats: { ratio: null },
    });

    stdout.mockClear();
    await run('-e', 'a', '-p', 'b', '-l', '1', '-f', 'csv', '-s');
    expect(printed(stdout)).toMatch(/^ratio,$/m);
    expect(printed(stderr)).toContain('Partial results');
  });

  it('adds the statistics to a CSV only with --stats', async () => {
    const users = 'username,type\nbob,unfollower\nalice,unfollower';
    await run('-e', 'a', '-p', 'b', '-f', 'csv');
    expect(printed(stdout)).toBe(users);
    stdout.mockClear();
    await run('-e', 'a', '-p', 'b', '-f', 'csv', '-s');
    expect(printed(stdout)).toBe(
      `${users}\n\nstatistic,value\nfollowers,1\nfollowing,3\n` +
        `unfollowers,2\nmutual,1\nratio,${1 / 3}`,
    );
  });

  describe('--output', () => {
    let dir: string;
    let file: string;
    const save = (...args: string[]) =>
      run('-e', 'a', '-p', 'b', '-o', file, ...args);
    const saved = () => readFileSync(file, 'utf-8');

    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'insta-cli-'));
      file = path.join(dir, 'results');
      stopOnExit();
    });
    afterEach(() => rmSync(dir, { recursive: true }));

    it.each([
      ['text', 'my notes'],
      ['other JSON', '{"unfollowers": 3}'],
      ['a CSV of the user', 'username,type\nbob,friend\n'],
      ['notes under an export', 'username,type\nbob,unfollower\n\nmy notes'],
      [
        'notes under the statistics',
        'username,type\nbob,unfollower\n\nstatistic,value\nratio,0.5\nmy notes',
      ],
      [
        'notes in a JSON export',
        '{"unfollowers": ["bob"], "stats": {"followers": 1}, "notes": "mine"}',
      ],
    ])('refuses to replace %s, before any request', async (_name, content) => {
      writeFileSync(file, content);
      await expect(save()).rejects.toThrow('exit 1');
      expect(printed(stderr)).toContain('--force');
      expect(getUnfollowersMock).not.toHaveBeenCalled();
      expect(saved()).toBe(content);

      await save('--force');
      expect(JSON.parse(saved()).unfollowers).toHaveLength(2);
    });

    it('replaces its own exports and an empty file', async () => {
      writeFileSync(file, '');
      for (const args of [
        ['-f', 'csv'],
        ['-f', 'csv', '-s'],
        ['-f', 'json'],
        ['-f', 'text'],
        ['-f', 'csv'],
      ]) {
        await save(...args);
      }
      expect(saved()).toBe('username,type\nbob,unfollower\nalice,unfollower');
      expect(readdirSync(dir)).toEqual(['results']);
    });

    it('refuses a folder, and a file in a folder that does not exist', async () => {
      mkdirSync(file);
      await expect(save()).rejects.toThrow('exit 1');
      file = path.join(dir, 'missing', 'results');
      await expect(save()).rejects.toThrow('exit 1');
      expect(printed(stderr)).toContain('does not exist');
      expect(getUnfollowersMock).not.toHaveBeenCalled();
    });

    it('keeps a file that appeared during the check', async () => {
      getUnfollowersMock.mockImplementation(async () => {
        writeFileSync(file, 'my notes');
        return { unfollowers: [], stats: { ratio: 0 } };
      });
      await expect(save('-f', 'json')).rejects.toThrow('exit 1');
      expect(saved()).toBe('my notes');
      expect(printed(stderr)).toContain('Results not saved');
    });

    it('writes through a link', async () => {
      const link = path.join(dir, 'link');
      writeFileSync(file, '');
      symlinkSync(file, link);
      await run('-e', 'a', '-p', 'b', '-o', link);
      expect(JSON.parse(saved()).unfollowers).toHaveLength(2);
    });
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
