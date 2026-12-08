/**
 * src/server/gemini-client.js
 * Zero-dependency Gemini REST Client (Google AI Studio + Vertex AI Express Mode)
 * with Draft-07 -> OpenAPI responseSchema conversion and free-tier RPM pacing.
 */

import { parseJsonResponseText } from '../core/llm-ad-parser.js';
import { parseRetryAfterMs } from '../core/over-api.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
export const SUPPORTED_GEMINI_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-2.0-flash'
];

export const AI_STUDIO_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
export const VERTEX_EXPRESS_BASE_URL = 'https://aiplatform.googleapis.com/v1/publishers/google/models';

const RATE_LIMIT_RE = /429|RESOURCE_EXHAUSTED|rate[\s_-]?limit|quota[\s_-]?exceeded/i;
const INVALID_MODEL_RE = /model.*(?:not\s+found|not\s+supported|does\s+not\s+exist)|invalid\s+model|unknown\s+model/i;
const AUTH_KEY_ERROR_RE = /api[ _-]?key|key[ _-]?not[ _-]?valid|invalid[ _-]?key|unauthenticated|permission[ _-]?denied|unsupported.*key/i;

const SCHEMA_TYPE_MAP = {
  object: 'OBJECT',
  array: 'ARRAY',
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN'
};

/**
 * Converts a Draft-07 JSON Schema object into an OpenAPI-3.0-compatible
 * Gemini `responseSchema` (uppercase types, `nullable: true` instead of type unions).
 * @param {any} jsonSchema
 * @returns {any}
 */
export function toGeminiResponseSchema(jsonSchema) {
  if (!jsonSchema || typeof jsonSchema !== 'object' || Array.isArray(jsonSchema)) {
    return null;
  }

  /** @type {Record<string, any>} */
  const out = {};

  if (Array.isArray(jsonSchema.type)) {
    const nonNull = jsonSchema.type.filter((t) => String(t).toLowerCase() !== 'null');
    if (jsonSchema.type.some((t) => String(t).toLowerCase() === 'null')) {
      out.nullable = true;
    }
    if (nonNull.length > 0) {
      const primary = String(nonNull[0]).toLowerCase();
      out.type = SCHEMA_TYPE_MAP[primary] || primary.toUpperCase();
    }
  } else if (typeof jsonSchema.type === 'string' && jsonSchema.type.trim()) {
    const lower = jsonSchema.type.trim().toLowerCase();
    out.type = SCHEMA_TYPE_MAP[lower] || lower.toUpperCase();
  }

  if (typeof jsonSchema.description === 'string' && jsonSchema.description) {
    out.description = jsonSchema.description;
  }
  if (Array.isArray(jsonSchema.enum)) {
    out.enum = jsonSchema.enum.slice();
  }
  if (Array.isArray(jsonSchema.required)) {
    out.required = jsonSchema.required.slice();
  }
  if (typeof jsonSchema.minimum === 'number' && Number.isFinite(jsonSchema.minimum)) {
    out.minimum = jsonSchema.minimum;
  }
  if (typeof jsonSchema.maximum === 'number' && Number.isFinite(jsonSchema.maximum)) {
    out.maximum = jsonSchema.maximum;
  }

  if (jsonSchema.properties && typeof jsonSchema.properties === 'object') {
    /** @type {Record<string, any>} */
    const props = {};
    for (const [k, v] of Object.entries(jsonSchema.properties)) {
      const converted = toGeminiResponseSchema(v);
      if (converted) props[k] = converted;
    }
    out.properties = props;
  }

  if (jsonSchema.items && typeof jsonSchema.items === 'object') {
    const convertedItems = toGeminiResponseSchema(jsonSchema.items);
    if (convertedItems) out.items = convertedItems;
  }

  return out;
}

/**
 * Maps internal `agy` CLI model aliases or `'default'` to a public Gemini API model ID.
 * @param {unknown} requestedModel
 * @param {string} [defaultModel]
 * @returns {string}
 */
export function resolveGeminiModel(requestedModel, defaultModel = DEFAULT_GEMINI_MODEL) {
  const fallback = typeof defaultModel === 'string' && defaultModel.trim()
    ? defaultModel.trim()
    : DEFAULT_GEMINI_MODEL;
  const trimmed = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (!trimmed || trimmed === 'default') return fallback;
  if (/^gemini-4-/i.test(trimmed) || /^gemini-3\.8-/i.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * Resolves deterministic LLM provider selection (`gemini-api` vs `agy-cli`).
 * @param {object} [options]
 * @returns {{ provider: 'gemini-api' | 'agy-cli', apiKey: string }}
 */
export function resolveLlmProviderConfig(options = {}) {
  const opts = options || {};
  if (opts.geminiClient) {
    return {
      provider: 'gemini-api',
      apiKey: String(opts.geminiClient.apiKey || 'injected')
    };
  }

  const rawProvider = String(opts.provider ?? opts.llmProvider ?? process.env.LLM_PROVIDER ?? 'auto')
    .trim()
    .toLowerCase();

  if (rawProvider === 'agy-cli' || rawProvider === 'agy') {
    return { provider: 'agy-cli', apiKey: '' };
  }

  if (rawProvider === 'gemini-api' || rawProvider === 'gemini') {
    const apiKey = String(opts.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
    return { provider: 'gemini-api', apiKey };
  }

  if (opts.geminiApiKey !== undefined) {
    const explicitKey = String(opts.geminiApiKey || '').trim();
    return explicitKey
      ? { provider: 'gemini-api', apiKey: explicitKey }
      : { provider: 'agy-cli', apiKey: '' };
  }

  // Keep existing agy-pool / agy-location-reconciler tests deterministic when agyBin is explicitly configured
  if (opts.agyBin !== undefined) {
    return { provider: 'agy-cli', apiKey: '' };
  }

  const envKey = String(process.env.GEMINI_API_KEY || '').trim();
  return envKey
    ? { provider: 'gemini-api', apiKey: envKey }
    : { provider: 'agy-cli', apiKey: '' };
}

/**
 * Serialized RPM pacer that guarantees minimum spacing between request starts
 * and aborts immediately when a caller's AbortSignal triggers.
 * @param {{ rpm?: number, nowMsImpl?: () => number, sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void> }} [options]
 */
export function createRpmPacer(options = {}) {
  const opts = options || {};
  const rawRpm = opts.rpm !== undefined ? Number(opts.rpm) : 10;
  const rpm = Number.isFinite(rawRpm) && rawRpm >= 0 ? rawRpm : 10;
  const minIntervalMs = rpm > 0 ? Math.ceil(60000 / rpm) : 0;
  const nowMsFn = opts.nowMsImpl || (() => Date.now());

  function defaultSleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        if (typeof signal?.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
      };
      const timer = setTimeout(() => {
        if (typeof signal?.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, ms);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      if (typeof signal?.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  const sleepFn = opts.sleepImpl || defaultSleep;
  let chain = Promise.resolve();
  let lastStartMs = 0;

  /**
   * Races a queued promise against an AbortSignal so cancelled requests do not wait in line.
   * @param {Promise<void>} promise
   * @param {AbortSignal} [signal]
   */
  function raceWithAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  function acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
    }
    if (minIntervalMs <= 0) {
      return Promise.resolve();
    }

    const turn = chain.then(async () => {
      if (signal?.aborted) {
        throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
      }
      const now = nowMsFn();
      const waitMs = lastStartMs > 0 ? Math.max(0, (lastStartMs + minIntervalMs) - now) : 0;
      if (waitMs > 0) {
        await sleepFn(waitMs, signal);
      }
      if (signal?.aborted) {
        throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
      }
      lastStartMs = nowMsFn();
    });

    chain = turn.catch((err) => {
      void err;
    });

    return raceWithAbort(turn, signal);
  }

  return {
    rpm,
    minIntervalMs,
    acquire
  };
}

/**
 * Extracts concatenated text from non-thought candidate parts.
 * @param {any} responseJson
 * @returns {string}
 */
function extractCandidateText(responseJson) {
  const parts = responseJson?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  const chunks = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.thought === true) continue;
    if (typeof part.text === 'string') {
      chunks.push(part.text);
    }
  }
  return chunks.join('');
}

/**
 * Creates a direct Gemini REST client supporting both AI Studio and Vertex AI Express Mode.
 * @param {object} [options]
 */
export function createGeminiClient(options = {}) {
  const opts = options || {};
  const apiKey = String(opts.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
  const rawBackend = String(opts.backend ?? process.env.GEMINI_API_BACKEND ?? 'auto').trim().toLowerCase();
  const configuredBackend = (rawBackend === 'ai-studio' || rawBackend === 'vertex-express') ? rawBackend : 'auto';
  /** @type {'ai-studio' | 'vertex-express' | null} */
  let resolvedBackend = configuredBackend === 'auto' ? null : configuredBackend;

  const rawDefaultModel = String(opts.defaultModel ?? process.env.GEMINI_API_MODEL ?? DEFAULT_GEMINI_MODEL).trim();
  const defaultModel = rawDefaultModel || DEFAULT_GEMINI_MODEL;

  const rawRpm = opts.rpm !== undefined
    ? Number(opts.rpm)
    : (process.env.GEMINI_API_RPM !== undefined ? Number(process.env.GEMINI_API_RPM) : 10);
  const rpm = Number.isFinite(rawRpm) && rawRpm >= 0 ? rawRpm : 10;

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const logger = opts.logger || null;
  const pacer = createRpmPacer({
    rpm,
    nowMsImpl: opts.nowMsImpl,
    sleepImpl: opts.sleepImpl
  });

  function isConfigured() {
    return Boolean(apiKey);
  }

  function getBackend() {
    return resolvedBackend || configuredBackend;
  }

  async function callBackend({ backendName, targetModel, body, timeoutMs, signal }) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, error: 'fetch is unavailable' };
    }

    const baseUrl = backendName === 'vertex-express' ? VERTEX_EXPRESS_BASE_URL : AI_STUDIO_BASE_URL;
    const url = `${baseUrl}/${encodeURIComponent(targetModel)}:generateContent`;

    const reqController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reqController.abort();
    }, Math.max(1000, Number(timeoutMs) || 45000));
    if (typeof timer.unref === 'function') timer.unref();

    const onCallerAbort = () => {
      reqController.abort();
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        return { ok: false, cancelled: true, error: 'Request aborted' };
      }
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(body),
        signal: reqController.signal
      });

      if (!resp.ok) {
        const errRaw = await resp.text().catch((readErr) => {
          logger?.debug?.('gemini-client', 'error_body_read_failed', { error: readErr?.message || String(readErr) });
          return '';
        });
        let errMsg = errRaw;
        try {
          const parsedErr = errRaw ? JSON.parse(errRaw) : null;
          errMsg = parsedErr?.error?.message || parsedErr?.message || errRaw;
        } catch (parseErr) {
          void parseErr;
        }
        errMsg = String(errMsg || `HTTP ${resp.status}`).trim();

        const retryAfterMs = resp.status === 429 ? parseRetryAfterMs(resp, 60000) : null;
        const rateLimited = resp.status === 429 || RATE_LIMIT_RE.test(errMsg);
        const invalidModel = !rateLimited && (resp.status === 404 || (resp.status === 400 && INVALID_MODEL_RE.test(errMsg)));
        const authError = !rateLimited && !invalidModel && (
          resp.status === 401 || resp.status === 403 || (resp.status === 400 && AUTH_KEY_ERROR_RE.test(errMsg))
        );

        return {
          ok: false,
          statusCode: resp.status,
          rateLimited,
          retryAfterMs,
          invalidModel,
          authError,
          backend: backendName,
          error: errMsg
        };
      }

      const respJson = await resp.json().catch((jsonErr) => {
        logger?.warn?.('gemini-client', 'response_json_decode_failed', { error: jsonErr?.message || String(jsonErr) });
        return null;
      });
      const rawText = extractCandidateText(respJson);
      const parsed = parseJsonResponseText(rawText);
      if (!parsed || typeof parsed !== 'object') {
        return {
          ok: false,
          statusCode: resp.status,
          backend: backendName,
          rawText,
          error: 'Could not parse JSON from Gemini response'
        };
      }

      resolvedBackend = backendName;
      return {
        ok: true,
        data: parsed,
        rawText,
        model: targetModel,
        backend: backendName
      };
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, cancelled: true, error: 'Request aborted' };
      }
      if (timedOut || err?.name === 'AbortError') {
        return { ok: false, error: `Gemini API request timed out after ${Math.round((Number(timeoutMs) || 45000) / 1000)}s` };
      }
      return { ok: false, error: err?.message || String(err) };
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  /**
   * Generates a structured JSON object using Gemini `generateContent`.
   * @param {{ prompt: string, schema?: any, model?: string, timeoutMs?: number, signal?: AbortSignal }} reqOpts
   */
  async function generateJson(reqOpts) {
    const r = /** @type {{ prompt?: string, schema?: any, model?: string, timeoutMs?: number, signal?: AbortSignal }} */ (reqOpts || {});
    if (!isConfigured()) {
      return { ok: false, authError: true, statusCode: 401, error: 'GEMINI_API_KEY is not configured' };
    }

    const targetModel = resolveGeminiModel(r.model, defaultModel);
    const responseSchema = r.schema ? toGeminiResponseSchema(r.schema) : null;
    const timeoutMs = Math.max(1000, Number(r.timeoutMs) || 45000);
    const signal = r.signal;

    try {
      await pacer.acquire(signal);
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        return { ok: false, cancelled: true, error: 'Request aborted' };
      }
      return { ok: false, error: err?.message || String(err) };
    }

    const body = {
      contents: [{ role: 'user', parts: [{ text: String(r.prompt || '') }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
        ...(responseSchema ? { responseSchema } : {})
      }
    };

    const primaryBackend = resolvedBackend || (configuredBackend === 'vertex-express' ? 'vertex-express' : 'ai-studio');
    const primaryRes = await callBackend({
      backendName: primaryBackend,
      targetModel,
      body,
      timeoutMs,
      signal
    });

    if (
      !primaryRes.ok &&
      !primaryRes.cancelled &&
      configuredBackend === 'auto' &&
      primaryBackend === 'ai-studio' &&
      primaryRes.authError &&
      apiKey.startsWith('AQ.')
    ) {
      logger?.info?.('gemini-client', 'auto_fallback_vertex_express', {
        statusCode: primaryRes.statusCode || null
      });
      try {
        await pacer.acquire(signal);
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          return { ok: false, cancelled: true, error: 'Request aborted' };
        }
        return { ok: false, error: err?.message || String(err) };
      }
      return callBackend({
        backendName: 'vertex-express',
        targetModel,
        body,
        timeoutMs,
        signal
      });
    }

    return primaryRes;
  }

  return {
    apiKey,
    defaultModel,
    rpm,
    isConfigured,
    getBackend,
    generateJson
  };
}

export default {
  DEFAULT_GEMINI_MODEL,
  SUPPORTED_GEMINI_MODELS,
  AI_STUDIO_BASE_URL,
  VERTEX_EXPRESS_BASE_URL,
  toGeminiResponseSchema,
  resolveGeminiModel,
  resolveLlmProviderConfig,
  createRpmPacer,
  createGeminiClient
};
