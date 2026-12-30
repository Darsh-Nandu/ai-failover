import { useEffect, useRef, useState } from 'react';
import type { Client, Row, Team } from './api.ts';
import { clock, colorOf, count, day, isToday, nameOf, time, usd, why } from './format.ts';
import { useLive } from './hooks.tsx';
import { Path } from './Path.tsx';

const FILTERS = [['', 'All'], ['ok', 'Answered'], ['switched', 'Saved by failover'], ['blocked', 'Refused'], ['failed', 'Failed']] as const;
const PAGE = 50;

export function Requests({ client, teams, order }: { client: Client; teams: Team[]; order: string[] }) {
  const [outcome, setOutcome] = useState('');
  const [team, setTeam] = useState('');
  const [older, setOlder] = useState<Row[]>([]);
  const [end, setEnd] = useState(false);
  const [open, setOpen] = useState<Row | null>(null);
  const { data, loading } = useLive(() => client.requests({ outcome, team, limit: PAGE }), 4000, [client, outcome, team]);
  useEffect(() => {
    setOlder([]);
    setEnd(false);
  }, [client, outcome, team]);

  const newest = data?.requests ?? [];
  const known = new Set(newest.map((r) => r.id));
  const rows = [...newest, ...older.filter((r) => !known.has(r.id))];

  async function more() {
    const { requests } = await client.requests({ outcome, team, limit: PAGE, before: rows.at(-1)!.created_at });
    setOlder([...older, ...requests]);
    if (requests.length < PAGE) setEnd(true);
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1>Requests</h1>
        {client.role === 'owner' && teams.length > 0 && (
          <label className="inline">Team <select value={team} onChange={(e) => setTeam(e.target.value)}>
            <option value="">All teams</option>
            {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select></label>
        )}
      </div>
      <div className="choice" role="group" aria-label="Show">
        {FILTERS.map(([value, name]) => <button type="button" key={value} aria-pressed={value === outcome} onClick={() => setOutcome(value)}>{name}</button>)}
      </div>
      {data && rows.length === 0 ? (
        <section className="empty">
          <h2>{outcome || team ? 'Nothing matches' : 'No requests yet'}</h2>
          <p>{outcome || team ? 'Choose another filter to see more.' : 'They show up here as soon as the first one arrives.'}</p>
        </section>
      ) : (
        <ul className="log" data-loading={loading || undefined}>
          {rows.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => setOpen(r)} aria-label={`Details of the request at ${clock(r.created_at, true)}`}>
                <time dateTime={r.created_at}>{clock(r.created_at, true)}{!isToday(r.created_at) && <small>{day(r.created_at)}</small>}</time>
                {client.role === 'owner' && <span className="log-team">{r.team}</span>}
                <Path row={r} facts={false} />
                <span className="num">{r.provider ? usd(r.cost_usd) : ''}</span>
                <span className="num">{r.outcome === 'blocked' ? '' : time(r.duration_ms)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {rows.length >= PAGE && !end && <p><button type="button" className="button" onClick={() => void more()}>Show older ones</button></p>}
      <Details row={open} order={order} onClose={() => setOpen(null)} />
    </div>
  );
}

/** The time of one request, split between the providers that had it. */
function Details({ row, order, onClose }: { row: Row | null; order: string[]; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (row && !ref.current!.open) ref.current!.showModal();
    if (!row && ref.current!.open) ref.current!.close();
  }, [row]);

  const spans: { label: string; from: number; ms: number; result: string; color: string; note: string }[] = [];
  if (row) {
    let at = 0;
    for (const a of row.attempts) {
      const note = a.result === 'ok' ? (row.stream ? 'first words' : 'answered') : a.practice ? `${why(a.reason)}, for practice` : why(a.reason);
      spans.push({ label: nameOf(a.provider), from: at, ms: a.ms, result: a.result, color: a.result === 'ok' ? colorOf(a.provider, order) : 'var(--bad)', note });
      at += a.ms;
    }
    const rest = row.duration_ms - at;
    if (row.stream && row.provider && rest > 0) spans.push({ label: '', from: at, ms: rest, result: 'writing', color: colorOf(row.provider, order), note: 'writing the reply' });
  }
  const whole = Math.max(1, row?.duration_ms ?? 1, ...spans.map((s) => s.from + s.ms));

  return (
    <dialog ref={ref} className="sheet" aria-labelledby="details-title" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()}>
      {row && (
        <div>
          <h2 id="details-title">{row.outcome === 'ok' ? `Answered by ${nameOf(row.provider!)}` : row.outcome === 'blocked' ? 'Refused before it cost anything' : row.outcome === 'cancelled' ? 'The app hung up' : 'No answer'}</h2>
          <p className="muted">{day(row.created_at)}, {clock(row.created_at, true)}, {row.team}</p>
          {spans.length > 0 && (
            <ol className="waterfall">
              {spans.map((s, i) => (
                <li key={i}>
                  <span>{s.label}</span>
                  <span className="track"><i data-result={s.result} style={{ left: `${(s.from / whole) * 100}%`, width: `max(4px, ${(s.ms / whole) * 100}%)`, background: s.color }} /></span>
                  <span>{s.result === 'skipped' ? 'not asked' : time(s.ms)}<small>{s.note}</small></span>
                </li>
              ))}
            </ol>
          )}
          {row.reason && row.outcome !== 'ok' && <p>Reason: {why(row.reason)}</p>}
          <dl className="details">
            <div><dt>App asked for</dt><dd>{row.model}</dd></div>
            {row.upstream_model && <div><dt>Model that answered</dt><dd>{row.upstream_model}</dd></div>}
            <div><dt>Status sent to the app</dt><dd>{row.status}</dd></div>
            <div><dt>Tokens in and out</dt><dd>{count(row.input_tokens)} and {count(row.output_tokens)}</dd></div>
            <div><dt>Cost</dt><dd>{usd(row.cost_usd)}</dd></div>
            <div><dt>Request id</dt><dd><code>{row.id}</code></dd></div>
            {row.trace_id && <div><dt>Trace id</dt><dd><code>{row.trace_id}</code></dd></div>}
          </dl>
          <p className="actions"><button type="button" className="button" onClick={onClose}>Close</button></p>
        </div>
      )}
    </dialog>
  );
}
