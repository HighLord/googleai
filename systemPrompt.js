// Google AI Mode has no system role, so a "system prompt" can only be sent as
// ordinary text. These helpers decide where that text goes.

const SYSTEM_ROLES = new Set(['system', 'developer']);

const CHAT_INTRO = 'Follow these instructions for this entire conversation:';
const CHAT_FIRST_MESSAGE_LABEL = 'My first message:';

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hasText(content) {
  if (typeof content === 'string') {
    return content.trim().length > 0;
  }

  if (Array.isArray(content)) {
    return content.some((part) => part?.type === 'text' && trimmed(part.text).length > 0);
  }

  return false;
}

/**
 * Web chat side. Google keeps the conversation inside one tab, so the
 * instructions only need to travel with the first message of a chat.
 */
export function composeChatMessage(systemPrompt, message) {
  const prompt = trimmed(systemPrompt);

  if (!prompt) {
    return message;
  }

  return `${CHAT_INTRO}\n${prompt}\n\n${CHAT_FIRST_MESSAGE_LABEL}\n${message}`;
}

/**
 * API side. Returns the same array untouched when nothing needs adding, so
 * callers can tell whether a prompt was injected by comparing references.
 */
export function applyApiSystemPrompt(messages, { systemPrompt, mode } = {}) {
  const prompt = trimmed(systemPrompt);

  if (!prompt || !Array.isArray(messages)) {
    return messages;
  }

  if (mode === 'if_missing') {
    const clientSentSystemMessage = messages.some(
      (message) => SYSTEM_ROLES.has(message?.role) && hasText(message.content)
    );

    if (clientSentSystemMessage) {
      return messages;
    }
  }

  return [{ role: 'system', content: prompt }, ...messages];
}
