// ============================================================
// llm-shield 熔断器 — 三态(Closed/Open/HalfOpen) + 半开探测 + 冷却分级
// ============================================================

export type CircuitState = "closed" | "open" | "half_open";

export interface BreakerOptions {
  /** 连续失败次数阈值(默认 3) */
  failureThreshold?: number;
  /** 滚动窗口失败率阈值(默认 0.5 = 50%) */
  failureRateThreshold?: number;
  /** 滚动窗口大小(默认 300000 = 5分钟) */
  rollingWindowMs?: number;
  /** 默认冷却时长(默认 600000 = 10分钟) */
  cooldownMs?: number;
  /** 半开探测并发上限(默认 1) */
  halfOpenMaxProbe?: number;
}

/** 冷却分级: 按错误类别调整冷却时长 */
export type CooldownHint = "network" | "server" | "rate_limit" | "quota" | undefined;

interface CallRecord {
  ts: number;
  success: boolean;
}

const DEFAULT_COOLDOWN_BY_HINT: Record<Exclude<CooldownHint, undefined>, number> = {
  network: 60_000,       // 网络: 1分钟
  server: 300_000,       // 5xx: 5分钟
  rate_limit: 600_000,   // 429: 10分钟
  quota: 3_600_000,      // 配额: 1小时(等重置)
};

export class CircuitBreaker {
  private state: CircuitState = "closed";
  private openedAt = 0;
  private cooldownMs: number = 600_000;
  private halfOpenProbes = 0;
  private records: CallRecord[] = [];
  private opts: Required<BreakerOptions>;
  private onStateChange?: (from: CircuitState, to: CircuitState) => void;

  constructor(opts: BreakerOptions = {}, onStateChange?: (from: CircuitState, to: CircuitState) => void) {
    this.opts = {
      failureThreshold: opts.failureThreshold ?? 3,
      failureRateThreshold: opts.failureRateThreshold ?? 0.5,
      rollingWindowMs: opts.rollingWindowMs ?? 300_000,
      cooldownMs: opts.cooldownMs ?? 600_000,
      halfOpenMaxProbe: opts.halfOpenMaxProbe ?? 1,
    };
    this.onStateChange = onStateChange;
  }

  /** 是否允许通过(熔断关闭或半开探测) */
  allow(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open") {
      const elapsed = Date.now() - this.openedAt;
      if (elapsed >= this.cooldownMs) {
        this.transition("half_open");
        return true;
      }
      return false;
    }
    if (this.state === "half_open") {
      return this.halfOpenProbes < this.opts.halfOpenMaxProbe;
    }
    return true;
  }

  /** 记录成功 */
  recordSuccess(): void {
    this.records.push({ ts: Date.now(), success: true });
    this.prune();
    if (this.state === "half_open") {
      this.transition("closed");
      this.halfOpenProbes = 0;
    }
  }

  /** 记录失败(可指定冷却分级) */
  recordFailure(hint?: CooldownHint): void {
    this.records.push({ ts: Date.now(), success: false });
    this.prune();

    if (this.state === "half_open") {
      // 半开探测失败 → 重新打开, 冷却时间加长
      this.halfOpenProbes++;
      this.cooldownMs = Math.min(
        this.cooldownMs * (this.halfOpenProbes + 1),
        3_600_000
      );
      this.transition("open");
      this.openedAt = Date.now();
      return;
    }

    // 检查是否应该打开熔断
    if (this.shouldOpen()) {
      this.cooldownMs = hint
        ? DEFAULT_COOLDOWN_BY_HINT[hint]
        : this.opts.cooldownMs;
      this.transition("open");
      this.openedAt = Date.now();
    }
  }

  /** 强制打开 */
  forceOpen(hint?: CooldownHint): void {
    this.cooldownMs = hint
      ? DEFAULT_COOLDOWN_BY_HINT[hint]
      : this.opts.cooldownMs;
    this.transition("open");
    this.openedAt = Date.now();
  }

  /** 强制关闭(重置) */
  reset(): void {
    this.transition("closed");
    this.records = [];
    this.halfOpenProbes = 0;
  }

  /** 当前状态 */
  get currentState(): CircuitState {
    // 半开态超时自动回到 open
    if (this.state === "half_open") {
      return "half_open";
    }
    return this.state;
  }

  /** 距离下次探测还有多少 ms(0 = 立即) */
  get msUntilProbe(): number {
    if (this.state !== "open") return 0;
    const elapsed = Date.now() - this.openedAt;
    return Math.max(0, this.cooldownMs - elapsed);
  }

  private shouldOpen(): boolean {
    const recent = this.recentCalls();
    if (recent.length < this.opts.failureThreshold) return false;
    const failures = recent.filter((r) => !r.success).length;
    if (failures >= this.opts.failureThreshold) return true;
    return failures / recent.length >= this.opts.failureRateThreshold;
  }

  private recentCalls(): CallRecord[] {
    const cutoff = Date.now() - this.opts.rollingWindowMs;
    return this.records.filter((r) => r.ts >= cutoff);
  }

  private prune(): void {
    const cutoff = Date.now() - this.opts.rollingWindowMs * 2;
    this.records = this.records.filter((r) => r.ts >= cutoff);
  }

  private transition(to: CircuitState): void {
    if (this.state !== to) {
      const from = this.state;
      this.state = to;
      this.onStateChange?.(from, to);
    }
  }
}
