import * as O from 'fp-ts/Option';
import * as TE from 'fp-ts/TaskEither';
import {pipe} from 'fp-ts/lib/function';
import {Form} from '../../types/form';
import {
  html,
  safe,
  sanitizeString,
  toLoggedInContentWithBackLink,
} from '../../types/html';
import {formatPence} from '../../types/money';
import {
  decisionAction,
  DecisionViewModel,
  paidFromParams,
  requestPath,
} from './decide-helpers';

const renderForm = (viewModel: DecisionViewModel) => {
  const {request} = viewModel;
  const paid = O.getOrElse(() => request.totalPence)(request.actualCostPence);
  return pipe(
    html`
      <div class="stack-large">
        <h1>Correct the amount paid</h1>
        <p>
          <b>${sanitizeString(request.summary)}</b>: recorded as paid for
          ${sanitizeString(formatPence(paid))}. If that's wrong, put what it
          really cost. The budget will count the corrected amount.
        </p>
        <form
          action="${safe(decisionAction('correct-cost', request.id))}"
          method="post"
        >
          <label for="actualCost">What did it cost?</label>
          <div class="purchase-money purchase-money--narrow">
            <span>£</span
            ><input
              type="text"
              inputmode="decimal"
              name="actualCost"
              id="actualCost"
              pattern="[0-9]+([.][0-9]{1,2})?"
              title="An amount in pounds, e.g. 42.50"
              value="${sanitizeString((paid / 100).toFixed(2))}"
              required
            />
          </div>
          <input type="hidden" name="id" value="${request.id}" />
          <button type="submit">Save the corrected amount</button>
        </form>
      </div>
    `,
    toLoggedInContentWithBackLink(safe('Correct the amount paid'), {
      href: requestPath(request.id),
      label: request.summary,
    })
  );
};

export const correctCostForm: Form<DecisionViewModel> = {
  renderForm,
  constructForm:
    input =>
    ({readModel, user}) =>
      TE.fromEither(paidFromParams(readModel, input, user)),
  // Checked against the request itself, in paidFromParams.
  formIsAuthorized: null,
};
