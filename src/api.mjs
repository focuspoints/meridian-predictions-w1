// predicted.gg HTTP client with strict asset_class guard and safe retry semantics.
// GET requests retry with exponential backoff; POST /v1/orders never blind-retries
// to avoid duplicate fills on ambiguous network failures.

import { ASSET_CLASS } from './config.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function createApiClient({ baseUrl, apiKey, timeoutMs = 20_000 }) {
  const cleanBase = baseUrl.replace(/\/+$/, '');

  async function requestOnce(method, path, bodyObj = null) {
    const res = await fetch(`${cleanBase}${path}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return JSON.parse(text);
  }

  return {
    async get(path, maxRetries = 3) {
      let lastErr;
      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        try {
          return await requestOnce('GET', path);
        } catch (err) {
          lastErr = err;
          const retryable = !err.status || err.status === 429 || err.status >= 500;
          if (!retryable || attempt === maxRetries - 1) throw err;
          await sleep(500 * (2 ** attempt));
        }
      }
      throw lastErr;
    },

    async postOrder(orderRequest) {
      // Defense-in-depth: never allow a non-prediction live order to leave this client.
      if (orderRequest.asset_class !== ASSET_CLASS) {
        throw new Error(`Refused non-prediction live order: asset_class=${orderRequest.asset_class}`);
      }
      if (!/^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/.test(String(orderRequest.client_order_id || ''))) {
        throw new Error(`Refused untagged order: client_order_id=${orderRequest.client_order_id}`);
      }
      return requestOnce('POST', '/v1/orders', orderRequest);
    },
  };
}
