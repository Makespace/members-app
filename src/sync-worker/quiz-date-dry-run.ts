import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as A from 'fp-ts/Array';
import * as RA from 'fp-ts/ReadonlyArray';
import {pipe} from 'fp-ts/lib/function';
import {Logger} from 'pino';
import {GoogleSpreadsheetDataForSheet} from './google/pull_sheet_data';
import {GoogleSheetMetadata} from './google/extract-metadata';
import {
  extractTimestamp,
  knowsDateOrder,
  parseTimestampForLocale,
} from './google/util';

// A dry run for the quiz-date fix: nothing here is stored or changes what is
// recorded. extractTimestamp guesses which way round a date is written, and
// reads "5/11/2025" in a UK sheet as 11 May. This compares its reading of each
// row with a reading in the sheet's own locale, so the sync log says how many
// recorded quiz dates are wrong before anything is done about them.

export type MisreadTimestamp = {
  rowIndex: number;
  text: string;
  // None: the current parser could not read it, so the row was skipped.
  recordedAs: O.Option<Date>;
  shouldBe: Date;
};

export const misreadTimestamps = (
  metadata: GoogleSheetMetadata,
  timezone: string,
  locale: string,
  spreadsheet: GoogleSpreadsheetDataForSheet,
  startRow: number
): ReadonlyArray<MisreadTimestamp> =>
  pipe(
    spreadsheet.sheets[0].data,
    A.lookup(0),
    O.flatMap(sheetData => O.fromNullable(sheetData.rowData)),
    O.map(
      RA.filterMapWithIndex((i, row): O.Option<MisreadTimestamp> => {
        if (!('values' in row) || !row.values) {
          return O.none;
        }
        const text = pipe(
          row.values,
          RA.lookup(metadata.mappedColumns.timestamp),
          O.map(entry => entry.formattedValue),
          O.getOrElse(() => '')
        );
        return pipe(
          parseTimestampForLocale(text, timezone, locale),
          O.flatMap(shouldBe => {
            const recordedAs = O.fromEither(
              extractTimestamp(timezone).decode(text)
            );
            return O.isSome(recordedAs) &&
              recordedAs.value.getTime() === shouldBe.getTime()
              ? O.none
              : O.some({rowIndex: i + startRow, text, recordedAs, shouldBe});
          })
        );
      })
    ),
    O.getOrElse<ReadonlyArray<MisreadTimestamp>>(() => [])
  );

const EXAMPLES_LOGGED = 10;

// One line per sheet, every sync. Row numbers and timestamps only - no member
// details - so the log can be shared.
export const logQuizDateDryRun = (
  log: Logger,
  locale: string,
  rowsRead: number,
  misread: ReadonlyArray<MisreadTimestamp>
): void => {
  if (!knowsDateOrder(locale)) {
    log.warn(
      {quizDateDryRun: true, locale},
      "Quiz date dry run: can't tell which way round this sheet writes dates (locale '%s'), so its dates were not checked",
      locale
    );
    return;
  }
  const skipped = misread.filter(m => O.isNone(m.recordedAs)).length;
  log.info(
    {
      quizDateDryRun: true,
      locale,
      rowsRead,
      wrongDate: misread.length - skipped,
      skippedAsUnreadable: skipped,
      examples: misread.slice(0, EXAMPLES_LOGGED).map(m => ({
        row: m.rowIndex,
        text: m.text,
        recordedAs: pipe(
          m.recordedAs,
          O.match(
            () => 'not recorded',
            d => d.toISOString()
          )
        ),
        shouldBe: m.shouldBe.toISOString(),
      })),
    },
    'Quiz date dry run: %s of %s rows have the wrong date recorded, %s more were skipped as unreadable (locale %s)',
    misread.length - skipped,
    rowsRead,
    skipped,
    locale
  );
};

// The dry run must never fail a sync.
export const safely = (log: Logger, f: () => void): void => {
  try {
    f();
  } catch (err) {
    log.warn(E.toError(err), 'Quiz date dry run failed; the sync carried on');
  }
};
