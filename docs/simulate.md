# Testing failover and limits

You do not have to wait for an outage to see what the gateway does. These are the ways to cause one, from
the simplest to the most realistic.

## In the browser

Open the [live app](https://ai-failover-152-70-79-92.sslip.io), ask a question, then switch the provider off that
answered and ask again. It only affects you.

You can also pick up the yellow plug and connect it to a provider. Your next question goes there first, and if you
switched that provider off, the plug moves on by itself. An app does the same with the header `x-gateway-first`.

On your own gateway, open Providers in the dashboard, choose a team, and set what a provider does for it: be down,
be rate limited, or be too slow. Set it back to "Works" when you are done.

## Break a provider

Add a provider that cannot work as the first target of a model in `gateway.yaml`:

```yaml
providers:
  broken:
    type: custom
    base_url: http://localhost:1/v1

models:
  fast:
    targets:
      - { provider: broken, model: none }
      - { provider: ollama, model: "qwen3.5:4b" }
```

Restart the gateway and send a request. The headers show what happened:

```bash
curl -i localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "fast", "messages": [{"role": "user", "content": "Hello"}]}'
```

```
x-gateway-provider: ollama
x-gateway-attempts: broken:unreachable, ollama:200
```

After three requests, `broken` is rested, and the header says `broken:circuit_open`.

## Hit a rate limit

Give a team a limit of 5 requests per minute in the dashboard, then send 8 at once:

```bash
for i in $(seq 8); do
  curl -s -o /dev/null -w "%{http_code}\n" localhost:3000/v1/chat/completions \
    -H "Authorization: Bearer $GATEWAY_KEY" \
    -H "Content-Type: application/json" \
    -d '{"model": "fast", "max_tokens": 20, "messages": [{"role": "user", "content": "Hi"}]}' &
done; wait
```

Five answers are `200` and three are `429`.

## Move traffic when a provider is busy

Set `max_concurrency: 2` on the first provider and send several requests at once, as above. Two of them stay
there, and the others show `at_capacity` in `x-gateway-attempts`.

## Load test with k6

[k6](https://k6.io) shows how the gateway behaves over time. Use a cheap or local model, since these are
real requests.

```js
// k6 run -e KEY=gw_... load-test.js
import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  stages: [
    { duration: '30s', target: 5 },
    { duration: '30s', target: 15 },
    { duration: '30s', target: 0 },
  ],
};

export default function () {
  const res = http.post(
    'http://localhost:3000/v1/chat/completions',
    JSON.stringify({ model: 'fast', max_tokens: 20, messages: [{ role: 'user', content: 'Hi' }] }),
    { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${__ENV.KEY}` } },
  );
  check(res, { answered: (r) => r.status === 200, limited: (r) => r.status === 429 });
  sleep(1);
}
```

With the Docker stack running, watch it in Grafana at [localhost:3030](http://localhost:3030).

## In tests

[`test/helpers.ts`](../test/helpers.ts) starts a gateway with providers that you write as functions, so a
test can return any error, stay silent, or cut a stream in the middle.
