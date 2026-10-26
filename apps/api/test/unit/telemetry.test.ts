import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { describe, expect, it, vi } from 'vitest';
import { SCRUBBED_HTTP_ATTRIBUTES, scrubbing, startTelemetry } from '../../src/telemetry.ts';

/**
 * Tracing (phase 13, A-174): off without an endpoint, never over clear text
 * outside development, and spans lose addresses, URLs and user agents before
 * they are exported. The exporting path itself is verified against a collector
 * on the packaged service (docs/TESTING.md).
 */
describe('telemetry', () => {
  it('does nothing without OTEL_EXPORTER_OTLP_ENDPOINT', () => {
    expect(startTelemetry({ APP_ENV: 'production' })).toBe(false);
    expect(startTelemetry({ APP_ENV: 'production', OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBe(false);
  });

  it('refuses a clear-text endpoint outside development and test', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      for (const APP_ENV of ['staging', 'production', undefined]) {
        expect(
          startTelemetry({ APP_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' }),
        ).toBe(false);
      }
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('must be https'));
      // The message never echoes the endpoint (it may carry credentials).
      expect(stderr.mock.calls.flat().join('')).not.toContain('collector');
    } finally {
      stderr.mockRestore();
    }
  });

  it('scrubs URLs, client addresses and user agents from every span', () => {
    const attributes: Record<string, unknown> = Object.fromEntries(
      SCRUBBED_HTTP_ATTRIBUTES.map((name) => [name, 'SECRET']),
    );
    attributes['http.request.method'] = 'POST';
    attributes['http.route'] = '/api/v1/guest/orders';
    attributes['http.response.status_code'] = 201;
    scrubbing.onEnd({ attributes } as unknown as ReadableSpan);
    expect(attributes).toEqual({
      'http.request.method': 'POST',
      'http.route': '/api/v1/guest/orders',
      'http.response.status_code': 201,
    });
  });
});
