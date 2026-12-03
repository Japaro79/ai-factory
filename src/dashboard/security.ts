import { randomBytes, timingSafeEqual } from "node:crypto";

/** Largest request body the panel reads. */
export const MAX_BODY_BYTES = 32 * 1024;

export interface Rejection {
  status: 403 | 405 | 415;
  error: string;
}

export interface WriteHeaders {
  origin?: string;
  contentType?: string;
  token?: string;
}

/** A fresh random token, made once per dashboard start and served only inside the page. */
export const newToken = (): string => randomBytes(32).toString("hex");

/** Constant-time comparison; different lengths are simply not equal. */
export function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const loopback = (port: number) => [`127.0.0.1:${port}`, `localhost:${port}`];

/** DNS-rebinding defense: every request must name the loopback host and the port this server is on. */
export function checkHost(host: string | undefined, port: number): Rejection | undefined {
  return host !== undefined && loopback(port).includes(host) ? undefined : { status: 403, error: "Host not allowed" };
}

export function checkMethod(method: string | undefined): Rejection | undefined {
  return method === "GET" || method === "POST" ? undefined : { status: 405, error: "Method not allowed" };
}

/** A write needs a same-origin Origin, a JSON body and the per-start token. */
export function checkWrite(headers: WriteHeaders, ctx: { port: number; token: string }): Rejection | undefined {
  if (headers.origin === undefined || !loopback(ctx.port).some((h) => headers.origin === `http://${h}`)) return { status: 403, error: "Origin not allowed" };
  if (headers.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") return { status: 415, error: "Content-Type must be application/json" };
  if (!headers.token || !tokenMatches(headers.token, ctx.token)) return { status: 403, error: "Invalid or missing token" };
  return undefined;
}
