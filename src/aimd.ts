// ============================================================
// llm-shield AIMD 并发控制 + 配额预算追踪 + 智能重试 + 健康评分
// ============================================================

import { ErrorClass } from "./classifier.js";

// ---- AIMD(Additive Increase / Multiplicative Decrease) ----

export interface AimdOptions {
  initialConcurrency?: number; // 默认 1
  ssthresh?: number;           // 默认 8
  maxConcurrency?: number;     // 默认 8
}

export class AimdController {
  private c: number;
  private sst: number;
  private readonly max: number;
  private readonly min = 1;
  /** 连续成功计数(达到阈值后进入拥塞避免) */
  private consecutiveOk = 0;
  /** 是否处于慢启动阶段 */
  inSlowStart = true;

  constructor(opts: AimdOptions = {}) {
    this.c = opts.initialConcurrency ?? 1;
    this.sst = opts.ssthresh ?? 8;
    this.max = opts.maxConcurrency ?? 8;
  }

  get concurrency(): number {
    return this.c;
  }

  /** 成功: 加性增加(慢启动阶段 c+=1; 拥塞避免阶段每 N 次 +1) */
  onSuccess(): void {
    if (this.inSlowStart) {
      this.c = Math.min(this.c + 1, this.max);
      if (this.c >= this.sst) {
        this.inSlowStart = false;
      }
    } else {
      // 拥塞避免: 每 10 次成功 +1
      this.consecutiveOk++;
      if (this.consecutiveOk >= 10 && this.c < this.max) {
        this.c = Math.min(this.c + 1, this.max);
        this.consecutiveOk = 0;
      }
    }
  }

  /** 失败: 乘性减少(并发减半) */
  onFailure(): void {
    this.c = Math.max(this.min, Math.floor(this.c / 2));
    this.inSlowStart = false;
    this.sst = Math.max(this.min, Math.floor(this.c));
    this.consecutiveOk = 0;
  }

  /** 强制设置(配置变更) */
  setConcurrency(n: number): void {
    this.c = Math.max(this.min, Math.min(n, this.max));
  }

  /** 当前是否允许发新请求 */
  canSend(inFlight: number): boolean {
    return inFlight < this.c;
  }
}

// ---- 智能重试(指数退避 + 抖动 + 类别感知) ----

export interface RetryOptions {
  maxRetries?: number;        // 默认 3
  baseDelayMs?: number;       // 默认 1000
  maxDelayMs?: number;        // 默认 60000
  jitter?: "none" | "full" | "equal"; // 默认 "full"
  /** 429 特殊: 优先读 Retry-After */
  respectRetryAfter?: boolean; // 默认 true
}

interface RetryableError {
  class: string;
  retryAfter?: number; // ms
  status?: number;
}

/**
 * 计算退避延迟(ms)
 */
export function backoffDelay(
  attempt: number,
  opts: Required<Pick<RetryOptions, "baseDelayMs" | "maxDelayMs" | "jitter">>,
  retryAfterMs?: number
): number {
  // 优先使用服务端 Retry-After
  if (retryAfterMs && retryAfterMs > 0) {
    return Math.min(retryAfterMs, opts.maxDelayMs);
  }
  const exponential = Math.min(
    opts.baseDelayMs * Math.pow(2, attempt),
    opts.maxDelayMs
  );
  switch (opts.jitter) {
    case "none":
      return exponential;
    case "equal":
      return Math.floor(exponential / 2 + Math.random() * exponential / 2);
    case "full":
    default:
      return Math.floor(Math.random() * exponential);
  }
}

/**
 * 判断错误是否可重试(基于错误分类)
 */
export function isRetryable(classStr: string): boolean {
  switch (classStr) {
    case "rate_limited":
    case "server_error":
    case "network_error":
      return true;
    case "quota_exhausted":
    case "context_overflow":
    case "terminal":
      return false;
    default:
      return false;
  }
}

// ---- 配额预算追踪(免费档核心) ----

export interface BudgetEntry {
  /** 日配额(请求数) */
  dailyBudget: number;
  /** 已用计数 */
  used: number;
  /** 重置时间戳 ms */
  resetAt: number;
  /** 是否本地(无配额限制) */
  local: boolean;
}

export interface BudgetStatus {
  provider: string;
  used: number;
  budget: number;
  remaining: number;
  usedPct: number;
  resetInMs: number;
  /** true = 预算充足; false = 应降级 */
  healthy: boolean;
}

/**
 * 单供应商配额预算追踪器
 */
export class ProviderBudget {
  private readonly provider: string;
  private entry: BudgetEntry;
  private warnAtPct: number;
  private redirectAtPct: number;
  private onWarn?: (provider: string, pct: number) => void;
  private onRedirect?: (provider: string) => void;
  private onReset?: (provider: string) => void;

  constructor(
    provider: string,
    dailyBudget: number,
    resetIntervalMs: number,
    opts: { warnAtPct?: number; redirectAtPct?: number; local?: boolean } = {},
    callbacks: { onWarn?: (p: string, pct: number) => void; onRedirect?: (p: string) => void; onReset?: (p: string) => void } = {}
  ) {
    this.provider = provider;
    this.entry = {
      dailyBudget: dailyBudget || 0,
      used: 0,
      resetAt: Date.now() + resetIntervalMs,
      local: opts.local ?? false,
    };
    this.warnAtPct = opts.warnAtPct ?? 0.8;
    this.redirectAtPct = opts.redirectAtPct ?? 0.95;
    this.onWarn = callbacks.onWarn;
    this.onRedirect = callbacks.onRedirect;
    this.onReset = callbacks.onReset;
  }

  /** 消耗一次配额 */
  consume(): void {
    if (this.entry.dailyBudget > 0) {
      this.entry.used++;
    }
  }

  /** 是否健康(可以发新请求) */
  isHealthy(): boolean {
    if (this.entry.dailyBudget <= 0) return true; // 无限制
    return this.entry.used < this.redirectLine();
  }

  /** 余量百分比(0-1) */
  headroomPct(): number {
    if (this.entry.dailyBudget <= 0) return 1;
    return Math.max(0, 1 - this.entry.used / this.entry.dailyBudget);
  }

  /** 已用百分比(0-1) */
  usedPct(): number {
    if (this.entry.dailyBudget <= 0) return 0;
    return Math.min(1, this.entry.used / this.entry.dailyBudget);
  }

  /** 是否应告警 */
  shouldWarn(): boolean {
    return this.usedPct() >= this.warnAtPct && !this.shouldRedirect();
  }

  /**
   * 拦截线: max(1, floor(budget × redirectAtPct))
   * - 保留提前量(budget=5, 90% → 用到 4 拦)
   * - 小配额保底(budget=1 → floor(0.95)=0 会永远误判耗尽, 保底 1)
   */
  private redirectLine(): number {
    return Math.max(1, Math.floor(this.entry.dailyBudget * this.redirectAtPct));
  }

  /** 是否应强制降级 */
  shouldRedirect(): boolean {
    if (this.entry.dailyBudget <= 0) return false;
    return this.entry.used >= this.redirectLine();
  }

  /** 重置 */
  reset(): void {
    this.entry.used = 0;
  }

  /** 检查重置时间是否到达 */
  checkReset(now: number): void {
    if (this.entry.resetAt > 0 && now >= this.entry.resetAt) {
      this.reset();
      this.onReset?.(this.provider || "");
    }
  }

  /** 序列化(持久化) */
  toJSON(): object {
    return { ...this.entry };
  }

  /** 从 JSON 恢复 */
  static fromJSON(data: any): ProviderBudget {
    const resetInterval =
      typeof data.resetAt === "number" && data.resetAt > Date.now()
        ? data.resetAt - Date.now()
        : 0;
    const pb = new ProviderBudget(data.provider ?? "", data.dailyBudget ?? 0, resetInterval);
    pb.entry = {
      dailyBudget: data.dailyBudget ?? 0,
      used: data.used ?? 0,
      resetAt: data.resetAt ?? 0,
      local: data.local ?? false,
    };
    return pb;
  }
}

// ---- 健康评分 ----

export interface HealthScore {
  provider: string;
  score: number;         // 0-1
  successRate: number;   // 0-1
  speedScore: number;    // 0-1
  budgetScore: number;   // 0-1
  breakerOpen: boolean;
}

/**
 * 计算健康评分
 * score = 0.5 × 成功率 + 0.3 × 速度分 + 0.2 × 配额余量分
 */
export function healthScore(
  successRate: number,    // 0-1
  avgLatencyMs: number,   // 平均延迟
  budgetHeadroomPct: number, // 0-1
  breakerOpen: boolean
): number {
  if (breakerOpen) return 0;
  // 速度分: 500ms=1.0, 5000ms=0.0, 线性插值
  const speedScore = Math.max(0, 1 - avgLatencyMs / 5000);
  // 预算分
  const budgetScore = Math.max(0, Math.min(1, budgetHeadroomPct));
  return 0.5 * successRate + 0.3 * speedScore + 0.2 * budgetScore;
}

// ---- AIMD 全局实例(每供应商一个) ----

const aimdControllers = new Map<string, AimdController>();

export function getAimd(key: string, opts?: AimdOptions): AimdController {
  if (!aimdControllers.has(key)) {
    aimdControllers.set(key, new AimdController(opts));
  }
  return aimdControllers.get(key)!;
}

export function clearAimd(key: string): void {
  aimdControllers.delete(key);
}
