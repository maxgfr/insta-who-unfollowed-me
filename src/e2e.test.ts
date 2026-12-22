/**
 * Runs the real command, and the real Python helper, against a local server that
 * plays Instagram: a proxy sends it everything meant for i.instagram.com. Its
 * certificate is self-signed, so only the runs told to trust it can reach it.
 * instagrapi is replaced with a small module, and HOME with a temporary folder.
 */
import { execFileSync, spawn } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import http from 'http';
import https from 'https';
import net, { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { Duplex } from 'stream';

jest.setTimeout(60_000);

const SESSION = '123456789%3AabcdefghijklmnopQRST%3A5%3Axyz';
const CLI = ['-r', '@swc-node/register', resolve('src/index.ts')];

const INSTAGRAPI = `
import base64, json, os

class LoginRequired(Exception): pass
class TwoFactorRequired(Exception): pass
class ClientConnectionError(Exception): pass

class Session:
    verify = False

class Account:
    phone_number = None
    def __init__(self, username, email):
        self.username, self.email = username, email

# The accounts of this Instagram, by id
ACCOUNTS = {
    "1": Account("ab.one", "a.b@example.org"),
    "2": Account("ab_two", "a_b@example.org"),
}
MODE = os.environ.get("STUB_MODE", "")

class Client:
    username = None

    def __init__(self):
        self.private, self.public = Session(), Session()
        self.settings = {}

    @property
    def user_id(self):
        return self.settings.get("user_id")

    @property
    def authorization(self):
        data = json.dumps({"ds_user_id": self.user_id, "sessionid": "made-up"})
        return "Bearer IGT:2:" + base64.b64encode(data.encode()).decode()

    def load_settings(self, path):
        with open(path) as file:
            self.settings = json.load(file)
        self.private.verify = self.public.verify = False

    def dump_settings(self, path):
        with open(path, "w") as file:
            json.dump(self.settings, file)

    def get_settings(self):
        return {"uuids": dict.fromkeys(
            ["phone_id", "uuid", "advertising_id", "android_device_id"], "stub"
        ), "device_settings": {}, "mid": "", "locale": "", "timezone_offset": 0}

    def account_info(self):
        if MODE == "offline":
            raise ClientConnectionError("Instagram is unreachable")
        if MODE == "expired":
            raise LoginRequired("login_required")
        return ACCOUNTS[self.user_id]

    def login(self, username, password, verification_code=""):
        assert self.private.verify and self.public.verify, "unverified login"
        self.username = username
        if self.user_id and MODE != "expired":
            return True
        self.settings.setdefault("device", "new")
        if MODE == "2fa" and not verification_code:
            raise TwoFactorRequired("2FA is required")
        self.settings["user_id"] = next(
            id for id, account in ACCOUNTS.items() if account.email == username
        )
        return True
`;

/** Runs a command in a terminal, and answers "654321" when it asks for a code. */
const IN_TERMINAL = `
import os, pty, sys
output, *command = sys.argv[1:]
pid, terminal = pty.fork()
if pid == 0:
    file = os.open(output, os.O_WRONLY | os.O_CREAT, 0o600)
    os.dup2(file, 1)
    os.execv(command[0], command)
seen, answered = b"", False
while True:
    try:
        data = os.read(terminal, 4096)
    except OSError:
        data = b""
    if not data:
        break
    seen += data
    if not answered and b"Enter the code:" in seen:
        answered = True
        os.write(terminal, b"654321\\r")
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

describe('insta-who-unfollowed-me', () => {
  let dir: string;
  let sessions: string;
  let env: NodeJS.ProcessEnv;
  let instagram: https.Server;
  let proxy: http.Server;
  let requests: { path: string; authorization?: string }[];
  let lists: Record<'followers' | 'following', object[][]>;
  let challenged: boolean;
  const sockets = new Set<Duplex>();

  /** Runs a program without a terminal. It is stopped after 40 seconds. */
  function run(
    command: string,
    args: string[],
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((done) => {
      const child = spawn(command, args, {
        env: { ...env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true, // out of the terminal of the tests, so no /dev/tty
      });
      const timer = setTimeout(
        () => process.kill(-(child.pid as number), 'SIGKILL'),
        40_000,
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (status) => {
        clearTimeout(timer);
        done({ status, stdout, stderr });
      });
    });
  }
  const cli = (args: string[], extraEnv?: NodeJS.ProcessEnv) =>
    run(process.execPath, [...CLI, ...args], extraEnv);
  const trusted = () => ({ NODE_EXTRA_CA_CERTS: join(dir, 'cert.pem') });
  const login = (email: string) => ({
    ...trusted(),
    INSTA_EMAIL: email,
    INSTA_PASSWORD: 'made-up',
    INSTA_PYTHON: join(dir, 'python'),
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'insta-e2e-'));
    sessions = join(dir, 'home', '.insta-who-unfollowed-me');
    mkdirSync(sessions, { recursive: true });
    mkdirSync(join(dir, 'modules'));
    writeFileSync(join(dir, 'modules', 'instagrapi.py'), INSTAGRAPI);
    writeFileSync(join(dir, 'terminal.py'), IN_TERMINAL);
    writeFileSync(
      join(dir, 'python'),
      '#!/bin/sh\nexport PYTHONDONTWRITEBYTECODE=1\n' +
        `PYTHONPATH="${join(dir, 'modules')}" exec python3 "$@"\n`,
      { mode: 0o755 },
    );
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
        ...['-subj', '/CN=i.instagram.com'],
        ...['-addext', 'subjectAltName=DNS:i.instagram.com'],
        ...['-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
      ],
      { stdio: 'ignore' },
    );

    requests = [];
    challenged = false;
    lists = {
      followers: [[{ pk: 1, username: 'a' }]],
      following: [
        [
          { pk: 1, username: 'a' },
          { pk: 9, username: 'x' },
        ],
      ],
    };
    instagram = https
      .createServer(
        {
          key: readFileSync(join(dir, 'key.pem')),
          cert: readFileSync(join(dir, 'cert.pem')),
        },
        (request, response) => {
          const url = new URL(request.url as string, 'https://i.instagram.com');
          const { authorization } = request.headers;
          requests.push({ path: url.pathname, authorization });
          const pages = url.pathname.endsWith('/followers/')
            ? lists.followers
            : lists.following;
          const page = Number(url.searchParams.get('max_id') ?? 0);
          response.setHeader('content-type', 'application/json');
          if (url.pathname.includes('/challenge/')) {
            response.end('{"status":"ok","step_name":"verify_email"}');
            return;
          }
          if (challenged) {
            const api_path = '/challenge/1/abc/';
            const challenge = { url: 'https://example.org/verify', api_path };
            response.statusCode = 400;
            response.end(
              JSON.stringify({ message: 'challenge_required', challenge }),
            );
            return;
          }
          response.end(
            JSON.stringify({
              status: 'ok',
              users: pages[page],
              next_max_id: page + 1 < pages.length ? page + 1 : undefined,
            }),
          );
        },
      )
      .listen(0, '127.0.0.1');
    await new Promise((ready) => instagram.once('listening', ready));
    const { port } = instagram.address() as AddressInfo;
    proxy = http
      .createServer()
      .on('connect', (_request, client, head) => {
        const server = net.connect(port, '127.0.0.1', () => {
          client.write('HTTP/1.1 200 OK\r\n\r\n');
          server.write(head);
          server.pipe(client).pipe(server);
        });
        sockets.add(server).add(client);
        server.on('error', () => client.destroy());
        client.on('error', () => server.destroy());
      })
      .listen(0, '127.0.0.1');
    await new Promise((ready) => proxy.once('listening', ready));

    env = {
      PATH: process.env.PATH,
      HOME: join(dir, 'home'),
      TMPDIR: dir,
      HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    };
  });

  afterEach(async () => {
    // A connection kept open would hold the servers
    sockets.forEach((socket) => socket.destroy());
    sockets.clear();
    await Promise.all(
      [instagram, proxy].map((server) => new Promise((r) => server.close(r))),
    );
    rmSync(dir, { recursive: true, force: true });
  });

  describe('certificates', () => {
    it.each([
      ['by default', {}],
      ['even when Node is told not to', { NODE_TLS_REJECT_UNAUTHORIZED: '0' }],
    ])('sends no session to an impostor, %s', async (_name, extraEnv) => {
      const result = await cli(['-f', 'json'], {
        INSTA_SESSIONID: SESSION,
        ...extraEnv,
      });
      expect(requests).toEqual([]);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('NODE_EXTRA_CA_CERTS');
    });

    it('is as strict after a login with a password', async () => {
      const result = await cli([], {
        ...login('a.b@example.org'),
        NODE_EXTRA_CA_CERTS: undefined,
      });
      expect(result.stderr).toContain('Logged in as a.b@example.org');
      expect(requests).toEqual([]);
      expect(result.status).toBe(1);
    });

    it('reaches a server whose certificate is trusted', async () => {
      const result = await cli(['-f', 'json'], {
        INSTA_SESSIONID: SESSION,
        ...trusted(),
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).unfollowers).toEqual(['x']);
      expect(requests).toHaveLength(2);
      expect(requests[0].authorization).toContain('Bearer IGT:2:');
    });
  });

  describe('sessions', () => {
    const saved = () =>
      readdirSync(sessions)
        .sort()
        .map((name) => ({
          name,
          ...JSON.parse(readFileSync(join(sessions, name), 'utf-8')),
        }));
    const legacy = 'a_b_example_org.instagrapi.json';
    const writeLegacy = (settings: object) =>
      writeFileSync(join(sessions, legacy), JSON.stringify(settings));

    it('keeps one session per account', async () => {
      expect((await cli([], login('a.b@example.org'))).status).toBe(0);
      expect((await cli([], login('a_b@example.org'))).status).toBe(0);
      const files = saved();
      expect(files.map(({ user_id }) => user_id).sort()).toEqual(['1', '2']);
      for (const { name } of files) {
        expect(name).toMatch(/^a_b_example_org-[0-9a-f]{12}\./);
        expect(statSync(join(sessions, name)).mode & 0o777).toBe(0o600);
      }
    });

    it.each([
      ['reuses the session of the same account', 'a.b@example.org', '', 'old'],
      ['leaves the session of another account', 'a_b@example.org', '', 'new'],
      ['renews an expired session', 'a_b@example.org', 'expired', 'old'],
    ])('%s, saved by 1.7.1', async (_name, email, mode, device) => {
      writeLegacy({ user_id: '1', device: 'old' });
      const result = await cli([], { ...login(email), STUB_MODE: mode });
      expect(result.status).toBe(0);
      const [own, old] = saved();
      expect(own).toMatchObject({
        user_id: email.startsWith('a.b') ? '1' : '2',
        device,
      });
      expect(old).toEqual({ name: legacy, user_id: '1', device: 'old' });
    });

    it('decides nothing about an old session it cannot check', async () => {
      writeLegacy({ user_id: '1', device: 'old' });
      const result = await cli([], {
        ...login('a.b@example.org'),
        STUB_MODE: 'offline',
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Instagram is unreachable');
      expect(saved()).toEqual([{ name: legacy, user_id: '1', device: 'old' }]);
    });
  });

  describe('questions', () => {
    it('masks a verification code and keeps it out of the results', async () => {
      const file = join(dir, 'result.json');
      const result = await run(
        'python3',
        [
          ...[join(dir, 'terminal.py'), file],
          ...[process.execPath, ...CLI, '-f', 'json'],
        ],
        { ...login('a.b@example.org'), STUB_MODE: '2fa' },
      );
      expect(result.stdout).toContain('Enter the code');
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('654321');
      expect(JSON.parse(readFileSync(file, 'utf-8')).unfollowers).toEqual([
        'x',
      ]);
    });

    it('stops when nobody can enter the code of the login', async () => {
      const result = await cli([], {
        ...login('a.b@example.org'),
        STUB_MODE: '2fa',
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('no interactive terminal');
      // The next attempt has to come from the same device
      expect(readdirSync(sessions)).toHaveLength(1);
      expect(requests).toEqual([]);
    });

    it('stops when nobody can enter the code of a later challenge', async () => {
      challenged = true;
      const result = await cli([], { INSTA_SESSIONID: SESSION, ...trusted() });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('no interactive terminal');
      expect(result.stderr).toContain('https://example.org/verify');
      expect(result.stdout).toBe('');
    });

    it('stops when nobody can enter the email', async () => {
      const result = await cli([], { INSTA_PASSWORD: 'made-up' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('INSTA_EMAIL');
      expect(result.stdout).toBe('');
    });
  });

  it('keeps the setup of Python out of the results', async () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // Creates the environment, installs instagrapi or runs the helper
    writeFileSync(
      join(bin, 'python3'),
      `#!/bin/sh
case "$2" in
  venv) mkdir -p "$3/bin" && cp "$0" "$3/bin/python"; echo "creating $3" ;;
  pip) echo "Collecting instagrapi" ;;
  *) PATH="$REAL_PATH" exec "${join(dir, 'python')}" "$@" ;;
esac
`,
      { mode: 0o755 },
    );
    const result = await cli(['-v', '-f', 'json'], {
      ...login('a.b@example.org'),
      INSTA_PYTHON: undefined,
      PATH: `${bin}:${process.env.PATH}`,
      REAL_PATH: process.env.PATH,
    });
    expect(result.status).toBe(0);
    expect(existsSync(join(sessions, 'python', 'bin', 'python'))).toBe(true);
    expect(JSON.parse(result.stdout).unfollowers).toEqual(['x']);
    expect(result.stderr).toContain('Collecting instagrapi');
  });
});
