import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Client, Key, Model, Period, RateType, Team, TeamList } from './api.ts';
import { count, day, many } from './format.ts';
import { CopyButton } from './hooks.tsx';
import { RATE_TYPES, rateName } from './kinds.ts';
import { Meter } from './Overview.tsx';

/** A dialog that is open for as long as it is on the page. */
export function Sheet({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current!.showModal(), []);
  return (
    <dialog ref={ref} className="sheet" aria-label={title} onClose={onClose}>
      <div>
        <h2>{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

type Task = { kind: 'edit'; team: Team | null } | { kind: 'keys'; team: Team } | { kind: 'delete'; team: Team };

export function Teams({ client, list, models, refresh }: { client: Client; list: TeamList; models: Model[]; refresh(): Promise<void> }) {
  const [task, setTask] = useState<Task | null>(null);
  const close = () => setTask(null);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Teams</h1>
        <button type="button" className="button strong" onClick={() => setTask({ kind: 'edit', team: null })}>New team</button>
      </div>
      {list.teams.length === 0 ? (
        <section className="empty">
          <h2>No teams yet</h2>
          <p>A team has a budget, limits and keys for its apps. Create the first one, and you get a key right away.</p>
        </section>
      ) : (
        <ul className="teams">
          {list.teams.map((t) => (
            <li key={t.id} data-off={t.disabled || undefined}>
              <div className="team-name">
                <h2>{t.name}</h2>
                <p>
                  {t.disabled ? 'Turned off, all requests are refused' : [
                    t.rpm && `${many(t.rpm, 'request')} a minute`, t.tpm && `${count(t.tpm)} tokens a minute`, (t.rpm || t.tpm) && rateName(t.rate_type), t.allowed_models ? `only ${t.allowed_models.join(', ')}` : 'every model',
                  ].filter(Boolean).join(', ')}
                </p>
              </div>
              <Meter team={t} />
              <div className="team-actions">
                <button type="button" className="button" onClick={() => setTask({ kind: 'keys', team: t })} aria-label={`Keys of ${t.name}`}>{t.active_keys === 0 ? 'Add a key' : many(t.active_keys, 'key')}</button>
                <button type="button" className="button" onClick={() => setTask({ kind: 'edit', team: t })} aria-label={`Edit ${t.name}`}>Edit</button>
                <button type="button" className="button" onClick={() => setTask({ kind: 'delete', team: t })} aria-label={`Delete ${t.name}`}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {list.visitors && (
        <section className="panel" aria-labelledby="visitors-title">
          <h2 id="visitors-title">Visitors</h2>
          <p>
            {list.visitors.today === 0 ? 'Nobody has opened a workspace today.' : `${many(list.visitors.today, 'visitor')} today, with ${many(list.visitors.requests_today, 'request')} of ${count(list.visitors.requests_per_day)} that all of them share.`}
          </p>
        </section>
      )}
      {task?.kind === 'edit' && <Edit client={client} team={task.team} models={models} onClose={close} onSaved={async (saved) => (await refresh(), setTask(task.team ? null : { kind: 'keys', team: saved }))} />}
      {task?.kind === 'keys' && <Keys client={client} team={task.team} onClose={close} onChange={refresh} />}
      {task?.kind === 'delete' && (
        <Sheet title={`Delete ${task.team.name}?`} onClose={close}>
          <p>Its {many(task.team.active_keys, 'key')} stop working at once, and its log and spending are gone for good. To pause it instead, turn it off under Edit.</p>
          <p className="actions">
            <button type="button" className="button" onClick={close}>Keep it</button>
            <button type="button" className="button danger" onClick={async () => (await client.request('DELETE', `/teams/${task.team.id}`), await refresh(), close())}>Delete the team</button>
          </p>
        </Sheet>
      )}
    </div>
  );
}

function Edit({ client, team, models, onClose, onSaved }: { client: Client; team: Team | null; models: Model[]; onClose(): void; onSaved(team: Team): Promise<void> }) {
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<RateType>(team?.rate_type ?? 'sliding-window');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const number = (name: string) => (form.get(name) === '' ? null : Number(form.get(name)));
    const chosen = form.getAll('model') as string[];
    setBusy(true);
    try {
      await onSaved(await client.request<Team>(team ? 'PATCH' : 'POST', team ? `/teams/${team.id}` : '/teams', {
        name: form.get('name'), budget_usd: number('budget_usd'), budget_period: form.get('budget_period') as Period, rpm: number('rpm'), tpm: number('tpm'), rate_type: form.get('rate_type') as RateType,
        allowed_models: chosen.length === models.length ? null : chosen, disabled: form.get('disabled') === 'on',
      }));
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
    }
  }
  return (
    <Sheet title={team ? `Edit ${team.name}` : 'New team'} onClose={onClose}>
      <form className="fields" onSubmit={(e) => void save(e)}>
        <label className="wide">Name <input name="name" defaultValue={team?.name} required maxLength={80} autoComplete="off" /></label>
        <label>Budget in US dollars <input name="budget_usd" type="number" min={0} step="any" placeholder="No limit" defaultValue={team?.budget_usd ?? ''} /></label>
        <label>It starts again every <select name="budget_period" defaultValue={team?.budget_period ?? 'month'}><option value="day">day</option><option value="week">week</option><option value="month">month</option></select></label>
        <label>Requests per minute <input name="rpm" type="number" min={1} step={1} placeholder="No limit" defaultValue={team?.rpm ?? ''} /></label>
        <label>Tokens per minute <input name="tpm" type="number" min={1} step={1} placeholder="No limit" defaultValue={team?.tpm ?? ''} /></label>
        <label className="wide">How the limit is counted
          <select name="rate_type" value={kind} onChange={(e) => setKind(e.target.value as RateType)}>{RATE_TYPES.map(([type, name]) => <option key={type} value={type}>{name}</option>)}</select>
          <span className="hint">{RATE_TYPES.find(([type]) => type === kind)![2]}</span>
        </label>
        <fieldset className="wide">
          <legend>Models it may use</legend>
          {models.map((m) => (
            <label className="check" key={m.name}><input type="checkbox" name="model" value={m.name} defaultChecked={!team?.allowed_models || team.allowed_models.includes(m.name)} /> {m.name}</label>
          ))}
        </fieldset>
        {team && <label className="check wide"><input type="checkbox" name="disabled" defaultChecked={team.disabled} /> Turn this team off and refuse its requests</label>}
        {problem && <p className="trouble wide" role="alert">{problem}</p>}
        <p className="actions wide">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button strong" disabled={busy}>{team ? 'Save' : 'Create the team'}</button>
        </p>
      </form>
    </Sheet>
  );
}

function Keys({ client, team, onClose, onChange }: { client: Client; team: Team; onClose(): void; onChange(): Promise<void> }) {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  const load = async () => setKeys((await client.request<{ keys: Key[] }>('GET', `/teams/${team.id}/keys`)).keys.filter((k) => !k.revoked_at));
  useEffect(() => void load(), []);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setProblem('');
    try {
      const { key } = await client.request<{ key: string }>('POST', `/teams/${team.id}/keys`, { name: new FormData(form).get('name') });
      setFresh(key);
      form.reset();
      await Promise.all([load(), onChange()]);
    } catch (err) {
      setProblem((err as Error).message);
    }
  }
  return (
    <Sheet title={`Keys of ${team.name}`} onClose={onClose}>
      {fresh && (
        <div className="fresh">
          <p>Copy it now. Only a fingerprint of it is stored, so it cannot be shown again.</p>
          <div className="joined"><input readOnly value={fresh} aria-label="New key" onFocus={(e) => e.target.select()} /><CopyButton text={fresh} className="strong" /></div>
        </div>
      )}
      {keys?.length === 0 && <p>No keys yet. Give each app its own, so you can stop one without touching the others.</p>}
      <ul className="keys">
        {keys?.map((k) => (
          <li key={k.id}>
            <span><strong>{k.name}</strong><small>{k.prefix}…, {k.last_used_at ? `last used ${day(k.last_used_at)}` : 'not used yet'}</small></span>
            {asking === k.id
              ? <button type="button" className="button danger" onClick={async () => (await client.request('DELETE', `/keys/${k.id}`), await Promise.all([load(), onChange()]))}>Stop it for good</button>
              : <button type="button" className="button" aria-label={`Revoke ${k.name}`} onClick={() => setAsking(k.id)}>Revoke</button>}
          </li>
        ))}
      </ul>
      <form className="joined" onSubmit={(e) => void create(e)}>
        <input name="name" required maxLength={80} placeholder="Name of the app" aria-label="Name of the new key" autoComplete="off" />
        <button type="submit" className="button strong">Create a key</button>
      </form>
      {problem && <p className="trouble" role="alert">{problem}</p>}
      <p className="actions"><button type="button" className="button" onClick={onClose}>Close</button></p>
    </Sheet>
  );
}
