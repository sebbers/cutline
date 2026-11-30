/**
 * MSW handlers typed against the contract (test-only).
 *
 * `contractHttp("post", "/v1/projects", ({ body, reply }) => reply(201, project))` checks at
 * compile time that the path and method exist, that `body` is the contract's request
 * body, and that each status is one the contract documents, with the body it documents.
 */
import { http, HttpResponse } from "msw/http";

import type { paths } from "../types";

export const TEST_ORIGIN = "http://localhost:3000";

type Method = "get" | "post" | "put" | "patch" | "delete";

type OpOf<P extends keyof paths, M extends Method> = NonNullable<paths[P][M]>;

export type PathsWith<M extends Method> = {
  [P in keyof paths]: [NonNullable<paths[P][M]>] extends [never] ? never : P;
}[keyof paths];

type Responses<P extends keyof paths, M extends Method> =
  OpOf<P, M> extends { responses: infer R } ? R : never;

type StatusOf<P extends keyof paths, M extends Method> = keyof Responses<P, M> & number;

type BodyOf<P extends keyof paths, M extends Method, S extends StatusOf<P, M>> =
  Responses<P, M>[S] extends { content: infer C } ? C[keyof C] : undefined;

type RequestBodyOf<P extends keyof paths, M extends Method> =
  OpOf<P, M> extends { requestBody: { content: { "application/json": infer B } } } ? B : undefined;

type PathParamsOf<P extends keyof paths, M extends Method> =
  OpOf<P, M> extends { parameters: { path: infer PP } } ? { [K in keyof PP]: string } : Record<string, never>;

export interface ContractResolverInfo<P extends keyof paths, M extends Method> {
  request: Request;
  params: PathParamsOf<P, M>;
  body: RequestBodyOf<P, M>;
  reply: <S extends StatusOf<P, M>>(
    status: S,
    ...body: BodyOf<P, M, S> extends undefined ? [] : [BodyOf<P, M, S>]
  ) => Response;
}

function toMswPath(path: string): string {
  return TEST_ORIGIN + path.replace(/\{([^}]+)\}/g, ":$1");
}

export function contractHttp<M extends Method, P extends PathsWith<M>>(
  method: M,
  path: P,
  resolver: (info: ContractResolverInfo<P, M>) => Response | Promise<Response>,
) {
  return http[method](toMswPath(path), async ({ request, params }) => {
    const text = method === "get" || method === "delete" ? "" : await request.clone().text();
    const body = (text === "" ? undefined : JSON.parse(text)) as RequestBodyOf<P, M>;
    const reply = (status: number, ...rest: unknown[]): Response =>
      rest.length === 0
        ? new HttpResponse(null, { status })
        : HttpResponse.json(rest[0] as Record<string, unknown>, { status });
    return resolver({
      request,
      params: params as unknown as PathParamsOf<P, M>,
      body,
      reply,
    });
  });
}

/**
 * An answer the contract doesn't list: a 5xx from a crashed handler or a proxy. Routes
 * never document these, so `reply` can't produce one; tests of server failures use this.
 */
export function serverError(status: 500 | 502 | 503 | 504, message = "Internal server error"): Response {
  return HttpResponse.json(errorBody("internal", message), { status });
}

/** The shared error body, for the statuses whose contract body is ErrorResponse. */
export function errorBody(code: string, message: string) {
  return { error: { code, message } };
}
