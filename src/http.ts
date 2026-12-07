/**
 * Small HTTP helper: JSON fetch with retries, a concurrency limiter, and an in-memory TTL cache.
 */

const USER_AGENT = "cfmcp (MCP server; +https://github.com/mcm/cfmcp)";

export class HttpError extends Error {
  constructor(
    public status: number,
    public url: string,
    public body: string,
  ) {
    super(`HTTP ${status} from ${url}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
}

/** Limits how many requests run at once per host so we stay polite to the upstream APIs. */
export class Limiter {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

interface CacheEntry {
  expires: number;
  value: Promise<unknown>;
}

export class TtlCache {
  private map = new Map<string, CacheEntry>();
  constructor(private maxEntries = 2000) {}

  get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.map.get(key);
    if (hit && hit.expires > now) return hit.value as Promise<T>;
    const value = load();
    this.map.set(key, { expires: now + ttlMs, value });
    // Do not cache failures.
    value.catch(() => {
      if (this.map.get(key)?.value === value) this.map.delete(key);
    });
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    return value;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RequestOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  /** Return null instead of throwing on 404. */
  allow404?: boolean;
  /** Return the body as text instead of parsing JSON. */
  text?: boolean;
  retries?: number;
  timeoutMs?: number;
}

export async function requestJson<T>(url: string, opts: RequestOptions = {}): Promise<T | null> {
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: opts.method ?? "GET",
        headers: {
          "user-agent": USER_AGENT,
          accept: "application/json",
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          ...opts.headers,
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
    } catch (err) {
      if (attempt >= retries) throw err;
      await sleep(700 * 2 ** attempt);
      continue;
    }

    if (res.status === 404 && opts.allow404) return null;
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= retries) throw new HttpError(res.status, url, await res.text().catch(() => ""));
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 700 * 2 ** attempt);
      continue;
    }
    if (!res.ok) throw new HttpError(res.status, url, await res.text().catch(() => ""));
    if (opts.text) return (await res.text()) as T;
    const raw = await res.text();
    if (!raw) return null;
    return JSON.parse(raw) as T;
  }
}
