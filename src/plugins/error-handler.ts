import type { FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { AppError } from '../lib/errors.js';

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      code: 'NOT_FOUND',
      message: `Route ${request.method} ${request.url} not found.`,
      trace_id: request.id,
    });
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
        trace_id: request.id,
      });
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.code(400).send({
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed.',
        details: error.validation,
        trace_id: request.id,
      });
    }

    const errObj =
      typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;

    // Map PostgreSQL constraint errors to clean HTTP codes
    const pgCode = typeof errObj?.code === 'string' ? errObj.code : undefined;
    if (pgCode === '23505') {
      return reply.code(409).send({
        code: 'CONFLICT',
        message: 'A record with the same unique key already exists.',
        trace_id: request.id,
      });
    }
    if (pgCode === '23503') {
      return reply.code(400).send({
        code: 'INVALID_REFERENCE',
        message: 'Referenced resource does not exist or is still in use.',
        trace_id: request.id,
      });
    }
    if (pgCode === '22P02') {
      return reply.code(400).send({
        code: 'INVALID_INPUT',
        message: 'Malformed identifier or input value.',
        trace_id: request.id,
      });
    }

    const statusCode = typeof errObj?.statusCode === 'number' ? errObj.statusCode : 500;
    const errorMessage =
      error instanceof Error
        ? error.message
        : typeof errObj?.message === 'string'
          ? errObj.message
          : 'Request error.';

    if (statusCode >= 500) {
      request.log.error({ err: error }, 'Unhandled server error');
    }

    // Mos ekspozo kurre kode te paperpunuara PostgreSQL SQLSTATE (5 karaktere) ne pergjigjen API
    if (pgCode !== undefined) {
      request.log.error({ err: error, pgCode }, 'Unhandled PostgreSQL error');
      return reply.code(500).send({
        code: 'DATABASE_ERROR',
        message: 'Database operation failed.',
        trace_id: request.id,
      });
    }

    return reply.code(statusCode).send({
      code: statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
      message: statusCode >= 500 ? 'Internal server error.' : errorMessage,
      trace_id: request.id,
    });
  });
}
