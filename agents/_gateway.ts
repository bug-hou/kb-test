/**
 * KB 网关诊断模块（文件名 `_` 前缀，不会被路由扫描注册）。
 *
 * 背景：context.kb.search 底层是 fetch(`${KB_API_BASE}/search`)，
 * 522 说明网关返回了 HTTP 522「源站连接超时」。本模块做两件事：
 * 1. resolveKbGateway —— 按 SDK 同一套逻辑还原实际使用的网关地址与关键参数；
 * 2. installKbGatewayInterceptor —— 包装 globalThis.fetch，拦截发往 KB 网关的
 *    每一次真实请求/响应，完整记录请求头、请求体、状态码、响应头、响应体，
 *    不消费响应体（用 clone），从而不影响 SDK 后续读取。
 */

type AnyRecord = Record<string, any>;

export interface GatewayRequestLog {
  ts: string;
  url: string;
  method: string;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  status: number | null;
  statusText: string | null;
  responseHeaders: Record<string, string>;
  responseBody: string | null;
  durationMs: number;
  error: string | null;
}

export interface KbGatewayConfig {
  /** 显式配置的 KB_API_BASE 原始值（未填则空） */
  explicitBase: string;
  /** SDK 最终实际使用的网关 base URL */
  resolvedBase: string;
  site: string;
  apiEnv: string;
  projectId: string;
  kbStoreId: string;
  hasToken: boolean;
  tokenEnvKey: string;
}

/** 与 SDK server.mjs 中的 KB_API_BASES / SITE_ALIASES 保持一致。 */
const KB_API_BASES: Record<string, Record<string, string>> = {
  test: { china: 'https://eo-test.qcloud.com/v1/kb', global: 'https://test-api.edgeone.ai/v1/kb' },
  production: { china: 'https://pages-api.cloud.tencent.com/v1/kb', global: 'https://pages-api.edgeone.ai/v1/kb' },
  pre: { china: 'https://pages-api-pre.cloud.tencent.com/v1/kb', global: 'https://pre-api.edgeone.ai/v1/kb' },
};
const SITE_ALIASES: Record<string, string> = {
  china: 'china', domestic: 'china', cn: 'china',
  global: 'global', intl: 'global', overseas: 'global',
};
const PRODUCTION_TOKEN_PREFIX = 'sandbox.v1.';

function envOf(context: unknown): AnyRecord {
  const env = (context as AnyRecord)?.env;
  return env && typeof env === 'object' ? env : {};
}
function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}
function normalizeKbApiBase(apiBase: string): string {
  const trimmed = apiBase.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return trimmed; // 非法值，SDK 会抛错；这里原样返回便于展示
  if (trimmed.endsWith('/v1/kb')) return trimmed;
  if (trimmed.endsWith('/v1')) return `${trimmed}/kb`;
  return `${trimmed}/v1/kb`;
}

/** 按 SDK resolveKbApiBase 的逻辑还原实际网关地址与关键参数。 */
export function resolveKbGateway(context: unknown): KbGatewayConfig {
  const env = envOf(context);
  const explicitBase = firstNonEmpty(env.KB_API_BASE);

  const site = firstNonEmpty(env.SANDBOX_SITE, env.EDGEONE_PAGES_API_REGION);
  const normalizedSite = SITE_ALIASES[site.toLowerCase()] || 'china';

  const tokenEnvKey = firstNonEmpty(env.PAGES_SANDBOX_SEALED_TOKEN)
    ? 'PAGES_SANDBOX_SEALED_TOKEN'
    : firstNonEmpty(env.EDGEONE_PAGES_API_TOKEN)
      ? 'EDGEONE_PAGES_API_TOKEN'
      : '';
  const authToken = tokenEnvKey ? env[tokenEnvKey] : '';

  const explicitApiEnv = firstNonEmpty(env.SANDBOX_API_ENV, env.API_ENV).toLowerCase();
  const apiEnv =
    explicitApiEnv === 'test' || explicitApiEnv === 'production' || explicitApiEnv === 'pre'
      ? explicitApiEnv
      : authToken.startsWith(PRODUCTION_TOKEN_PREFIX)
        ? 'production'
        : 'test';

  const resolvedBase = explicitBase
    ? normalizeKbApiBase(explicitBase)
    : KB_API_BASES[apiEnv]?.[normalizedSite] ?? '';

  return {
    explicitBase,
    resolvedBase,
    site: normalizedSite,
    apiEnv,
    projectId: firstNonEmpty(env.ProjectId, env.PROJECT_ID, env.EDGEONE_PROJECT_ID, env.PAGES_PROJECT_ID),
    kbStoreId: firstNonEmpty(env.KB_STORE_ID),
    hasToken: !!authToken,
    tokenEnvKey,
  };
}

/** 判断 URL 是否发往 KB 网关（/v1/kb 或 /kb/search）。 */
export function isKbGatewayUrl(url: string): boolean {
  return /\/v1\/kb(\/|$)/.test(url) || /\/kb\/search/.test(url);
}

/** 列出全部候选网关 base（去重，resolvedBase 排最前）。 */
export function listCandidateGateways(resolvedBase: string): string[] {
  const all = [
    resolvedBase,
    KB_API_BASES.test.china,
    KB_API_BASES.test.global,
    KB_API_BASES.production.china,
    KB_API_BASES.production.global,
    KB_API_BASES.pre.china,
    KB_API_BASES.pre.global,
  ].filter(Boolean);
  return Array.from(new Set(all));
}

/** 从 env 提取用于探测的 auth token（仅内部探测用，绝不写入日志）。 */
function getAuthToken(context: unknown): string {
  const env = envOf(context);
  return firstNonEmpty(env.PAGES_SANDBOX_SEALED_TOKEN, env.EDGEONE_PAGES_API_TOKEN);
}

export interface GatewayProbeResult {
  base: string;
  url: string;
  ok: boolean;
  status: number | null;
  durationMs: number;
  error: string | null;
  responseBody: string | null;
  requestId: string | null;
}

function extractRequestId(headers: unknown, bodyText: string | null): string | null {
  const headerIds: string[] = [];
  if (headers && typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      if (/x-request-id|x-trace-id|request-id/i.test(key)) headerIds.push(value);
    });
  }
  if (bodyText) {
    try {
      const body = JSON.parse(bodyText) as AnyRecord;
      const fromBody = firstNonEmpty(
        body.requestId, body.request_id, body.RequestId,
        body.Data?.requestId, body.Data?.request_id,
        body.data?.requestId, body.data?.request_id,
      );
      if (fromBody) headerIds.unshift(fromBody);
    } catch {
      /* ignore */
    }
  }
  return firstNonEmpty(...headerIds);
}

/**
 * 并发探测所有候选网关（每个 10s 超时），用于 522 时判断是单个源站问题还是全部不可达。
 * 复用与 SDK 一致的请求体与鉴权头；结果只回显状态/耗时/响应片段，不含 token。
 */
export async function probeGateways(
  context: unknown,
  params: { query: string; topK?: number; rerank?: boolean; kbId?: string },
  onLog?: (log: GatewayRequestLog) => void,
): Promise<GatewayProbeResult[]> {
  const token = getAuthToken(context);
  const gateway = resolveKbGateway(context);
  const candidates = listCandidateGateways(gateway.resolvedBase);
  const projectId = gateway.projectId;
  const kbId = params.kbId || gateway.kbStoreId;

  const results = await Promise.all(
    candidates.map(async (base) => {
      const url = `${base}/search`;
      const started = Date.now();
      const body = JSON.stringify({
        Query: params.query,
        TopK: params.topK ?? 5,
        Rerank: params.rerank ?? true,
        ProjectId: projectId,
        ...(kbId ? { KbId: kbId } : {}),
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body,
          signal: controller.signal,
        });
        const durationMs = Date.now() - started;
        const text = await resp.text().catch(() => '');
        const requestId = extractRequestId(resp.headers, text);
        onLog?.({
          ts: new Date().toISOString(),
          url, method: 'POST',
          requestHeaders: { Authorization: 'Bearer <redacted>', 'Content-Type': 'application/json' },
          requestBody: body,
          status: resp.status,
          statusText: resp.statusText ?? null,
          responseHeaders: collectHeaders(resp.headers),
          responseBody: text,
          durationMs,
          error: null,
        });
        return {
          base, url, ok: resp.ok, status: resp.status, durationMs, error: null,
          responseBody: text.replace(/\s+/g, ' ').slice(0, 300) || null,
          requestId,
        };
      } catch (error) {
        const durationMs = Date.now() - started;
        onLog?.({
          ts: new Date().toISOString(),
          url, method: 'POST',
          requestHeaders: { Authorization: 'Bearer <redacted>', 'Content-Type': 'application/json' },
          requestBody: body,
          status: null, statusText: null,
          responseHeaders: {},
          responseBody: null,
          durationMs,
          error: String((error as Error)?.message ?? error),
        });
        return {
          base, url, ok: false, status: null, durationMs,
          error: String((error as Error)?.message ?? error),
          responseBody: null, requestId: null,
        };
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  return results;
}

/** 从单条网关日志里提取 requestId（响应头或响应体）。 */
export function requestIdFromLog(log: GatewayRequestLog): string | null {
  return extractRequestId(log.responseHeaders, log.responseBody);
}

/** 头部脱敏：Authorization 只保留前缀 + 长度，其余原样。 */
function redactHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers as AnyRecord)) {
    if (/^authorization$/i.test(key) && typeof value === 'string') {
      const token = value.replace(/^bearer\s+/i, '');
      out[key] = `Bearer <redacted len=${token.length}>`;
    } else {
      out[key] = String(value);
    }
  }
  return out;
}

function collectHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  return redactHeaders(headers);
}

/**
 * 包装 globalThis.fetch，拦截 KB 网关请求并逐条回调 onLog。
 * 返回一个 restore 函数用于卸载。不匹配 KB 网关的请求原样透传。
 */
export function installKbGatewayInterceptor(onLog: (log: GatewayRequestLog) => void): () => void {
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch !== 'function') return () => {};

  globalThis.fetch = async (input: any, init?: any): Promise<any> => {
    const url = typeof input === 'string' ? input : (input?.url ?? input?.href ?? String(input));
    if (!isKbGatewayUrl(url)) {
      return originalFetch.call(globalThis, input, init);
    }

    const method = String(init?.method ?? 'GET').toUpperCase();
    const started = Date.now();
    const requestHeaders = redactHeaders(init?.headers);
    const requestBody = typeof init?.body === 'string' ? init.body : init?.body ? String(init.body) : null;

    try {
      const resp = await originalFetch.call(globalThis, input, init);
      const durationMs = Date.now() - started;
      let responseBody: string | null = null;
      try {
        // 用 clone 读取，不消费原始响应体
        responseBody = await (resp.clone ? resp.clone().text() : resp.text());
      } catch {
        responseBody = null;
      }
      onLog({
        ts: new Date().toISOString(),
        url, method, requestHeaders, requestBody,
        status: resp.status,
        statusText: resp.statusText ?? null,
        responseHeaders: collectHeaders(resp.headers),
        responseBody,
        durationMs,
        error: null,
      });
      return resp;
    } catch (error) {
      onLog({
        ts: new Date().toISOString(),
        url, method, requestHeaders, requestBody,
        status: null,
        statusText: null,
        responseHeaders: {},
        responseBody: null,
        durationMs: Date.now() - started,
        error: String((error as Error)?.message ?? error),
      });
      throw error;
    }
  };

  return () => {
    globalThis.fetch = originalFetch;
  };
}
