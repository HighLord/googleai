# Google AI Mode API Wrapper

A lightweight local wrapper for Google AI Mode using Node.js, Express and Playwright.

It exposes a small HTTP API and a simple web UI for creating Google AI Mode chats, sending prompts and reading responses.

> This project does not use an official Google AI Mode API.  
> It automates a Chromium browser session with Playwright.

## Features

- Local HTTP API
- Web UI at `http://localhost:3000`
- Multiple chat sessions
- Settings page with separate system prompts for the web chat and for the API
- Docker support
- Configurable browser locale, timezone and headless mode

## How it works

```text
Client / Web UI
      ↓
Express server
      ↓
Playwright
      ↓
Chromium
      ↓
Google AI Mode
```

## Quick start

```bash
docker compose up --build
```

Then open:

```text
http://localhost:3000
```

Health check:

```bash
curl http://localhost:3000/health
```

## API

The available endpoints are shown in the web UI and exposed at:

```text
http://localhost:3000/api
```

Main endpoints:

```text
GET    /health
GET    /api
POST   /chat/new
POST   /chat/:chatId/message
GET    /chat/:chatId/last
GET    /chat/:chatId/all
DELETE /chat/:chatId
```

## OpenAI-compatible API

Stateless endpoints that work with OpenAI clients (set the base URL to `http://localhost:3000/v1`):

```
GET  /v1/models
POST /v1/chat/completions
```

Each request opens a fresh AI Mode tab, sends the flattened `messages`, returns the answer and closes the tab.
`temperature` and `max_tokens` are accepted but ignored. `tools` are bridged through text (see Tool calling below). `usage` is a rough estimate.
`stream: true` gives simulated streaming: Google only returns the finished answer, so the server cuts it into word-sized pieces and sends them as SSE `delta` chunks with a short pause between them. Spaces, newlines and indentation are preserved exactly. `stream_options.include_usage` is supported.
If Google shows a CAPTCHA the API returns `503` with code `captcha_required`; run with `HEADLESS=false` and solve it in the browser window.

## Tool calling

Google AI Mode has no function calling, so it is emulated in text. When a request carries `tools`, the prompt gets a compact `<tools>` list plus a rule block asking for replies in the Hermes format (`<tool_call>{"name": ..., "arguments": {...}}</tool_call>`). The reply is parsed tolerantly (unescaped Windows backslashes, raw newlines, trailing commas, unclosed tags, code fences, fuzzy tool names, unknown names rejected) and returned as real `tool_calls` with `finish_reason: "tool_calls"`, streamed or not. Earlier `assistant.tool_calls` and `tool` messages are replayed to Google as `<tool_call>` / `<tool_response>` text. The prompt also asks Google to write `<`, `>` and quotes inside file contents as `\u003c`, `\u003e` and `\"`, because Google's page was observed to drop some raw HTML tags from replies. If a call still arrives with unescaped quotes, a heuristic repair recovers it; a call whose content was cut off is rejected rather than run half-written. If Google ignores the format, its reply comes back as normal text, and the terminal shows a `[TOOL_PARSE] calls=0 reply=...` line with what it said. Adherence is best-effort and depends on Google.

## Chunked prompts

Hermes sends a very large prompt on every request. With `CHUNK_THRESHOLD_CHARS` set, the prompt is cut into word-based parts and sent as consecutive messages in one fresh chat. Every part is wrapped in text saying it is part i of n, must not be answered yet, and should only be acknowledged with `RECEIVED i/n`. The final part ends with the keyword and tells Google to join the parts and answer. Only the reply to the final part is returned; the chat is closed afterwards and the next request starts its own chat. Each acknowledgement is a real Google reply, so a prompt of n parts takes roughly n times a normal round trip. The terminal prints a `[CHUNK]` line per part showing the acknowledgement.

## Message too long

If Google rejects a message with its "That message is too long" notice, the wait stops at once (instead of running to the 90 s timeout) and the API answers `400` with `code: context_length_exceeded` and a message starting "This model's maximum context length was exceeded", so clients can show an error or compact the conversation and resend. The terminal prints `[TOO_LONG]` with the size of the rejected message; lower `CHUNK_MAX_CHARS` if it happens on a chunk.

## System prompts

Open **Settings** in the web UI (`http://localhost:3000/#settings`) to set two independent system prompts:

- **Chat**: sent with the first message of every new chat in the web UI. Chats that are already open keep the prompt they started with.
- **API**: added to every `/v1/chat/completions` request. A mode controls what happens when the client also sends a system message: `always` puts the saved prompt first, `if_missing` only uses it when the client sent none.

Google AI Mode has no system role, so both are sent as plain text inside the message and adherence is best-effort. Very long prompts may be cut off by Google (the limit has not been verified). Prompts are limited to 8000 characters and are saved to `data/settings.json` (override with `SETTINGS_FILE`).

```text
GET /settings
PUT /settings    { "chat": { "systemPrompt": "..." }, "api": { "systemPrompt": "...", "mode": "always" } }
```

`PUT` accepts partial bodies; omitted fields keep their value. These routes have no authentication, the same as the `/chat/*` routes (`API_KEY` only protects `/v1/*`).

## Configuration

Environment variables:

| Variable | Default | Description |
|---|---:|---|
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | Interface to bind. Use `127.0.0.1` for local-only access |
| `API_KEY` | unset | If set, `/v1/*` requires `Authorization: Bearer <key>` |
| `SETTINGS_FILE` | `./data/settings.json` | Where the saved system prompts are stored |
| `OPENAI_MODEL_NAME` | `google-ai-mode` | Model id returned by `/v1/models` |
| `MAX_CONCURRENT_TABS` | `1` | Simultaneous `/v1/chat/completions` tabs |
| `MIN_REQUEST_INTERVAL_MS` | `2000` | Minimum gap between `/v1` tab openings |
| `MAX_QUEUE_LENGTH` | `20` | Waiting `/v1` requests before returning 429 |
| `NO_RESPONSE_RETRIES` | `1` | Extra attempts when Google answers with its "no response available for this search" fallback |
| `CHUNK_THRESHOLD_CHARS` | `0` (off) | Prompts longer than this are sent to Google as several wrapped messages in one chat |
| `CHUNK_MAX_CHARS` | `0` (off) | Optional character cap per chunk (the wrapper text is added on top). Off by default, so `CHUNK_SIZE_WORDS` alone decides chunk size; set it if Google rejects chunks as too long |
| `TOO_LONG_PATTERN` | `message is too long\|try shortening it` | Regex for Google's "too long" notice; change it if your Google locale words it differently |
| `CHUNK_SIZE_WORDS` | `600` | Words per chunk (min 50) |
| `CHUNK_INTERVAL_MS` | `3500` | Minimum time between the start of one chunk and the next |
| `CHUNK_END_KEYWORD` | `<<END_OF_MESSAGE>>` | Keyword that ends the final chunk |
| `MAX_TOOL_RESULT_CHARS` | `12000` | Tool results longer than this are truncated before being sent to Google |
| `TOOL_KEEP_TEXT` | unset | `true` keeps any text Google writes around a tool call (default drops it) |
| `STREAM_CHUNK_DELAY_MS` | `15` | Pause between simulated stream chunks |
| `STREAM_WORDS_PER_CHUNK` | `1` | Words sent per simulated stream chunk |
| `STREAM_MAX_DURATION_MS` | `8000` | Upper bound for a whole simulated stream (delay shrinks for long answers) |
| `USER_DATA_DIR` | `./data/sessions/google-profile` | Browser profile directory (Google session, CAPTCHA state) |
| `HEADLESS` | `true` | Run Chromium in headless mode |
| `AIMODE_URL` | `https://www.google.com/aimode` | Initial Google AI Mode URL |
| `BROWSER_LOCALE` | `it-IT` | Browser locale |
| `BROWSER_TIMEZONE` | `Europe/Rome` | Browser timezone |
| `BROWSER_USER_AGENT` | unset | Optional custom user agent |

## Security note

This project is intended for local use.

Avoid exposing the API publicly unless you add authentication and proper access controls.

For local-only Docker binding, prefer:

```yaml
ports:
  - "127.0.0.1:3000:3000"
```

## Limitations

This wrapper depends on the Google AI Mode web interface and DOM selectors.

It may stop working if Google changes the page structure, blocks automation, requires verification, or changes availability by region/session.

## Project structure

```text
server.js          Express API server
aimodeClient.js    Playwright automation logic
selectors.js       DOM selectors
openaiRoutes.js    OpenAI-compatible /v1 routes
requestLimiter.js  Concurrency and spacing for /v1 requests
settingsStore.js   Saved system prompts (data/settings.json)
promptChunker.js   Splits long prompts into wrapped parts
toolBridge.js      Tool calling emulation: prompt rendering and reply parser
systemPrompt.js    How the system prompts are added to messages
public/index.html  Web UI (chat, settings, API reference)
Dockerfile         Docker image
docker-compose.yml Docker Compose config
```

## Disclaimer

This is an unofficial project and is not affiliated with Google.

Use responsibly and make sure your usage complies with applicable terms and laws.