import { formatMoney, money } from '@tableflow/shared';

/** Display only. An amount the client cannot format is shown raw rather than guessed. */
export function displayMoney(amount: number, currency: string): string {
  try {
    return formatMoney(money(amount, currency));
  } catch {
    return `${String(amount)} (${currency})`;
  }
}

export function displayTime(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('hr-HR', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat('hr-HR', { hour: '2-digit', minute: '2-digit' }).format(date);
  }
}

/** Date and time in the venue's zone, e.g. "25. 10. 2026. 01:05". */
export function displayDateTime(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  };
  try {
    return new Intl.DateTimeFormat('hr-HR', { ...options, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat('hr-HR', options).format(date);
  }
}
