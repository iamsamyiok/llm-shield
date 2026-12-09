// ============================================================
// llm-shield types — 全部类型定义
// ============================================================

// ---- 错误分类(六类) ----
export enum ErrorClass {
  /** HTTP 429 + Retry-After(可退避重试, 同供应商) */
  RateLimited = "rate_limited",
  /** 日配额耗尽(免费档核心; 不重试同供应商, 切下一个) */
  QuotaExhausted = "quota_exhausted",
  /** HTTP 5xx / 服务端故障(可退避重试) */
  ServerError = "server_error",
  /** 网络超时 / DNS / SSL / 连接拒绝(可重试) */
  NetworkError = "network_error",
  /** 上下文溢出(可自修复: 截断/压缩) */
  ContextOverflow = "context_overflow",
  /** 永久错误: 401/403/404/参数错(不重试) */
  Terminal = "terminal",
}

// ---- 供应商配置 ----
export interface ProviderConfig {
  /** 唯一名称 */
  name: string;
  /** OpenAI 兼容 base URL(含 /v1 或不含, 自动处理) */
  apiBase: string;
  /** API 密钥(Bearer token) */
  apiKey: string;
  /** 模型名 */
  model: string;
  /** API 风格: "chat" = Chat Completions, "responses" = OpenAI Responses API */
  style?: "chat" | "responses";
  /** 日配额(请求数)。0 = 无限制(如本地 Ollama) */
  dailyBudget?: number;
  /** 重置 cron 表达式(默认 "0 0 * * *" = 每日零点) */
  resetCron?: string;
  /** 优先级(1 = 最高, 数字越小越优先) */
  priority?: number;
  /** 是否本地服务(无配额限制, 不做预算追踪) */
  local?: boolean;
  /** 额外请求头 */
  extraHeaders?: Record<string, string>;
  /** bash 可执行文件路径(Windows: 自动检测 Git Bash) */
  bashPath?: string;
  /** 连接超时 ms */
  connectTimeoutMs?: number;
  /** 请求超时 ms */
  requestTimeoutMs?: number;
}

// ---- 弹性配置 ----
export interface ResilienceConfig {
  providers: ProviderConfig[];
  /** 重试策略 */
  retry?: {
    maxRetries?: number;         // 默认 3
    baseDelayMs?: number;        // 默认 1000
    maxDelayMs?: number;         // 默认 60000
    jitter?: "none" | "full" | "equal";  // 默认 "full"
    respectRetryAfter?: boolean; // 默认 true
  };
  /** 熔断器 */
  breaker?: {
    failureThreshold?: number;          // 连续失败次数阈值(默认 3)
    failureRateThreshold?: number;      // 滚动窗口失败率阈值(默认 0.5)
    rollingWindowMs?: number;           // 滚动窗口(默认 300000 = 5分钟)
    cooldownMs?: number;                // 默认冷却(默认 600000 = 10分钟)
    halfOpenMaxProbe?: number;          // 半开探测并发上限(默认 1)
  };
  /** AIMD 并发控制 */
  aimd?: {
    initialConcurrency?: number;        // 默认 1
    ssthresh?: number;                  // 默认 8
    maxConcurrency?: number;            // 默认 8
    rttAggressive?: boolean;            // RTT 超时时是否额外减半
  };
  /** 预算追踪 */
  budget?: {
    persistPath?: string;               // 持久化路径(默认 ~/.llm-shield/budgets.json)
    warnAtPct?: number;                 // 告警阈值(默认 0.8)
    redirectAtPct?: number;             // 强制降级阈值(默认 0.95)
  };
  /** 降级策略 */
  degradation?: {
    /** 全链失败时: 返回缓存结果(如果可用) */
    useCacheOnFail?: boolean;           // 默认 true
    /** 缓存 TTL ms */
    cacheTtlMs?: number;                // 默认 3600000 = 1小时
    /** 全链失败时的最终报错信息前缀 */
    errorMessagePrefix?: string;        // 默认 "所有 LLM 供应商均不可用"
  };
  /** 事件回调 */
  onEvent?: (event: ShieldEvent) => void;
}

// ---- 事件 ----
export type ShieldEvent =
  | { type: "provider_degraded"; from: string; to: string; reason: string }
  | { type: "circuit_opened"; provider: string; cooldownMs: number }
  | { type: "circuit_closed"; provider: string }
  | { type: "budget_warning"; provider: string; usedPct: number }
  | { type: "budget_exhausted"; provider: string }
  | { type: "budget_reset"; provider: string }
  | { type: "fallback_used"; from: string; to: string; attempt: number }
  | { type: "retry"; provider: string; attempt: number; delayMs: number; error: string }
  | { type: "request_success"; provider: string; tokens: { input: number; cached: number; output: number } }
  | { type: "request_failure"; provider: string; class: ErrorClass; error: string };

// ---- 聊天请求 ----
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  max_tokens?: number;
}

// ---- 聊天响应 ----
export interface ChatResponse {
  text: string;
  toolCalls?: ToolCallResult[];
  /** 服务端 finish_reason("stop" | "length" | "tool_calls" | ...) */
  finishReason?: string;
  provider: string;
  model: string;
  usage: {
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    /** 思考模型的推理 token(如 Qwen/DeepSeek-R1 系) */
    reasoningTokens?: number;
  };
  /** 是否走了降级链(true = 非首选供应商) */
  degraded: boolean;
  /** 从请求到响应的墙钟毫秒 */
  elapsedMs: number;
}

export interface ToolCallResult {
  id: string;
  name: string;
  arguments: string;
}

// ---- 内部状态 ----
export interface ProviderState {
  name: string;
  config: ProviderConfig;
  /** 熔断器状态 */
  circuitState: "closed" | "open" | "half_open";
  /** 配额已用 */
  usedToday: number;
  /** 配额重置时间戳(ms) */
  resetAt: number;
  /** 健康评分(0-1) */
  healthScore: number;
  /** 滚动窗口: 最近 N 次调用结果 */
  recentResults: boolean[];
  /** AIMD 当前并发 */
  concurrency: number;
  /** 累计统计 */
  stats: {
    totalRequests: number;
    successCount: number;
    failureCount: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCachedTokens: number;
  };
}
