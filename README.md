# AI Failover

[![CI](https://github.com/Darsh-Nandu/ai-failover/actions/workflows/ci.yml/badge.svg)](https://github.com/Darsh-Nandu/ai-failover/actions/workflows/ci.yml)

A gateway that every LLM call runs through. Each team gets a budget and rate limits, and when a provider
is down, too slow or rate limited, the next one answers.

**[Try it in your browser](https://darsh-nandu.github.io/ai-failover/)**. The demo runs the real gateway and
a real PostgreSQL inside the tab, with simulated providers, so it needs no keys.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/ui-dark.png">
  <img alt="The dashboard: a team's budget on the left, and a line that switches from Anthropic to Gemini on the right. Below it are a playground, the latest requests with the providers they tried, and the list of teams." src="docs/ui-light.png">
</picture>

## Features

- **One API for every provider.** Apps use the OpenAI format. OpenAI, Anthropic, Gemini, Groq, Mistral,
  OpenRouter, Ollama and any server that speaks the OpenAI API work behind it.
- **Automatic failover.** Rate limits, server errors, timeouts and lost connections send the request to the
  next provider. One that keeps failing is rested, then tested with a single request.
- **Budgets per team.** A limit in dollars per day, week or month. The cost is reserved before the call, so
  parallel requests cannot spend the same dollar twice.
- **Rate limits per team.** Requests and tokens per minute.
- **Keys stay in one place.** Apps get gateway keys, which you can revoke. Provider keys never leave the
  gateway.
- **Visible.** Prometheus metrics, OpenTelemetry traces, a Grafana dashboard, and a log of every request
  with its cost and the providers it tried. Prompts and replies are never stored.
- **Easy to start.** One command, no build step, and a built-in database until you connect your own.

## How it works

```mermaid
flowchart LR
  A[Your apps] -- "gateway key" --> K{"Key valid?"}
  K -- No --> E1[401]
  K -- Yes --> L{"Within rate limits?"}
  L -- No --> E2[429]
  L -- Yes --> B{"Budget left?"}
  B -- No --> E3[402]
  B -- Yes --> P1[First provider]
  P1 -- fails --> P2[Second provider]
  P2 -- fails --> P3[Ollama]
  P1 --> R["Reply, cost is billed"]
  P2 --> R
  P3 --> R
```

Apps ask for a model name that you define, such as `fast`. The gateway tries the providers listed for it
from top to bottom. [docs/architecture.md](docs/architecture.md) explains the choices behind this.

### A provider fails

```mermaid
sequenceDiagram
    participant A as App
    participant G as Gateway
    participant D as PostgreSQL
    participant P as Anthropic
    participant F as Gemini

    A->>G: POST /v1/chat/completions (model: smart)
    G->>D: Check limits, reserve the highest possible cost
    G->>P: Request, translated for Anthropic
    P-->>G: 529 overloaded
    G->>F: Same request
    F-->>G: Reply
    G->>D: Replace the reservation with the real cost
    G-->>A: 200 + reply (x-gateway-provider: gemini)
```

### The budget is used up

```mermaid
sequenceDiagram
    participant A as App
    participant G as Gateway
    participant D as PostgreSQL
    participant P as Provider

    A->>G: POST /v1/chat/completions
    G->>D: Lock the team, add up spent + reserved
    D-->>G: $49.99 of $50, request may cost $0.02
    G-->>A: 402 budget_exceeded
    Note over G,P: No provider is called
```

### A provider keeps failing

```mermaid
stateDiagram-v2
    Ready --> Resting: 3 failures in a row, or 429 with Retry-After
    Resting --> Testing: Rest is over
    Testing --> Ready: One request works
    Testing --> Resting: It fails
```

### What happens on each error

| The provider | The gateway |
|---|---|
| Answers `429`, `408` or `5xx` | Tries the next provider |
| Cannot be reached, or is slower than `timeout_ms` | Tries the next provider |
| Answers `401`, `403` or `404` | Tries the next provider, since the gateway's own key or model name is wrong |
| Answers another `4xx`, such as `400` | Returns the error, since every provider would refuse the request |
| Breaks off a streamed reply in the middle | Ends the stream with an error, since part of the reply was already sent |

## Run it

You need [Node.js](https://nodejs.org) 22.18 or newer.

```bash
git clone https://github.com/Darsh-Nandu/ai-failover.git
cd ai-failover
npm install
cp env.example .env
npm start
```

Put at least one provider key in `.env`, or start [Ollama](https://ollama.com) and use no key at all. Set
`ADMIN_KEY` too. If you leave it empty, the server makes one up and prints it.

1. Open [localhost:3000](http://localhost:3000) and enter the admin key.
2. Create a team, then a key for it.
3. Point any OpenAI client at the gateway:

```js
import OpenAI from 'openai';

const ai = new OpenAI({ baseURL: 'http://localhost:3000/v1', apiKey: 'gw_...' });

const reply = await ai.chat.completions.create({
  model: 'fast',
  messages: [{ role: 'user', content: 'Hello' }],
});
```

### With Docker

This starts the gateway with PostgreSQL, Prometheus, Grafana and Jaeger. Set `ADMIN_KEY` and
`POSTGRES_PASSWORD` in `.env` first.

```bash
docker compose up --build
```

| Address | What it shows |
|---|---|
| [localhost:3000](http://localhost:3000) | Dashboard and API |
| [localhost:3030](http://localhost:3030) | Grafana, with the dashboard already set up |
| [localhost:9090](http://localhost:9090) | Prometheus and its alerts |
| [localhost:16686](http://localhost:16686) | Traces in Jaeger |

The ports are only open on your own machine. To let others in, put a reverse proxy with HTTPS in front of
port 3000. For Ollama on the host, start it with `OLLAMA_HOST=0.0.0.0`, so the container can reach it.

## Providers and models

[`gateway.yaml`](gateway.yaml) lists the providers, and which of them serve each model:

```yaml
providers:
  anthropic:
    type: anthropic
    api_key: ${ANTHROPIC_API_KEY}
  office:
    type: custom
    base_url: http://gpu-server:8000/v1
    max_concurrency: 10

models:
  smart:
    targets:
      - { provider: anthropic, model: claude-opus-5-6, input_price: 4, output_price: 20 }
      - { provider: office, model: my-model }
```

`${NAME}` is read from the environment, so keys never end up in this file. A provider whose key is not set is
turned off. Prices are in dollars per million tokens, and a target without a price is free. Budgets rely on
these prices, so update them when a provider does.

| Type | For | Address |
|---|---|---|
| `openai`, `gemini`, `groq`, `mistral`, `openrouter` | These providers | Built in |
| `anthropic` | Claude, translated to the Messages API and back | Built in |
| `ollama` | Local models | `http://localhost:11434` |
| `custom` | vLLM, LM Studio, or anything else that speaks the OpenAI API | `base_url` is required |

| Provider setting | Default | Description |
|---|---|---|
| `base_url` | By type | Address of the API |
| `api_key` | | Sent as the provider expects it |
| `headers` | | Extra headers for each request |
| `timeout_ms` | `60000` | Time for a full reply, or for the first piece of a streamed one |
| `idle_timeout_ms` | `30000` | Longest silence in the middle of a streamed reply |
| `max_concurrency` | No limit | More requests than this at once go to the next target |

`settings` holds the rules for resting a provider, the reply length to assume, and how long the request log
is kept. Restart the gateway after a change.

### What Claude does differently

Text, images, tools, streaming and JSON schemas are translated. `temperature` and `top_p` are dropped,
because the Anthropic API no longer accepts them. Requests that Claude has no equivalent for, such as `n: 2`, a
forced tool call or JSON output without a schema, go to the next target.

## API

### For apps

Send the gateway key as `Authorization: Bearer gw_...`.

| Endpoint | Description |
|---|---|
| `POST /v1/chat/completions` | Chat, with or without `stream` |
| `POST /v1/embeddings` | Embeddings |
| `GET /v1/models` | Models this team may use |
| `GET /health` | `200` when the database answers |

Replies have the format of the OpenAI API, plus these headers:

| Header | Example |
|---|---|
| `x-gateway-provider` | `gemini` |
| `x-gateway-model` | `gemini-3.8-flash` |
| `x-gateway-attempts` | `anthropic:529, gemini:200` |
| `x-request-id` | ID in the request log |
| `x-ratelimit-remaining-requests` | `19` |

| Status | Code | Meaning |
|---|---|---|
| `401` | `invalid_api_key` | The key is wrong or revoked |
| `402` | `budget_exceeded` | The request does not fit the budget. Clients do not retry this |
| `403` | `team_disabled` | The team is turned off |
| `404` | `model_not_found` | No such model, or not for this team |
| `429` | `requests_per_minute`, `tokens_per_minute` | Wait for `retry-after` seconds |
| `503` | `all_providers_failed` | Every provider failed. `attempts` lists why |

### For admins

The dashboard uses this API. Send `Authorization: Bearer <ADMIN_KEY>`.

| Endpoint | Description |
|---|---|
| `GET /admin/teams` | Teams with what they spent |
| `POST /admin/teams`, `PATCH /admin/teams/:id` | Create or change a team |
| `GET /admin/teams/:id/keys`, `POST /admin/teams/:id/keys` | List or create keys. A new key is shown once |
| `DELETE /admin/keys/:id` | Revoke a key |
| `GET /admin/requests?team=&before=&limit=` | Request log |
| `GET /admin/usage?days=30` | Requests, tokens and cost per day, team, model and provider |
| `GET /admin/models` | Models, their targets and whether each one works |

```bash
curl localhost:3000/admin/teams \
  -H "Authorization: Bearer $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Search", "budget_usd": 50, "budget_period": "month", "rpm": 60, "tpm": 100000}'
```

## Database

```mermaid
erDiagram
    teams ||--o{ api_keys : has
    teams ||--o{ requests : makes
    teams ||--o{ usage_days : "adds up to"
    teams ||--o{ reservations : holds
    teams ||--o{ rate_windows : "is counted in"
    teams {
        text name
        bigint budget_nano
        text budget_period
        int rpm
        int tpm
    }
    api_keys {
        text prefix
        text hash
        timestamptz revoked_at
    }
    requests {
        text model
        text provider
        text outcome
        jsonb attempts
        bigint cost_nano
    }
    usage_days {
        date day
        bigint cost_nano
    }
    reservations {
        bigint cost_nano
        timestamptz expires_at
    }
    rate_windows {
        bigint minute
        int requests
        bigint tokens
    }
```

Set `DATABASE_URL` to use a PostgreSQL server. Several gateways can share it, and budgets and rate limits
then hold across all of them. Without it, [PGlite](https://pglite.dev), which is PostgreSQL compiled to
WebAssembly, runs inside the gateway and keeps its files in `data/`. Tables are created on the first start.

Gateway keys are stored as SHA-256 hashes, and money as whole nano-dollars, so nothing is lost to rounding.

## Metrics and traces

Prometheus metrics are on port 9464 at `/metrics`. They have a port of their own because they show what each
team spends.

| Metric | Labels |
|---|---|
| `gateway_requests_total` | `team`, `model`, `outcome`, `reason` |
| `gateway_request_duration_seconds` | `team`, `model`, `provider`, `outcome` |
| `gateway_time_to_first_token_seconds` | `team`, `model`, `provider` |
| `gateway_provider_attempts_total` | `provider`, `model`, `result` |
| `gateway_failovers_total` | `from`, `to`, `reason` |
| `gateway_tokens_total` | `team`, `model`, `provider`, `direction` |
| `gateway_cost_usd_total` | `team`, `model`, `provider` |
| `gateway_budget_used_usd`, `gateway_budget_limit_usd` | `team`, `period` |
| `gateway_target_up` | `provider`, `model` |

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to send traces to any OpenTelemetry collector. Each request is a span, with
one span inside it for every provider that was tried. If your app sends a `traceparent` header, they become
part of its trace. Provider spans follow the
[GenAI conventions](https://github.com/open-telemetry/semantic-conventions-genai).

[`deploy/alerts.yml`](deploy/alerts.yml) has alerts for a budget that is 80% used, a provider that stays down,
and requests that fail even after failover.

## Environment

| Variable | Default | Description |
|---|---|---|
| `ADMIN_KEY` | Made up at start | Protects the dashboard and admin API. Required when `NODE_ENV` is `production` |
| `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | | Provider keys |
| `OLLAMA_URL` | `http://localhost:11434` | Address of Ollama |
| `CUSTOM_BASE_URL`, `CUSTOM_API_KEY`, `CUSTOM_MODEL` | | Your own endpoint |
| `DATABASE_URL` | Built-in database | PostgreSQL server |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | Address of the gateway |
| `METRICS_HOST`, `METRICS_PORT` | `127.0.0.1`, `9464` | Address of the metrics |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | | Where to send traces |
| `GATEWAY_CONFIG` | `gateway.yaml` | Another config file |

## Project structure

```
gateway.yaml          Providers, models and prices
src/
  server.ts           Starts everything in Node
  gateway.ts          Puts the parts together, also used by the tests and the demo
  proxy.ts            One request from start to end, including streams
  failover.ts         Tries providers in order
  health.ts           Rests providers that keep failing
  limits.ts           Budgets and rate limits
  admin.ts, store.ts  Teams, keys and the request log
  providers/          OpenAI format, Anthropic translation, streaming
  db/                 PostgreSQL, PGlite and migrations
  telemetry*.ts       Metrics and traces
web/                  Dashboard in plain HTML, CSS and JavaScript
demo/                 Simulated providers for the live demo
deploy/               Prometheus, alerts and Grafana
test/                 Tests
docs/
  architecture.md     Why it works the way it does
  simulate.md         Ways to test failover and limits
```

## Tests

```bash
npm test
```

The tests run the gateway against a real PostgreSQL engine and fake providers: failover on each kind of
error, broken streams, budgets under parallel requests, and rate limits. Others start the real server and use
it with the official OpenAI client. They need no API keys. GitHub Actions also runs them against a PostgreSQL
server and starts the whole Docker stack.

## Limits

- Each gateway process learns for itself which providers are down, and counts `max_concurrency` for itself.
- Costs are reserved from an estimate. If a prompt has more tokens than estimated, or a request without
  `max_tokens` gets a very long reply, the real cost is billed and a team can end up slightly over its budget.
- When a provider does not report usage, tokens are estimated from the length of the text.
- Requests of one team are admitted one after the other, which takes a few milliseconds each.
- There is one admin key, without separate admin accounts.

## License

[MIT](LICENSE)
