import {randomUUID} from 'node:crypto';
import {GenReqId} from 'pino-http';

export const REQUEST_ID_HEADER = 'x-request-id';

export const generateRequestId: GenReqId = (req, res) => {
  const incomingRequestId = req.headers[REQUEST_ID_HEADER];
  const requestId =
    typeof incomingRequestId === 'string' && incomingRequestId.trim() !== ''
      ? incomingRequestId
      : randomUUID();

  res.setHeader(REQUEST_ID_HEADER, requestId);
  return requestId;
};

// The id to show someone as a reference for their request, if it has one.
export const requestReference = (req: {id?: unknown}): string | undefined =>
  typeof req.id === 'string' && req.id !== '' ? req.id : undefined;
