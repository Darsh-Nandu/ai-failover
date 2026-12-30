import { useState } from 'react';
import type { Client, Model, Outage, Outages, Target, Team } from './api.ts';
import { many, nameOf, price, why } from './format.ts';
import { useLive } from './hooks.tsx';

const KINDS: [Outage | '', string][] = [['', 'Works'], ['down', 'Is down'], ['limited', 'Is rate limited'], ['slow', 'Is too slow']];

/** Every model name with its providers in order, and outages to practise with. */
export function Providers({ client, teams, refresh }: { client: Client; teams: Team[]; refresh(): Promise<void> }) {
  const [chosen, setChosen] = useState('');
  const team = client.role === 'team' ? teams[0] : teams.find((t) => t.id === chosen);
  const { data, refresh: reload } = useLive(() => client.models(team?.id), 2000, [client, team?.id]);
  const [problem, setProblem] = useState('');

  async function practise(provider: string, outage: Outage | '') {
    const { [provider]: _, ...rest } = team!.outages;
    const outages: Outages = outage ? { ...rest, [provider]: outage } : rest;
    setProblem('');
    try {
      await client.request('PATCH', client.role === 'team' ? '' : `/teams/${team!.id}`, { outages });
      await Promise.all([reload(), refresh()]);
    } catch (err) {
      setProblem((err as Error).message);
    }
  }

  const practising = team ? Object.keys(team.outages).length : 0;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Providers</h1>
        {client.role === 'owner' && teams.length > 0 && (
          <label className="inline">Practise with <select value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="">Nobody</option>
            {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select></label>
        )}
      </div>
      <p className="muted">
        {team
          ? practising > 0
            ? `${many(practising, 'provider')} ${practising === 1 ? 'pretends' : 'pretend'} to fail${client.role === 'owner' ? `, for ${team.name} only` : ', for you only'}. The provider itself is not asked.`
            : `Let a provider pretend to fail and see what your app does. It only affects ${client.role === 'owner' ? team.name : 'you'}.`
          : teams.length > 0 ? 'Apps ask for a model by its name. Its providers are asked from top to bottom. Choose a team to practise an outage with it.' : 'Apps ask for a model by its name. Its providers are asked from top to bottom.'}
      </p>
      {problem && <p className="trouble" role="alert">{problem}</p>}
      {data?.models.map((m) => <ModelCard key={m.name} model={m} practise={team ? practise : null} />)}
      {data?.warnings.length ? (
        <section className="panel">
          <h2>Not in use</h2>
          <ul className="plain">{data.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </section>
      ) : null}
      {client.role === 'owner' && <p className="muted">Providers, models and prices come from <code>gateway.yaml</code> on the server. Restart the gateway after a change.</p>}
    </div>
  );
}

function ModelCard({ model, practise }: { model: Model; practise: ((provider: string, outage: Outage | '') => void) | null }) {
  const state = (t: Target) =>
    t.state === 'resting' ? `Resting for ${many(Math.ceil(t.rest_ms / 1000), 'second')}, ${why(t.last_error)}`
      : t.state === 'testing' ? 'The next request tests it'
        : t.max_concurrency && t.in_flight >= t.max_concurrency ? 'At capacity' : 'Working';
  return (
    <section className="panel model">
      <h2><code>{model.name}</code></h2>
      <ol>
        {model.targets.map((t) => (
          <li key={`${t.provider}/${t.model}`} data-state={t.state === 'ready' && !t.outage ? 'up' : 'down'}>
            <span className="lamp-dot" aria-hidden="true" />
            <div><strong>{nameOf(t.provider, t.label)}</strong><span>{t.model}</span></div>
            <span>{t.outage && t.state === 'ready' ? 'Fails when asked, for practice' : state(t)}</span>
            <span className="facts">{price(t)}</span>
            {practise && (
              <select value={t.outage ?? ''} aria-label={`What ${nameOf(t.provider, t.label)} does`} onChange={(e) => practise(t.provider, e.target.value as Outage | '')}>
                {KINDS.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
              </select>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
