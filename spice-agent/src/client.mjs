// REST + SSE client for the Spice Rush server. Node 22 built-ins only.
//
// REST goes through node:http(s) with a keep-alive Agent (measured ~0.1 ms faster p50 and much tighter p95 than
// fetch/undici against the local server); the long-lived SSE stream stays on fetch.

import http from 'node:http';
import https from 'node:https';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Idle keep-alive sockets are dropped after this long (below typical server/proxy keep-alive timeouts). */
const FREE_SOCKET_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 10_000;

export class ApiError extends Error {
  constructor(status, body, path) {
    super(`${status} ${path}: ${body?.code ?? ''} ${body?.error ?? JSON.stringify(body)}`);
    this.status = status;
    this.code = body?.code;
    this.body = body;
    this.retryAfterMs = body?.retryAfterMs;
  }
}

export class Client {
  constructor({ server = 'http://localhost:8080', apiKey, log = () => {} }) {
    this.server = server.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.log = log;
    this.stats = { requests: 0, byStatus: {}, byCode: {}, retries429: 0, resetRetries: 0, socketsCreated: 0 };
    const url = new URL(this.server);
    this.mod = url.protocol === 'https:' ? https : http;
    this.agent = new this.mod.Agent({ keepAlive: true, maxSockets: 16, scheduling: 'lifo', timeout: FREE_SOCKET_TIMEOUT_MS });
    const create = this.agent.createConnection.bind(this.agent);
    this.agent.createConnection = (...a) => {
      this.stats.socketsCreated++;
      const s = create(...a);
      s?.setNoDelay?.(true);
      return s;
    };
  }

  headers(extra = {}) {
    return { 'X-Api-Key': this.apiKey, Accept: 'application/json', ...extra };
  }

  /** Raw keep-alive request → { status, headers, text }. Rejects on network errors (err.reusedSocket set). */
  raw(method, path, body) {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const headers = this.headers(payload !== undefined
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {});
      const req = this.mod.request(this.server + path, { method, agent: this.agent, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`timeout ${method} ${path}`)));
      req.on('error', (e) => { e.reusedSocket = req.reusedSocket; reject(e); });
      req.end(payload);
    });
  }

  /**
   * Single HTTP attempt. Returns parsed JSON (or null) on 2xx, throws ApiError otherwise.
   * A reset on a REUSED keep-alive socket before any response means the server closed the idle connection
   * without reading the request, so one immediate retry is safe even for writes (standard keep-alive race).
   */
  async once(method, path, body) {
    let res;
    try {
      res = await this.raw(method, path, body);
    } catch (e) {
      if (!e.reusedSocket || e.code !== 'ECONNRESET') throw e;
      this.stats.resetRetries++;
      res = await this.raw(method, path, body);
    }
    const text = res.text;
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = { error: text }; }
    }
    this.stats.requests++;
    this.stats.byStatus[res.status] = (this.stats.byStatus[res.status] ?? 0) + 1;
    if (res.status < 200 || res.status >= 300) {
      const code = data?.code ?? String(res.status);
      this.stats.byCode[code] = (this.stats.byCode[code] ?? 0) + 1;
      const err = new ApiError(res.status, data, path);
      const ra = res.headers['retry-after'];
      if (!err.retryAfterMs && ra) err.retryAfterMs = Number(ra) * 1000;
      throw err;
    }
    return data;
  }

  /** Open up to n keep-alive sockets in parallel (cheap GETs) so a burst of writes skips TCP/TLS setup. */
  warm(n = 4) {
    return Promise.allSettled(Array.from({ length: n }, () => this.once('GET', '/teams/me')));
  }

  /** HTTP with retry on 429 (honoring Retry-After) and transient network/5xx errors. */
  async request(method, path, body, { retries = 3 } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(method, path, body);
      } catch (e) {
        const transient = !(e instanceof ApiError) || e.status === 429 || e.status >= 500;
        if (!transient || attempt >= retries) throw e;
        const wait = e.status === 429 ? (e.retryAfterMs ?? 1000) : 100 * 2 ** attempt;
        if (e.status === 429) this.stats.retries429++;
        this.log('warn', `retrying ${method} ${path} in ${wait}ms (${e.message})`);
        await sleep(wait);
      }
    }
  }

  /**
   * Non-idempotent writes: retry ONLY on 429 (rejected by the rate-limit filter before any processing,
   * so a retry cannot duplicate the effect). Network errors / 5xx are not retried.
   */
  async write(method, path, body, { retries = 2 } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(method, path, body);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 429 || attempt >= retries) throw e;
        const wait = e.retryAfterMs ?? 1000;
        this.stats.retries429++;
        this.log('warn', `429 on ${method} ${path}; retrying in ${wait}ms`);
        await sleep(wait);
      }
    }
  }

  me() { return this.request('GET', '/teams/me'); }
  gameState() { return this.request('GET', '/game/state'); }
  suppliers() { return this.request('GET', '/suppliers'); }
  store(id) { return this.request('GET', `/stores/${id}`); }
  leaderboard() { return this.request('GET', '/leaderboard'); }
  /** Bids are never retried automatically: the caller owns cooldown/timing. */
  bid(roundId, amount) { return this.once('POST', '/auction/bid', { roundId, amount }); }
  setPrice(storeId, price) {
    return this.request('PUT', `/stores/${storeId}/pricing`,
      { productCategory: 'PRODUCE', qualityTier: 'STANDARD', price }, { retries: 2 });
  }
  /** Contracts are not retried on uncertain failures (a timed-out POST may have succeeded); 429 is safe to retry. */
  submitContract(c, opts) {
    return this.write('POST', '/contracts', {
      supplierId: c.supplierId, storeId: c.storeId, quantityPerTick: c.quantityPerTick,
      offeredPrice: c.offeredPrice, durationTicks: c.durationTicks,
    }, opts);
  }
  cancelContract(id) { return this.write('DELETE', `/contracts/${id}`); }

  /**
   * Open the SSE stream and keep it open with backoff. Calls onEvent(name, data) for each event,
   * onOpen() after each (re)connect. Returns a stop() function; stop.drop(holdMs) aborts the current
   * connection and reconnects after holdMs (fault injection for testing).
   * A connection silent for longer than idleMs (server heartbeat is 15 s) is treated as dead.
   */
  stream(onEvent, { onOpen = () => {}, idleMs = 35_000 } = {}) {
    let stopped = false;
    let controller = null;
    let holdUntil = 0;
    const loop = async () => {
      let backoff = 500;
      while (!stopped) {
        if (Date.now() < holdUntil) await sleep(holdUntil - Date.now());
        controller = new AbortController();
        let idleTimer = null;
        const ctl = controller;
        const kick = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => { this.log('warn', `stream idle ${idleMs}ms, reconnecting`); ctl.abort(); }, idleMs);
        };
        try {
          const res = await fetch(this.server + '/stream', {
            headers: this.headers({ Accept: 'text/event-stream' }),
            signal: controller.signal,
          });
          if (res.status === 429) {
            const ra = Number(res.headers.get('retry-after') ?? 5) * 1000;
            this.log('warn', `stream 429, waiting ${ra}ms`);
            await sleep(ra);
            continue;
          }
          if (!res.ok) throw new Error(`stream HTTP ${res.status}`);
          backoff = 500;
          kick();
          onOpen();
          const decoder = new TextDecoder();
          let buf = '';
          let evName = 'message';
          let dataLines = [];
          for await (const chunk of res.body) {
            kick();
            buf += decoder.decode(chunk, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              let line = buf.slice(0, idx);
              buf = buf.slice(idx + 1);
              if (line.endsWith('\r')) line = line.slice(0, -1);
              if (line === '') {
                if (dataLines.length) {
                  const raw = dataLines.join('\n');
                  let data;
                  try { data = JSON.parse(raw); } catch { data = raw; }
                  try { onEvent(evName, data); } catch (e) { this.log('error', `event handler: ${e.stack}`); }
                }
                evName = 'message';
                dataLines = [];
              } else if (line.startsWith('event:')) {
                evName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).replace(/^ /, ''));
              }
            }
          }
          this.log('warn', 'stream ended, reconnecting');
        } catch (e) {
          if (stopped) return;
          this.log('warn', `stream error: ${e.message}; reconnect in ${backoff}ms`);
        } finally {
          clearTimeout(idleTimer);
        }
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 10_000);
      }
    };
    loop();
    const stop = () => { stopped = true; controller?.abort(); };
    stop.drop = (holdMs = 0) => { holdUntil = Date.now() + holdMs; controller?.abort(); };
    return stop;
  }
}

export class AdminClient {
  constructor({ server = 'http://localhost:8080', secret = 'changeme-local' }) {
    this.server = server.replace(/\/$/, '');
    this.secret = secret;
  }
  async request(method, path, body) {
    const res = await fetch(this.server + path, {
      method,
      headers: { 'X-Admin-Secret': this.secret, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
    if (!res.ok) throw new ApiError(res.status, typeof data === 'object' ? data : { error: data }, path);
    return data;
  }
}
