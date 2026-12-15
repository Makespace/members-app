import {pipe} from 'fp-ts/lib/function';
import {html, HtmlSubstitution, safe, sanitizeString} from '../types/html';
import {isolatedPageTemplate} from './page-template';

// The reference is the request's id, which every log line about the request
// carries (see src/http/request-id.ts), so whoever reads the logs can find
// out exactly what went wrong without the page having to show it. It can
// come from the incoming x-request-id header, so it is escaped like any
// other input.
export const oopsPage = (message: HtmlSubstitution, reference?: string) =>
  pipe(
    html`
      <h1>Sorry, we have encountered a problem</h1>
      <p>${message}</p>
      <p>
        Please try again. If the problem persists please reach out in the google
        group${reference === undefined ? safe('.') : safe(', quoting the reference below.')}
      </p>
      ${reference === undefined
        ? safe('')
        : html`<p>Reference: <code>${sanitizeString(reference)}</code></p>`}
    `,
    isolatedPageTemplate(safe('Oops'))
  );
