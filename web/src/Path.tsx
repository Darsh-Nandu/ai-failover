import type { Row } from './api.ts';
import { shortName, time, usd, why } from './format.ts';

/** What happened to one request, from the first provider that was tried to the last. */
export function Path({ row, facts = true }: { row: Row; facts?: boolean }) {
  return (
    <span className="path">
      <span className="hops">
        {row.outcome === 'blocked' && <b data-result="blocked">Refused, {why(row.reason)}</b>}
        {row.attempts.map((a, i) => (
          <b key={i} data-result={a.result} title={a.result === 'ok' ? undefined : why(a.reason)}>
            {shortName(a.provider)}
            {a.result === 'failed' && <small>{a.practice ? 'switched off' : why(a.reason)}</small>}
            {a.result === 'skipped' && <small>{why(a.reason)}</small>}
          </b>
        ))}
        {row.outcome === 'failed' && row.reason === 'stream_cut' && <b data-result="failed">Broke off</b>}
        {row.outcome === 'cancelled' && <b data-result="blocked">App hung up</b>}
      </span>
      {facts && row.provider && <span className="facts">{time(row.duration_ms)}, {usd(row.cost_usd)}</span>}
    </span>
  );
}
