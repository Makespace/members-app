import * as O from 'fp-ts/Option';
import {parseTimestampForLocale} from '../../src/sync-worker/google/util';
import {misreadTimestamps} from '../../src/sync-worker/quiz-date-dry-run';

const london = 'Europe/London';

describe('reading a timestamp in the sheet’s own locale', () => {
  it.each([
    // The case that was reported: 5 November, read today as 11 May.
    ['5/11/2025 14:00:00', 'en_GB', '2025-11-05T14:00:00.000Z'],
    ['05/11/2025 14:00:00', 'en_GB', '2025-11-05T14:00:00.000Z'],
    ['4/11/2026 9:05:07', 'en_GB', '2026-11-04T09:05:07.000Z'],
    ['25/3/2026 14:00:00', 'en_GB', '2026-03-25T14:00:00.000Z'],
    ['11/5/2025 14:00:00', 'en_US', '2025-11-05T14:00:00.000Z'],
    ['3/26/2025 22:47:01', 'en_US', '2025-03-26T22:47:01.000Z'],
  ])('%s in %s is %s', (text, locale, expected) => {
    expect(parseTimestampForLocale(text, london, locale)).toStrictEqual(
      O.some(new Date(expected))
    );
  });

  it('will not guess for a locale it does not know', () => {
    expect(parseTimestampForLocale('5/11/2025 14:00:00', london, 'fr_FR')).toBe(
      O.none
    );
    expect(parseTimestampForLocale('5/11/2025 14:00:00', london, '')).toBe(
      O.none
    );
    expect(
      parseTimestampForLocale('5/11/2025 14:00:00', london, 'constructor')
    ).toBe(O.none);
  });

  it('rejects a date the wrong way round for the locale', () => {
    expect(parseTimestampForLocale('3/26/2025 22:47:01', london, 'en_GB')).toBe(
      O.none
    );
  });
});

describe('the quiz date dry run', () => {
  const metadata = {
    name: 'Form responses 1',
    rowCount: 4,
    mappedColumns: {
      timestamp: 0,
      score: 1,
      email: O.none,
      memberNumber: O.some(2),
    },
  };
  const sheet = (timestamps: string[]) => ({
    sheets: [
      {
        data: [
          {
            rowData: timestamps.map(ts => ({
              values: [
                {formattedValue: ts},
                {formattedValue: '5 / 5'},
                {formattedValue: '123'},
              ],
            })),
          },
        ],
      },
    ] as [
      {
        data: {rowData: {values: {formattedValue: string}[]}[]}[];
      },
    ],
  });

  it('lists only the rows whose recorded date is wrong, by sheet row', () => {
    const misread = misreadTimestamps(
      metadata,
      london,
      'en_GB',
      sheet([
        '05/11/2025 14:00:00', // read right today
        '5/11/2025 14:00:00', // recorded as 11 May
        '25/3/2026 14:00:00', // read right today
      ]),
      2
    );

    expect(misread).toStrictEqual([
      {
        rowIndex: 3,
        text: '5/11/2025 14:00:00',
        recordedAs: O.some(new Date('2025-05-11T13:00:00.000Z')),
        shouldBe: new Date('2025-11-05T14:00:00.000Z'),
      },
    ]);
  });

  it('checks nothing when the locale is unknown', () => {
    expect(
      misreadTimestamps(
        metadata,
        london,
        '',
        sheet(['5/11/2025 14:00:00']),
        2
      )
    ).toStrictEqual([]);
  });
});
