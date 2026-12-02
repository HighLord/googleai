import fs from 'fs/promises';
import path from 'path';

// Exit code the server uses to ask supervisor.js for a restart. 75 is EX_TEMPFAIL
// from sysexits.h; nothing else in this project exits with it.
export const RESTART_EXIT_CODE = 75;

const MAX_VALUE_LENGTH = 2000;
const TIME_ZONE_PROBE_LOCALE = 'en-US';

// Quote characters a .env value can be wrapped in, in order of preference.
// Single quotes come first because Node does no escape processing inside them.
const QUOTE_CHARACTERS = ["'", '`', '"'];

export class EnvValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvValidationError';
  }
}

/**
 * The only variables the editor may touch. Anything else (NODE_OPTIONS, PATH,
 * SUPERVISED, ENV_EDIT_ALLOW_REMOTE ...) is rejected, so a request to /env can
 * never change how the process itself is launched or who may edit it.
 *
 * type: string | int | bool | url | locale | timezone | regex | offsets | secret
 * default: text shown as a hint; it is what the code uses when the variable is unset.
 */
export const ENV_DEFINITIONS = [
  { key: 'PORT', group: 'Server', type: 'int', min: 1, max: 65535, default: '3000',
    description: 'HTTP port the server listens on.' },
  { key: 'HOST', group: 'Server', type: 'host', default: '0.0.0.0',
    description: 'Network interface to bind. Use 127.0.0.1 to allow local access only.' },
  { key: 'API_KEY', group: 'Server', type: 'secret', default: '',
    description: 'When set, every /v1/* request must send "Authorization: Bearer <key>". The value is never shown again after saving.' },
  { key: 'OPENAI_MODEL_NAME', group: 'Server', type: 'string', default: 'google-ai-mode',
    description: 'Model id returned by /v1/models.' },
  { key: 'SETTINGS_FILE', group: 'Server', type: 'string', default: './data/settings.json',
    description: 'Where the saved system prompts are stored.' },

  { key: 'HEADLESS', group: 'Browser', type: 'bool', default: 'true',
    description: 'Run Chromium without a visible window. Turn off to sign in to Google or solve a CAPTCHA by hand.' },
  { key: 'INCOGNITO', group: 'Browser', type: 'bool', default: 'false',
    description: 'Use a throwaway profile: no saved Google login, nothing kept after the server stops.' },
  { key: 'DELETE_NID_COOKIE', group: 'Browser', type: 'bool', default: 'false',
    description: 'API requests only: delete the "NID" cookie once per new chat, right before its first message is sent.' },
  { key: 'NEW_THREAD_IN_SAME_TAB', group: 'Browser', type: 'bool', default: 'false',
    description: 'Start each new chat by clicking the \"New thread\" button in the tab that just finished, instead of opening a new tab.' },
  { key: 'NID_RESET_EVERY_CHATS', group: 'Browser', type: 'int', min: 1, default: '5',
    description: 'Only with NEW_THREAD_IN_SAME_TAB and DELETE_NID_COOKIE on: delete the \"NID\" cookie and refresh the tab once every this many chats (each chat counts, not each batch of messages).' },
  { key: 'NEW_THREAD_BUTTON_TIMEOUT_MS', group: 'Browser', type: 'int', default: '8000',
    description: 'How long to wait for the \"New thread\" button and the empty conversation before the tab is reloaded instead.' },
  { key: 'KEEP_BROWSER_ON_LIMIT', group: 'Browser', type: 'bool', default: 'true',
    description: 'When Google shows the usage-limit notice, do not restart the browser and do not close the tab that hit it.' },
  { key: 'REFRESH_ON_SESSION_TIMEOUT', group: 'Browser', type: 'bool', default: 'true',
    description: 'API requests only: when the first message of a new chat gets "Your session timed out", reload the same tab and wait for the page to send it by itself, then carry on with the next chunk.' },
  { key: 'SESSION_REFRESH_ATTEMPTS', group: 'Browser', type: 'int', default: '2',
    description: 'How many times one send may be recovered by refreshing the tab.' },
  { key: 'SESSION_AUTOSEND_WAIT_MS', group: 'Browser', type: 'int', default: '15000',
    description: 'After a refresh, how long to wait for the page to send the prompt by itself before sending it again.' },
  { key: 'SESSION_NOTICE_PATTERN', group: 'Google notices', type: 'string', default: 'session (?:has )?timed out',
    description: 'Regex for the "session timed out" notice, matched at the end of the turn or page. Change it if Google words it differently in your language.' },
  { key: 'AIMODE_URL', group: 'Browser', type: 'url', default: 'https://www.google.com/aimode',
    description: 'Page opened for every new chat.' },
  { key: 'BROWSER_LOCALE', group: 'Browser', type: 'locale', default: 'it-IT',
    description: 'Browser language, for example en-US.' },
  { key: 'BROWSER_TIMEZONE', group: 'Browser', type: 'timezone', default: 'Europe/Rome',
    description: 'Browser time zone, for example Africa/Lagos.' },
  { key: 'BROWSER_USER_AGENT', group: 'Browser', type: 'string', default: '',
    description: 'Optional custom user agent. Leave empty to use the browser default.' },
  { key: 'PAGE_LOAD_TIMEOUT_MS', group: 'Browser', type: 'int', default: '50000',
    description: 'How long opening a new chat may take: the page load and the prompt box appearing. Raise it on a slow network.' },
  { key: 'UI_WAIT_TIMEOUT_MS', group: 'Browser', type: 'int', default: '30000',
    description: 'How long to wait for the prompt box and the send button when sending a message.' },
  { key: 'USER_DATA_DIR', group: 'Browser', type: 'string', default: './data/sessions/google-profile',
    description: 'Browser profile folder. It holds the Google login.' },

  { key: 'MAX_CONCURRENT_TABS', group: 'Request queue', type: 'int', min: 1, default: '1',
    description: 'How many /v1/chat/completions requests run at the same time.' },
  { key: 'MIN_REQUEST_INTERVAL_MS', group: 'Request queue', type: 'int', default: '2000',
    description: 'Minimum gap in milliseconds between two /v1 tab openings.' },
  { key: 'MAX_QUEUE_LENGTH', group: 'Request queue', type: 'int', default: '20',
    description: 'Waiting /v1 requests allowed before the API answers 429.' },
  { key: 'NO_RESPONSE_RETRIES', group: 'Request queue', type: 'int', default: '1',
    description: 'Extra attempts when Google answers with its "no response available" fallback.' },
  { key: 'SESSION_EXPIRED_RETRIES', group: 'Request queue', type: 'int', default: '1',
    description: 'Extra attempts in a fresh tab when Google says the session timed out.' },

  { key: 'READY_STABLE_MS', group: 'Answer detection', type: 'int', default: '2500',
    description: 'How long the text must stay unchanged after Google announces the answer is ready.' },
  { key: 'FALLBACK_STABLE_MS', group: 'Answer detection', type: 'int', default: '12000',
    description: 'How long the text must stay unchanged when no ready announcement was seen. Raise it if answers come back cut short.' },
  { key: 'COMPLETION_IDLE_TIMEOUT_MS', group: 'Answer detection', type: 'int', default: '120000',
    description: 'Give up when nothing on the page has changed for this long. Every new piece of text restarts it, so a long answer that keeps typing is never cut off.' },
  { key: 'COMPLETION_TIMEOUT_MS', group: 'Answer detection', type: 'int', default: '600000',
    description: 'Absolute ceiling in milliseconds for one answer, however long it keeps growing.' },
  { key: 'LONG_ANSWER_CHARS', group: 'Answer detection', type: 'int', default: '3000',
    description: 'Answers at least this many characters long use the longer waits below.' },
  { key: 'LONG_ANSWER_STABLE_FACTOR', group: 'Answer detection', type: 'int', min: 1, default: '3',
    description: 'For long answers, READY_STABLE_MS and FALLBACK_STABLE_MS are multiplied by this, so a pause in the middle of a code block is not taken for the end.' },
  { key: 'DEBUG_ANSWER', group: 'Answer detection', type: 'bool', default: 'false',
    description: 'Log how much of each answer is removed by cleanup.' },

  { key: 'CHUNK_THRESHOLD_CHARS', group: 'Long prompts', type: 'int', default: '0',
    description: 'Prompts longer than this are sent as several messages. 0 turns chunking off.' },
  { key: 'CHUNK_SIZE_WORDS', group: 'Long prompts', type: 'int', min: 50, default: '600',
    description: 'Words per chunk (minimum 50).' },
  { key: 'CHUNK_INTERVAL_MS', group: 'Long prompts', type: 'int', default: '3500',
    description: 'Minimum time in milliseconds between the start of one chunk and the next.' },
  { key: 'CHUNK_MAX_CHARS', group: 'Long prompts', type: 'int', default: '0',
    description: 'Optional character cap per chunk. 0 means only CHUNK_SIZE_WORDS applies.' },
  { key: 'CHUNK_END_KEYWORD', group: 'Long prompts', type: 'string', default: '<<END_OF_MESSAGE>>',
    description: 'Keyword that ends the final chunk.' },
  { key: 'STEER_HANDOFF_TTL_MS', group: 'Long prompts', type: 'int', default: '15000',
    description: 'How long an interrupted mid-batch chat tab stays open for an immediate steering message.' },

  { key: 'MAX_TOOL_RESULT_CHARS', group: 'Tools and streaming', type: 'int', min: 1, default: '12000',
    description: 'Tool results longer than this are truncated before being sent to Google.' },
  { key: 'TOOL_KEEP_TEXT', group: 'Tools and streaming', type: 'bool', default: 'false',
    description: 'Keep the text Google writes around a tool call (by default it is dropped).' },
  { key: 'STREAM_CHUNK_DELAY_MS', group: 'Tools and streaming', type: 'int', default: '15',
    description: 'Pause in milliseconds between simulated stream chunks.' },
  { key: 'STREAM_WORDS_PER_CHUNK', group: 'Tools and streaming', type: 'int', min: 1, default: '1',
    description: 'Words sent per simulated stream chunk.' },
  { key: 'STREAM_MAX_DURATION_MS', group: 'Tools and streaming', type: 'int', default: '8000',
    description: 'Upper bound in milliseconds for a whole simulated stream.' },

  { key: 'TOO_LONG_PATTERN', group: 'Google notices', type: 'regex', default: 'message is too long|try shortening it',
    description: 'Regular expression matching Google\'s "message is too long" notice. Change it if your Google locale words it differently.' },
  { key: 'LIMIT_PATTERN', group: 'Google notices', type: 'regex', default: 'hit your AI Mode limit|come back at\\s+[^\\n]{0,30}to continue',
    description: 'Regular expression matching the "you\'ve hit your AI Mode limit" notice.' },
  { key: 'SESSION_EXPIRED_PATTERN', group: 'Google notices', type: 'regex', default: '^(?:your )?session (?:has )?timed out\\b.{0,120}$',
    description: 'Regular expression matching the "session timed out" notice.' },
  { key: 'LIMIT_BLOCK_REQUESTS', group: 'Google notices', type: 'bool', default: 'false',
    description: 'Off (recommended): every request is sent to Google even after a limit notice, and a normal answer clears it. On: refuse requests until the reset time Google announced.' },
  { key: 'LIMIT_FALLBACK_PAUSE_MS', group: 'Google notices', type: 'int', default: '3600000',
    description: 'Only when LIMIT_BLOCK_REQUESTS is on: pause in milliseconds when the limit notice has no readable reset time.' },
  { key: 'LIMIT_PAUSE_BUFFER_MS', group: 'Google notices', type: 'int', default: '60000',
    description: 'Only when LIMIT_BLOCK_REQUESTS is on: extra wait in milliseconds after the announced reset time.' },
  { key: 'LIMIT_TZ_OFFSETS', group: 'Google notices', type: 'offsets', default: '',
    description: 'Extra time zone abbreviations for the limit notice, as NAME=minutes from UTC, for example WAT=60,IST=330.' },
  { key: 'LIMIT_BROWSER_RESETS', group: 'Google notices', type: 'int', default: '1',
    description: 'On the usage-limit notice, close the whole browser, start it again and retry this many times before pausing. 0 pauses straight away.' },
  { key: 'CAPTCHA_SOLVE_TIMEOUT_MS', group: 'Google notices', type: 'int', default: '300000',
    description: 'With a visible browser, how long to wait for a CAPTCHA to be solved by hand before giving up on the request.' },
  { key: 'CAPTCHA_RESEND_ATTEMPTS', group: 'Google notices', type: 'int', default: '3',
    description: 'How many times a message interrupted by a CAPTCHA is sent again in the same chat.' },
  { key: 'GENERATION_ERROR_PATTERN', group: 'Google notices', type: 'regex', default: "something went wrong.{0,80}(?:ai response wasn'?t generated|wasn'?t generated)",
    description: 'Regular expression matching Google\'s "Something went wrong and an AI response wasn\'t generated." error.' },
  { key: 'GENERATION_ERROR_RETRIES', group: 'Google notices', type: 'int', default: '4',
    description: 'How many times a failed batch is resent in the same chat with a random prompt framing.' }
];

const DEFINITIONS_BY_KEY = new Map(ENV_DEFINITIONS.map((definition) => [definition.key, definition]));

// What the running process was started with. Captured at import time, before
// anything could change it, so the editor can tell "saved" apart from "running".
const STARTUP_VALUES = new Map(ENV_DEFINITIONS.map((definition) => [definition.key, process.env[definition.key] ?? '']));

const ASSIGNMENT_PATTERN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/;
const VALID_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const QUOTED_VALUE_PATTERN = /^(?:'([^']*)'|"((?:\\"|[^"])*)"|`([^`]*)`)/;
const HOST_PATTERN = /^[A-Za-z0-9._:\-[\]]+$/;
const OFFSETS_PATTERN = /^\s*[A-Za-z]+\s*=\s*-?\d+\s*(?:,\s*[A-Za-z]+\s*=\s*-?\d+\s*)*$/;
const INTEGER_PATTERN = /^\d{1,15}$/;
const BOOLEAN_VALUES = new Set(['true', 'false']);

function fail(key, message) {
  throw new EnvValidationError(`${key}: ${message}`);
}

/**
 * Returns the cleaned value to store. Throws EnvValidationError when the value
 * could not be used by the code that reads it.
 */
function validateValue(definition, rawValue) {
  const { key, type } = definition;

  if (typeof rawValue !== 'string') {
    fail(key, 'must be a string');
  }

  const value = rawValue.trim();

  if (value.length > MAX_VALUE_LENGTH) {
    fail(key, `is ${value.length} characters; the limit is ${MAX_VALUE_LENGTH}`);
  }

  // A .env entry is one line; a line break would let a value inject another variable.
  if (/[\r\n\0]/.test(value)) {
    fail(key, 'must be a single line');
  }

  switch (type) {
    case 'int': {
      if (!INTEGER_PATTERN.test(value)) {
        fail(key, 'must be a whole number');
      }

      const number = Number(value);
      const min = definition.min ?? 0;
      const max = definition.max ?? Number.MAX_SAFE_INTEGER;

      if (number < min || number > max) {
        fail(key, definition.max === undefined ? `must be at least ${min}` : `must be between ${min} and ${max}`);
      }

      return String(number);
    }

    case 'bool': {
      const lowered = value.toLowerCase();

      // Stored in lowercase because HEADLESS is compared with an exact 'false'.
      if (!BOOLEAN_VALUES.has(lowered)) {
        fail(key, 'must be true or false');
      }

      return lowered;
    }

    case 'url': {
      let parsed;

      try {
        parsed = new URL(value);
      } catch {
        fail(key, 'must be a full URL such as https://www.google.com/aimode');
      }

      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        fail(key, 'must start with http:// or https://');
      }

      return value;
    }

    case 'locale': {
      try {
        Intl.getCanonicalLocales(value);
      } catch {
        fail(key, 'is not a valid locale (for example en-US)');
      }

      return value;
    }

    case 'timezone': {
      try {
        new Intl.DateTimeFormat(TIME_ZONE_PROBE_LOCALE, { timeZone: value });
      } catch {
        fail(key, 'is not a valid IANA time zone (for example Europe/Rome)');
      }

      return value;
    }

    case 'regex': {
      try {
        new RegExp(value, 'i');
      } catch (error) {
        fail(key, `is not a valid regular expression: ${error.message}`);
      }

      return value;
    }

    case 'offsets': {
      if (!OFFSETS_PATTERN.test(value)) {
        fail(key, 'must look like WAT=60,IST=330');
      }

      return value;
    }

    case 'host': {
      if (!HOST_PATTERN.test(value)) {
        fail(key, 'must be a host name or IP address');
      }

      return value;
    }

    default:
      return value;
  }
}

// Reads one value the way Node's --env-file does: quotes are stripped, and an
// unquoted value ends at the first '#'.
function parseValue(rest) {
  const text = rest.trim();
  const quoted = QUOTED_VALUE_PATTERN.exec(text);

  if (quoted) {
    if (quoted[2] !== undefined) {
      return quoted[2].replace(/\\n/g, '\n');
    }

    return quoted[1] ?? quoted[3] ?? '';
  }

  const commentStart = text.indexOf('#');

  return (commentStart === -1 ? text : text.slice(0, commentStart)).trim();
}

// Wraps a value in quotes only when writing it bare would change what Node reads back.
function formatValue(key, value) {
  const needsQuotes = value !== value.trim() || /[#'"`]/.test(value);

  if (!needsQuotes) {
    return value;
  }

  const quote = QUOTE_CHARACTERS.find((candidate) =>
    !value.includes(candidate) && !(candidate === '"' && value.includes('\\n'))
  );

  if (!quote) {
    fail(key, 'cannot contain all of \', ` and " together');
  }

  return `${quote}${value}${quote}`;
}

function parseEnvText(text) {
  const values = new Map();

  for (const line of text.split(/\r?\n/)) {
    const match = ASSIGNMENT_PATTERN.exec(line);

    // Commented-out lines never match, so "# API_KEY=change-me" is ignored.
    if (match) {
      values.set(match[1], parseValue(match[2]));
    }
  }

  return values;
}

// Applies { KEY: value | null } to the file text, keeping comments, order and line endings.
// null removes the variable, which makes the code fall back to its default.
function applyChanges(text, changes) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);

  // A file that ends with a line break splits into a trailing empty string.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  for (const [key, value] of changes) {
    const matchingIndexes = [];

    lines.forEach((line, index) => {
      if (ASSIGNMENT_PATTERN.exec(line)?.[1] === key) {
        matchingIndexes.push(index);
      }
    });

    if (value === null) {
      for (const index of matchingIndexes.reverse()) {
        lines.splice(index, 1);
      }

      continue;
    }

    const assignment = `${key}=${formatValue(key, value)}`;

    if (matchingIndexes.length > 0) {
      // The last assignment is the one Node uses, so that is the one to change.
      lines[matchingIndexes[matchingIndexes.length - 1]] = assignment;
    } else {
      lines.push(assignment);
    }
  }

  return lines.length === 0 ? '' : `${lines.join(eol)}${eol}`;
}

function comparable(definition, value) {
  const text = String(value ?? '').trim();

  return definition.type === 'bool' ? text.toLowerCase() : text;
}

export class EnvStore {
  constructor(filePath) {
    this.filePath = filePath;
    // Saves run one at a time so two quick updates can never interleave on disk.
    this.queue = Promise.resolve();
  }

  async readText() {
    try {
      return { text: await fs.readFile(this.filePath, 'utf8'), exists: true };
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { text: '', exists: false };
      }

      throw error;
    }
  }

  /** Current contents of the file next to what the running server was started with. */
  async read() {
    const { text, exists } = await this.readText();
    const saved = parseEnvText(text);

    const variables = ENV_DEFINITIONS.map((definition) => {
      const savedValue = saved.get(definition.key) ?? '';
      const runningValue = STARTUP_VALUES.get(definition.key) ?? '';
      const isSecret = definition.type === 'secret';

      return {
        key: definition.key,
        group: definition.group,
        type: definition.type,
        description: definition.description,
        default: definition.default,
        min: definition.min,
        max: definition.max,
        secret: isSecret,
        custom: false,
        isSet: savedValue !== '',
        // Secrets are write-only: the value never leaves the server.
        value: isSecret ? '' : savedValue,
        restartRequired: comparable(definition, savedValue) !== comparable(definition, runningValue)
      };
    });

    // Include any custom variables present in .env that are not in ENV_DEFINITIONS.
    for (const [key, savedValue] of saved) {
      if (DEFINITIONS_BY_KEY.has(key)) {
        continue;
      }

      const runningValue = process.env[key] ?? '';

      variables.push({
        key,
        group: 'Custom',
        type: 'string',
        description: 'Custom variable from .env.',
        default: '',
        secret: false,
        custom: true,
        isSet: savedValue !== '',
        value: savedValue,
        restartRequired: savedValue.trim() !== String(runningValue).trim()
      });
    }

    return {
      file: path.basename(this.filePath),
      fileExists: exists,
      variables
    };
  }

  /**
   * changes: { KEY: string | null }. A string sets the variable; null (or an
   * empty string) removes it. Everything is validated before the file is touched.
   */
  update(changes) {
    if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new EnvValidationError('"values" must be an object of KEY: value pairs');
    }

    const plan = new Map();

    for (const [key, rawValue] of Object.entries(changes)) {
      if (!VALID_KEY_PATTERN.test(key)) {
        throw new EnvValidationError(`${key}: invalid variable name (use letters, digits, underscores, dots, or hyphens)`);
      }

      const definition = DEFINITIONS_BY_KEY.get(key) ?? { key, type: 'string' };

      if (rawValue === null || (typeof rawValue === 'string' && rawValue.trim() === '')) {
        plan.set(key, null);
        continue;
      }

      plan.set(key, validateValue(definition, rawValue));
    }

    const run = this.queue.then(async () => {
      const { text, exists } = await this.readText();
      const nextText = applyChanges(text, plan);

      if (!exists) {
        await this.createWithoutOverwrite(nextText, plan);
      } else {
        await this.persist(nextText);
      }

      return this.read();
    });

    this.queue = run.catch(() => {});

    return run;
  }

  async createWithoutOverwrite(text, plan) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    try {
      // 'wx' fails with EEXIST if .env was created concurrently, preventing any overwrite.
      await fs.writeFile(this.filePath, text, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }

      const existing = await fs.readFile(this.filePath, 'utf8');
      await this.persist(applyChanges(existing, plan));
    }
  }

  async persist(text) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    // Write-then-rename so a crash mid-write cannot leave a half-written .env.
    const tempPath = `${this.filePath}.tmp`;

    await fs.writeFile(tempPath, text, 'utf8');

    try {
      await fs.rename(tempPath, this.filePath);
    } catch (error) {
      // A single file mounted into a container cannot be replaced by a rename.
      await fs.writeFile(this.filePath, text, 'utf8');
      await fs.rm(tempPath, { force: true });

      console.error(
        `[${new Date().toISOString()}] [ENV] Rename failed (${error.code}), wrote ${this.filePath} in place instead`
      );
    }
  }
}
