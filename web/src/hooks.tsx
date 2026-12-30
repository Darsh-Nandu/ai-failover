import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

/** Whether the person asked their system for less movement. */
export const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Changes the page and lets the browser blend both sides. */
export function morph(update: () => void, look: 'page' | 'theme' = 'page') {
  if (still() || document.hidden || !('startViewTransition' in document)) return update();
  document.documentElement.dataset.morph = look;
  const change = document.startViewTransition(() => flushSync(update));
  change.ready.catch(() => undefined);
  void change.finished.catch(() => undefined).finally(() => delete document.documentElement.dataset.morph);
}

/** The part of the address behind #, such as "/requests". */
export function useRoute(): [string, (path: string) => void] {
  const read = () => location.hash.replace(/^#\/?/, '').replace(/^key=.*/, '');
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onChange = () => morph(() => {
      setRoute(read());
      scrollTo(0, 0);
    });
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return [route, useCallback((path: string) => void (location.hash = `/${path}`), [])];
}

/** Loads something again and again while the page is visible. Old data stays until the new is there. */
export function useLive<T>(load: () => Promise<T>, every: number, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef(load);
  latest.current = load;
  const round = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++round.current;
    try {
      const next = await latest.current();
      if (mine !== round.current) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (mine === round.current) setError(err as Error);
    } finally {
      if (mine === round.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    void refresh();
    const timer = setInterval(() => document.hidden || void refresh(), every);
    return () => {
      clearInterval(timer);
      round.current++;
    };
  }, [refresh, every, ...deps]);
  return { data, error, loading, refresh, setData };
}

/** Rises into place the first time it is seen. */
export function Reveal({ children, className = '', delay = 0 }: { children: ReactNode; className?: string; delay?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    if (still()) return;
    el.dataset.reveal = 'waiting';
    const seen = new IntersectionObserver(([entry]) => {
      if (!entry!.isIntersecting) return;
      el.dataset.reveal = 'shown';
      seen.disconnect();
    }, { rootMargin: '0px 0px -8% 0px' });
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return <div ref={ref} className={className} style={{ transitionDelay: `${delay}ms` }}>{children}</div>;
}

/** How far a tall element has been scrolled through, from 0 to 1. */
export function useScrolled(onChange: (share: number) => void) {
  const ref = useRef<HTMLElement>(null);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const box = ref.current?.getBoundingClientRect();
      if (box) latest.current(Math.min(1, Math.max(0, -box.top / Math.max(1, box.height - innerHeight))));
    };
    const later = () => (frame ||= requestAnimationFrame(read));
    read();
    addEventListener('scroll', later, { passive: true });
    addEventListener('resize', later);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener('scroll', later);
      removeEventListener('resize', later);
    };
  }, []);
  return ref;
}

/** Counts up to a number the first time, and to its new value after that. */
export function Count({ value, show = (n) => Math.round(n).toLocaleString('en') }: { value: number; show?: (n: number) => string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const from = useRef(0);
  const how = useRef(show);
  how.current = show;
  useEffect(() => {
    const start = from.current;
    from.current = value;
    const el = ref.current!;
    if (still() || start === value) return void (el.textContent = how.current(value));
    const began = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const t = Math.min(1, (now - began) / 900);
      el.textContent = how.current(start + (value - start) * (1 - (1 - t) ** 4));
      if (t < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return <span ref={ref}>{show(from.current)}</span>;
}

export function CopyButton({ text, label = 'Copy', className = '' }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={`button ${className}`} onClick={async () => {
      // Without https there is no clipboard, so the text is selected through a hidden field
      if (navigator.clipboard) await navigator.clipboard.writeText(text).catch(() => undefined);
      else {
        const field = document.body.appendChild(Object.assign(document.createElement('textarea'), { value: text }));
        field.select();
        document.execCommand('copy');
        field.remove();
      }
      setDone(true);
      setTimeout(() => setDone(false), 1600);
    }}>
      {done ? 'Copied' : label}
    </button>
  );
}
