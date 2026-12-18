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

function buildHints(report: SearchReport, probe: ProbeReport): string[] {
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
  if (!report.error && report.validation.problems.length > 0) {
    hints.push('方法已调通，但返回结构不符合契约，逐条查看 validation.problems。');
  }
  if (probe.available && !probe.env.hasProjectId) {
    hints.push('context.env 中未发现 ProjectId 系列变量，KB 客户端初始化可能失败。');
  }
  return hints;
}

export async function onRequest(context: any) {
  const input = readSearchInput(context);
  const probe = inspectContext(context);

  if (input.errors.length > 0) {
    return {
      ok: false,
      test: 'kb.search',
      stage: 'input-validation',
      errors: input.errors,
      probe,
    };
  }

  const report = await runSearch(context, input);
  const answer =
    report.result && wantsAnswer(context)
      ? await answerWithKb(context, input.query, report.result.Hits ?? [])
      : null;

  return {
    test: 'kb.search',
    usedDefaultQuery: input.usedDefaultQuery,
    answer,
    ...report,
    probe,
    hints: buildHints(report, probe),
  };
}

/** 默认生成回答；传 answer=false 时只做检索。 */
function wantsAnswer(context: any): boolean {
  const value = context?.request?.body?.answer ?? context?.request?.query?.answer;
  return !(value === false || value === 'false' || value === '0' || value === 0);
}
