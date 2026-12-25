/**
 * POST /search —— 单次 kb.search 冒烟测试，并基于命中片段调用 LLM 生成回答（answer 字段）。
 * （根路径 / 留给静态页 index.html，跳转到 /ui/index.html 测试控制台）
 *
 * curl 示例：
 *   curl -X POST "$BASE/search" \
 *     -H 'content-type: application/json' \
 *     -H 'makers-conversation-id: test-conv-001' \
 *     -d '{"query":"什么是 EdgeOne Makers？","topK":5,"rerank":true}'
 */
import {
  inspectContext,
  readSearchInput,
  runSearch,
  type ProbeReport,
  type SearchReport,
} from './_kb';
import { answerWithKb } from './_llm';
import { Tracer } from './_trace';
import {
  installKbGatewayInterceptor,
  probeGateways,
  requestIdFromLog,
  resolveKbGateway,
  type GatewayRequestLog,
  type GatewayProbeResult,
} from './_gateway';

function buildHints(
  report: SearchReport,
  probe: ProbeReport,
  opts: { requestId?: string | null } = {},
): string[] {
  const hints: string[] = [];
  if (report.ok) return hints;
  if (report.error?.name === 'KB_SEARCH_NOT_AVAILABLE') {
    hints.push('context.kb.search 不可用：查看 probe.reason / probe.kbKeys；确认项目已 link/部署、CLI 与 toolkit 版本支持 KB 能力。');
  }
  const message = report.error?.message ?? '';
  if (/ProjectId is required/i.test(message)) {
    hints.push('执行 `edgeone makers link` 关联项目后重试；线上部署会自动注入 ProjectId。');
  }
  if (/auth token|token missing|unauthor/i.test(message)) {
    hints.push('本地执行 `edgeone login` 或在 .env 配置 EDGEONE_PAGES_API_TOKEN；线上由部署流程注入。');
  }
  if (/TopK/i.test(message)) {
    hints.push('topK 合法范围 1~30；本次为边界用例时报错属于预期行为。');
  }
  if (report.error?.status === 522 || /connection timeout|origin server/i.test(message)) {
    hints.push('网关返回 522「源站连接超时」：KB 源站超时，非鉴权/入参问题。拿下面的 requestId 反馈给平台侧排查源站。');
  }
  const requestId = opts.requestId ?? report.error?.requestId;
  if (requestId) {
    hints.push(`requestId: ${requestId}`);
  }
  if (!report.error && report.validation.problems.length > 0) {
    hints.push('方法已调通，但返回结构不符合契约，逐条查看 validation.problems。');
  }
  if (probe.available && !probe.env.hasProjectId) {
    hints.push('context.env 中未发现 ProjectId 系列变量，KB 客户端初始化可能失败。');
  }
  return hints;
}

export async function onRequest(context: any) {
  const tracer = new Tracer();
  tracer.log('onRequest', '请求进入 /search 处理器', {
    method: context?.request?.method ?? 'unknown',
    url: context?.request?.url ?? 'unknown',
    hasKb: !!(context as any)?.kb,
    envKeys: context?.env && typeof context.env === 'object' ? Object.keys(context.env) : null,
  });

  const input = readSearchInput(context, undefined, tracer);
  const probe = inspectContext(context, tracer);

  const gateway = resolveKbGateway(context);
  tracer.log('gateway', 'KB 网关配置（按 SDK 逻辑还原）', gateway);

  const flags = readFlags(context);
  tracer.log('onRequest', '读取探测开关', flags);

  if (input.errors.length > 0) {
    tracer.warn('onRequest', '输入校验失败，直接返回', { errors: input.errors });
    return {
      ok: false,
      test: 'kb.search',
      stage: 'input-validation',
      errors: input.errors,
      probe,
      gateway,
      gatewayLogs: [],
      gatewayProbe: [],
      trace: tracer.toArray(),
    };
  }

  const gatewayLogs: GatewayRequestLog[] = [];
  const restoreFetch = installKbGatewayInterceptor((log) => {
    gatewayLogs.push(log);
    tracer.log('gateway', `网关 ${log.method} ${log.status ?? 'ERR'} ${log.url}`, {
      status: log.status,
      statusText: log.statusText,
      durationMs: log.durationMs,
      requestBody: log.requestBody,
      responseBody: log.responseBody,
      error: log.error,
    });
  });

  let report: SearchReport;
  let answer = null;
  const attempts: number[] = [];
  try {
    const maxAttempts = Math.max(1, Math.min(5, flags.retry));
    let last: SearchReport | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts.push(attempt);
      tracer.log('runSearch', `第 ${attempt}/${maxAttempts} 次检索`);
      last = await runSearch(context, input, { tracer });
      if (last.ok || !isRetryable(last)) break;
      if (attempt < maxAttempts) {
        tracer.warn('runSearch', '检索失败且可重试，稍后重试', { attempt, error: last.error?.message });
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    report = last!;
    answer =
      report.result && wantsAnswer(context)
        ? await answerWithKb(context, input.query, report.result.Hits ?? [], tracer)
        : null;
  } finally {
    restoreFetch();
  }

  // 探测开关：probe=1 强制探测，或失败且 probe=auto 时探测；失败且 probe=never 时不探测
  let gatewayProbe: GatewayProbeResult[] = [];
  const shouldProbe = flags.probe === 'always' || (!report.ok && flags.probe === 'auto');
  if (shouldProbe) {
    tracer.log('gateway', '开始并发探测所有候选网关');
    gatewayProbe = await probeGateways(
      context,
      { query: input.query, topK: input.options.topK, rerank: input.options.rerank, kbId: input.options.kbId },
      (log) => {
        gatewayLogs.push(log);
        tracer.log('gateway-probe', `探测 ${log.url} → ${log.status ?? 'ERR'}`, {
          status: log.status, durationMs: log.durationMs, error: log.error,
        });
      },
    );
    tracer.log('gateway', '网关探测完成', {
      reachable: gatewayProbe.filter((p) => p.ok).map((p) => p.base),
      failed: gatewayProbe.filter((p) => !p.ok).map((p) => p.base),
    });
  }

  const requestId =
    (typeof report.error?.requestId === 'string' ? report.error.requestId : null) ??
    requestIdFromLog(gatewayLogs[0]);

  tracer.log('onRequest', '处理完成，准备返回响应', {
    ok: report.ok,
    error: report.error ? { name: report.error.name, code: report.error.code, status: report.error.status } : null,
    gatewayLogs: gatewayLogs.length,
    gatewayProbe: gatewayProbe.length,
    attempts,
    requestId: requestId ?? null,
  });

  return {
    test: 'kb.search',
    usedDefaultQuery: input.usedDefaultQuery,
    answer,
    ...report,
    attempts,
    probe,
    gateway,
    gatewayLogs,
    gatewayProbe,
    hints: buildHints(report, probe, { requestId }),
    trace: tracer.toArray(),
  };
}

/** 默认生成回答；传 answer=false 时只做检索。 */
function wantsAnswer(context: any): boolean {
  const value = context?.request?.body?.answer ?? context?.request?.query?.answer;
  return !(value === false || value === 'false' || value === '0' || value === 0);
}

interface Flags {
  /** 检索重试次数（含首次，1~5），默认 1。 */
  retry: number;
  /** probe：always=总是探测 / auto=失败时探测(默认) / never=不探测。 */
  probe: 'always' | 'auto' | 'never';
}

function readFlags(context: any): Flags {
  const body = context?.request?.body ?? {};
  const query = context?.request?.query ?? {};
  const pick = (key: string) => (body?.[key] !== undefined ? body?.[key] : query?.[key]);

  let retry = 1;
  const rawRetry = pick('retry');
  if (rawRetry !== undefined && rawRetry !== '' && rawRetry !== null) {
    const n = Number(rawRetry);
    if (Number.isFinite(n)) retry = Math.max(1, Math.min(5, Math.trunc(n)));
  }

  let probe: Flags['probe'] = 'auto';
  const rawProbe = pick('probe');
  if (rawProbe === 'always' || rawProbe === true || rawProbe === 1 || rawProbe === '1' || rawProbe === 'true') {
    probe = 'always';
  } else if (rawProbe === 'never' || rawProbe === false || rawProbe === 0 || rawProbe === '0' || rawProbe === 'false') {
    probe = 'never';
  }

  return { retry, probe };
}

/** 仅网络/超时/网关类错误才重试；鉴权、参数、结构校验错误重试无意义。 */
function isRetryable(report: SearchReport): boolean {
  const error = report.error;
  if (!error) return false;
  if (error.name === 'KB_SEARCH_NOT_AVAILABLE') return false;
  const code = String(error.code ?? '');
  const status = error.status;
  if (code === 'KB_NETWORK_ERROR') return true;
  if (typeof status === 'number' && (status === 522 || status >= 500)) return true;
  return /timeout|timed out|network|ECONN|ETIMEDOUT|fetch failed/i.test(error.message ?? '');
}
