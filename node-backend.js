import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import 'dotenv/config';
import {
  DEFAULT_THRESHOLD,
  callGroq,
  createSessionTracker,
  pickRoute,
  routeMessage,
} from './static/router.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(join(__dirname, 'static')));

// Config
const KEY_1 = process.env.GROQ_KEY_1;
const KEY_2 = process.env.GROQ_KEY_2;
const THRESHOLD = parseInt(process.env.THRESHOLD, 10) || DEFAULT_THRESHOLD;
const PORT = process.env.PORT || 3000;

const sessions = createSessionTracker();

// Routes
app.post('/api/chat', async (req, res) => {
  const { message, key1, key2, threshold } = req.body ?? {};
  if (!message) return res.status(400).json({ error: 'message is required' });

  // Keys from .env win over keys sent by the page
  const keys = { primary: KEY_1 || key1, fallback: KEY_2 || key2 };
  if (!keys.primary || !keys.fallback) {
    return res.status(400).json({ error: 'API keys not configured. Set GROQ_KEY_1 and GROQ_KEY_2 in .env or pass them in the request.' });
  }

  const sessionId = req.headers['x-session-id'] || `anon-${Date.now()}`;
  const ghostUsers = Math.max(0, parseInt(req.headers['x-ghost-users'], 10) || 0);
  const failPrimary = req.headers['x-fail-primary'] === '1';

  sessions.register(sessionId);
  const realUsers = sessions.count();

  try {
    const result = await routeMessage({
      activeUsers: realUsers + ghostUsers,
      threshold: parseInt(threshold, 10) || THRESHOLD,
      call: async (route) => {
        if (route === 'primary' && failPrimary) {
          throw Object.assign(new Error('Simulated rate limit'), { status: 429 });
        }
        return callGroq(keys[route], message);
      },
    });
    console.log(`[${new Date().toISOString()}] session=${sessionId} real=${realUsers} ghost=${ghostUsers} key=${result.usedFallback ? 2 : 1} reason=${result.reason ?? 'normal'}`);
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/status', (_req, res) => {
  const activeUsers = sessions.count();
  const isFallbackMode = pickRoute(activeUsers, THRESHOLD) === 'fallback';
  res.json({
    activeUsers,
    threshold: THRESHOLD,
    currentApi: isFallbackMode ? 2 : 1,
    isFallbackMode,
    keysConfigured: Boolean(KEY_1 && KEY_2),
  });
});

app.listen(PORT, () => {
  console.log(`AI Failover running on http://localhost:${PORT}`);
  console.log(`Switches to the fallback key at ${THRESHOLD} active users`);
  console.log(`Keys loaded from .env: primary=${Boolean(KEY_1)}, fallback=${Boolean(KEY_2)}`);
});
