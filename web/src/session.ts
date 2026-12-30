import { useCallback, useMemo, useRef, useState } from 'react';
import { ApiError, connect, openWorkspace, type Call, type Client } from './api.ts';

const VISITOR = 'ai-failover-visitor';
const OWNER = 'ai-failover-admin-key';

/** The workspace of this browser. It opens with the first question, not with the visit. */
export function useVisitor(call: Call) {
  const [client, setClient] = useState<Client | null>(() => {
    const saved = JSON.parse(localStorage.getItem(VISITOR) ?? 'null') as { key: string; expires: string } | null;
    if (saved && Date.parse(saved.expires) > Date.now()) return connect(call, saved.key, 'team');
    localStorage.removeItem(VISITOR);
    return null;
  });
  const current = useRef(client);
  const opening = useRef<Promise<Client> | null>(null);

  const open = useCallback(async () => {
    if (current.current) return current.current;
    opening.current ??= openWorkspace(call)
      .then((w) => {
        localStorage.setItem(VISITOR, JSON.stringify({ key: w.key, expires: w.visitor!.expires_at }));
        current.current = connect(call, w.key, 'team');
        setClient(current.current);
        return current.current;
      })
      .finally(() => (opening.current = null));
    return opening.current;
  }, [call]);

  const forget = useCallback(() => {
    localStorage.removeItem(VISITOR);
    current.current = null;
    setClient(null);
  }, []);
  return useMemo(() => ({ client, open, forget }), [client, open, forget]);
}
export type Visitor = ReturnType<typeof useVisitor>;

export const isGone = (error: unknown) => error instanceof ApiError && (error.code === 'workspace_expired' || error.code === 'invalid_api_key');

/** The admin key stays in this tab and is forgotten when the tab is closed. */
export function useOwner(call: Call, given: string | null = null) {
  const [client, setClient] = useState<Client | null>(() => {
    const linked = /^#key=(.+)$/.exec(location.hash)?.[1];
    if (linked) {
      sessionStorage.setItem(OWNER, decodeURIComponent(linked));
      history.replaceState(null, '', '#/overview'); // so the key does not stay in the address
    }
    const key = given ?? sessionStorage.getItem(OWNER);
    return key ? connect(call, key, 'owner') : null;
  });
  const signIn = useCallback(async (key: string) => {
    const next = connect(call, key, 'owner');
    await next.teams();
    sessionStorage.setItem(OWNER, key);
    setClient(next);
  }, [call]);
  const signOut = useCallback(() => {
    sessionStorage.removeItem(OWNER);
    setClient(null);
  }, []);
  return useMemo(() => ({ client, signIn, signOut }), [client, signIn, signOut]);
}
export type Owner = ReturnType<typeof useOwner>;
