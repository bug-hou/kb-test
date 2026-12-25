/**
 * KB search 测试公共模块。
 *
 * 文件名以 `_` 开头：Makers Agent 路由扫描会跳过 `_` 前缀文件，
 * 因此本文件只作为共享模块被 search.ts import，不会注册成路由。
 *
 * 设计要点：
 * - 只调用 `context.kb.search`。
 * - 只做探测、调用与结果断言，不引入任何第三方依赖，保证 basic 框架零依赖可直接部署。
 * - 不回显 token / env 值，诊断信息只给「是否存在」与非敏感字段。
 */

import { Tracer, dumpError } from './_trace';

type AnyRecord = Record<string, any>;

export const MAX_QUERY_LENGTH = 2000;
export const DEFAULT_QUERY = 'EdgeOne Makers 是什么？';

export interface KbSearchOptions {
  topK?: number;
  rerank?: boolean;
  kbId?: string;
}

export interface KbHit {
  Content: string;
  Score: number;
  DocId: string;
  FileName: string;
  ChunkIndex: number;
}

export interface KbSearchResult {
  Hits: KbHit[];
  Reranked: boolean;
}

/** 被测方法的调用签名风格。默认 (query, options)；single-object 用于兼容单参数对象形式。 */
export type CallStyle = 'two-args' | 'single-object';

export interface SearchInput {
  query: string;
  options: KbSearchOptions;
  callStyle: CallStyle;
  /** 输入校验问题；非空时调用方应直接返回，不要发起检索。 */
  errors: string[];
  /** 是否使用了默认样例 query（未显式传 query）。 */
  usedDefaultQuery: boolean;
}

export interface ErrorInfo {
  name: string;
  message: string;
  code?: unknown;
  status?: unknown;
  operation?: unknown;
  requestId?: unknown;
  /** 完整错误对象转储（含 stack、cause 与 SDK 附加字段），便于定位 522 等网络错误。 */
  raw?: unknown;
}

export interface HitPreview {
  Content: string;
  ContentLength: number | null;
  Score: unknown;
  DocId: unknown;
  FileName: unknown;
  ChunkIndex: unknown;
}

export interface ValidationReport {
  valid: boolean;
  problems: string[];
  hitCount: number;
  reranked: boolean | null;
  scoreRange: [number, number] | null;
  hitsPreview: HitPreview[];
}

export interface SearchReport {
  ok: boolean;
  request: { query: string; options: KbSearchOptions; callStyle: CallStyle };
  durationMs: number;
  /** 原始返回，供断言/比对；结构异常时可能为 null。 */
  result: KbSearchResult | null;
  validation: ValidationReport;
  error: ErrorInfo | null;
}

export interface ProbeReport {
  /** context.kb.search 是否为可调用函数。 */
  available: boolean;
  kbKeys: string[];
  env: EnvDiagnostics;
  reason?: string;
}

export interface EnvDiagnostics {
  nodeEnv?: string;
  apiEnv?: string;
  kbApiBase?: string;
  projectIdKey?: string;
  hasProjectId: boolean;
  hasKbStoreId: boolean;
  hasKbApiBase: boolean;
  hasAuthToken: boolean;
}

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as AnyRecord)
    : {};
}

function messageOf(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

function normalizeError(error: unknown): ErrorInfo {
  if (error instanceof Error) {
    const extra = error as AnyRecord;
    return {
      name: error.name || 'Error',
      message: error.message,
      code: extra.code ?? extra.businessCode,
      status: extra.status,
      operation: extra.operation,
      requestId: extra.requestId,
      raw: dumpError(error),
    };
  }
  return { name: 'NonErrorThrown', message: messageOf(error), raw: dumpError(error) };
}

/**
 * 读取 context.kb。它是惰性 getter，首次访问会构造客户端并可能抛错（如 token/ProjectId 缺失），
 * 因此必须包 try/catch，不能影响整个请求。
 */
function getKb(context: unknown): { kb: AnyRecord | null; error?: string } {
  try {
    const kb = (context as AnyRecord)?.kb;
    return { kb: kb && typeof kb === 'object' ? (kb as AnyRecord) : null };
  } catch (error) {
    return { kb: null, error: messageOf(error) };
  }
}

function unavailableReason(kb: AnyRecord | null, error?: string): string | undefined {
  if (error) return `context.kb init failed: ${error}`;
  if (!kb) return 'context.kb is not available';
  if (typeof kb.search !== 'function') return 'context.kb.search is not a function';
  return undefined;
}

/** 只列属性名与描述符类型，不读取属性值，避免触发惰性 getter / 泄露 env。 */
function describeKeys(value: unknown): string[] {
  try {
    const target = asRecord(value);
    return Object.keys(target).map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      return descriptor?.get ? `${key}:getter` : `${key}:${typeof descriptor?.value}`;
    });
  } catch {
    return [];
  }
}

function envDiagnostics(context: unknown): EnvDiagnostics {
  const env = asRecord((context as AnyRecord)?.env);
  const nonEmpty = (key: string) => typeof env[key] === 'string' && env[key].length > 0;
  const projectIdKeys = ['ProjectId', 'PROJECT_ID', 'EDGEONE_PROJECT_ID', 'PAGES_PROJECT_ID'];
  return {
    nodeEnv: nonEmpty('NODE_ENV') ? env.NODE_ENV : undefined,
    apiEnv: nonEmpty('API_ENV') ? env.API_ENV : undefined,
    kbApiBase: nonEmpty('KB_API_BASE') ? env.KB_API_BASE : undefined,
    projectIdKey: projectIdKeys.find(nonEmpty),
    hasProjectId: projectIdKeys.some(nonEmpty),
    hasKbStoreId: nonEmpty('KB_STORE_ID'),
    hasKbApiBase: nonEmpty('KB_API_BASE'),
    // 只判断存在性，绝不回显 token 内容
    hasAuthToken: ['PAGES_SANDBOX_SEALED_TOKEN', 'EDGEONE_PAGES_API_TOKEN'].some(nonEmpty),
  };
}

/** 不发起检索，只确认 context.kb.search 是否可用。 */
export function inspectContext(context: unknown, tracer?: Tracer): ProbeReport {
  tracer?.log('inspectContext', '开始探测 context.kb 与运行环境');
  const { kb, error } = getKb(context);
  const reason = unavailableReason(kb, error);
  const env = envDiagnostics(context);
  const kbKeys = describeKeys(kb);
  tracer?.log('inspectContext', 'context.kb 探测结果', {
    available: reason === undefined,
    reason: reason ?? null,
    kbKeys,
    env,
    getKbError: error ?? null,
  });
  return { available: reason === undefined, kbKeys, env, reason };
}

function emptyValidation(): ValidationReport {
  return { valid: false, problems: ['no result'], hitCount: 0, reranked: null, scoreRange: null, hitsPreview: [] };
}

/**
 * 按平台契约校验返回结构：
 * { Hits: [{ Content, Score, DocId, FileName, ChunkIndex }], Reranked }
 * 校验不通过的每一项都记录到 problems，便于直接定位是哪个字段出问题。
 */
export function validateResult(result: unknown): ValidationReport {
  const problems: string[] = [];
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { ...emptyValidation(), problems: ['result is not a plain object'] };
  }
  const record = result as AnyRecord;
  const rawHits = record.Hits;
  if (!Array.isArray(rawHits)) problems.push('Hits is not an array');
  if (typeof record.Reranked !== 'boolean') problems.push('Reranked is not a boolean');

  const hits: AnyRecord[] = Array.isArray(rawHits) ? rawHits : [];
  const scores: number[] = [];
  hits.forEach((hit, index) => {
    if (!hit || typeof hit !== 'object' || Array.isArray(hit)) {
      problems.push(`Hits[${index}] is not an object`);
      return;
    }
    if (typeof hit.Content !== 'string') problems.push(`Hits[${index}].Content is not a string`);
    if (typeof hit.Score !== 'number' || !Number.isFinite(hit.Score)) {
      problems.push(`Hits[${index}].Score is not a finite number`);
    } else {
      scores.push(hit.Score);
    }
    if (typeof hit.DocId !== 'string') problems.push(`Hits[${index}].DocId is not a string`);
    if (typeof hit.FileName !== 'string') problems.push(`Hits[${index}].FileName is not a string`);
    if (typeof hit.ChunkIndex !== 'number' || !Number.isInteger(hit.ChunkIndex)) {
      problems.push(`Hits[${index}].ChunkIndex is not an integer`);
    }
  });

  return {
    valid: problems.length === 0,
    problems,
    hitCount: hits.length,
    reranked: typeof record.Reranked === 'boolean' ? record.Reranked : null,
    scoreRange: scores.length ? [Math.min(...scores), Math.max(...scores)] : null,
    hitsPreview: hits.map((hit) => ({
      Content: truncate(typeof hit.Content === 'string' ? hit.Content : String(hit.Content ?? ''), 300),
      ContentLength: typeof hit.Content === 'string' ? hit.Content.length : null,
      Score: hit.Score,
      DocId: hit.DocId,
      FileName: hit.FileName,
      ChunkIndex: hit.ChunkIndex,
    })),
  };
}

/** 执行一次检索，返回可直接断言的结构化报告。任何异常都转成 error 字段，不抛出。 */
export async function runSearch(
  context: unknown,
  input: SearchInput,
  options: { logErrors?: boolean; tracer?: Tracer } = {},
): Promise<SearchReport> {
  const tracer = options.tracer;
  const request = { query: input.query, options: input.options, callStyle: input.callStyle };
  tracer?.log('runSearch', '开始执行 kb.search', { query: input.query, options: input.options, callStyle: input.callStyle });

  const { kb, error: initError } = getKb(context);
  const reason = unavailableReason(kb, initError);
  if (!kb || reason) {
    tracer?.error('runSearch', 'context.kb 不可用，未发起检索', { reason: reason ?? 'unknown', initError: initError ?? null });
    return {
      ok: false,
      request,
      durationMs: 0,
      result: null,
      validation: emptyValidation(),
      error: { name: 'KB_SEARCH_NOT_AVAILABLE', message: reason ?? 'context.kb is not available' },
    };
  }

  const started = Date.now();
  try {
    tracer?.log('kb.search', '调用 context.kb.search（发起上游请求）', {
      callStyle: input.callStyle,
      topK: input.options.topK,
      rerank: input.options.rerank,
      kbId: input.options.kbId,
    });
    const raw =
      input.callStyle === 'single-object'
        ? await kb.search({ query: input.query, ...input.options })
        : await kb.search(input.query, input.options);
    const durationMs = Date.now() - started;
    const validation = validateResult(raw);
    tracer?.log('kb.search', 'kb.search 返回', {
      durationMs,
      rawIsObject: raw && typeof raw === 'object',
      rawKeys: raw && typeof raw === 'object' ? Object.keys(raw as AnyRecord) : null,
      validation: { valid: validation.valid, hitCount: validation.hitCount, reranked: validation.reranked, scoreRange: validation.scoreRange },
    });
    return {
      ok: validation.valid,
      request,
      durationMs,
      result: (raw && typeof raw === 'object' ? (raw as KbSearchResult) : null),
      validation,
      error: null,
    };
  } catch (error) {
    // 预期失败的边界用例不刷 ERROR 堆栈；其余异常只进运行日志，不返回给调用方
    if (options.logErrors !== false) {
      console.error('[kb-test] kb.search threw:', error);
    }
    tracer?.error('kb.search', 'kb.search 抛出异常', {
      durationMs: Date.now() - started,
      error: dumpError(error),
    });
    return {
      ok: false,
      request,
      durationMs: Date.now() - started,
      result: null,
      validation: emptyValidation(),
      error: normalizeError(error),
    };
  }
}

function pick(context: unknown, key: string): unknown {
  const body = asRecord((context as AnyRecord)?.request?.body);
  const query = asRecord((context as AnyRecord)?.request?.query);
  return body[key] ?? query[key];
}

function toOptionalTopK(value: unknown, errors: string[]): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    errors.push('topK must be a number');
    return undefined;
  }
  // 故意放宽范围：边界值（0 / 31 / 负数）是本次测试的重点，交给被测方法自己校验。
  if (parsed < -100 || parsed > 1000) {
    errors.push('topK out of test range [-100, 1000]');
    return undefined;
  }
  return Math.trunc(parsed);
}

function toOptionalBool(value: unknown, errors: string[]): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  errors.push('rerank must be a boolean');
  return undefined;
}

function toCallStyle(value: unknown, errors: string[]): CallStyle {
  if (value === undefined || value === null || value === '') return 'two-args';
  if (value === 'single-object' || value === 'two-args') return value as CallStyle;
  errors.push('callStyle must be "two-args" or "single-object"');
  return 'two-args';
}

const KB_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** 从 body / query 解析并校验输入；同时支持 GET query 参数，方便 curl 冒烟。 */
export function readSearchInput(context: unknown, fallbackQuery = DEFAULT_QUERY, tracer?: Tracer): SearchInput {
  const errors: string[] = [];
  const rawQuery = pick(context, 'query');
  let query = typeof rawQuery === 'string' ? rawQuery : fallbackQuery;
  let usedDefaultQuery = rawQuery === undefined || rawQuery === null || rawQuery === '';
  if (rawQuery !== undefined && rawQuery !== null && typeof rawQuery !== 'string') {
    errors.push('query must be a string');
    query = fallbackQuery;
    usedDefaultQuery = true;
  }
  if (query.length > MAX_QUERY_LENGTH) {
    errors.push(`query exceeds ${MAX_QUERY_LENGTH} chars`);
    query = query.slice(0, MAX_QUERY_LENGTH);
  }

  const options: KbSearchOptions = {};
  const topK = toOptionalTopK(pick(context, 'topK'), errors);
  if (topK !== undefined) options.topK = topK;
  const rerank = toOptionalBool(pick(context, 'rerank'), errors);
  if (rerank !== undefined) options.rerank = rerank;
  const rawKbId = pick(context, 'kbId');
  if (rawKbId !== undefined && rawKbId !== null && rawKbId !== '') {
    if (typeof rawKbId === 'string' && KB_ID_PATTERN.test(rawKbId)) {
      options.kbId = rawKbId;
    } else {
      errors.push('kbId must match /^[A-Za-z0-9._-]{1,128}$/');
    }
  }

  const result: SearchInput = {
    query,
    options,
    callStyle: toCallStyle(pick(context, 'callStyle'), errors),
    errors,
    usedDefaultQuery,
  };
  tracer?.log('readSearchInput', '输入解析完成', {
    query: result.query,
    usedDefaultQuery: result.usedDefaultQuery,
    options: result.options,
    callStyle: result.callStyle,
    errors: result.errors,
  });
  return result;
}
