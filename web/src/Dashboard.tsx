import { useEffect, useState, type FormEvent } from 'react';
import type { Client, Info, Row, Team, TeamList, Workspace } from './api.ts';
import type { Place } from './Home.tsx';
import { useLive } from './hooks.tsx';
import { Limits } from './Limits.tsx';
import { Overview, providersIn } from './Overview.tsx';
import { Providers } from './Providers.tsx';
import { Requests } from './Requests.tsx';
import { isGone, type Owner, type Visitor } from './session.ts';
import { Teams } from './Teams.tsx';
import { Try } from './Try.tsx';

const OWNER_PAGES = [['overview', 'Overview'], ['requests', 'Requests'], ['teams', 'Teams'], ['providers', 'Providers'], ['try', 'Try it']] as const;
const TEAM_PAGES = [['overview', 'Overview'], ['requests', 'Requests'], ['providers', 'Providers'], ['limits', 'Limits and key']] as const;
export const PAGES: string[] = [...new Set([...OWNER_PAGES, ...TEAM_PAGES].map(([id]) => id as string))];

export function Dashboard({ place, info, owner, visitor, page }: { place: Place; info: Info; owner: Owner; visitor: Visitor; page: string }) {
  const client = owner.client ?? visitor.client;
  if (!client) return <Gate info={info} owner={owner} visitor={visitor} />;
  return <Inside key={client.key} client={client} {...{ place, info, owner, visitor, page }} />;
}

function Inside({ client, place, info, owner, visitor, page }: { client: Client; place: Place; info: Info; owner: Owner; visitor: Visitor; page: string }) {
  const isOwner = client.role === 'owner';
  const { data, error, refresh } = useLive(async () => {
    const [models, list, workspace] = await Promise.all([client.models(), isOwner ? client.teams() : null, isOwner ? null : client.workspace()]);
    return { models: models.models, list, workspace };
  }, 5000, [client]);
  useEffect(() => {
    if (isOwner && error && (error as { status?: number }).status === 401) owner.signOut();
    if (!isOwner && isGone(error)) visitor.forget();
  }, [error, isOwner, owner, visitor]);

  const pages = isOwner ? OWNER_PAGES : TEAM_PAGES;
  const now = pages.some(([id]) => id === page) ? page : 'overview';
  const teams: Team[] = data?.list?.teams ?? (data?.workspace ? [data.workspace.team] : []);
  const order = providersIn(data?.models ?? []);
  return (
    <div className="dashboard">
      <nav aria-label="Dashboard">
        {pages.map(([id, name]) => <a key={id} href={`#/${id}`} aria-current={id === now ? 'page' : undefined}>{name}</a>)}
      </nav>
      <main>
        {error && !data && <section className="empty"><h2>The gateway does not answer</h2><p>{error.message}</p></section>}
        {place.simulated && <p className="notice">You are the owner of this gateway, and it runs in your browser. Its teams, their traffic and the replies are made up.</p>}
        {error && data && <p className="notice" role="status">The gateway cannot be reached right now. This page tries again by itself.</p>}
        {data && now === 'overview' && <Overview client={client} models={data.models} teams={teams} />}
        {data && now === 'requests' && <Requests client={client} teams={teams} order={order} />}
        {data?.list && now === 'teams' && <Teams client={client} list={data.list} models={data.models} refresh={refresh} />}
        {data && now === 'providers' && <Providers client={client} teams={teams} refresh={refresh} />}
        {data?.workspace && now === 'limits' && (
          <Limits client={client} workspace={data.workspace as Workspace} visitors={info.visitors} base={place.base} simulated={place.simulated} refresh={refresh} onDeleted={() => (visitor.forget(), (location.hash = '/'))} />
        )}
        {data?.list && now === 'try' && <Play client={client} place={place} list={data.list} refresh={refresh} />}
      </main>
    </div>
  );
}

/** The question box for the owner. Requests are real ones of the chosen team. */
function Play({ client, place, list, refresh }: { client: Client; place: Place; list: TeamList; refresh(): Promise<void> }) {
  const [chosen, setChosen] = useState('');
  const [name, setName] = useState('');
  const [keys] = useState(() => new Map<string, string>());
  const team = list.teams.find((t) => t.id === chosen) ?? list.teams[0];
  const { data, refresh: reload } = useLive(() => client.models(team?.id), 2000, [client, team?.id]);
  const models = (data?.models ?? []).filter((m) => !team?.allowed_models || team.allowed_models.includes(m.name));
  const model = models.find((m) => m.name === name) ?? models[0];
  if (!team) return <section className="empty"><h2>Create a team first</h2><p>Requests always belong to a team, so that somebody pays for them.</p><p><a className="button strong" href="#/teams">Create a team</a></p></section>;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Try it</h1>
        <div className="pickers">
          <label className="inline">Team <select value={team.id} onChange={(e) => setChosen(e.target.value)}>{list.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
          <label className="inline">Model <select value={model?.name} onChange={(e) => setName(e.target.value)}>{models.map((m) => <option key={m.name}>{m.name}</option>)}</select></label>
        </div>
      </div>
      <p className="muted">These are real requests, paid by {team.name}. A provider you switch off here is off for the apps of {team.name} too, until you switch it back on.</p>
      {model && (
        <div className="hero small">
          <Try
            key={`${team.id} ${model.name}`} call={place.call} model={model.name} targets={model.targets}
            // A key is only shown once, so this page makes one of its own
            getKey={async () => {
              if (!keys.has(team.id)) keys.set(team.id, (await client.request<{ key: string }>('POST', `/teams/${team.id}/keys`, { name: 'Try it page' })).key);
              return keys.get(team.id)!;
            }}
            findRow={async (id): Promise<Row | null> => (await client.requests({ team: team.id, limit: 5 })).requests.find((r) => r.id === id) ?? null}
            setOutages={async (outages) => {
              await client.request('PATCH', `/teams/${team.id}`, { outages });
              await Promise.all([reload(), refresh()]);
            }}
            onDone={() => void Promise.all([reload(), refresh()])}
          />
        </div>
      )}
    </div>
  );
}

/** Shown when the dashboard does not know yet who is looking. */
function Gate({ info, owner, visitor }: { info: Info; owner: Owner; visitor: Visitor }) {
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setProblem('');
    await owner.signIn(String(new FormData(event.currentTarget).get('key')).trim()).catch((err: Error) => setProblem((err as { status?: number }).status === 401 ? 'This key does not work.' : err.message));
    setBusy(false);
  }
  return (
    <main className="gate">
      {info.visitors && (
        <section className="panel">
          <h1>See how it works inside</h1>
          <p>Open a free workspace with its own key, limits and request log. No sign-up, and it is deleted after {info.visitors.hours} hours.</p>
          <p><button type="button" className="button strong" onClick={() => void visitor.open().catch((err: Error) => setProblem(err.message))}>Open a workspace</button></p>
        </section>
      )}
      <section className="panel">
        {info.visitors ? <h2>Is this your gateway?</h2> : <h1>Sign in to your gateway</h1>}
        <form onSubmit={(e) => void signIn(e)}>
          <label htmlFor="admin-key">Admin key</label>
          <div className="joined">
            <input id="admin-key" name="key" type="password" autoComplete="off" spellCheck={false} required />
            <button type="submit" className={info.visitors ? 'button' : 'button strong'} disabled={busy}>Sign in</button>
          </div>
          <p className="muted">{info.visitors ? 'It is the ADMIN_KEY of the server.' : 'It is ADMIN_KEY from your .env file, or part of the link that the gateway printed when it started.'}</p>
        </form>
        {problem && <p className="trouble" role="alert">{problem}</p>}
      </section>
    </main>
  );
}
