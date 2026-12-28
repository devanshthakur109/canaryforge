import type {
  ApiErrorBody,
  ApiErrorCode,
  ApiErrorDetail,
  ApiErrorResponse,
} from '@canaryforge/shared';
import { ZodError } from 'zod';
import { Prisma } from '../db/prisma.js';

export interface AppErrorOptions {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly details?: readonly ApiErrorDetail[];
  readonly expose?: boolean;
  readonly cause?: unknown;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ApiErrorCode;
  public readonly details?: readonly ApiErrorDetail[];
  public readonly expose: boolean;

  public constructor(options: AppErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.expose = options.expose ?? options.statusCode < 500;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }

  public static badRequest(message: string, details?: readonly ApiErrorDetail[]): AppError {
    return new AppError({
      statusCode: 400,
      code: 'BAD_REQUEST',
      message,
      ...(details !== undefined ? { details } : {}),
    });
  }

  public static validation(message: string, details: readonly ApiErrorDetail[]): AppError {
    return new AppError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message,
      details,
    });
  }

  public static unauthorized(message = 'Authentication required'): AppError {
    return new AppError({ statusCode: 401, code: 'UNAUTHORIZED', message });
  }

  public static forbidden(message = 'Insufficient permissions'): AppError {
    return new AppError({ statusCode: 403, code: 'FORBIDDEN', message });
  }

  public static notFound(message = 'Resource not found'): AppError {
    return new AppError({ statusCode: 404, code: 'NOT_FOUND', message });
  }

  public static conflict(message: string, details?: readonly ApiErrorDetail[]): AppError {
    return new AppError({
      statusCode: 409,
      code: 'CONFLICT',
      message,
      ...(details !== undefined ? { details } : {}),
    });
  }

  public static unprocessable(message: string, details?: readonly ApiErrorDetail[]): AppError {
    return new AppError({
      statusCode: 422,
      code: 'UNPROCESSABLE_ENTITY',
      message,
      ...(details !== undefined ? { details } : {}),
    });
  }

  public static serviceUnavailable(message = 'Service temporarily unavailable'): AppError {
    return new AppError({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message,
      expose: true,
    });
  }

  public static dependencyUnavailable(message = 'Upstream dependency unavailable'): AppError {
    return new AppError({
      statusCode: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      message,
      expose: true,
    });
  }

  public static internal(message = 'Internal server error', cause?: unknown): AppError {
    return new AppError({
      statusCode: 500,
      code: 'INTERNAL_ERROR',
      message,
      expose: false,
      ...(cause !== undefined ? { cause } : {}),
    });
  }
}

export interface MappedHttpError {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly details?: readonly ApiErrorDetail[];
}

export function buildErrorResponse(
  code: ApiErrorCode,
  message: string,
  requestId: string,
  details?: readonly ApiErrorDetail[],
): ApiErrorResponse {
  const errorBody: ApiErrorBody = {
    code,
    message,
    requestId,
    timestamp: new Date().toISOString(),
  };

  if (details !== undefined && details.length > 0) {
    errorBody.details = [...details];
  }

  return { error: errorBody };
}

function isFastifyHttpError(
  error: unknown,
): error is { statusCode?: number; code?: string; message?: string; validation?: unknown[] } {
  return typeof error === 'object' && error !== null;
}

function codeFromStatus(statusCode: number): ApiErrorCode {
  switch (statusCode) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 422:
      return 'UNPROCESSABLE_ENTITY';
    case 429:
      return 'RATE_LIMITED';
    case 503:
      return 'SERVICE_UNAVAILABLE';
    default:
      return statusCode >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST';
  }
}

export function mapErrorToHttp(error: unknown): MappedHttpError {
  if (error instanceof AppError) {
    const mapped: MappedHttpError = {
      statusCode: error.statusCode,
      code: error.code,
      message: error.expose ? error.message : 'Internal server error',
      ...(error.expose && error.details !== undefined ? { details: error.details } : {}),
    };
    return mapped;
  }

  if (error instanceof ZodError) {
    const details: ApiErrorDetail[] = error.issues.map((issue) => ({
      field: issue.path.map(String).join('.') || '<root>',
      code: issue.code,
      message: issue.message,
    }));
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details,
    };
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      const target = error.meta?.['target'];
      const fields = Array.isArray(target) ? target.map(String) : [];
      const details: ApiErrorDetail[] | undefined =
        fields.length > 0
          ? fields.map((field) => ({
              field,
              code: 'unique_constraint',
              message: `Value for "${field}" already exists`,
            }))
          : undefined;
      return {
        statusCode: 409,
        code: 'CONFLICT',
        message: 'A resource with the same unique identifier already exists',
        ...(details !== undefined ? { details } : {}),
      };
    }

    if (error.code === 'P2025') {
      return {
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Requested resource was not found',
      };
    }

    if (error.code === 'P2003') {
      return {
        statusCode: 400,
        code: 'BAD_REQUEST',
        message: 'Referenced resource does not exist',
      };
    }

    return {
      statusCode: 500,
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    };
  }

  if (isFastifyHttpError(error)) {
    if (Array.isArray(error.validation) && error.validation.length > 0) {
      return {
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
      };
    }

    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      const safeMessage =
        typeof error.message === 'string' && error.message.length > 0
          ? error.message
          : 'Request failed';
      return {
        statusCode: error.statusCode,
        code: codeFromStatus(error.statusCode),
        message: safeMessage,
      };
    }
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  };
}
