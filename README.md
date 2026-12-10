# Google AI Mode API Wrapper

A local server that drives Google AI Mode in a real Chromium window (Playwright) and exposes it in two ways:

- a **web app** at `http://localhost:3000` with a chat, settings, an environment editor and an API reference;
- an **HTTP API**, including an **OpenAI-compatible** `/v1/chat/completions` endpoint with simulated streaming and tool calling, so tools that speak the OpenAI protocol can use it.

> This is not an official Google API. It automates a browser session and depends on Google's page layout. It can break when Google changes that page, asks for a CAPTCHA, or limits your account.

## Contents

1. [How it works](#how-it-works)
2. [Install and run](#install-and-run)
3. [First run: signing in to Google](#first-run-signing-in-to-google)
4. [The web app](#the-web-app)
5. [Editing the environment from the web app](#editing-the-environment-from-the-web-app)
6. [Using the API](#using-the-api)
7. [Features in detail](#features-in-detail)
8. [Configuration reference](#configuration-reference)
9. [How the code is organised](#how-the-code-is-organised)
10. [Security](#security)
11. [Troubleshooting](#troubleshooting)
12. [Limitations and disclaimer](#limitations-and-disclaimer)

## How it works

```text
Web app / API client
        ↓  HTTP
Express server (server.js)
        ↓
AiModeClient (aimodeClient.js)  ← Playwright
        ↓
Chromium (one browser profile, one tab per chat or request)
        ↓
Google AI Mode
```

Google only gives a finished answer, so the client types the prompt into the page, waits until the answer stops changing, reads it from the page and returns it. Two kinds of tab exist:

| Kind | Used by | Lifetime |
|---|---|---|
| **Chat tab** | the web app and the `/chat/*` routes | stays open until you close the chat (`DELETE /chat/:chatId`) |
| **Request tab** | `/v1/chat/completions` | opened for one request and closed afterwards |

Request tabs go through a queue that limits how many run at once and how fast they open (see [Request queue](#request-queue)). Chat tabs are not queued.

## Install and run

Requirements: Node.js 20.6 or newer (the `--env-file` flag is needed).

```bash
npm install
npx playwright install chromium
```

Create a `.env` file next to `package.json`. A minimal one:

```env
HEADLESS=false
BROWSER_LOCALE=en-US
BROWSER_TIMEZONE=Africa/Lagos
```

Start it:

```bash
npm start
```

Then open `http://localhost:3000`. Check it is alive with `curl http://localhost:3000/health`.

**`npm start` vs `npm run start:direct`.** `npm start` runs `supervisor.js`, a small wrapper that starts `server.js` and starts it again when it asks for a restart (this is what the Environment page's *Restart server* button uses). `npm run start:direct` runs `server.js` alone; everything works except that button, and you restart by hand with Ctrl+C and the start command.

### Docker

```bash
docker compose up --build
```

The compose file passes its own environment variables (`HEADLESS`, `BROWSER_LOCALE` and so on) and points the browser profile at `/app/data/sessions/google-profile`. Notes:

- Variables set in `docker-compose.yml` win over the same variable in `.env`, because Node never overrides a variable that is already set. Add any other variable you need under `environment:`.
- The container still runs `npm start`, which reads `.env`, so the file must exist in the image (an empty one is enough). Do not bake a `.env` that contains `API_KEY` into an image you share.
- The compose file defines no volume, so the profile (and the Google login in it) is lost when the container is recreated. Mount a volume on `/app/data` if you want it to last.
- Requests from your browser reach the container through Docker's network, not as `localhost`, so the Environment page is normally blocked there (see [Security](#security)).

## First run: signing in to Google

1. Set `HEADLESS=false` so the browser window is visible.
2. Start the server and open a chat (or send an API request). A Chromium window opens on Google AI Mode.
3. Sign in to your Google account in that window if AI Mode asks for it. The login is saved in the browser profile folder (`data/sessions/google-profile` by default), so you do this once.
4. When it works, you can switch to `HEADLESS=true`.

If Google shows a CAPTCHA, solve it in the visible window (see [CAPTCHA](#captcha)). `INCOGNITO=true` uses a throwaway profile instead: no saved login and nothing kept after the server stops.

## The web app

Open `http://localhost:3000`. The left rail has **New chat**, the list of open chats, the page links and a service status indicator (click it to re-check; it also re-checks every 30 seconds).

### Chat

- **New chat** opens a browser tab on Google AI Mode. This can take a few seconds.
- Type a message and press **Enter** to send (**Shift+Enter** for a new line). Answers can take up to a minute while Google writes them.
- Answers keep the layout Google shows: paragraphs and lines on their own lines, bullets as `* `, numbered lists, `#` headings, `**bold**`, `inline code`, tables as `|` rows and code blocks in ``` fences. The API returns the same text. Plain text inside a block is kept exactly as Google wrote it, so tool-call JSON and code indentation are not altered.
- **Copy answer** copies the reply. **Sources** lists the links Google showed with the answer.
- **Try again** appears under a failed message. **Refresh** re-reads the whole conversation from the tab. **Close chat** (or the **×** in the rail) closes the tab.
- The chip at the top shows whether the chat system prompt was applied to this chat.
- The chat list lives in the page. If you reload the page, the list is forgotten, although the browser tabs stay open until the server restarts.

### Settings: system prompts

Two independent system prompts, edited on the **Settings** page and saved with **Save settings** (or Ctrl+S):

- **Chat**: sent with the first message of every *new* web chat. Chats that are already open keep the prompt they started with.
- **API**: added to every `/v1/chat/completions` request. A mode decides what happens when the client also sends its own system message: *Put mine first, then theirs* (`always`), or *Use mine only when they send none* (`if_missing`).

Google AI Mode has no system role, so both are sent as ordinary text inside the message, and how closely Google follows them varies. The chat prompt travels with the first message of a new chat (the web app shows you your own text, not the combined text; look at the browser tab to see what Google received, or at the chip above the chat). The API prompt is added to the top of the request and, when the prompt is chunked, repeated in the final part. The terminal prints a `[SYSTEM_PROMPT]` line for each API request and each new chat, saying whether a saved prompt was applied. Each prompt is limited to 8000 characters and stored in `data/settings.json` (change the location with `SETTINGS_FILE`).

### Environment

Edit the `.env` file without leaving the browser. See the next section.

### API reference

Lists every endpoint with a copyable example and the OpenAI base URL to give to your tools.

## Editing the environment from the web app

Open **Environment** in the left rail (`http://localhost:3000/#environment`).

1. **Find the variable.** Variables are grouped (Server, Browser, Request queue, Answer detection, Long prompts, Tools and streaming, Google notices). Each shows its name, what it does and its default.
2. **Change it.** Type a new value. On/off variables are drop-downs. An empty field means "use the default"; the **Use default** button empties it for you.
3. **Save.** Click **Save to .env** (or press Ctrl+S). Values are checked first (whole numbers, valid time zone, valid regular expression and so on). If anything is invalid nothing is written and the problem is shown.
4. **Restart to apply.** The server reads most variables once at start-up, so a saved change takes effect after a restart. Changed variables are marked **Restart to apply**, and a banner lists them. Click **Restart server**, confirm, and the page waits for the server to come back, then reloads. Restarting closes the browser, so open chats are closed and any request in progress fails.

Things to know:

- **Secrets.** `API_KEY` is write-only. Its value is never sent back to the page; the field shows *Saved* when it is set. Type to replace it, or click **Remove** and save to delete it.
- **What gets written.** Only the `.env` file next to `package.json`. Comments, order and line endings are kept, new variables are added at the end, and clearing a variable removes its line. A value containing `#` or quotes is quoted automatically.
- **Only listed variables are editable.** Anything else (for example `NODE_OPTIONS`) is refused.
- **No restart button?** If you started with `npm run start:direct`, the page tells you to stop the server and start it again yourself.
- **Changed `PORT`?** After the restart the old address no longer answers. Open the new port.
- **Still says "Restart to apply" after a restart?** The variable is probably also set outside `.env` (for example in `docker-compose.yml` or your shell), and that value wins over the file.

The same thing over HTTP:

```bash
curl http://localhost:3000/env
curl -X PUT http://localhost:3000/env -H "Content-Type: application/json" \
  -d '{"values":{"HEADLESS":"false","MAX_QUEUE_LENGTH":null}}'
curl -X POST http://localhost:3000/env/restart
```

`null` or an empty string removes the variable. These routes only answer requests from the machine running the server (see [Security](#security)).

## Using the API

Base URL: `http://localhost:3000`. The full list is also served at `GET /api` and shown on the API reference page.

### Chat routes (stateful)

Each chat is a browser tab, so follow-up messages keep their context.

```text
POST   /chat/new               open a tab, returns { chatId, url, createdAt, browserLocale, browserTimezone }
POST   /chat/:chatId/message   body { "message": "..." }, returns the answer
GET    /chat/:chatId/last      last parsed turn
GET    /chat/:chatId/all       whole conversation
DELETE /chat/:chatId           close the tab
```

```bash
CHAT=$(curl -s -X POST localhost:3000/chat/new | jq -r .chatId)
curl -s -X POST localhost:3000/chat/$CHAT/message \
  -H "Content-Type: application/json" -d '{"message":"Hello"}' | jq .lastMessage.botText
curl -s -X DELETE localhost:3000/chat/$CHAT
```

PowerShell:

```powershell
$c = Invoke-RestMethod -Method Post http://localhost:3000/chat/new
Invoke-RestMethod -Method Post "http://localhost:3000/chat/$($c.chatId)/message" `
  -ContentType 'application/json' -Body '{"message":"Hello"}' | ConvertTo-Json -Depth 5
```

A turn looks like `{ index, userText, botText, links }` plus a few diagnostic fields. The chat system prompt is added to the first message only, and the original text is shown back to you. These routes are not queued and not protected by `API_KEY`.

### OpenAI-compatible routes (stateless)

Point any OpenAI client at `http://localhost:3000/v1`.

```text
GET    /v1/models
POST   /v1/chat/completions
GET    /v1/limit        is Google's usage limit active?
DELETE /v1/limit        end the pause early
```

### Anthropic-compatible routes (for Claude Code)

The same server also speaks the Anthropic Messages API, so Claude Code can use Google AI Mode as its model.

```text
POST   /v1/messages               system, tools, tool_use / tool_result, stream
POST   /v1/messages/count_tokens  local estimate (characters / 4), nothing is sent to Google
GET    /v1/models                 Anthropic format when the anthropic-version header is present
```

PowerShell (set `ANTHROPIC_AUTH_TOKEN` to your `API_KEY`, or any text when `API_KEY` is unset):

```powershell
$env:ANTHROPIC_BASE_URL = "http://localhost:3000"
$env:ANTHROPIC_AUTH_TOKEN = "x"
$env:ANTHROPIC_MODEL = "google-ai-mode"
$env:ANTHROPIC_SMALL_FAST_MODEL = "google-ai-mode"
claude
```

Notes:
- Requests are converted to the same transcript prompt as `/v1/chat/completions`, so the API system prompt, chunking, limits and CAPTCHA handling all apply. Tool calls use the same `<tool_call>` emulation and come back as `tool_use` blocks; check the `[TOOL_PARSE]` log lines if Google answers in prose instead.
- Auth accepts `x-api-key: <key>` or `Authorization: Bearer <key>`. Errors use Anthropic's format (`{ "type": "error", "error": { "type", "message" } }`): 429 `rate_limit_error`, 529 `overloaded_error` (expired session), 400 `prompt is too long` (so Claude Code compacts).
- Streaming is simulated, as for OpenAI: the finished answer is replayed as Anthropic SSE events.
- Claude Code sends one-token `max_tokens: 1` startup probes. They are answered locally without opening a tab. Set `ANTHROPIC_ANSWER_PROBES=false` to send them to Google instead.
- Claude Code makes many background requests (titles, tool use) and has a very large system prompt, so keep `MAX_CONCURRENT_TABS` and `MIN_REQUEST_INTERVAL_MS` conservative, and expect it to be slow and to hit Google's limits sooner than a normal chat.

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:3000/v1", api_key="anything")  # use API_KEY if you set one
reply = client.chat.completions.create(
    model="google-ai-mode",
    messages=[{"role": "user", "content": "Explain how a cement kiln works."}],
)
print(reply.choices[0].message.content)
```

```bash
curl -s http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"google-ai-mode","messages":[{"role":"user","content":"Hello"}]}'
```

How a request is handled:

- Every request opens a fresh tab, sends the **flattened** `messages`, returns the answer and closes the tab. A lone user message is sent as is; anything longer becomes a `System: / User: / Assistant:` transcript.
- `temperature`, `max_tokens` and non-text message parts are accepted and ignored. `usage` is a rough estimate (about 4 characters per token).
- The saved **API system prompt** is added according to its mode.
- If `API_KEY` is set, send `Authorization: Bearer <key>`. It protects `/v1/*` only.
- `stream: true` gives **simulated streaming**: the finished answer is cut into word-sized pieces and sent as Server-Sent Events, so spacing and code blocks come through exactly. `stream_options.include_usage` is supported. The first byte still waits for Google to finish.

Errors use the OpenAI shape `{ "error": { message, type, code } }`:

| Status | `code` | Meaning |
|---|---|---|
| 400 | `invalid_request` | `messages` missing, empty or malformed |
| 400 | `context_length_exceeded` | Google rejected the message as too long (see [Message too long](#message-too-long)) |
| 401 | `invalid_api_key` | wrong or missing bearer token |
| 429 | `queue_full` | more than `MAX_QUEUE_LENGTH` requests waiting |
| 429 | `usage_limit_reached` | Google's limit is active; `Retry-After` says when to try again |
| 502 | `empty_answer` | Google gave no text |
| 503 | `captcha_required` | Google wants a CAPTCHA |
| 503 | `session_expired` | Google's session timed out (retried once already); `Retry-After: 30` |
| 504 | `timeout` | nothing on the page changed for `COMPLETION_IDLE_TIMEOUT_MS` (default 2 minutes), or the answer passed the `COMPLETION_TIMEOUT_MS` ceiling |
| 500 | `internal_error` | anything else; check the terminal |

## Features in detail

### Tool calling

Google AI Mode has no function calling, so it is emulated in text. When a request has `tools` (or `functions`), the prompt gets a compact tool list and rules asking Google to reply in the Hermes format `<tool_call>{"name": ..., "arguments": {...}}</tool_call>`. The reply is parsed leniently (Windows backslashes, raw newlines, trailing commas, unclosed tags, code fences, near-miss tool names) and returned as real `tool_calls` with `finish_reason: "tool_calls"`, streamed or not. Names not in `tools` are rejected, and a call that was cut off is rejected instead of being run half-written. `tool_choice: "none"` turns it off for that request.

Earlier `assistant.tool_calls` and `tool` messages in the history are replayed to Google as `<tool_call>` and `<tool_response>` text. Tool results longer than `MAX_TOOL_RESULT_CHARS` are truncated. The text Google writes around a call is dropped unless `TOOL_KEEP_TEXT=true`.

Adherence is best effort. If Google ignores the format, you get a normal text reply and the terminal prints a `[TOOL_PARSE] calls=0 reply=...` line showing what it said.

### Long prompts (chunking)

Some clients send very large prompts. With `CHUNK_THRESHOLD_CHARS` set, a prompt longer than that is cut into word-based parts and sent as consecutive messages in one fresh chat. Each part says it is part *i* of *n*, must not be answered yet, and should only be acknowledged with `RECEIVED i/n`. The last part ends with `CHUNK_END_KEYWORD` and tells Google to join the parts and answer. Only that final reply is returned. The saved **API system prompt** is also repeated inside the final part, in a `SYSTEM INSTRUCTIONS` block just before Google is asked to answer, because the copy at the top of part 1 sits in a part Google was told not to act on. (If the client sent its own system message and the prompt mode is *Use mine only when they send none*, the saved prompt is not used and not repeated.) The final part is therefore up to 8000 characters longer than the others; lower `CHUNK_SIZE_WORDS` or `CHUNK_MAX_CHARS` if Google rejects it as too long. Each acknowledgement is a real Google reply, so *n* parts take about *n* normal round trips. The terminal prints a `[CHUNK]` line per part. Tune it with `CHUNK_SIZE_WORDS`, `CHUNK_MAX_CHARS` and `CHUNK_INTERVAL_MS`.

**Steering and request order.** Only one request runs at a time. A request that arrives while a chunked prompt is being sent is a *steering* request only if it is a strict continuation of that same conversation: same saved system prompt, same tools, the same history, plus a new user message. Then the running request is asked to pause: the part in flight is not cancelled; it finishes, Google acknowledges it, the chat is handed to the steering request, and the new text is sent in that same chat and tab. The paused request's client receives a normal short reply, never a 499. Any other request (a sub-agent, a side call, an identical retry) simply waits in line and never interrupts the running one. Every decision is logged as `[STEER] Request #n ... STEER` or `QUEUE - reason`. `STEER_PAUSE_MAX_MS` is the last-resort limit for a part that never finishes; `STEER_ENABLED=false` turns steering off.

### Message too long

If Google shows its "That message is too long" notice, the wait stops immediately and the API answers `400 context_length_exceeded` (worded like OpenAI's own error, so clients can compact the conversation and retry). The terminal prints `[TOO_LONG]` with the size. Lower `CHUNK_MAX_CHARS` if it happens on a chunk. If your Google locale words the notice differently, change `TOO_LONG_PATTERN`.

### Usage limit

When Google says you have hit your AI Mode limit, the wrapper first tries to clear it by **closing the whole browser and starting it again** on the same profile, then retries the request from scratch in a fresh tab. Restarting the browser normally lifts the limit. `LIMIT_BROWSER_RESETS` (default `1`) sets how many resets one request may use; `0` skips this and pauses straight away. Requests that arrive during the restart wait for it, and requests that were running on the old browser are retried once.

If the notice comes back after the reset, that request fails with `429 usage_limit_reached` (and a `Retry-After` header with the reset time Google quoted). **The server does not stay blocked.** The next request is sent to Google as usual, because only Google knows whether the limit is still on, and the first normal answer clears the limit record by itself. So if you fix the limit (for example by clearing data or signing in again), the very next request works; there is nothing to wait for or reset.

`GET /v1/limit` shows the last notice (`blocking: false` means it is only a record); `DELETE /v1/limit` clears it. If the notice uses a time zone abbreviation the wrapper does not know, add it with `LIMIT_TZ_OFFSETS` (for example `WAT=60`).

Set `LIMIT_BLOCK_REQUESTS=true` for the old behaviour: after a notice, all requests fail at once without opening a tab until the announced reset time (plus `LIMIT_PAUSE_BUFFER_MS`, or `LIMIT_FALLBACK_PAUSE_MS` when no time can be read). That protects the account from repeated attempts but also ignores a limit that has already been lifted, until you call `DELETE /v1/limit` or restart the server.

A browser restart closes every tab, including open chats in the web app. This automatic reset applies to `/v1/chat/completions`; the web chat and `/chat/*` routes still just report the limit.

### CAPTCHA

When Google redirects a tab to its `/sorry/` page:

- **Visible browser (`HEADLESS=false`)**: the tab is left open so you can solve the CAPTCHA by hand. The request waits for you (up to `CAPTCHA_SOLVE_TIMEOUT_MS`, default 5 minutes), and then **sends the interrupted message again in the same chat**; it does not open a new one. This also applies in the middle of a chunked prompt: if the CAPTCHA appears while part 3 of 5 is going out, part 3 is sent again and parts 4 and 5 follow. If, after the CAPTCHA, the page no longer shows the earlier parts, they are sent again first. A message is resent at most `CAPTCHA_RESEND_ATTEMPTS` times. If you do not solve it in time, the request fails with `503 captcha_required`, and new requests fail fast until that tab leaves the `/sorry/` page.
- **Headless**: nobody can solve it, so the tab is closed, the request fails with `503 captcha_required` and requests are refused for 60 seconds.

Resending in the same chat applies to `/v1/chat/completions`. A CAPTCHA in a web chat message still shows an error, and you send the message again.

### Request queue

`/v1` requests wait in a queue. `MAX_CONCURRENT_TABS` run at once, a new tab opens at most every `MIN_REQUEST_INTERVAL_MS`, and once `MAX_QUEUE_LENGTH` are waiting, further ones get `429 queue_full`. This keeps bursts of API calls from turning into bursts of Google page loads.

### Other automatic handling

- **"No response available" fallback**: Google sometimes answers with its search fallback. The request is retried `NO_RESPONSE_RETRIES` times.
- **"Session timed out"**: retried `SESSION_EXPIRED_RETRIES` times in a fresh tab.
- **Answer detection**: the wrapper waits until Google announces the answer is ready *and* the text stops changing for `READY_STABLE_MS`; without that announcement it waits for `FALLBACK_STABLE_MS` of no change. Raise these if answers come back cut short. `DEBUG_ANSWER=true` logs how much of each answer cleanup removes.
- **Very long answers**: there is no fixed time limit while Google is still typing. The wait only ends with a timeout when nothing on the page has changed for `COMPLETION_IDLE_TIMEOUT_MS` (every new piece of text restarts that clock), or at the ceiling `COMPLETION_TIMEOUT_MS` (10 minutes). Once an answer reaches `LONG_ANSWER_CHARS`, the "text stopped changing" waits are multiplied by `LONG_ANSWER_STABLE_FACTOR`, because Google can pause for several seconds in the middle of a long code block; the price is that a long answer is returned a few seconds later. A client that gives up waiting on its own (some have a read timeout of a minute or two) is a different problem: with `stream: true` the first byte only arrives once Google has finished, so raise that client's timeout.

## Configuration reference

Set these in `.env` (or on the Environment page). Unset variables use the default shown.

### Server

| Variable | Default | Description |
|---|---:|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Interface to bind. Use `127.0.0.1` for local-only access |
| `API_KEY` | unset | When set, `/v1/*` needs `Authorization: Bearer <key>` or `x-api-key: <key>` |
| `ANTHROPIC_ANSWER_PROBES` | `true` | Answer Claude Code's one-token startup probes locally instead of asking Google |
| `OPENAI_MODEL_NAME` | `google-ai-mode` | Model id returned by `/v1/models` |
| `SETTINGS_FILE` | `./data/settings.json` | Where the system prompts are saved |

### Browser

| Variable | Default | Description |
|---|---:|---|
| `HEADLESS` | `true` | Run Chromium without a window. Write it in lowercase: only exactly `false` turns it off |
| `INCOGNITO` | `false` | Throwaway profile, no saved login |
| `KEEP_BROWSER_ON_LIMIT` | `true` | On the usage-limit notice, don't restart the browser or close the tab |
| `REFRESH_ON_SESSION_TIMEOUT` | `true` | API requests only: if the first message of a new chat gets "session timed out", reload the same tab, wait for the page to re-send it, then continue with the next chunk |
| `SESSION_NOTICE_PATTERN` | `session (?:has )?timed out` | Regex for the notice, matched at the end of the turn or page |
| `SESSION_REFRESH_ATTEMPTS` | `2` | Refreshes allowed per send |
| `SESSION_AUTOSEND_WAIT_MS` | `15000` | After a refresh, wait this long for the page to re-send before sending it again |
| `DELETE_NID_COOKIE` | `false` | API requests only: delete Google's `NID` cookie once per new chat, before its first message |
| `NEW_THREAD_IN_SAME_TAB` | `false` | Start each new API chat with the "New thread" button in the tab that just finished, instead of opening a new tab (falls back to a reload if the button is missing) |
| `NID_RESET_EVERY_CHATS` | `5` | Only with `NEW_THREAD_IN_SAME_TAB` and `DELETE_NID_COOKIE`: delete `NID` and refresh the tab once every N chats (each chat counts, not each batch of messages) |
| `NEW_THREAD_BUTTON_TIMEOUT_MS` | `8000` | How long to wait for the "New thread" button / empty conversation before reloading the tab |
| `AIMODE_URL` | `https://www.google.com/aimode` | Page opened for each chat |
| `BROWSER_LOCALE` | `it-IT` | Browser language |
| `BROWSER_TIMEZONE` | `Europe/Rome` | Browser time zone |
| `BROWSER_USER_AGENT` | unset | Custom user agent |
| `PAGE_LOAD_TIMEOUT_MS` | `50000` | How long opening a new chat may take (page load and prompt box). Raise it on a slow network |
| `UI_WAIT_TIMEOUT_MS` | `30000` | How long to wait for the prompt box and send button when sending a message |
| `USER_DATA_DIR` | `./data/sessions/google-profile` | Browser profile folder (holds the Google login) |

### Request queue

| Variable | Default | Description |
|---|---:|---|
| `MAX_CONCURRENT_TABS` | `1` | `/v1` requests running at once |
| `MIN_REQUEST_INTERVAL_MS` | `2000` | Minimum gap between tab openings |
| `MAX_QUEUE_LENGTH` | `20` | Waiting requests before `429` |
| `NO_RESPONSE_RETRIES` | `1` | Retries after Google's "no response" fallback |
| `SESSION_EXPIRED_RETRIES` | `1` | Retries after a session timeout |

### Answer detection

| Variable | Default | Description |
|---|---:|---|
| `READY_STABLE_MS` | `2500` | No-change time required after Google announces the answer is ready |
| `FALLBACK_STABLE_MS` | `12000` | No-change time required without that announcement |
| `COMPLETION_IDLE_TIMEOUT_MS` | `120000` | Give up when nothing on the page changed for this long (restarted by every new piece of text) |
| `COMPLETION_TIMEOUT_MS` | `600000` | Absolute ceiling for one answer, however long it keeps growing |
| `LONG_ANSWER_CHARS` | `3000` | Answers at least this long use the longer waits |
| `LONG_ANSWER_STABLE_FACTOR` | `3` | Multiplier for `READY_STABLE_MS` and `FALLBACK_STABLE_MS` on long answers |
| `DEBUG_ANSWER` | `false` | Log answer-cleanup details |

### Long prompts

| Variable | Default | Description |
|---|---:|---|
| `CHUNK_THRESHOLD_CHARS` | `0` (off) | Prompts longer than this are chunked |
| `CHUNK_SIZE_WORDS` | `600` | Words per chunk (minimum 50) |
| `CHUNK_INTERVAL_MS` | `3500` | Minimum time between the start of two chunks |
| `CHUNK_MAX_CHARS` | `0` (off) | Optional character cap per chunk |
| `CHUNK_END_KEYWORD` | `<<END_OF_MESSAGE>>` | Keyword that ends the final chunk |

### Tools and streaming

| Variable | Default | Description |
|---|---:|---|
| `MAX_TOOL_RESULT_CHARS` | `12000` | Tool results are truncated beyond this |
| `TOOL_KEEP_TEXT` | `false` | Keep Google's text around a tool call |
| `STREAM_CHUNK_DELAY_MS` | `15` | Pause between simulated stream chunks |
| `STREAM_WORDS_PER_CHUNK` | `1` | Words per simulated stream chunk |
| `STREAM_MAX_DURATION_MS` | `8000` | Upper bound for a whole simulated stream |
| `STREAM_HEARTBEAT_MS` | `20000` | Empty chunk interval while Google is working (`0` = off) |

With `stream: true` on `/v1/chat/completions`, headers are sent at once, so later errors arrive as an `error` event inside the stream instead of an HTTP status. In chunked requests, text Google writes after `RECEIVED i/n` is streamed immediately. Once that has happened, a reply (a strict continuation, as described under *Steering and request order*) does **not** pause the batch: it is added to the next part, and the batch is kept alive for `STEER_HANDOFF_TTL_MS` after the client disconnects.

### Google notices

| Variable | Default | Description |
|---|---:|---|
| `TOO_LONG_PATTERN` | `message is too long\|try shortening it` | Regex for the "too long" notice |
| `LIMIT_PATTERN` | `hit your AI Mode limit\|come back at\s+[^\n]{0,30}to continue` | Regex for the usage-limit notice |
| `SESSION_EXPIRED_PATTERN` | `^(?:your )?session (?:has )?timed out\b.{0,120}$` | Regex for the session-timeout notice |
| `LIMIT_BLOCK_REQUESTS` | `false` | `true` refuses requests until the announced reset time. `false` sends every request to Google and lets a normal answer clear the limit |
| `LIMIT_FALLBACK_PAUSE_MS` | `3600000` | Only with `LIMIT_BLOCK_REQUESTS=true`: pause when the reset time cannot be read |
| `LIMIT_PAUSE_BUFFER_MS` | `60000` | Only with `LIMIT_BLOCK_REQUESTS=true`: extra wait after the announced reset time |
| `LIMIT_TZ_OFFSETS` | unset | Extra time zones, as `NAME=minutes`, comma separated |
| `LIMIT_BROWSER_RESETS` | `1` | Browser restarts tried on the usage-limit notice before pausing (`0` = pause at once) |
| `CAPTCHA_SOLVE_TIMEOUT_MS` | `300000` | Visible browser: how long to wait for a CAPTCHA to be solved |
| `CAPTCHA_RESEND_ATTEMPTS` | `3` | Times a message interrupted by a CAPTCHA is resent in the same chat |

### Set outside the editor

These cannot be changed from the Environment page on purpose.

| Variable | Default | Description |
|---|---:|---|
| `ENV_EDIT_ALLOW_REMOTE` | `false` | `true` lets other machines use the `/env` routes |
| `SUPERVISED` | set by `supervisor.js` | Tells the server a restart request will be honoured. Do not set it yourself |

## How the code is organised

```text
server.js          Express app: static web app, /chat/*, /settings, /env, /health, /api; mounts the /v1 router
supervisor.js      Runs server.js and restarts it when it exits with code 75
envStore.js        The editable-variable list, validation and safe reading/writing of .env
aimodeClient.js    Playwright automation: tabs, sending, answer detection, CAPTCHA resend, browser restart on the limit
selectors.js       The page selectors used by aimodeClient.js (the part most likely to need updating)
openaiRoutes.js    /v1 routes: auth, prompt building, tool bridge, simulated streaming, error mapping
requestLimiter.js  Concurrency, spacing and queue length for /v1 requests
settingsStore.js   Saved system prompts (data/settings.json)
systemPrompt.js    How the system prompts are added to messages
promptChunker.js   Splits long prompts into wrapped parts
toolBridge.js      Tool-calling emulation: prompt rendering and tolerant reply parsing
usageLimit.js      Detection of Google's limit and session-timeout notices, reset-time parsing
public/index.html  The web app (Chat, Settings, Environment, API reference); plain JavaScript, no build step
Dockerfile, docker-compose.yml   Container setup
```

A `/v1/chat/completions` request, step by step: the router checks `API_KEY`, applies the API system prompt, flattens the messages (adding the tool block if tools were sent), and calls `client.ask()`. That waits for the usage-limit and CAPTCHA checks and for a queue slot, opens a tab, sends the prompt (as chunks when configured), waits for the finished answer, reads it and closes the tab. The router then parses tool calls if needed and returns JSON or a simulated stream.

An environment edit: the page calls `PUT /env`, `envStore.js` validates the values and rewrites `.env` atomically, and `GET /env` then compares the file with what the running process was started with to decide which variables are waiting for a restart. *Restart server* makes `server.js` close the browser and exit with code 75, and `supervisor.js` starts it again.

## Security

This project is meant for use on your own machine.

- The web app, `/chat/*` and `/settings` have **no authentication**. `API_KEY` protects only `/v1/*`. With the default `HOST=0.0.0.0` anyone on your network can use them. Set `HOST=127.0.0.1` (and in Docker publish the port as `127.0.0.1:3000:3000`) unless you want that.
- The **`/env` routes are stricter**: they only answer requests coming from the machine running the server, and refuse requests whose `Origin` is a different site. Other machines get `403`. `ENV_EDIT_ALLOW_REMOTE=true` removes the machine restriction; only use it on a network you trust, since whoever can reach the port can then change `API_KEY` and the other settings.
- `API_KEY` is never sent back by `/env`.
- `data/` contains your Google login and cookies. Keep it out of version control (the included `.gitignore` already does) and never share it, zip it for someone else, or bake it into an image. The same goes for `.env`.

## Troubleshooting

| Problem | What to try |
|---|---|
| `Service unreachable` in the web app | The server is not running. Start it and check the terminal |
| Requests time out (`504`) | Run with `HEADLESS=false` and watch the tab. Google may be showing a CAPTCHA, a sign-in page or a changed layout. On a slow network raise `COMPLETION_IDLE_TIMEOUT_MS` |
| Opening a chat fails with a Playwright `Timeout` error | The network is slow. Raise `PAGE_LOAD_TIMEOUT_MS` (page load and prompt box) or `UI_WAIT_TIMEOUT_MS` (sending) |
| `503 captcha_required` | Set `HEADLESS=false` and solve the CAPTCHA in the open tab while the request waits. In headless mode it cannot be solved |
| `429 usage_limit_reached` | Google itself showed the limit notice, even after the automatic browser restart. Try again later; the server does not block, so the next request asks Google again. With `LIMIT_BLOCK_REQUESTS=true`, call `DELETE /v1/limit` if you know it is over |
| Long answers are cut short or the tab closes while Google is still typing | Raise `LONG_ANSWER_STABLE_FACTOR` (or lower `LONG_ANSWER_CHARS`), and `COMPLETION_IDLE_TIMEOUT_MS` if the log says nothing changed for that long. For short answers raise `READY_STABLE_MS` / `FALLBACK_STABLE_MS` |
| Answers are empty or wrong after a Google change | The selectors in `selectors.js` are probably stale. Run with `DEBUG_ANSWER=true` and look at the `[DOM_DIAGNOSTICS]` block the terminal prints on failure |
| Tool calls come back as plain text | Check the `[TOOL_PARSE]` lines; Google did not follow the format |
| `.env` edits do nothing | They apply after a restart. The Environment page shows which are pending |
| *Couldn't load the environment … restart it* | The running server is older than the page. Restart it once by hand |
| *The environment can only be edited from the machine running the server* | Open the page from that machine, or set `ENV_EDIT_ALLOW_REMOTE=true` |
| Restart button missing | Start with `npm start`, not `npm run start:direct` |

The logs `ERR_BLOCKED_BY_ORB` on `csp.withgoogle.com`, `ERR_ABORTED` on `shared_dict/*.dict` and on reCAPTCHA `clr`, and the page error `solveSimpleChallenge is not defined` come from Google's own page and are harmless.

## Limitations and disclaimer

- It depends on Google AI Mode's page structure, may stop working when that changes, and may be blocked or limited by Google depending on region and account.
- Streaming is simulated: the first byte arrives only after Google has finished.
- Token counts are estimates, and `temperature` and `max_tokens` have no effect.
- Tool calling and chunking depend on Google following instructions written in the prompt.

This is an unofficial project and is not affiliated with Google. Use it responsibly and make sure your use complies with applicable terms and laws.
