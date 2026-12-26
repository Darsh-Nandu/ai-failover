# Architecture: How the fallback router works

## The core idea

Most API load balancers are complex — they track latency, error rates, and retry budgets. This one is intentionally simple: **it's a threshold check on one number**.

```
if (activeUsers >= threshold) {
  useKey2();
} else {
  useKey1();
}
```

That's it. The simplicity is the point. You don't need distributed systems infrastructure to implement Gemini-style graceful degradation.

---

## What counts as an "active user"?

The server counts sessions that sent a message in the last 30 seconds, and the demo adds the simulated users you set. Other ways to count:

| Method | Best for | Accuracy |
|---|---|---|
| Concurrent HTTP connections | Backend server | High |
| Active sessions with a heartbeat | Web app | Medium |
| Requests in last 60 seconds | Stateless API | Medium |
| Redis counter with TTL | Multi-instance | High |

The threshold number should match whichever unit you pick. If you count "requests in the last minute", a threshold of 10 means "more than 10 requests per minute triggers fallback."

---

## Request lifecycle

```
1. User sends message
        │
2. Load balancer reads: activeUsers = 8, threshold = 10
        │
3. 8 < 10 → isFallback = false → use Key 1
        │
4. API call to Groq with Key 1
        │
5. Response received
        │
6. UI shows the response
```

vs. when traffic is high:

```
1. User sends message
        │
2. Load balancer reads: activeUsers = 12, threshold = 10
        │
3. 12 >= 10 → isFallback = true → use Key 2
        │
4. API call to Groq with Key 2
        │
5. Response received
        │
6. UI shows the response with a "high demand" note
```

The only differences between paths 1 and 2: which key is used, and whether the note appears.

---

## Why two separate API keys?

A second key keeps the app answering when the first one is revoked, overloaded or returning errors. Groq applies [rate limits per organization](https://console.groq.com/docs/rate-limits), so two keys from the same organization share one limit. The fallback only helps with a rate limit if it draws on a different quota.

**Important:** Both keys should be on the same or equivalent models so the quality of the response doesn't degrade. If you use a smaller/faster model on Key 2, tell users: "Answered by our faster model during high demand."

---

## What this system does NOT handle

- **Key 2 is also overloaded** — there is no third key, so the server answers with `503`
- **Key rotation** — keys don't cycle back and forth; Key 1 is always primary
- **Several server processes** — sessions are counted in memory, so each process has its own count

---

## Fallback on errors

If Key 1 returns a `429` or a `5xx` error, the same message is sent again with Key 2, whatever the traffic. Other errors, such as a rejected key (`401`), are returned as they are. If Key 2 fails as well, the server answers with `503`.

This happens in `routeMessage` in [`static/router.js`](../static/router.js), which the server, the web page and the tests all use.
