// ============================================================
// llm-shield 真机验证 — mock 429 打头 → 真实魔搭 API 兜底
// 运行: source vault && MODELSCOPE_API_TOKEN=xxx node tests/real_check.mjs
// ============================================================

import http from "node:http";
import assert from "node:assert";

const { LLMShield } = await import("../dist/esm/index.js");

const token = process.env.MODELSCOPE_API_TOKEN;
if (!token) { console.error("缺 MODELSCOPE_API_TOKEN"); process.exit(1); }

// mock: 第一次请求必 429
const server = http.createServer((req, res) => {
  res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
  res.end('{"error":"mock rate limit"}');
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const mockBase = `http://127.0.0.1:${server.address().port}`;

const events = [];
const shield = new LLMShield({
  providers: [
    { name: "mock-429", apiBase: mockBase, apiKey: "x", model: "fake", priority: 1 },
    {
      name: "modelscope",
      apiBase: "https://api-inference.modelscope.cn/v1",
      apiKey: token,
      model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      priority: 9,
    },
  ],
  retry: { maxRetries: 1, baseDelayMs: 200, maxDelayMs: 1000 },
  budget: { persistPath: process.env.TEMP + "/llmshield-real-budgets.json" },
  onEvent: (e) => events.push(e.type),
});

console.log("发起请求: mock(429) → 魔搭 DeepSeek…");
const t0 = Date.now();
const r = await shield.chat({
  messages: [{ role: "user", content: "用五个字回答: 天空是什么颜色" }],
  max_tokens: 2000,
});
const secs = ((Date.now() - t0) / 1000).toFixed(1);

assert.strictEqual(r.provider, "modelscope", "应命中魔搭");
assert.ok(r.degraded, "应标记降级");
assert.ok(r.text.length > 0, "应有真实回答");
assert.ok(events.includes("fallback_used"), "应有 fallback 事件");

console.log(`✓ 真机验证通过 (${secs}s)`);
console.log(`  provider: ${r.provider} | degraded: ${r.degraded} | events: ${events.join(" → ")}`);
console.log(`  回答: ${r.text.slice(0, 50)}`);
console.log(`  usage: in=${r.usage.inputTokens} out=${r.usage.outputTokens}`);
console.log("  状态:", JSON.stringify(shield.getStatus().map((s) => ({ n: s.name, h: s.health.toFixed(2), c: s.circuit }))));

server.close();
