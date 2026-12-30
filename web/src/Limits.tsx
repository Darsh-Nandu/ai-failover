import { useState } from 'react';
import type { Client, Info, RateType, Workspace } from './api.ts';
import { Code } from './Code.tsx';
import { clock, count, day, isToday, many, usd } from './format.ts';
import { CopyButton } from './hooks.tsx';
import { RATE_TYPES } from './kinds.ts';
import { Meter } from './Overview.tsx';

/** What a visitor may do, and the key of the workspace. */
export function Limits({ client, workspace, visitors, base, simulated, refresh, onDeleted }: {
  client: Client; workspace: Workspace; visitors: Info['visitors']; base: string; simulated: boolean; refresh(): Promise<void>; onDeleted(): void;
}) {
  const { team, visitor } = workspace;
  const [problem, setProblem] = useState('');
  const [sure, setSure] = useState(false);
  const [rpm, setRpm] = useState(team.rpm ?? 1);
  const save = async (changes: object) => {
    setProblem('');
    try {
      await client.request('PATCH', '', changes);
      await refresh();
    } catch (err) {
      setProblem((err as Error).message);
    }
  };
  const until = visitor && `${isToday(visitor.expires_at) ? 'today' : day(visitor.expires_at)} at ${clock(visitor.expires_at)}`;
  const empty = team.budget_usd === 0;

  return (
    <div className="page">
      <div className="page-head"><h1>Limits and key</h1></div>
      <section className="panel" aria-labelledby="key-title">
        <h2 id="key-title">Your key</h2>
        <div className="joined"><input readOnly value={client.key} aria-label="Your key" onFocus={(e) => e.target.select()} /><CopyButton text={client.key} className="strong" /></div>
        {!simulated && <Code base={base} secret={client.key} model={team.allowed_models?.[0] ?? visitors?.models[0]?.name ?? 'fast'} />}
      </section>
      <section className="panel" aria-labelledby="limit-title">
        <h2 id="limit-title">Limits</h2>
        <Meter team={team} />
        {visitor && visitors && (
          <>
            <p>{many(visitor.requests_left, 'question')} left today, out of {count(visitor.requests_per_day)}. Replies stop after {count(visitors.max_tokens)} tokens.</p>
            <div className="controls">
              <div>
                <label htmlFor="rpm">Requests per minute <output>{rpm}</output></label>
                <input id="rpm" type="range" min={1} max={visitors.rpm} value={rpm} onChange={(e) => setRpm(Number(e.target.value))} onPointerUp={() => void save({ rpm })} onKeyUp={() => void save({ rpm })} />
              </div>
              <div className="kind">
                <label htmlFor="rate-type">How they are counted</label>
                <select id="rate-type" value={team.rate_type} onChange={(e) => void save({ rate_type: e.target.value as RateType })}>
                  {RATE_TYPES.map(([type, name]) => <option key={type} value={type}>{name}</option>)}
                </select>
              </div>
              <button type="button" className="button" onClick={() => void save({ budget_usd: empty ? visitors.budget_usd : 0 })}>
                {empty ? `Give me ${usd(visitors.budget_usd)} again` : 'Take my budget away'}
              </button>
            </div>
            <p className="muted">{RATE_TYPES.find(([type]) => type === team.rate_type)![2]}</p>
            <p className="muted">{empty ? 'Your budget is empty now. Ask something, and the gateway refuses it before it costs anything.' : 'Try what your app gets when the money is gone: take the budget away and ask something.'}</p>
          </>
        )}
        {problem && <p className="trouble" role="alert">{problem}</p>}
      </section>
      {visitor && (
        <section className="panel" aria-labelledby="end-title">
          <h2 id="end-title">This workspace</h2>
          <p>It is deleted with its log and its key {until}. You do not have to do anything.</p>
          <p>
            {sure
              ? <button type="button" className="button danger" onClick={async () => (await client.request('DELETE', '').catch(() => undefined), onDeleted())}>Yes, delete everything</button>
              : <button type="button" className="button" onClick={() => setSure(true)}>Delete it now</button>}
          </p>
        </section>
      )}
    </div>
  );
}
