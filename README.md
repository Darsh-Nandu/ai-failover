# AI Failover

[![CI](https://github.com/Darsh-Nandu/ai-failover/actions/workflows/ci.yml/badge.svg)](https://github.com/Darsh-Nandu/ai-failover/actions/workflows/ci.yml)

A small Node.js router that sends each message to a primary API key, and switches to a fallback key
when traffic is high or the primary key fails.

**[Try it in your browser](https://darsh-nandu.github.io/ai-failover/)**. It works without API keys,
using simulated replies.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/ui-dark.png">
  <img alt="The web page: 13 active users are over the limit of 10, so the line switches from the primary key to the fallback key. Below it are the chat and a list of requests with the key that answered each one." src="docs/ui-light.png">
</picture>

## Features

- **Switches on traffic.** Counts active users and moves to the fallback key when they reach your limit.
- **Switches on errors.** If the primary key is rate limited or the provider has a server error, the same
  message is sent again with the fallback key.
- **Shows its decisions.** Every reply says which key answered and why.
- **Easy to test.** Simulate users or make the primary key fail, on the page or through the API.
- **Small.** One Express server and a page in plain HTML, CSS and JavaScript, with no build step.

## Try the demo

Open the [live demo](https://darsh-nandu.github.io/ai-failover/) and press one of the three buttons:

| Button | What it sets up | Result |
|---|---|---|
| Normal traffic | 3 simulated users, limit of 10 | The primary key answers |
| High traffic | 12 simulated users, limit of 10 | The fallback key answers |
| Primary key fails | 3 simulated users, primary returns `429` | The fallback key answers on the second try |

You can also move the sliders and type your own message.

## How it works

```mermaid
flowchart LR
  M[Message] --> C{"Active users at the limit?"}
  C -- No --> P[Primary key]
  C -- Yes --> F[Fallback key]
  P -- "429 or 5xx" --> F
  P --> R[Reply]
  F --> R
```

1. **Count.** Each message carries a session ID. A session counts as active for 30 seconds after its last
   message.
2. **Choose.** Below the threshold the primary key is used. At the threshold or above, the fallback key
   is used.
3. **Retry.** If the primary key returns `429` or `5xx`, the message is sent once more with the fallback
   key. Other errors, such as `401` for a wrong key, are returned as they are.
4. **Give up.** If both keys fail, the server answers with `503`.

The rules are in [`static/router.js`](static/router.js), which the server, the page and the tests all use.
[docs/architecture.md](docs/architecture.md) explains the choices behind them.

### Normal traffic

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant P as Groq (primary key)
    participant F as Groq (fallback key)

    C->>S: POST /api/chat
    S->>S: Register session for 30 seconds
    S->>S: Count active users: 3 (limit 10)
    S->>P: Send message
    P-->>S: Reply
    S-->>C: 200 + reply (reason: null)
```

### High traffic

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant P as Groq (primary key)
    participant F as Groq (fallback key)

    C->>S: POST /api/chat
    S->>S: Register session for 30 seconds
    S->>S: Count active users: 12 (limit 10)
    Note over S,F: Limit reached, primary key is skipped
    S->>F: Send message
    F-->>S: Reply
    S-->>C: 200 + reply (reason: load)
```

### Primary key fails

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant P as Groq (primary key)
    participant F as Groq (fallback key)

    C->>S: POST /api/chat
    S->>S: Count active users: 3 (limit 10)
    S->>P: Send message
    P-->>S: 429 or 5xx
    S->>F: Send the same message
    alt Fallback key works
        F-->>S: Reply
        S-->>C: 200 + reply (reason: error)
    else Fallback key fails too
        F-->>S: Error
        S-->>C: 503 Both keys failed
    end
```

## Run it locally

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
git clone https://github.com/Darsh-Nandu/ai-failover.git
cd ai-failover
npm install
npm start
```

Open [localhost:3000](http://localhost:3000). Replies are simulated until you add two
[Groq API keys](https://console.groq.com/keys), either on the page or in a `.env` file:

```bash
cp env.example .env
```

| Variable | Default | Description |
|---|---|---|
| `GROQ_KEY_1` | | Primary key |
| `GROQ_KEY_2` | | Fallback key |
| `THRESHOLD` | `10` | Active users needed to switch to the fallback |
| `PORT` | `3000` | Server port |

### Where your keys go

```mermaid
sequenceDiagram
    participant B as Page
    participant S as Your local server
    participant G as Groq

    Note over B,G: Live demo
    B->>G: Message + the chosen key

    Note over B,G: Run locally, keys typed on the page
    B->>S: Message + both keys
    S->>G: Message + the chosen key

    Note over B,G: Run locally, keys in .env
    B->>S: Message only
    S->>G: Message + the chosen key from .env
```

The live demo has no server, so the page calls Groq itself. When you run the project locally, your server
makes the call, and keys in `.env` never reach the page. Keys typed on the page are not saved, so they are
gone when you reload it.

## API

### `POST /api/chat`

```bash
curl localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -H "x-session-id: user-1" \
  -d '{"message": "Hello"}'
```

```json
{
  "reply": "Hello! How can I help you?",
  "usedFallback": false,
  "reason": null,
  "activeUsers": 1,
  "threshold": 10,
  "notice": null
}
```

| Body field | Description |
|---|---|
| `message` | The text to send. Required |
| `threshold` | Overrides `THRESHOLD` for this message |
| `key1`, `key2` | Primary and fallback key, needed when they are not in `.env` |

| Header | Description |
|---|---|
| `x-session-id` | Identifies the user. Without it, each message counts as a new user |
| `x-ghost-users` | Adds this many simulated users to the count |
| `x-fail-primary` | Set to `1` to make the primary key fail with `429` |

In the response, `reason` is `load` when traffic caused the switch, `error` when the primary key failed, and
`null` when the primary key answered. `notice` is a sentence you can show to the user.

| Status | Meaning |
|---|---|
| `400` | The message or the keys are missing |
| `500` | Groq could not be reached |
| `503` | Both keys failed |
| Other | The error from Groq, such as `401` for a wrong key |

### `GET /api/status`

```json
{
  "activeUsers": 4,
  "threshold": 10,
  "currentApi": 1,
  "isFallbackMode": false,
  "keysConfigured": true
}
```

## Use the router in your own code

`routeMessage` does not depend on Groq. Give it a function that calls your provider:

```js
import { createSessionTracker, routeMessage } from './static/router.js';

const sessions = createSessionTracker();

async function answer(userId, message) {
  sessions.register(userId);
  return routeMessage({
    activeUsers: sessions.count(),
    threshold: 10,
    call: (route) => (route === 'primary' ? askPrimary(message) : askFallback(message)),
  });
}
```

`askPrimary` and `askFallback` are yours to write. When a request fails, they should throw an error with the
HTTP code in `status`, so the router knows whether to retry.

## Project structure

```
node-backend.js       Express server and API
static/
  router.js           Routing rules, session count and the Groq call
  app.js              Page logic
  index.html          Page, for both the server and the live demo
  style.css           Light and dark themes
test.js               Tests for the routing rules
docs/
  architecture.md     How routing works and why
  simulate.md         Ways to simulate traffic, including k6
```

## Tests

```bash
npm test
```

The tests cover choosing a key, counting and expiring sessions, retries, and what happens when both keys
fail. They need no API keys. GitHub Actions runs them on every push and pull request to `main`, and again
before the demo is deployed.

## Limits

- Sessions are counted in memory, so the count covers one server process.
- Groq applies rate limits per organization. Two keys from the same organization share one limit, so the
  fallback will not get around a `429` there.
- Both keys use the same Groq model, `openai/gpt-oss-20b`.
- Each message is sent on its own, without the earlier conversation.

## License

[MIT](LICENSE)
