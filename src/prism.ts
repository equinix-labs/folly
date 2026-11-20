import { ProblemJsonError, createInstance, getHttpOperationsFromSpec } from '@stoplight/prism-http';
import type { IHttpMockConfig, IHttpRequest, IHttpResponse } from '@stoplight/prism-http';
import { validateOutput } from '@stoplight/prism-http/dist/validator/index.js';
import { createLogger } from '@stoplight/prism-core';
import type { IPrismDiagnostic } from '@stoplight/prism-core';
import type { IHttpOperation } from '@stoplight/types';

export type { IHttpOperation, IHttpRequest, IHttpResponse, IHttpMockConfig, IPrismDiagnostic };

/** Prism settings that Folly uses: mock from spec examples, validate both directions, check security. */
export const defaultPrismConfig: IHttpMockConfig = {
  mock: { dynamic: false },
  checkSecurity: true,
  validateRequest: true,
  validateResponse: true,
  errors: false,
  isProxy: false,
  upstreamProxy: undefined,
};

export interface PrismValidations {
  input: IPrismDiagnostic[];
  output: IPrismDiagnostic[];
}

export type PrismResult =
  | { ok: true; response: IHttpResponse; validations: PrismValidations }
  /** Prism raised an error instead of a response, for example an unknown path (404) or an invalid request without a documented 400 (422). */
  | {
      ok: false;
      error: {
        name: string;
        status: number;
        detail: string;
        /** The problem-details body that Prism builds for this error. */
        problem: Record<string, unknown>;
        /** Headers that go with the error, for example WWW-Authenticate. */
        headers: Record<string, string>;
      };
    };

export function loadOperations(specPath: string): Promise<IHttpOperation[]> {
  return getHttpOperationsFromSpec(specPath);
}

export function createPrism(config: IHttpMockConfig = defaultPrismConfig) {
  const prism = createInstance(config, { logger: createLogger('folly', { level: 'silent' }) });

  return {
    /** Send one request through Prism (route, validate request, mock, validate response). */
    async request(
      operations: IHttpOperation[],
      request: IHttpRequest,
      override?: IHttpMockConfig,
    ): Promise<PrismResult> {
      const result = await prism.request(request, operations, override)();
      if (result._tag === 'Left') {
        const error = result.left as Error & { status?: number; detail?: string; additional?: Record<string, unknown> };
        const { headers, ...problem } = ProblemJsonError.toProblemJson(error) as Record<string, unknown> & {
          headers?: Record<string, string>;
        };
        return {
          ok: false,
          error: {
            name: error.name,
            status: error.status ?? 500,
            detail: error.detail ?? error.message,
            problem,
            headers: headers ?? {},
          },
        };
      }
      const { output, validations } = result.right;
      return { ok: true, response: output, validations: validations as PrismValidations };
    },
  };
}

/** Validate a response that Folly built, against the response definitions of one operation. Returns the violations. */
export function validateResponse(operation: IHttpOperation, response: IHttpResponse): IPrismDiagnostic[] {
  const result = validateOutput({ resource: operation, element: response });
  return result._tag === 'Left' ? [...result.left] : [];
}
