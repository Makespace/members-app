import * as E from 'fp-ts/Either';
import * as O from 'fp-ts/Option';
import * as t from 'io-ts';
import * as tt from 'io-ts-types';
import {pipe} from 'fp-ts/lib/function';
import {StatusCodes} from 'http-status-codes';
import {formatValidationErrors} from 'io-ts-reporters';
import {SharedReadModel} from '../../read-models/shared-state';
import {Actor, User} from '../../types';
import {liftActorOrUser} from '../../read-models/lift-actor-or-user';
import {
  canDecide,
  canMarkInvoiceSent,
  isBought,
  needsInvoiceSent,
} from '../../purchasing/permissions';
import {PositivePenceFromPoundsString} from '../../types/money';
import {
  PurchaseRequest,
  PurchasingArea,
} from '../../read-models/shared-state/return-types';
import {
  failureWithStatus,
  FailureWithStatus,
} from '../../types/failure-with-status';

export const requestPath = (id: tt.UUID) => `/purchase-requests/view/${id}`;

// Where a bought purchase's receipt or invoice is sent on: uploaded, or
// marked as sent by hand or email.
export const receiptPagePath = (id: tt.UUID) =>
  `/purchase-requests/send-receipt?request=${id}`;

// Where an approve or decline form sends the browser once saved: back to
// the request.
export const decisionAction = (
  verb:
    | 'approve'
    | 'decline'
    | 'mark-bought'
    | 'mark-invoice-sent'
    | 'upload-receipt'
    | 'correct-cost',
  id: tt.UUID,
  // Somewhere else to go once saved, e.g. on to the receipt step.
  then: (id: tt.UUID) => string = requestPath
) => `/purchase-requests/${verb}?next=${encodeURIComponent(then(id))}`;

const notFound = () =>
  failureWithStatus('No such purchase request', StatusCodes.NOT_FOUND)();

// A request can be approved or declined once, while it awaits approval.
export const requestAwaitingDecision = (
  rm: SharedReadModel,
  id: tt.UUID
): E.Either<FailureWithStatus, PurchaseRequest> =>
  pipe(
    rm.purchasing.getRequest(id),
    E.fromOption(notFound),
    E.filterOrElse(
      request => request.status === 'awaiting-approval',
      request =>
        failureWithStatus(
          `This purchase request has already been ${request.status}.`,
          StatusCodes.BAD_REQUEST
        )()
    )
  );

export type DecisionViewModel = {
  request: PurchaseRequest;
  purchasingArea: O.Option<PurchasingArea>;
};

// Who can approve or decline the request with this id; see
// src/purchasing/permissions.ts.
export const canDecideById = (rm: SharedReadModel, actor: Actor, id: tt.UUID) =>
  pipe(
    rm.purchasing.getRequest(id),
    O.exists(request => canDecide(rm, actor, request))
  );

// For forms reached as /purchase-requests/<verb>?request=<id>: the request,
// if it's at the stage the form is for and they may act on it.
const fromParams =
  (
    find: (
      rm: SharedReadModel,
      id: tt.UUID
    ) => E.Either<FailureWithStatus, PurchaseRequest>,
    allowed: (
      rm: SharedReadModel,
      actor: Actor,
      request: PurchaseRequest
    ) => boolean = canDecide
  ) =>
  (
    rm: SharedReadModel,
    input: unknown,
    user: User
  ): E.Either<FailureWithStatus, DecisionViewModel> =>
  pipe(
    input,
    t.type({request: tt.UUID}).decode,
    E.mapLeft(errors =>
      failureWithStatus(
        'Parameters submitted to the form were invalid',
        StatusCodes.BAD_REQUEST
      )(formatValidationErrors(errors))
    ),
    E.chain(({request}) => find(rm, request)),
    E.filterOrElse(
      request => allowed(rm, liftActorOrUser(user), request),
      () =>
        failureWithStatus(
          'You are not authorized to perform this action',
          StatusCodes.FORBIDDEN
        )()
    ),
    E.map(request => ({
      request,
      purchasingArea: rm.purchasing.get(request.purchasingAreaId, new Date()),
    }))
  );

// Approve and decline; mark as bought. Whoever can do one can do the other
// (see src/purchasing/permissions.ts).
export const decisionFromParams = fromParams((rm, id) =>
  requestAwaitingDecision(rm, id)
);
export const purchaseFromParams = fromParams((rm, id) =>
  requestAwaitingPurchase(rm, id)
);
// For the receipt page: any bought purchase, as more receipts can be
// uploaded after it's been sent.
export const receiptFromParams = fromParams(
  (rm, id) => requestBought(rm, id),
  canMarkInvoiceSent
);

// For correcting what a paid purchase cost: whoever could mark it paid.
export const paidFromParams = fromParams((rm, id) => requestPaid(rm, id));

// A paid purchase, after approval or directly, whose cost can be corrected.
export const requestPaid = (
  rm: SharedReadModel,
  id: tt.UUID
): E.Either<FailureWithStatus, PurchaseRequest> =>
  pipe(
    rm.purchasing.getRequest(id),
    E.fromOption(notFound),
    E.filterOrElse(isBought, () =>
      failureWithStatus(
        'The amount paid can only be corrected once the purchase has been paid for.',
        StatusCodes.BAD_REQUEST
      )()
    )
  );

// A purchase that has been bought, after approval or directly.
export const requestBought = (
  rm: SharedReadModel,
  id: tt.UUID
): E.Either<FailureWithStatus, PurchaseRequest> =>
  pipe(
    rm.purchasing.getRequest(id),
    E.fromOption(notFound),
    E.filterOrElse(isBought, () =>
      failureWithStatus(
        'A receipt or invoice can only be sent once the purchase has been bought.',
        StatusCodes.BAD_REQUEST
      )()
    )
  );

// A bought purchase whose invoice hasn't been passed on yet.
export const requestAwaitingInvoice = (
  rm: SharedReadModel,
  id: tt.UUID
): E.Either<FailureWithStatus, PurchaseRequest> =>
  pipe(
    rm.purchasing.getRequest(id),
    E.fromOption(notFound),
    E.filterOrElse(needsInvoiceSent, () =>
      failureWithStatus(
        "Only a bought purchase whose receipt or invoice hasn't been sent yet can be marked as sent.",
        StatusCodes.BAD_REQUEST
      )()
    )
  );

// What it really cost, if given and different from what was asked; null
// means the requested amount stands.
export const actualCostFrom = (
  given: string | undefined,
  request: PurchaseRequest
): E.Either<FailureWithStatus, number | null> => {
  if (given === undefined || given.trim() === '') {
    return E.right(null);
  }
  return pipe(
    PositivePenceFromPoundsString.decode(given),
    E.bimap(
      () =>
        failureWithStatus(
          'Please give what it cost in pounds, e.g. 42.50.',
          StatusCodes.BAD_REQUEST
        )(),
      pence => (pence === request.totalPence ? null : pence)
    )
  );
};

// A request that has been approved and is waiting to be bought.
export const requestAwaitingPurchase = (
  rm: SharedReadModel,
  id: tt.UUID
): E.Either<FailureWithStatus, PurchaseRequest> =>
  pipe(
    rm.purchasing.getRequest(id),
    E.fromOption(notFound),
    E.filterOrElse(
      request => request.status === 'approved',
      () =>
        failureWithStatus(
          'Only an approved purchase request that has not been paid for yet can be marked as paid.',
          StatusCodes.BAD_REQUEST
        )()
    )
  );
