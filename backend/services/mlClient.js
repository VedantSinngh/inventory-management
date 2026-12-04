/**
 * HTTP client for the Python ML service (ml/inventory_ml/api.py).
 *
 * ML_SERVICE_URL  base URL, e.g. https://inventory-ml.onrender.com (unset = ML disabled)
 * ML_API_KEY      shared secret sent as X-API-Key
 * ML_TIMEOUT_MS   per-request timeout for interactive calls (default 8000)
 *
 * Every caller must handle MlServiceError and fall back to the statistical
 * methods: the ML service is an optional dependency, never a hard one.
 */
import logger from './logger.js';

export class MlServiceError extends Error {
  constructor(message, { status = null, detail = null, cause = null } = {}) {
    super(message);
    this.name = 'MlServiceError';
    this.status = status;
    this.detail = detail;
    this.cause = cause;
  }
}

const baseUrl = () => (process.env.ML_SERVICE_URL || '').trim().replace(/\/+$/, '');

export const isMlConfigured = () => Boolean(baseUrl());

const defaultTimeout = () => Number(process.env.ML_TIMEOUT_MS) || 8000;

async function call(path, { method = 'GET', body, timeoutMs } = {}) {
  if (!isMlConfigured()) {
    throw new MlServiceError('ML service not configured (ML_SERVICE_URL is empty)');
  }
  const url = `${baseUrl()}${path}`;
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (process.env.ML_API_KEY) headers['X-API-Key'] = process.env.ML_API_KEY;

  const started = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs ?? defaultTimeout())
    });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? `timed out after ${timeoutMs ?? defaultTimeout()}ms` : err.message;
    logger.warn('ML service unreachable', { path, reason });
    throw new MlServiceError(`ML service unreachable: ${reason}`, { cause: err });
  }

  const elapsed = Date.now() - started;
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  logger.info('ML service call', { path, status: res.status, ms: elapsed, serverMs: res.headers.get('x-process-time-ms') });

  if (!res.ok) {
    throw new MlServiceError(`ML service returned ${res.status}`, { status: res.status, detail: data?.detail ?? data });
  }
  return data;
}

export const mlClient = {
  health: (opts) => call('/health', opts),
  modelInfo: (opts) => call('/v1/model-info', opts),
  metrics: (opts) => call('/v1/metrics', opts),
  forecast: (series, { horizon = 4, level = 0.8, timeoutMs } = {}) =>
    call('/v1/forecast', { method: 'POST', body: { series, horizon, level }, timeoutMs }),
  drift: (series, { recentWeeks = 8, timeoutMs } = {}) =>
    call('/v1/drift', { method: 'POST', body: { series, recent_weeks: recentWeeks }, timeoutMs })
};

export default mlClient;
