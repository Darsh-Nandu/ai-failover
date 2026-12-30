import { PGlite } from '@electric-sql/pglite';
import { createRoot } from 'react-dom/client';
import { loadConfig } from '../src/config.ts';
import { migrate } from '../src/db/index.ts';
import { wrapPglite } from '../src/db/pglite.ts';
import { createGateway } from '../src/gateway.ts';
import { App } from '../web/src/App.tsx';
import { simulate } from './providers.ts';
import { addHistory } from './history.ts';

/**
 * The demo on GitHub Pages: the same gateway and the same pages as on a server, inside one browser tab.
 * PostgreSQL runs as WebAssembly. Only the providers are played, so it needs no keys and sends nothing.
 */

const CONFIG = `
settings: { circuit_failures: 2, circuit_cooldown_ms: 12000 }
providers:
  groq: { type: groq, label: Groq, api_key: simulated }
  mistral: { type: custom, label: Mistral, base_url: "https://api.mistral.ai/v1", api_key: simulated }
  gemini: { type: gemini, label: Google Gemini, api_key: simulated }
  cohere: { type: custom, label: Cohere, base_url: "https://api.cohere.ai/compatibility/v1", api_key: simulated }
models:
  fast:
    targets:
      - { provider: groq, model: gpt-oss-20b, input_price: 0.17, output_price: 0.36 }
      - { provider: mistral, model: ministral-14b, input_price: 0.20, output_price: 0.20 }
      - { provider: gemini, model: gemini-3.1-flash-lite, input_price: 0.25, output_price: 1.50 }
      - { provider: cohere, model: command-r7b, input_price: 0.0375, output_price: 0.15 }
visitors: { requests_per_day: 200, total_requests_per_day: 10000, workspaces_per_day: 100, rpm: 60, budget_usd: 0.05 }
`;

const root = document.getElementById('root')!;

async function run() {
  root.innerHTML = '<main class="waiting"><p role="status">Starting the gateway and its database in this tab. The first visit downloads about 16 MB.</p></main>';
  localStorage.removeItem('ai-failover-visitor'); // it belonged to a database that is gone

  const db = wrapPglite(await PGlite.create());
  await migrate(db);
  await addHistory(db);
  const adminKey = crypto.randomUUID();
  const { app } = createGateway({ db, config: loadConfig(CONFIG), adminKey, fetch: simulate });

  root.textContent = '';
  createRoot(root).render(
    <App
      place={{
        call: async (path, init) => app.fetch(new Request(new URL(path, location.origin), init)),
        base: 'http://localhost:3000/v1', simulated: true, liveUrl: 'https://ai-failover-152-70-79-92.sslip.io',
      }}
      adminKey={adminKey}
    />,
  );
}

run().catch((err) => {
  console.error(err);
  root.innerHTML = '<main class="waiting"><p role="alert">The demo could not start in this browser. The code on GitHub runs with one command.</p></main>';
});
