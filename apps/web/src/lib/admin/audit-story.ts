import { isImportantAuditAction } from '@tableflow/shared';
import type { I18nText, Locale } from '@tableflow/types';
import { localized } from '../guest/text.ts';

/**
 * The owner's audit log in words (A-223, 5). An entry becomes one sentence
 * ("Cijena proizvoda „Espresso” promijenjena je s 1,50 € na 1,70 €") and, when
 * opened, its changes ("Cijena: 1,50 € → 1,70 €"). Never JSON, never an id:
 * names come from the entry's own snapshot (`subject`, written when it
 * happened), so a deleted product still reads by its name. A guest's note is
 * never in an entry (only how many), and a staff member's free text is never
 * shown here either: a cancellation reads by its reason's code.
 *
 * Pure: the page passes the translator of `admin.audit.story` and formatMoney
 * (through displayMoney), which this module uses for every amount.
 */
export interface StoryEntry {
  readonly action: string;
  readonly before: unknown;
  readonly after: unknown;
  /** The member an entry about a member is about, by their name now. */
  readonly target?: { readonly name: string } | null;
}

export interface StoryTools {
  readonly t: (key: string, values?: Record<string, string | number>) => string;
  readonly has: (key: string) => boolean;
  readonly money: (amount: number) => string;
  /** A calendar day (`YYYY-MM-DD`) as the language writes it. */
  readonly day: (day: string) => string;
  readonly locale: Locale;
  /** "Proizvodi: promijenjena cijena", or the action itself (useAuditText's label). */
  readonly label: (action: string) => string;
}

export interface StoryChange {
  readonly label: string;
  /** "—" when there was nothing before (or nothing after). */
  readonly before: string;
  readonly after: string;
}

export interface Story {
  readonly sentence: string;
  readonly important: boolean;
  readonly changes: readonly StoryChange[];
}

type Json = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const asObject = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

const isI18n = (value: unknown): value is I18nText =>
  value !== null && typeof value === 'object' && typeof (value as { hr?: unknown }).hr === 'string';

/** Fields that are bookkeeping, never shown: ids, prefixes, the snapshot itself. */
const HIDDEN = new Set([
  'subject',
  'table_id',
  'order_id',
  'qr_code_id',
  'element_id',
  'invitation_id',
  'owner_invitation_id',
  'issuer_member_id',
  'caused_by',
  'token_prefix',
  'catalog_item_ids',
  'business_date',
  'batch',
  'in_draft',
  'in_new_tables_zone',
  'published_number',
  'groupId',
  'categoryId',
  'modifierGroupIds',
  'imageId',
  'image_id',
  'reason',
]);

/** Money in minor units. */
const MONEY = new Set(['priceGross', 'basePriceGross', 'priceDeltaGross', 'total_gross']);

/** Calendar days. */
const DAYS = new Set(['basePriceDate', 'basePriceReferenceDate']);

/** Which word a value takes, per field. */
const WORDS: Readonly<Record<string, string>> = {
  available: 'available',
  orderingEnabled: 'ordering',
  locationCheck: 'onOff',
  active: 'onOff',
  awaitingFloorPlan: 'yesNo',
  account_locked: 'yesNo',
};

export function auditStory(entry: StoryEntry, tools: StoryTools): Story {
  const before = asObject(entry.before);
  const after = asObject(entry.after);
  const subject = { ...asObject(before.subject), ...asObject(after.subject) };
  return {
    sentence: sentence(entry, before, after, subject, tools),
    important: isImportantAuditAction(entry.action),
    changes: changes(entry.action, before, after, tools),
  };
}

/** "Stol 3", or "Stol 3 · Terasa"; "stol" when the entry is older than its snapshot. */
function tableText(subject: Json, tools: StoryTools): string {
  const table = asObject(subject.table);
  const number = typeof table.number === 'string' ? table.number : null;
  if (number === null) return tools.t('someTable');
  const label = tools.t('table', { number });
  const name = typeof table.name === 'string' ? table.name.trim() : '';
  return name === '' || name === label ? label : `${label} · ${name}`;
}

/** A product's (or a category's, a group's) name, from the snapshot or the entry itself. */
function nameText(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '' && !UUID.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sentence(
  entry: StoryEntry,
  before: Json,
  after: Json,
  subject: Json,
  tools: StoryTools,
): string {
  const { t, locale } = tools;
  const name = (value: unknown) => (isI18n(value) ? localized(value, locale) : value);
  const thing = nameText(name(subject.name), name(after.name), name(before.name));
  const named = (key: string, values: Record<string, string | number> = {}) =>
    thing === null ? t(`${key}.unnamed`, values) : t(`${key}.named`, { ...values, name: thing });
  const table = tableText(subject, tools);
  const order = typeof subject.order === 'number' ? subject.order : null;
  const member = entry.target?.name ?? t('someMember');
  const money = (value: unknown) => (typeof value === 'number' ? tools.money(value) : '—');
  const day = (value: unknown) => (typeof value === 'string' ? tools.day(value) : '—');
  const count = (value: unknown) => (typeof value === 'number' ? value : 0);

  switch (entry.action) {
    case 'product.price_changed':
      return named('productPrice', {
        from: money(before.priceGross),
        to: money(after.priceGross),
      });
    case 'modifier.price_changed':
      return named('modifierPrice', {
        from: money(before.priceDeltaGross),
        to: money(after.priceDeltaGross),
      });
    case 'product.base_price_changed': {
      // "(na 10. 9. 2026.)": the day the price is of, as the guest reads it (A-225).
      const values = {
        from: money(before.basePriceGross),
        to: money(after.basePriceGross),
        fromDate: day(before.basePriceDate),
        date: day(after.basePriceDate),
      };
      if (typeof after.basePriceGross !== 'number') return named('basePriceRemoved', values);
      if (typeof before.basePriceGross !== 'number') return named('basePriceSet', values);
      return named(
        before.basePriceGross === after.basePriceGross ? 'basePriceDate' : 'basePriceChanged',
        values,
      );
    }
    case 'venue.base_price_date_changed':
      return t('basePriceReferenceDate', {
        from: day(before.basePriceReferenceDate),
        to: day(after.basePriceReferenceDate),
      });
    case 'product.availability_changed':
      return named(after.available === false ? 'soldOut' : 'backOnOffer');
    case 'order.cancelled': {
      const refused = before.status === 'PENDING';
      const code = typeof after.reason_code === 'string' ? after.reason_code : null;
      const reason = code !== null && tools.has(`reasons.${code}`) ? t(`reasons.${code}`) : null;
      const key = `${refused ? 'orderRefused' : 'orderCancelled'}.${order === null ? 'unnumbered' : 'numbered'}`;
      const text = t(key, { order: order ?? 0, table });
      return reason === null ? text : t('withReason', { text, reason });
    }
    case 'venue.ordering_changed':
      return t(after.orderingEnabled === false ? 'venuePaused' : 'venueResumed');
    case 'table.ordering_changed':
      return t(after.orderingEnabled === false ? 'tablePaused' : 'tableResumed', { table });
    case 'order.notes_redacted':
      return order === null
        ? t('notesRedacted.unnumbered', { count: count(after.notes) })
        : t('notesRedacted.numbered', { order, table, count: count(after.notes) });
    case 'member.role_changed':
      return t('memberRoles', {
        member,
        from: roles(before.roles, tools),
        to: roles(after.roles, tools),
      });
    case 'member.removed':
    case 'member.disabled':
    case 'member.enabled':
    case 'member.login_link_issued':
    case 'invitation.accepted':
      return t(`member.${entry.action.slice(entry.action.indexOf('.') + 1)}`, { member });
    case 'invitation.created':
    case 'invitation.revoked':
    case 'invitation.reissued':
      return t(`invitation.${entry.action.slice(entry.action.indexOf('.') + 1)}`, {
        roles: roles(after.roles ?? before.roles, tools),
      });
    case 'order.created':
      // The order's number is the entry's own; its table is the snapshot.
      return t('orderSent', { order: count(after.number), table, total: money(after.total_gross) });
    case 'table.finished': {
      const delivered = Array.isArray(after.delivered) ? after.delivered.length : 0;
      return t('tableFinished', { table, count: delivered });
    }
    case 'table.location_pass':
      return t('locationPass', { table });
    case 'table.created':
      return t('tableCreated', {
        table: typeof after.number === 'string' ? t('table', { number: after.number }) : table,
      });
    case 'table.deleted':
      return t('tableDeleted', {
        table: typeof before.number === 'string' ? t('table', { number: before.number }) : table,
      });
    case 'table.updated':
      return t('tableUpdated', { table });
    case 'guest_session.ended':
      return after.reason === 'table_finished'
        ? t('sessionFinished', { table })
        : after.reason === 'nobody_at_table'
          ? t('sessionNobody', { table })
          : t('sessionEnded');
    case 'qr.created':
    case 'qr.rotated':
    case 'qr.revoked':
      return t(`qr.${entry.action.slice(3)}`, { table });
    case 'qr.exported':
      return t('qrExported', { count: count(after.tables) });
    case 'product.created':
    case 'product.updated':
    case 'product.deleted':
    case 'category.created':
    case 'category.updated':
    case 'category.deleted':
    case 'modifier_group.created':
    case 'modifier_group.updated':
    case 'modifier_group.deleted':
    case 'modifier.created':
    case 'modifier.updated':
    case 'modifier.deleted':
    case 'floor_plan.created':
    case 'floor_plan.updated':
    case 'floor_plan.deleted':
    case 'floor_plan.published':
    case 'floor_plan.unlocked':
    case 'floor_plan.draft_discarded':
      return named(camel(entry.action));
    case 'floor_plan.table_placed':
    case 'floor_plan.table_removed':
      return t(camel(entry.action), {
        table:
          typeof after.published_number === 'string'
            ? t('table', { number: after.published_number })
            : table,
      });
    case 'media.uploaded':
    case 'media.rejected':
    case 'media.deleted':
    case 'media.upload_expired':
    case 'venue.created':
    case 'venue.updated':
    case 'venue.legal_updated':
    case 'invitation.accept_rejected_platform_admin':
      return t(camel(entry.action));
    case 'menu.copied':
      return t('menuCopied', { count: count(after.products) });
    case 'menu.catalog_imported':
      return t('catalogImported', { count: count(after.products) });
    default:
      // A kind this page does not know yet: its name, never its contents.
      return t('unknown', { action: tools.label(entry.action) });
  }
}

/** "product.price_changed" → "productPriceChanged" (a message key). */
function camel(action: string): string {
  return action.replace(/[._]([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function roles(value: unknown, tools: StoryTools): string {
  if (!Array.isArray(value) || value.length === 0) return '—';
  return value
    .map((role) =>
      typeof role === 'string' && tools.has(`roles.${role}`) ? tools.t(`roles.${role}`) : '',
    )
    .filter((text) => text !== '')
    .join(', ');
}

/** "Cijena: 1,50 € → 1,70 €", one line per field the entry changed. */
function changes(action: string, before: Json, after: Json, tools: StoryTools): StoryChange[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => !HIDDEN.has(key),
  );
  const lines: StoryChange[] = [];
  for (const key of keys) {
    // Order and session states read as words of their own.
    const field = key === 'status' ? `status.${action.slice(0, action.indexOf('.'))}` : key;
    const label = tools.has(`fields.${key}`) ? tools.t(`fields.${key}`) : tools.t('fields.other');
    const was = key in before ? value(field, key, before[key], tools) : null;
    const now = key in after ? value(field, key, after[key], tools) : null;
    if (was === null && now === null) continue;
    if (was === now) continue;
    lines.push({ label, before: was ?? '—', after: now ?? '—' });
  }
  // The guest's notes that were removed: how many, never what they said.
  if (action === 'order.notes_redacted' && typeof after.notes === 'number') {
    return [{ label: tools.t('fields.notes'), before: String(after.notes), after: '—' }];
  }
  return lines;
}

/** One value in words; null when it cannot be shown without an id or JSON. */
function value(field: string, key: string, raw: unknown, tools: StoryTools): string | null {
  const { t, has } = tools;
  if (raw === null || raw === undefined) return t('values.none');
  if (MONEY.has(key)) return typeof raw === 'number' ? tools.money(raw) : null;
  if (DAYS.has(key)) return typeof raw === 'string' ? tools.day(raw) : null;
  if (key === 'roles' || key === 'granted' || key === 'revoked') return roles(raw, tools);
  if (key === 'delivered' && Array.isArray(raw)) return String(raw.length);
  if (key === 'reason_code' && typeof raw === 'string') {
    return has(`reasons.${raw}`) ? t(`reasons.${raw}`) : null;
  }
  if (field.startsWith('status.') && typeof raw === 'string') {
    const word = `statuses.${field.slice('status.'.length)}.${raw}`;
    return has(word) ? t(word) : null;
  }
  if (typeof raw === 'boolean') {
    const words = WORDS[key] ?? 'yesNo';
    return t(`values.${words}.${String(raw)}`);
  }
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'string') return UUID.test(raw) ? null : raw;
  if (isI18n(raw)) return localized(raw, tools.locale);
  // Anything else (a list, an object) is not shown as data.
  return Array.isArray(raw) ? String(raw.length) : null;
}
