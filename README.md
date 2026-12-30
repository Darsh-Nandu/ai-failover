<img alt="AI Failover. One provider fails. The next one answers." src="docs/images/banner.svg" width="100%">

<div align="center">

<br>

<a href="https://github.com/Darsh-Nandu/ai-failover/actions/workflows/ci.yml"><img alt="Tests" src="https://img.shields.io/github/actions/workflow/status/Darsh-Nandu/ai-failover/ci.yml?branch=main&style=flat-square&label=tests"></a>
<img alt="Node.js 22.18+" src="https://img.shields.io/badge/Node.js_22.18+-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white">
<a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/License_MIT-1d5fc4?style=flat-square"></a>

<img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white">
<img alt="Hono" src="https://img.shields.io/badge/Hono-E36002?style=flat-square&logo=hono&logoColor=white">
<img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white">
<img alt="OpenTelemetry" src="https://img.shields.io/badge/OpenTelemetry-000000?style=flat-square&logo=opentelemetry&logoColor=white">
<img alt="Prometheus" src="https://img.shields.io/badge/Prometheus-E6522C?style=flat-square&logo=prometheus&logoColor=white">
<img alt="Grafana" src="https://img.shields.io/badge/Grafana-F46800?style=flat-square&logo=grafana&logoColor=white">
<img alt="Ollama" src="https://img.shields.io/badge/Ollama-000000?style=flat-square&logo=ollama&logoColor=white">
<img alt="Docker" src="https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white">

**[Live app](https://ai-failover-152-70-79-92.sslip.io)** &nbsp;|&nbsp; **[Browser demo](https://darsh-nandu.github.io/ai-failover/)** &nbsp;|&nbsp; **[Quick start](#quick-start)** &nbsp;|&nbsp; **[Use it as a module](#use-it-as-a-module)** &nbsp;|&nbsp; **[How it works](#how-it-works)** &nbsp;|&nbsp; **[Architecture](#architecture)** &nbsp;|&nbsp; **[Reference](#reference)**

</div>

## Overview

AI Failover is a gateway that every LLM call runs through. Your apps talk to one address in the OpenAI format, and
the gateway sends each request to OpenAI, Anthropic, Gemini, Groq, Ollama or a server of your own.

Calling a provider directly works until it has a bad day, or until one script spends the budget of the whole month.
The gateway takes care of both. When a provider is down, slow or rate limited, **the next one answers**. And each team
has **a budget that parallel requests cannot spend twice**.

**[Use the live app](https://ai-failover-152-70-79-92.sslip.io)** with real models, without signing up. Switch a provider off, ask a
question, and watch the next one answer. You also get a free key for your own code that works for 24 hours.

<a href="https://ai-failover-152-70-79-92.sslip.io"><img alt="The start page. Groq is switched off, so the yellow cable has moved on to Mistral, which answered the question" src="docs/images/start.png" width="100%"></a>

It also runs on your own computer or server, with one command and a built-in database. The
**[browser demo](https://darsh-nandu.github.io/ai-failover/)** shows what its owner sees: teams, budgets and a day of
traffic with an outage in it. There, the real gateway and a real PostgreSQL run inside the tab, with simulated providers.

Do you want this inside your own code, without a gateway? The rate limits and the failover are also
**[a module](#use-it-as-a-module)** that you can add to any JavaScript app.

### Features

| Feature | What it means |
|:--|:--|
| **One API** | Apps use any OpenAI client. Requests to Claude are translated on the way, and so are the replies. |
| **Automatic failover** | Rate limits, server errors, timeouts and lost connections move a request to the next provider. |
| **Choose who is first** | One header sends a request to the provider you want. The others still step in when it fails. |
| **Rest for broken providers** | One that keeps failing is skipped for a while, then tested with a single request. |
| **Team budgets** | Dollars per day, week or month. The cost is reserved before the call, not counted after it. |
| **Rate limits** | Requests and tokens per minute for each team. You choose how they are counted, out of five kinds. |
| **Any provider** | OpenAI, Anthropic, Gemini, Groq, Mistral, OpenRouter, Ollama, and every server that speaks the OpenAI API. |
| **Practice outages** | Let a provider pretend to be down, limited or slow for one team, and see what its app does. |
| **Free workspaces** | Let visitors try your gateway without an account, inside hard daily limits. Off by default. |
| **Keys in one place** | Apps get gateway keys that you can revoke. Provider keys never leave the gateway. |
| **Nothing hidden** | Prometheus metrics, OpenTelemetry traces, a Grafana dashboard, and a log with the cost of every request. |
| **Private log** | Prompts and replies are never stored. |

## From team to reply, step by step

<table>
<tr>
<td width="42%" valign="top"><h3>1. Create a team</h3><p>Give it a budget and choose when it starts again. Limits per minute and the list of models it may use are optional.</p></td>
<td width="58%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/step-team-dark.png"><img alt="The form for a new team, with a budget of 50 dollars per month" src="docs/images/step-team-light.png" width="480"></picture></td>
</tr>
<tr>
<td width="42%" valign="top"><h3>2. Give its app a key</h3><p>The key is shown once, and only a hash of it is stored. Give each app its own, so you can revoke one without touching the others.</p></td>
<td width="58%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/step-key-dark.png"><img alt="A new key, ready to copy" src="docs/images/step-key-light.png" width="480"></picture></td>
</tr>
<tr>
<td width="42%" valign="top"><h3>3. Let a provider fail</h3><p>Groq gives no answer, so the gateway asks Mistral. The app gets a normal reply and does not have to do anything. You can switch a provider off yourself to see it.</p></td>
<td width="58%"><img alt="The cable has moved from Groq, which is switched off, to Mistral, which answered" src="docs/images/step-failover.png" width="480"></td>
</tr>
<tr>
<td width="42%" valign="top"><h3>4. See where the money went</h3><p>See who answered, what it cost, and how many answers you would have lost in an outage. The log explains each request: which providers were tried, why they failed and how long each one took.</p></td>
<td width="58%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/step-log-dark.png"><img alt="A day of traffic. Groq was down for two hours, and Mistral answered in that time" src="docs/images/step-log-light.png" width="480"></picture></td>
</tr>
</table>

## Quick start

**1. Install [Node.js](https://nodejs.org) 22.18 or newer**, then get the gateway.

```bash
git clone https://github.com/Darsh-Nandu/ai-failover && cd ai-failover && npm install && cp env.example .env
```

**2. Choose a provider.** One is enough. With two, there is something to fail over to.

| Where it runs | Set up | Good to know |
|:--|:--|:--|
| Your computer | Install [Ollama](https://ollama.com/download), then run `ollama pull qwen3.5:4b` | Free and private. Slow without a graphics card. |
| Groq | Put a [free key](https://console.groq.com/keys) in `.env` as `GROQ_API_KEY` | Fast |
| OpenAI, Anthropic, Gemini | Put a key in `.env` | Larger models |
| Your own server | Set `CUSTOM_BASE_URL` in `.env` | vLLM, LM Studio and others |

**3. Start it**, then open the link that it prints.

```bash
npm start
```

It prints a link that signs you in to the dashboard. Set `ADMIN_KEY` in `.env` to keep the same key. Create a team
there, then a key for it.

### In your app

Change two lines. Everything else stays as it is.

```js
import OpenAI from 'openai';

const ai = new OpenAI({
  baseURL: 'http://localhost:3000/v1',
  apiKey: 'gw_...',
});

const reply = await ai.chat.completions.create({
  model: 'fast',
  messages: [{ role: 'user', content: 'Hello' }],
});
```

`fast` is a name from [`gateway.yaml`](gateway.yaml), where you decide which providers stand behind it.

## Use it as a module

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/limits-dark.png"><img alt="The same 16 requests sent to eight kinds of limits. The fixed window lets 10 through, the sliding window 5, and the leaky bucket makes some wait" src="docs/images/limits-light.png" width="100%"></picture>

[`ai-failover-kit`](packages/ai-failover-kit) is the part of this project that does the work, as a package without
dependencies. The gateway is built on it. Take the piece you need:

| You want | Use |
|:--|:--|
| To limit an API, a sign-in form or a job | `createLimiter`, with eight kinds of limits, and adapters for Express, Fastify, Hono and Next.js |
| A second choice when a service is down | `createFailover`, for any functions that do the same job |
| AI replies that do not depend on one provider | `createAI`, or `ai.fetch()` for code that already uses the OpenAI SDK |

```js
import { createLimiter, slidingWindow, quota } from 'ai-failover-kit';
import { rateLimit } from 'ai-failover-kit/express';

const limiter = createLimiter({
  rules: [slidingWindow({ limit: 100, per: '1m' }), quota({ limit: 10_000, per: 'month' })],
});

app.use(rateLimit({ limiter }));
```

```bash
npm install https://github.com/Darsh-Nandu/ai-failover/releases/download/v3.2.0/ai-failover-kit.tgz
```

The picture is from the start page, where you can send requests to all eight kinds and compare them. Counters live in
memory, Redis or PostgreSQL. The [guide](packages/ai-failover-kit/README.md) has the kinds of limits
compared, and an example for each framework.

To start a request with one of them, send the header `x-gateway-first: mistral`. If Mistral fails, the others still
answer in their usual order.

## How it works

A request passes three checks, then goes down the list of providers until one answers.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/request-dark.svg"><img alt="Your app, key, limits, budget, then provider 1. If it fails, provider 2, then provider 3. Then the real cost is billed. Failed checks end with 401, 429 or 402, and 503 means that every provider failed." src="docs/images/request-light.svg" width="100%"></picture>

### 1. Key and limits

The key says which team is asking. Its requests and tokens per minute are compared with its limits. Over
the limit, the app gets `429` and is told how long to wait.

### 2. Budget

The real cost is only known after the reply. So the gateway reserves the highest cost the request could have, and
replaces it with the real one afterwards.

```mermaid
sequenceDiagram
    participant A as App
    participant G as Gateway
    participant D as PostgreSQL
    participant P as Provider

    A->>G: POST /v1/chat/completions
    G->>D: Lock the team, add up spent + reserved
    alt It fits
        D-->>G: $12 of $50
        G->>D: Reserve $0.02
        G->>P: Request
        P-->>G: Reply
        G->>D: Replace the reservation with $0.004
        G-->>A: 200 + reply
    else The budget is used up
        D-->>G: $49.99 of $50
        G-->>A: 402 budget_exceeded
        Note over G,P: No provider is called
    end
```

### 3. Failover

```mermaid
sequenceDiagram
    participant A as App
    participant G as Gateway
    participant P as Anthropic
    participant F as Gemini

    A->>G: POST /v1/chat/completions (model: smart)
    G->>P: Request, translated for Anthropic
    P-->>G: 529 overloaded
    G->>F: Same request
    F-->>G: Reply
    G-->>A: 200 + reply (x-gateway-provider: gemini)
```

| The provider | The gateway |
|:--|:--|
| Answers `429`, `408` or `5xx` | Tries the next one |
| Cannot be reached, or takes longer than `timeout_ms` | Tries the next one |
| Answers `401`, `403` or `404` | Tries the next one, since the gateway's own key or model name is wrong |
| Answers another `4xx`, such as `400` | Returns the error, since every provider would refuse the request |
| Breaks off a stream before the first piece | Tries the next one |
| Breaks off a stream in the middle | Ends the stream with an error, since part of the reply was already sent |

### 4. Rest

Waiting for the same timeout on every request would make each one slow. So a provider that keeps failing is skipped for
30 seconds, or for as long as it asks.

```mermaid
stateDiagram-v2
    Ready --> Resting: 3 failures in a row, or 429 with Retry-After
    Resting --> Testing: Rest is over
    Testing --> Ready: One request works
    Testing --> Resting: It fails
```

## What you get

Every reply says who answered. These are the headers after a failover:

```
x-gateway-provider: gemini
x-gateway-model: gemini-3.8-flash
x-gateway-attempts: anthropic:529, gemini:200
x-ratelimit-remaining-requests: 19
x-request-id: 6f0c1c1e-5a0b-4a53-9f0e-0c8f3d1b7a42
```

This is from a test with two gateways on one PostgreSQL. A team had $0.10 and sent 160 requests at once, each of which
could cost $0.0011:

| Answered | Blocked with `402` | Spent | Still reserved |
|:--|:--|:--|:--|
| 90 | 70 | **$0.099** of $0.10 | $0 |

The gateway itself added about 7 ms to a request, on a laptop with the database on the same machine.

### What to keep in mind

| The gateway makes sure that | You should still |
|:--|:--|
| Requests are blocked when their estimated cost does not fit | Keep the prices in `gateway.yaml` up to date, since costs are worked out from them |
| Every request is billed at the price of the provider that answered | Set `max_tokens`. Without it, a very long reply can go slightly over the budget |
| Apps get the same format from every provider | Try your prompts with each model in a list, since they do not answer alike |
| A stream never mixes two providers | Handle a stream that ends with an error |

## Architecture

```mermaid
flowchart LR
    apps[Your apps<br>any OpenAI client] --> gateway
    admin[Dashboard] --> gateway
    subgraph gateway[Gateway]
        proxy[proxy.ts<br>one request] --> limits[limits.ts<br>budgets, rates]
        proxy --> failover[failover.ts<br>health.ts] --> adapters[ai-failover-kit<br>translation, breaker]
    end
    limits --> db[(PostgreSQL)]
    adapters --> cloud[OpenAI, Anthropic,<br>Gemini, Groq]
    adapters --> own[Ollama or<br>your own server]
    gateway --> watch[Prometheus, Grafana,<br>Jaeger]
```

| Part | Built with | What it does |
|:--|:--|:--|
| Gateway | TypeScript, Hono | Checks, routes, streams and bills |
| Database | PostgreSQL, PGlite | Teams, keys, usage and the log. PGlite is PostgreSQL inside the gateway, for when you have no server |
| Metrics | OpenTelemetry, Prometheus | Requests, costs, delays, failovers and budgets |
| Traces | OpenTelemetry | One span per request, and one inside it for each provider that was tried |
| Pages | React, esbuild | The start page with the live board, and the dashboard with teams, traffic, provider health and the log |
| Browser demo | PGlite | The same gateway and pages in one browser tab |

### Design decisions

- **Costs are reserved first.** If only past spending counted, twenty parallel requests could all see the last dollar
  and spend it twenty times.
- **A used up budget is `402`, not `429`.** OpenAI clients retry a `429` on their own, and a budget does not come back in
  a few seconds.
- **A stream counts as answered after its first piece.** Some providers accept a request and then fail. Until something
  has been sent to the app, the next one can still take over.
- **A provider's `401` is not the app's problem.** It means that the gateway's own key is wrong, so the next provider is
  tried.
- **The gateway needs only a database and `fetch`.** So the same code runs on a server, in the tests and in the browser.

[docs/architecture.md](docs/architecture.md) goes further into each one, and [docs/simulate.md](docs/simulate.md) shows
how to cause failures and reach limits on purpose.

### Privacy and security

- **What is stored:** model, providers, tokens, cost and times of each request. Never the prompt or the reply.
- **Gateway keys** are stored as SHA-256 hashes. **Provider keys** are read from the environment and never written to the
  database, the log or the config file.
- **The gateway** listens on your computer only, until you set `HOST`. To let others in, put a reverse proxy with HTTPS
  in front of it.
- **Metrics** have a port of their own, because they show what each team spends.
- **There is one admin key,** without separate admin accounts. After ten wrong keys, an address has to wait ten minutes.
- **Visitors** are counted by a code made from their network and the date. The address itself is not stored.

### Database

```mermaid
erDiagram
    teams ||--o{ api_keys : has
    teams ||--o{ requests : makes
    teams ||--o{ usage_days : "adds up to"
    teams ||--o{ reservations : holds
    teams ||--o{ rate_limits : "is counted in"
    teams {
        text name
        bigint budget_nano
        text budget_period
        int rpm
        int tpm
        text rate_type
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
    rate_limits {
        text key
        jsonb state
        double expires_at
    }
```

Money is stored in whole nano-dollars, so nothing is lost to rounding. Several gateways can share one database, and
budgets and rate limits then hold across all of them. Which providers are resting is not shared: each gateway finds
that out for itself.

### Project layout

```
gateway.yaml          providers, models and prices
packages/
  ai-failover-kit/    the module: rate limits, failover and the AI client
src/                  the gateway, built on the module
  server.ts           starts everything in Node
  gateway.ts          puts the parts together, also for the tests and the demo
  proxy.ts            one request from start to end, including streams
  failover.ts         tries the providers in order
  health.ts           rests the ones that keep failing, apart from practice outages
  limits.ts           budgets and rate limits
  admin.ts, store.ts  teams, keys and the request log
  workspace.ts        what a team sees of itself, and workspaces for visitors
  outages.ts          providers that pretend to fail
  db/                 PostgreSQL, PGlite and migrations
  telemetry*.ts       metrics and traces
web/                  the start page and the dashboard
demo/                 simulated providers and traffic for the browser demo
deploy/               the public site, Prometheus, alerts and Grafana
test/                 tests that need no network and no keys
docs/                 architecture, and ways to test failover
```

## Reference

### Providers and models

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

`${NAME}` is read from the environment. A provider whose key is not set is turned off, so the file can list them all.
Prices are dollars per million tokens, and a target without one is free. Restart the gateway after a change.

| Type | For | Address |
|:--|:--|:--|
| `openai`, `gemini`, `groq`, `mistral`, `openrouter` | These providers | Built in |
| `anthropic` | Claude, through the Messages API | Built in |
| `ollama` | Local models | `http://localhost:11434` |
| `custom` | Anything else that speaks the OpenAI API | `base_url` is required |

| Provider option | Default | What it is |
|:--|:--|:--|
| `base_url` | By type | Address of the API |
| `api_key` | | Sent the way the provider expects it |
| `headers` | | Extra headers for each request |
| `timeout_ms` | `60000` | Time for a full reply, or for the first piece of a stream |
| `idle_timeout_ms` | `30000` | Longest silence in the middle of a stream |
| `max_concurrency` | No limit | More requests than this at once go to the next target |

For Claude, text, images, tools, streaming and JSON schemas are translated. `temperature` and `top_p` are dropped, since
its API no longer accepts them. What it has no equivalent for, such as `n: 2`, a forced tool call or JSON without a
schema, goes to the next target.

### Environment

| Name | Default | What it is |
|:--|:--|:--|
| `ADMIN_KEY` | Made up at each start | For the dashboard and admin API. Required if `NODE_ENV` is `production`, with at least 16 characters |
| `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | | Provider keys |
| `OLLAMA_URL` | `http://localhost:11434` | Where Ollama runs |
| `CUSTOM_BASE_URL`, `CUSTOM_API_KEY`, `CUSTOM_MODEL` | | Your own server |
| `DATABASE_URL` | Built-in database in `data/` | A PostgreSQL server |
| `DATABASE_POOL` | `20` | Most connections to that server |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | Address of the gateway |
| `TRUST_PROXY` | `false` | Set it to `true` behind a web server that adds `X-Forwarded-For` |
| `LOG_REQUESTS` | `false` | Set it to `true` for one line of JSON per request, without what people wrote |
| `METRICS_HOST`, `METRICS_PORT` | `127.0.0.1`, `9464` | Address of the metrics |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | | Where to send traces |
| `GATEWAY_CONFIG` | `gateway.yaml` | Another config file |

Set them in the environment, or in a `.env` file like [env.example](env.example).

<details>
<summary><b>API for apps</b></summary>
<br>

Send the gateway key as `Authorization: Bearer gw_...`.

| Request | What it does |
|:--|:--|
| `POST /v1/chat/completions` | Chat, with or without `stream` |
| `POST /v1/embeddings` | Embeddings |
| `GET /v1/models` | Models this team may use |
| `GET /team`, `/team/models`, `/team/requests`, `/team/stats` | The team of this key: its budget, providers, log and traffic |
| `GET /health` | `200` when the database answers |

| Status | Code | What it means |
|:--|:--|:--|
| `401` | `invalid_api_key` | The key is wrong or revoked |
| `402` | `budget_exceeded` | The request does not fit the budget |
| `403` | `team_disabled` | The team is turned off |
| `404` | `model_not_found` | No such model, or not for this team |
| `429` | `requests_per_minute`, `tokens_per_minute` | Wait for `retry-after` seconds |
| `429` | `too_many_at_once` | A visitor has several requests running |
| `503` | `all_providers_failed` | Every provider failed. `attempts` lists why |
| `503` | `gateway_busy` | The gateway is at `max_parallel` |

Every reply has an `x-request-id`. The log and the dashboard show the same id.

</details>

<details>
<summary><b>API for admins</b></summary>
<br>

The dashboard uses this API. Send the admin key as `Authorization: Bearer ...`.

| Request | What it does |
|:--|:--|
| `GET /admin/teams` | Teams, with what they spent |
| `POST /admin/teams` | Create a team |
| `PATCH /admin/teams/{id}` | Change it. `{"outages": {"groq": "down"}}` starts a practice outage |
| `DELETE /admin/teams/{id}` | Delete it with its keys and its log |
| `GET /admin/teams/{id}/keys` | List its keys |
| `POST /admin/teams/{id}/keys` | Create a key. It is shown once |
| `DELETE /admin/keys/{id}` | Revoke a key |
| `GET /admin/requests?team=&outcome=&before=&limit=` | The request log |
| `GET /admin/stats?hours=24&team=` | Traffic over time, delays, and how each provider did |
| `GET /admin/usage?days=30` | Requests, tokens and cost per day, team, model and provider |
| `GET /admin/models` | Models, their targets, and whether each one works |

```bash
curl localhost:3000/admin/teams \
  -H "Authorization: Bearer $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Search", "budget_usd": 50, "budget_period": "month", "rpm": 60, "tpm": 100000}'
```

</details>

<details>
<summary><b>Metrics and traces</b></summary>
<br>

Prometheus metrics are at http://localhost:9464/metrics.

| Metric | Labels |
|:--|:--|
| `gateway_requests_total` | `team`, `model`, `outcome`, `reason` |
| `gateway_request_duration_seconds` | `team`, `model`, `provider`, `outcome` |
| `gateway_time_to_first_token_seconds` | `team`, `model`, `provider` |
| `gateway_provider_attempts_total` | `provider`, `model`, `result` |
| `gateway_failovers_total` | `from`, `to`, `reason` |
| `gateway_tokens_total` | `team`, `model`, `provider`, `direction` |
| `gateway_cost_usd_total` | `team`, `model`, `provider` |
| `gateway_budget_used_usd`, `gateway_budget_limit_usd` | `team`, `period` |
| `gateway_target_up` | `provider`, `model` |

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to send traces to any OpenTelemetry collector. If your app sends a `traceparent`
header, the spans become part of its trace. Provider spans follow the
[GenAI conventions](https://github.com/open-telemetry/semantic-conventions-genai).

[`deploy/alerts.yml`](deploy/alerts.yml) has alerts for a budget that is 80% used, a provider that stays down, and
requests that fail even after failover.

</details>

<details>
<summary><b>Run it with Docker</b></summary>
<br>

This starts the gateway with PostgreSQL, Prometheus, Grafana and Jaeger. Set `ADMIN_KEY` and `POSTGRES_PASSWORD` in
`.env` first.

```bash
docker compose up --build
```

| Address | What it shows |
|:--|:--|
| http://localhost:3000 | Dashboard and API |
| http://localhost:3030 | Grafana, with its dashboard already set up |
| http://localhost:9090 | Prometheus and its alerts |
| http://localhost:16686 | Traces in Jaeger |

The ports are open on your own machine only. For Ollama on the host, start it with `OLLAMA_HOST=0.0.0.0`, so the
container can reach it.

</details>

<details>
<summary><b>Put it on a server</b></summary>
<br>

[`deploy/deploy.sh`](deploy/deploy.sh) is how the live app gets to its server. It builds the image, sends it over SSH,
saves the database and starts the new version. If that one does not answer, it goes back to the version before it.
[deploy/README.md](deploy/README.md) explains the settings, HTTPS and the limits for visitors.

```bash
SERVER=user@host ./deploy/deploy.sh
```

</details>

<details>
<summary><b>Common problems</b></summary>
<br>

| What you see | What to do |
|:--|:--|
| Provider "..." is off | Its key is not in `.env`. That is fine if you do not use it. |
| `ollama:unreachable` in the attempts | Start Ollama |
| `model_not_found` in the attempts | Check the model name in `gateway.yaml`. For Ollama, pull the model first. |
| `402` although there is budget left | The request *could* cost more than is left. Set a lower `max_tokens`. |
| `429` on a single request | It may use more tokens than the team has per minute. Set a lower `max_tokens`. |
| The admin key stopped working | Without `ADMIN_KEY` in `.env`, there is a new one at each start |
| Port 3000 or 9464 is in use | Set `PORT` or `METRICS_PORT` |

</details>

## Development

| To | Run |
|:--|:--|
| Start and restart on changes | `npm run dev` |
| Test and check types | `npm test` |
| Test against a PostgreSQL server, which is emptied | `TEST_DATABASE_URL=postgres://... node --test --test-concurrency=1 test/gateway.test.ts test/visitors.test.ts` |
| Build the browser demo into `dist/demo` | `npm run build:demo` |
| Build the module into its `dist` | `npm run build:kit` |
| Test the module with a Redis server too | `TEST_REDIS_URL=redis://... node --test packages/*/test/*.test.ts` |

The tests run the gateway against a real PostgreSQL engine and stand-in providers that fail in every way listed above.
They cover broken streams, budgets under parallel requests, rate limits and the translation for Anthropic. Others start
the real server and use it with the official OpenAI client. GitHub also runs them against a PostgreSQL server, and
starts the whole Docker stack.

## Version history

| Version | What it added |
|:--|:--|
| [1](https://github.com/Darsh-Nandu/ai-failover/tree/15b007f) | A router between two Groq keys that switches when traffic is high or the first key fails |
| [2](https://github.com/Darsh-Nandu/ai-failover/tree/d0610d1) | A gateway for many providers, with teams, budgets, rate limits, a database, metrics and traces |
| 3 | A live app with real models, free workspaces, practice outages, traffic statistics, and new pages |
| [3.1](https://github.com/Darsh-Nandu/ai-failover/tree/78c77bf) | A plug that you can pick up and connect to a provider, and a header that does the same for apps |
| 3.2 | A module for your own apps, `ai-failover-kit`, and a choice of five kinds of limits for each team |

## License

[MIT](LICENSE)
