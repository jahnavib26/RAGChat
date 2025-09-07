import {
    OPENAI_API_KEY,
    OPENAI_BASE_URL,
    OPENAI_FALLBACKS,
    OPENAI_MODEL,
} from '../utils/config';

const MODEL     = OPENAI_MODEL || 'gpt-4o-mini';
const BASE_URL  = OPENAI_BASE_URL || 'https://api.openai.com/v1';
const FALLBACKS = Array.isArray(OPENAI_FALLBACKS) ? OPENAI_FALLBACKS : [];



// -------- config knobs --------
const TIMEOUT_MS = 30_000;           // first request timeout
const STREAM_TIMEOUT_MS = 60_000;    // stream timeout (after first byte)
const MAX_TOOL_ROUNDS = 2;           // allow tool->followup->tool up to depth 2
const MAX_CONTEXT_CHARS = 3500;      // trim context entries
const MAX_MSG_CHARS = 4000;          // trim per message content

// You already pass history trimmed in App.js, but we defensively trim again here:
function trimMessage(m) {
  return { ...m, content: String(m.content || '').slice(0, MAX_MSG_CHARS) };
}
function trimContextDoc(d) {
  const t = String(d.text || '').replace(/\s+/g, ' ').trim();
  return { ...d, text: t.length > MAX_CONTEXT_CHARS ? t.slice(0, MAX_CONTEXT_CHARS) + '…' : t };
}

// Validate/normalize tool args so we don't crash on malformed JSON
function parseToolArgs(raw, schema = {}) {
  try {
    const parsed = JSON.parse(raw ?? '{}');
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

// Retry helper with exponential backoff + jitter
async function withRetries(fn, { retries = 2, baseDelay = 400 }) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i === retries) break;
      const jitter = Math.random() * 150;
      await new Promise(r => setTimeout(r, baseDelay * (2 ** i) + jitter));
    }
  }
  throw lastErr;
}

function abortAfter(ms) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort('timeout'), ms);
  return { signal: ctrl.signal, cancel: () => clearTimeout(id) };
}

// ---- OpenAI REST wrappers ----
async function openaiChat({ model, body, timeoutMs = TIMEOUT_MS }) {
  const { signal, cancel } = abortAfter(timeoutMs);
  try {
    const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model, ...body }),
      signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`OpenAI ${res.status}: ${txt || res.statusText}`);
    }
    return res;
  } finally {
    cancel();
  }
}

function buildSystemPrompt(contextDocs = []) {
  const lines = [
    'You are RagChat, a concise, helpful assistant.',
    'Use the CONTEXT when relevant; if unsure, say so briefly.',
    'If the user asks to remember something, call the tool save_note(text).',
    'If the user asks for a reminder, call the tool create_reminder(title, due_at, note_id?).',
    'Do not reveal chain-of-thought.',
  ];
  const ctx = (contextDocs || []).map(trimContextDoc);
  const block = ctx.length
    ? 'CONTEXT:\n' + ctx.map((d, i) => `(${i + 1}) [${d.source || 'local'}] ${d.text}`).join('\n---\n')
    : 'CONTEXT:\n(none)';
  return lines.join(' ') + '\n\n' + block;
}

const TOOL_SPEC = [
  {
    type: 'function',
    function: {
      name: 'save_note',
      description: 'Save a user note to memory and RAG so it can be recalled later.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Full text to remember.' } },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_reminder',
      description: 'Create a reminder with a title and due_at (ISO string).',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          due_at: { type: 'string', description: 'ISO timestamp' },
          note_id: { type: ['string', 'null'], nullable: true },
        },
        required: ['title', 'due_at'],
      },
    },
  },
];

// Stream parser that tolerates split boundaries + emits tokens
async function pumpStream(response, onToken, timeoutMs = STREAM_TIMEOUT_MS) {
  if (!response.body) throw new Error('No response body for stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  // stream watchdog: abort if no chunks arrive for too long
  let lastChunkAt = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - lastChunkAt > timeoutMs) {
      try { reader.cancel(); } catch {}
      clearInterval(watchdog);
    }
  }, Math.min(5_000, timeoutMs / 2));

  let full = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      lastChunkAt = Date.now();
      buffer += decoder.decode(value, { stream: true });

      // handle possible multi-line or partial lines
      const lines = buffer.split('\n');
      buffer = lines.pop() || ''; // keep tail (possibly partial) for next read

      for (const line of lines) {
        const m = line.match(/^data:\s*(.*)$/);
        if (!m) continue;
        const data = m[1];
        if (data === '[DONE]') { reader.cancel().catch(() => {}); break; }
        try {
          const j = JSON.parse(data);
          const delta = j?.choices?.[0]?.delta?.content || '';
          if (delta) {
            full += delta;
            onToken?.(delta);
          }
        } catch {
          // ignore JSON parse errors for partial lines
        }
      }
    }
  } finally {
    clearInterval(watchdog);
  }
  return full;
}

async function runFirstPass({ model, messages }) {
  // Non-stream, tool_choice:auto
  const res = await withRetries(
    () => openaiChat({
      model,
      body: { messages, tools: TOOL_SPEC, tool_choice: 'auto', stream: false, temperature: 0.7 },
    }),
    { retries: 1 }
  );
  const json = await res.json();
  const choice = json?.choices?.[0];
  return choice?.message || { role: 'assistant', content: '' };
}

async function runSecondPassStream({ model, messages, onToken }) {
  const res = await withRetries(
    () => openaiChat({
      model,
      body: { messages, stream: true, temperature: 0.7 },
      timeoutMs: STREAM_TIMEOUT_MS,
    }),
    { retries: 1 }
  );
  return pumpStream(res, onToken, STREAM_TIMEOUT_MS);
}

/**
 * askLLM({ history, contextDocs, toolkit, onToken })
 * - history: [{role:'user'|'assistant', content:'...'}] (last N turns only; we'll trim again)
 * - contextDocs: [{id, text, source, score}] -> compressed into a system block
 * - toolkit: { save_note: fn({text}), create_reminder: fn({title, due_at, note_id}) }
 * - onToken: (partialText)=>void for streaming
 */
export async function askLLM({ history, contextDocs = [], toolkit, onToken }) {
  const baseMessages = [
    { role: 'system', content: buildSystemPrompt(contextDocs) },
    ...history.map(trimMessage),
  ];

  // Try primary + fallbacks
  const models = [OPENAI_MODEL, ...(Array.isArray(OPENAI_FALLBACKS) ? OPENAI_FALLBACKS : [])];

  let lastError = null;
  for (const model of models) {
    try {
      const final = await runWithTools({ model, baseMessages, toolkit, onToken });
      return final;
    } catch (e) {
      lastError = e;
      // try the next model
    }
  }
  throw lastError || new Error('All models failed');
}

async function runWithTools({ model, baseMessages, toolkit, onToken }) {
  // First pass: let the model decide if tools are needed
  let messages = baseMessages.slice();
  let rounds = 0;

  // We allow tool chains up to MAX_TOOL_ROUNDS
  while (rounds <= MAX_TOOL_ROUNDS) {
    const m = await runFirstPass({ model, messages });
    const toolCalls = m?.tool_calls || [];

    if (!toolCalls?.length) {
      // No tools to call; either the model gave final text or is empty.
      if (m?.content) {
        // Stream the "final pass" anyway to keep UX consistent with other branches:
        // (We can do a quick one-shot stream on the same content by chunking manually)
        onToken?.(m.content);
        return m.content;
      }
      // If content is empty, do a tiny streaming finalize on the same messages
      return await runSecondPassStream({ model, messages: [...messages, m], onToken });
    }

    // Execute tools and append tool outputs
    const toolResults = [];
    for (const tc of toolCalls) {
      const name = tc.function?.name;
      const args = parseToolArgs(tc.function?.arguments);
      try {
        if (name === 'save_note' && toolkit?.save_note) {
          const text = String(args?.text ?? '');
          const out = await toolkit.save_note({ text });
          toolResults.push({ tool_call_id: tc.id, name, content: JSON.stringify(out ?? {}) });
        } else if (name === 'create_reminder' && toolkit?.create_reminder) {
          const payload = {
            title: String(args?.title ?? ''),
            due_at: String(args?.due_at ?? ''),
            note_id: args?.note_id ?? null,
          };
          const out = await toolkit.create_reminder(payload);
          toolResults.push({ tool_call_id: tc.id, name, content: JSON.stringify(out ?? {}) });
        } else {
          toolResults.push({ tool_call_id: tc.id, name, content: JSON.stringify({ error: 'Unknown tool' }) });
        }
      } catch (e) {
        toolResults.push({ tool_call_id: tc.id, name, content: JSON.stringify({ error: String(e?.message || e) }) });
      }
    }

    // Ask the model to finalize with tool outputs; stream this pass
    const followup = [
      ...messages,
      m, // assistant that requested tools
      ...toolResults.map(tr => ({
        role: 'tool',
        tool_call_id: tr.tool_call_id,
        name: tr.name,
        content: tr.content,
      })),
    ];

    // The model *might* call tools again; we handle one more loop.
    // For UX, we stream the final if it chooses to finalize here, else loop again.
    // We do a non-stream check first to inspect if it wants more tools:
    const probe = await runFirstPass({ model, messages: followup });
    const moreTools = probe?.tool_calls?.length;
    if (moreTools && rounds + 1 < MAX_TOOL_ROUNDS) {
      messages = followup; // append and loop for another tool round
      rounds += 1;
      continue;
    }

    // Final streamed pass
    return await runSecondPassStream({ model, messages: followup, onToken });
  }

  // If we somehow exit the loop without returning, just run once more to finalize
  return await runSecondPassStream({ model, messages: baseMessages, onToken });
}
