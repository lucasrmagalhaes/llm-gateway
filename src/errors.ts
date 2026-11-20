import type { Attempt } from "./types.js";

export class GatewayError extends Error {
  readonly statusCode: number;
  readonly type: string;
  readonly code: string;
  attempts?: Attempt[];

  constructor(statusCode: number, message: string, type: string, code: string) {
    super(message);
    this.name = "GatewayError";
    this.statusCode = statusCode;
    this.type = type;
    this.code = code;
  }
}

export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly tripCircuit: boolean;
  readonly statusCode: number;
  readonly provider: string;

  constructor(
    message: string,
    options: {
      retryable: boolean;
      tripCircuit: boolean;
      statusCode: number;
      provider: string;
    },
  ) {
    super(message);
    this.name = "ProviderError";
    this.retryable = options.retryable;
    this.tripCircuit = options.tripCircuit;
    this.statusCode = options.statusCode;
    this.provider = options.provider;
  }
}

export function classifyHttpStatus(status: number): { retryable: boolean; tripCircuit: boolean } {
  if (status === 400 || status === 422) {
    return { retryable: false, tripCircuit: false };
  }
  if (status === 401 || status === 403 || status === 404) {
    return { retryable: true, tripCircuit: false };
  }
  if (status === 408 || status === 429 || status >= 500) {
    return { retryable: true, tripCircuit: true };
  }
  return { retryable: false, tripCircuit: false };
}
