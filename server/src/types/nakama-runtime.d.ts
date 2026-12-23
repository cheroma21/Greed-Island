// Minimal type declarations for the parts of the Nakama JS runtime API this codebase
// uses. The official definitions live in github.com/heroiclabs/nakama-common
// (`index.d.ts`); swap this file for that package when convenient. Keep additions
// faithful to the official signatures. Return types marked "verified" were checked
// against a running Nakama 3.43 server.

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

  type RequestMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head';

  interface HttpResponse {
    code: number;
    headers: { [key: string]: string[] };
    body: string;
  }

  interface AuthResult {
    userId: string;
    username: string;
    created: boolean;
  }

  interface Nakama {
    /** Creates or signs in an email account. Runs no before/after hooks. */
    authenticateEmail(
      email: string,
      password: string,
      username?: string,
      create?: boolean,
    ): AuthResult;
    /** Sends an in-app notification to every user. `code` must be positive. */
    notificationSendAll(
      subject: string,
      content: { [key: string]: unknown },
      code: number,
      persistent?: boolean,
    ): void;
    /** Deletes a user and everything Nakama stores for it. */
    accountDeleteId(userId: string, recorded?: boolean): void;
    sqlQuery(query: string, parameters?: unknown[]): SqlQueryResult;
    sqlExec(query: string, parameters?: unknown[]): SqlExecResult;
    uuidv4(): string;
    /** Verified: returns lowercase hex. */
    sha256Hash(input: string): string;
    /** Verified: returns an ArrayBuffer. */
    hmacSha256Hash(input: string, key: string): ArrayBuffer;
    /** Verified: returns an ArrayBuffer. */
    secureRandomBytes(length: number): ArrayBuffer;
    /** AES-256 with a 32-byte key string; output is an opaque string for aes256Decrypt. */
    aes256Encrypt(input: string, key: string): string;
    aes256Decrypt(input: string, key: string): string;
    base16Encode(input: string | ArrayBuffer): string;
    base64Encode(input: string | ArrayBuffer, padding?: boolean): string;
    base64UrlEncode(input: string | ArrayBuffer, padding?: boolean): string;
    /** `timeout` is in milliseconds. Throws on transport errors. */
    httpRequest(
      url: string,
      method: RequestMethod,
      headers?: { [key: string]: string },
      body?: string,
      timeout?: number,
      insecure?: boolean,
    ): HttpResponse;
  }

  interface Session {
    created: boolean;
    token: string;
    refreshToken?: string;
  }

  interface AccountDevice {
    id?: string;
    vars?: { [key: string]: string };
  }

  interface AuthenticateDeviceRequest {
    account?: AccountDevice;
    create?: boolean;
    username?: string;
  }

  interface AccountEmail {
    email?: string;
    password?: string;
    vars?: { [key: string]: string };
  }

  interface AuthenticateEmailRequest {
    account?: AccountEmail;
    create?: boolean;
    username?: string;
  }

  interface AccountApple {
    token?: string;
    vars?: { [key: string]: string };
  }

  interface AuthenticateAppleRequest {
    account?: AccountApple;
    create?: boolean;
    username?: string;
  }

  // Official signature: an RPC may return a string payload or nothing.
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
  type RpcFunction = (ctx: Context, logger: Logger, nk: Nakama, payload: string) => string | void;

  type BeforeHookFunction<T> = (
    ctx: Context,
    logger: Logger,
    nk: Nakama,
    data: T,
    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
  ) => T | void;

  type AfterHookFunction<T, K> = (
    ctx: Context,
    logger: Logger,
    nk: Nakama,
    data: T,
    request: K,
  ) => void;

  interface Initializer {
    registerRpc(id: string, func: RpcFunction): void;
    registerBeforeAuthenticateDevice(func: BeforeHookFunction<AuthenticateDeviceRequest>): void;
    registerBeforeAuthenticateEmail(func: BeforeHookFunction<AuthenticateEmailRequest>): void;
    registerAfterAuthenticateDevice(
      func: AfterHookFunction<Session, AuthenticateDeviceRequest>,
    ): void;
    registerAfterAuthenticateApple(
      func: AfterHookFunction<Session, AuthenticateAppleRequest>,
    ): void;
  }

  /** Shape Nakama expects when a runtime function throws an error to the client. */
  interface Error {
    message: string;
    code: number;
  }
}

/** Injected at build time from server/package.json. */
declare const __SERVER_VERSION__: string;
