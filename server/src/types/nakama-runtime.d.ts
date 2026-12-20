// Minimal type declarations for the parts of the Nakama JS runtime API this codebase
// uses. The official definitions live in github.com/heroiclabs/nakama-common
// (`index.d.ts`); swap this file for that package when convenient. Keep additions
// faithful to the official signatures.

declare namespace nkruntime {
  interface Context {
    env: { [key: string]: string };
    executionMode: string;
    node: string;
    version: string;
    headers: { [key: string]: string[] };
    queryParams: { [key: string]: string[] };
    userId?: string;
    username?: string;
    vars?: { [key: string]: string };
    userSessionExp?: number;
    sessionId?: string;
    clientIp?: string;
    clientPort?: string;
    matchId?: string;
  }

  interface Logger {
    debug(format: string, ...params: unknown[]): void;
    info(format: string, ...params: unknown[]): void;
    warn(format: string, ...params: unknown[]): void;
    error(format: string, ...params: unknown[]): void;
  }

  type SqlRow = { [column: string]: unknown };
  type SqlQueryResult = SqlRow[];

  interface SqlExecResult {
    rowsAffected: number;
  }

  interface Nakama {
    sqlQuery(query: string, parameters?: unknown[]): SqlQueryResult;
    sqlExec(query: string, parameters?: unknown[]): SqlExecResult;
    uuidv4(): string;
  }

  // Official signature: an RPC may return a string payload or nothing.
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
  type RpcFunction = (ctx: Context, logger: Logger, nk: Nakama, payload: string) => string | void;

  interface Initializer {
    registerRpc(id: string, func: RpcFunction): void;
  }

  /** Shape Nakama expects when a runtime function throws an error to the client. */
  interface Error {
    message: string;
    code: number;
  }
}

/** Injected at build time from server/package.json. */
declare const __SERVER_VERSION__: string;
