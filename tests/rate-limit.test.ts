import type { AddressInfo } from 'node:net';
import type { IncomingMessage, Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { createHttpServer, type HttpServerOptions } from '../src/http/server.js';
import { rateLimitFromEnv, resolveClientIp, TokenBucketLimiter } from '../src/http/rate-limit.js';
import { makeWorld } from './helpers.js';

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function boot(opts: HttpServerOptions = {}) {
  const w = makeWorld();
  server = createHttpServer(w.app, opts);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (
    method: string,
    path: string,
    reqOpts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(reqOpts.token ? { authorization: `Bearer ${reqOpts.token}` } : {}),
        ...(reqOpts.headers ?? {}),
      },
      ...(reqOpts.body !== undefined ? { body: JSON.stringify(reqOpts.body) } : {}),
    });
    return {
      status: res.status,
      retryAfter: res.headers.get('retry-after'),
      requestId: res.headers.get('x-request-id'),
      json: (await res.json()) as Record<string, unknown>,
    };
  };
  return { w, call };
}

describe('token-bucket rate limiting for unauthenticated routes', () => {
  it('returns 429 with Retry-After on the 21st request inside the window and refills via fake clock', async () => {
    const { w, call } = await boot();
    const pub = Keypair.random().publicKey();
    for (let i = 1; i <= 20; i++) {
      const ok = await call('POST', '/v1/wallets/challenge', { body: { publicKey: pub } });
      expect(ok.status, `request #${i}`).toBe(200);
      expect(ok.retryAfter).toBeNull();
    }
    const blocked = await call('POST', '/v1/wallets/challenge', { body: { publicKey: pub } });
    expect(blocked.status).toBe(429);
    expect(blocked.retryAfter).toBe('3');
    expect(blocked.json).toMatchObject({
      error: { code: 'RATE_LIMITED', requestId: blocked.requestId },
    });

    // Advancing the injectable clock by 3s refills 1 token (20 tokens / 60s = 1 token per 3s)
    w.t.ms += 3_000;
    expect((await call('POST', '/v1/wallets/challenge', { body: { publicKey: pub } })).status).toBe(200);
    expect((await call('POST', '/v1/wallets/challenge', { body: { publicKey: pub } })).status).toBe(429);

    // Advancing a full 60s window refills back to the 20-token burst ceiling (never exceeding burst)
    w.t.ms += 120_000;
    for (let i = 1; i <= 20; i++) {
      expect((await call('POST', '/v1/wallets/challenge', { body: { publicKey: pub } })).status).toBe(200);
    }
    expect((await call('POST', '/v1/wallets/challenge', { body: { publicKey: pub } })).status).toBe(429);
  });

  it('leaves authenticated routes unaffected even after unauthenticated buckets are exhausted', async () => {
    const { w, call } = await boot({ rateLimit: { defaultRule: { burst: 2, refillPerSec: 1 / 30 } } });
    const user = await w.newUser();
    expect((await call('POST', '/v1/auth/password-reset', { body: { email: 'a@example.invalid' } })).status).toBe(202);
    expect((await call('POST', '/v1/auth/password-reset', { body: { email: 'a@example.invalid' } })).status).toBe(202);
    expect((await call('POST', '/v1/auth/password-reset', { body: { email: 'a@example.invalid' } })).status).toBe(429);

    // Authenticated routes remain completely unaffected regardless of call volume
    for (let i = 0; i < 25; i++) {
      expect((await call('GET', '/v1/portfolio', { token: user.token })).status).toBe(200);
      expect((await call('GET', '/v1/disputes', { token: user.token })).status).toBe(200);
    }
  });

  it('supports per-route burst/refill overrides and route exemptions', async () => {
    const { w, call } = await boot({
      rateLimit: {
        defaultRule: { burst: 20, refillPerSec: 20 / 60 },
        routes: {
          'POST /v1/auth/register': { burst: 2, refillPerSec: 0.2 },
          'GET /v1/targets': false,
        },
      },
    });
    expect((await call('POST', '/v1/auth/register', { body: { email: 'u1@example.invalid', password: 'valid-password-1234' } })).status).toBe(201);
    expect((await call('POST', '/v1/auth/register', { body: { email: 'u2@example.invalid', password: 'valid-password-1234' } })).status).toBe(201);
    const hit = await call('POST', '/v1/auth/register', { body: { email: 'u3@example.invalid', password: 'valid-password-1234' } });
    expect(hit.status).toBe(429);
    expect(hit.retryAfter).toBe('5');

    w.t.ms += 5_000;
    expect((await call('POST', '/v1/auth/register', { body: { email: 'u3@example.invalid', password: 'valid-password-1234' } })).status).toBe(201);

    for (let i = 0; i < 25; i++) {
      expect((await call('GET', '/v1/targets')).status).toBe(200);
    }
  });

  it('ignores X-Forwarded-For unless trustProxy is enabled', async () => {
    const untrusted = await boot({ rateLimit: { defaultRule: { burst: 1, refillPerSec: 0.1 }, trustProxy: false } });
    expect((await untrusted.call('GET', '/v1/assets', { headers: { 'x-forwarded-for': '198.51.100.1' } })).status).toBe(200);
    // Spoofing a new X-Forwarded-For must NOT bypass the bucket when trustProxy is false
    expect((await untrusted.call('GET', '/v1/assets', { headers: { 'x-forwarded-for': '198.51.100.2' } })).status).toBe(429);
    await new Promise<void>((r) => server!.close(() => r()));

    const trusted = await boot({ rateLimit: { defaultRule: { burst: 1, refillPerSec: 0.1 }, trustProxy: true } });
    expect((await trusted.call('GET', '/v1/assets', { headers: { 'x-forwarded-for': '198.51.100.1, 10.0.0.1' } })).status).toBe(200);
    expect((await trusted.call('GET', '/v1/assets', { headers: { 'x-forwarded-for': '198.51.100.1, 10.0.0.2' } })).status).toBe(429);
    expect((await trusted.call('GET', '/v1/assets', { headers: { 'x-forwarded-for': '198.51.100.2, 10.0.0.1' } })).status).toBe(200);
  });

  it('parses environment configuration strictly and bounds bucket memory', () => {
    expect(rateLimitFromEnv({})).toEqual({ defaultRule: { burst: 20, refillPerSec: 20 / 60 }, trustProxy: false });
    expect(rateLimitFromEnv({ RATE_LIMIT_ENABLED: 'false' })).toBe(false);
    expect(
      rateLimitFromEnv({
        RATE_LIMIT_BURST: '30',
        RATE_LIMIT_WINDOW_SECS: '120',
        TRUST_PROXY: 'true',
        RATE_LIMIT_ROUTES: 'POST /v1/auth/password-reset=5/60, GET /v1/assets=off',
      }),
    ).toEqual({
      defaultRule: { burst: 30, refillPerSec: 30 / 120 },
      trustProxy: true,
      routes: { 'POST /v1/auth/password-reset': { burst: 5, refillPerSec: 5 / 60 }, 'GET /v1/assets': false },
    });
    for (const bad of [
      { RATE_LIMIT_BURST: '0' },
      { RATE_LIMIT_BURST: '2.5' },
      { RATE_LIMIT_WINDOW_SECS: '-1' },
      { TRUST_PROXY: 'maybe' },
      { RATE_LIMIT_ENABLED: 'nope' },
      { RATE_LIMIT_ROUTES: 'bad-entry' },
      { RATE_LIMIT_ROUTES: 'INVALID /v1/assets=5/60' },
      { RATE_LIMIT_ROUTES: 'GET /v1/assets=5' },
    ]) {
      expect(() => rateLimitFromEnv(bad)).toThrow();
    }
    const fakeReq = { headers: { 'x-forwarded-for': '::ffff:203.0.113.9' }, socket: { remoteAddress: '::ffff:127.0.0.1' } } as unknown as IncomingMessage;
    expect(resolveClientIp(fakeReq, false)).toBe('127.0.0.1');
    expect(resolveClientIp(fakeReq, true)).toBe('203.0.113.9');
    const lim = new TokenBucketLimiter({ defaultRule: { burst: 1, refillPerSec: 1 }, maxBuckets: 2 }, { now: () => new Date(1_000) });
    expect(lim.consume('GET /v1/assets', true, '192.0.2.1').allowed).toBe(true);
    expect(lim.consume('GET /v1/assets', true, '192.0.2.2').allowed).toBe(true);
    expect(lim.consume('GET /v1/assets', true, '192.0.2.3').allowed).toBe(true);
  });
});
