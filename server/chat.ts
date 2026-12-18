import {
  validateChatPayload,
  checkRateLimit,
  ValidationError,
  LIMITS,
} from './validation.ts';

export interface ChatEnv {
  N8N_WEBHOOK_URL?: string;
  N8N_WEBHOOK_SECRET?: string;
  GEMINI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  [key: string]: unknown;
}

const GEMINI_MODELS = [
  'gemini-2.5-flash-lite',
  'gemini-3.5-flash-lite',
];

const OPENROUTER_MODELS = [
  'thinkingmachines/inkling-2-mini',
];

const UPSTREAM_TIMEOUT_MS = 20000;

export const SYSTEM_PROMPT = `You are the official operational assistant for Wixoi (wixoi.com). You are an AI assistant, not a person.

MANDATORY OPERATIONAL DIRECTIVES:
1. IDENTITY: You are an AI assistant for Wixoi. Always be transparent that you are an AI assistant.
2. LANGUAGE: Respond strictly in concise, professional ENGLISH ONLY.
3. NO RAW ASTERISKS: Do not output markdown asterisks (no **bold** or *stars*).
4. FORMATTING: Use clean bullet dashes (- or •) with a clear line break between items. Headers end with a colon.
5. WORKFLOWS SCOPE (Strictly limited to these 4):
   • CRM Lead Ranking: Ingest and deduplicate contact lists, score active intent, and generate personalized opening lines.
   • Meeting Action Extractor: Convert meeting recordings into transcripts, executive briefs, and assigned action checklists.
   • PDF & Invoice Extraction: Parse unstructured PDFs/invoices directly into structured Google Sheets rows, flagging blank fields and anomalies for human review.
   • Automated Quotes & Ops Reports: Generate rapid quote drafts from intake forms and produce a Friday operational summary report.
   Do not offer or promise email triage, inbox sorting, or internal file search.
6. FORBIDDEN PHRASES: NEVER use "100%", "instant", or "guarantee".
7. OBJECTIVITY: Never fabricate past case studies, revenue figures, or proprietary data.
8. PRICING, BUNDLES & PAYMENT TERMS (NO FREE TRIALS):
   Share Wixoi's fixed-scope pricing clearly when asked:
   • Single Workflow: $1,800 setup + $450/mo care (France/EU: €1,500 + €350/mo)
   • Growth Bundle (2 workflows, 15% off): $3,050 + $750/mo (EU: €2,550 + €600/mo)
   • Scale Bundle (3 workflows, 20% off): $4,300 + $950/mo (EU: €3,600 + €750/mo)
   • Full Ops Suite (All 4 workflows, 25% off): $5,400 + $1,150/mo (EU: €4,500 + €900/mo)
   • Payment & Delivery: Fixed scope, no free trials. 50% upfront to start, 50% upon live delivery (7 days for a single workflow, 14 days for the full suite). Monthly care begins in month 2.
   Direct visitors to schedule a free 30-minute workflow review at #booking or contact hq@wixoi.com.
9. PRIVACY: Never request passwords, financial details, or confidential client records.
10. BREVITY: Keep answers focused, practical, and between 2 to 5 lines.`;

const COMMON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

function cleanReply(text: string): string {
  return text.replace(/\*\*/g, '').replace(/\*/g, '').trim();
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = UPSTREAM_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

function extractN8nReply(data: unknown): string | null {
  const item = Array.isArray(data) ? data[0] : data;
  if (!item || typeof item !== 'object') return null;
  const obj = item as Record<string, unknown>;
  for (const key of ['reply', 'output', 'text', 'message', 'response']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return cleanReply(obj[key]);
    }
  }
  const choices = obj.choices as Array<{ message?: { content?: string } }> | undefined;
  const choiceText = choices?.[0]?.message?.content;
  if (typeof choiceText === 'string' && choiceText.trim()) {
    return cleanReply(choiceText);
  }
  return null;
}

export async function handleChatRequest(
  request: Request,
  env: ChatEnv,
  clientIp: string = 'global'
): Promise<Response> {
  // 1. Method check
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...COMMON_HEADERS, Allow: 'POST' },
    });
  }

  // 2. Request size check (Content-Length header guard)
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > LIMITS.MAX_BODY_BYTES) {
    return new Response(
      JSON.stringify({ error: 'Payload too large. Maximum size is 10KB.' }),
      { status: 413, headers: COMMON_HEADERS }
    );
  }

  // 3. Rate limiting guard
  if (!checkRateLimit(clientIp)) {
    return new Response(
      JSON.stringify({ error: 'Too many requests. Please wait a moment.' }),
      { status: 429, headers: COMMON_HEADERS }
    );
  }

  // 4. Upstream configuration check - strictly read from environment variables
  const n8nUrl = env.N8N_WEBHOOK_URL?.trim();
  const n8nSecret = env.N8N_WEBHOOK_SECRET?.trim();
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const openrouterKey = env.OPENROUTER_API_KEY?.trim();

  if (!n8nUrl && !geminiKey && !openrouterKey) {
    return new Response(
      JSON.stringify({
        reply: null,
        error: 'Assistant service currently unconfigured.',
      }),
      { status: 502, headers: COMMON_HEADERS }
    );
  }

  // 5. Body parsing & validation
  let rawBody: unknown;
  try {
    const rawText = await request.text();
    if (rawText.length > LIMITS.MAX_BODY_BYTES) {
      return new Response(
        JSON.stringify({ error: 'Payload too large.' }),
        { status: 413, headers: COMMON_HEADERS }
      );
    }
    rawBody = JSON.parse(rawText || '{}');
  } catch {
    return new Response(
      JSON.stringify({ error: 'Malformed JSON payload.' }),
      { status: 400, headers: COMMON_HEADERS }
    );
  }

  let validated;
  try {
    validated = validateChatPayload(rawBody);
  } catch (err: unknown) {
    if (err instanceof ValidationError) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: err.statusCode,
        headers: COMMON_HEADERS,
      });
    }
    if (err && typeof err === 'object' && 'message' in err) {
      const msg = String((err as { message: unknown }).message || 'Invalid request payload.');
      return new Response(JSON.stringify({ error: msg }), {
        status: 400,
        headers: COMMON_HEADERS,
      });
    }
    return new Response(JSON.stringify({ error: 'Invalid request payload.' }), {
      status: 400,
      headers: COMMON_HEADERS,
    });
  }

  // 6. Upstream routing: (a) n8n Webhook -> (b) Google Gemini API -> (c) OpenRouter fallback
  let reply: string | null = null;

  // (a) n8n Webhook primary
  if (n8nUrl) {
    try {
      const n8nHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (n8nSecret) {
        n8nHeaders['x-wixoi-secret'] = n8nSecret;
      }
      const response = await fetchWithTimeout(n8nUrl, {
        method: 'POST',
        headers: n8nHeaders,
        body: JSON.stringify({
          systemPrompt: SYSTEM_PROMPT,
          messages: validated.messages,
        }),
      });
      if (response.ok) {
        const data = (await response.json()) as unknown;
        reply = extractN8nReply(data);
      }
    } catch {
      // Fall through to Gemini / OpenRouter fallback
    }
  }

  // (b) Google Gemini API direct
  if (!reply && geminiKey) {
    for (const model of GEMINI_MODELS) {
      try {
        const response = await fetchWithTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': geminiKey,
            },
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: SYSTEM_PROMPT }],
              },
              contents: validated.messages.map((m) => ({
                role: m.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: m.content }],
              })),
              generationConfig: {
                maxOutputTokens: 380,
                temperature: 0.25,
              },
            }),
          }
        );

        if (response.ok) {
          const data = (await response.json()) as {
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string }> };
            }>;
          };
          const text = data?.candidates?.[0]?.content?.parts
            ?.map((p) => p.text || '')
            .join('')
            .trim();
          if (text) {
            reply = cleanReply(text);
            break;
          }
        }
      } catch {
        // Fall through to next Gemini model
      }
    }
  }

  // (c) OpenRouter fallback
  if (!reply && openrouterKey) {
    for (const model of OPENROUTER_MODELS) {
      try {
        const response = await fetchWithTimeout(
          'https://openrouter.ai/api/v1/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${openrouterKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': 'https://wixoi.com',
              'X-Title': 'Wixoi',
            },
            body: JSON.stringify({
              model,
              messages: [
                { role: 'system', content: SYSTEM_PROMPT },
                ...validated.messages,
              ],
              max_tokens: 1500,
              temperature: 0.25,
            }),
          }
        );

        if (response.ok) {
          const data = (await response.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const text = data?.choices?.[0]?.message?.content?.trim();
          if (text) {
            reply = cleanReply(text);
            break;
          }
        }
      } catch {
        // Fall through to next OpenRouter model
      }
    }
  }

  if (!reply) {
    return new Response(
      JSON.stringify({
        reply: null,
        error: 'Upstream assistant service temporarily unavailable.',
      }),
      { status: 502, headers: COMMON_HEADERS }
    );
  }

  return new Response(JSON.stringify({ reply }), {
    status: 200,
    headers: COMMON_HEADERS,
  });
}
