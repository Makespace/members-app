import * as t from 'io-ts';
import * as tt from 'io-ts-types';
import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as TE from 'fp-ts/TaskEither';
import {pipe} from 'fp-ts/lib/function';
import {StatusCodes} from 'http-status-codes';
import {constructEvent} from '../../types';
import {failureWithStatus} from '../../types/failure-with-status';
import {Command} from '../command';
import {canMarkBought} from '../../purchasing/permissions';
import {actualCostFrom, requestPaid} from './decide-helpers';

const codec = t.strict({
  id: tt.UUID,
  // What it really cost, in pounds.
  actualCost: t.union([t.string, t.undefined]),
});

type CorrectCost = t.TypeOf<typeof codec>;

// Correcting what a paid purchase cost, e.g. after a typo when marking it
// paid. The budget then counts the corrected amount.
const process: Command<CorrectCost>['process'] = input =>
  pipe(
    requestPaid(input.rm, input.command.id),
    E.filterOrElse(
      () => (input.command.actualCost ?? '').trim() !== '',
      () =>
        failureWithStatus(
          'Please give what it cost in pounds, e.g. 42.50.',
          StatusCodes.BAD_REQUEST
        )()
    ),
    E.bindTo('request'),
    E.bind('actualCostPence', ({request}) =>
      actualCostFrom(input.command.actualCost, request)
    ),
    TE.fromEither,
    TE.map(({request, actualCostPence}) =>
      // Nothing to record if it's what it already says.
      actualCostPence === O.toNullable(request.actualCostPence)
        ? O.none
        : O.some(
            constructEvent('PurchaseRequestCostCorrected')({
              id: request.id,
              actualCostPence,
              actor: input.command.actor,
            })
          )
    )
  );

export const correctCost: Command<CorrectCost> = {
  process,
  decode: codec.decode,
  // Whoever could mark it paid; see src/purchasing/permissions.ts.
  isAuthorized: ({actor, rm, input}) =>
    pipe(
      rm.purchasing.getRequest(input.id),
      O.exists(request => canMarkBought(rm, actor, request))
    ),
};
