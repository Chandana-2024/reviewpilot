import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

export const DASHBOARD_SESSION_COOKIE = "reviewpilot_session";
export const DASHBOARD_CSRF_COOKIE = "reviewpilot_csrf";
export const DASHBOARD_SESSION_TTL_SECONDS = 8 * 60 * 60;

export interface DashboardSessionRecord {
  sessionTokenHash: string;
  githubUserId: string;
  githubLogin: string;
  installationIds: number[];
  expiresAt: Date;
}

export interface DashboardSessionRepository {
  create(input: DashboardSessionRecord): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<DashboardSessionRecord | null>;
  deleteByTokenHash(tokenHash: string): Promise<void>;
}

export interface DashboardSession {
  token: string;
  githubUserId: string;
  githubLogin: string;
  installationIds: number[];
  expiresAt: Date;
}

export function createDashboardSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashDashboardSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

export function serializeCookie(
  name: string,
  value: string,
  options: {
    maxAge: number;
    httpOnly: boolean;
    secure: boolean;
  }
): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${options.maxAge}`,
    ...(options.httpOnly ? ["HttpOnly"] : []),
    ...(options.secure ? ["Secure"] : [])
  ].join("; ");
}

export function clearCookie(
  name: string,
  options: { httpOnly: boolean; secure: boolean }
): string {
  return [
    `${name}=`,
    "Path=/",
    "SameSite=Lax",
    "Max-Age=0",
    ...(options.httpOnly ? ["HttpOnly"] : []),
    ...(options.secure ? ["Secure"] : [])
  ].join("; ");
}

function readCookies(request: FastifyRequest): Map<string, string> {
  const cookieHeader = request.headers.cookie;
  const values = new Map<string, string>();
  if (!cookieHeader) return values;

  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    try {
      values.set(name, decodeURIComponent(part.slice(separator + 1).trim()));
    } catch {
      continue;
    }
  }
  return values;
}

export function readCookie(
  request: FastifyRequest,
  name: string
): string | null {
  return readCookies(request).get(name) ?? null;
}

export function safeEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

export function hasValidDashboardCsrfToken(
  request: FastifyRequest
): boolean {
  const cookieToken = readCookie(request, DASHBOARD_CSRF_COOKIE);
  const headerToken = request.headers["x-csrf-token"];
  if (!cookieToken || typeof headerToken !== "string") return false;
  return safeEquals(cookieToken, headerToken);
}

export async function resolveDashboardSession(
  request: FastifyRequest,
  repository: DashboardSessionRepository
): Promise<DashboardSession | null> {
  const token = readCookie(request, DASHBOARD_SESSION_COOKIE);
  if (!token || !/^[A-Za-z0-9_-]{40,}$/.test(token)) return null;

  const record = await repository.findByTokenHash(
    hashDashboardSessionToken(token)
  );
  if (!record) return null;
  if (record.expiresAt.getTime() <= Date.now()) {
    await repository.deleteByTokenHash(hashDashboardSessionToken(token));
    return null;
  }

  return { token, ...record };
}
