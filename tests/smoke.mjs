// ============================================================
// llm-shield 冒烟测试 — 零依赖, node tests/smoke.mjs
// 本地 mock HTTP 服务器模拟: 429重试 / 限速耗尽切换 / 配额跳过 /
// 熔断开启 / 缓存降级 / CJS require
// ============================================================

import http from "node:http";
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { LLMShield, ErrorClass } = await import("../dist/esm/index.js");

// ---- mock 服务器 ----

/** routes: { "/a": () => ({status, body}) } */
function startMock() {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const handler = routes[req.url];
      if (!handler) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end('{"error":"no route"}');
        return;
      }
      const out = handler(JSON.parse(raw || "{}"));
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(
        out.status === 200
          ? {
              choices: [{ message: { content: out.text ?? "mock-ok" } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
            }
          : { error: out.body ?? "mock-error" }
      ));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

let routes = {};
const server = await startMock();
const port = server.address().port;
const base = (path) => `http://127.0.0.1:${port}${path}`;

// ---- 辅助 ----

let passed = 0;
function ok(name, cond) {
  if (!cond) {
    console.error(`  ✗ ${name}`);
    process.exitCode = 1;
  } else {
    passed++;
    console.log(`  ✓ ${name}`);
  }
}

const FAST_RETRY = { maxRetries: 1, baseDelayMs: 20, maxDelayMs: 50 };
const tmpPersist = join(mkdtempSync(join(tmpdir(), "llmshield-")), "budgets.json");

// ============================================================
console.log("T1: 429 一次退避重试后成功");
{
  let aCalls = 0;
  const events = [];
  routes = {
    "/a/chat/completions": () => {
      aCalls++;
      return aCalls === 1 ? { status: 429, body: "rate limited" } : { status: 200, text: "from-A" };
    },
  };
  const shield = new LLMShield({
    providers: [{ name: "A", apiBase: base("/a"), apiKey: "k", model: "m-a", priority: 1 }],
    retry: FAST_RETRY,
    budget: { persistPath: tmpPersist },
    onEvent: (e) => events.push(e),
  });
  const r = await shield.chat({ messages: [{ role: "user", content: "hi" }] });
  ok("返回来自 A", r.provider === "A" && r.text === "from-A");
  ok("未降级", r.degraded === false);
  ok("A 被调 2 次(1 失败 + 1 成功)", aCalls === 2);
  ok("看到 retry 事件", events.some((e) => e.type === "retry"));
  ok("usage 解析正确", r.usage.inputTokens === 10 && r.usage.outputTokens === 5);
}

// ============================================================
console.log("T2: 限速耗尽 → 切换到低优先级供应商");
{
  const events = [];
  routes = {
    "/a/chat/completions": () => ({ status: 429, body: "rate limited" }),
    "/c/chat/completions": () => ({ status: 200, text: "from-C" }),
  };
  const shield = new LLMShield({
    providers: [
      { name: "A", apiBase: base("/a"), apiKey: "k", model: "m-a", priority: 1 },
      { name: "C", apiBase: base("/c"), apiKey: "k", model: "m-c", priority: 9 },
    ],
    retry: FAST_RETRY,
    budget: { persistPath: tmpPersist },
    onEvent: (e) => events.push(e),
  });
  const r = await shield.chat({ messages: [{ role: "user", content: "hi" }] });
  ok("从 C 拿到结果", r.provider === "C" && r.text === "from-C");
  ok("标记降级", r.degraded === true);
  ok("看到 fallback_used 事件", events.some((e) => e.type === "fallback_used" && e.from === "A" && e.to === "C"));
}

// ============================================================
console.log("T3: 配额耗尽(402) → 不再重试, 直接切换");
{
  let aCalls = 0;
  routes = {
    "/a/chat/completions": () => {
      aCalls++;
      return { status: 402, body: "insufficient balance" };
    },
    "/c/chat/completions": () => ({ status: 200, text: "from-C" }),
  };
  const shield = new LLMShield({
    providers: [
      { name: "A", apiBase: base("/a"), apiKey: "k", model: "m-a", priority: 1 },
      { name: "C", apiBase: base("/c"), apiKey: "k", model: "m-c", priority: 9 },
    ],
    retry: FAST_RETRY,
    budget: { persistPath: tmpPersist },
  });
  const r = await shield.chat({ messages: [{ role: "user", content: "hi" }] });
  ok("402 只打 1 次(零重试)", aCalls === 1);
  ok("结果来自 C", r.provider === "C");
}

// ============================================================
console.log("T4: 日配额预算 → 超限自动跳过");
{
  let aCalls = 0;
  routes = {
    "/a/chat/completions": () => {
      aCalls++;
      return { status: 200, text: "from-A" };
    },
    "/c/chat/completions": () => ({ status: 200, text: "from-C" }),
  };
  const shield = new LLMShield({
    providers: [
      { name: "BUD", apiBase: base("/a"), apiKey: "k", model: "m-a", priority: 1, dailyBudget: 3 },
      { name: "C", apiBase: base("/c"), apiKey: "k", model: "m-c", priority: 9 },
    ],
    retry: FAST_RETRY,
    budget: { persistPath: tmpPersist, warnAtPct: 0.5, redirectAtPct: 0.9 },
  });
  const msgs = [{ role: "user", content: "q" }];
  await shield.chat({ messages: msgs });
  await shield.chat({ messages: msgs });
  const r3 = await shield.chat({ messages: msgs });
  ok("BUD 被消费 2 次(90% 线=max(1,floor(2.7))=2, 保留提前量)", aCalls === 2);
  ok("第 3 次被预算闸拦下走 C", r3.provider === "C");
  const st = shield.getStatus().find((s) => s.name === "BUD");
  ok("状态快照: used/budget 正确", st && Math.abs(st.used - 2 / 3) < 0.01);
}

// ============================================================
console.log("T5: 连续 5xx → 熔断打开 → 后续请求秒跳");
{
  const events = [];
  let aCalls = 0;
  routes = {
    "/a/chat/completions": () => {
      aCalls++;
      return { status: 500, body: "server exploded" };
    },
    "/c/chat/completions": () => ({ status: 200, text: "from-C" }),
  };
  const shield = new LLMShield({
    providers: [
      { name: "A", apiBase: base("/a"), apiKey: "k", model: "m-a", priority: 1 },
      { name: "C", apiBase: base("/c"), apiKey: "k", model: "m-c", priority: 9 },
    ],
    retry: FAST_RETRY,
    budget: { persistPath: tmpPersist },
    onEvent: (e) => events.push(e),
  });
  const msgs = [{ role: "user", content: "x" }];
  await shield.chat({ messages: msgs }); // A 挂 1 次 + 重试 1 次 → recordFailure ×2
  await shield.chat({ messages: msgs }); // 又 ×2 → 阈值 3 → 第 3 次 recordFailure 时开闸
  await shield.chat({ messages: msgs });
  const openedBefore = events.filter((e) => e.type === "circuit_opened").length;
  ok("熔断开闸事件已发", openedBefore >= 1);
  const before = aCalls;
  await shield.chat({ messages: msgs }); // 熔断打开 → A 完全不被碰
  ok("熔断打开后 A 零调用", aCalls === before);
  const st = shield.getStatus().find((s) => s.name === "A");
  ok("状态: circuit=open", st.circuit === "open");
  ok("冷却剩余 > 0", st.cooldownRemainingMs > 0);
}

// ============================================================
console.log("T6: 全链失败 → 同请求哈希缓存兜底");
{
  let healthy = true;
  routes = {
    "/a/chat/completions": () => (healthy ? { status: 200, text: "cached-answer" } : { status: 503, body: "down" }),
    "/c/chat/completions": () => (healthy ? { status: 200, text: "c" } : { status: 503, body: "down" }),
  };
  const shield = new LLMShield({
    providers: [
      { name: "A", apiBase: base("/a"), apiKey: "k", model: "m-a", priority: 1 },
      { name: "C", apiBase: base("/c"), apiKey: "k", model: "m-c", priority: 9 },
    ],
    retry: FAST_RETRY,
    budget: { persistPath: tmpPersist },
    degradation: { useCacheOnFail: true, cacheTtlMs: 60_000 },
  });
  const msgs = [{ role: "user", content: "remember-me" }];
  const r1 = await shield.chat({ messages: msgs });
  ok("先拿到真实答案", r1.provider === "A");
  healthy = false; // 全站宕机
  const r2 = await shield.chat({ messages: msgs }); // 同请求 → 缓存命中
  ok("缓存兜底返回原答案", r2.provider === "cache" && r2.text === "cached-answer");
  const other = await shield.chat({ messages: [{ role: "user", content: "different" }]}).catch((e) => e);
  ok("不同请求不串缓存 → 抛错", other instanceof Error);
  ok("错误带 errors 明细", Array.isArray(other.errors) && other.errors.length === 2);
}

// ============================================================
console.log("T7: 网络错误分类 + CJS require");
{
  ok("ErrorClass 枚举导出", ErrorClass.RateLimited === "rate_limited");
}
{
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
  const out = execFileSync(process.execPath, ["-e", "const s = require('./dist/cjs/index.js'); console.log(typeof s.LLMShield, typeof s.CircuitBreaker)"], { cwd: pkgRoot });
  ok("CJS require 可用", String(out).trim() === "function function");
}

server.close();
console.log(`\n全部 ${passed} 项断言通过${process.exitCode ? "(存在失败)" : ""}`);
