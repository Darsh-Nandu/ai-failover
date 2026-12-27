import { metrics, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

export interface TelemetryOptions {
  serviceName: string;
  metricsHost: string;
  metricsPort: number;
  /** Traces are only sent when an OTLP endpoint is configured. */
  sendTraces: boolean;
}

/** Installs the SDK. Must run before createGateway(), which creates the instruments. */
export async function startTelemetry(options: TelemetryOptions): Promise<() => Promise<void>> {
  const resource = resourceFromAttributes({ 'service.name': options.serviceName });

  // Metrics get a port of their own, because they show what each team spends
  const prometheus = new PrometheusExporter({ host: options.metricsHost, port: options.metricsPort, preventServerStart: true });
  await prometheus.startServer();
  const meterProvider = new MeterProvider({ resource, readers: [prometheus] });
  metrics.setGlobalMeterProvider(meterProvider);

  let tracerProvider: TracerProvider | undefined;
  if (options.sendTraces) {
    // The exporter reads OTEL_EXPORTER_OTLP_ENDPOINT and its relatives itself
    tracerProvider = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })] });
    trace.setGlobalTracerProvider(tracerProvider);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  }

  return async () => {
    await Promise.allSettled([tracerProvider?.shutdown(), meterProvider.shutdown()]);
  };
}
