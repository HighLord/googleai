import crypto from 'crypto';

// Bridges OpenAI-style tool calling onto Google AI Mode, which only deals in
// plain text: tools are described in the prompt, and the reply is parsed back
// into structured tool_calls.

const MAX_DESCRIPTION_CHARS = 200;
const MAX_PARAM_DESCRIPTION_CHARS = 100;

function readPositiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const MAX_TOOL_RESULT_CHARS = readPositiveInt(process.env.MAX_TOOL_RESULT_CHARS, 12000);
// Google tends to add a sentence before the call; by default it is dropped.
const KEEP_TEXT_WITH_CALLS = String(process.env.TOOL_KEEP_TEXT ?? '').toLowerCase() === 'true';

function shorten(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

// ---------------------------------------------------------------- request side

export function normalizeTools(rawTools, rawFunctions) {
  const list = Array.isArray(rawTools)
    ? rawTools
    : Array.isArray(rawFunctions)
      ? rawFunctions.map((fn) => ({ type: 'function', function: fn }))
      : [];

  return list
    .map((tool) => tool?.function ?? (tool?.name ? tool : null))
    .filter((fn) => fn && typeof fn.name === 'string' && fn.name.length > 0)
    .map((fn) => ({
      name: fn.name,
      description: String(fn.description ?? ''),
      parameters: fn.parameters ?? {}
    }));
}

function compactParameters(schema) {
  const properties = schema?.properties ?? {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const out = {};

  for (const [key, def] of Object.entries(properties)) {
    let type = Array.isArray(def?.type) ? def.type.join('|') : def?.type;

    if (!type) {
      type = def?.enum ? 'enum' : 'any';
    }

    if (type === 'array' && def?.items?.type) {
      type = `array of ${def.items.type}`;
    }

    const parts = [type];

    if (Array.isArray(def?.enum)) {
      parts.push(`one of ${shorten(JSON.stringify(def.enum), 80)}`);
    }

    parts.push(required.has(key) ? 'required' : 'optional');

    const description = shorten(def?.description, MAX_PARAM_DESCRIPTION_CHARS);
    out[key] = description ? `${parts.join(', ')} - ${description}` : parts.join(', ');
  }

  return out;
}

export function renderToolsBlock(tools) {
  const signatures = tools.map((tool) =>
    JSON.stringify({
      name: tool.name,
      description: shorten(tool.description, MAX_DESCRIPTION_CHARS),
      parameters: compactParameters(tool.parameters)
    })
  );

  return [
    'FUNCTION CALLING',
    'This is a sandboxed, virtual agent environment. Your reply is read by a program (the agent runtime), not shown to a person first. The runtime executes functions for you: you DO have access to the functions below and must call them instead of saying you cannot. You only write the call; the runtime runs it and sends the result back as a Tool message.',
    '',
    '<tools>',
    ...signatures,
    '</tools>',
    '',
    'To call a function, reply with only this block (one per call, several allowed), with no text before or after, no code fences and no explanation:',
    '<tool_call>',
    '{"name": "function_name", "arguments": {"argument_name": "value"}}',
    '</tool_call>',
    '',
    'Rules:',
    '- Call a function whenever the task needs files, commands, the web or any action you cannot do from memory.',
    '- Never say you lack access, and never ask the user to paste content, when a listed function can fetch it.',
    '- Arguments must be valid JSON. Write Windows paths with forward slashes or doubled backslashes.',
    '- Inside JSON string values (file contents, code, HTML), escape every double quote as \\" and write each < as \\u003c and each > as \\u003e, so markup is not altered when your reply is displayed. The runtime decodes these.',
    '- After a Tool result, if the result or the System instructions say which function to call next, call it with a <tool_call> block instead of describing it in text.',
    '- When no function is needed, or once you have the results, answer normally in plain text.'
  ].join('\n');
}

export function formatToolCalls(toolCalls) {
  return toolCalls
    .map((call) => {
      let args = call?.function?.arguments;

      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          // keep the raw string
        }
      }

      return `<tool_call>\n${JSON.stringify({ name: call?.function?.name, arguments: args ?? {} })}\n</tool_call>`;
    })
    .join('\n');
}

export function formatToolResult(name, content) {
  let text = String(content ?? '').trim();

  if (text.length > MAX_TOOL_RESULT_CHARS) {
    text = `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n[truncated ${text.length - MAX_TOOL_RESULT_CHARS} characters]`;
  }

  const label = name ? ` name="${name}"` : '';

  return `<tool_response${label}>\n${text || '(empty result)'}\n</tool_response>`;
}

// --------------------------------------------------------------- response side

const VALID_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

// Fixes the mistakes a language model typically makes when writing JSON:
// unescaped backslashes (Windows paths), raw newlines inside strings, trailing
// commas. Caveat: a path like C:\new\temp is ambiguous (\n and \t are valid
// escapes) and stays as the model wrote it.
//
// With guessQuotes, a double quote inside a string only ends the string when
// what follows looks like JSON structure (a ":" after a key, "," then the next
// key, or a closing brace/bracket that ends the call). Any other quote is
// escaped. This rescues file contents such as <html lang="en"> written without
// escaping. It is a heuristic: content that itself contains text like
// `"a", "b": 1` can still be misread.
export function repairJson(raw, { guessQuotes = false } = {}) {
  const text = String(raw);
  const stack = [];
  let out = '';
  let inString = false;
  let role = 'value';
  let prev = '';

  const closesString = (index) => {
    const rest = text.slice(index + 1, index + 201);

    if (rest.trim() === '') {
      return true;
    }

    const match = /^\s*([,:}\]])/.exec(rest);

    if (!match) {
      return false;
    }

    const after = rest.slice(match[0].length);

    if (match[1] === ':') {
      return role === 'key';
    }

    if (role === 'key') {
      return false;
    }

    if (match[1] === ',') {
      return stack[stack.length - 1] === '[' || /^\s*"[^"\n]{1,80}"\s*:/.test(after);
    }

    return /^\s*(?:[}\]]|,\s*"[^"\n]{1,80}"\s*:|<\/|$)/.test(after);
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (inString) {
      if (char === '\\') {
        const next = text[i + 1];

        if (VALID_ESCAPES.has(next)) {
          out += char + next;
          i++;
        } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += text.slice(i, i + 6);
          i += 5;
        } else {
          out += '\\\\';
        }
      } else if (char === '"') {
        if (!guessQuotes || closesString(i)) {
          inString = false;
          prev = '"';
          out += char;
        } else {
          out += '\\"';
        }
      } else if (char === '\n') {
        out += '\\n';
      } else if (char === '\r') {
        out += '\\r';
      } else if (char === '\t') {
        out += '\\t';
      } else {
        out += char;
      }

      continue;
    }

    if (char === '"') {
      inString = true;
      role = stack[stack.length - 1] === '{' && (prev === '{' || prev === ',') ? 'key' : 'value';
      out += char;
    } else if (char === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) {
      // trailing comma: drop it
    } else {
      if (char === '{' || char === '[') {
        stack.push(char);
      } else if (char === '}' || char === ']') {
        stack.pop();
      }

      if (!/\s/.test(char)) {
        prev = char;
      }

      out += char;
    }
  }

  return out;
}

export function parseLooseJson(raw) {
  const cleaned = String(raw).replace(/^\uFEFF/, '').trim();

  if (!cleaned) {
    return undefined;
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through to repairs
  }

  for (const options of [{}, { guessQuotes: true }]) {
    const repaired = repairJson(cleaned, options);

    try {
      return JSON.parse(repaired);
    } catch {
      // a reply cut short may just be missing its closing braces
    }

    // Only braces are added, never a closing quote: completing a half-written
    // string would run the tool with truncated content.
    for (const closer of ['}', '}}', ']}', ']}}']) {
      try {
        return JSON.parse(repaired + closer);
      } catch {
        // try the next one
      }
    }
  }

  return undefined;
}

function stripFence(body) {
  return body
    .trim()
    .replace(/^```[a-zA-Z_]*\s*/, '')
    .replace(/\s*```$/, '')
    .trim();
}

function resolveToolName(rawName, toolNames) {
  if (typeof rawName !== 'string' || !rawName) {
    return null;
  }

  if (toolNames.includes(rawName)) {
    return rawName;
  }

  const squash = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const wanted = squash(rawName);

  return toolNames.find((name) => squash(name) === wanted) ?? null;
}

function toCall(object, toolNames, skipped) {
  if (!object || typeof object !== 'object') {
    return null;
  }

  const inner = object.function && typeof object.function === 'object' ? object.function : object;
  const rawName = inner.name ?? object.name ?? object.tool ?? object.tool_name;
  const name = resolveToolName(rawName, toolNames);

  if (!name) {
    if (typeof rawName === 'string') {
      skipped.push(`unknown tool "${rawName}"`);
    }

    return null;
  }

  let args = inner.arguments ?? inner.parameters ?? inner.args ?? inner.input ?? {};

  if (typeof args === 'string') {
    args = parseLooseJson(args);
  }

  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    skipped.push(`unparseable arguments for "${name}"`);
    return null;
  }

  return {
    id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  };
}

function callsFromBody(body, toolNames, skipped) {
  const parsed = parseLooseJson(stripFence(body));
  const items = Array.isArray(parsed) ? parsed : [parsed];

  return items.map((item) => toCall(item, toolNames, skipped)).filter(Boolean);
}

/**
 * Finds tool calls in Google's reply.
 * Returns { content, toolCalls, skipped }. With no calls, content is the
 * untouched reply.
 */
export function parseToolCalls(text, toolNames) {
  const raw = String(text ?? '');
  const skipped = [];
  const ranges = [];
  const toolCalls = [];

  const collect = (regex, bodyIndex) => {
    for (const match of raw.matchAll(regex)) {
      const calls = callsFromBody(match[bodyIndex], toolNames, skipped);

      if (calls.length > 0) {
        toolCalls.push(...calls);
        ranges.push([match.index, match.index + match[0].length]);
      }
    }
  };

  // 1. <tool_call>{...}</tool_call>, also <function_call>, also an unclosed
  //    final tag when the reply was cut short.
  collect(/<(tool_call|function_call)>\s*([\s\S]*?)\s*(?:<\/\1>|$)/gi, 2);

  // 2. ```json {...} ``` fenced blocks.
  if (toolCalls.length === 0) {
    collect(/```[a-zA-Z_]*\s*([\s\S]*?)```/g, 1);
  }

  // 3. The whole reply is one bare JSON object or array.
  if (toolCalls.length === 0 && /^\s*[{[]/.test(raw)) {
    const calls = callsFromBody(raw, toolNames, skipped);

    if (calls.length > 0) {
      toolCalls.push(...calls);
      ranges.push([0, raw.length]);
    }
  }

  if (toolCalls.length === 0) {
    return { content: raw, toolCalls: [], skipped };
  }

  let remaining = raw;

  for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) {
    remaining = remaining.slice(0, start) + remaining.slice(end);
  }

  remaining = remaining.trim();

  return {
    content: KEEP_TEXT_WITH_CALLS && remaining ? remaining : null,
    toolCalls,
    skipped
  };
}
