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

## How it works

| Situation | What happens |
|---|---|
| Fewer active users than the threshold | The primary key answers |
| Active users reach the threshold | The fallback key answers |
| The primary key returns `429` or `5xx` | The same message is sent again with the fallback key |

A user counts as active for 30 seconds after their last message. There is more detail in
[docs/architecture.md](docs/architecture.md).

## Run it locally

You need Node.js 18 or newer.

```bash
git clone https://github.com/Darsh-Nandu/ai-failover.git
cd ai-failover
npm install
npm start
```

Open [localhost:3000](http://localhost:3000). For real replies, enter two
[Groq API keys](https://console.groq.com/keys) on the page, or run `cp env.example .env` and set them
there:

| Variable | Default | |
|---|---|---|
| `GROQ_KEY_1` | | Primary key |
| `GROQ_KEY_2` | | Fallback key |
| `THRESHOLD` | `10` | Active users needed to switch to the fallback |
| `PORT` | `3000` | Server port |

## API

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

`reason` is `load` or `error` when the fallback key answered. The body can also set `threshold`, and
`key1` and `key2` when there is no `.env`.

To test the switch, `x-ghost-users: 12` adds simulated users and `x-fail-primary: 1` makes the primary
key fail. `GET /api/status` returns the current count and the key in use.

## Limits

- Sessions are counted in memory, so the count covers one server process.
- Groq applies rate limits per organization. Two keys from the same organization share one limit, so the
  fallback will not get around a `429` there.
- Each message is sent on its own, without the earlier conversation.

## Tests

```bash
npm test
```

## License

[MIT](LICENSE)
