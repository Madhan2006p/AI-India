import type { FastifyError, FastifyInstance } from 'fastify';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'VALIDATION_ERROR', message, details);
export const forbidden = (message = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);

/** Every failure leaves the API as {"error": {code, message, details?, request_id}}. */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Something went wrong';
    let details: unknown;

    if (err instanceof AppError) {
      ({ status, code, message, details } = err);
    } else if (err.validation) {
      status = 400;
      code = 'VALIDATION_ERROR';
      message = err.message;
      details = err.validation.map((v) => ({ path: v.instancePath || '/', message: v.message }));
    } else if (err.statusCode && err.statusCode < 500) {
      status = err.statusCode; // malformed JSON, body too large, unsupported media type
      code = status === 400 ? 'VALIDATION_ERROR' : 'BAD_REQUEST';
      message = err.message;
    } else {
      req.log.error(err);
    }
    reply.code(status).send({ error: { code, message, details, request_id: req.id } });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({
      error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}`, request_id: req.id },
    });
  });
}
