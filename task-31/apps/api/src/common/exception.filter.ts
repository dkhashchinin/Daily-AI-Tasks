import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import type { Response } from "express";
import { getRequestId } from "./request-context";
import { StructuredLogger } from "./logger";
import { ApiException } from "./api-exception";

interface ErrorDescriptor {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

const AI_ERROR_TO_HTTP: Record<string, { status: number; code: string; message: string }> = {
  AI_NOT_CONFIGURED: {
    status: 503,
    code: "AI_NOT_CONFIGURED",
    message: "AI-анализ временно недоступен: провайдер не настроен на сервере.",
  },
  AI_TIMEOUT: {
    status: 504,
    code: "AI_TIMEOUT",
    message: "AI-модель не ответила за отведённое время. Попробуйте повторить запрос позже.",
  },
  AI_UNAVAILABLE: {
    status: 503,
    code: "AI_UNAVAILABLE",
    message: "AI-провайдер недоступен. Попробуйте повторить запрос позже.",
  },
  AI_INVALID_RESPONSE: {
    status: 502,
    code: "AI_INVALID_RESPONSE",
    message: "Модель вернула некорректный ответ. Попробуйте повторить запрос позже.",
  },
  AGENT_LLM_NOT_CONFIGURED: {
    status: 503,
    code: "AGENT_NOT_CONFIGURED",
    message: "AI-помощник временно недоступен: провайдер не настроен на сервере.",
  },
  AGENT_LLM_TIMEOUT: {
    status: 504,
    code: "AGENT_TIMEOUT",
    message: "Помощник не успел подготовить ответ. Попробуйте повторить запрос позже.",
  },
  AGENT_LLM_UNAVAILABLE: {
    status: 503,
    code: "AGENT_UNAVAILABLE",
    message: "AI-провайдер помощника недоступен. Попробуйте повторить запрос позже.",
  },
  AGENT_LLM_PROVIDER_UNAVAILABLE: {
    status: 503,
    code: "AGENT_UNAVAILABLE",
    message: "AI-провайдер помощника недоступен. Попробуйте повторить запрос позже.",
  },
  AGENT_LLM_INVALID_RESPONSE: {
    status: 502,
    code: "AGENT_INVALID_RESPONSE",
    message: "Помощник получил некорректный ответ модели. Попробуйте повторить запрос позже.",
  },
  EMBEDDINGS_NOT_CONFIGURED: {
    status: 503,
    code: "EMBEDDINGS_NOT_CONFIGURED",
    message: "Поиск по базе знаний недоступен: эмбеддинги не настроены на сервере.",
  },
  EMBEDDINGS_UNAVAILABLE: {
    status: 503,
    code: "EMBEDDINGS_UNAVAILABLE",
    message: "Поиск по базе знаний временно недоступен. Попробуйте позже.",
  },
  EMBEDDING_DIMENSION_MISMATCH: {
    status: 500,
    code: "EMBEDDING_DIMENSION_MISMATCH",
    message: "Размерность эмбеддингов не совпадает с размерностью векторов в базе. Требуется переиндексация.",
  },
};

export function describeError(exception: unknown): ErrorDescriptor {
  if (exception instanceof ApiException) {
    return {
      status: exception.getStatus(),
      code: exception.code,
      message: exception.message,
      details: exception.details,
    };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const body = exception.getResponse();
    const message =
      typeof body === "string"
        ? body
        : typeof (body as { message?: unknown })?.message === "string"
          ? ((body as { message: string }).message)
          : exception.message;
    return { status, code: exception.name, message };
  }
  if (
    exception &&
    typeof exception === "object" &&
    "code" in exception &&
    typeof (exception as { code: unknown }).code === "string" &&
    (exception as { code: string }).code in AI_ERROR_TO_HTTP
  ) {
    const mapped = AI_ERROR_TO_HTTP[(exception as { code: string }).code];
    if (mapped) {
      return { status: mapped.status, code: mapped.code, message: mapped.message };
    }
  }
  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    code: "INTERNAL_ERROR",
    message: "Внутренняя ошибка сервера. Попробуйте позже.",
  };
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: StructuredLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const descriptor = describeError(exception);

    if (descriptor.status >= 500) {
      const trace = exception instanceof Error ? exception.stack : undefined;
      this.logger.error(`[${descriptor.code}] ${descriptor.message}`, trace, "ExceptionFilter");
    }

    response.status(descriptor.status).json({
      statusCode: descriptor.status,
      error: descriptor.code,
      message: descriptor.message,
      requestId: getRequestId(),
      timestamp: new Date().toISOString(),
      ...(descriptor.details ? { details: descriptor.details } : {}),
    });
  }
}
