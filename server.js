import express from 'express';
import path from 'path';
import { AiModeClient } from './aimodeClient.js';
import { createOpenAiRouter, sendUsageLimitError, sendSessionExpiredError } from './openaiRoutes.js';
import { createAnthropicRouter } from './anthropicRoutes.js';
import { UsageLimitError, SessionExpiredError } from './aimodeClient.js';
import { SettingsStore, SettingsValidationError, MAX_PROMPT_LENGTH } from './settingsStore.js';
import { composeChatMessage } from './systemPrompt.js';
import { EnvStore, EnvValidationError, RESTART_EXIT_CODE } from './envStore.js';

function readNonNegativeIntEnv(name, fallback) {
  const value = Number(process.env[name] ?? fallback);

  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

// Lets the web UI tell a restarted server from the one that was already running.
const STARTED_AT = new Date().toISOString();

const app = express();

app.use(express.json({
  limit: '2mb'
}));

app.use(express.static('public'));

const client = new AiModeClient({
  headless: process.env.HEADLESS !== 'false',
  incognito: String(process.env.INCOGNITO ?? '').toLowerCase() === 'true',
  userDataDir: process.env.USER_DATA_DIR || path.resolve('data', 'sessions', 'google-profile'),
  locale: process.env.BROWSER_LOCALE || 'it-IT',
  timezoneId: process.env.BROWSER_TIMEZONE || 'Europe/Rome',
  userAgent: process.env.BROWSER_USER_AGENT || undefined,
  maxConcurrentTabs: Math.max(1, readNonNegativeIntEnv('MAX_CONCURRENT_TABS', 1)),
  minRequestIntervalMs: readNonNegativeIntEnv('MIN_REQUEST_INTERVAL_MS', 2000),
  maxQueueLength: readNonNegativeIntEnv('MAX_QUEUE_LENGTH', 20)
});

await client.init();

const settings = new SettingsStore(process.env.SETTINGS_FILE || path.resolve('data', 'settings.json'));
await settings.load();

const envStore = new EnvStore(path.resolve('.env'));

// Only supervisor.js sets this, and only it can start the server again after an exit.
const CAN_RESTART = process.env.SUPERVISED === '1';
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const ALLOW_REMOTE_ENV_EDIT = String(process.env.ENV_EDIT_ALLOW_REMOTE ?? '').toLowerCase() === 'true';

// The .env file holds secrets and decides how the server runs, so unlike the
// other routes it is limited to this machine unless ENV_EDIT_ALLOW_REMOTE=true.
// The Origin check stops another website from driving it through the browser.
function requireEnvEditAccess(req, res, next) {
  const origin = req.get('origin');

  if (origin) {
    let originHost = null;

    try {
      originHost = new URL(origin).host;
    } catch {
      // A malformed Origin is treated as a mismatch below.
    }

    if (originHost !== req.get('host')) {
      return res.status(403).json({
        error: 'Cross-origin requests to /env are not allowed'
      });
    }
  }

  if (ALLOW_REMOTE_ENV_EDIT || LOOPBACK_ADDRESSES.has(req.socket.remoteAddress)) {
    return next();
  }

  return res.status(403).json({
    error: 'The environment can only be edited from the machine running the server. ' +
      'Set ENV_EDIT_ALLOW_REMOTE=true in the environment to allow other machines.'
  });
}

async function envResponse() {
  return { ...(await envStore.read()), canRestart: CAN_RESTART };
}

// Per-chat bookkeeping for the system prompt. A chat gets the prompt that was
// saved when its first message was sent; later edits only affect new chats.
// Google shows the combined text as the user's turn, so the original text is
// remembered here and shown instead.
const chatMeta = new Map();

function withUserText(turn, meta) {
  if (turn && meta?.systemPrompt && turn.index === 0) {
    return { ...turn, userText: meta.firstUserText };
  }

  return turn;
}

function settingsResponse() {
  return { ...settings.get(), limits: { maxPromptLength: MAX_PROMPT_LENGTH } };
}

const apiSpec = {
  name: 'Google AI Mode API Wrapper',
  version: '0.1.0',
  endpoints: [
    {
      method: 'GET',
      path: '/health',
      description: 'Returns service status and browser environment configuration.'
    },
    {
      method: 'POST',
      path: '/chat/new',
      description: 'Creates a new AI Mode browser tab/session and returns a chatId.'
    },
    {
      method: 'POST',
      path: '/chat/:chatId/message',
      description: 'Sends a message to an existing chat and returns the latest assistant response.',
      body: {
        message: 'string'
      }
    },
    {
      method: 'GET',
      path: '/chat/:chatId/last',
      description: 'Returns the last parsed conversation item for a chat.'
    },
    {
      method: 'GET',
      path: '/chat/:chatId/all',
      description: 'Returns the full parsed conversation for a chat.'
    },
    {
      method: 'GET',
      path: '/v1/models',
      description: 'OpenAI-compatible model list.'
    },
    {
      method: 'POST',
      path: '/v1/chat/completions',
      description: 'OpenAI-compatible, stateless chat completion. Each request uses a fresh tab that is closed afterwards.',
      body: {
        model: 'string (optional)',
        messages: '[{ role, content }]',
        stream: 'boolean (optional)'
      }
    },
    {
      method: 'POST',
      path: '/v1/messages',
      description: 'Anthropic Messages API compatible (for Claude Code). Stateless, supports system, tools and stream. Accepts x-api-key or Bearer auth.',
      body: {
        model: 'string (optional)',
        max_tokens: 'integer',
        system: 'string | [{ type: "text", text }] (optional)',
        messages: '[{ role, content }]',
        tools: '[{ name, description, input_schema }] (optional)',
        stream: 'boolean (optional)'
      }
    },
    {
      method: 'POST',
      path: '/v1/messages/count_tokens',
      description: 'Anthropic-compatible token estimate (characters / 4). Nothing is sent to Google.'
    },
    {
      method: 'DELETE',
      path: '/chat/:chatId',
      description: 'Closes the browser tab associated with the chat and removes it from memory.'
    },
    {
      method: 'GET',
      path: '/settings',
      description: 'Returns the saved system prompts for the web chat and for the /v1 API.'
    },
    {
      method: 'PUT',
      path: '/settings',
      description: 'Saves system prompts. Partial updates are allowed; omitted fields keep their value.',
      body: {
        chat: '{ systemPrompt: string } (optional)',
        api: '{ systemPrompt: string, mode: "always" | "if_missing" } (optional)'
      }
    },
    {
      method: 'GET',
      path: '/env',
      description: 'Returns the editable .env variables, what is saved and what the running server uses. Local machine only. Secrets are never returned.'
    },
    {
      method: 'PUT',
      path: '/env',
      description: 'Writes variables to the .env file. A null or empty value removes the variable. Changes apply after a restart.',
      body: {
        values: '{ KEY: string | null }'
      }
    },
    {
      method: 'POST',
      path: '/env/restart',
      description: 'Restarts the server so saved .env changes apply. Only works when started with npm start.'
    }
  ]
};

app.use(createAnthropicRouter({
  client,
  apiKey: process.env.API_KEY || undefined,
  modelName: process.env.OPENAI_MODEL_NAME || undefined,
  getApiSettings: () => settings.get().api
}));

app.use(createOpenAiRouter({
  client,
  apiKey: process.env.API_KEY || undefined,
  modelName: process.env.OPENAI_MODEL_NAME || undefined,
  getApiSettings: () => settings.get().api
}));

app.get('/api', (_req, res) => {
  res.json(apiSpec);
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    startedAt: STARTED_AT,
    browserLocale: process.env.BROWSER_LOCALE || 'it-IT',
    browserTimezone: process.env.BROWSER_TIMEZONE || 'Europe/Rome',
    headless: process.env.HEADLESS !== 'false',
    userAgent: process.env.BROWSER_USER_AGENT || undefined
  });
});

app.get('/settings', (_req, res) => {
  res.json(settingsResponse());
});

app.put('/settings', async (req, res) => {
  try {
    await settings.update(req.body);

    res.json(settingsResponse());
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      return res.status(400).json({
        error: error.message
      });
    }

    console.error(`[${new Date().toISOString()}] [SETTINGS] ${error.stack || error.message}`);

    res.status(500).json({
      error: 'Could not save settings'
    });
  }
});

app.use('/env', requireEnvEditAccess);

app.get('/env', async (_req, res) => {
  try {
    res.json(await envResponse());
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [ENV] ${error.stack || error.message}`);

    res.status(500).json({
      error: 'Could not read the .env file'
    });
  }
});

app.put('/env', async (req, res) => {
  try {
    await envStore.update(req.body?.values);

    res.json(await envResponse());
  } catch (error) {
    if (error instanceof EnvValidationError) {
      return res.status(400).json({
        error: error.message
      });
    }

    console.error(`[${new Date().toISOString()}] [ENV] ${error.stack || error.message}`);

    res.status(500).json({
      error: 'Could not save the .env file'
    });
  }
});

app.post('/env/restart', (_req, res) => {
  if (!CAN_RESTART) {
    return res.status(409).json({
      error: 'Restart is only available when the server was started with "npm start". Stop it and start it again by hand.'
    });
  }

  res.status(202).json({
    restarting: true
  });

  // Wait until the reply has gone out, otherwise the page would see a dropped connection.
  res.once('finish', () => {
    shutdown(RESTART_EXIT_CODE);
  });
});

app.post('/chat/new', async (_req, res) => {
  try {
    const result = await client.newChat();

    chatMeta.set(result.chatId, { started: false, systemPrompt: '', firstUserText: '' });

    res.json(result);
  } catch (error) {
    if (error instanceof UsageLimitError) {
      return sendUsageLimitError(res, error);
    }

    if (error instanceof SessionExpiredError) {
      return sendSessionExpiredError(res, error);
    }

    res.status(500).json({
      error: error.message
    });
  }
});

app.post('/chat/:chatId/message', async (req, res) => {
  try {
    const { chatId } = req.params;

    const { message } = req.body;

    if (typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({
        error: 'The "message" field must be a non-empty string'
      });
    }

    const meta = chatMeta.get(chatId) ?? { started: false, systemPrompt: '', firstUserText: '' };
    const systemPrompt = meta.started ? '' : settings.get().chat.systemPrompt;

    if (!meta.started) {
      console.log(
        `[${new Date().toISOString()}] [SYSTEM_PROMPT] chat saved=${settings.get().chat.systemPrompt ? `${systemPrompt.length} chars` : 'none'} applied=${Boolean(systemPrompt)}`
      );
    }

    const result = await client.sendMessage(chatId, composeChatMessage(systemPrompt, message));

    if (!meta.started) {
      meta.started = true;
      meta.systemPrompt = systemPrompt;
      meta.firstUserText = message;
      chatMeta.set(chatId, meta);
    }

    res.json({
      chatId,
      ...result,
      lastMessage: withUserText(result.lastMessage, meta),
      systemPromptApplied: Boolean(meta.systemPrompt)
    });
  } catch (error) {
    if (error instanceof UsageLimitError) {
      return sendUsageLimitError(res, error);
    }

    if (error instanceof SessionExpiredError) {
      return sendSessionExpiredError(res, error);
    }

    res.status(500).json({
      error: error.message
    });
  }
});

app.get('/chat/:chatId/last', async (req, res) => {
  try {
    const { chatId } = req.params;

    const lastMessage = await client.readLastMessage(chatId);

    res.json({
      chatId,
      lastMessage: withUserText(lastMessage, chatMeta.get(chatId))
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.get('/chat/:chatId/all', async (req, res) => {
  try {
    const { chatId } = req.params;

    const conversation = await client.readConversation(chatId);
    const meta = chatMeta.get(chatId);

    res.json({
      chatId,
      conversation: conversation.map((turn) => withUserText(turn, meta))
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.delete('/chat/:chatId', async (req, res) => {
  try {
    const { chatId } = req.params;

    const result = await client.closeChat(chatId);

    chatMeta.delete(chatId);

    res.json(result);
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

const port = Number(process.env.PORT || 3000);
// 0.0.0.0 keeps Docker port publishing working; set HOST=127.0.0.1 for local-only access.
const host = process.env.HOST || '0.0.0.0';

app.listen(port, host, () => {
  console.log(`Google AI Mode API Wrapper listening on ${host}:${port}`);
});

let shuttingDown = false;

async function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  console.log('Shutting down Google AI Mode API Wrapper...');

  try {
    await client.close();
  } catch (error) {
    console.error('Error during browser shutdown:', error);
  }

  process.exit(exitCode);
}

// Wrapped so the signal name Node passes in is not mistaken for an exit code.
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
