/**
 * Calls to Simon's HTTP API that carry a body or a bearer token: joining,
 * calling dibs, releasing and landing. Reads that only follow the map go
 * through `useLive`.
 */

import { api } from './api';

export interface Reply {
  status: number;
  data: Record<string, unknown>;
  /** Seconds from a Retry-After header, when Simon sent one. */
  retryAfter: number | null;
}

export type Caller = (method: string, path: string, body: unknown, token?: string, timeoutMs?: number) => Promise<Reply>;

export const call: Caller = async (method, path, body, token, timeoutMs = 8000) => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const response = await fetch(api(path), { method, headers, body: body === undefined ? null : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === 'object' && parsed !== null) data = parsed as Record<string, unknown>;
  } catch {
    // Not JSON. The status code still says what happened.
  }
  const retry = Number(response.headers.get('Retry-After'));
  return { status: response.status, data, retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null };
};

/** The error part of an answer: its code, its message, and the bag of details it came with. */
export function errorOf(data: Record<string, unknown>): { code: string; message: string; bag: Record<string, unknown> } {
  const bag = typeof data['error'] === 'object' && data['error'] !== null ? (data['error'] as Record<string, unknown>) : data;
  return { code: String(bag['code'] ?? ''), message: String(bag['message'] ?? 'Simon said no.'), bag };
}
