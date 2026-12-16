# AI relay

A Cloudflare Worker that lets visitors of the [Belgian Beer Graph](https://graphs.bruggen.com/beergraph/)
and the [ReadGraph](https://graphs.bruggen.com/readgraph/) ask the AI agent a few
free questions a day, paid for by one [OpenRouter](https://openrouter.ai/) key.
The key is a Worker secret: it is never in the page or in this repository.

## What it allows

- **Only these two agents.** The model, the instructions, the tools and the
  maximum answer length are set here. Whatever else a page sends is ignored.
- **A daily allowance** (UTC days), set in `wrangler.jsonc`: per visitor 25
  questions and 200 requests, and in total 150 questions and 1,000 requests. The
  allowance is shared by both apps, and by everyone on the same internet connection. One question takes several requests.
- **Only our sites**, through `ALLOWED_ORIGINS`. Browsers respect this. A script
  can fake it, which is why the allowance and the key's credit limit matter.
- **Credit limit.** Set one on the OpenRouter key, with a monthly or daily reset.
  It is the real safety net. Once it is reached, the page says that the free
  questions are paused.

Privacy: visitors are counted by a keyed hash of their IP address that changes
every day, and the counts are deleted after the first request of the next day.
Questions are not logged or stored here. They go to OpenRouter, limited to
providers that do not collect prompts (`data_collection: deny`).

## Deploy from the Cloudflare dashboard (no Node needed)

1. **Workers & Pages → Create → import a repository**, and pick
   `neo4j-relatedb-beergraph`.
2. Name: `graphs-ai-relay`. Root directory: `relay`. Build command: empty. Deploy
   command: `npx wrangler deploy`. Limit the build watch paths to `relay/*`.
3. After the first deploy: **Settings → Variables and Secrets → Add**, type
   *Secret*, name `OPENROUTER_API_KEY`, and paste the key there.
4. Put the Worker's address (`https://graphs-ai-relay.<account>.workers.dev/`) in
   `RELAY_URL` in `src/relay.ts` of both app repositories. If it is empty,
   the apps only work with the visitor's own key.

With Node installed, `npx wrangler deploy` and
`npx wrangler secret put OPENROUTER_API_KEY` in this folder do the same.

## Working on it

- `npm test`: checks the limits against a fake OpenRouter, in Cloudflare's local runtime.
- `npm run sync`: after changing `src/agent.ts` in either app, copies both agents
  into `src/agents.json`. Expects `neo4j-relatedb-readgraph` next to this repository.
  Redeploy afterwards.
- Another model: change `MODEL` in `wrangler.jsonc` to any OpenRouter model that
  supports tools. `FALLBACK_MODEL` steps in when it is unavailable.
