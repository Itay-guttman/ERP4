// Types for erp4.js, for apps written in TypeScript.
export interface Tokens {
  access: string;
  refresh: string;
  expiresAt: number;
}
export declare const random: (n?: number) => string;
export declare const esc: (v: unknown) => string;
export declare class ERP4Client {
  constructor(o: { erp4Url: string; appUrl: string; appName: string; clientFile?: string });
  readonly erp4Url: string;
  readonly appUrl: string;
  readonly redirectUri: string;
  clientId(fresh?: boolean): Promise<string>;
  authorizeUrl(): Promise<{ url: string; verifier: string; state: string }>;
  exchange(code: string, verifier: string): Promise<Tokens>;
  fresh(tokens: Tokens): Promise<Tokens>;
  call(
    tokens: Tokens,
    method: string,
    path: string,
    opts?: { query?: Record<string, string | undefined>; body?: unknown; key?: string },
  ): Promise<unknown>;
  me(tokens: Tokens): Promise<unknown>;
  get(
    tokens: Tokens,
    path: string,
    companyId: string,
    query?: Record<string, string>,
  ): Promise<unknown>;
  run(
    tokens: Tokens,
    command: string,
    companyId: string,
    input: Record<string, unknown>,
    key?: string,
  ): Promise<unknown>;
}
