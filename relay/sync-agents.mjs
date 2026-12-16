// Copies the instructions and tools of both agents into src/agents.json.
// Expects the neo4j-relatedb-readgraph repo next to this one.
import { writeFileSync } from 'node:fs';

const load = async (path) => {
  const { SYSTEM, TOOLS } = await import(new URL(path, import.meta.url));
  return { system: SYSTEM, tools: TOOLS };
};
const agents = {
  beergraph: await load('../src/agent.ts'),
  readgraph: await load('../../neo4j-relatedb-readgraph/src/agent.ts'),
};
writeFileSync(new URL('./src/agents.json', import.meta.url), JSON.stringify(agents, null, 2) + '\n');
console.log('wrote src/agents.json');
