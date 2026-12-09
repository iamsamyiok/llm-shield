// ============================================================
// llm-shield — 公共 API
// 零依赖 LLM 弹性调用层: 重试/熔断/AIMD/配额预算/降级链
// ============================================================

// 主类
export { LLMShield } from "./shield.js";

// 独立组件(可单独使用)
export { CircuitBreaker } from "./breaker.js";
export type { CircuitState, BreakerOptions, CooldownHint } from "./breaker.js";

export { AimdController, ProviderBudget, backoffDelay, healthScore, isRetryable } from "./aimd.js";
export type { AimdOptions, RetryOptions, BudgetEntry, BudgetStatus, HealthScore } from "./aimd.js";

export { chatCompletions } from "./provider.js";

export {
  ErrorClass,
  classifyHttpError,
  classifyNetworkError,
  classifyBodyError,
  shouldSwitchProvider,
} from "./classifier.js";
export type { ClassifiedError } from "./classifier.js";

// 类型
export type {
  ProviderConfig,
  ResilienceConfig,
  ShieldEvent,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ToolDefinition,
  ToolCallResult,
  ProviderState,
} from "./types.js";
