import crypto from 'crypto';
import express from 'express';
import {
  CaptchaRequiredError,
  CompletionTimeoutError,
  GenerationFailedError,
  MessageTooLongError,
  RequestAbortedError,
  SessionExpiredError,
  UsageLimitError
} from './aimodeClient.js';
import { QueueFullError } from './requestLimiter.js';
import { applyApiSystemPrompt } from './systemPrompt.js';
import {
  formatToolCalls,
  formatToolResult,
  normalizeTools,
  parseToolCalls,
  renderToolsBlock
} from './toolBridge.js';

const DEFAULT_MODEL_NAME = 'google-ai-mode';
const MODEL_OWNER = 'google';
const CHARS_PER_TOKEN_ESTIMATE = 4;

// Google AI Mode has no role-based API, so multi-turn input is flattened into a
// single transcript prompt.
const TRANSCRIPT_HEADER =
  'Below is a conversation transcript. Reply as the assistant to the final user message.';
// Used when the transcript has System lines, so Google reads them as instructions.
const TRANSCRIPT_HEADER_WITH_SYSTEM =
  'Below is a conversation transcript. Follow the System instructions and reply as the assistant to the final user message.';

// Used when tools were sent: the FUNCTION CALLING section follows the transcript.
const TRANSCRIPT_HEADER_WITH_TOOLS =
  'Below is a conversation transcript followed by a FUNCTION CALLING section. Follow the System instructions and the FUNCTION CALLING rules, then reply as the assistant to the final message.';

const ROLE_LABELS = {
  system: 'System',
  developer: 'System',
  user: 'User',
  assistant: 'Assistant',
  tool: 'Tool',
  function: 'Tool'
};

export class InvalidRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidRequestError';
  }
}

export class EmptyAnswerError extends Error {
  constructor() {
    super('Google AI Mode returned an empty answer');
    this.name = 'EmptyAnswerError';
  }
}

function sendError(res, status, message, type, code, extra = {}) {
  res.status(status).json({
    error: { message, type, param: null, code, ...extra }
  });
}

// 429 + Retry-After tells the caller (e.g. Hermes) to stop and wait instead of retrying.
export function sendUsageLimitError(res, error) {
  const retryAfter = error.retryAfterSeconds();

  res.set('Retry-After', String(retryAfter));

  return sendError(res, 429, error.message, 'rate_limit_error', 'usage_limit_reached', {
    retry_after_seconds: retryAfter,
    resets_at: new Date(error.resetAt).toISOString(),
    reset_time_estimated: !error.resetTimeKnown,
    notice: error.notice
  });
}

// 503 + Retry-After: transient, retry shortly (the wrapper already retried once itself).
export function sendSessionExpiredError(res, error) {
  res.set('Retry-After', '30');

  return sendError(res, 503, error.message, 'server_error', 'session_expired', {
    retry_after_seconds: 30,
    notice: error.notice
  });
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

const rejectOpenAiAuth = (res) =>
  sendError(res, 401, 'Incorrect API key provided.', 'invalid_request_error', 'invalid_api_key');

// Accepts "Authorization: Bearer <key>" (OpenAI clients) or "x-api-key: <key>" (Anthropic clients).
export function createAuthMiddleware(apiKey, reject = rejectOpenAiAuth) {
  if (!apiKey) {
    return (_req, _res, next) => next();
  }

  const expectedDigest = sha256(apiKey);

  return (req, res, next) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const provided = bearer ?? req.get('x-api-key');

    // Comparing fixed-length digests keeps the comparison constant-time.
    if (provided && crypto.timingSafeEqual(sha256(provided), expectedDigest)) {
      return next();
    }

    return reject(res);
  };
}

function extractText(content) {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }

  return '';
}

export function buildPrompt(messages, tools = []) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new InvalidRequestError("'messages' must be a non-empty array.");
  }

  const toolNamesById = new Map();

  const turns = messages.map((message) => {
    if (typeof message?.role !== 'string') {
      throw new InvalidRequestError("Each message must have a string 'role'.");
    }

    let text = extractText(message.content).trim();

    // Earlier tool calls and their results are replayed in the same text format
    // the model is asked to produce, so the conversation stays consistent.
    if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      for (const call of message.tool_calls) {
        toolNamesById.set(call?.id, call?.function?.name);
      }

      const calls = formatToolCalls(message.tool_calls);
      text = text ? `${text}\n${calls}` : calls;
    }

    if (message.role === 'tool' || message.role === 'function') {
      text = formatToolResult(message.name ?? toolNamesById.get(message.tool_call_id), text);
    }

    return { role: message.role, text };
  }).filter((turn) => turn.text.length > 0);

  if (turns.length === 0) {
    throw new InvalidRequestError('No text content found in messages.');
  }

  const hasTools = tools.length > 0;

  // A lone user message is sent verbatim so simple prompts behave naturally.
  if (!hasTools && turns.length === 1 && turns[0].role === 'user') {
    return turns[0].text;
  }

  const lines = turns.map((turn) => `${ROLE_LABELS[turn.role] ?? 'User'}: ${turn.text}`);
  const hasSystemTurn = turns.some((turn) => ROLE_LABELS[turn.role] === 'System');
  const header = hasTools
    ? TRANSCRIPT_HEADER_WITH_TOOLS
    : hasSystemTurn ? TRANSCRIPT_HEADER_WITH_SYSTEM : TRANSCRIPT_HEADER;
  const body = `${header}\n\n${lines.join('\n\n')}`;

  return hasTools ? `${body}\n\n${renderToolsBlock(tools)}` : body;
}

// The client's own messages are validated first, so adding the saved system
// prompt can never turn an invalid request into a valid-looking one.
// Returns the prompt to send and the saved system prompt that was added to it ('' when
// none was), so a chunked prompt can repeat it in its final part.
export function buildPromptWithSystemPrompt(messages, apiSettings, tools) {
  const clientPrompt = buildPrompt(messages, tools);
  const withSystemPrompt = applyApiSystemPrompt(messages, apiSettings);

  if (withSystemPrompt === messages) {
    return { prompt: clientPrompt, systemPrompt: '' };
  }

  return {
    prompt: buildPrompt(withSystemPrompt, tools),
    systemPrompt: withSystemPrompt[0].content
  };
}

export function estimateTokens(text) {
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

// Google AI Mode only gives us the finished answer, so streaming is simulated:
// the answer is cut into small pieces and written out with a short pause between
// them. Joining every piece gives back the original text byte for byte, so
// spaces, indentation and blank lines (markdown, code blocks) are untouched.
export const STREAM_CHUNK_DELAY_MS = readNonNegativeInt(process.env.STREAM_CHUNK_DELAY_MS, 15);
export const STREAM_WORDS_PER_CHUNK = Math.max(1, readNonNegativeInt(process.env.STREAM_WORDS_PER_CHUNK, 1));
// Upper bound for the whole simulated stream, so long answers do not drag on.
export const STREAM_MAX_DURATION_MS = readNonNegativeInt(process.env.STREAM_MAX_DURATION_MS, 8000);

function readNonNegativeInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

// Splits text into word-sized pieces the way a tokenizer would: leading
// whitespace (spaces, tabs, newlines) stays attached to the word that follows,
// and any trailing whitespace becomes the last piece.
// Invariant: pieces.join('') === text.
export function splitIntoStreamChunks(text, wordsPerChunk = 1) {
  const words = text.match(/\s*\S+|\s+$/g) ?? [];

  if (wordsPerChunk <= 1) {
    return words;
  }

  const chunks = [];

  for (let i = 0; i < words.length; i += wordsPerChunk) {
    chunks.push(words.slice(i, i + wordsPerChunk).join(''));
  }

  return chunks;
}

export const STREAM_ARGUMENT_SLICE = 32;

// Google sometimes answers with its search-engine fallback instead of a reply.
const NO_RESPONSE_PATTERN = /no response available for this search|try asking something else/i;
const NO_RESPONSE_RETRIES = readNonNegativeInt(process.env.NO_RESPONSE_RETRIES, 1);

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Keeps the client's stale-stream watchdog quiet while Google is working. 0 turns it off.
const STREAM_HEARTBEAT_MS = readNonNegativeInt(process.env.STREAM_HEARTBEAT_MS, 20000);

// Opens the SSE response straight away. Until finish() or fail(), no finish_reason is
// sent, so the client knows the reply is not complete.
function openStream(res, { id, created, model }) {
  const isOpen = () => !res.writableEnded && !res.destroyed;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Stops nginx-style proxies from buffering the stream.
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();

  const write = async (payload) => {
    if (!isOpen()) {
      return;
    }

    if (!res.write(payload)) {
      // Respect backpressure instead of queueing the whole answer in memory.
      await new Promise((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };

        res.once('drain', done);
        res.once('close', done);
      });
    }
  };

  const chunkPayload = (delta, finishReason) =>
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    })}\n\n`;

  const writeChunk = (delta, finishReason) => write(chunkPayload(delta, finishReason));

  writeChunk({ role: 'assistant', content: '' }, null);

  // An empty delta rather than an SSE comment: SDK parsers drop comments.
  const heartbeat = STREAM_HEARTBEAT_MS > 0
    ? setInterval(() => {
      if (isOpen() && !res.writableNeedDrain) {
        res.write(chunkPayload({ content: '' }, null));
      }
    }, STREAM_HEARTBEAT_MS)
    : null;
  const stopHeartbeat = () => clearInterval(heartbeat);

  res.once('close', stopHeartbeat);

  const end = () => {
    stopHeartbeat();

    if (!res.writableEnded) {
      res.end();
    }
  };

  return {
    interim: (text) => writeChunk({ content: text }, null),

    // The HTTP status is already 200, so the error travels inside the stream.
    // OpenAI SDKs raise an exception when they read a data event with "error".
    async fail(error) {
      if (!(error instanceof RequestAbortedError)) {
        const { message, type, code, extra } = describeError(error);

        console.error(`[${new Date().toISOString()}] [OPENAI_STREAM] ${code}: ${message}`);
        await write(`data: ${JSON.stringify({ error: { message, type, param: null, code, ...extra } })}\n\n`);
      }

      end();
    },

    async finish({ content, toolCalls = [], usage }) {
      stopHeartbeat();

      try {
        const chunks = splitIntoStreamChunks(content ?? '', STREAM_WORDS_PER_CHUNK);
        // Shrink the pause for very long answers so the total stays bounded.
        const delayMs = chunks.length > 0
          ? Math.min(STREAM_CHUNK_DELAY_MS, STREAM_MAX_DURATION_MS / chunks.length)
          : 0;

        for (const chunk of chunks) {
          if (!isOpen()) {
            return;
          }

          await writeChunk({ content: chunk }, null);

          if (delayMs > 0) {
            await sleep(delayMs);
          }
        }

        // Tool calls follow the OpenAI streaming shape: a header delta with the id
        // and name, then the JSON arguments in slices.
        for (const [index, call] of toolCalls.entries()) {
          if (!isOpen()) {
            return;
          }

          await writeChunk(
            {
              tool_calls: [
                { index, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }
              ]
            },
            null
          );

          const args = call.function.arguments;

          for (let offset = 0; offset < args.length; offset += STREAM_ARGUMENT_SLICE) {
            await writeChunk(
              { tool_calls: [{ index, function: { arguments: args.slice(offset, offset + STREAM_ARGUMENT_SLICE) } }] },
              null
            );
          }
        }

        await writeChunk({}, toolCalls.length > 0 ? 'tool_calls' : 'stop');

        if (usage) {
          // OpenAI sends usage as a final chunk with empty choices when the client
          // asks for it via stream_options.include_usage.
          await write(
            `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`
          );
        }

        await write('data: [DONE]\n\n');
      } catch (error) {
        console.error(`[${new Date().toISOString()}] [OPENAI_STREAM] ${error.stack || error.message}`);
      } finally {
        end();
      }
    }
  };
}

// Asks Google, retrying once when it answers with its search fallback. Throws EmptyAnswerError
// when there is still nothing usable. Shared by the OpenAI and Anthropic routes.
export async function askGoogle(client, prompt, systemPrompt = '', options = {}) {
  let rawAnswer = '';

  for (let attempt = 0; attempt <= NO_RESPONSE_RETRIES; attempt++) {
    const lastMessage = await client.ask(prompt, { systemPrompt, ...options });
    rawAnswer = lastMessage?.botText?.trim() ?? '';

    // A request paused for a newer steering request ends with a short normal reply; the steering
    // request carries the real answer, so there is nothing to retry here.
    if (lastMessage?.superseded) {
      break;
    }

    const noAnswer = !rawAnswer || (rawAnswer.length < 200 && NO_RESPONSE_PATTERN.test(rawAnswer));

    if (!noAnswer || attempt === NO_RESPONSE_RETRIES) {
      break;
    }

    console.log(
      `[${new Date().toISOString()}] [RETRY] Google gave no usable answer (attempt ${attempt + 1}): ${JSON.stringify(rawAnswer.slice(0, 120))}`
    );
  }

  if (!rawAnswer) {
    throw new EmptyAnswerError();
  }

  return rawAnswer;
}

function describeError(error) {
  const make = (status, type, code, message = error.message, extra = {}) => ({ status, type, code, message, extra });

  if (error instanceof InvalidRequestError) {
    return make(400, 'invalid_request_error', 'invalid_request');
  }

  if (error instanceof QueueFullError) {
    return make(429, 'rate_limit_error', 'queue_full');
  }

  if (error instanceof UsageLimitError) {
    return make(429, 'rate_limit_error', 'usage_limit_reached', error.message, {
      retry_after_seconds: error.retryAfterSeconds()
    });
  }

  if (error instanceof SessionExpiredError) {
    return make(503, 'server_error', 'session_expired', error.message, { retry_after_seconds: 30 });
  }

  if (error instanceof CaptchaRequiredError) {
    return make(503, 'server_error', 'captcha_required');
  }

  if (error instanceof MessageTooLongError) {
    // Worded like OpenAI's context overflow error so clients that recognise it
    // can shorten or compact the conversation and send it again.
    return make(
      400,
      'invalid_request_error',
      'context_length_exceeded',
      "This model's maximum context length was exceeded: Google AI Mode rejected the message as too long. Shorten the conversation and send it again."
    );
  }

  if (error instanceof CompletionTimeoutError) {
    return make(504, 'server_error', 'timeout');
  }

  if (error instanceof EmptyAnswerError) {
    return make(502, 'server_error', 'empty_answer');
  }

  if (error instanceof GenerationFailedError) {
    return make(502, 'server_error', 'generation_failed');
  }

  return make(500, 'server_error', 'internal_error');
}

function handleError(res, error) {
  if (res.headersSent) {
    if (!res.writableEnded) {
      res.end();
    }

    return undefined;
  }

  if (error instanceof RequestAbortedError) {
    if (!res.writableEnded) {
      res.status(499).end();
    }

    return undefined;
  }

  // These two carry extra headers and fields.
  if (error instanceof UsageLimitError) {
    return sendUsageLimitError(res, error);
  }

  if (error instanceof SessionExpiredError) {
    return sendSessionExpiredError(res, error);
  }

  const { status, message, type, code } = describeError(error);

  if (code === 'internal_error') {
    console.error(`[${new Date().toISOString()}] [OPENAI_ROUTE] ${error.stack || error.message}`);
  }

  return sendError(res, status, message, type, code);
}

export function createOpenAiRouter({ client, apiKey, modelName = DEFAULT_MODEL_NAME, getApiSettings }) {
  const router = express.Router();

  router.use('/v1', createAuthMiddleware(apiKey));

  // Lets a caller check whether requests are currently paused. DELETE ends the pause early.
  router.get('/v1/limit', (_req, res) => {
    res.json(client.getLimitStatus());
  });

  router.delete('/v1/limit', (_req, res) => {
    client.clearLimit();
    res.json(client.getLimitStatus());
  });

  router.get('/v1/models', (_req, res) => {
    res.json({
      object: 'list',
      data: [
        {
          id: modelName,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: MODEL_OWNER
        }
      ]
    });
  });

  router.post('/v1/chat/completions', async (req, res) => {
    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortController.abort(new RequestAbortedError('Client disconnected before completion.'));
      }
    };

    res.on('close', onClientClose);

    let stream = null;

    try {
      const body = req.body ?? {};
      const tools = body.tool_choice === 'none' ? [] : normalizeTools(body.tools, body.functions);
      const apiSettings = getApiSettings?.();
      const { prompt, systemPrompt } = buildPromptWithSystemPrompt(body.messages, apiSettings, tools);

      console.log(
        `[${new Date().toISOString()}] [SYSTEM_PROMPT] api saved=${apiSettings?.systemPrompt ? `${apiSettings.systemPrompt.length} chars` : 'none'}` +
        ` mode=${apiSettings?.mode ?? '-'} applied=${Boolean(systemPrompt)}`
      );

      const id = `chatcmpl-${crypto.randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      const model = typeof body.model === 'string' && body.model ? body.model : modelName;

      if (body.stream === true) {
        // Checked first so an active usage limit still returns a real 429.
        client.assertNotLimited?.();
        stream = openStream(res, { id, created, model });
      }

      const rawAnswer = await askGoogle(client, prompt, systemPrompt, {
        signal: abortController.signal,
        conversationMessages: body.messages,
        tools,
        onInterim: stream?.interim
      });

      let answer = rawAnswer;
      let toolCalls = [];

      if (tools.length > 0) {
        const parsed = parseToolCalls(rawAnswer, tools.map((tool) => tool.name));

        answer = parsed.content;
        toolCalls = parsed.toolCalls;

        // Shows at a glance whether Google followed the call format. When Google
        // wrote tool-call markup that could not be used, log much more of it.
        const hasMarkup = /<(tool_call|function_call)/i.test(rawAnswer);

        console.log(
          `[${new Date().toISOString()}] [TOOL_PARSE] tools=${tools.length} calls=${toolCalls.length}` +
          ` names=${toolCalls.map((call) => call.function.name).join(',') || '-'}` +
          (parsed.skipped.length
            ? ` skipped=${JSON.stringify(parsed.skipped)} available=${tools.map((tool) => tool.name).join(',')}`
            : '') +
          (toolCalls.length === 0
            ? ` replyLength=${rawAnswer.length} reply=${JSON.stringify(rawAnswer.slice(0, hasMarkup ? 3000 : 300))}`
            : '')
        );
      }

      const promptTokens = estimateTokens(prompt);
      const completionTokens = estimateTokens(rawAnswer);
      // Google reports no token counts; these are rough character-based estimates.
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens
      };

      if (stream) {
        return await stream.finish({
          content: answer,
          toolCalls,
          usage: body.stream_options?.include_usage === true ? usage : null
        });
      }

      const message = { role: 'assistant', content: answer };

      if (toolCalls.length > 0) {
        message.tool_calls = toolCalls;
      }

      return res.json({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop'
          }
        ],
        usage
      });
    } catch (error) {
      return stream ? await stream.fail(error) : handleError(res, error);
    } finally {
      res.off('close', onClientClose);
    }
  });

  return router;
}
