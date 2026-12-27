import { metrics, trace, type Attributes } from '@opentelemetry/api';

/**
 * Instruments for the whole gateway. They use only the OpenTelemetry API, so they cost nothing
 * until telemetry-node.ts installs an SDK, and they also load in a browser.
 */
export const tracer = trace.getTracer('ai-failover');

export function createMetrics() {
  const meter = metrics.getMeter('ai-failover');
  // Units are part of the names, as Prometheus wants them
  const buckets = (boundaries: number[]) => ({ advice: { explicitBucketBoundaries: boundaries } });
  return {
    requests: meter.createCounter('gateway.requests', { description: 'Requests by team, model and outcome' }),
    duration: meter.createHistogram('gateway.request.duration.seconds', {
      description: 'Time until the reply was complete',
      ...buckets([0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 40, 80]),
    }),
    firstToken: meter.createHistogram('gateway.time_to_first_token.seconds', {
      description: 'Time until the first piece of a streamed reply',
      ...buckets([0.05, 0.1, 0.2, 0.4, 0.8, 1.5, 3, 6, 12]),
    }),
    attempts: meter.createCounter('gateway.provider.attempts', { description: 'Calls to providers by result' }),
    failovers: meter.createCounter('gateway.failovers', { description: 'Requests answered by a provider other than the first' }),
    tokens: meter.createCounter('gateway.tokens', { description: 'Tokens by team, model and direction' }),
    cost: meter.createCounter('gateway.cost.usd', { description: 'Money spent' }),
    /** Reads a value each time metrics are collected. */
    observe(name: string, description: string, read: () => Iterable<[number, Attributes]> | Promise<Iterable<[number, Attributes]>>) {
      meter.createObservableGauge(name, { description }).addCallback(async (result) => {
        for (const [value, attributes] of await read()) result.observe(value, attributes);
      });
    },
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
