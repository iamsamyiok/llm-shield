// ============================================================
// llm-shield 主编排器 — 组合全部弹性机制
// 多供应商池 + 错误分类 + 智能重试 + 熔断器 + AIMD + 配额预算 + 降级链
// ============================================================

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

import type {
  ChatRequest,
  ChatResponse,
  ProviderConfig,
  ResilienceConfig,
  ShieldEvent,
  ToolCallResult,
} from "./types.js";
import {
  ErrorClass,
  classifyBodyError,
  classifyHttpError,
  classifyNetworkError,
  isRetryable,
  type ClassifiedError,
} from "./classifier.js";
import { CircuitBreaker, type CircuitState, type CooldownHint } from "./breaker.js";
import { AimdController, backoffDelay, ProviderBudget, healthScore } from "./aimd.js";
import { chatCompletions } from "./provider.js";

// ---- 内部运行时状态 ----

interface ProviderRuntime {
  config: ProviderConfig;
  breaker: CircuitBreaker;
  aimd: AimdController;
  budget: ProviderBudget | null;
  inFlight: number;
  recentResults: { ts: number; ok: boolean; latencyMs: number }[];
  stats: {
    totalRequests: number;
    successCount: number;
    failureCount: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  };
}

interface CacheEntry {
  text: string;
  toolCalls: ToolCallResult[];
  finishReason?: string;
  ts: number;
}

const MAX_CACHE_ENTRIES = 100;
const DEFAULT_PERSIST_DIR = join(homedir(), ".llm-shield");

// ---- LLMShield 主类 ----

export class LLMShield {
  private providers: ProviderRuntime[] = [];
  private opts: Required<NonNullable<ResilienceConfig["retry"]>>;
  private breakerCfg: NonNullable<ResilienceConfig["breaker"]>;
  private aimdCfg: NonNullable<ResilienceConfig["aimd"]>;
  private budgetCfg: NonNullable<ResilienceConfig["budget"]>;
  private degradeCfg: Required<NonNullable<ResilienceConfig["degradation"]>>;
  private onEvent?: (event: ShieldEvent) => void;
  private cache = new Map<string, CacheEntry>();
  private persistPath: string;

  constructor(config: ResilienceConfig) {
    this.opts = {
      maxRetries: config.retry?.maxRetries ?? 2,
      baseDelayMs: config.retry?.baseDelayMs ?? 1000,
      maxDelayMs: config.retry?.maxDelayMs ?? 60_000,
      jitter: config.retry?.jitter ?? "full",
      respectRetryAfter: config.retry?.respectRetryAfter ?? true,
    };
    this.breakerCfg = config.breaker ?? {};
    this.aimdCfg = config.aimd ?? {};
    this.budgetCfg = config.budget ?? {};
    this.degradeCfg = {
      useCacheOnFail: config.degradation?.useCacheOnFail ?? true,
      cacheTtlMs: config.degradation?.cacheTtlMs ?? 3_600_000,
      errorMessagePrefix: config.degradation?.errorMessagePrefix ?? "所有 LLM 供应商均不可用",
    };
    this.onEvent = config.onEvent;
    this.persistPath =
      this.budgetCfg.persistPath ?? join(DEFAULT_PERSIST_DIR, "budgets.json");

    for (const p of config.providers) {
      this.providers.push(this.initProvider(p));
    }
    this.loadBudgets();
  }

  private initProvider(p: ProviderConfig): ProviderRuntime {
    const rt: ProviderRuntime = {
      config: p,
      breaker: new CircuitBreaker({
        failureThreshold: this.breakerCfg.failureThreshold,
        failureRateThreshold: this.breakerCfg.failureRateThreshold,
        rollingWindowMs: this.breakerCfg.rollingWindowMs,
        cooldownMs: this.breakerCfg.cooldownMs,
        halfOpenMaxProbe: this.breakerCfg.halfOpenMaxProbe,
      }, () => {
        // 状态变化由 recordFailure/forceOpen 显式发事件, 这里不再重复
      }),
      aimd: new AimdController(this.aimdCfg),
      budget:
        p.dailyBudget && p.dailyBudget > 0 && !p.local
          ? new ProviderBudget(p.name, p.dailyBudget, this.nextResetMs(p.resetCron), {
              warnAtPct: this.budgetCfg.warnAtPct,
              redirectAtPct: this.budgetCfg.redirectAtPct,
            })
          : null,
      inFlight: 0,
      recentResults: [],
      stats: {
        totalRequests: 0, successCount: 0, failureCount: 0,
        totalInputTokens: 0, totalOutputTokens: 0,
      },
    };
    return rt;
  }

  /**
   * 发送聊天请求。自动完成: 选路 → 重试 → 熔断 → AIMD → 预算 → 跨供应商切换 → 缓存降级。
   * 全部失败时抛出带 `errors` 数组的 Error。
   */
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const start = Date.now();
    const ordered = [...this.providers].sort(
      (a, b) => (a.config.priority ?? 5) - (b.config.priority ?? 5)
    );

    const errors: { provider: string; class: ErrorClass; message: string }[] = [];
    let lastProvider = "none";

    for (const prov of ordered) {
      // 熔断门
      if (!prov.breaker.allow()) continue;
      // 预算门
      if (prov.budget) {
        prov.budget.checkReset(Date.now());
        if (!prov.budget.isHealthy()) {
          this.emit({ type: "budget_exhausted", provider: prov.config.name });
          continue;
        }
        if (prov.budget.shouldWarn()) {
          this.emit({
            type: "budget_warning",
            provider: prov.config.name,
            usedPct: prov.budget.usedPct(),
          });
        }
      }
      // AIMD 并发门
      while (!prov.aimd.canSend(prov.inFlight)) {
        await sleep(100);
      }
      prov.inFlight++;

      try {
        const result = await this.callWithRetry(prov, request);
        // 成功记账
        prov.inFlight--;
        prov.breaker.recordSuccess();
        prov.aimd.onSuccess();
        prov.budget?.consume();
        this.saveBudgets();
        this.recordResult(prov, true, Date.now() - start);
        prov.stats.successCount++;
        this.cacheResponse(request, result);

        this.emit({
          type: "request_success",
          provider: prov.config.name,
          tokens: {
            input: result.usage.input,
            cached: result.usage.cached,
            output: result.usage.output,
          },
        });

        return {
          text: result.text,
          toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
          finishReason: result.finishReason,
          provider: prov.config.name,
          model: prov.config.model,
          usage: {
            inputTokens: result.usage.input,
            cachedTokens: result.usage.cached,
            outputTokens: result.usage.output,
            reasoningTokens: result.usage.reasoning > 0 ? result.usage.reasoning : undefined,
          },
          degraded: lastProvider !== "none",
          elapsedMs: Date.now() - start,
        };
      } catch (err) {
        prov.inFlight--;
        const clsErr =
          err instanceof Error && (err as any).classified
            ? ((err as any).classified as ClassifiedError)
            : classifyNetworkError(err instanceof Error ? err : new Error(String(err)));
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ provider: prov.config.name, class: clsErr.class, message });

        // 失败记账(配额消耗也算一次)
        prov.breaker.recordFailure(this.hintFor(clsErr.class));
        prov.aimd.onFailure();
        prov.budget?.consume();
        this.saveBudgets();
        this.recordResult(prov, false, 0);
        prov.stats.failureCount++;
        this.emit({
          type: "request_failure",
          provider: prov.config.name,
          class: clsErr.class,
          error: message.slice(0, 300),
        });

        // 半开探测失败在 recordFailure 内已处理; 若熔断刚打开, 显式发事件
        if (prov.breaker.currentState === "open") {
          this.emit({
            type: "circuit_opened",
            provider: prov.config.name,
            cooldownMs: prov.breaker.msUntilProbe,
          });
        }

        // 可重试类 → 交给下一个供应商继续(本供应商重试已在 callWithRetry 做完)
        lastProvider = prov.config.name;
        const next = ordered[ordered.indexOf(prov) + 1];
        if (next) {
          this.emit({
            type: "fallback_used",
            from: prov.config.name,
            to: next.config.name,
            attempt: errors.length,
          });
        }
      }
    }

    // ---- 全链失败 → 缓存降级 → 抛错 ----
    if (this.degradeCfg.useCacheOnFail) {
      const hit = this.getCached(request);
      if (hit) {
        return {
          text: hit.text,
          toolCalls: hit.toolCalls.length > 0 ? hit.toolCalls : undefined,
          finishReason: hit.finishReason,
          provider: "cache",
          model: "cached",
          usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
          degraded: true,
          elapsedMs: Date.now() - start,
        };
      }
    }

    throw Object.assign(
      new Error(
        `${this.degradeCfg.errorMessagePrefix}: ` +
          errors.map((e) => `[${e.provider}/${e.class}] ${e.message.slice(0, 120)}`).join(" → ")
      ),
      { errors }
    );
  }

  /**
   * 单供应商: 调用 + 类别感知智能重试
   * 可重试类(限速/5xx/网络)退避重试; 终态/配额/溢出立即抛给上层切供应商。
   */
  private async callWithRetry(
    prov: ProviderRuntime,
    request: ChatRequest
  ): Promise<{ text: string; toolCalls: ToolCallResult[]; finishReason?: string; usage: { input: number; cached: number; output: number; reasoning: number } }> {
    let attempt = 0;
    // 无限循环守卫: attempt <= maxRetries
    for (;;) {
      try {
        return await chatCompletions(
          prov.config,
          request.messages,
          request.tools,
          request.temperature,
          request.max_tokens
        );
      } catch (err) {
        const classified = this.classify(err);
        (err as any).classified = classified;
        attempt++;

        if (!isRetryable(classified) || attempt > this.opts.maxRetries) {
          throw err;
        }
        const delay = backoffDelay(
          attempt - 1,
          { baseDelayMs: this.opts.baseDelayMs, maxDelayMs: this.opts.maxDelayMs, jitter: this.opts.jitter },
          this.opts.respectRetryAfter ? classified.retryAfter : undefined
        );
        this.emit({
          type: "retry",
          provider: prov.config.name,
          attempt,
          delayMs: delay,
          error: classified.raw.slice(0, 200),
        });
        await sleep(delay);
      }
    }
  }

  private classify(err: unknown): ClassifiedError {
    const e = err instanceof Error ? err : new Error(String(err));
    // 优先: 藏在 HTTP 200 body 里的错误(GLM 过载丑例)
    const bodyError = (e as any).bodyError;
    if (typeof bodyError === "string" && bodyError.length > 0) {
      return classifyBodyError(bodyError);
    }
    const status = (e as any).status as number | undefined;
    if (typeof status === "number" && status > 0) {
      return classifyHttpError(status, e.message);
    }
    return classifyNetworkError(e);
  }

  private hintFor(cls: ErrorClass): CooldownHint {
    switch (cls) {
      case ErrorClass.RateLimited: return "rate_limit";
      case ErrorClass.QuotaExhausted: return "quota";
      case ErrorClass.ServerError: return "server";
      case ErrorClass.NetworkError: return "network";
      default: return undefined;
    }
  }

  private recordResult(prov: ProviderRuntime, ok: boolean, latencyMs: number): void {
    prov.recentResults.push({ ts: Date.now(), ok, latencyMs });
    prov.stats.totalRequests++;
    if (prov.recentResults.length > 100) prov.recentResults.shift();
  }

  // ---- 缓存(同请求哈希才命中, 不会串答案) ----

  private requestKey(request: ChatRequest): string {
    return createHash("sha256")
      .update(JSON.stringify([request.messages, request.tools ?? null, request.temperature ?? null, request.max_tokens ?? null]))
      .digest("hex");
  }

  private cacheResponse(request: ChatRequest, result: { text: string; toolCalls: ToolCallResult[]; finishReason?: string }): void {
    const key = this.requestKey(request);
    // 简单 LRU: 插入前删除旧位
    this.cache.delete(key);
    this.cache.set(key, { text: result.text, toolCalls: result.toolCalls, finishReason: result.finishReason, ts: Date.now() });
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private getCached(request: ChatRequest): CacheEntry | null {
    const entry = this.cache.get(this.requestKey(request));
    if (!entry) return null;
    if (Date.now() - entry.ts > this.degradeCfg.cacheTtlMs) {
      this.cache.delete(this.requestKey(request));
      return null;
    }
    return entry;
  }

  // ---- 预算持久化 ----

  private nextResetMs(_resetCron?: string): number {
    // v0.1 只支持每日零点语义("0 0 * * *" / "@daily" / 缺省), 其余一律按 24h
    void _resetCron;
    const next = new Date();
    next.setHours(24, 0, 0, 0); // 下一个本地零点
    return next.getTime() - Date.now();
  }

  private loadBudgets(): void {
    try {
      if (!existsSync(this.persistPath)) return;
      const data = JSON.parse(readFileSync(this.persistPath, "utf-8")) as Record<
        string,
        { used: number; resetAt: number }
      >;
      for (const rt of this.providers) {
        const saved = data[rt.config.name];
        if (saved && rt.budget) {
          const s = ProviderBudget.fromJSON({
            dailyBudget: rt.config.dailyBudget ?? 0,
            used: saved.used ?? 0,
            resetAt: saved.resetAt ?? 0,
            local: false,
          });
          s.checkReset(Date.now());
          rt.budget = s;
        }
      }
    } catch {
      // 损坏/不可读 → 忽略, 从零开始
    }
  }

  private saveBudgets(): void {
    if (this.providers.every((p) => !p.budget)) return;
    try {
      const out: Record<string, { used: number; resetAt: number }> = {};
      for (const rt of this.providers) {
        if (rt.budget) {
          const j = rt.budget.toJSON() as { dailyBudget: number; used: number; resetAt: number; local: boolean };
          out[rt.config.name] = { used: j.used, resetAt: j.resetAt };
        }
      }
      mkdirSync(dirname(this.persistPath), { recursive: true });
      writeFileSync(this.persistPath, JSON.stringify(out, null, 2));
    } catch {
      // 写失败不影响主流程
    }
  }

  /** 持久化预算(每 N 次调用自动存盘; 也可手动调用) */
  flush(): void {
    this.saveBudgets();
  }

  // ---- 观测 ----

  /** 各供应商实时状态快照 */
  getStatus(): Array<{
    name: string;
    model: string;
    priority: number;
    circuit: CircuitState;
    cooldownRemainingMs: number;
    concurrency: number;
    used: number;
    budget: number;
    health: number;
    stats: ProviderRuntime["stats"];
  }> {
    return this.providers.map((rt) => {
      const recent = rt.recentResults.slice(-20);
      const successRate = recent.length > 0 ? recent.filter((r) => r.ok).length / recent.length : 1;
      const avgLatency =
        recent.filter((r) => r.ok).reduce((s, r) => s + r.latencyMs, 0) /
        Math.max(1, recent.filter((r) => r.ok).length);
      return {
        name: rt.config.name,
        model: rt.config.model,
        priority: rt.config.priority ?? 5,
        circuit: rt.breaker.currentState,
        cooldownRemainingMs: rt.breaker.msUntilProbe,
        concurrency: rt.aimd.concurrency,
        used: rt.budget?.usedPct() ?? 0,
        budget: rt.budget ? 1 - rt.budget.headroomPct() : 0,
        health: healthScore(successRate, avgLatency, rt.budget?.headroomPct() ?? 1, rt.breaker.currentState === "open"),
        stats: { ...rt.stats },
      };
    });
  }

  private emit(event: ShieldEvent): void {
    this.onEvent?.(event);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
