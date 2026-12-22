import Anthropic from '@anthropic-ai/sdk';
import { claudeWriter } from './claude';
import { backendFrom, type Backend } from './config';
import { standIn } from './reply';
import { createNpcServer } from './server';

function fail(message: string): never {
  console.error(`npc: ${message}`);
  process.exit(1);
}

const token = process.env.NPC_TOKEN || fail('NPC_TOKEN is required');
let backend: Backend;
try {
  backend = backendFrom(process.env);
} catch (err) {
  fail((err as Error).message);
}
const write =
  backend.kind === 'claude'
    ? claudeWriter(new Anthropic({ timeout: 15_000, maxRetries: 1 }), backend.models)
    : standIn;
const port = Number(process.env.PORT ?? 8082);
const server = createNpcServer({ token, write, backend: backend.kind });
server.listen(port, () => console.log(`npc: listening on :${port} (${backend.kind})`));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
