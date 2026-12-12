/**
 * One exception filter maps every error to RFC 9457 Problem Details (LLD 6 §1, tech spec §3):
 * ApiProblem → its code; domain errors → 422 with their own code; Nest's routing errors → 404 /
 * 405; anything else → 500, logged with the request id, never shown to the client.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Catch, HttpException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { apiProblem, problem } from '@meterline/contracts';
import type { ApiErrorCode, ProblemDetails } from '@meterline/contracts';
import { DomainError } from '@meterline/domain';
import type { Logger } from '@meterline/observability';

import { contextOf } from './context.ts';

export class ApiProblem extends Error {
  readonly code: ApiErrorCode;
  readonly detail: string | undefined;
  readonly errors: { pointer: string; message: string }[] | undefined;
  /** Sent as Retry-After (429). */
  retryAfterSeconds: number | undefined;

  constructor(
    code: ApiErrorCode,
    detail?: string,
    errors?: { pointer: string; message: string }[],
  ) {
    super(detail ?? code);
    this.name = 'ApiProblem';
    this.code = code;
    this.detail = detail;
    this.errors = errors;
  }
}

/** A domain error's message is written for people and safe to show; its code is stable. */
const UNPROCESSABLE = { status: 422, title: 'Request cannot be processed' };

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<IncomingMessage>();
    const res = http.getResponse<ServerResponse>();
    const { requestId } = contextOf(req, res, this.logger);
    const body = this.toProblem(exception, requestId);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const retryAfter = exception instanceof ApiProblem ? exception.retryAfterSeconds : undefined;
    res.writeHead(body.status, {
      'Content-Type': 'application/problem+json',
      ...(retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) }),
    });
    res.end(JSON.stringify(body));
  }

  private toProblem(exception: unknown, requestId: string): ProblemDetails {
    if (exception instanceof ApiProblem) {
      return apiProblem(exception.code, requestId, exception.detail, exception.errors);
    }
    if (exception instanceof DomainError) {
      return problem(
        exception.code,
        UNPROCESSABLE.status,
        UNPROCESSABLE.title,
        requestId,
        exception.message,
      );
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status === 404) return apiProblem('not_found', requestId);
      if (status === 405) return apiProblem('method_not_allowed', requestId);
      // Nest's own messages for routing errors ("URI Too Long", …) carry no request data.
      if (status < 500) return apiProblem('invalid_request', requestId, exception.message);
    }
    this.logger.error({ err: exception, requestId }, 'api request failed');
    return apiProblem('internal_error', requestId);
  }
}
