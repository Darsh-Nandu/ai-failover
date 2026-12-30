import { useRef, useState } from 'react';
import { useScrolled } from './hooks.tsx';

/** Forty minutes of an example day. Times are minutes, and the first provider is out from 12 to 28. */
const MINUTES = 40;
const LANES = [
  { name: 'Groq', color: 'var(--p1)', on: [[0, 12], [28, 40]], out: [12, 28] },
  { name: 'Mistral', color: 'var(--p2)', on: [[12, 28]] },
  { name: 'Your app', color: 'var(--yellow)', on: [[0, 40]] },
];
const PARTS = [
  { from: 0, title: '14:00, a normal day', text: 'Groq is first in the list and answers everything. Mistral waits.' },
  { from: 12, title: '14:12, Groq goes down', text: 'The next request notices, and Mistral answers it. After a few failures Groq rests, so nobody waits for it.' },
  { from: 28, title: '14:28, Groq is back', text: 'One single request tests it. It works, so Groq takes over again.' },
  { from: 39, title: 'What your app saw', text: 'Answers, for all of the forty minutes. Nobody was called and no code was changed.' },
];

/** Draws itself while the page scrolls past. */
export function Story() {
  const chart = useRef<HTMLDivElement>(null);
  const [part, setPart] = useState(0);
  const ref = useScrolled((share) => {
    const minute = Math.min(1, share * 1.12) * MINUTES;
    chart.current?.style.setProperty('--now', String(minute / MINUTES));
    setPart(PARTS.findLastIndex((p) => minute >= p.from));
  });
  return (
    <section className="story" ref={ref} aria-labelledby="story-title">
      <div className="story-view">
        <h2 id="story-title">An outage nobody notices</h2>
        <div className="story-chart" ref={chart} role="img" aria-label="Example: Groq is down from 14:12 to 14:28. Mistral answers during that time, and the app gets answers without a break.">
          {LANES.map((lane) => (
            <div className="lane" key={lane.name} data-app={lane.name === 'Your app' || undefined}>
              <span>{lane.name}</span>
              <div>
                {lane.out && <i className="out" style={{ left: `${lane.out[0]! / MINUTES * 100}%`, width: `${(lane.out[1]! - lane.out[0]!) / MINUTES * 100}%` }}>Down</i>}
                {lane.on.map(([a, b]) => <i key={a} style={{ left: `${a! / MINUTES * 100}%`, width: `${(b! - a!) / MINUTES * 100}%`, background: lane.color }} />)}
              </div>
            </div>
          ))}
          <div className="lane axis" aria-hidden="true"><span /><div>{['14:00', '14:10', '14:20', '14:30', '14:40'].map((t) => <b key={t}>{t}</b>)}</div></div>
        </div>
        <ol className="story-parts">
          {PARTS.map((p, i) => (
            <li key={p.from} data-now={i === part || undefined}>
              <h3>{p.title}</h3>
              <p>{p.text}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
