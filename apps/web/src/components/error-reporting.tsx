'use client';

import { useEffect } from 'react';
import { API_ORIGIN } from '../lib/api.ts';
import { MAX_REPORTS, clientErrorReport } from '../lib/client-errors.ts';

const reported = new Set<string>();

/** Sends an error of this page to our API, once each and a few at most (A-217). */
export function reportClientError(error: unknown): void {
  const report = clientErrorReport(error, window.location.pathname);
  if (report === undefined || reported.size >= MAX_REPORTS) return;
  const key = `${report.name}: ${report.message}`;
  if (reported.has(key)) return;
  reported.add(key);
  void fetch(`${API_ORIGIN}/api/v1/client-errors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
    // Nobody's session: the report must not say who it was.
    credentials: 'omit',
    keepalive: true,
  }).catch(() => undefined);
}

/** Listens for what nothing else caught. Renders nothing. */
export function ErrorReporting() {
  useEffect(() => {
    const onError = (event: ErrorEvent) => {
      reportClientError(event.error);
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      reportClientError(event.reason);
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);
  return null;
}
