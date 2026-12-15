import { AbortController as GrammyAbortController } from "abort-controller";
import { Api, GrammyError, HttpError } from "grammy";
import type { Update } from "grammy/types";

export type PollingRequest = {
  offset?: number;
  timeout: number;
  limit: number;
  allowed_updates: Exclude<keyof Update, "update_id">[];
};
export interface TelegramTransport {
  getMe(signal: AbortSignal): Promise<unknown>;
  getUpdates(request: PollingRequest, signal: AbortSignal): Promise<unknown>;
}

async function withSignal<T>(
  signal: AbortSignal,
  action: (signal: GrammyAbortController["signal"]) => Promise<T>,
) {
  signal.throwIfAborted();
  const controller = new GrammyAbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await action(controller.signal);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createTelegramTransport(
  token: string,
  fetchOverride?: (url: string | URL, options: unknown) => Promise<Response>,
): TelegramTransport {
  const api = new Api(token, {
    timeoutSeconds: 40,
    sensitiveLogs: false,
    ...(fetchOverride ? { fetch: fetchOverride } : {}),
  });
  return {
    getMe: (signal) => withSignal(signal, (inner) => api.getMe(inner)),
    getUpdates: (request, signal) =>
      withSignal(signal, (inner) => api.getUpdates(request, inner)),
  };
}

export class TelegramFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Telegram gateway: ${code}`);
    this.code = code;
  }
}

export async function request<T>(
  action: () => Promise<T>,
  signal: AbortSignal,
  log: (event: string) => void,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    try {
      return await action();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TelegramFailure) throw error;
      const code =
        error instanceof GrammyError &&
        Number.isInteger(error.error_code) &&
        error.error_code >= 100 &&
        error.error_code <= 599
          ? error.error_code
          : undefined;
      const temporary =
        error instanceof HttpError ||
        code === 429 ||
        (code !== undefined && code >= 500 && code <= 599);
      if (!temporary || retry >= 7)
        throw new TelegramFailure(
          code === 409
            ? "409 polling conflict or webhook active"
            : code === 401 || code === 403 || code === 404
              ? "invalid credentials"
              : code === undefined
                ? "transport failure"
                : String(code),
        );
      const retryAfter =
        error instanceof GrammyError && code === 429
          ? error.parameters.retry_after
          : undefined;
      if (
        retryAfter !== undefined &&
        (!Number.isSafeInteger(retryAfter) ||
          retryAfter < 0 ||
          retryAfter > 3600)
      )
        throw new TelegramFailure("invalid or excessive retry_after");
      const delay =
        Math.min(30000, 500 * 2 ** retry) * (0.5 + Math.random() * 0.5);
      log(`telegram retry code=${code ?? "network"} attempt=${retry + 1}`);
      await wait(Math.max(delay, (retryAfter ?? 0) * 1000), signal);
    }
  }
}

function wait(delay: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    signal.addEventListener("abort", abort, { once: true });
  });
}
