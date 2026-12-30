import { GatewayError } from './errors.ts';
import type { Store } from './store.ts';

export const bearer = (header: string | null | undefined) => /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1] ?? null;

/** Finds the team behind a gateway key, or explains why there is none. */
export function createAuth(store: Store, now: () => number) {
  return async (request: Request) => {
    const secret = bearer(request.headers.get('authorization'));
    const found = secret ? await store.findKey(secret) : null;
    if (!found) throw new GatewayError(401, 'authentication_error', 'invalid_api_key', 'Send a valid gateway key as "Authorization: Bearer gw_...".');
    const { team } = found;
    if (team.expiresAt !== null && Date.parse(team.expiresAt) <= now()) {
      throw new GatewayError(401, 'authentication_error', 'workspace_expired', 'This workspace has expired. Open a new one on the start page.');
    }
    if (team.disabled) throw new GatewayError(403, 'permission_error', 'team_disabled', `Team "${team.name}" is turned off.`);
    return found;
  };
}

export type Auth = ReturnType<typeof createAuth>;
