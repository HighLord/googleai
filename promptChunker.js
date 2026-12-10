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

// Each retry of a failed batch needs a framing that has not been tried yet, so there must be more
// framings than retries: 5 retries + the original for intermediate batches, 10 + the original for the rest.
export const INTERMEDIATE_FRAMING_COUNT = 7;
export const FINAL_FRAMING_COUNT = 12;
export const SINGLE_FRAMING_COUNT = 12;

function buildIntermediateFraming(part, index, total, position, keyword, variant = 0) {
  switch (variant % INTERMEDIATE_FRAMING_COUNT) {
    case 1:
      return [
        `<chunk index="${index}" total="${total}" status="incomplete">`,
        `Store this segment silently. Do not analyze, search, or answer yet. More segments follow until ${keyword}.`,
        `Respond only with: RECEIVED ${position}`,
        '',
        part,
        '</chunk>',
        `Acknowledge receipt with only: RECEIVED ${position}`
      ].join('\n');

    case 2:
      return [
        `Buffered message segment ${position}. Hold this text in memory and wait for the remaining segments (ending with ${keyword}).`,
        `Output only: RECEIVED ${position}`,
        '',
        `=== SEGMENT ${position} START ===`,
        part,
        `=== SEGMENT ${position} END ===`
      ].join('\n');

    case 3:
      return [
        `Chunk ${position} (continuation pending, end marker: ${keyword}).`,
        `Do not process or answer yet. Reply solely with: RECEIVED ${position}`,
        '',
        '```text',
        part,
        '```'
      ].join('\n');

    case 4:
      return [
        `Note ${index} of ${total} (incomplete — wait for ${keyword} before answering).`,
        `Please reply with just: RECEIVED ${position}`,
        '',
        '---',
        part,
        '---'
      ].join('\n');

    case 5:
      return [
        `Segment ${position} of a multi-part message follows (the last segment ends with ${keyword}).`,
        `This segment is background material only; do not respond to it. Your whole reply must be: RECEIVED ${position}`,
        '',
        '<<<<<<<<',
        part,
        '>>>>>>>>'
      ].join('\n');

    case 6:
      return [
        `FYI: the text below is piece ${index} out of ${total}. The sender will finish the message in later pieces (the final piece ends with ${keyword}).`,
        `Nothing to look up or answer yet. Just confirm with the single line: RECEIVED ${position}`,
        '',
        '[BEGIN]',
        part,
        '[END]'
      ].join('\n');

    case 0:
    default:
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
}

function buildFinalFraming(part, index, total, position, keyword, systemPrompt = '', variant = 0) {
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

  switch (variant % FINAL_FRAMING_COUNT) {
    case 1:
      return [
        `<chunk index="${index}" total="${total}" status="final">`,
        part,
        '</chunk>',
        keyword,
        '',
        ...systemBlock,
        `All ${total} segments are now complete. Concatenate segments 1 through ${total} in order and respond as the assistant to the final message, strictly following the System instructions and FUNCTION CALLING rules.${systemReminder} Do not output RECEIVED.`
      ].join('\n');

    case 2:
      return [
        `=== SEGMENT ${position} (FINAL) ===`,
        part,
        `=== END (${keyword}) ===`,
        '',
        ...systemBlock,
        `That was the last segment (${total} of ${total}). Reconstruct the full conversation from segments 1-${total} and answer the final user/tool message now. Obey all System instructions and FUNCTION CALLING rules.${systemReminder}`
      ].join('\n');

    case 3:
      return [
        `Final piece ${position}:`,
        '---',
        part,
        '---',
        keyword,
        '',
        ...systemBlock,
        'Instructions:',
        `1. Combine parts 1 to ${total} in order.`,
        '2. Follow the System instructions and FUNCTION CALLING rules in the combined prompt.',
        `3. Reply as the assistant to the final message now (not RECEIVED).${systemReminder}`
      ].join('\n');

    case 4:
      return [
        `Part ${position} (end):`,
        part,
        keyword,
        '',
        ...systemBlock,
        `All ${total} parts received. Read parts 1-${total} together as one prompt, follow all System and FUNCTION CALLING instructions, and give the assistant's reply now.${systemReminder}`
      ].join('\n');

    case 5:
      return [
        `Segment ${position} (the last one):`,
        '"""',
        part,
        '"""',
        keyword,
        '',
        ...systemBlock,
        `The message is now fully delivered in ${total} segments. Put them together in order and write the assistant's answer to the final message. Apply the System instructions and FUNCTION CALLING rules.${systemReminder} Answer with real content, not RECEIVED.`
      ].join('\n');

    case 6:
      return [
        `<final_part index="${index}" total="${total}">`,
        part,
        '</final_part>',
        `<end_marker>${keyword}</end_marker>`,
        '',
        ...systemBlock,
        `Transmission finished. Treat segments 1-${total} as a single prompt and provide the assistant's full response to its last message, honoring the System instructions and FUNCTION CALLING rules.${systemReminder} Do not answer with RECEIVED.`
      ].join('\n');

    case 7:
      return [
        `Last section (${position}) of the long prompt is below, followed by the end marker ${keyword}.`,
        '',
        '>>>',
        part,
        '<<<',
        keyword,
        '',
        ...systemBlock,
        `Everything has arrived. Read all ${total} sections as one continuous prompt and reply to it now as the assistant. Follow the System instructions and FUNCTION CALLING rules strictly.${systemReminder} No acknowledgement is needed; give the actual response.`
      ].join('\n');

    case 8:
      return [
        `[${position}] FINAL SEGMENT`,
        part,
        `[END OF TRANSMISSION ${keyword}]`,
        '',
        ...systemBlock,
        `You now hold all ${total} segments. Merge them in order, then produce the assistant's reply to the merged prompt. Abide by the System instructions and FUNCTION CALLING rules.${systemReminder} Please do not just say RECEIVED.`
      ].join('\n');

    case 9:
      return [
        `Here is the closing portion (${position}) of my message:`,
        '',
        part,
        '',
        keyword,
        '',
        ...systemBlock,
        `That completes the message (${total} portions in total). Combine the portions in order and respond to it as the assistant, following the System instructions and FUNCTION CALLING rules it contains.${systemReminder} A real reply is needed here, not RECEIVED.`
      ].join('\n');

    case 10:
      return [
        `## Part ${position} (final)`,
        '',
        part,
        '',
        `**${keyword}**`,
        '',
        ...systemBlock,
        `All parts have been delivered. Stitch parts 1 through ${total} together and answer the combined prompt as the assistant would, obeying the System instructions and FUNCTION CALLING rules.${systemReminder} Skip the acknowledgement and reply with the actual answer.`
      ].join('\n');

    case 11:
      return [
        `Final part ${position} of ${total}:`,
        '~~~',
        part,
        '~~~',
        keyword,
        '',
        ...systemBlock,
        `The message is complete. Using parts 1-${total} as one prompt, write the assistant's response to its final message now. System instructions and FUNCTION CALLING rules apply.${systemReminder} RECEIVED is not an acceptable reply.`
      ].join('\n');

    case 0:
    default:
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
}

export function wrapSinglePrompt(prompt, variant = 0) {
  switch (variant % SINGLE_FRAMING_COUNT) {
    case 1:
      return `Please read the following prompt carefully and respond as the assistant, following all instructions and any FUNCTION CALLING rules:\n\n${prompt}`;
    case 2:
      return `<request>\n${prompt}\n</request>\n\nRespond to the request above as the assistant, following all System and FUNCTION CALLING instructions.`;
    case 3:
      return `Respond directly as the assistant to the final message below, following all System instructions and FUNCTION CALLING rules:\n\n---\n${prompt}\n---`;
    case 4:
      return `The message below includes its own instructions. Reply to it as the assistant and apply every instruction (System and FUNCTION CALLING) contained in it.\n\n${prompt}`;
    case 5:
      return `<prompt>\n${prompt}\n</prompt>\n\nWrite the assistant's reply to the prompt above. Follow the System instructions and FUNCTION CALLING rules inside it.`;
    case 6:
      return `${prompt}\n\n(Answer the message above as the assistant, obeying its System instructions and FUNCTION CALLING rules.)`;
    case 7:
      return `"""\n${prompt}\n"""\n\nProvide the assistant's response to the text between the triple quotes, following all System and FUNCTION CALLING instructions.`;
    case 8:
      return `Task input:\n\n${prompt}\n\nProduce the assistant's answer to the final message above and respect all instructions it contains.`;
    case 9:
      return `[BEGIN MESSAGE]\n${prompt}\n[END MESSAGE]\n\nPlease respond to the message above now, applying its System instructions and FUNCTION CALLING rules.`;
    case 10:
      return `Below is a conversation transcript. Continue it by writing the assistant's next reply, following all System and FUNCTION CALLING instructions.\n\n${prompt}`;
    case 11:
      return `${prompt}\n\n---\nRespond now as the assistant to the final message above. Follow the System instructions and FUNCTION CALLING rules.`;
    case 0:
    default:
      return prompt;
  }
}

export function wrapPart(part, index, total, keyword, systemPrompt = '', variant = 0) {
  const position = `${index}/${total}`;

  if (index < total) {
    return buildIntermediateFraming(part, index, total, position, keyword, variant);
  }

  return buildFinalFraming(part, index, total, position, keyword, systemPrompt, variant);
}

// Picks a random framing variant for a batch, avoiding variants in `usedVariants` when possible.
export function pickRandomFramingVariant(totalCount, usedVariants = new Set()) {
  const candidates = [];

  for (let i = 0; i < totalCount; i++) {
    if (!usedVariants.has(i)) {
      candidates.push(i);
    }
  }

  const pool = candidates.length > 0
    ? candidates
    : Array.from({ length: totalCount }, (_, i) => i);

  return pool[Math.floor(Math.random() * pool.length)];
}

// Returns structured chunk descriptors so callers can resend any individual batch
// with an alternate framing without losing the raw part content.
export function planMessageParts(prompt, { thresholdChars, wordsPerPart, maxChars = 0, keyword, systemPrompt = '' }) {
  if (!thresholdChars || prompt.length <= thresholdChars) {
    return {
      isChunked: false,
      parts: [prompt],
      messages: [prompt]
    };
  }

  const parts = splitIntoParts(prompt, wordsPerPart, maxChars);

  if (parts.length <= 1) {
    return {
      isChunked: false,
      parts: [prompt],
      messages: [prompt]
    };
  }

  return {
    isChunked: true,
    parts,
    messages: parts.map((part, i) => wrapPart(part, i + 1, parts.length, keyword, systemPrompt, 0))
  };
}

// Returns the messages to send, in order. A prompt that fits in one part is
// returned unchanged.
export function planMessages(prompt, options) {
  return planMessageParts(prompt, options).messages;
}
