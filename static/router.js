// Routing rules shared by the server (node-backend.js), the web page (app.js) and the tests.

export const SESSION_TTL_MS = 30_000;
export const DEFAULT_THRESHOLD = 10;

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL = 'openai/gpt-oss-20b';

const NOTICES = {
  load: 'High demand: answered by the fallback key.',
  error: 'The primary key failed: answered by the fallback key.',
};

export function pickRoute(activeUsers, threshold) {
  return activeUsers >= threshold ? 'fallback' : 'primary';
}

export function isRetryable(err) {
  return err.status === 429 || err.status >= 500;
}

// Counts sessions seen in the last ttlMs. Registering a session again renews it.
export function createSessionTracker(ttlMs = SESSION_TTL_MS) {
  const sessions = new Map();
  return {
    register(id, now = Date.now()) {
      sessions.set(id, now + ttlMs);
    },
    count(now = Date.now()) {
      for (const [id, expiry] of sessions) {
        if (now > expiry) sessions.delete(id);
      }
      return sessions.size;
    },
  };
}

// Sends one message. `call(route)` does the request for 'primary' or 'fallback'
// and throws an error with a `status` when the provider refuses it.
export async function routeMessage({ activeUsers, threshold, call }) {
  const answer = (reply, reason) => ({
    reply,
    usedFallback: reason !== null,
    reason,
    activeUsers,
    threshold,
    notice: reason ? NOTICES[reason] : null,
  });

  if (pickRoute(activeUsers, threshold) === 'fallback') {
    return answer(await call('fallback'), 'load');
  }

  try {
    return answer(await call('primary'), null);
  } catch (err) {
    if (!isRetryable(err)) throw err;
  }

  try {
    return answer(await call('fallback'), 'error');
  } catch {
    throw Object.assign(new Error('Both keys failed. Please try again.'), { status: 503 });
  }
}

export async function callGroq(apiKey, message) {
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: message }],
      reasoning_effort: 'low',
      max_completion_tokens: 1024,
    }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error(body?.error?.message || 'Groq API error'), { status: res.status });
  }

  const data = await res.json();
  return data.choices[0].message.content;
}
