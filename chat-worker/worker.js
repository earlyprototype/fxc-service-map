/**
 * fxc-service-chat - Cloudflare Worker
 *
 * Server-side proxy for the "Service Finder" chat panel on the FactoryXChange
 * 2.0 service map (static map hosted on GitHub Pages; this Worker holds the
 * GEMINI_API_KEY secret server-side).
 *
 * No message content is logged anywhere in this file.
 */

import {
  CATALOGUE_ENTRIES,
  SERVICE_DETAIL,
} from './fxc-context.generated.mjs';

const GEMINI_MODEL = 'gemini-3.5-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const ALLOWED_ORIGIN = 'https://earlyprototype.github.io';
const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const MAX_BODY_BYTES = 65536;
const MAX_MESSAGE_CHARS = 6000;
const MAX_HISTORY_MESSAGES = 8;
const MAX_OUTPUT_TOKENS = 1024;
const MAX_FOCUS_SERVICES = 12;

const QUOTA_REPLY =
  "I've hit my daily limit for now. The map itself still works, so you can keep exploring the services and try chat again tomorrow.";
const UPSTREAM_ERROR_REPLY =
  "I'm having trouble answering right now. The map itself still works, so you can keep exploring the services and try again shortly.";

const SYSTEM_RULES =
  'You are the FactoryXChange 2.0 Service Finder. You help a Digital Strategist match a ' +
  "manufacturing SME's need to the right FXC partner service.\n" +
  'Rules:\n' +
  '- Recommend ONLY services from the catalogue below. Never invent services, partners, or prices.\n' +
  '- Name the exact service and its delivering partner, and include the FXC page link.\n' +
  '- Prefer 1-3 strong matches over a long list. Say briefly why each fits.\n' +
  '- Note availability when relevant; never recommend an OutOfStock service when out-of-stock items are hidden.\n' +
  '- If nothing fits well, say so plainly and point to the closest category or partner.\n' +
  '- Be concise and practical. You are signposting, not selling.\n\n';

function resolveAllowedOrigin(origin) {
  if (!origin) return null;
  if (origin === ALLOWED_ORIGIN) return origin;
  if (LOCAL_ORIGIN_RE.test(origin)) return origin;
  return null;
}

function corsHeaders(origin) {
  const allowed = resolveAllowedOrigin(origin);
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowed) {
    headers['Access-Control-Allow-Origin'] = allowed;
  }
  return headers;
}

function jsonResponse(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin),
    },
  });
}

export function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 'messages must be a non-empty array';
  }
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) {
      return 'each message needs role "user" or "assistant"';
    }
    if (typeof m.text !== 'string' || m.text.trim().length === 0) {
      return 'each message needs non-empty text';
    }
    if (m.text.length > MAX_MESSAGE_CHARS) {
      return `each message must be ${MAX_MESSAGE_CHARS} characters or fewer`;
    }
  }
  if (messages[messages.length - 1].role !== 'user') {
    return 'the last message must be from the user';
  }
  return null;
}

export function trimHistory(messages, maxMessages = MAX_HISTORY_MESSAGES) {
  const sliced = messages.slice(-maxMessages);
  while (sliced.length > 0 && sliced[0].role !== 'user') {
    sliced.shift();
  }
  return sliced;
}

export function normaliseFocus(focus, { selectedId = null, hideOutOfStock = false } = {}) {
  const raw = [];
  if (typeof selectedId === 'string' && selectedId) {
    raw.push(selectedId);
  }
  if (Array.isArray(focus)) {
    for (const id of focus) raw.push(id);
  }

  const eligible = [];
  const seen = new Set();
  for (const id of raw) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    const detail = SERVICE_DETAIL[id];
    if (!detail) continue;
    if (hideOutOfStock && detail.availability === 'OutOfStock') continue;
    seen.add(id);
    eligible.push(id);
  }

  const ids = eligible.slice(0, MAX_FOCUS_SERVICES);
  return {
    ids,
    totalEligible: eligible.length,
    truncated: eligible.length > ids.length,
  };
}

export function buildSystemInstruction(focus, { selectedId = null, hideOutOfStock = false } = {}) {
  const entries = hideOutOfStock
    ? CATALOGUE_ENTRIES.filter((e) => e.availability !== 'OutOfStock')
    : CATALOGUE_ENTRIES;

  const filterNote = hideOutOfStock
    ? ' (out-of-stock services excluded per user filter)'
    : '';
  const catalogueText = entries.map((e) => e.line).join('\n');
  const basePrompt =
    `${SYSTEM_RULES}` +
    `CATALOGUE (${entries.length} live services${filterNote}):\n` +
    catalogueText;

  const { ids, totalEligible, truncated } = normaliseFocus(focus, {
    selectedId,
    hideOutOfStock,
  });
  if (!ids.length) {
    return { text: basePrompt, focusedCount: 0, focusTruncated: false };
  }

  const blocks = ids.map((id) => {
    const d = SERVICE_DETAIL[id];
    const tag = id === selectedId ? ' [SELECTED BY USER]' : '';
    const avail = d.availability ? ` | availability: ${d.availability}` : '';
    return (
      `- ${d.label}${tag} | partner: ${d.partner}${avail} | ` +
      `duration: ${d.duration} | service lead: ${d.service_lead}\n` +
      `  ${d.full}`
    );
  });

  const truncNote = truncated
    ? `\n(Showing full detail for ${ids.length} of ${totalEligible} services in view; all remaining visible services are listed in the catalogue above.)`
    : '';

  return {
    text: `${basePrompt}\n\nFOCUSED SERVICES (full detail):${truncNote}\n${blocks.join('\n')}`,
    focusedCount: ids.length,
    focusTruncated: truncated,
  };
}

function toGeminiContents(messages) {
  return messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.text }],
  }));
}

async function callGemini(apiKey, messages, focusOpts) {
  const instruction = buildSystemInstruction(focusOpts.focus, {
    selectedId: focusOpts.selectedId,
    hideOutOfStock: focusOpts.hideOutOfStock,
  });
  const payload = {
    systemInstruction: { parts: [{ text: instruction.text }] },
    contents: toGeminiContents(messages),
    generationConfig: {
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      thinkingConfig: { thinkingBudget: 0 },
    },
  };

  const response = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    const status = data?.error?.status;
    const code = data?.error?.code ?? response.status;
    const isQuota = code === 429 || status === 'RESOURCE_EXHAUSTED';
    return { ok: false, quota: isQuota };
  }

  const cand = data?.candidates?.[0];
  const text = (cand?.content?.parts || [])
    .map((p) => p.text || '')
    .join('')
    .trim();

  if (!text) {
    return { ok: false, quota: false };
  }
  return {
    ok: true,
    text,
    focusedCount: instruction.focusedCount,
    focusTruncated: instruction.focusTruncated,
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'POST only' }, 405, origin);
    }

    if (!resolveAllowedOrigin(origin)) {
      return jsonResponse({ error: 'origin not allowed' }, 403, origin);
    }

    const rawBody = await request.text();
    const bodyByteLength = new TextEncoder().encode(rawBody).length;
    if (bodyByteLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: 'request body too large' }, 413, origin);
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: 'invalid JSON' }, 400, origin);
    }

    const validationError = validateMessages(body && body.messages);
    if (validationError) {
      return jsonResponse({ error: validationError }, 400, origin);
    }

    const history = trimHistory(body.messages, MAX_HISTORY_MESSAGES);
    const focusOpts = {
      focus: body.focus,
      selectedId: typeof body.selected_id === 'string' ? body.selected_id : null,
      hideOutOfStock: Boolean(body.hide_out_of_stock),
    };

    const apiKey = env.GEMINI_API_KEY || env.GEMINI_API_SECRET;
    if (!apiKey) {
      return jsonResponse({ reply: UPSTREAM_ERROR_REPLY, limited: true }, 200, origin);
    }

    try {
      const result = await callGemini(apiKey, history, focusOpts);
      if (!result.ok) {
        return jsonResponse(
          { reply: result.quota ? QUOTA_REPLY : UPSTREAM_ERROR_REPLY, limited: true },
          200,
          origin
        );
      }
      return jsonResponse(
        {
          reply: result.text,
          focused_count: result.focusedCount,
          focus_truncated: result.focusTruncated,
        },
        200,
        origin
      );
    } catch {
      return jsonResponse({ reply: UPSTREAM_ERROR_REPLY, limited: true }, 200, origin);
    }
  },
};
