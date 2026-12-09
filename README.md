# llm-shield

**零依赖的 LLM API 弹性调用层** — 让你的应用在免费档/多供应商环境下永不硬崩。

```bash
npm install llm-shield
```

- **0 runtime dependencies**(仅 Node 18+ 原生 API: `fetch` / `crypto` / `fs`)
- TypeScript 编写, ESM + CJS 双输出, 完整类型
- 一行代码接入任意 OpenAI 兼容端点(OpenAI / DeepSeek / ModelScope / Ollama / vLLM / LiteLLM…)

## 为什么需要它

免费 LLM API 的现实: 429 随时来、日配额说没就没、5xx 是家常便饭、模型悄悄下线。
llm-shield 把这些全部变成**自动处理的背景事件**:

```
请求 → 选路(优先级+健康分) → AIMD并发门 → 预算闸 → 调用
         ↑                        ↓失败
    熔断器(冷却分级) ← 记录 ← 智能重试(类别感知退避)
         ↓全部失败
    同请求哈希缓存兜底 → 带明细抛错
```

## 六大机制

| 机制 | 说明 |
|---|---|
| **错误分类器** | 六类判定: 限速/配额耗尽/5xx/网络/上下文溢出/永久。每类不同策略 |
| **智能重试** | 指数退避+全抖动; 优先读 `Retry-After`; 终态/配额错误**零重试**直切供应商 |
| **熔断器** | Closed→Open→HalfOpen 三态; 冷却分级(网络60s/5xx 5min/429 10min/配额 1h); 半开探测, 失败冷却指数加长 |
| **AIMD 并发** | TCP 拥塞控制移植: 成功加性增加(慢启动→拥塞避免), 429 乘性减半 |
| **配额预算** | 日配额追踪+持久化(`~/.llm-shield/budgets.json`), 80% 预警→95% 强制降级→重置回归 |
| **降级链** | 优先级池逐个切换 → 全灭时同请求哈希缓存兜底 → 带 `errors[]` 明细抛错 |

## 快速开始

```ts
import { LLMShield } from "llm-shield";

const shield = new LLMShield({
  providers: [
    { name: "modelscope", apiBase: "https://api-inference.modelscope.cn/v1",
      apiKey: process.env.MS_TOKEN, model: "deepseek-ai/DeepSeek-V3",
      dailyBudget: 2000, priority: 1 },                 // 免费档: 管配额
    { name: "deepseek",   apiBase: "https://api.deepseek.com/v1",
      apiKey: process.env.DS_TOKEN, model: "deepseek-chat",
      priority: 5 },                                    // 付费兜底
    { name: "ollama",     apiBase: "http://127.0.0.1:11434/v1",
      apiKey: "", model: "qwen3:8b", local: true, priority: 9 }, // 本地保底
  ],
  retry:   { maxRetries: 2, baseDelayMs: 1000 },
  breaker: { failureThreshold: 3, cooldownMs: 600_000 },
  budget:  { warnAtPct: 0.8, redirectAtPct: 0.95 },
  degradation: { useCacheOnFail: true, cacheTtlMs: 3_600_000 },
  onEvent: (e) => console.log("[shield]", e.type, e),
});

const r = await shield.chat({
  messages: [{ role: "user", content: "你好" }],
});
console.log(r.text);             // 答案
console.log(r.provider);         // 实际命中的供应商(含 "cache")
console.log(r.degraded);         // 是否走了降级链
console.log(r.finishReason);     // 服务端结束原因: "stop" | "length" | "tool_calls"…
console.log(r.usage.reasoningTokens); // 思考模型的推理 token(Qwen/DeepSeek-R1 系)
```

### 工具调用(Function Calling)

```ts
const r = await shield.chat({
  messages: [...],
  tools: [{
    name: "get_weather",
    description: "查询天气",
    parameters: { type: "object", properties: { city: { type: "string" } } },
  }],
});
if (r.toolCalls?.length) {
  // { id, name, arguments } — 与 OpenAI 格式一致
}
```

### 观测

```ts
shield.getStatus();
// [{ name, model, priority, circuit, cooldownRemainingMs, concurrency,
//    used, budget, health, stats: { totalRequests, successCount, ... } }]

shield.flush(); // 手动持久化预算(每次调用后已自动存盘)
```

## 设计要点

- **缓存不串答案**: 降级缓存按请求哈希(SHA-256 of messages+tools+params)精确命中, 不同请求绝不会拿到别人的答案
- **配额即预算**: 每个 provider 声明 `dailyBudget`, shield 内部记账(成功/失败都计次), 超过 `redirectAtPct` 后自动让位给下一家, 跨进程重启从磁盘恢复
- **重试很克制**: 限速/5xx/网络错误才退避重试; 401/403/404/402/上下文溢出一律零重试直接切供应商——不浪费免费配额
- **熔断冷却分级**: 网络抖动 1 分钟就恢复探测, 配额耗尽冷却 1 小时(等重置), 半开探测失败冷却加倍(封顶 1h)
- **200+错误体识别**: 真实世界存在"HTTP 200 但 body 是错误 JSON"的端点(如魔搭 GLM 过载时), shield 会识别并将其按过载类错误退避重试, 不会当空文本成功返回

## License

MIT © [iamsamyiok](https://github.com/iamsamyiok)
