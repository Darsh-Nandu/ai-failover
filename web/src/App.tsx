import { useEffect, useState } from 'react';
import { getInfo, type Info } from './api.ts';
import { Dashboard, PAGES } from './Dashboard.tsx';
import { Home, SOURCE, type Place } from './Home.tsx';
import { morph, useRoute } from './hooks.tsx';
import { useOwner, useVisitor } from './session.ts';

export function App({ place, adminKey = null }: { place: Place; adminKey?: string | null }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [problem, setProblem] = useState('');
  const [route] = useRoute();
  const visitor = useVisitor(place.call);
  const owner = useOwner(place.call, adminKey);

  useEffect(() => {
    let timer = 0;
    const load = () => getInfo(place.call).then((i) => (setInfo(i), setProblem('')), (err: Error) => {
      setProblem(err.message);
      timer = window.setTimeout(load, 3000);
    });
    void load();
    return () => clearTimeout(timer);
  }, [place]);

  // Without visitors there is nobody to show a start page to
  const inside = PAGES.includes(route) || (info !== null && !info.visitors);
  useEffect(() => {
    document.title = inside ? 'Dashboard, AI Failover' : 'AI Failover';
  }, [inside]);

  return (
    <>
      <header className="top">
        <a className="brand" href="#/">
          <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M23 8.5h6.5M23 17.5h6.5" /><path d="M3.5 29v-9a7 7 0 0 1 7-7H14" /><rect x="11" y="3" width="13" height="20" rx="3.5" /></svg>
          AI Failover
        </a>
        <nav aria-label="Main">
          {info?.visitors && <a href="#/" aria-current={inside ? undefined : 'page'}>Start</a>}
          <a href="#/overview" aria-current={inside ? 'page' : undefined}>Dashboard</a>
          <a href={SOURCE}>GitHub</a>
          {owner.client && !adminKey && <button type="button" onClick={owner.signOut}>Sign out</button>}
          <ThemeButton />
        </nav>
      </header>
      {!info ? <main className="waiting">{problem && <p role="status">{problem}</p>}</main>
        : inside ? <Dashboard place={place} info={info} owner={owner} visitor={visitor} page={route} />
          : <Home place={place} visitors={info.visitors!} visitor={visitor} />}
    </>
  );
}

function ThemeButton() {
  const root = document.documentElement;
  const isDark = () => (root.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
  const [dark, setDark] = useState(isDark);
  return (
    <button type="button" className="theme" aria-label={dark ? 'Use the light theme' : 'Use the dark theme'} onClick={() => morph(() => {
      root.dataset.theme = dark ? 'light' : 'dark';
      localStorage.setItem('ai-failover-theme', root.dataset.theme);
      setDark(!dark);
    }, 'theme')}>
      <svg viewBox="0 0 24 24" aria-hidden="true">{dark
        ? <><circle cx="12" cy="12" r="4.5" /><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M18.7 5.3l-2.1 2.1M7.4 16.6l-2.1 2.1" /></>
        : <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" />}</svg>
    </button>
  );
}
