import { Samples } from './Code.tsx';
import { CopyButton, Reveal } from './hooks.tsx';

const REPO = 'https://github.com/Darsh-Nandu/ai-failover';
const INSTALL = `npm install ${REPO}/releases/download/v3.2.0/ai-failover-kit.tgz`;

/** Lines that start with + are the ones to add. */
const SAMPLES = {
  'Rate limits': `import express from 'express';
+import { createLimiter, slidingWindow } from 'ai-failover-kit';
+import { rateLimit } from 'ai-failover-kit/express';

const app = express();
+const limiter = createLimiter({
+  rules: [slidingWindow({ limit: 100, per: '1m' })],
+});
+app.use(rateLimit({ limiter }));`,
  Failover: `import { createFailover } from 'ai-failover-kit';

const send = createFailover({
  timeout: '5s',
  targets: {
+    first: (mail) => firstService.send(mail),
+    second: (mail) => secondService.send(mail),
  },
});

const { target } = await send(mail); // who did it`,
  'AI calls': `import OpenAI from 'openai';
+import { createAI } from 'ai-failover-kit';

+const ai = createAI({
+  providers: { groq: { apiKey: GROQ }, mistral: { apiKey: MISTRAL } },
+  models: { fast: ['groq/llama-3.3-70b-versatile', 'mistral/mistral-small-latest'] },
+});

const client = new OpenAI({
+  fetch: ai.fetch(),
  apiKey: 'not used',
});`,
};

/** The parts of the gateway that go into somebody's own code. */
export function Module() {
  return (
    <section className="band" id="module" aria-labelledby="module-title">
      <Reveal className="split">
        <div>
          <h2 id="module-title">Put it into your own app</h2>
          <p>
            The rate limits and the failover are also a module for JavaScript and TypeScript. This gateway is built on it, but you do not need one to use it.
          </p>
          <ul className="parts">
            <li><strong>Rate limits</strong> for Express, Fastify, Hono, Next.js or no framework</li>
            <li><strong>Failover</strong> between any functions that do the same job</li>
            <li><strong>AI calls</strong> that move on when a provider fails</li>
          </ul>
          <p>It has no dependencies. Counters live in memory, Redis or PostgreSQL.</p>
          <p className="buttons">
            <CopyButton text={INSTALL} label="Copy the install command" className="strong" />
            <a className="button" href={`${REPO}/tree/main/packages/ai-failover-kit#readme`}>Read the guide</a>
          </p>
        </div>
        <Samples label="What to add" samples={Object.fromEntries(Object.entries(SAMPLES).map(([name, text]) => [name, { shown: text }]))} />
      </Reveal>
    </section>
  );
}
