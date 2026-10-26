import type { ErrorContext, ErrorReporter } from '@tableflow/shared/error-reporting';

/** Records what would be sent to the error tracker. */
export function recordingReporter() {
  const reports: { error: unknown; context: ErrorContext | undefined }[] = [];
  const reporter: ErrorReporter = {
    report: (error, context) => {
      reports.push({ error, context });
    },
    flush: () => Promise.resolve(),
  };
  return { reports, reporter };
}
