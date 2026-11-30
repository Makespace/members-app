import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as A from 'fp-ts/Array';
import * as RA from 'fp-ts/ReadonlyArray';
import {Logger} from 'pino';
import {
  GoogleHelpers,
  GoogleSpreadsheetDataForSheet,
} from './google/pull_sheet_data';
import {
  extractGoogleSheetMetadata,
  GoogleSheetMetadata,
  MAX_COLUMN_INDEX,
} from './google/extract-metadata';
import {SheetDataTable} from './google/sheet-data-table';
import {getChunkIndexes} from '../util';
import {pipe} from 'fp-ts/lib/function';
import {
  extractEmail,
  extractMemberNumber,
  extractScore,
  extractTimestamp,
} from './google/util';
import {formatValidationErrors} from 'io-ts-reporters';
import {SyncWorkerDependencies} from './dependencies';
import {
  logQuizDateDryRun,
  MisreadTimestamp,
  misreadTimestamps,
  safely,
} from './quiz-date-dry-run';

// Rows per Sheets API call. Google's quota meters requests, not rows, and we
// re-read whole sheets every cycle (tail-reading broke on mid-sheet inserts -
// see issue #208) - so big batches are what keeps us inside the quota. The
// payload stays small: only the mapped columns' formattedValues are fetched.
const ROW_BATCH_SIZE = 1000;
const FORM_RESPONSES_SHEET_REGEX = /^Form Responses [0-9]*/i;

export type SyncTrainingSheetDependencies = Pick<
  SyncWorkerDependencies,
  | 'logger'
  | 'getTrainingSheetsToSync'
  | 'storeSync'
  | 'lastSync'
  | 'updateTrainingSheetCache'
>;

export const columnBoundsRequired = (
  sheet: GoogleSheetMetadata
): [number, number] => {
  const colIndexes = Object.values(sheet.mappedColumns)
    .filter(col => typeof col === 'number' || O.isSome(col))
    .map(col => (typeof col === 'number' ? col : col.value));
  return [Math.min(...colIndexes), Math.max(...colIndexes)];
};

const shouldPullFromSheet = (
  sheetId: string,
  sheet: {
    properties: {
      title: string;
    };
  }
): boolean =>
  // This specific sheet (woodworking handtools) breaks all the other conventions and puts its raw data in a sheet called Summary.
  (sheetId === '1CD_Va0th0dJmOSCjVGVCimrzkN7gKGjmMhifv7S9hY0' &&
    sheet.properties.title === 'Summary') ||
  FORM_RESPONSES_SHEET_REGEX.test(sheet.properties.title);

const extractFromRow =
  (
    logger: Logger,
    metadata: GoogleSheetMetadata,
    trainingSheetId: string,
    timezone: string
  ) =>
  (
    row:
      | {
          values: {formattedValue: string}[] | undefined;
        }
      | Record<string, never>,
    rowIndex: number
  ): O.Option<SheetDataTable['rows'][0]> => {
    if (!row.values) {
      return O.none;
    }
    const email = O.isSome(metadata.mappedColumns.email)
      ? pipe(
          row.values,
          RA.lookup(metadata.mappedColumns.email.value),
          O.map(entry => entry.formattedValue),
          O.map(extractEmail),
          O.flatten
        )
      : O.none;
    const memberNumber = O.isSome(metadata.mappedColumns.memberNumber)
      ? pipe(
          row.values,
          RA.lookup(metadata.mappedColumns.memberNumber.value),
          O.map(entry => entry.formattedValue),
          O.map(extractMemberNumber),
          O.flatten
        )
      : O.none;
    const score = pipe(
      row.values,
      RA.lookup(metadata.mappedColumns.score),
      O.map(entry => entry.formattedValue),
      O.map(extractScore),
      O.flatten
    );
    const timestampEpochMS = pipe(
      RA.lookup(metadata.mappedColumns.timestamp)(row.values),
      O.map(entry => entry.formattedValue),
      O.getOrElse<string | null>(() => null),
      extractTimestamp(timezone).decode
    );

    if (O.isNone(email) && O.isNone(memberNumber)) {
      // Note that some quizes only require the member number.
      logger.warn(
        'Failed to extract email or member number from row, skipping quiz result'
      );
      logger.trace('Skipped quiz row: %O', row);
      return O.none;
    }
    if (O.isNone(score)) {
      logger.warn('Failed to extract score from row, skipped row');
      logger.trace('Skipped quiz row: %o', row);
      return O.none;
    }
    if (E.isLeft(timestampEpochMS)) {
      logger.warn(
        'Failed to extract timestamp from row, skipped row, reason: %s',
        formatValidationErrors(timestampEpochMS.left)
      );
      return O.none;
    }
    return O.some({
      sheet_id: trainingSheetId,
      sheet_name: metadata.name,
      row_index: rowIndex,
      response_submitted: timestampEpochMS.right,
      member_number_provided: O.isSome(memberNumber)
        ? memberNumber.value
        : null,
      email_provided: O.isSome(email) ? email.value : null,
      score: score.value.score,
      max_score: score.value.maxScore,
      percentage: score.value.percentage,
      cached_at: new Date(),
    });
  };

export const extractGoogleSheetData = (
  logger: Logger,
  trainingSheetId: string,
  metadata: GoogleSheetMetadata,
  timezone: string,
  spreadsheet: GoogleSpreadsheetDataForSheet,
  startRow: number
): ReadonlyArray<SheetDataTable['rows'][0]> =>
  pipe(
    spreadsheet.sheets[0].data,
    A.lookup(0),
    O.flatMap(sheetData => O.fromNullable(sheetData.rowData)),
    O.map(data => {
      return pipe(
        data,
        RA.filterMapWithIndex((i, row) =>
          extractFromRow(
            logger,
            metadata,
            trainingSheetId,
            timezone
          )(row, i + startRow)
        )
      );
    }),
    O.getOrElse<ReadonlyArray<SheetDataTable['rows'][0]>>(() => [])
  );

const pullTrainingSheetRows = async (
  log: Logger,
  google: GoogleHelpers,
  trainingSheetId: string,
  sheet: GoogleSheetMetadata,
  timezone: string,
  initialRowStart: number,
  // For the quiz date dry run; filled in as the rows are read.
  dryRun: {locale: string; rowsRead: number; misread: MisreadTimestamp[]}
): Promise<ReadonlyArray<SheetDataTable['rows'][0]>> => {
  log.info('Pulling training sheet rows starting at row %s', initialRowStart);
  const resultantRows: SheetDataTable['rows'][0][] = [];

  for (const [rowStart, rowEnd] of getChunkIndexes(
    initialRowStart,
    sheet.rowCount,
    ROW_BATCH_SIZE
  )) {
    log.debug('Pulling data for sheet rows %s to %s', rowStart, rowEnd);

    const [minCol, maxCol] = columnBoundsRequired(sheet);

    const data = await google.pullGoogleSheetData(
      log,
      trainingSheetId,
      sheet.name,
      rowStart,
      rowEnd,
      minCol,
      maxCol
    );
    log.info('Pulled data from google, extracting...');
    safely(log, () => {
      dryRun.rowsRead += data.sheets[0].data[0]?.rowData?.length ?? 0;
      dryRun.misread.push(
        ...misreadTimestamps(sheet, timezone, dryRun.locale, data, rowStart)
      );
    });
    resultantRows.push(
      ...extractGoogleSheetData(
        log,
        trainingSheetId,
        sheet,
        timezone,
        data,
        rowStart
      )
    );
  }
  return resultantRows;
};

const syncTrainingSheet = async (
  log: Logger,
  deps: SyncTrainingSheetDependencies,
  google: GoogleHelpers,
  trainingSheetId: string
): Promise<void> => {
  // Even if the attempt fails we store the attempt so we don't retry too quickly.
  const storeSyncResult = await deps.storeSync(trainingSheetId, new Date())();
  if (E.isLeft(storeSyncResult)) {
    log.warn(`Failed to record sync time - ${storeSyncResult.left}`);
    return;
  }

  log.info('Syncing training sheet, getting meta data...');
  const initialMeta = await google.pullGoogleSheetDataMetadata(
    log,
    trainingSheetId
  );
  log.info('Got meta data for sheet, scanning sheets within sheet...');

  const sheets: GoogleSheetMetadata[] = [];
  for (const sheet of initialMeta.sheets) {
    if (!shouldPullFromSheet(trainingSheetId, sheet)) {
      log.warn(
        "Skipping sheet '%s' as doesn't match expected for form responses",
        sheet.properties.title
      );
      continue;
    }

    const firstRowData = await google.pullGoogleSheetData(
      log,
      trainingSheetId,
      sheet.properties.title,
      1,
      1,
      0,
      MAX_COLUMN_INDEX
    );

    const meta = extractGoogleSheetMetadata(log, sheet, firstRowData);
    if (O.isNone(meta)) {
      continue;
    }

    log.info(
      'Got metadata for sheet: %s: %o',
      sheet.properties.title,
      meta.value
    );
    sheets.push(meta.value);
  }

  // We now go through all the sheets within the spreadsheet to build up all the rows.
  // These then get atomically stored into the google sheet cache which can be used by the frontend.
  const rows: SheetDataTable['rows'][0][] = [];
  for (const sheet of sheets) {
    const sheetLog = log.child({sheet_name: sheet.name});
    const dryRun = {
      locale: initialMeta.properties.locale,
      rowsRead: 0,
      misread: [] as MisreadTimestamp[],
    };
    const sheetRows = await pullTrainingSheetRows(
      sheetLog,
      google,
      trainingSheetId,
      sheet,
      initialMeta.properties.timeZone,

      // 1-indexed and first row is headers.
      // We used to keep track of the last row that had been scanned and only scan later rows but this
      // broke down as google forms sometimes inserts rows into the middle of the document.
      // https://github.com/Makespace/members-app/issues/208
      2,
      dryRun
    );
    safely(sheetLog, () =>
      logQuizDateDryRun(
        sheetLog,
        dryRun.locale,
        dryRun.rowsRead,
        dryRun.misread
      )
    );
    rows.push(...sheetRows);
  }

  log.info(
    'Finished pulling training sheet, pulled %s new rows. Updating cache...',
    rows.length
  );
  await deps.updateTrainingSheetCache(trainingSheetId, rows);
  log.info('Finished processing training sheet');
};

export const syncEquipmentTrainingSheets = async (
  deps: SyncTrainingSheetDependencies,
  google: GoogleHelpers,
  syncIntervalMs: number
): Promise<void> => {
  const sheetsToSync = await deps.getTrainingSheetsToSync()();
  if (E.isLeft(sheetsToSync)) {
    deps.logger.error(`Failed to get sheets to sync: '${sheetsToSync.left}'`);
    return;
  }

  for (const [equipmentId, trainingSheetId] of sheetsToSync.right.entries()) {
    const lastSync = await deps.lastSync(trainingSheetId)();
    if (
      E.isRight(lastSync) &&
      O.isSome(lastSync.right) &&
      Date.now() - lastSync.right.value.getTime() < syncIntervalMs
    ) {
      deps.logger.debug(
        'Skipping sync of %s for equipment %s as last sync was recent: %s',
        equipmentId,
        trainingSheetId,
        lastSync.right.value.toISOString()
      );
      continue;
    }

    try {
      await syncTrainingSheet(
        deps.logger.child({equipmentId, trainingSheetId}),
        deps,
        google,
        trainingSheetId
      );
    } catch (err) {
      deps.logger.error(err, 'Failed to sync training sheet %s for equipment %s', trainingSheetId, equipmentId);
    }
  }
};
