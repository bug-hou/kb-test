/**
 * 请求级逐步日志追踪器（文件名 `_` 前缀，不会被路由扫描注册成路由）。
 *
 * 用法：在入口 onRequest 里 new 一个 Tracer，把它传给 runSearch / answerWithKb 等函数，
 * 每个关键步骤调用 tracer.log(...)。最后把 tracer.toArray() 放进响应返回给前端，
 * 前端逐条渲染成“执行日志”。同时每步也 console.log 输出到平台运行日志，便于线上排查。
 */

type AnyRecord = Record<string, any>;

export type TraceLevel = 'debug' | 'info' | 'warn' | 'error';

export interface TraceStep {
  /** 距请求开始经过的毫秒数 */
  elapsedMs: number;
  /** ISO 时间戳 */
  ts: string;
  level: TraceLevel;
  /** 步骤名，如 runSearch、kb.search、answerWithKb */
  step: string;
  message: string;
  /** 附带的诊断数据（对象会被原样序列化） */
  data?: unknown;
}

export class Tracer {
  private steps: TraceStep[] = [];
  private readonly start = Date.now();

  private push(level: TraceLevel, step: string, message: string, data?: unknown): void {
    const entry: TraceStep = {
      elapsedMs: Date.now() - this.start,
      ts: new Date().toISOString(),
      level,
      step,
      message,
    };
    if (data !== undefined) entry.data = data;
    this.steps.push(entry);

    // 同步输出到平台运行日志，方便在控制台/日志里直接看
    const line = `[trace] +${entry.elapsedMs}ms [${level}] ${step}: ${message}`;
    if (level === 'error') console.error(line, data !== undefined ? data : '');
    else if (level === 'warn') console.warn(line, data !== undefined ? data : '');
    else console.log(line, data !== undefined ? data : '');
  }

  log(step: string, message: string, data?: unknown): void {
    this.push('info', step, message, data);
  }
  warn(step: string, message: string, data?: unknown): void {
    this.push('warn', step, message, data);
  }
  error(step: string, message: string, data?: unknown): void {
    this.push('error', step, message, data);
  }
  debug(step: string, message: string, data?: unknown): void {
    this.push('debug', step, message, data);
  }

  toArray(): TraceStep[] {
    return this.steps;
  }
}

/** 尽量完整地转储任意错误对象，含 name/message/stack 与自有属性（code/status/requestId 等）。 */
export function dumpError(error: unknown): AnyRecord {
  if (error instanceof Error) {
    const out: AnyRecord = { name: error.name, message: error.message };
    if (error.stack) out.stack = error.stack;
    // 收集 Error 实例上所有自有属性（含 SDK 附加的 code/status/operation/requestId 等）
    for (const key of Object.getOwnPropertyNames(error)) {
      if (key === 'name' || key === 'message' || key === 'stack') continue;
      try {
        const value = (error as AnyRecord)[key];
        if (typeof value !== 'function') out[key] = value;
      } catch {
        out[key] = '[unreadable]';
      }
    }
    // cause 链
    if ((error as AnyRecord).cause) {
      out.cause = dumpError((error as AnyRecord).cause);
    }
    return out;
  }
  // 非 Error 对象抛出的值
  try {
    return { thrown: typeof error, value: JSON.stringify(error) ?? String(error) };
  } catch {
    return { thrown: typeof error, value: String(error) };
  }
}
