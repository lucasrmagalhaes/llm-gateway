import type { Attempt, TokenUsage } from "./types.js";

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
  /**
   * Identificador curto do erro, usado em `error.type` nos traces e nas métricas. É o status HTTP que o
   * provedor devolveu ou, quando não houve resposta, um nome como `timeout`. O 502 e o 504 de
   * `statusCode` nesses casos são do gateway, e não do provedor.
   */
  readonly errorType: string;
  /**
   * Texto que veio do provedor. Pode repetir trecho do pedido ou da chave, então `message` nunca o inclui e ele só
   * sai no log do gateway, redigido.
   */
  readonly detail?: string;
  /** Tokens que o provedor informou ter gasto antes de falhar. Ele os cobra, então entram na cota. */
  readonly usage?: TokenUsage;

  constructor(
    message: string,
    options: {
      retryable: boolean;
      tripCircuit: boolean;
      statusCode: number;
      provider: string;
      errorType?: string;
      detail?: string;
      usage?: TokenUsage;
    },
  ) {
    super(message);
    this.name = "ProviderError";
    this.retryable = options.retryable;
    this.tripCircuit = options.tripCircuit;
    this.statusCode = options.statusCode;
    this.provider = options.provider;
    this.errorType = options.errorType ?? String(options.statusCode);
    this.detail = options.detail;
    this.usage = options.usage;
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
