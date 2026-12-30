import { useEffect, useRef, useState } from 'react';
import { createLimiter, type Limiter, type LimitResult } from '#kit/limits/limiter';
import { CopyButton, still } from './hooks.tsx';
import { JOB_MS, KINDS } from './kinds.ts';

interface Mark {
  id: number;
  ok: boolean;
  /** When it may start. Later than it came, if it had to wait. */
  from: number;
  /** When it is done. The same as `from`, except where that matters. */
  to: number;
  row: number;
}
interface Lane {
  limiter: Limiter;
  marks: Mark[];
  passed: number;
  now: LimitResult | null;
}

const BURST = 8;
const GAP_MS = 100;
/** How much of the future is shown, for requests that wait. */
const AHEAD_MS = 3300;
const NARROW = '(max-width: 720px)';
const isBusy = (kind: number) => KINDS[kind]!.rule.type === 'concurrency';

const fresh = () => KINDS.map((k): Lane => ({ limiter: createLimiter({ rules: [k.rule] }), marks: [], passed: 0, now: null }));

function until(ms: number) {
  if (ms >= 3_600_000) return `${Math.ceil(ms / 3_600_000)} h`;
  if (ms >= 60_000) return `${Math.ceil(ms / 60_000)} min`;
  return `${(Math.ceil(ms / 100) / 10).toFixed(1)} s`;
}

/** Sends the same requests to every kind of limit. The module itself decides, right here in the page. */
export function Lanes() {
  const root = useRef<HTMLElement>(null);
  const tracks = useRef<(HTMLDivElement | null)[]>([]);
  const lanes = useRef<Lane[]>(null!);
  lanes.current ??= fresh();
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const origin = useRef(Date.now());
  const sent = useRef(0);
  const [, draw] = useState(0);
  const [seen, setSeen] = useState(false);
  const [flowing, setFlowing] = useState(false);
  const [chosen, setChosen] = useState(1);
  const [behind, setBehind] = useState(() => (matchMedia(NARROW).matches ? 5200 : 9200));
  const span = behind + AHEAD_MS;

  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => (timers.current.delete(timer), run()), ms);
    timers.current.add(timer);
  };

  async function send() {
    const at = Date.now();
    const round = lanes.current;
    const id = ++sent.current;
    await Promise.all(round.map(async (lane, i) => {
      const result = await lane.limiter.check('you');
      const from = at + result.delayMs;
      const to = isBusy(i) ? at + JOB_MS : from;
      const row = lane.marks.some((m) => m.ok && m.row === 0 && m.to > at) ? 1 : 0;
      lane.marks.push({ id, ok: result.ok, from, to, row });
      if (result.ok) lane.passed++;
      if (result.ok && isBusy(i)) later(JOB_MS, () => void result.release());
    }));
    if (round === lanes.current) draw((n) => n + 1);
  }
  const burst = () => {
    for (let i = 0; i < BURST; i++) later(i * GAP_MS, () => void send());
  };
  const restart = () => {
    for (const timer of timers.current) clearTimeout(timer);
    timers.current.clear();
    lanes.current = fresh();
    sent.current = 0;
    origin.current = Date.now();
    setFlowing(false);
    draw((n) => n + 1);
  };

  useEffect(() => {
    const narrow = matchMedia(NARROW);
    const onChange = () => setBehind(narrow.matches ? 5200 : 9200);
    narrow.addEventListener('change', onChange);
    // The first burst comes by itself, so that nobody has to guess what this is
    let first = true;
    const watch = new IntersectionObserver(([entry]) => {
      setSeen(entry!.isIntersecting);
      if (!entry!.isIntersecting) return setFlowing(false);
      if (first) later(500, burst);
      first = false;
    }, { threshold: 0.35 });
    watch.observe(root.current!);
    return () => {
      narrow.removeEventListener('change', onChange);
      watch.disconnect();
      for (const timer of timers.current) clearTimeout(timer);
      timers.current.clear();
    };
  }, []);

  // Moves the lanes, and asks each limiter what it would say now
  useEffect(() => {
    if (!seen) return;
    let frame = 0;
    const move = () => {
      const share = ((Date.now() - origin.current) / span) * -100;
      for (const track of tracks.current) if (track) track.style.transform = `translateX(${share}%)`;
    };
    const glide = () => {
      move();
      frame = requestAnimationFrame(glide);
    };
    const look = async () => {
      if (document.hidden) return;
      const at = Date.now();
      await Promise.all(lanes.current.map(async (lane) => {
        lane.marks = lane.marks.filter((m) => m.to > at - behind - 500);
        lane.now = await lane.limiter.peek('you');
      }));
      if (still()) move();
      draw((n) => n + 1);
    };
    move();
    void look();
    if (!still()) frame = requestAnimationFrame(glide);
    const timer = setInterval(() => void look(), still() ? 1000 : 125);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(timer);
    };
  }, [seen, span, behind]);

  useEffect(() => {
    if (!flowing) return;
    const timer = setInterval(() => document.hidden || void send(), 350);
    return () => clearInterval(timer);
  }, [flowing]);

  const now = Date.now();
  const left = (at: number) => `${((at - origin.current) / span) * 100}%`;
  const kind = KINDS[chosen]!;
  const code = `import { createLimiter, ${kind.code[0]} } from 'ai-failover-kit';\n\nconst limiter = createLimiter({\n  rules: [${kind.code[1]}],\n});`;

  return (
    <figure className="kinds" ref={root} style={{ '--now': `${(behind / span) * 100}%` } as React.CSSProperties}>
      <div className="kinds-bar">
        <button type="button" className="button strong" onClick={burst}>Send {BURST} at once</button>
        <button type="button" className="button" onClick={() => void send()}>Send one</button>
        <button type="button" className="button" aria-pressed={flowing} onClick={() => setFlowing(!flowing)}>{flowing ? 'Stop sending' : 'Keep sending'}</button>
        <button type="button" className="link" onClick={restart}>Start again</button>
        <p className="kinds-key" aria-hidden="true"><i data-ok />passed <i data-wait />waiting <i />refused <i data-now />now</p>
      </div>
      <ul>
        {KINDS.map((k, i) => {
          const lane = lanes.current[i]!;
          const edge = k.rule.type === 'fixed-window' ? k.rule.periodMs : 0;
          const edges = edge ? Array.from({ length: Math.ceil(span / edge) + 1 }, (_, n) => (Math.floor((now - behind) / edge) + n) * edge) : [];
          return (
            <li key={k.title} data-chosen={i === chosen || undefined}>
              <button type="button" aria-pressed={i === chosen} onClick={() => setChosen(i)}><strong>{k.title}</strong><span>{k.says}</span></button>
              <div className="kinds-lane" role="img" aria-label={`${lane.passed} of ${sent.current} requests passed`} onClick={() => setChosen(i)}>
                <div ref={(el) => void (tracks.current[i] = el)}>
                  {edges.map((at) => <hr key={at} style={{ left: left(at) }} />)}
                  {lane.marks.map((m) => (
                    <i
                      key={m.id} data-ok={m.ok || undefined} data-wait={(m.ok && m.from > now) || undefined} data-row={m.ok && isBusy(i) ? m.row : undefined}
                      style={{ left: left(m.from), ...(m.ok && m.to > m.from && { width: `${((m.to - m.from) / span) * 100}%` }) }}
                    />
                  ))}
                </div>
              </div>
              <p><b>{lane.passed} of {sent.current} passed</b><span>{lane.now && (lane.now.ok ? `${lane.now.rules[0]!.remaining} left` : isBusy(i) ? 'all places taken' : `again in ${until(lane.now.retryAfterMs!)}`)}</span></p>
            </li>
          );
        })}
      </ul>
      <figcaption>
        <div>
          <h3>{kind.title}</h3>
          <p>{kind.how}</p>
          <p><b>Good for:</b> {kind.use}</p>
        </div>
        <div className="code">
          <div className="code-bar"><span>With numbers for a real app</span><CopyButton text={code} /></div>
          <pre tabIndex={0} aria-label={`Example for ${kind.title}`}><code>{code.split('\n').map((line, i) => <span key={i}>{line || ' '}{'\n'}</span>)}</code></pre>
        </div>
      </figcaption>
    </figure>
  );
}
