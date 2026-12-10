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
    description: 'TCP port the HTTP server and API endpoints (/v1/*, /chat/*) listen on.' },
  { key: 'HOST', group: 'Server', type: 'host', default: '0.0.0.0',
    description: 'Network interface to bind. Use 0.0.0.0 for LAN/Docker access or 127.0.0.1 to restrict the API to this machine only.' },
  { key: 'API_KEY', group: 'Server', type: 'secret', default: '',
    description: 'Protects all /v1/* API routes (OpenAI Bearer token or Anthropic x-api-key). Leave empty to allow unauthenticated API calls. Write-only after saving.' },
  { key: 'OPENAI_MODEL_NAME', group: 'Server', type: 'string', default: 'google-ai-mode',
    description: 'Model ID advertised by GET /v1/models and returned in API completion responses.' },
  { key: 'SETTINGS_FILE', group: 'Server', type: 'string', default: './data/settings.json',
    description: 'File path where the web chat and API system prompts (and API injection mode) are saved.' },

  { key: 'HEADLESS', group: 'Browser', type: 'bool', default: 'true',
    description: 'Run Chromium in the background without a window. Set to false to sign in to Google or solve CAPTCHAs by hand (API requests wait for you to solve it instead of failing immediately).' },
  { key: 'INCOGNITO', group: 'Browser', type: 'bool', default: 'false',
    description: 'Use a temporary in-memory browser profile instead of saving your Google login. Resets on every restart.' },
  { key: 'DELETE_NID_COOKIE', group: 'Browser', type: 'bool', default: 'false',
    description: 'API requests only: delete Google\'s NID tracking cookie before starting a new API chat. Can help avoid rate limits or stale sessions.' },
  { key: 'NEW_THREAD_IN_SAME_TAB', group: 'Browser', type: 'bool', default: 'false',
    description: 'API requests only: reuse the same browser tab by clicking "New thread" after each request instead of opening and closing a fresh tab every time (faster API turnaround).' },
  { key: 'NID_RESET_EVERY_CHATS', group: 'Browser', type: 'int', min: 1, default: '5',
    description: 'Only when NEW_THREAD_IN_SAME_TAB and DELETE_NID_COOKIE are true: delete the NID cookie and reload the tab once every N API chats.' },
  { key: 'NEW_THREAD_BUTTON_TIMEOUT_MS', group: 'Browser', type: 'int', default: '8000',
    description: 'Milliseconds to wait for "New thread" to clear the page before falling back to a full page reload for the next API request.' },
  { key: 'KEEP_BROWSER_ON_LIMIT', group: 'Browser', type: 'bool', default: 'true',
    description: 'When Google shows a usage-limit notice, keep the browser and tab open instead of restarting Chromium (API returns 429 usage_limit_reached).' },
  { key: 'REFRESH_ON_SESSION_TIMEOUT', group: 'Browser', type: 'bool', default: 'true',
    description: 'API requests only: if the first message gets "Your session timed out", reload that tab and auto-recover before failing the API call.' },
  { key: 'SESSION_REFRESH_ATTEMPTS', group: 'Browser', type: 'int', default: '2',
    description: 'Maximum tab reloads allowed per API request to recover from a session timeout.' },
  { key: 'SESSION_AUTOSEND_WAIT_MS', group: 'Browser', type: 'int', default: '15000',
    description: 'Milliseconds to wait after reloading a timed-out tab for Google to re-submit the prompt automatically before the API resends it.' },
  { key: 'SESSION_NOTICE_PATTERN', group: 'Google notices', type: 'string', default: 'session (?:has )?timed out',
    description: 'Regex matching Google\'s session-timeout notice. Triggers automatic tab refresh/retry before the API returns 503 session_expired.' },
  { key: 'AIMODE_URL', group: 'Browser', type: 'url', default: 'https://www.google.com/aimode',
    description: 'Target Google AI Mode URL opened for every new chat and API request.' },
  { key: 'BROWSER_LOCALE', group: 'Browser', type: 'locale', default: 'it-IT',
    description: 'Browser language/locale sent to Google (e.g. en-US). Affects the language of Google\'s UI and error notices.' },
  { key: 'BROWSER_TIMEZONE', group: 'Browser', type: 'timezone', default: 'Europe/Rome',
    description: 'Browser IANA time zone (e.g. Africa/Lagos, America/New_York) reported to Google.' },
  { key: 'BROWSER_USER_AGENT', group: 'Browser', type: 'string', default: '',
    description: 'Custom User-Agent header for Chromium. Leave empty to use Playwright\'s default.' },
  { key: 'PAGE_LOAD_TIMEOUT_MS', group: 'Browser', type: 'int', default: '50000',
    description: 'Maximum milliseconds to wait for Google AI Mode to load when an API or chat request opens a tab. Raise on slow connections.' },
  { key: 'UI_WAIT_TIMEOUT_MS', group: 'Browser', type: 'int', default: '30000',
    description: 'Maximum milliseconds to wait for the prompt box and send button before failing an API or chat send.' },
  { key: 'USER_DATA_DIR', group: 'Browser', type: 'string', default: './data/sessions/google-profile',
    description: 'Folder storing the persistent Chromium profile and Google login cookies (ignored when INCOGNITO=true).' },

  { key: 'MAX_CONCURRENT_TABS', group: 'Request queue', type: 'int', min: 1, default: '1',
    description: 'Maximum number of /v1 API requests that can run in parallel browser tabs. Higher values increase throughput but risk CAPTCHAs/rate limits.' },
  { key: 'MIN_REQUEST_INTERVAL_MS', group: 'Request queue', type: 'int', default: '2000',
    description: 'Minimum delay in milliseconds between starting consecutive /v1 API requests to avoid triggering Google bot detection.' },
  { key: 'MAX_QUEUE_LENGTH', group: 'Request queue', type: 'int', default: '20',
    description: 'Maximum /v1 API requests allowed to wait in the queue. Extra requests immediately receive HTTP 429 queue_full.' },
  { key: 'NO_RESPONSE_RETRIES', group: 'Request queue', type: 'int', default: '1',
    description: 'How many times the API retries a request when Google returns its "no response available" search fallback before returning 502.' },
  { key: 'SESSION_EXPIRED_RETRIES', group: 'Request queue', type: 'int', default: '1',
    description: 'How many times the API retries in a brand-new tab if Google reports the session timed out before returning 503.' },

  { key: 'READY_STABLE_MS', group: 'Answer detection', type: 'int', default: '2500',
    description: 'Milliseconds the reply must stop changing after Google announces completion before the API returns the answer.' },
  { key: 'FALLBACK_STABLE_MS', group: 'Answer detection', type: 'int', default: '12000',
    description: 'Milliseconds the reply must stay unchanged when no ready announcement is detected. Raise if API responses are cut off early.' },
  { key: 'COMPLETION_IDLE_TIMEOUT_MS', group: 'Answer detection', type: 'int', default: '120000',
    description: 'Idle timeout in milliseconds: fails the API request with 504 timeout if no new text appears for this long. Resets on every token.' },
  { key: 'COMPLETION_TIMEOUT_MS', group: 'Answer detection', type: 'int', default: '600000',
    description: 'Hard ceiling in milliseconds for a single API response, even if Google is still typing. Exceeding this returns HTTP 504.' },
  { key: 'LONG_ANSWER_CHARS', group: 'Answer detection', type: 'int', default: '3000',
    description: 'Character threshold above which an answer is treated as long and uses longer stability waits so pauses in code blocks do not end the API response early.' },
  { key: 'LONG_ANSWER_STABLE_FACTOR', group: 'Answer detection', type: 'int', min: 1, default: '3',
    description: 'Multiplier applied to READY_STABLE_MS and FALLBACK_STABLE_MS for answers longer than LONG_ANSWER_CHARS.' },
  { key: 'DEBUG_ANSWER', group: 'Answer detection', type: 'bool', default: 'false',
    description: 'Log answer length and DOM cleanup details to the server console for debugging truncated or noisy API replies.' },

  { key: 'CHUNK_THRESHOLD_CHARS', group: 'Long prompts', type: 'int', default: '0',
    description: 'API prompts longer than this many characters are split into sequential batches in one chat. Set to 0 to disable chunking.' },
  { key: 'CHUNK_SIZE_WORDS', group: 'Long prompts', type: 'int', min: 50, default: '600',
    description: 'Maximum words per chunk when CHUNK_THRESHOLD_CHARS is active (minimum 50). Smaller values avoid Google length rejections.' },
  { key: 'CHUNK_INTERVAL_MS', group: 'Long prompts', type: 'int', default: '3500',
    description: 'Minimum milliseconds between sending one chunk and the next in an API request. Prevents flooding Google during long prompts.' },
  { key: 'CHUNK_MAX_CHARS', group: 'Long prompts', type: 'int', default: '0',
    description: 'Optional hard character cap per chunk (0 = use CHUNK_SIZE_WORDS only). Useful if Google rejects dense code/JSON chunks.' },
  { key: 'CHUNK_END_KEYWORD', group: 'Long prompts', type: 'string', default: '<<END_OF_MESSAGE>>',
    description: 'Marker appended to the final chunk so Google knows all parts arrived and should now generate the API response.' },
  { key: 'STEER_HANDOFF_TTL_MS', group: 'Long prompts', type: 'int', default: '15000',
    description: 'Milliseconds an interrupted mid-batch API chat tab stays open so an incoming user steering message can inject into it without restarting.' },
  { key: 'STEER_ENABLED', group: 'Long prompts', type: 'bool', default: 'true',
    description: 'Let a request that continues the same conversation with a new user message pause a running chunked request and continue in its chat. Unrelated requests (sub-agents, side calls, retries) never interrupt; they wait in line. false = nothing is ever paused.' },
  { key: 'STEER_PAUSE_MAX_MS', group: 'Long prompts', type: 'int', default: '25000',
    description: 'How long a running chunked request may take to finish the part in flight before a steering request cancels it. Normally the pause happens right after that part is acknowledged, without cancelling anything.' },

  { key: 'MAX_TOOL_RESULT_CHARS', group: 'Tools and streaming', type: 'int', min: 1, default: '12000',
    description: 'Truncates individual tool/function results in API history above this character count before sending to Google.' },
  { key: 'TOOL_KEEP_TEXT', group: 'Tools and streaming', type: 'bool', default: 'false',
    description: 'Keep prose written around <tool_call> blocks in API responses. When false (default), only the structured tool_calls are returned.' },
  { key: 'STREAM_CHUNK_DELAY_MS', group: 'Tools and streaming', type: 'int', default: '15',
    description: 'Delay in milliseconds between simulated SSE chunks when an API client requests stream=true.' },
  { key: 'STREAM_WORDS_PER_CHUNK', group: 'Tools and streaming', type: 'int', min: 1, default: '1',
    description: 'Number of words emitted per SSE chunk when stream=true.' },
  { key: 'STREAM_MAX_DURATION_MS', group: 'Tools and streaming', type: 'int', default: '8000',
    description: 'Maximum total duration in milliseconds for the simulated SSE stream when stream=true (speeds up chunk delay for long replies).' },

  { key: 'STREAM_HEARTBEAT_MS', group: 'Tools and streaming', type: 'int', default: '20000',
    description: 'How often an empty SSE chunk is sent while Google is still working on a stream=true request (0 = off). Keep it well below the client\'s stale-stream timeout.' },

  { key: 'TOO_LONG_PATTERN', group: 'Google notices', type: 'regex', default: 'message is too long|try shortening it',
    description: 'Regex matching Google\'s over-length rejection notice. Causes the API to immediately return HTTP 400 context_length_exceeded.' },
  { key: 'LIMIT_PATTERN', group: 'Google notices', type: 'regex', default: 'hit your AI Mode limit|come back at\\s+[^\\n]{0,30}to continue',
    description: 'Regex matching Google\'s usage-limit notice. Triggers browser reset or HTTP 429 usage_limit_reached.' },
  { key: 'SESSION_EXPIRED_PATTERN', group: 'Google notices', type: 'regex', default: '^(?:your )?session (?:has )?timed out\\b.{0,120}$',
    description: 'Regex matching Google\'s session-expired reply text. Triggers API retry or HTTP 503 session_expired.' },
  { key: 'LIMIT_BLOCK_REQUESTS', group: 'Google notices', type: 'bool', default: 'false',
    description: 'When false (recommended), API requests still try Google after a limit notice; when true, all /v1 calls return 429 until the reset time.' },
  { key: 'LIMIT_FALLBACK_PAUSE_MS', group: 'Google notices', type: 'int', default: '3600000',
    description: 'Only when LIMIT_BLOCK_REQUESTS=true: milliseconds to block API requests if Google\'s limit notice has no parseable reset time.' },
  { key: 'LIMIT_PAUSE_BUFFER_MS', group: 'Google notices', type: 'int', default: '60000',
    description: 'Only when LIMIT_BLOCK_REQUESTS=true: extra buffer milliseconds added after Google\'s stated reset time.' },
  { key: 'LIMIT_TZ_OFFSETS', group: 'Google notices', type: 'offsets', default: '',
    description: 'Custom timezone offsets (NAME=minutes from UTC, e.g. WAT=60,IST=330) used to parse Google\'s limit reset time.' },
  { key: 'LIMIT_BROWSER_RESETS', group: 'Google notices', type: 'int', default: '1',
    description: 'How many times the API restarts Chromium and retries when hitting a usage-limit notice (when KEEP_BROWSER_ON_LIMIT=false).' },
  { key: 'CAPTCHA_SOLVE_TIMEOUT_MS', group: 'Google notices', type: 'int', default: '300000',
    description: 'With HEADLESS=false, milliseconds an API request waits for you to solve a CAPTCHA in the browser window before failing with 503.' },
  { key: 'CAPTCHA_RESEND_ATTEMPTS', group: 'Google notices', type: 'int', default: '3',
    description: 'Maximum times an API request will resend the interrupted part in the same chat after a CAPTCHA is solved.' },
  { key: 'GENERATION_ERROR_PATTERN', group: 'Google notices', type: 'regex', default: "something went wrong.{0,80}(?:ai response wasn'?t generated|wasn'?t generated)",
    description: 'Regex matching Google\'s failed-generation error. Triggers resending the failed batch with a random prompt framing.' },
  { key: 'NO_RESPONSE_PATTERN', group: 'Google notices', type: 'regex', default: 'no response available for this search(?:.{0,40}try asking something else)?',
    description: 'Regex matching Google\'s "no response available for this search" notice. Handled exactly like a failed generation: the batch is resent with a different prompt framing.' },
  { key: 'GENERATION_ERROR_RETRIES', group: 'Google notices', type: 'int', default: '5',
    description: 'How many times a failed batch that is NOT the last one is resent in the same chat with different prompt framings. If all fail, sending continues with the next batch.' },
  { key: 'GENERATION_ERROR_FINAL_RETRIES', group: 'Google notices', type: 'int', default: '10',
    description: 'How many times the last batch (or an unchunked prompt) is resent with different prompt framings before the API returns HTTP 502.' }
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
      const trimmed = savedValue.trim();
      const inferredType = /^(true|false)$/i.test(trimmed)
        ? 'bool'
        : /^\d{1,15}$/.test(trimmed)
          ? 'int'
          : 'string';

      variables.push({
        key,
        group: 'Custom',
        type: inferredType,
        description: 'Custom variable read from .env.',
        default: '',
        secret: false,
        custom: true,
        isSet: savedValue !== '',
        value: inferredType === 'bool' ? trimmed.toLowerCase() : savedValue,
        restartRequired: trimmed !== String(runningValue).trim()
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
