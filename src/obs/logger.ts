import { pino } from 'pino';
import { trace } from '@opentelemetry/api';

/** Logs go to stderr as JSON so stdout stays clean for command output (and --json). */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'warn',
  base: { service: 'supabase-rollback' },
  redact: ['dbUrl', 'url', 'password'],
  mixin() {
    const ctx = trace.getActiveSpan()?.spanContext();
    return ctx ? { trace_id: ctx.traceId, span_id: ctx.spanId } : {};
  },
}, pino.destination(2));
