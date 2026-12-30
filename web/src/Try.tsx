import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ApiError, ask, type Call, type Outages, type Row, type Step, type Target } from './api.ts';
import { useCable } from './Cable.tsx';
import { count, many, nameOf, shortName, time, usd, why } from './format.ts';
import { sleep, still } from './hooks.tsx';

const SUGGESTIONS = ['Why is the sky blue?', 'What does DNS do?', 'Tell me a fact about octopuses'];

interface Round {
  question: string;
  state: 'asking' | 'answering' | 'done' | 'failed';
  /** Steps the cable has already shown. */
  steps: Step[];
  /** Where the plug is right now. */
  at: string | null;
  text: string;
  error: ApiError | null;
  row: Row | null;
}

export interface TryProps {
  call: Call;
  model: string;
  targets: Target[];
  /** Opens a workspace first when there is none. */
  getKey(): Promise<string>;
  /** Finds the log entry of a question, for its cost and time. */
  findRow(id: string): Promise<Row | null>;
  setOutages(outages: Outages): Promise<void>;
  /** Called after each question, so that states and counters can be read again. */
  onDone(): void;
  left?: { now: number; of: number } | null;
  coach?: boolean;
  children?: ReactNode;
}

/** A question box, a cable, and a board of providers that can be switched off. */
export function Try({ call, model, targets, getKey, findRow, setOutages, onDone, left, coach = false, children }: TryProps) {
  const stage = useRef<HTMLDivElement>(null);
  const [question, setQuestion] = useState('');
  const [round, setRound] = useState<Round | null>(null);
  const [switching, setSwitching] = useState<Outages | null>(null);
  const [problem, setProblem] = useState('');
  /** The provider that the visitor connected by hand. It is asked first until the plug is moved again. */
  const [first, setFirst] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);
  const [aim, setAim] = useState<number | null>(null);
  const field = useId();
  const box = useRef<HTMLFormElement>(null);

  const outages: Outages = switching ?? Object.fromEntries(targets.flatMap((t) => (t.outage ? [[t.provider, t.outage]] : [])));
  const busy = round?.state === 'asking' || round?.state === 'answering';
  const live = useRef({ targets, outages });
  live.current = { targets, outages };
  const change = (part: Partial<Round>) => setRound((r) => r && { ...r, ...part });

  const connect = (index: number) => {
    setFirst(live.current.targets[index]!.provider);
    setMoved(true);
    setProblem('');
  };
  const { control, drawing } = useCable(stage, { enabled: !busy, onAim: setAim, onConnect: connect });

  /** The first provider that is not resting, in the order the gateway will use. */
  const starting = () => {
    const all = live.current.targets.map((t, index) => ({ ...t, index }));
    const order = [...all.filter((t) => t.provider === first), ...all.filter((t) => t.provider !== first)];
    return (order.find((t) => t.state !== 'resting') ?? order[0]!).index;
  };
  // Before the first question the plug waits at the provider that would be asked
  const waiting = starting();
  const untouched = !round && !first;
  useEffect(() => {
    if (untouched) void control.goTo(waiting);
  }, [control, untouched, waiting]);
  useEffect(() => {
    if (!untouched) return;
    const timer = setTimeout(() => void control.tug(), 1600);
    return () => clearTimeout(timer);
  }, [control, untouched]);

  async function submit(text: string) {
    const asked = text.trim();
    if (!asked || busy) return;
    setQuestion(asked);
    setProblem('');
    // On a phone the board is below the question box, so bring both into view
    if (stage.current!.clientWidth < 940) box.current!.scrollIntoView({ behavior: still() ? 'instant' : 'smooth', block: 'start' });
    const indexOf = (provider: string) => live.current.targets.findIndex((t) => t.provider === provider);
    const start = starting();
    setMoved(false);
    setRound({ question: asked, state: 'asking', steps: [], at: live.current.targets[start]!.provider, text: '', error: null, row: null });
    control.flow(true);
    let shown = false;
    let latest = '';
    const arriving = control.goTo(start);

    /** Replays what the gateway did: to each provider that failed, and on to the one that answered. */
    const follow = async (steps: Step[]) => {
      await arriving;
      for (const step of steps) {
        const at = indexOf(step.provider);
        if (at < 0) continue;
        if (step.result === 'skipped') {
          setRound((r) => r && { ...r, steps: [...r.steps, step] });
          continue;
        }
        change({ at: step.provider });
        await control.goTo(at);
        if (step.result === 'failed') {
          control.jolt();
          setRound((r) => r && { ...r, steps: [...r.steps, step] });
          await sleep(still() ? 0 : 420);
        } else {
          setRound((r) => r && { ...r, steps: [...r.steps, step], state: 'answering', text: latest });
        }
      }
      shown = true;
    };

    let moving = Promise.resolve();
    try {
      const id = await ask(call, await getKey(), model, asked, {
        route: (steps) => (moving = follow(steps)),
        text: (value) => {
          latest = value;
          if (shown) change({ text: value });
        },
      }, first);
      await moving;
      change({ text: latest });
      control.flow(false);
      const row = await findRow(id).catch(() => null);
      change({ state: 'done', text: latest, row });
    } catch (err) {
      const error = err instanceof ApiError ? err : new ApiError(0, 'unknown', 'Something went wrong. Ask again.');
      if (error.attempts.length > 0) {
        await follow(error.attempts.map((a) => ({ provider: a.provider, result: a.result, why: a.reason ?? '' })));
      }
      await moving;
      control.flow(false);
      change({ state: 'failed', error, text: latest, at: null });
    }
    onDone();
  }

  async function flip(provider: string) {
    const { [provider]: was, ...rest } = live.current.outages;
    const next: Outages = was ? rest : { ...rest, [provider]: 'down' };
    setSwitching(next); // at once, and back again if the gateway refuses
    setProblem('');
    try {
      await setOutages(next);
    } catch (err) {
      setProblem((err as Error).message);
    }
    setSwitching(null);
  }

  const advice = coach ? advise(round, targets, outages, moved ? first : null) : null;
  const plugged = moved ? first : round?.steps.length ? round.at : targets[waiting]!.provider;
  const button = busy ? 'Asking' : moved ? `Ask ${shortName(first!)}` : round && question.trim() === round.question ? 'Ask again' : 'Ask';

  return (
    <div className="stage" ref={stage}>
      {drawing}
      <div className="asker">
        {children}
        <form className="ask" ref={box} onSubmit={(e) => (e.preventDefault(), void submit(question || SUGGESTIONS[0]!))}>
          <label htmlFor={field}>Your question</label>
          <div className="ask-line">
            <input id={field} value={question} maxLength={500} autoComplete="off" placeholder={SUGGESTIONS[0]} onChange={(e) => setQuestion(e.target.value)} />
            <button type="submit" className="button strong" disabled={busy}>{button}</button>
          </div>
          <span className="outlet" data-outlet aria-hidden="true" />
        </form>
        <div className="suggestions" role="group" aria-label="Suggested questions">
          {SUGGESTIONS.map((s) => <button type="button" key={s} disabled={busy} onClick={() => void submit(s)}>{s}</button>)}
        </div>
        <div className="coach" role="status">
          {problem ? <p className="trouble">{problem}</p>
            : round?.error && round.steps.length === 0 ? <p className="trouble">{round.error.message}</p>
            : advice && <p key={advice.key}>{advice.text}</p>}
          {left && <p className="left">{many(left.now, 'free question')} left today, out of {count(left.of)}.</p>}
        </div>
      </div>

      <ol className="board" aria-label="Providers, in the order they are asked">
        {targets.map((t, i) => (
          <Provider key={t.provider} aimed={aim === i} plugged={plugged === t.provider} onPlug={() => (void control.goTo(i), connect(i))}
            target={t} round={round} off={Boolean(outages[t.provider])} hint={advice?.point === t.provider}
            busy={busy} onFlip={() => void flip(t.provider)} />
        ))}
      </ol>
    </div>
  );
}

interface ProviderProps {
  target: Target;
  round: Round | null;
  off: boolean;
  hint: boolean;
  busy: boolean;
  /** The plug is held in front of this row. */
  aimed: boolean;
  plugged: boolean;
  onFlip(): void;
  onPlug(): void;
}

function Provider({ target, round, off, hint, busy, aimed, plugged, onFlip, onPlug }: ProviderProps) {
  const { provider } = target;
  const name = nameOf(provider, target.label);
  const step = round?.steps.find((s) => s.provider === provider);
  const here = round?.at === provider;
  const mark = step?.result === 'ok' ? 'ok' : step?.result === 'failed' ? 'failed' : here ? 'trying' : 'idle';
  const answered = mark === 'ok' && round;
  const rest = Math.ceil(target.rest_ms / 1000);

  let state: string;
  if (mark === 'failed') state = off ? 'No answer, it is switched off' : `No answer, ${why(step!.why)}`;
  else if (mark === 'ok') state = round!.row ? `Answered in ${time(round!.row.duration_ms)}` : 'Answering';
  else if (mark === 'trying') state = 'Asking';
  else if (step?.result === 'skipped') state = step.why === 'circuit_open' ? 'Not asked, it is resting' : `Not asked, ${why(step.why)}`;
  else if (target.state === 'resting') state = `Resting for ${many(rest, 'second')}`;
  else if (off) state = 'Switched off by you';
  else state = target.state === 'testing' ? 'Will be tested next' : 'Ready';

  return (
    <li className="provider" data-mark={mark} data-off={off || undefined} data-aim={aimed || undefined}>
      <button type="button" className="socket" data-socket aria-label={`Connect the plug to ${name}`} aria-pressed={plugged} disabled={busy} onClick={onPlug}><i /><i /></button>
      <div className="who">
        <strong>{name}</strong>
        <span>{target.model}</span>
      </div>
      <p className="state">{state}</p>
      <span className="lamp" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path className="tick" d="M6.5 12.5l3.8 3.8 7.4-8" /><path className="cross" d="M8 8l8 8M16 8l-8 8" /></svg>
      </span>
      <button type="button" role="switch" className="switch" aria-checked={!off} aria-label={`${name} works`} data-hint={hint || undefined} disabled={busy} onClick={onFlip}>
        <span aria-hidden="true">{off ? 'Off' : 'On'}</span>
      </button>
      <div className="answer" data-open={Boolean(answered) || undefined}>
        <div>
          {answered && (
            <>
              <p className="words" aria-live="polite">{round.text}{round.state === 'answering' && <i className="caret" />}</p>
              {round.state === 'failed' && <p className="trouble">{round.error?.message}</p>}
              {round.row && <Receipt row={round.row} />}
            </>
          )}
        </div>
      </div>
    </li>
  );
}

function Receipt({ row }: { row: Row }) {
  return (
    <dl className="receipt">
      <div><dt>Your app got</dt><dd>200 OK</dd></div>
      <div><dt>Tokens</dt><dd>{count(row.input_tokens + row.output_tokens)}</dd></div>
      <div><dt>Cost</dt><dd>{usd(row.cost_usd)}</dd></div>
    </dl>
  );
}

/** What a first-time visitor should know or do next. */
function advise(round: Round | null, targets: Target[], outages: Outages, connected: string | null): { key: string; text: string; point?: string } {
  const label = (provider: string) => shortName(provider);
  if (connected) {
    const target = targets.find((t) => t.provider === connected)!;
    const name = label(connected);
    if (outages[connected]) return { key: `at-${connected}-off`, text: `${name} is switched off. Ask, and watch the plug move on by itself.` };
    if (target.state === 'resting') return { key: `at-${connected}-rest`, text: `${name} rests after its failures, so the gateway skips it for a moment.` };
    return { key: `at-${connected}`, text: `The plug is in ${name}, so your next question goes there first.` };
  }
  if (!round) return { key: 'start', text: 'Ask something and see who answers. Or pick up the plug and connect it to another provider.' };
  if (round.state === 'asking' || round.state === 'answering') {
    const failed = round.steps.find((s) => s.result === 'failed');
    return failed
      ? { key: 'moving', text: `${label(failed.provider)} did not answer, so the gateway moves on.` }
      : { key: 'asking', text: 'The gateway passes your question on.' };
  }
  if (round.state === 'failed') {
    return targets.every((t) => outages[t.provider])
      ? { key: 'all', text: 'Every provider is off, so your app gets a clear error and the time to try again. Switch one back on.' }
      : { key: 'failed', text: round.error?.message ?? 'Nobody could answer this time. Ask again.' };
  }
  const answered = round.steps.find((s) => s.result === 'ok');
  if (!answered) return { key: 'done', text: 'Ask something else.' };
  const failed = round.steps.find((s) => s.result === 'failed');
  const skipped = round.steps.find((s) => s.result === 'skipped');
  if (outages[answered.provider]) return { key: `off-${answered.provider}`, text: `${label(answered.provider)} is off now. Ask again and watch the cable.` };
  if (failed) return { key: 'saved', text: `${label(failed.provider)} gave no answer, so ${label(answered.provider)} did. Your app would not have noticed.` };
  if (skipped) return { key: 'rest', text: `${label(skipped.provider)} failed too often, so it rests for a while and costs you no waiting time.` };
  return { key: 'try', text: `${label(answered.provider)} answered. Now switch it off and ask again.`, point: answered.provider };
}
