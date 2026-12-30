import { useMemo, useState } from 'react';
import type { Stats } from './api.ts';
import { clock, colorOf, count, day, many, shortName } from './format.ts';

interface Column {
  at: string;
  parts: { name: string; color: string; value: number }[];
  total: number;
}

const niceTop = (max: number) => {
  const step = 10 ** Math.floor(Math.log10(Math.max(1, max)));
  return [1, 2, 4, 5, 10].map((m) => m * step).find((v) => v >= max && v % 1 === 0) ?? max;
};

/** Requests over time, by the provider that answered. A change of colour is an outage. */
export function Traffic({ stats, order }: { stats: Stats; order: string[] }) {
  const [at, setAt] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const { columns, names, top } = useMemo(() => {
    const width = stats.bucket_seconds * 1000;
    const start = Date.parse(stats.from);
    const length = Math.max(1, Math.floor((Date.now() - start) / width) + 1);
    const seen = [...new Set(stats.buckets.filter((b) => b.outcome === 'ok' && b.provider).map((b) => b.provider!))];
    const providers = [...order.filter((p) => seen.includes(p)), ...seen.filter((p) => !order.includes(p))];
    const names = [
      ...providers.map((p) => ({ key: p, name: shortName(p), color: colorOf(p, order) })),
      { key: 'refused', name: 'Refused by a limit', color: 'var(--quiet)' },
      { key: 'lost', name: 'No answer', color: 'var(--bad)' },
    ].filter(({ key }) => providers.includes(key) || stats.buckets.some((b) => (key === 'refused' ? b.outcome === 'blocked' : b.outcome === 'failed' || b.outcome === 'cancelled')));
    const columns: Column[] = Array.from({ length }, (_, i) => {
      const mine = stats.buckets.filter((b) => Math.floor((Date.parse(b.at) - start) / width) === i);
      const parts = names.map(({ key, name, color }) => ({
        name, color,
        value: mine.filter((b) => (key === 'refused' ? b.outcome === 'blocked' : key === 'lost' ? b.outcome === 'failed' || b.outcome === 'cancelled' : b.outcome === 'ok' && b.provider === key))
          .reduce((n, b) => n + b.requests, 0),
      }));
      return { at: new Date(start + i * width).toISOString(), parts, total: parts.reduce((n, p) => n + p.value, 0) };
    });
    return { columns, names, top: niceTop(Math.max(...columns.map((c) => c.total))) };
  }, [stats, order]);

  const long = stats.bucket_seconds >= 86_400;
  const label = (iso: string) => (long ? day(iso) : stats.bucket_seconds > 3600 ? `${day(iso)}, ${clock(iso)}` : clock(iso));
  const short = (iso: string) => (stats.bucket_seconds > 3600 ? day(iso) : clock(iso));
  const every = Math.ceil(columns.length / 6);
  const hovered = at === null ? null : columns[at];

  return (
    <figure className="traffic">
      <figcaption>
        <ul className="legend">{names.map((n) => <li key={n.key}><i style={{ background: n.color }} />{n.name}</li>)}</ul>
        <button type="button" className="link" aria-pressed={table} onClick={() => setTable(!table)}>{table ? 'Show the chart' : 'Show as a table'}</button>
      </figcaption>
      {table ? (
        <div className="scroll" tabIndex={0} role="region" aria-label="Requests over time">
          <table>
            <thead><tr><th scope="col">Time</th>{names.map((n) => <th scope="col" className="num" key={n.key}>{n.name}</th>)}</tr></thead>
            <tbody>
              {columns.filter((c) => c.total > 0).map((c) => (
                <tr key={c.at}><td>{label(c.at)}</td>{c.parts.map((p) => <td className="num" key={p.name}>{count(p.value)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="plot" onPointerLeave={() => setAt(null)}>
          <div className="scale" aria-hidden="true"><span>{count(top)}</span>{top % 2 === 0 && <span>{count(top / 2)}</span>}<span>0</span></div>
          <div className="columns">
            {columns.map((c, i) => (
              <button type="button" className="column" key={c.at} data-at={at === i || undefined} onPointerEnter={() => setAt(i)} onFocus={() => setAt(i)} onBlur={() => setAt(null)}
                aria-label={`${label(c.at)}: ${c.total === 0 ? 'no requests' : c.parts.filter((p) => p.value > 0).map((p) => `${p.name} ${p.value}`).join(', ')}`}>
                <span className="stack" style={{ height: `${(c.total / top) * 100}%` }}>
                  {c.parts.filter((p) => p.value > 0).reverse().map((p) => <i key={p.name} style={{ background: p.color, flexGrow: p.value }} />)}
                </span>
                {i % every === 0 && <time>{short(c.at)}</time>}
              </button>
            ))}
            {hovered && hovered.total > 0 && (
              <div className="tip" role="presentation" data-left={at! > columns.length / 2 || undefined} style={{ left: `${((at! + 0.5) / columns.length) * 100}%` }}>
                <strong>{many(hovered.total, 'request')}</strong>
                <span>{label(hovered.at)}</span>
                <ul>{hovered.parts.filter((p) => p.value > 0).map((p) => <li key={p.name}><i style={{ background: p.color }} /><b>{count(p.value)}</b> {p.name}</li>)}</ul>
              </div>
            )}
          </div>
        </div>
      )}
    </figure>
  );
}
