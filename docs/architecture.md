# Architecture

The gateway is one process in front of a PostgreSQL database. This page explains the choices that are not
obvious from the code.

## The life of a request

1. **Key.** The SHA-256 hash of the key is looked up, which gives the team.
2. **Estimate.** The input is counted as one token per four characters, or one per character for scripts other than Latin. The output is `max_tokens`, or
   `default_max_tokens` if the request has none. The cost is worked out for each target, and the highest one
   counts.
3. **Admission.** In one transaction, the team's row is locked, rate limits and budget are checked, and the
   estimated cost is stored as a reservation.
4. **Providers.** Targets are tried in order until one answers.
5. **Settlement.** The reservation is replaced by the real cost, and the request is written to the log.

Steps 3 and 5 are separate transactions, so no database connection is held while a model is writing.

## Why costs are reserved first

The real cost is only known after the reply. If the gateway only looked at what was already spent, twenty
parallel requests could all see the last dollar and spend it twenty times. Because each request reserves its
highest possible cost while it holds the lock, the next one already sees less budget.

This makes the limit strict: a request is refused if the estimate *might* not fit. Set `max_tokens` in your app to get
closer to the limit. Reservations expire after ten minutes, so a crashed gateway does not block money for
ever.

## Why 402 and not 429

OpenAI clients retry a `429` on their own. That is right for a rate limit, but a used up budget does not come
back in a few seconds. `402` is not retried, so the app gets the error at once.

## The module and the gateway

[`packages/ai-failover-kit`](../packages/ai-failover-kit) holds everything that is useful without a gateway: the kinds of
rate limits, their stores, the circuit breaker, trying targets in order, and the translation between providers. The
gateway adds what needs a service: teams, keys, budgets in the database, the log, metrics and pages.

The gateway imports the source of the module through `#kit` in [`package.json`](../package.json), so there is nothing to
build first, and both are always tested together.

## Rate limits

A counter that starts again every minute would allow a double burst: one at the end of a minute, one at the
start of the next. So the default keeps the counts of the current and the last minute, and counts the last one
for the share of it that is still less than 60 seconds ago. A team can choose another kind in its form, or with
`rate_type` in the admin API.

The counters are changed in the same transaction as the budget. A request that the budget refuses is therefore not
counted, and neither is one that only one of the two limits refuses. In the module, the same rules run as JavaScript in
memory and PostgreSQL, and as a Lua script in Redis. The tests send both the same random requests and compare every
answer.

Tokens are counted with the estimate first and corrected after the reply.

## Failover

The rule is: if another provider could give an answer, try it. A `401` from a provider is the clearest case.
It means that the gateway's own key is wrong, and the app can do nothing about it. A `400` means that the
request is wrong, so it goes straight back.

**Streams** count as answered only after their first chunk. Some providers accept a request with `200` and
then report an error inside the stream, and at that point the next one can still take over. After the first
chunk that is no longer possible, because the app would get the beginning of one reply and the end of
another.

**Resting** protects the app from waiting for the same timeout on every request. After three failures in a
row, a target is skipped for 30 seconds. Then exactly one request tests it, while the others keep using the
next target. A `429` with `Retry-After` rests the target for as long as the provider asks, up to five
minutes. This is kept per target, not per provider, since one model can be overloaded while others work.

**Concurrency.** The first version of this project switched to a second key when too many users were active.
`max_concurrency` is that idea for any provider: when a provider has this many requests running, new ones go
to the next target. It is useful for a local GPU that handles a few requests well and many badly.

## Formats

Everything inside the gateway uses the OpenAI format, because most providers already speak it. For these,
the body is passed on as it is, including fields the gateway does not know. Only the model name is replaced,
and usage reporting is turned on for streams.

Anthropic gets its own adapter in [`anthropic.ts`](../packages/ai-failover-kit/src/ai/anthropic.ts). To add a
provider with another format, write an adapter with the same three functions: `request`, `reply` and
`chunks`.

## The same code in three places

`createGateway()` in [`src/gateway.ts`](../src/gateway.ts) needs a database and a `fetch` function, and it
returns something that turns a `Request` into a `Response`. Nothing in it depends on Node. So it runs:

- on a server, with `pg` and the real `fetch`
- in the tests, with PGlite and a `fetch` that plays the providers, including broken ones
- in the browser demo, with PGlite inside the browser tab

## Visitors

With a `visitors` section in the config, anyone can open a workspace without signing up. It is a team like any other,
with a budget, limits and one key, so there is no second path through the code that could forget a check. It only
differs in three ways: it can change its own limits within the config, it is deleted after a day, and each question is
also counted for the address and for all visitors together.

Deleting the workspace does not give the questions back, because the count belongs to the address. The address itself
is not stored. The gateway keeps a hash of the network, the date and the admin key, so the same visitor has another code
the next day. IPv6 addresses count by their first 64 bits, since one connection usually has all addresses below that.

## Starting with one provider

A request can name the provider to ask first, with the header `x-gateway-first`. That provider moves to the front of the
list and the others keep their order, so failover, resting and limits work as always. Budgets need no change either:
the reservation already covers the most expensive provider of the model. A name that the model does not have is refused
with `unknown_provider`, because ignoring it would hide a typing mistake.

It is a header and not part of the body, so OpenAI clients can send it without a change to their types.

## Practice outages

Failover is hard to try, because nobody can switch off a provider. A team can tell the gateway to pretend that one is
down, rate limited or too slow. The error is raised where the call to the provider would start, so everything after it is
the normal path: retries, resting, metrics of the request, and the log.

It only affects this team. The gateway keeps a separate health record for teams that practise, so their pretended
failures never rest a provider for anybody else, and the metrics of the providers leave them out.

## The pages

The pages are React, bundled by esbuild into three files, with no request to another server. They get a function with the
shape of `fetch`. On a server it is `fetch`, and in the browser demo it is the gateway in the same tab, so both use the
same code. Signed in as a visitor, the dashboard reads `/team`, which only ever returns the team of the key. The owner's
pages read `/admin`.

## What is stored

The log has the model, the providers that were tried, tokens, cost and times. It never has prompts or
replies, so the database does not become a copy of everything your teams write. Rows are removed after
`request_log_days`. The daily totals stay.
