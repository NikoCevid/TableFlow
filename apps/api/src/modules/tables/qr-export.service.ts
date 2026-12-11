import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  MAX_TABLES_PER_QR_EXPORT,
  MAX_TABLES_PER_VENUE,
  type QrExportOmission,
  isTestAddress,
  qrExportFileName,
  qrUrl,
} from '@tableflow/shared';
import type { QrExportInput } from '@tableflow/validation';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import {
  type VenueActor,
  actorAudit,
  assertActorStillPermitted,
} from '../../common/security/staff-access.ts';
import { sha256Hex } from '../../common/security/tokens.ts';
import { ENV, LOGGER, STORAGE_PROVIDER } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import type { StorageProvider } from '../../infra/storage/storage-provider.ts';
import { type ExportTable, buildQrExport } from './qr-export.ts';
import { readQrMatrix, readQrText } from './qr-matrix.ts';

export interface QrExportView {
  /** Where the codes lead (the public address of the web app). */
  readonly address: string;
  /** Whether that is a test: codes that would not work in a café. */
  readonly testAddress: boolean;
  /** Tables in use, in the order they are printed. */
  readonly tables: readonly {
    readonly id: string;
    readonly number: string;
    readonly name: string | null;
    readonly hasActiveQrCode: boolean;
  }[];
}

export interface QrExportFile {
  readonly body: Buffer;
  readonly filename: string;
  readonly omitted: Readonly<Partial<Record<QrExportOmission, string[]>>>;
}

interface ExportRow {
  readonly id: string;
  readonly number: string;
  readonly name: string | null;
  readonly qrCodes: readonly {
    readonly tokenHash: string;
    readonly imageStorageKey: string | null;
  }[];
}

/** A stored picture of a code is a few kilobytes; anything near this is not one. */
const MAX_IMAGE_BYTES = 1024 * 1024;

/**
 * The codes of a café's tables for a print shop (A-221). Made from the stored
 * pictures, because the tokens are stored nowhere. Every code is read back and
 * its token's hash compared with the database before it goes into the ZIP, so
 * what is printed for a table opens that table, at today's address. The token
 * lives in memory for that comparison only.
 */
@Injectable()
export class QrExportService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  private async tables(actor: VenueActor): Promise<{ venueName: string; rows: ExportRow[] }> {
    const { venue, rows } = await this.db.run(
      { venueId: actor.venueId, userId: actor.userId },
      async (tx) => ({
        venue: await tx.venue.findFirst({ where: { id: actor.venueId }, select: { name: true } }),
        rows: await tx.table.findMany({
          where: { venueId: actor.venueId, deletedAt: null, active: true },
          select: {
            id: true,
            number: true,
            name: true,
            qrCodes: {
              where: { status: 'ACTIVE' },
              select: { tokenHash: true, imageStorageKey: true },
            },
          },
          take: MAX_TABLES_PER_VENUE,
        }),
      }),
    );
    if (venue === null) throw new AppError('NOT_FOUND');
    // "2" before "10": the order in which they are stuck on the tables.
    rows.sort((a, b) => a.number.localeCompare(b.number, 'hr', { numeric: true }));
    return { venueName: venue.name, rows };
  }

  private get testAddress(): boolean {
    return isTestAddress(this.env.webOrigin, this.env.appEnv);
  }

  async view(actor: VenueActor): Promise<QrExportView> {
    const { rows } = await this.tables(actor);
    return {
      address: this.env.webOrigin,
      testAddress: this.testAddress,
      tables: rows.map(({ id, number, name, qrCodes }) => ({
        id,
        number,
        name,
        hasActiveQrCode: qrCodes.length > 0,
      })),
    };
  }

  private async codeOf(row: ExportRow, requestId: string): Promise<ExportTable['code']> {
    const code = row.qrCodes[0];
    if (code === undefined) return 'no_code';
    if (code.imageStorageKey === null) return 'no_image';
    let image: Buffer | undefined;
    try {
      image = (await this.storage.get(code.imageStorageKey, { maxBytes: MAX_IMAGE_BYTES }))?.body;
    } catch (error) {
      this.logger.warn({ err: error, request_id: requestId }, 'could not read a QR image');
    }
    const matrix = image === undefined ? undefined : await readQrMatrix(image);
    const text = matrix === undefined ? undefined : readQrText(matrix);
    if (matrix === undefined || text === undefined) return 'no_image';
    const token = text.slice(text.lastIndexOf('/') + 1);
    // Not this table's code at all: as good as no picture.
    if (sha256Hex(token) !== code.tokenHash) return 'no_image';
    return text === qrUrl(this.env.webOrigin, token) ? matrix : 'old_address';
  }

  async create(actor: VenueActor, input: QrExportInput, meta: RequestMeta): Promise<QrExportFile> {
    const { venueName, rows } = await this.tables(actor);
    let chosen = rows;
    if (input.tableIds !== undefined) {
      const wanted = new Set(input.tableIds);
      chosen = rows.filter((row) => wanted.has(row.id));
      // A table of another venue, deleted or out of use: the page is out of date.
      if (chosen.length !== wanted.size) throw new AppError('NOT_FOUND');
    }
    if (chosen.length > MAX_TABLES_PER_QR_EXPORT) {
      throw new AppError('VALIDATION_FAILED', {
        details: { reason: 'too_many_tables', limit: MAX_TABLES_PER_QR_EXPORT },
      });
    }

    const tables: ExportTable[] = [];
    const omitted: Partial<Record<QrExportOmission, string[]>> = {};
    // One after another: the pictures cost CPU, and other requests go in between.
    for (const row of chosen) {
      const code = await this.codeOf(row, meta.requestId);
      if (typeof code === 'string') (omitted[code] ??= []).push(row.number);
      tables.push({ number: row.number, name: row.name, code });
    }
    const exported = tables.filter(({ code }) => typeof code !== 'string').length;
    if (exported === 0) {
      throw new AppError('CONFLICT', { details: { reason: 'no_printable_codes', omitted } });
    }
    const body = await buildQrExport({
      venueName,
      address: this.env.webOrigin,
      testAddress: this.testAddress,
      tables,
    });

    // The entry stands before the file leaves. Numbers only: no token, no content.
    await this.db.run({ venueId: actor.venueId, userId: actor.userId }, async (tx) => {
      await assertActorStillPermitted(tx, actor, 'qr.manage');
      await this.audit.record(tx, {
        ...actorAudit(actor, meta),
        action: 'qr.exported',
        entityType: 'venue',
        entityId: actor.venueId,
        after: { tables: exported, omitted: tables.length - exported },
      });
    });
    return { body, filename: qrExportFileName(venueName), omitted };
  }
}
