// Mid-batch interaction. While a long prompt is still being sent in parts, Google
// sometimes writes extra text after "RECEIVED 5/7". That text is streamed to the
// client, and a reply to it is added to the running batch instead of cancelling it.

// The wrapper Hermes puts around a message typed while a reply is still streaming.
const HERMES_HEADER = '[Context from the interrupted assistant response]';
const HERMES_MARKER = '[This response was interrupted by a user correction.]';
const HERMES_VISIBLE = 'Visible response before the interruption:';

const ACK_PATTERN =
  /^[\s*_`"'>]*RECEIVED\b[ \t:*_`"'-]*(?:(?:part|chunk|segment)\s*)?(?:\d+\s*(?:\/|of)\s*\d+)?[*_`"'.!)\]]*/i;

/** Returns whatever Google wrote after its RECEIVED acknowledgement, or ''. */
export function extractInterimText(ack) {
  const value = String(ack ?? '');
  const match = ACK_PATTERN.exec(value);

  if (!match) {
    return '';
  }

  // Tool-call markup is never shown as text; only the final reply may call tools.
  const rest = value
    .slice(match[0].length)
    .split(/<(?:tool_call|function_call)/i)[0]
    .replace(/```\w*\s*$/, '')
    .trim();

  return /[\p{L}\p{N}]/u.test(rest) ? rest : '';
}

export function stripHermesWrapper(text, visible) {
  if (!text.startsWith(HERMES_HEADER)) {
    return text;
  }

  const shown = visible.trim();
  const at = shown ? text.indexOf(shown) : -1;

  if (at !== -1) {
    return text.slice(at + shown.length).trim();
  }

  return text
    .replace(HERMES_HEADER, '')
    .replace(HERMES_MARKER, '')
    .replace(HERMES_VISIBLE, '')
    .trim();
}

export function renderNotes(notes) {
  return [
    '',
    '',
    '----- ADDITION FROM THE USER (sent while this message was still arriving) -----',
    ...notes.map((note) => `User: ${note.text}`),
    '----- END ADDITION (treat it as part of the user\'s message) -----'
  ].join('\n');
}

/**
 * A batched request that can outlive the HTTP request that started it, so a
 * follow-up request can take it over while the parts keep going.
 */
export class BatchJob {
  constructor({ messages, handoffMs, abortedError, supersededReply }) {
    this.messages = messages;
    this.handoffMs = handoffMs;
    this.abortedError = abortedError;
    this.supersededReply = supersededReply;
    this.session = null; // the client's record of the running chunked request
    this.controller = new AbortController();
    this.notes = [];
    this.emitted = new Set();
    this.hasShownText = false;
    this.shown = ''; // text delivered to the current response
    this.backlog = ''; // text produced while no response was attached
    this.listener = null;
    this.timer = null;
    this.closed = false;
    this.promise = null;
  }

  start(run) {
    this.promise = run(this.controller.signal).finally(() => {
      this.closed = true;
      clearTimeout(this.timer);
    });
    // Subscribers handle failures; this covers a job nobody is waiting for.
    this.promise.catch(() => {});
  }

  /** Resolves with the job's result for this caller, until it disconnects or is replaced. */
  subscribe({ signal = null, onInterim = null } = {}) {
    clearTimeout(this.timer);
    // A newer request takes over: the older one ends with a normal reply, not an error.
    this.listener?.replace();
    this.shown = '';

    return new Promise((resolve, reject) => {
      const listener = { onInterim };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);

        if (this.listener === listener) {
          this.listener = null;
        }
      };
      const onAbort = () => {
        cleanup();
        reject(this.abortedError());
        this.detach();
      };

      listener.replace = () => {
        cleanup();
        resolve(this.supersededReply());
      };

      this.listener = listener;
      signal?.addEventListener('abort', onAbort, { once: true });

      if (this.backlog) {
        this.deliver(this.backlog);
        this.backlog = '';
      }

      this.promise.then(
        (result) => {
          cleanup();
          resolve(result);
        },
        (error) => {
          cleanup();
          reject(error);
        }
      );
    });
  }

  // The client went away. If it had seen no text this is a normal cancel/steer;
  // otherwise keep sending parts for a while in case a reply is on its way.
  detach() {
    if (!this.hasShownText) {
      this.controller.abort(this.abortedError());
      return;
    }

    this.timer = setTimeout(() => this.controller.abort(this.abortedError()), this.handoffMs);
    this.timer.unref?.();
  }

  emit(key, text) {
    // A retried batch must not repeat what the user already saw.
    if (this.emitted.has(key)) {
      return;
    }

    this.emitted.add(key);

    if (this.listener) {
      this.deliver(text);
    } else {
      this.backlog += text;
    }
  }

  deliver(text) {
    if (!this.listener?.onInterim) {
      return;
    }

    this.hasShownText = true;
    this.shown += text;
    this.listener.onInterim(text);
  }

  canJoin() {
    return this.hasShownText && !this.closed && !this.controller.signal.aborted;
  }

  // Notes for the part about to be sent. The final part repeats all of them.
  notesForBatch(index, total) {
    const notes = this.notes.filter(
      (note) => index === total - 1 || note.batch === undefined || note.batch === index
    );

    notes.forEach((note) => {
      note.batch = index;
    });

    return notes;
  }

  // Notes that arrived after the final part had already been sent.
  takeLateNotes() {
    const notes = this.notes.filter((note) => note.batch === undefined);

    notes.forEach((note) => {
      note.batch = -1;
    });

    return notes;
  }

  resetNotes() {
    this.notes.forEach((note) => {
      delete note.batch;
    });
  }
}
