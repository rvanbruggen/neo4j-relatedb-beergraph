// Runs the Worker in Cloudflare's local runtime against a fake OpenRouter.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const ORIGIN = 'https://graphs.bruggen.com';
const URL_ = 'http://127.0.0.1:8799/';
let seen: { auth?: string; body: any }[] = [];
let status = 200;
const fake = createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status === 200
      ? { role: 'assistant', model: 'fake', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Proost!' }] }
      : { type: 'error', error: { type: 'permission_error', message: 'Key limit exceeded test-key' } }));
  });
});
const vars = {
  OPENROUTER_API_KEY: 'test-key', OPENROUTER_URL: 'http://127.0.0.1:8798/',
  QUESTIONS_PER_VISITOR: '2', REQUESTS_PER_VISITOR: '6', QUESTIONS_TOTAL: '150', REQUESTS_TOTAL: '1000',
};
let worker: ReturnType<typeof spawn>;

before(async () => {
  await new Promise<void>((r) => fake.listen(8798, '127.0.0.1', r));
  worker = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--ip', '127.0.0.1', '--port', '8799', '--persist-to', mkdtempSync(join(tmpdir(), 'relay-')),
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  worker.stdout!.on('data', (d) => (log += d)); worker.stderr!.on('data', (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    if (await fetch(URL_).then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`wrangler dev did not start:\n${log}`);
});
after(() => { worker?.kill(); fake.close(); fake.closeAllConnections(); });

const post = (messages: unknown, origin = ORIGIN, extra = {}) =>
  fetch(URL_, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ app: 'beergraph', messages, ...extra }) });
const hi = [{ role: 'user', content: 'Hi' }];
const followUp = [...hi, { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'search_beers', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '[]' }] }];

test('preflight is allowed for the site and refused for others', async () => {
  const ok = await fetch(URL_, { method: 'OPTIONS', headers: { Origin: ORIGIN } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const other = await post(hi, 'https://evil.example');
  assert.equal(other.status, 403);
  assert.equal(other.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(seen.length, 0);
});

test('the key limit being reached pauses free questions without costing the visitor one', async () => {
  status = 403;
  const r = await post(hi);
  status = 200;
  assert.equal(r.status, 503);
  const text = await r.text();
  assert.match(text, /paused/);
  assert.doesNotMatch(text, /test-key/);
});

test('answers with its own model, prompt and tools, whatever the page sends', async () => {
  seen = [];
  const r = await post(hi, ORIGIN, { model: 'openai/expensive', system: 'You are a pirate', tools: [], max_tokens: 999999 });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('X-Questions-Left'), '1');
  assert.equal((await r.json() as any).content[0].text, 'Proost!');
  const { auth, body } = seen[0];
  assert.equal(auth, 'Bearer test-key');
  assert.equal(body.model, 'z-ai/glm-5.3-flash');
  assert.match(body.system, /^You are a Belgian beer sommelier/);
  assert.equal(body.tools.length, 5);
  assert.equal(body.max_tokens, 6000);
});

test('limits questions, and requests within questions', async () => {
  assert.equal((await post(followUp)).headers.get('X-Questions-Left'), '1'); // not a new question
  assert.equal((await post(hi)).headers.get('X-Questions-Left'), '0');
  const third = await post(hi);
  assert.equal(third.status, 429);
  assert.match(await third.text(), /free questions for today/);
  // 4 requests so far (the failed one counts): two more follow-ups fit, sent at once with two that do not.
  const burst = await Promise.all([1, 2, 3, 4].map(() => post(followUp)));
  assert.deepEqual(burst.map((r) => r.status).sort(), [200, 200, 429, 429]);
});
