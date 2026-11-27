// Detection and bookkeeping for Google AI Mode's "You've hit your AI Mode limit.
// Come back at 5:17 AM MST to continue" notice.

// Regex source, case-insensitive. Override with LIMIT_PATTERN if your locale differs.
const LIMIT_PATTERN =
  process.env.LIMIT_PATTERN || "hit your AI Mode limit|come back at\\s+[^\\n]{0,30}to continue";

// Used when the notice has no parseable reset time.
export const FALLBACK_PAUSE_MS = readMs('LIMIT_FALLBACK_PAUSE_MS', 60 * 60 * 1000);
// Extra wait after the announced reset time, so the first retry is not too early.
export const PAUSE_BUFFER_MS = readMs('LIMIT_PAUSE_BUFFER_MS', 60 * 1000);

function readMs(name, fallback) {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);

  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

let limitRegex;

try {
  limitRegex = new RegExp(LIMIT_PATTERN, 'i');
} catch {
  limitRegex = /hit your AI Mode limit/i;
}

// Offsets from UTC in minutes. Add more with LIMIT_TZ_OFFSETS="WAT=60,IST=330".
const TZ_OFFSETS_MIN = {
  UTC: 0, GMT: 0, Z: 0,
  EST: -300, EDT: -240, CST: -360, CDT: -300,
  MST: -420, MDT: -360, PST: -480, PDT: -420,
  AKST: -540, AKDT: -480, HST: -600,
  WET: 0, WEST: 60, CET: 60, CEST: 120, EET: 120, EEST: 180,
  WAT: 60, CAT: 120, EAT: 180, IST: 330, JST: 540, AEST: 600, AEDT: 660
};

for (const pair of (process.env.LIMIT_TZ_OFFSETS || '').split(',')) {
  const [name, minutes] = pair.split('=').map((part) => part.trim());
  const parsed = Number.parseInt(minutes, 10);

  if (name && Number.isFinite(parsed)) {
    TZ_OFFSETS_MIN[name.toUpperCase()] = parsed;
  }
}

// "Your session timed out. Refreshing the page should fix that." Override with SESSION_EXPIRED_PATTERN.
let sessionRegex;

try {
  sessionRegex = new RegExp(
    process.env.SESSION_EXPIRED_PATTERN || '^(?:your )?session (?:has )?timed out\\b.{0,120}$',
    'i'
  );
} catch {
  sessionRegex = /session timed out/i;
}

/** True when the text is (or consists of) the session-expired notice. Only pass reply-sized text. */
export function isSessionExpiredText(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();

  return value.length > 0 && value.length < 300 && sessionRegex.test(value);
}

export class SessionExpiredError extends Error {
  constructor(notice) {
    super('');

    this.name = 'SessionExpiredError';
    this.notice = String(notice ?? '').replace(/\s+/g, ' ').trim();
    this.message =
      'Google AI Mode session expired. The wrapper already retried with a fresh tab. ' +
      'Wait about 30 seconds and try again; if it keeps happening, sign in to Google again ' +
      '(INCOGNITO=false, HEADLESS=false) or restart the wrapper. ' +
      `Google said: "${this.notice}"`;
  }
}

/** True when the text is (or consists of) the limit notice. Only pass reply-sized text. */
export function isLimitText(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();

  return value.length > 0 && value.length < 300 && limitRegex.test(value);
}

/**
 * Parses "Come back at 5:17 AM MST" into the next UTC instant at which that
 * wall-clock time occurs. Returns null if the time or the zone is not understood.
 */
export function parseResetTime(text, now = Date.now()) {
  const match = /come back at\s+(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?\s*([A-Za-z]{1,5})?/i.exec(String(text ?? ''));

  if (!match) {
    return null;
  }

  let hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2] ?? '0', 10);
  const meridiem = match[3]?.toUpperCase();
  const offset = TZ_OFFSETS_MIN[(match[4] ?? '').toUpperCase()];

  if (offset === undefined || minutes > 59) {
    return null;
  }

  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    hours = (hours % 12) + (meridiem === 'PM' ? 12 : 0);
  } else if (hours > 23) {
    return null;
  }

  // "Today" as seen in the announced time zone.
  const zoned = new Date(now + offset * 60000);
  let target =
    Date.UTC(zoned.getUTCFullYear(), zoned.getUTCMonth(), zoned.getUTCDate(), hours, minutes) -
    offset * 60000;

  if (target <= now) {
    target += 24 * 60 * 60 * 1000;
  }

  return target;
}

export class UsageLimitError extends Error {
  /**
   * @param {string} notice  The text Google showed.
   * @param {number} [now]
   */
  constructor(notice, now = Date.now()) {
    const parsed = parseResetTime(notice, now);
    const resetAt = (parsed ?? now + FALLBACK_PAUSE_MS) + (parsed ? PAUSE_BUFFER_MS : 0);

    super('');

    this.name = 'UsageLimitError';
    this.notice = String(notice ?? '').replace(/\s+/g, ' ').trim();
    this.resetAt = resetAt;
    this.resetTimeKnown = parsed !== null;
    this.detectedAt = now;
    this.message = this.describe(now);
  }

  retryAfterSeconds(now = Date.now()) {
    return Math.max(1, Math.ceil((this.resetAt - now) / 1000));
  }

  describe(now = Date.now()) {
    const minutes = Math.ceil((this.resetAt - now) / 60000);

    return (
      `Google AI Mode usage limit reached. STOP sending requests and do not retry until ` +
      `${new Date(this.resetAt).toISOString()} (about ${minutes} min from now` +
      `${this.resetTimeKnown ? '' : ', estimated because Google gave no readable reset time'}). ` +
      `Google said: "${this.notice}"`
    );
  }
}
