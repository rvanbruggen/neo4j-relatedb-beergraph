// Request checks, kept free of Cloudflare imports so they run under plain Node.

export const MAX_BODY_BYTES = 200_000;
export const MAX_QUESTION_CHARS = 2_000;
const MAX_MESSAGES = 120;

export type Block = { type: string; [k: string]: unknown };
export interface Message { role: 'user' | 'assistant'; content: string | Block[] }

export class BadRequest extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string') throw new BadRequest(400, `Invalid ${what}.`);
  return v;
};

/** Rebuilds every block from known fields only, so nothing else (images, files, cache settings) gets through. */
function cleanBlock(b: any, role: string): Block {
  if (role === 'user') {
    if (b?.type === 'text') return { type: 'text', text: question(b.text) };
    if (b?.type === 'tool_result') {
      return {
        type: 'tool_result', tool_use_id: str(b.tool_use_id, 'tool result'), content: str(b.content, 'tool result'),
        ...(b.is_error === true ? { is_error: true } : {}),
      };
    }
  } else {
    if (b?.type === 'text') return { type: 'text', text: str(b.text, 'text') };
    if (b?.type === 'tool_use') return { type: 'tool_use', id: str(b.id, 'tool call'), name: str(b.name, 'tool call'), input: b.input ?? {} };
    if (b?.type === 'thinking') return { type: 'thinking', thinking: str(b.thinking, 'thinking'), signature: str(b.signature, 'thinking') };
    if (b?.type === 'redacted_thinking') return { type: 'redacted_thinking', data: str(b.data, 'thinking') };
  }
  throw new BadRequest(400, 'Unsupported content.');
}

function question(text: unknown): string {
  const t = str(text, 'question');
  if (t.length > MAX_QUESTION_CHARS) throw new BadRequest(413, `Please keep your question under ${MAX_QUESTION_CHARS} characters.`);
  return t;
}

export function parseBody<A extends string>(raw: string, apps: readonly A[]): { app: A; messages: Message[]; isQuestion: boolean } {
  let body: any;
  try { body = JSON.parse(raw); } catch { throw new BadRequest(400, 'Invalid JSON.'); }
  const app = apps.find((a) => a === body?.app);
  if (!app) throw new BadRequest(400, 'Unknown app.');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new BadRequest(400, 'No messages.');
  if (body.messages.length > MAX_MESSAGES) throw new BadRequest(413, 'This conversation is too long. Start a new one.');
  const messages: Message[] = body.messages.map((m: any) => {
    if (m?.role !== 'user' && m?.role !== 'assistant') throw new BadRequest(400, 'Invalid role.');
    if (typeof m.content === 'string') return { role: m.role, content: m.role === 'user' ? question(m.content) : m.content };
    if (!Array.isArray(m.content) || m.content.length === 0) throw new BadRequest(400, 'Invalid message.');
    // Thinking without a signature (some models) is not accepted back by others, so it is left out.
    const content = m.content.filter((b: any) => b?.type !== 'thinking' || b.signature).map((b: any) => cleanBlock(b, m.role));
    return { role: m.role, content: content.length ? content : [{ type: 'text', text: '(no answer)' }] };
  });
  const last = messages[messages.length - 1];
  if (last.role !== 'user') throw new BadRequest(400, 'The last message must come from the visitor.');
  // A message with only tool results continues a question. Anything with text is a new one.
  const isQuestion = typeof last.content === 'string' || last.content.some((b) => b.type !== 'tool_result');
  return { app, messages, isQuestion };
}

/** IPv6 visitors usually own a whole /64, so count that as one visitor. */
export function visitorNetwork(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}
