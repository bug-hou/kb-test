/**
 * 基于 kb.search 命中片段，调用 OpenAI 兼容的 chat/completions 生成回答（RAG）。
 *
 * 配置全部从 context.env 读取（不在代码里写死密钥）：
 *   LLM_API_KEY   必填
 *   LLM_API_BASE  默认 https://api.deepseek.com/v1
 *   LLM_MODEL     默认 deepseek-flash（DeepSeek 当前最便宜的模型）
 *   LLM_THINKING  DeepSeek 思考模式开关 enabled/disabled，默认 disabled（省输出 token）
 */
import type { KbHit } from './_kb';
import { Tracer } from './_trace';

type AnyRecord = Record<string, any>;

const DEFAULT_API_BASE = 'https://api.deepseek.com/v1';
const DEFAULT_MODEL = 'deepseek-flash';
const MAX_CHARS_PER_HIT = 2000;
const TIMEOUT_MS = 90_000;

const SYSTEM_PROMPT = [
  '你是知识库问答助手。只能依据下面提供的「知识库片段」回答用户问题。',
  '要求：',
  '1. 答案必须来自片段内容，不要编造；片段中没有相关信息时，直接回答「知识库中没有找到相关信息」。',
  '2. 引用到的片段在句末用 [编号] 标注，例如 [1]。',
  '3. 使用与用户问题相同的语言，简洁作答。',
].join('\n');

export interface AnswerReport {
  ok: boolean;
  model: string;
  content: string | null;
  durationMs: number;
  usedHits: number;
  usage?: unknown;
  error?: {
    message: string;
    status?: number;
    code?: string;
    /** 以下为诊断字段：不含 key 明文 */
    url?: string;
    contentType?: string;
    bodySnippet?: string;
    keyFingerprint?: string;
  };
}

function envOf(context: unknown): AnyRecord {
  const env = (context as AnyRecord)?.env;
  return env && typeof env === 'object' ? env : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 兼容控制台/CLI 设置时误带的首尾引号与 `Bearer ` 前缀。 */
function cleanKey(value: unknown): string {
  let key = str(value).replace(/^['"]+|['"]+$/g, '').trim();
  if (/^bearer\s+/i.test(key)) key = key.replace(/^bearer\s+/i, '').trim();
  return key;
}

/** 只暴露长度与首尾少量字符，便于核对是否为同一个 key。 */
function fingerprint(key: string): string {
  return key.length <= 10 ? `len=${key.length}` : `${key.slice(0, 3)}…${key.slice(-4)} (len=${key.length})`;
}

function buildContext(hits: KbHit[]): string {
  return hits
    .map((hit, i) => {
      const content = (hit.Content ?? '').slice(0, MAX_CHARS_PER_HIT);
      const source = [hit.FileName, hit.DocId].filter(Boolean).join(' / ');
      return `[${i + 1}]${source ? `（来源：${source}）` : ''}\n${content}`;
    })
    .join('\n\n---\n\n');
}

export async function answerWithKb(context: unknown, query: string, hits: KbHit[], tracer?: Tracer): Promise<AnswerReport> {
  const env = envOf(context);
  const apiKey = cleanKey(env.LLM_API_KEY);
  const apiBase = (str(env.LLM_API_BASE) || DEFAULT_API_BASE).replace(/\/+$/, '');
  const model = str(env.LLM_MODEL) || DEFAULT_MODEL;
  const base: Omit<AnswerReport, 'ok' | 'content' | 'durationMs'> = { model, usedHits: hits.length };

  tracer?.log('answerWithKb', '开始生成回答', {
    model,
    apiBase,
    usedHits: hits.length,
    hasApiKey: !!apiKey,
    keyFingerprint: apiKey ? fingerprint(apiKey) : null,
  });

  if (!apiKey) {
    tracer?.error('answerWithKb', 'LLM_API_KEY 未配置，跳过生成');
    return { ...base, ok: false, content: null, durationMs: 0, error: { message: 'LLM_API_KEY is not configured' } };
  }

  const userContent =
    hits.length > 0
      ? `知识库片段：\n\n${buildContext(hits)}\n\n用户问题：${query}`
      : `知识库没有返回任何片段。\n\n用户问题：${query}`;

  const started = Date.now();
  const url = `${apiBase}/chat/completions`;
  const isDeepSeek = /^https?:\/\/([^/]+\.)?deepseek\.com(:\d+)?\//i.test(url);
  const thinking = str(env.LLM_THINKING).toLowerCase() === 'enabled' ? 'enabled' : 'disabled';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  tracer?.log('answerWithKb', '发起 LLM HTTP 请求', { url, model, isDeepSeek, thinking, timeoutMs: TIMEOUT_MS });
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        ...(isDeepSeek ? { thinking: { type: thinking } } : {}),
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
      }),
      signal: controller.signal,
    });
    const durationMs = Date.now() - started;
    const text = await resp.text().catch(() => '');
    let data: AnyRecord | null = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!resp.ok) {
      const upstream = str(data?.error?.message) || str(data?.message);
      const intranetHint =
        !data && (resp.status === 401 || resp.status === 403) && /\.woa\.com$/i.test(new URL(url).hostname)
          ? '; non-JSON 401/403 from *.woa.com usually comes from the intranet access gateway, not the LLM service — the Makers runtime cannot reach this intranet endpoint, set LLM_API_BASE to a publicly reachable endpoint'
          : '';
      const message =
        upstream || `LLM request failed with status ${resp.status} (response is not OpenAI-style JSON)${intranetHint}`;
      tracer?.error('answerWithKb', 'LLM 请求失败（非 2xx）', {
        durationMs,
        status: resp.status,
        code: str(data?.error?.code) || undefined,
        contentType: resp.headers.get('content-type') ?? undefined,
        bodySnippet: upstream ? undefined : text.replace(/\s+/g, ' ').slice(0, 300),
        keyFingerprint: fingerprint(apiKey),
      });
      return {
        ...base,
        ok: false,
        content: null,
        durationMs,
        error: {
          message,
          status: resp.status,
          code: str(data?.error?.code) || undefined,
          url,
          contentType: resp.headers.get('content-type') ?? undefined,
          bodySnippet: upstream ? undefined : text.replace(/\s+/g, ' ').slice(0, 300),
          keyFingerprint: fingerprint(apiKey),
        },
      };
    }
    const content = str(data?.choices?.[0]?.message?.content);
    if (!content) {
      tracer?.error('answerWithKb', 'LLM 返回空内容或非 JSON', {
        durationMs,
        status: resp.status,
        contentType: resp.headers.get('content-type') ?? null,
        bodySnippet: text.replace(/\s+/g, ' ').slice(0, 300),
      });
      return {
        ...base,
        ok: false,
        content: null,
        durationMs,
        error: {
          message: data ? 'LLM returned empty content' : 'LLM response is not JSON (check LLM_API_BASE / network)',
          status: resp.status,
          url,
          contentType: resp.headers.get('content-type') ?? undefined,
          bodySnippet: text.replace(/\s+/g, ' ').slice(0, 300),
        },
      };
    }
    tracer?.log('answerWithKb', 'LLM 返回成功', { durationMs, contentLength: content.length, usage: data?.usage });
    return { ...base, ok: true, content, durationMs, usage: data?.usage };
  } catch (error) {
    const aborted = (error as AnyRecord)?.name === 'AbortError';
    tracer?.error('answerWithKb', 'LLM 请求异常', {
      durationMs: Date.now() - started,
      aborted,
      message: String((error as Error)?.message ?? error),
    });
    return {
      ...base,
      ok: false,
      content: null,
      durationMs: Date.now() - started,
      error: { message: aborted ? `LLM request timed out after ${TIMEOUT_MS}ms` : String((error as Error)?.message ?? error) },
    };
  } finally {
    clearTimeout(timer);
  }
}
