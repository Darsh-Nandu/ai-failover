import { useEffect, useRef, useState } from 'react';
import type { Call, Info, Model, Row, Workspace } from './api.ts';
import { Budget } from './Budget.tsx';
import { Code } from './Code.tsx';
import { many, nameOf } from './format.ts';
import { Reveal, still, useLive } from './hooks.tsx';
import { Lanes } from './Lanes.tsx';
import { Module } from './Module.tsx';
import { Path } from './Path.tsx';
import { isGone, type Visitor } from './session.ts';
import { Story } from './Story.tsx';
import { Try } from './Try.tsx';

export const SOURCE = 'https://github.com/Darsh-Nandu/ai-failover';

export interface Place {
  call: Call;
  /** Address that apps would use, such as https://example.com/v1. */
  base: string;
  /** True in the browser demo, where the providers are played by the page. */
  simulated: boolean;
  /** Where the version with real models runs. Only the browser demo needs it. */
  liveUrl?: string;
}

interface Picture {
  models: Model[];
  workspace: Workspace | null;
  rows: Row[];
}

export function Home({ place, visitors, visitor }: { place: Place; visitors: NonNullable<Info['visitors']>; visitor: Visitor }) {
  const { client, open, forget } = visitor;
  const [problem, setProblem] = useState('');
  const [resting, setResting] = useState(false);
  const { data, error, refresh } = useLive<Picture>(async () => {
    if (!client) return { models: visitors.models, workspace: null, rows: [] };
    const [models, workspace, rows] = await Promise.all([client.models(), client.workspace(), client.requests({ limit: 3 })]);
    return { models: models.models, workspace, rows: rows.requests };
  }, resting ? 1000 : 15_000, [client]);
  useEffect(() => {
    if (isGone(error)) forget();
  }, [error, forget]);

  const model = data?.models[0] ?? visitors.models[0]!;
  useEffect(() => setResting(model.targets.some((t) => t.state === 'resting')), [model]);
  const workspace = data?.workspace ?? null;
  const code = useRef<HTMLElement>(null);

  return (
    <main className="home">
      <section className="hero" aria-label="Try it">
        <Try
          call={place.call} model={model.name} targets={model.targets} coach
          getKey={async () => (await open()).key}
          findRow={async (id) => (await (await open()).requests({ limit: 5 })).requests.find((r) => r.id === id) ?? null}
          setOutages={async (outages) => {
            await (await open()).request('PATCH', '', { outages });
            await refresh();
          }}
          onDone={() => void refresh()}
          left={workspace?.visitor ? { now: workspace.visitor.requests_left, of: workspace.visitor.requests_per_day } : { now: visitors.requests_per_day, of: visitors.requests_per_day }}
        >
          <h1>One provider fails. The next one answers.</h1>
          <p className="lead">
            AI Failover sits between your app and the companies that run AI models. Switch one of them off, ask a question, and watch the answer arrive anyway.
          </p>
          {place.simulated && (
            <p className="simulated">
              The gateway in this page is the real one, but its providers are simulated. {place.liveUrl && <a href={place.liveUrl}>Use it with real models</a>}
            </p>
          )}
        </Try>
      </section>

      <Story />

      <section className="band" id="code" ref={code} aria-labelledby="code-title">
        <Reveal className="split">
          <div>
            <h2 id="code-title">Change the address, keep your code</h2>
            <p>
              The gateway speaks the OpenAI format, so the client you already use works as it is. {place.simulated ? 'Run the gateway, and point your app to it.' : 'Get a key and run this now. It answers from the providers you see above.'}
            </p>
            {!place.simulated && (client
              ? <p className="key-ready">Your key is in the example. It is free and stops working after {visitors.hours} hours.</p>
              : (
                <p>
                  <button type="button" className="button strong" onClick={() => void open().then(() => setProblem(''), (err: Error) => setProblem(err.message))}>Create my key</button>
                </p>
              ))}
            {problem && <p className="trouble" role="alert">{problem}</p>}
            <p>
              Do you want this without a gateway? <button type="button" className="link" onClick={() => document.getElementById('module')!.scrollIntoView({ behavior: still() ? 'auto' : 'smooth' })}>Put it into your own app</button>
            </p>
          </div>
          <Code base={place.base} secret={client && !place.simulated ? client.key : null} model={model.name} />
        </Reveal>
      </section>

      <section className="band" aria-labelledby="budget-title">
        <Reveal className="split flip">
          <div>
            <h2 id="budget-title">A budget that cannot be overspent</h2>
            <p>
              Give each team dollars per day, week or month. The gateway sets money aside before it asks a provider, and hands back what was not needed.
              Even requests that arrive in the same instant cannot spend one dollar twice.
            </p>
          </div>
          <Budget />
        </Reveal>
      </section>

      <section className="band" aria-labelledby="kinds-title">
        <Reveal>
          <div className="kinds-head">
            <h2 id="kinds-title">The same requests, eight kinds of limits</h2>
            <p>
              A limit protects you from an app that asks too much, but each kind reacts in its own way. Send a few requests and compare who gets through.
              Pick a kind to see how it works.
            </p>
          </div>
          <Lanes />
        </Reveal>
      </section>

      <section className="band" aria-labelledby="log-title">
        <Reveal className="split">
          <div>
            <h2 id="log-title">Every request, explained</h2>
            <p>
              Who asked, which providers were tried, how long each one took and what it cost. What people write is never stored.
            </p>
            <p><a className="button strong" href="#/overview">Open the dashboard</a></p>
          </div>
          <div className="recent">
            {data && data.rows.length > 0 ? (
              <>
                <h3>Your last requests</h3>
                <ul>{data.rows.map((r) => <li key={r.id}><Path row={r} /></li>)}</ul>
              </>
            ) : <p>Your questions from above show up here. Ask one, and this list explains what happened to it.</p>}
          </div>
        </Reveal>
      </section>

      <Module />

      <section className="closing" aria-labelledby="own-title">
        <Reveal>
          <h2 id="own-title">Run it yourself</h2>
          <p>
            It is open source and needs one command. Add the providers you use, such as {['openai', 'anthropic', 'gemini', 'mistral'].map((p) => nameOf(p)).join(', ')} or
            a model on your own machine, and set as many teams and limits as you like.
          </p>
          <pre tabIndex={0}><code>{'git clone https://github.com/Darsh-Nandu/ai-failover\ncd ai-failover && npm install && npm start'}</code></pre>
          <p><a className="button strong" href={SOURCE}>See the code on GitHub</a></p>
        </Reveal>
        <footer>
          <p>
            {place.simulated
              ? 'Nothing you type leaves this page.'
              : `A workspace is deleted after ${visitors.hours} hours. Your questions go to the provider that answers and are not stored here. Each visitor has ${many(visitors.requests_per_day, 'free question')} a day.`}
          </p>
        </footer>
      </section>
    </main>
  );
}
