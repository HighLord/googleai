// Splits a long prompt into parts that are sent as consecutive messages in one
// Google AI Mode chat. Each part is wrapped in text telling the model not to
// answer until the final part, which ends with a keyword.

// A single "word" longer than this (a base64 blob, a minified line) is sliced so
// no part can balloon past the size the chunking is meant to keep.
const MAX_TOKEN_CHARS = 4000;

// Cuts text into parts of at most `wordsPerPart` words and, when `maxChars` is
// set, at most about `maxChars` characters (the wrapper text is added on top).
// Whitespace stays attached to the word that follows it, so
// parts.join('') === text exactly.
export function splitIntoParts(text, wordsPerPart, maxChars = 0) {
  const size = Math.max(1, wordsPerPart);
  const tokenCap = maxChars > 0 ? Math.min(MAX_TOKEN_CHARS, maxChars) : MAX_TOKEN_CHARS;
  const tokens = (text.match(/\s*\S+|\s+$/g) ?? [text]).flatMap((token) => {
    if (token.length <= tokenCap) {
      return [token];
    }

    const slices = [];

    for (let offset = 0; offset < token.length; offset += tokenCap) {
      slices.push(token.slice(offset, offset + tokenCap));
    }

    return slices;
  });

  const parts = [];
  let current = [];
  let currentChars = 0;

  for (const token of tokens) {
    const wouldOverflow = maxChars > 0 && currentChars + token.length > maxChars;

    if (current.length > 0 && (current.length >= size || wouldOverflow)) {
      parts.push(current.join(''));
      current = [];
      currentChars = 0;
    }

    current.push(token);
    currentChars += token.length;
  }

  if (current.length > 0) {
    parts.push(current.join(''));
  }

  return parts;
}

export function wrapPart(part, index, total, keyword, systemPrompt = '') {
  const position = `${index}/${total}`;

  if (index < total) {
    return [
      `[PART ${index} OF ${total} - DO NOT ANSWER YET]`,
      `This is part ${index} of ${total} of ONE long message, delivered in pieces because it is too long to send at once. It is not a question. Do not answer, summarize, search or comment on it. Wait until the final part, which ends with the keyword ${keyword}.`,
      `Reply with exactly this one line and nothing else: RECEIVED ${position}`,
      '',
      `----- BEGIN PART ${position} -----`,
      part,
      `----- END PART ${position} (more parts follow) -----`,
      '',
      `Reminder: part ${index} of ${total} is not the end. Do not respond to the content yet. Reply only: RECEIVED ${position}`
    ].join('\n');
  }

  // The saved system prompt also sits inside part 1, where Google was told not to
  // act on it. Repeating it here, next to the request to answer, is what makes it count.
  const systemBlock = systemPrompt
    ? [
      '----- SYSTEM INSTRUCTIONS (apply them to your reply) -----',
      systemPrompt,
      '----- END SYSTEM INSTRUCTIONS -----',
      ''
    ]
    : [];

  const systemReminder = systemPrompt
    ? ' Also follow the SYSTEM INSTRUCTIONS block above in your reply.'
    : '';

  return [
    `[PART ${index} OF ${total} - FINAL PART]`,
    `This is the final part of the long message (${total} parts in total).`,
    '',
    `----- BEGIN PART ${position} -----`,
    part,
    `----- END PART ${position} -----`,
    keyword,
    '',
    ...systemBlock,
    `You have now received every part, ending with the keyword ${keyword}. Join parts 1 to ${total} in order into the single original message and respond to it now: follow the System instructions and the FUNCTION CALLING rules inside it exactly, and reply as the assistant to its final message.${systemReminder} Do not reply with RECEIVED.`
  ].join('\n');
}

// Returns the messages to send, in order. A prompt that fits in one part is
// returned unchanged.
export function planMessages(prompt, { thresholdChars, wordsPerPart, maxChars = 0, keyword, systemPrompt = '' }) {
  if (!thresholdChars || prompt.length <= thresholdChars) {
    return [prompt];
  }

  const parts = splitIntoParts(prompt, wordsPerPart, maxChars);

  if (parts.length <= 1) {
    return [prompt];
  }

  return parts.map((part, i) => wrapPart(part, i + 1, parts.length, keyword, systemPrompt));
}
