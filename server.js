import express from 'express';
import path from 'path';
import { AiModeClient } from './aimodeClient.js';
import { createOpenAiRouter, sendUsageLimitError, sendSessionExpiredError } from './openaiRoutes.js';
import { UsageLimitError, SessionExpiredError } from './aimodeClient.js';
import { SettingsStore, SettingsValidationError, MAX_PROMPT_LENGTH } from './settingsStore.js';
import { composeChatMessage } from './systemPrompt.js';

function readNonNegativeIntEnv(name, fallback) {
  const value = Number(process.env[name] ?? fallback);

  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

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
    }
  ]
};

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

async function shutdown() {
  console.log('Shutting down Google AI Mode API Wrapper...');

  try {
    await client.close();
  } catch (error) {
    console.error('Error during browser shutdown:', error);
  }

  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
