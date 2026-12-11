import { Pool } from "pg";
import { Resend, type Response } from "resend";
import { HTTPException } from "hono/http-exception";

export function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

export function limit(key: string, fallback: number) {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${key}`);
  return value;
}

let pool: Pool | undefined;
let client: Resend | undefined;
export const db = () =>
  (pool ??= new Pool({
    connectionString: required("DATABASE_URL"),
    max: 5,
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 5000,
  }));
export const resend = () => (client ??= new Resend(required("RESEND_API_KEY")));
export const origin = () => new URL(required("BETTER_AUTH_URL")).origin;

export async function mail<T>(request: Promise<Response<T>>): Promise<T> {
  const result = await request;
  if (result.error) {
    if (result.error.statusCode === 404)
      throw new HTTPException(404, { message: "Message or inbox not found." });
    if (result.error.statusCode === 429)
      throw new HTTPException(429, { message: "Mail service busy. Try again shortly." });
    throw new HTTPException(502, { message: "The mail service could not complete this request." });
  }
  return result.data;
}
