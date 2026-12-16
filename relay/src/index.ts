// The relay between the graph apps and OpenRouter. It holds the OpenRouter key
// (a Worker secret), so the key never reaches a browser, and decides what that
// key may be used for: one model, the two apps' own prompts and tools, and a
// daily allowance per visitor and in total.

import { DurableObject } from 'cloudflare:workers';
import agents from './agents.json';
import { BadRequest, MAX_BODY_BYTES, parseBody, visitorNetwork } from './relay';

interface Env {
  QUOTA: DurableObjectNamespace<Quota>;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_URL?: string; // tests only
  MODEL: string;
  FALLBACK_MODEL?: string;
  ALLOWED_ORIGINS: string;
  QUESTIONS_PER_VISITOR: string;
  REQUESTS_PER_VISITOR: string;
  QUESTIONS_TOTAL: string;
  REQUESTS_TOTAL: string;
}

interface Limits { questionsPerVisitor: number; requestsPerVisitor: number; questionsTotal: number; requestsTotal: number }
type Verdict = { ok: true; questionsLeft: number } | { ok: false; reason: 'visitor' | 'total' };

const APPS = Object.keys(agents) as (keyof typeof agents)[];
const MAX_TOKENS = 6000; // per answer, including the model's thinking

/** One instance counts everything, so limits hold exactly even with parallel requests. */
export class Quota extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS usage (day TEXT, who TEXT, questions INTEGER, requests INTEGER, PRIMARY KEY (day, who))');
  }

  private used(day: string, who: string) {
    const row = this.ctx.storage.sql.exec<{ questions: number; requests: number }>(
      'SELECT questions, requests FROM usage WHERE day = ? AND who = ?', day, who).toArray()[0];
    return row ?? { questions: 0, requests: 0 };
  }

  take(day: string, visitor: string, isQuestion: boolean, max: Limits): Verdict {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM usage WHERE day < ?', day); // nothing is kept past its day
    const q = isQuestion ? 1 : 0;
    const mine = this.used(day, visitor);
    const all = this.used(day, 'total');
    if (mine.questions + q > max.questionsPerVisitor || mine.requests + 1 > max.requestsPerVisitor) return { ok: false, reason: 'visitor' };
    if (all.questions + q > max.questionsTotal || all.requests + 1 > max.requestsTotal) return { ok: false, reason: 'total' };
    for (const who of [visitor, 'total']) {
      sql.exec(`INSERT INTO usage VALUES (?, ?, ?, 1)
                ON CONFLICT (day, who) DO UPDATE SET questions = questions + excluded.questions, requests = requests + 1`, day, who, q);
    }
    return { ok: true, questionsLeft: max.questionsPerVisitor - mine.questions - q };
  }

  /** A question that failed on our side does not count. The request still does. */
  refund(day: string, visitor: string) {
    this.ctx.storage.sql.exec("UPDATE usage SET questions = MAX(0, questions - 1) WHERE day = ? AND who IN (?, 'total')", day, visitor);
  }
}

/** A keyed hash that changes daily: enough to count a visitor, useless for finding out who it was. */
async function visitorId(ip: string, day: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${day}|${visitorNetwork(ip)}`));
  return [...new Uint8Array(mac)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env): Promise<Response> {
    const origin = request.headers.get('Origin') ?? '';
    const allowed = env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).includes(origin);
    const cors: Record<string, string> = allowed
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'X-Questions-Left', Vary: 'Origin' }
      : { Vary: 'Origin' };
    const fail = (status: number, code: string, message: string) =>
      Response.json({ error: { code, message } }, { status, headers: cors });

    if (!allowed) return fail(403, 'origin', 'This relay only serves the graph apps on graphs.bruggen.com.');
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' },
      });
    }
    if (request.method !== 'POST') return fail(405, 'method', 'Use POST.');
    if (!env.OPENROUTER_API_KEY) return fail(503, 'unavailable', 'The free questions are not set up yet.');

    let parsed: ReturnType<typeof parseBody<keyof typeof agents>>;
    try {
      const tooLong = new BadRequest(413, 'This conversation is too long. Start a new one.');
      if (Number(request.headers.get('Content-Length') ?? 0) > MAX_BODY_BYTES) throw tooLong;
      const raw = await request.arrayBuffer();
      if (raw.byteLength > MAX_BODY_BYTES) throw tooLong;
      parsed = parseBody(new TextDecoder().decode(raw), APPS);
    } catch (e) {
      if (e instanceof BadRequest) return fail(e.status, 'invalid', e.message);
      throw e;
    }

    const day = new Date().toISOString().slice(0, 10);
    const visitor = await visitorId(request.headers.get('CF-Connecting-IP') ?? 'unknown', day, env.OPENROUTER_API_KEY);
    const quota = env.QUOTA.get(env.QUOTA.idFromName('all'));
    const verdict = await quota.take(day, visitor, parsed.isQuestion, {
      questionsPerVisitor: Number(env.QUESTIONS_PER_VISITOR), requestsPerVisitor: Number(env.REQUESTS_PER_VISITOR),
      questionsTotal: Number(env.QUESTIONS_TOTAL), requestsTotal: Number(env.REQUESTS_TOTAL),
    });
    if (!verdict.ok) {
      return verdict.reason === 'visitor'
        ? fail(429, 'visitor-limit', 'You have used your free questions for today. The Beer Graph and the ReadGraph share one daily allowance per internet connection. Come back tomorrow, or use your own API key.')
        : fail(429, 'total-limit', 'Today’s free questions are all used up. Come back tomorrow, or use your own API key.');
    }

    const agent = agents[parsed.app];
    let upstream: Response | null = null;
    try {
      upstream = await fetch(env.OPENROUTER_URL ?? 'https://openrouter.ai/api/v1/messages', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: env.MODEL,
          ...(env.FALLBACK_MODEL ? { fallbacks: [{ model: env.FALLBACK_MODEL }] } : {}),
          provider: { data_collection: 'deny' }, // only providers that do not keep prompts for training
          max_tokens: MAX_TOKENS,
          system: agent.system,
          tools: agent.tools,
          messages: parsed.messages,
        }),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      console.error('upstream unreachable', (e as Error).name);
    }

    if (!upstream?.ok) {
      if (upstream) console.error('upstream error', upstream.status, (await upstream.text()).slice(0, 500));
      if (parsed.isQuestion) await quota.refund(day, visitor);
      // 401, 402 and 403 mean our key is wrong or its credit limit is reached.
      return upstream && [401, 402, 403].includes(upstream.status)
        ? fail(503, 'unavailable', 'The free questions are paused for now. You can still use your own API key.')
        : fail(502, 'upstream', 'The AI model did not answer. Try again in a moment.');
    }
    return new Response(upstream.body, {
      headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Questions-Left': String(verdict.questionsLeft) },
    });
  },
} satisfies ExportedHandler<Env>;
