import { useState } from 'react';
import type { Client, Model, Stats, Team } from './api.ts';
import { colorOf, count, many, nameOf, PERIOD, time, usd } from './format.ts';
import { Count, useLive } from './hooks.tsx';
import { Traffic } from './Traffic.tsx';

const RANGES = [[1, 'Hour'], [24, 'Day'], [168, 'Week'], [720, 'Month']] as const;
const SPAN: Record<number, string> = { 1: 'in the last hour', 24: 'in the last 24 hours', 168: 'in the last 7 days', 720: 'in the last 30 days' };

export const providersIn = (models: Model[]) => [...new Set(models.flatMap((m) => m.targets.map((t) => t.provider)))];

export function Overview({ client, models, teams }: { client: Client; models: Model[]; teams: Team[] }) {
  const [hours, setHours] = useState<number>(client.role === 'team' ? 1 : 24);
  const { data: stats, loading } = useLive(() => client.stats(hours), 5000, [client, hours]);
  const order = providersIn(models);

  return (
    <div className="page">
      <div className="page-head">
        <h1>Overview</h1>
        <div className="choice" role="group" aria-label="Time range">
          {RANGES.map(([h, name]) => <button type="button" key={h} aria-pressed={h === hours} onClick={() => setHours(h)}>{name}</button>)}
        </div>
      </div>
      {stats && <Summary stats={stats} hours={hours} loading={loading} order={order} own={client.role === 'team'} />}
      <section aria-labelledby="providers-title" className="panel">
        <h2 id="providers-title">Providers now</h2>
        <ul className="health">
          {order.map((p) => {
            const targets = models.flatMap((m) => m.targets).filter((t) => t.provider === p);
            const resting = targets.filter((t) => t.state === 'resting');
            const off = targets.some((t) => t.outage);
            const seen = stats?.providers.find((s) => s.provider === p);
            return (
              <li key={p} data-state={resting.length > 0 || off ? 'down' : 'up'}>
                <span className="lamp-dot" aria-hidden="true" />
                <strong><i style={{ background: colorOf(p, order) }} />{nameOf(p, targets[0]?.label)}</strong>
                <span>{off ? 'Switched off for practice' : resting.length === targets.length && resting.length > 0 ? 'Resting after failures' : resting.length > 0 ? 'One model is resting' : 'Working'}</span>
                <span className="facts">
                  {seen ? `${many(seen.asked, 'call')}, ${seen.failed === 0 ? 'none failed' : `${count(seen.failed)} failed`}${seen.median_ms === null ? '' : `, usually ${time(seen.median_ms)}`}` : 'No calls in this time'}
                </span>
              </li>
            );
          })}
        </ul>
      </section>
      {teams.length > 0 && (
        <section aria-labelledby="money-title" className="panel">
          <h2 id="money-title">{client.role === 'team' ? 'Your budget' : 'Budgets'}</h2>
          <ul className="meters">{teams.map((t) => <li key={t.id}><Meter team={t} named={client.role === 'owner'} /></li>)}</ul>
        </section>
      )}
    </div>
  );
}

function Summary({ stats, hours, loading, order, own }: { stats: Stats; hours: number; loading: boolean; order: string[]; own: boolean }) {
  const sum = (test: (b: Stats['buckets'][number]) => boolean) => stats.buckets.filter(test).reduce((n, b) => n + b.requests, 0);
  const all = sum(() => true);
  const answered = sum((b) => b.outcome === 'ok');
  const saved = sum((b) => b.switched);
  const refused = sum((b) => b.outcome === 'blocked');
  const cost = stats.buckets.reduce((n, b) => n + b.cost_usd, 0);
  const tokens = stats.buckets.reduce((n, b) => n + b.tokens, 0);

  if (all === 0) {
    return (
      <section className="empty">
        <h2>No requests {SPAN[hours]}</h2>
        <p>{own ? 'Ask a question on the start page, or send one from your code with the key from Limits and key.' : 'Create a team, give its app a key, and its requests show up here within seconds.'}</p>
        <p><a className="button strong" href={own ? '#/' : '#/teams'}>{own ? 'Ask a question' : 'Create a team'}</a></p>
      </section>
    );
  }
  return (
    <div className="summary" data-loading={loading || undefined}>
      <p className="headline">
        <b><Count value={answered} /></b> of <b><Count value={all} /></b> requests got an answer {SPAN[hours]}
        {saved > 0 ? <>, and <b className="saved"><Count value={saved} /></b> of them only because of failover.</> : '. No provider had to be replaced.'}
      </p>
      <dl className="facts-row">
        <div><dt>Spent</dt><dd><Count value={cost} show={usd} /></dd></div>
        <div><dt>Usual time to an answer</dt><dd>{stats.median_ms === null ? 'None yet' : time(stats.median_ms)}</dd></div>
        <div><dt>Slowest 5 in 100</dt><dd>{stats.slow_ms === null ? 'None yet' : `over ${time(stats.slow_ms)}`}</dd></div>
        <div><dt>Tokens</dt><dd><Count value={tokens} /></dd></div>
        <div><dt>Refused by limits</dt><dd><Count value={refused} /></dd></div>
      </dl>
      <section aria-labelledby="traffic-title" className="panel">
        <h2 id="traffic-title">Who answered</h2>
        <Traffic stats={stats} order={order} />
      </section>
    </div>
  );
}

export function Meter({ team: t, named = false }: { team: Team; named?: boolean }) {
  const used = t.spent_usd + t.reserved_usd;
  const share = t.budget_usd === null ? 0 : t.budget_usd === 0 ? 1 : Math.min(1, used / t.budget_usd);
  return (
    <div className="meter" data-level={share >= 1 ? 'full' : share >= 0.8 ? 'high' : undefined}>
      <p>
        {named && <strong>{t.name}</strong>}
        <span>{t.budget_usd === null ? `${usd(used)} ${PERIOD[t.budget_period]}, no limit` : `${usd(used)} of ${usd(t.budget_usd)} ${PERIOD[t.budget_period]}`}</span>
      </p>
      {t.budget_usd !== null && <span className="meter-bar"><i style={{ width: `${share * 100}%` }} /></span>}
    </div>
  );
}
