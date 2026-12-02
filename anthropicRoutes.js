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
import {
  EmptyAnswerError,
  InvalidRequestError,
  STREAM_CHUNK_DELAY_MS,
  STREAM_ARGUMENT_SLICE,
  STREAM_MAX_DURATION_MS,
  STREAM_WORDS_PER_CHUNK,
  askGoogle,
  buildPrompt,
  buildPromptWithSystemPrompt,
  createAuthMiddleware,
  estimateTokens,
  sleep,
  splitIntoStreamChunks
} from './openaiRoutes.js';
import { normalizeTools, parseToolCalls } from './toolBridge.js';

// Anthropic Messages API (what Claude Code speaks) on top of Google AI Mode.
// The request is converted to the same OpenAI-style messages the /v1/chat/completions route
// uses, so prompt flattening, system prompts, chunking and tool calling are shared.

const DEFAULT_MODEL_NAME = 'google-ai-mode';

// Claude Code sends a one-token "quota" request at startup. Answering it here saves a Google
// request (and a browser tab) per launch. Set ANTHROPIC_ANSWER_PROBES=false to send them on.
const SHORT_CIRCUIT_PROBES = String(process.env.ANTHROPIC_ANSWER_PROBES ?? 'true').toLowerCase() !== 'false';

// ------------------------------------------------------------------- errors

function sendAnthropicError(res, status, type, message, extra = {}) {
  res.status(status).json({
    type: 'error',
    error: { type, message, ...extra }
  });
}

const rejectAnthropicAuth = (res) =>
  sendAnthropicError(res, 401, 'authentication_error', 'invalid x-api-key');

function handleAnthropicError(res, error) {
  // Once a stream has started the status line is gone; just close the connection.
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

  if (error instanceof InvalidRequestError) {
    return sendAnthropicError(res, 400, 'invalid_request_error', error.message);
  }

  if (error instanceof QueueFullError) {
    return sendAnthropicError(res, 429, 'rate_limit_error', error.message);
  }

  if (error instanceof UsageLimitError) {
    const retryAfter = error.retryAfterSeconds();

    res.set('Retry-After', String(retryAfter));

    return sendAnthropicError(res, 429, 'rate_limit_error', error.message);
  }

  if (error instanceof SessionExpiredError) {
    res.set('Retry-After', '30');

    return sendAnthropicError(res, 529, 'overloaded_error', error.message);
  }

  if (error instanceof CaptchaRequiredError) {
    return sendAnthropicError(res, 503, 'api_error', error.message);
  }

  if (error instanceof MessageTooLongError) {
    // Claude Code recognises this wording and compacts the conversation.
    return sendAnthropicError(
      res,
      400,
      'invalid_request_error',
      'prompt is too long: Google AI Mode rejected the message as too long. Shorten the conversation and send it again.'
    );
  }

  if (error instanceof CompletionTimeoutError) {
    return sendAnthropicError(res, 504, 'api_error', error.message);
  }

  if (error instanceof EmptyAnswerError || error instanceof GenerationFailedError) {
    return sendAnthropicError(res, 502, 'api_error', error.message);
  }

  console.error(`[${new Date().toISOString()}] [ANTHROPIC_ROUTE] ${error.stack || error.message}`);

  return sendAnthropicError(res, 500, 'api_error', error.message);
}

// ------------------------------------------------------------ request mapping

function blocksOf(content) {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }

  return Array.isArray(content) ? content.filter((block) => block && typeof block === 'object') : [];
}

function textOf(content) {
  return blocksOf(content)
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function toolResultText(block) {
  const text = textOf(block.content);
  const body = text || (typeof block.content === 'string' ? block.content : '');

  return block.is_error === true ? `Error: ${body}`.trim() : body;
}

// Anthropic ids look like toolu_..., the shared parser makes call_...; keep both directions stable.
const toAnthropicToolId = (id) => (String(id).startsWith('toolu_') ? id : `toolu_${String(id).replace(/^call_/, '')}`);

/**
 * Turns an Anthropic request body into OpenAI-style messages: `system` becomes a system message,
 * tool_use blocks become assistant tool_calls, tool_result blocks become tool messages.
 * Images and thinking blocks are dropped, as the OpenAI route drops non-text parts.
 */
export function toOpenAiMessages(body) {
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    throw new InvalidRequestError('messages: Field required (must be a non-empty array).');
  }

  const messages = [];
  const systemText = textOf(body.system).trim();

  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }

  for (const message of body.messages) {
    if (!message || typeof message !== 'object') {
      continue;
    }

    // Be lenient about roles: some clients put system/developer or tool messages in the list.
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message.content).trim();

      if (text) {
        messages.push({ role: 'system', content: text });
      }

      continue;
    }

    if (message.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: message.tool_call_id, content: textOf(message.content) });
      continue;
    }

    if (message.role !== 'user' && message.role !== 'assistant') {
      console.error(
        `[${new Date().toISOString()}] [ANTHROPIC_ROLES] unexpected role ${JSON.stringify(message.role)};` +
        ` roles=${JSON.stringify(body.messages.map((item) => item?.role ?? null))}` +
        ` keys=${JSON.stringify(Object.keys(message))}`
      );

      throw new InvalidRequestError(
        `messages: unsupported role ${JSON.stringify(message.role ?? null)} (expected 'user' or 'assistant').`
      );
    }

    const blocks = blocksOf(message.content);

    if (message.role === 'assistant') {
      const toolCalls = blocks
        .filter((block) => block.type === 'tool_use' && typeof block.name === 'string')
        .map((block) => ({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) }
        }));

      const entry = { role: 'assistant', content: textOf(blocks) };

      if (toolCalls.length > 0) {
        entry.tool_calls = toolCalls;
      }

      messages.push(entry);
      continue;
    }

    for (const block of blocks.filter((item) => item.type === 'tool_result')) {
      messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: toolResultText(block) });
    }

    const userText = textOf(blocks.filter((item) => item.type !== 'tool_result'));

    messages.push({ role: 'user', content: userText });
  }

  return messages;
}

function toolsFromBody(body) {
  if (body?.tool_choice?.type === 'none') {
    return [];
  }

  const list = Array.isArray(body?.tools) ? body.tools : [];

  return normalizeTools(
    list
      .filter((tool) => tool && typeof tool.name === 'string')
      .map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.input_schema }
      }))
  );
}

// -------------------------------------------------------------- response mapping

const newMessageId = () => `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;

function buildContentBlocks(answer, toolCalls) {
  const content = [];

  if (typeof answer === 'string' && answer.trim()) {
    content.push({ type: 'text', text: answer });
  }

  for (const call of toolCalls) {
    let input = {};

    try {
      input = JSON.parse(call.function.arguments);
    } catch {
      // arguments were validated by the parser; fall back to an empty object
    }

    content.push({ type: 'tool_use', id: toAnthropicToolId(call.id), name: call.function.name, input });
  }

  return content;
}

async function sendAnthropicStream(res, { id, model, content, stopReason, usage }) {
  let clientGone = false;
  const markGone = () => {
    clientGone = true;
  };

  res.on('close', markGone);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();

  const write = async (payload) => {
    if (clientGone || res.writableEnded) {
      return;
    }

    if (!res.write(payload)) {
      await new Promise((resolve) => {
        res.once('drain', resolve);
        res.once('close', resolve);
      });
    }
  };

  const event = (type, data) => write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

  try {
    await event('message_start', {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: usage.input_tokens, output_tokens: 1 }
      }
    });
    await event('ping', {});

    for (const [index, block] of content.entries()) {
      if (clientGone) {
        return;
      }

      if (block.type === 'text') {
        await event('content_block_start', { index, content_block: { type: 'text', text: '' } });

        const chunks = splitIntoStreamChunks(block.text, STREAM_WORDS_PER_CHUNK);
        // Shrink the pause for very long answers so the total stays bounded.
        const delayMs = chunks.length > 0
          ? Math.min(STREAM_CHUNK_DELAY_MS, STREAM_MAX_DURATION_MS / chunks.length)
          : 0;

        for (const chunk of chunks) {
          if (clientGone) {
            return;
          }

          await event('content_block_delta', { index, delta: { type: 'text_delta', text: chunk } });

          if (delayMs > 0) {
            await sleep(delayMs);
          }
        }
      } else {
        await event('content_block_start', {
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} }
        });

        const json = JSON.stringify(block.input);

        for (let offset = 0; offset < json.length; offset += STREAM_ARGUMENT_SLICE) {
          await event('content_block_delta', {
            index,
            delta: { type: 'input_json_delta', partial_json: json.slice(offset, offset + STREAM_ARGUMENT_SLICE) }
          });
        }
      }

      await event('content_block_stop', { index });
    }

    await event('message_delta', {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: usage.output_tokens }
    });
    await event('message_stop', {});
  } catch (error) {
    console.error(`[${new Date().toISOString()}] [ANTHROPIC_STREAM] ${error.stack || error.message}`);
  } finally {
    res.off('close', markGone);

    if (!res.writableEnded) {
      res.end();
    }
  }
}

// ------------------------------------------------------------------- router

export function createAnthropicRouter({ client, apiKey, modelName = DEFAULT_MODEL_NAME, getApiSettings }) {
  const router = express.Router();
  const authenticate = createAuthMiddleware(apiKey, rejectAnthropicAuth);

  router.use('/v1/messages', authenticate);

  // The model list shares its path with the OpenAI route. Anthropic clients are recognised by
  // their anthropic-version header; everything else falls through to the OpenAI route.
  router.get('/v1/models', (req, res, next) => {
    if (!req.get('anthropic-version')) {
      return next();
    }

    return authenticate(req, res, () => {
      const entry = {
        type: 'model',
        id: modelName,
        display_name: modelName,
        created_at: new Date().toISOString()
      };

      res.json({ data: [entry], has_more: false, first_id: modelName, last_id: modelName });
    });
  });

  // Claude Code asks for a token count before some requests. Counted locally, nothing is sent to Google.
  router.post('/v1/messages/count_tokens', (req, res) => {
    try {
      const body = req.body ?? {};
      const prompt = buildPrompt(toOpenAiMessages(body), toolsFromBody(body));

      return res.json({ input_tokens: estimateTokens(prompt) });
    } catch (error) {
      return handleAnthropicError(res, error);
    }
  });

  router.post('/v1/messages', async (req, res) => {
    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortController.abort(new RequestAbortedError('Client disconnected before completion.'));
      }
    };

    res.on('close', onClientClose);

    try {
      const body = req.body ?? {};

      if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) {
        throw new InvalidRequestError('max_tokens: Field required (must be a positive integer).');
      }

      const model = typeof body.model === 'string' && body.model ? body.model : modelName;
      const messages = toOpenAiMessages(body);
      const tools = toolsFromBody(body);
      const id = newMessageId();

      let content;
      let stopReason = 'end_turn';
      let usage;

      if (SHORT_CIRCUIT_PROBES && body.max_tokens === 1 && tools.length === 0) {
        // Startup probe: answer without opening a tab. The reply is cut at one token, as asked.
        buildPrompt(messages, tools); // still validates the request
        content = [{ type: 'text', text: 'OK' }];
        stopReason = 'max_tokens';
        usage = { input_tokens: 1, output_tokens: 1 };
        console.log(`[${new Date().toISOString()}] [ANTHROPIC] max_tokens=1 probe answered locally`);
      } else {
        const apiSettings = getApiSettings?.();
        const { prompt, systemPrompt } = buildPromptWithSystemPrompt(messages, apiSettings, tools);
        const rawAnswer = await askGoogle(client, prompt, systemPrompt, {
          signal: abortController.signal,
          conversationMessages: messages,
          tools
        });

        let answer = rawAnswer;
        let toolCalls = [];

        if (tools.length > 0) {
          const parsed = parseToolCalls(rawAnswer, tools.map((tool) => tool.name));

          answer = parsed.content;
          toolCalls = parsed.toolCalls;

          console.log(
            `[${new Date().toISOString()}] [TOOL_PARSE] anthropic tools=${tools.length} calls=${toolCalls.length}` +
            ` names=${toolCalls.map((call) => call.function.name).join(',') || '-'}` +
            (parsed.skipped.length
              ? ` skipped=${JSON.stringify(parsed.skipped)} available=${tools.map((tool) => tool.name).join(',')}`
              : '') +
            (toolCalls.length === 0 ? ` replyLength=${rawAnswer.length} reply=${JSON.stringify(rawAnswer.slice(0, 300))}` : '')
          );
        }

        content = buildContentBlocks(answer, toolCalls);

        if (content.length === 0) {
          throw new EmptyAnswerError();
        }

        stopReason = toolCalls.length > 0 ? 'tool_use' : 'end_turn';
        // Google reports no token counts; these are rough character-based estimates.
        usage = { input_tokens: estimateTokens(prompt), output_tokens: estimateTokens(rawAnswer) };
      }

      if (body.stream === true) {
        return await sendAnthropicStream(res, { id, model, content, stopReason, usage });
      }

      return res.json({
        id,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage
      });
    } catch (error) {
      return handleAnthropicError(res, error);
    } finally {
      res.off('close', onClientClose);
    }
  });

  return router;
}
