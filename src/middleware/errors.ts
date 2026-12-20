import type { Context } from 'hono';
import { ZodError } from 'zod';

import type { AppBindings } from '../env';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export class ValidationError extends HttpError {
  constructor(message: string, details?: unknown) {
    super(400, 'validation_error', message, details);
    this.name = 'ValidationError';
  }
}

export class AuthenticationError extends HttpError {
  constructor(message = 'Authentication is required.') {
    super(401, 'unauthorized', message);
    this.name = 'AuthenticationError';
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = 'You are not authorized to access this resource.', code = 'forbidden') {
    super(403, code, message);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'The requested resource was not found.') {
    super(404, 'not_found', message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends HttpError {
  constructor(message = 'The request conflicts with the current resource state.', details?: unknown) {
    super(409, 'conflict', message, details);
    this.name = 'ConflictError';
  }
}

function getRequestId(c: Context<AppBindings>): string {
  return c.get('requestId') ?? 'unknown';
}

export function handleError(error: unknown, c: Context<AppBindings>) {
  const requestId = getRequestId(c);

  if (error instanceof HttpError) {
    const body: Record<string, unknown> = {
      error: error.code,
      message: error.message,
      requestId,
    };

    if (error.details !== undefined) {
      body.details = error.details;
    }

    return c.json(body, error.status as 400 | 401 | 403 | 404 | 409 | 500);
  }

  if (error instanceof ZodError) {
    return c.json(
      {
        error: 'validation_error',
        message: 'Request validation failed.',
        requestId,
        details: error.flatten(),
      },
      400,
    );
  }

  console.error(
    JSON.stringify({
      requestId,
      error: 'internal_error',
    }),
  );

  return c.json(
    {
      error: 'internal_error',
      message: 'An unexpected error occurred.',
      requestId,
    },
    500,
  );
}

export function handleNotFound(c: Context<AppBindings>) {
  return c.json(
    {
      error: 'not_found',
      message: 'Route not found.',
      requestId: getRequestId(c),
    },
    404,
  );
}