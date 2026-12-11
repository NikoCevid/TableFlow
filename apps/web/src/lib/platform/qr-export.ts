import { QR_EXPORT_OMISSIONS, type QrExportOmission } from '@tableflow/shared';

/** Numbers of the tables left out of the ZIP, by reason. */
export type QrOmitted = Partial<Record<QrExportOmission, readonly string[]>>;

/** Reads the answer's header; anything unexpected is "nothing known", never a failed download. */
export function readOmitted(header: string | null): QrOmitted {
  if (header === null) return {};
  try {
    const value = JSON.parse(decodeURIComponent(header)) as Record<string, unknown>;
    const omitted: QrOmitted = {};
    for (const reason of QR_EXPORT_OMISSIONS) {
      const numbers = value[reason];
      if (Array.isArray(numbers) && numbers.length > 0) omitted[reason] = numbers.map(String);
    }
    return omitted;
  } catch {
    return {};
  }
}
