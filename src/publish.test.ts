import { execFileSync, spawnSync } from 'child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const script = resolve('scripts/publish.sh');

describe('scripts/publish.sh', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
  const commit = (file: string, text: string) => {
    writeFileSync(join(dir, file), text);
    git('add', file);
    git('commit', '--quiet', '--message', file);
  };

  /** Runs the script with a registry that gives an answer, or none. */
  function publish(answer: string) {
    const curl =
      answer === 'timeout' ? 'printf 000\nexit 28' : `printf ${answer}`;
    const options = { mode: 0o755 };
    writeFileSync(join(dir, 'bin/curl'), `#!/bin/sh\n${curl}\n`, options);
    writeFileSync(
      join(dir, 'bin/npm'),
      '#!/bin/sh\necho "RAN npm $*"\n',
      options,
    );
    const { status, stdout } = spawnSync('bash', [script], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    return { status, published: stdout.includes('RAN npm publish'), stdout };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'publish-'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'gitconfig'), '');
    env = {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      HOME: dir,
      GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    git('init', '--quiet');
    commit('package.json', '{"name": "sample", "version": "1.3.0"}');
    git('tag', 'v1.3.0');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('publishes the tagged release that npm does not have', () => {
    expect(publish('404')).toMatchObject({ status: 0, published: true });
  });

  it('does nothing when npm has the version', () => {
    commit('other.txt', 'later');
    expect(publish('200')).toMatchObject({ status: 0, published: false });
  });

  it.each(['timeout', '500', '429', '403', '302'])(
    'stops when the registry answers %s',
    (answer) => {
      const result = publish(answer);
      expect(result).toMatchObject({ status: 1, published: false });
      expect(result.stdout).toContain('Cannot tell whether npm has');
    },
  );

  it('stops when the code is not the one of the tag', () => {
    writeFileSync(join(dir, 'package.json'), '{"name":"a","version":"1.3.0"}');
    expect(publish('404')).toMatchObject({ status: 1, published: false });
    git('checkout', '--quiet', 'package.json');

    commit('other.txt', 'unreleased');
    const result = publish('404');
    expect(result).toMatchObject({ status: 1, published: false });
    expect(result.stdout).toContain('Use "Run workflow" on the tag v1.3.0');

    git('tag', '--delete', 'v1.3.0');
    expect(publish('404')).toMatchObject({ status: 1, published: false });
  });

  it('is the only thing that publishes in the workflow', () => {
    const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
    expect(workflow).toContain('run: scripts/publish.sh\n');
    expect(workflow).not.toMatch(/npm (view|publish)/);
  });
});
