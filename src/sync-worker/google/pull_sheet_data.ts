import {Logger} from 'pino';
import * as t from 'io-ts';
import * as tt from 'io-ts-types';
import * as E from 'fp-ts/Either';

import {pipe} from 'fp-ts/lib/function';
import {sheets} from '@googleapis/sheets';
import {GoogleAuth} from 'google-auth-library';
import {columnIndexToLetter} from './extract-metadata';
import {formatValidationErrors} from 'io-ts-reporters';
import {DateTime} from 'luxon';
import {withGoogleRateLimitRetry} from './google-rate-limit-retry';

const DEFAULT_TIMEZONE = 'Europe/London';

// Not all the google form sheets are actually in Europe/London.
// Issue first noticed because CI is in a different zone (UTC) than local test machine (BST).
export const GoogleTimezone = tt.withValidate(t.string, (input, context) =>
  pipe(
    t.string.validate(input, context),
    E.chain(timezoneRaw =>
      DateTime.local().setZone(timezoneRaw).isValid
        ? E.right(timezoneRaw)
        : E.left([])
    ),
    E.orElse(() => t.success(DEFAULT_TIMEZONE))
  )
);

export const GoogleSpreadsheetInitialMetadata = t.strict({
  properties: t.strict({
    timeZone: GoogleTimezone,
    // Which way round the sheet writes dates, e.g. en_GB or en_US.
    locale: tt.withFallback(t.string, ''),
  }),
  sheets: t.array(
    t.strict({
      properties: t.strict({
        title: t.string,
        gridProperties: t.strict({
          rowCount: t.number,
        }),
      }),
    })
  ),
});
export type GoogleSpreadsheetInitialMetadata = t.TypeOf<
  typeof GoogleSpreadsheetInitialMetadata
>;

// Contains only a single sheet. Structure is a little verbose to match the part of the
// google api it is taken from.
export const GoogleSpreadsheetDataForSheet = t.strict({
  sheets: tt.nonEmptyArray(
    // Array always has length = 1 because this is data for a single sheet.
    t.strict({
      data: t.array(
        t.strict({
          rowData: t.union([
            t.array(
              t.union([
                t.strict({
                  values: t.array(
                    t.strict({
                      formattedValue: tt.withFallback(t.string, ''),
                    })
                  ),
                }),
                t.strict({}),
              ])
            ),
            t.undefined,
            t.null,
          ]),
        })
      ),
    })
  ),
});
export type GoogleSpreadsheetDataForSheet = t.TypeOf<
  typeof GoogleSpreadsheetDataForSheet
>;

export const pullGoogleSheetDataMetadata =
  (auth: GoogleAuth) =>
  async (
    logger: Logger,
    trainingSheetId: string
  ): Promise<GoogleSpreadsheetInitialMetadata> => {
    const metadata = await withGoogleRateLimitRetry(
      logger,
      `getting spreadsheet metadata for ${trainingSheetId}`,
      () =>
        sheets({
          version: 'v4',
          auth,
          fetchImplementation: fetch,
        }).spreadsheets.get({
          spreadsheetId: trainingSheetId,
          includeGridData: false, // Only the metadata.
          fields: 'sheets(properties),properties(timeZone,locale)', // Only the metadata about the sheets.
        })
    );
    const decodedData = GoogleSpreadsheetInitialMetadata.decode(metadata.data);
    if (E.isLeft(decodedData)) {
      throw new Error(`Failed to get google spreadsheet metadata from API response: ${formatValidationErrors(decodedData.left).join(',')}`);
    }
    return decodedData.right;
  };

export const pullGoogleSheetData =
  (auth: GoogleAuth) =>
  async (
    logger: Logger,
    trainingSheetId: string,
    sheetName: string,
    rowStart: number, // 1 indexed.
    rowEnd: number, // Inclusive
    columnStartIndex: number, // 0 indexed, converted to a letter.
    columnEndIndex: number
  ): Promise<GoogleSpreadsheetDataForSheet> => {
    const ranges = [
      `${sheetName}!${columnIndexToLetter(columnStartIndex)}${rowStart}:${columnIndexToLetter(columnEndIndex)}${rowEnd}`,
    ];
    const fields = 'sheets(data(rowData(values(formattedValue))))';
    logger.info(
      'Querying sheet %s for fields %s range %s',
      trainingSheetId,
      fields,
      ranges
    );
    const raw = await withGoogleRateLimitRetry(
      logger,
      `getting spreadsheet ${trainingSheetId} range ${ranges.join(', ')}`,
      () =>
        sheets({
          version: 'v4',
          auth,
          fetchImplementation: fetch,
        }).spreadsheets.get({
          spreadsheetId: trainingSheetId,
          fields,
          ranges,
        })
    );
    const decodedData = GoogleSpreadsheetDataForSheet.decode(raw.data);
    if (E.isLeft(decodedData)) {
      throw Error(formatValidationErrors(decodedData.left).join(','))
    }
    return decodedData.right;
  };

export interface GoogleHelpers {
  pullGoogleSheetData: ReturnType<typeof pullGoogleSheetData>;
  pullGoogleSheetDataMetadata: ReturnType<typeof pullGoogleSheetDataMetadata>;
}
