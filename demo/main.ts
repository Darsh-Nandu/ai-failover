import { PGlite } from '@electric-sql/pglite';
import { loadConfig } from '../src/config.ts';
import { migrate } from '../src/db/index.ts';
import { wrapPglite } from '../src/db/pglite.ts';
import { createGateway } from '../src/gateway.ts';
// @ts-expect-error The dashboard is plain JavaScript
import { start } from '../web/app.js';
import { createProviders } from './providers.ts';

/**
 * The live demo: the same gateway and dashboard as on a server, but inside one browser tab.
 * PostgreSQL runs as WebAssembly. Only the AI providers are simulated.
 */

const CONFIG = `
settings: { circuit_failures: 2, circuit_cooldown_ms: 8000 }
providers:
  anthropic: { type: anthropic, api_key: simulated }
  gemini: { type: gemini, api_key: simulated }
  ollama: { type: ollama }
models:
  smart:
    targets:
      - { provider: anthropic, model: claude-opus-5-6, input_price: 4, output_price: 20 }
      - { provider: gemini, model: gemini-3.8-flash, input_price: 1.5, output_price: 7.5 }
      - { provider: ollama, model: "qwen3.5:4b" }
  local:
    targets: [{ provider: ollama, model: "qwen3.5:4b" }]
`;

const TEAM = 'App team';
const notice = document.getElementById('notice')!;

async function run() {
  notice.textContent = 'Starting PostgreSQL in this tab. The first visit downloads about 16 MB.';
  const db = wrapPglite(await PGlite.create());
  await migrate(db);

  const providers = createProviders();
  const adminKey = crypto.randomUUID();
  const { app } = createGateway({ db, config: loadConfig(CONFIG), adminKey, fetch: providers.fetch });
  const call = async (path: string, init?: RequestInit) => app.fetch(new Request(new URL(path, location.origin), init));

  type Admin = (method: string, path: string, body?: object) => Promise<any>;
  const seed: Admin = async (method, path, body) =>
    (await call(`/admin${path}`, {
      method,
      headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    })).json();
  await seed('POST', '/teams', { name: TEAM, budget_usd: 0.05, budget_period: 'day', rpm: 20, tpm: 50000 });
  await seed('POST', '/teams', { name: 'Interns', budget_usd: 0.01, budget_period: 'day', rpm: 2, allowed_models: ['local'] });

  /** Puts things back to normal, so every scenario starts the same. */
  const reset = async (admin: Admin, team: { id: string }) => {
    providers.failing.clear();
    await admin('PATCH', `/teams/${team.id}`, { budget_usd: 0.05, rpm: 20 });
  };
  type Prepare = { admin: Admin; team: any };

  notice.textContent = 'The gateway, its database and the limits are real and run in this tab. The providers and their replies are simulated.';
  await start({
    call,
    adminKey,
    demo: {
      team: TEAM,
      model: 'smart',
      mode: 'Playground. The replies are simulated, so no keys are needed.',
      isFailing: (name: string) => providers.failing.has(name),
      setFailing: (name: string, on: boolean) => (on ? providers.failing.add(name) : providers.failing.delete(name)),
      scenarios: [
        {
          label: 'Normal',
          message: 'Hello, is anyone there?',
          prepare: ({ admin, team }: Prepare) => reset(admin, team),
        },
        {
          label: 'A provider fails',
          message: 'What happens when the first provider fails?',
          prepare: async ({ admin, team }: Prepare) => {
            await reset(admin, team);
            providers.failing.add('anthropic');
          },
        },
        {
          label: 'Only the local model is left',
          message: 'Can you answer without the cloud?',
          prepare: async ({ admin, team }: Prepare) => {
            await reset(admin, team);
            providers.failing.add('anthropic').add('gemini');
          },
        },
        {
          label: 'The budget is used up',
          message: 'May I still ask something?',
          prepare: async ({ admin, team }: Prepare) => {
            await reset(admin, team);
            await admin('PATCH', `/teams/${team.id}`, { budget_usd: team.spent_usd });
          },
        },
      ],
    },
  });
}

run().catch((err) => {
  console.error(err);
  notice.textContent = 'The demo could not start in this browser. The source on GitHub runs with one command.';
});
