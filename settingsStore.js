import fs from 'fs/promises';
import path from 'path';

export const MAX_PROMPT_LENGTH = 8000;

// 'always'     - the saved API prompt is added to every request, ahead of any
//                system message the client sends.
// 'if_missing' - the saved API prompt is only used when the client sends no
//                system message of its own.
export const API_PROMPT_MODES = ['always', 'if_missing'];

export class SettingsValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SettingsValidationError';
  }
}

function defaultSettings() {
  return {
    chat: { systemPrompt: '' },
    api: { systemPrompt: '', mode: 'always' },
    updatedAt: null
  };
}

function cleanPrompt(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}

// Reads a settings file defensively: anything missing or malformed falls back
// to its default instead of stopping the server from starting.
function sanitize(raw) {
  const defaults = defaultSettings();

  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const chatPrompt = cleanPrompt(raw.chat?.systemPrompt);
  const apiPrompt = cleanPrompt(raw.api?.systemPrompt);

  return {
    chat: {
      systemPrompt: chatPrompt.length <= MAX_PROMPT_LENGTH ? chatPrompt : ''
    },
    api: {
      systemPrompt: apiPrompt.length <= MAX_PROMPT_LENGTH ? apiPrompt : '',
      mode: API_PROMPT_MODES.includes(raw.api?.mode) ? raw.api.mode : defaults.api.mode
    },
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null
  };
}

function readSection(patch, key) {
  const section = patch[key];

  if (section === undefined) {
    return {};
  }

  if (section === null || typeof section !== 'object' || Array.isArray(section)) {
    throw new SettingsValidationError(`"${key}" must be an object`);
  }

  return section;
}

function readPrompt(section, label) {
  const value = section.systemPrompt;

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string') {
    throw new SettingsValidationError(`"${label}.systemPrompt" must be a string`);
  }

  const text = cleanPrompt(value);

  if (text.length > MAX_PROMPT_LENGTH) {
    throw new SettingsValidationError(
      `"${label}.systemPrompt" is ${text.length} characters; the limit is ${MAX_PROMPT_LENGTH}`
    );
  }

  return text;
}

export class SettingsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.settings = defaultSettings();
    // Saves run one at a time so two quick updates can never interleave on disk.
    this.queue = Promise.resolve();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      this.settings = sanitize(JSON.parse(raw));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error(
          `[${new Date().toISOString()}] [SETTINGS] Could not read ${this.filePath}, using defaults: ${error.message}`
        );
      }

      this.settings = defaultSettings();
    }
  }

  get() {
    return structuredClone(this.settings);
  }

  /**
   * Partial update: any field left out keeps its current value. Validation
   * happens before anything is written, and the in-memory copy only changes
   * once the file has been saved.
   */
  update(patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new SettingsValidationError('The request body must be a JSON object');
    }

    const chat = readSection(patch, 'chat');
    const api = readSection(patch, 'api');

    const chatPrompt = readPrompt(chat, 'chat');
    const apiPrompt = readPrompt(api, 'api');

    if (api.mode !== undefined && !API_PROMPT_MODES.includes(api.mode)) {
      throw new SettingsValidationError(`"api.mode" must be one of: ${API_PROMPT_MODES.join(', ')}`);
    }

    const run = this.queue.then(async () => {
      const next = {
        chat: {
          systemPrompt: chatPrompt ?? this.settings.chat.systemPrompt
        },
        api: {
          systemPrompt: apiPrompt ?? this.settings.api.systemPrompt,
          mode: api.mode ?? this.settings.api.mode
        },
        updatedAt: new Date().toISOString()
      };

      await this.persist(next);
      this.settings = next;

      return this.get();
    });

    this.queue = run.catch(() => {});

    return run;
  }

  async persist(settings) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });

    // Write-then-rename so a crash mid-write cannot leave a half-written file.
    const tempPath = `${this.filePath}.tmp`;

    await fs.writeFile(tempPath, JSON.stringify(settings, null, 2), 'utf8');
    await fs.rename(tempPath, this.filePath);
  }
}
