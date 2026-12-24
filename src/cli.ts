import prompts from 'prompts';
import { Command, InvalidArgumentError } from 'commander';
import { getUnfollowers } from './insta';
import {
  UnfollowerResult,
  InstagramError,
  InstagramErrorType,
  CliOptions,
  SortOption,
} from './types';
import { config } from './config';
import { initColors, color } from './utils/colors';
import { spinner } from './utils/spinner';
import packageJson from '../package.json';
import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { openSync } from 'fs';
import { ReadStream } from 'tty';

interface PromptResult {
  email: string;
  password: string;
}

/** An interactive TTY input stream plus a cleanup function to release it. */
interface InteractiveInput {
  stream: NodeJS.ReadStream;
  close: () => void;
}

const questions: Array<prompts.PromptObject> = [
  {
    type: 'text',
    name: 'email',
    message: 'email:',
  },
  {
    type: 'password',
    name: 'password',
    message: 'password:',
  },
];

/**
 * Obtain a TTY input stream suitable for masked prompts.
 *
 * Uses `process.stdin` when it's already a TTY. Otherwise — e.g. when the tool is
 * launched through a script runner that pipes stdin — it opens the controlling
 * terminal (`/dev/tty`) directly so input can still be masked. Without a real
 * terminal (CI, piped input, or platforms without `/dev/tty`) it returns `null`,
 * and the caller must avoid prompting for secrets.
 */
function getInteractiveInput(): InteractiveInput | null {
  if (process.stdin.isTTY) {
    return { stream: process.stdin, close: () => undefined };
  }
  try {
    const fd = openSync('/dev/tty', 'r');
    const stream = new ReadStream(fd);
    if (!stream.isTTY) {
      stream.destroy();
      return null;
    }
    return { stream, close: () => stream.destroy() };
  } catch {
    return null;
  }
}

/**
 * Where to show the prompts: stderr, as stdout can be a file with the results,
 * unless only stdout is still the terminal.
 */
function promptOutput(): NodeJS.WriteStream {
  return !process.stderr.isTTY && process.stdout.isTTY
    ? process.stdout
    : process.stderr;
}

/** Asks for the credentials that were not given, and only those. */
async function promptUser(
  stdin: NodeJS.ReadStream,
  known: PromptResult,
): Promise<Partial<PromptResult>> {
  const { email, password } = await prompts(
    questions
      .filter(({ name }) => !known[name as keyof PromptResult])
      .map((q) => ({ ...q, stdin, stdout: promptOutput() })),
  );
  return { email, password };
}

/**
 * Interactive code prompt: shown when Instagram asks for a verification or 2FA
 * code (during the instagrapi login, or a challenge mid-fetch). Reads from the
 * controlling terminal so it works even when stdin is piped. The code is masked:
 * it opens the account as much as the password does.
 *
 * @returns The trimmed code, never empty.
 * @throws {InstagramError} CHALLENGE_REQUIRED when there is no terminal to ask
 * in, or when the user gives no code (Ctrl+C included): sent on empty, it would
 * keep the login waiting and asking again for minutes.
 */
async function promptCode(message: string): Promise<string> {
  const input = getInteractiveInput();
  if (!input) {
    throw new InstagramError(
      `${message} There is no interactive terminal to enter it in. Run the tool ` +
        'once in a terminal: the session is then saved for the next runs. Or log ' +
        'in with INSTA_SESSIONID, which needs no code.',
      InstagramErrorType.CHALLENGE_REQUIRED,
    );
  }
  console.error(`${color.yellow('🔐')} ${message}`);
  try {
    const { code } = await prompts({
      type: 'password',
      name: 'code',
      message: 'Enter the code:',
      stdin: input.stream,
      stdout: promptOutput(),
    });
    const answer = (code || '').toString().trim();
    if (!answer) {
      throw new InstagramError(
        'No verification code was provided.',
        InstagramErrorType.CHALLENGE_REQUIRED,
      );
    }
    return answer;
  } finally {
    input.close();
  }
}

function getCredentials(options: CliOptions): {
  email: string;
  password: string;
  sessionId: string;
} {
  // Priority: CLI args > Environment variables > Interactive prompt
  const email =
    options.email || options.username || process.env.INSTA_EMAIL || '';
  const password = options.password || process.env.INSTA_PASSWORD || '';
  const sessionId = options.sessionid || process.env.INSTA_SESSIONID || '';

  return { email, password, sessionId };
}

function sortUnfollowers(
  unfollowers: string[],
  sortOption?: SortOption,
): string[] {
  if (!sortOption) return unfollowers;

  switch (sortOption) {
    case SortOption.USERNAME:
      return [...unfollowers].sort((a, b) => a.localeCompare(b));
    case SortOption.USERNAME_DESC:
      return [...unfollowers].sort((a, b) => b.localeCompare(a));
    case SortOption.RANDOM:
      return [...unfollowers].sort(() => Math.random() - 0.5);
    default:
      return unfollowers;
  }
}

const CSV_HEADER = 'username,type';

/** The unfollowers, then with `stats` a second table after an empty line. */
function convertToCSV(result: UnfollowerResult, stats = false): string {
  const lines = [
    CSV_HEADER,
    ...result.unfollowers.map((username) => `${username},unfollower`),
  ];
  if (stats) {
    lines.push('', 'statistic,value');
    for (const [name, value] of Object.entries(result.stats)) {
      lines.push(`${name},${value ?? ''}`);
    }
  }
  return lines.join('\n');
}

/** Whether a file holds a JSON or CSV export of this tool, and nothing else. */
function isExport(content: string): boolean {
  const [header, ...rows] = content.trimEnd().split(/\r?\n/);
  if (header === CSV_HEADER) {
    const end = rows.indexOf('');
    const users = end === -1 ? rows : rows.slice(0, end);
    return (
      users.every((row) => /^[^,]+,unfollower$/.test(row)) &&
      (end === -1 ||
        (rows[end + 1] === 'statistic,value' &&
          rows.slice(end + 2).every((row) => /^[a-z]+,[^\s,]*$/i.test(row))))
    );
  }
  try {
    const data = JSON.parse(content);
    return (
      Array.isArray(data.unfollowers) &&
      'followers' in data.stats &&
      Object.keys(data).every((key) =>
        ['unfollowers', 'partial', 'stats'].includes(key),
      )
    );
  } catch {
    return false;
  }
}

/**
 * Checks that the results can go to a file without losing what it holds.
 *
 * @returns An error message, or `null` when the file can be written.
 */
async function outputFileError(
  file: string,
  force = false,
): Promise<string | null> {
  try {
    const stats = await fs.stat(file);
    if (stats.isDirectory()) return `${file} is a folder.`;
    if (force || !stats.isFile() || stats.size === 0) return null;
    if (isExport(await fs.readFile(file, 'utf-8'))) return null;
    return (
      `${file} already exists and is not an earlier export of this tool. ` +
      `Choose another file, or add --force to replace it.`
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return `Cannot use ${file}: ${(error as Error).message}`;
    }
    const folder = path.dirname(file);
    return await fs.access(folder).then(
      () => null,
      () => `Cannot use ${file}: the folder ${folder} does not exist.`,
    );
  }
}

/** Writes the results. A failure leaves the previous export as it was. */
async function saveOutput(content: string, options: CliOptions): Promise<void> {
  const file = options.output as string;
  // Fetching takes minutes: the file may have been created or changed since
  const refused = await outputFileError(file, options.force);
  if (refused) throw new Error(refused);

  const target = await fs.realpath(file).catch(() => file);
  const previous = await fs.stat(target).catch(() => null);
  if (previous && !previous.isFile()) {
    await fs.writeFile(target, content, 'utf-8'); // e.g. /dev/stderr, a pipe
    return;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, content, {
      encoding: 'utf-8',
      flag: 'wx',
      mode: previous?.mode,
    });
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

async function outputResults(
  result: UnfollowerResult,
  options: CliOptions,
): Promise<void> {
  const format = options.format || 'text';

  // Sort results if sort option is provided
  const sortedUnfollowers = sortUnfollowers(
    result.unfollowers,
    options.sort as SortOption | undefined,
  );
  const sortedResult = { ...result, unfollowers: sortedUnfollowers };
  const scope = `first ${result.stats.following} accounts you follow`;

  if (result.partial && format !== 'text') {
    console.error(
      `${color.yellow('⚠️')} Partial results: only the ${scope} were checked (--limit).`,
    );
  }

  if (format === 'json') {
    const output = JSON.stringify(sortedResult, null, 2);
    console.log(output);

    if (options.output) {
      await saveOutput(output, options);
      // On stderr, as the output on stdout is made to be piped
      console.error(`\n${color.green('✓')} Results saved to ${options.output}`);
    }
  } else if (format === 'csv') {
    const csvOutput = convertToCSV(sortedResult, options.stats);
    console.log(csvOutput);

    if (options.output) {
      await saveOutput(csvOutput, options);
      // On stderr, as the output on stdout is made to be piped
      console.error(`\n${color.green('✓')} Results saved to ${options.output}`);
    }
  } else {
    // Text format
    console.log('\n' + '='.repeat(50));
    console.log(`${color.cyan('📋 Unfollowers List')}`);
    console.log('='.repeat(50));

    if (sortedResult.unfollowers.length === 0) {
      console.log(
        result.partial
          ? `\n${color.green('✅')} No unfollowers found among the ${scope}.`
          : `\n${color.green('✅')} No unfollowers found! Everyone follows you back.`,
      );
    } else {
      console.log(
        `\nFound ${color.yellow(sortedResult.unfollowers.length.toString())} user(s) who don't follow you back${result.partial ? `, among the ${scope}` : ''}:\n`,
      );
      sortedResult.unfollowers.forEach((username: string, index: number) => {
        console.log(
          `  ${color.dim((index + 1).toString() + '.')} @${color.bright(username)}`,
        );
      });
    }

    if (options.stats) {
      console.log('\n' + '-'.repeat(50));
      console.log(`${color.cyan('📊 Statistics')}`);
      console.log('-'.repeat(50));
      console.log(
        `  Followers:      ${color.bright(sortedResult.stats.followers.toString())}`,
      );
      console.log(
        `  Following:      ${color.bright(sortedResult.stats.following.toString())}${
          result.partial ? ' checked, you follow more (--limit)' : ''
        }`,
      );
      console.log(
        `  Unfollowers:     ${color.yellow(sortedResult.stats.unfollowers.toString())}`,
      );
      console.log(
        `  Mutual:          ${color.green(sortedResult.stats.mutual.toString())}`,
      );
      console.log(
        `  Follow Ratio:    ${color.blue(
          sortedResult.stats.ratio?.toFixed(2) ?? 'unknown with --limit',
        )}`,
      );
    }

    if (options.output) {
      await saveOutput(JSON.stringify(sortedResult, null, 2), options);
      console.log(`\n${color.green('✓')} Results saved to ${options.output}`);
    }
  }
}

/**
 * Decide whether it's safe to prompt for the password interactively.
 *
 * `prompts` can only mask input — and suppress the terminal's own echo — on a TTY
 * (it calls `setRawMode` guarded by `isTTY`). Without one, the password is echoed
 * in CLEAR TEXT. When a password prompt is needed but no interactive terminal is
 * available (not even `/dev/tty`), we refuse and explain the secure alternatives.
 *
 * @returns An error message to display (and abort on), or `null` when it's safe.
 */
export function securePasswordPromptError(
  needsPasswordPrompt: boolean,
  hasInteractiveInput: boolean,
): string | null {
  if (!needsPasswordPrompt || hasInteractiveInput) {
    return null;
  }
  return [
    'Cannot read your password securely: no interactive terminal is available',
    '(stdin is not a TTY and /dev/tty could not be opened), so it would be',
    'displayed in clear text. Provide credentials via the INSTA_EMAIL /',
    'INSTA_PASSWORD environment variables or the -e / -p flags, or run the tool',
    'directly in a real terminal.',
  ].join('\n   ');
}

async function processUserInformations(options: CliOptions) {
  // Initialize colors based on options
  initColors(
    options.color === false || options.theme === 'none' ? false : undefined,
  );
  // --verbose prints diagnostics (and instagrapi's logs) as it goes: an animated
  // line would garble them, so progress falls back to one line per step.
  spinner.setAnimated(!options.verbose);

  // Before the login, as fetching the lists takes minutes
  const refused =
    options.output && (await outputFileError(options.output, options.force));
  if (refused) {
    console.error(`${color.red('❌')} ${refused}`);
    process.exit(1);
  }

  const { email, password, sessionId } = getCredentials(options);

  // Prompt for missing credentials (a browser session replaces them entirely)
  let finalEmail = email;
  let finalPassword = password;

  if (!sessionId && (!finalEmail || !finalPassword)) {
    const input = getInteractiveInput();

    // Never echo a password in clear text: refuse to prompt when masking is
    // impossible (no interactive terminal) and point at the secure alternatives.
    const insecureError = securePasswordPromptError(
      !finalPassword,
      input !== null,
    );
    if (insecureError || !input) {
      input?.close();
      console.error(
        `${color.red('❌')} ${
          insecureError ??
          'Cannot ask for your email: no interactive terminal is available. ' +
            'Provide it with INSTA_EMAIL or -e.'
        }`,
      );
      process.exit(1);
    }

    try {
      const prompted = await promptUser(input.stream, {
        email,
        password,
      });
      if (!finalEmail) finalEmail = prompted.email || '';
      if (!finalPassword) finalPassword = prompted.password || '';
    } finally {
      input.close();
    }
  }

  if (!sessionId && (!finalEmail || !finalPassword)) {
    console.error(
      `${color.red('❌')} Missing credentials. Please provide email and password, or a sessionid.`,
    );
    process.exit(1);
  }

  if (options.verbose) {
    console.error(
      `${color.blue('🔍')} Checking unfollowers for: ${color.bright(
        sessionId ? 'browser session (sessionid)' : finalEmail,
      )}`,
    );
  }

  let result: UnfollowerResult | null = null;
  let retryCount = 0;

  while (retryCount < config.maxRetries) {
    try {
      result = await getUnfollowers(finalEmail, finalPassword, {
        limit: options.limit,
        onChallenge: () =>
          promptCode(
            'Instagram sent a verification code (check your email or SMS).',
          ),
        onPrompt: promptCode,
        verbose: options.verbose,
        sessionId: sessionId || undefined,
      });
      break;
    } catch (error) {
      spinner.stop();
      const instaError = InstagramError.fromError(error);
      retryCount++;

      console.error(`\n${color.red('❌')} Error: ${instaError.message}`);
      console.error(`   Type: ${color.dim(instaError.type)}`);

      if (
        instaError.type === InstagramErrorType.CHALLENGE_REQUIRED ||
        instaError.type === InstagramErrorType.INVALID_CREDENTIALS ||
        instaError.type === InstagramErrorType.SETUP_REQUIRED
      ) {
        // The error message already carries specific guidance (and a browser
        // link when Instagram provided one); don't pile on a generic note.
        // Retrying either only adds failed logins, which gets accounts flagged.
        process.exit(1);
      }

      if (instaError.type === InstagramErrorType.ACCOUNT_LOCKED) {
        console.error(
          `\n${color.yellow('⚠️')} Your account appears to be locked or disabled.`,
        );
        console.error(`   Please contact Instagram support.`);
        process.exit(1);
      }

      if (retryCount < config.maxRetries) {
        spinner.start(
          `Retrying in ${Math.round(config.retryDelay / 1000)} s (${retryCount}/${config.maxRetries})`,
        );
        // Add delay between retries
        await new Promise((resolve) => setTimeout(resolve, config.retryDelay));
        spinner.stop();
      }
    }
  }

  if (result) {
    try {
      await outputResults(result, options);
    } catch (error) {
      console.error(
        `${color.red('❌')} Results not saved: ${(error as Error).message}`,
      );
      process.exit(1);
    }
  } else {
    console.error(
      `\n${color.red('❌')} Failed to get unfollowers after ${config.maxRetries} retries.`,
    );
    process.exit(1);
  }
}

/** Parses the value of --limit. */
function parseLimit(value: string): number {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new InvalidArgumentError('It must be a positive whole number.');
  }
  return limit;
}

export async function runCommand() {
  const program = new Command();

  program
    .version(packageJson.version)
    .name('insta-who-unfollowed-me')
    .description('Utility to make it easy to track unfollowers on Instagram')
    .option('-e, --email <email>', 'Instagram email')
    .option(
      '-u, --username <email>',
      'Instagram email (deprecated: use --email)',
    )
    .option('-p, --password <password>', 'Instagram password')
    .option(
      '--sessionid <sessionid>',
      'Log in with the "sessionid" cookie from instagram.com instead of a password',
    )
    .option(
      '-f, --format <format>',
      'Output format (text, json, or csv)',
      'text',
    )
    .option(
      '-o, --output <file>',
      'Save results to file (an earlier export is replaced)',
    )
    .option('--force', 'Replace the output file whatever it holds')
    .option('-s, --stats', 'Show detailed statistics')
    .option('-v, --verbose', 'Enable verbose output')
    .option(
      '-l, --limit <number>',
      'Check only the first accounts you follow',
      parseLimit,
    )
    .option('-t, --theme <theme>', 'Color theme (light, dark, none)', 'light')
    .option('--no-color', 'Disable colored output')
    .option(
      '--sort <option>',
      'Sort results (username, username-desc, random)',
      (value: string) => value as SortOption,
    )
    .action((options) => processUserInformations(options));

  await program.parseAsync();
}
