# HANDOFF — Google AI Mode API Wrapper (OpenAI-compatible build)

Paste this into a new session, then upload the project zip (or the files listed in section 3) so the code can be read before anything is changed.

## 1. Project
Node.js (ESM) + Express + Playwright wrapper that drives Google AI Mode in a real Chromium session and exposes it over HTTP.
Upstream: https://github.com/Dark2C/Google-AI-Mode-API-Wrapper (local copy modified heavily).

- Dir: `C:\Users\Lawre\Downloads\Google-AI-Mode-API-Wrapper`
- OS: Windows 11, PowerShell. Node v26.13.1 (via fnm). Start: `npm start` -> `node --env-file=.env server.js`
- Deps: `express ^5.2.1`, `playwright ^1.60.0` (no new dependencies were added)
- `.env`: PORT=3000, HEADLESS=false, AIMODE_URL=https://www.google.com/aimode, BROWSER_LOCALE=en-US, BROWSER_TIMEZONE=Africa/Lagos, HOST=0.0.0.0, plus the OpenAI vars in section 4.

## 2. History of this work
1. **Original bug:** `/chat/:id/message` returned 500 after 20s (`page.waitForFunction: Timeout`). Google's answer was rendered but selectors were stale: `botReply` `div.mZJni.Dn7Fzd` (class gone -> `div.mZJni`) and `completionMarker` `div.v4bSkd` (gone). Google now announces completion via an off-screen live region `div[aria-live]` containing "AI Mode response is ready" (id like `goog-lr-2`, auto-generated, so never match by id).
2. **Fixed:** selectors, completion detection (poll loop, text-stability fallback), repeated-prompt guard, tolerant long-prompt matching, `readConversation` chatBox fallback, dead code removed, session path made project-relative, `HOST` env added.
3. **Built (this session):** stateless OpenAI-compatible API, tab-per-request with auto-close, request limiter, CAPTCHA detection and gate.
4. `ERR_BLOCKED_BY_ORB` on `csp.withgoogle.com`, `ERR_ABORTED` on `shared_dict/*.dict` and recaptcha `clr`, and the page error `solveSimpleChallenge is not defined` are Google-side noise, not causes of failures.
5. **CAPTCHA observed live (21:28 UTC):** after the profile path changed, Google redirected the tab mid-request to `https://www.google.com/sorry/index?continue=...` (reCAPTCHA Enterprise). This is the URL the detector keys on.

## 3. File map
| File | Role |
|---|---|
| `server.js` | Express app, env parsing, legacy `/chat/*` routes, mounts the OpenAI router |
| `aimodeClient.js` | Playwright client: `newChat`, `sendMessage`, `waitForCompletionMarker`, `readConversation`, `ask`, CAPTCHA handling |
| `selectors.js` | DOM selectors (`conversationBlocks: div.tonYlb`, `userText`, `botReply: div.mZJni`, `liveRegion: [aria-live]`, `chatBox`, `removableBlocks`) |
| `openaiRoutes.js` | `GET /v1/models`, `POST /v1/chat/completions`, auth, flattening, error mapping |
| `requestLimiter.js` | Concurrency + spacing + queue cap |
| `settingsStore.js` | Loads/saves `data/settings.json` (`SETTINGS_FILE`): chat prompt, API prompt, API mode. Validation, 8000-char cap, atomic writes |
| `promptChunker.js` | `splitIntoParts` / `wrapPart` / `planMessages`; used by `AiModeClient.askOnce` to send one prompt as several messages in one chat (opt-in, UNVERIFIED against live Google) |
| `toolBridge.js` | Tool calling emulation: `renderToolsBlock`, `formatToolCalls`/`formatToolResult` (history replay), `parseToolCalls` with `repairJson` |
| `systemPrompt.js` | `composeChatMessage` (chat side) and `applyApiSystemPrompt` (API side) |
| `public/index.html` | Rewritten single-page UI: Chat, Settings (`#settings`), API reference (`#api`). Vanilla JS, no build step, no innerHTML for dynamic text |
| Dockerfile, docker-compose.yml | Unchanged upstream files |

All files use CRLF line endings; `aimodeClient.js` uses tabs, the others 2 spaces.

## 4. Behaviour and configuration
**Completion detection:** poll every 300ms; find the turn block (header text match, tolerant of truncated prompts with >=20-char prefix; fallback = newest block created after the send). Complete when the live region says ready AND text stable 0.8s (the ready signal is only trusted after it has been seen absent post-send, so stale announcements are ignored), or text unchanged 5s. Timeout 90s -> `CompletionTimeoutError`.

**`client.ask(prompt)`:** limiter -> CAPTCHA gate -> new tab -> send -> read -> close tab in `finally`. Legacy `/chat/*` endpoints are NOT limited and keep tabs open until DELETE.

**CAPTCHA:** detected by tab URL `google.*` + path `/sorry/`. Headful: tab is left open to solve by hand; further `ask()` calls fail fast (no new tabs) until the tab leaves `/sorry/`. Headless: tab closed, 60s cooldown. API returns 503 `captcha_required`.

**OpenAI layer:** stateless; `messages` flattened to one prompt (lone user message verbatim, otherwise a "System:/User:/Assistant:" transcript with a header line). Non-text parts, `temperature`, `max_tokens`, `tools` ignored. `usage` = chars/4 estimate. `stream:true` simulates streaming: the finished answer is split by `splitIntoStreamChunks` (leading whitespace stays attached to each word, so joined chunks equal the original text exactly) and written as SSE deltas with `STREAM_CHUNK_DELAY_MS` pauses, capped by `STREAM_MAX_DURATION_MS`; honours `stream_options.include_usage`, stops on client disconnect. Headers are sent only after the answer is ready, so errors keep their normal HTTP status codes. Errors use OpenAI format: 400 invalid_request, 401 invalid_api_key, 429 queue_full, 502 empty_answer, 503 captcha_required, 504 timeout, 500 internal_error.

**Env vars:** PORT, HOST (default 0.0.0.0), HEADLESS, AIMODE_URL, BROWSER_LOCALE, BROWSER_TIMEZONE, BROWSER_USER_AGENT, USER_DATA_DIR (default `./data/sessions/google-profile`), API_KEY (optional, protects only `/v1/*`), OPENAI_MODEL_NAME (google-ai-mode), MAX_CONCURRENT_TABS (1), MIN_REQUEST_INTERVAL_MS (2000), MAX_QUEUE_LENGTH (20).

## 4b. System prompts (settings page)
- Two independent prompts, saved by `PUT /settings` (partial updates allowed), read by `GET /settings` (also returns `limits.maxPromptLength`).
- **Chat side:** `server.js` keeps `chatMeta` per chat. The prompt saved at the moment of a chat's first message is wrapped around that message once (`Follow these instructions for this entire conversation:` ... `My first message:` ...). Later edits only affect new chats. Google shows the wrapped text as the user's turn, so `/message`, `/last` and `/all` swap the original text back in for turn index 0. `/message` also returns `systemPromptApplied`.
- **API side:** `openaiRoutes.js` prepends a `system` message (mode `always`) or only does so when the client sent no non-empty system/developer message (mode `if_missing`). The client's own messages are validated first, so the saved prompt cannot make an invalid request valid. When a transcript has any System line the header now says "Follow the System instructions and reply as the assistant to the final user message."; transcripts without one keep the old header.
- `/settings` routes are unauthenticated like `/chat/*`.

## 5. Verification status
- **Verified (stub/fake-DOM tests, all passing):** limiter, tab-closes-on-success/error, CAPTCHA gate (headful + headless), `/sorry/` URL detection against the real URL, prompt flattening, auth, response shapes, SSE format, every error mapping, snapshot matching (exact / truncated / altered header / repeat prompt).
- **Verified for the settings work (stub Google client + jsdom, all passing):** settings validation and persistence (restart, corrupt file, concurrent saves), chat prompt sent once per chat with original text restored in responses, both API modes, invalid requests still 400, UI flows (send, retry, refresh, close, save, over-limit, Ctrl+S, source-link filtering, markup shown as text). jsdom has no layout engine, so visual layout, dark mode and the mobile drawer were not seen in a real browser.
- **NOT verified against live Google:** nothing in the new code has been run in a real browser by the assistant. How well Google AI Mode follows the injected instructions is unknown. The user must confirm: completion detection returns real answers, a second message in the same legacy chat works, and `/v1/chat/completions` works end to end.

## 6. Test commands (PowerShell, after `npm start`)
```powershell
# legacy
$c = Invoke-RestMethod -Method Post http://localhost:3000/chat/new
Invoke-RestMethod -Method Post "http://localhost:3000/chat/$($c.chatId)/message" -ContentType 'application/json' -Body '{"message":"hi"}' | ConvertTo-Json -Depth 5

# OpenAI-compatible (add -Headers @{Authorization='Bearer <key>'} if API_KEY is set)
Invoke-RestMethod http://localhost:3000/v1/models
Invoke-RestMethod -Method Post http://localhost:3000/v1/chat/completions -ContentType 'application/json' -Body '{"model":"google-ai-mode","messages":[{"role":"user","content":"Explain how a cement kiln works."}]}' | ConvertTo-Json -Depth 6
```
Expected: `choices[0].message.content` holds Google's answer; the browser tab opens then closes. The terminal logs `[DOM_DIAGNOSTICS]` only on failure; paste it if so. Python SDK check: `OpenAI(base_url="http://localhost:3000/v1", api_key="x")`.

## 7. Known risks and open items
- Selectors are tied to Google's current DOM (`div.tonYlb`, `div.mZJni`); they will drift again. `chatBox` (`div > div.qJYHHd.mp0vvc`) and `removableBlocks` were never verified against the live DOM.
- The 5s text-stability fallback could cut off an answer if Google shows a static status line for >5s before the real text; raise `FALLBACK_STABLE_MS` if truncation appears.
- The profile path default changed, so the old Google session at `C:\app\data\sessions\google-profile` is not used unless `USER_DATA_DIR` points to it.
- `data/` holds the Google login; add it to `.gitignore` if committing.
- Server binds 0.0.0.0 by design (user choice); the legacy `/chat/*` routes and the web UI have no auth. `API_KEY` covers only `/v1/*`.
- `docker-compose.yml` does not pass the new env vars (API_KEY, limiter settings); add them under `environment:` if using Docker.
- Invalid JSON bodies on `/v1/*` are rejected by the app-level `express.json()` with Express's default error, not OpenAI-format JSON.
- Google AI Mode's input-length cap was reported as 400 chars by a third-party scraper; the user says the live UI has no cap. Unverified.
- `askOnce()` in `aimodeClient.js` has `//await this.discardChat(chatId);` commented out in its `finally`, so `/v1` tabs are not closed after each request (this contradicts the behaviour described above). Left as found.
- The web UI keeps its chat list in memory only: reloading the page forgets the open chats (their browser tabs stay open until the server restarts). There is no list endpoint.
- Observed live: chunk acknowledgements (RECEIVED i/n) are reliable; Google emits `<tool_call>` blocks; write_file content arrived with unescaped quotes and with <head>/<title>/<style>/<body> tags missing (cause unknown: Google rendering vs innerText). `\u003c` escaping is the workaround, untested live. Unknown tool names (e.g. `setup_beat` when not in `tools`) are rejected; the `[TOOL_PARSE]` log lists the available names.
- Google's "That message is too long. Try shortening it." notice is NOT inside the reply element (botText stays empty), so it is detected from the tail of the turn/page text in `captureCompletionSnapshot` (`TOO_LONG_PATTERN`), raised as `MessageTooLongError`, and returned as HTTP 400 `context_length_exceeded`. Google's real size limit is unknown; chunk size is set in .env by `CHUNK_SIZE_WORDS` and the optional `CHUNK_MAX_CHARS` (off by default; each chunked request logs the effective values and the largest part size).
- Tool calling is emulated and only partly verified against live Google: in early tests Google answered "I can't read local files" instead of emitting `<tool_call>`. Check `[TOOL_PARSE]` log lines. No retry on refusal yet. Hermes' ~19k-char system prompt is echoed in Google's turn header.
- Not implemented: real streaming (simulated only; first byte still waits for Google to finish), tab reuse, tool calling, per-request rate limiting by client.

## 8. Instructions for the next session
- Read the actual files first; do not rewrite from scratch.
- Make minimal, targeted changes, deliver complete files (user preference), and give the exact PowerShell command plus expected output after each change.
- Wait for real test results before assuming a fix works. If a failure appears, ask for the `[DOM_DIAGNOSTICS]` block and the terminal log.
