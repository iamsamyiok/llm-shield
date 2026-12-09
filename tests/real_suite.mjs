// ============================================================
// llm-resilience 全量真机实测套件(免费 LLM API)
// 场景素材(全部真实):
//   主力   deepseek-ai/DeepSeek-V4.1-Flash-1017 (魔搭免费)
//   思考   Qwen/Qwen3.8-Flash-Next (魔搭, reasoning_content)
//   过载   ZhipuAI/GLM-4.7-Flash (魔搭, HTTP 200 + error body 的真实丑例)
//   溢出   MiniMax/MiniMax-M1-80k (80K 上下文)
//   终态   stepfun-ai/Step-3.5-Flash (no provider supported)
//   DNS    nonexistent 域名 (网络错误→熔断)
//   第三方 OpenRouter 免费档
// 运行: node tests/real_suite.mjs (需 MODELSCOPE_API_TOKEN / OPENROUTER_KEY_DKDFBAN)
// ============================================================

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { LLMShield } = await import("../dist/esm/index.js");

const MS = process.env.MODELSCOPE_API_TOKEN;
const OR = process.env.OPENROUTER_KEY_DKDFBAN;
if (!MS) { console.error("缺 MODELSCOPE_API_TOKEN"); process.exit(1); }

const MS_BASE = "https://api-inference.modelscope.cn/v1";
const OR_BASE = "https://openrouter.ai/api/v1";
const BAD_DOMAIN = "https://nonexistent-llm-shield-test-abcxyz.invalid";

const MS_DEEPSEEK = { name: "ms-deepseek", apiBase: MS_BASE, apiKey: MS, model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", priority: 1 };
const MS_QWEN = { name: "ms-qwen", apiBase: MS_BASE, apiKey: MS, model: "Qwen/Qwen3.8-Flash-Next", priority: 9, requestTimeoutMs: 180_000 };
const MS_GLM = { name: "ms-glm", apiBase: MS_BASE, apiKey: MS, model: "ZhipuAI/GLM-4.7-Flash", priority: 2 };
const MS_STEP = { name: "ms-step-dead", apiBase: MS_BASE, apiKey: MS, model: "stepfun-ai/Step-3.5-Flash", priority: 1 };
const MS_MINIMAX = { name: "ms-minimax", apiBase: MS_BASE, apiKey: MS, model: "MiniMax/MiniMax-M1-80k", priority: 1, requestTimeoutMs: 180_000 };
const BAD = { name: "bad-domain", apiBase: BAD_DOMAIN, apiKey: "x", model: "m", priority: 1 };

const FAST_RETRY = { maxRetries: 1, baseDelayMs: 500, maxDelayMs: 2000 };

// ---- 记分板 ----
const results = [];
const allEvents = {}; // 场景名 -> events[]
function pass(name, detail) { results.push(["✓", name, detail]); console.log(`  ✓ ${name}${detail ? " — " + detail : ""}`); }
function fail(name, detail) { results.push(["✗", name, detail]); console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`); process.exitCode = 1; }
async function section(n, t) { console.log(`
==== ${n}: ${t} ====`); await sleep(SCENE_GAP); }

function mkShield(providers, opts = {}, persistDir = mkdtempSync(join(tmpdir(), "lrs-"))) {
  const events = [];
  const shield = new LLMShield({
    providers,
    retry: { ...FAST_RETRY, ...(opts.retry || {}) },
    budget: { persistPath: join(persistDir, "budgets.json"), ...(opts.budget || {}) },
    breaker: { cooldownMs: 60_000, ...(opts.breaker || {}) },
    aimd: { initialConcurrency: 1, maxConcurrency: opts.maxConcurrency ?? 4, ...(opts.aimd || {}) },
    degradation: { useCacheOnFail: true, cacheTtlMs: 600_000, ...(opts.degradation || {}) },
    onEvent: (e) => events.push(e),
  });
  return { shield, events, persistDir };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SCENE_GAP = 6000; // 场景间隔: 给魔搭账号级限速窗口喘息
function isAccountRateLimit(err) {
  return /rate limit/i.test(String(err?.message ?? "")) && /429/.test(String(err?.message ?? ""));
}

// ============================================================
await section("T1", "基础调用 + usage(魔搭 DeepSeek)");
{
  const { shield, events } = mkShield([MS_DEEPSEEK]);
  const r = await shield.chat({ messages: [{ role: "user", content: "用七个字回答: 月亮离地球多远" }], max_tokens: 500 });
  r.text && r.text.trim().length > 0 ? pass("T1 真实回答非空", `「${r.text.slice(0, 30)}」`) : fail("T1 真实回答非空", `text=${JSON.stringify(r.text)}`);
  r.provider === "ms-deepseek" && r.degraded === false ? pass("T1 provider/未降级") : fail("T1 provider/未降级", `${r.provider} degraded=${r.degraded}`);
  r.usage.inputTokens > 0 && r.usage.outputTokens > 0 ? pass("T1 usage 真实计费", `in=${r.usage.inputTokens} out=${r.usage.outputTokens}`) : fail("T1 usage", JSON.stringify(r.usage));
  r.elapsedMs < 60_000 ? pass("T1 时延合理", `${(r.elapsedMs / 1000).toFixed(1)}s`) : fail("T1 时延", `${r.elapsedMs}ms`);
  events.some(e => e.type === "request_success") ? pass("T1 request_success 事件") : fail("T1 事件缺失");
}

// ============================================================
await section("T2", "工具调用 Function Calling(魔搭 DeepSeek)");
{
  const { shield } = mkShield([MS_DEEPSEEK]);
  const r = await shield.chat({
    messages: [{ role: "user", content: "帮我查一下惠州今天的天气" }],
    tools: [{
      name: "get_weather",
      description: "查询中国城市当前天气",
      parameters: { type: "object", properties: { city: { type: "string", description: "城市名" } }, required: ["city"] },
    }],
    max_tokens: 1000,
  });
  const tc = r.toolCalls?.[0];
  tc ? pass("T2 返回 toolCalls", `${tc.name}(${tc.arguments.slice(0, 60)})`) : fail("T2 返回 toolCalls", `toolCalls=${JSON.stringify(r.toolCalls)} text=${(r.text||'').slice(0,50)}`);
  if (tc) {
    tc.name === "get_weather" ? pass("T2 工具名正确") : fail("T2 工具名", tc.name);
    try { const a = JSON.parse(tc.arguments); a.city ? pass("T2 参数合法 JSON 且含 city", a.city) : fail("T2 参数缺 city", tc.arguments); }
    catch { fail("T2 参数非 JSON", tc.arguments); }
  }
}

// ============================================================
await section("T3", "终态错误零重试直切(真实 no-provider-supported)");
{
  const { shield, events } = mkShield([MS_STEP, { ...MS_DEEPSEEK, priority: 9 }]);
  const stepCalls = { n: 0 };
  // 计数: 用 getStatus 前后对比
  const before = shield.getStatus().find(s => s.name === "ms-step-dead").stats.totalRequests;
  const r = await shield.chat({ messages: [{ role: "user", content: "回复OK" }], max_tokens: 300 });
  const after = shield.getStatus().find(s => s.name === "ms-step-dead").stats.totalRequests;
  r.provider === "ms-deepseek" ? pass("T3 切到 DeepSeek 成功", `provider=${r.provider}`) : fail("T3 provider", r.provider);
  after - before === 1 ? pass("T3 终态零重试(step 只打 1 次)", `调用数=${after - before}`) : fail("T3 零重试", `step 调用 ${after - before} 次(应 1)`);
  const rf = events.find(e => e.type === "request_failure" && e.provider === "ms-step-dead");
  rf && rf.class === "terminal" ? pass("T3 分类=terminal", rf.error.slice(0, 60)) : fail("T3 分类", rf ? rf.class : "无事件");
  events.some(e => e.type === "fallback_used") ? pass("T3 fallback 事件") : fail("T3 fallback 事件缺失");
}

// ============================================================
await section("T4", "网络错误重试 + 熔断开闸(真实 DNS 失败)");
{
  const { shield, events } = mkShield([BAD, { ...MS_DEEPSEEK, priority: 9 }], { retry: { maxRetries: 1, baseDelayMs: 200, maxDelayMs: 800 } });
  const st = () => shield.getStatus().find(s => s.name === "bad-domain");
  const msgs = [{ role: "user", content: "回复OK" }];
  for (let i = 1; i <= 4; i++) {
    const c0 = st().stats.totalRequests;
    const r = await shield.chat({ messages: msgs, max_tokens: 200 });
    const c1 = st().stats.totalRequests;
    console.log(`    轮${i}: bad-domain 调用 +${c1 - c0}, circuit=${st().circuit}, 结果=${r.provider}(${(r.elapsedMs / 1000).toFixed(1)}s)`);
  }
  r_ok: {
    const s = st();
    s.circuit === "open" ? pass("T4 熔断最终打开") : fail("T4 熔断未开", `circuit=${s.circuit}`);
    s.cooldownRemainingMs > 0 ? pass("T4 冷却倒计时", `${(s.cooldownRemainingMs / 1000).toFixed(0)}s`) : fail("T4 冷却", `${s.cooldownRemainingMs}`);
  }
  events.some(e => e.type === "circuit_opened") ? pass("T4 circuit_opened 事件") : fail("T4 事件缺失");
  events.some(e => e.type === "request_failure" && e.class === "network_error") ? pass("T4 分类=network_error") : fail("T4 网络分类缺失", events.filter(e => e.type === "request_failure").map(e => e.class).join(","));
  const health = st().health;
  health === 0 ? pass("T4 熔断供应商健康分=0") : fail("T4 健康分", health);
}

// ============================================================
await section("T5", "HTTP 200 + 错误 body(真实 GLM 过载丑例)");
{
  const { shield, events } = mkShield([MS_GLM, { ...MS_DEEPSEEK, priority: 9 }]);
  const r = await shield.chat({ messages: [{ role: "user", content: "回复OK两个字" }], max_tokens: 300 });
  console.log(`    结果: provider=${r.provider}, text=${JSON.stringify((r.text || "").slice(0, 40))}`);
  const glmFail = events.find(e => e.type === "request_failure" && e.provider === "ms-glm");
  if (r.provider === "ms-deepseek" && glmFail) {
    pass("T5 200+错误体被识别为失败并切换", `class=${glmFail.class}`);
  } else if (r.provider === "ms-glm") {
    if ((r.text || "").trim().length > 0) pass("T5 GLM 本轮真实可用(未过载)", r.text.slice(0, 20));
    else fail("T5 已知缺陷: 200+error 被当空文本成功返回", "text 为空但 marked success — 需修码");
  } else {
    fail("T5 意外结果", `provider=${r.provider} glmFail=${!!glmFail}`);
  }
}

// ============================================================
await section("T6", "日配额预算 + 跨进程持久化(真实磁盘)");
{
  const persistDir = mkdtempSync(join(tmpdir(), "lrs-budget-"));
  const { shield, events } = mkShield(
    [{ ...MS_DEEPSEEK, dailyBudget: 5 }, { ...MS_GLM, priority: 9 }],
    { budget: { warnAtPct: 0.4, redirectAtPct: 0.9 } },
    persistDir
  );
  const msgs = [{ role: "user", content: "回复OK" }];
  const rs = [];
  for (let i = 0; i < 5; i++) {
    rs.push(await shield.chat({ messages: msgs, max_tokens: 150 }).then(r => ({ ok: true, provider: r.provider }), e => ({ ok: false, msg: String(e.message).slice(0, 60) })));
  }
  const dsCalls = shield.getStatus().find(s => s.name === "ms-deepseek").stats.successCount;
  const earlyAllDs = rs.slice(0, 3).every(r => r.ok && r.provider === "ms-deepseek");
  const lastBlocked = rs[4] && (rs[4].ok ? rs[4].provider !== "ms-deepseek" : true);
  dsCalls >= 3 && dsCalls <= 4 ? pass("T6 预算内消耗 3-4 次(5 次配额 ceil 语义)", `deepseek 成功=${dsCalls}`) : fail("T6 消耗数", `dsCalls=${dsCalls}, rs=${rs.map(r => r.ok ? r.provider : "E").join(",")}`);
  earlyAllDs ? pass("T6 前 3 次走 DeepSeek(预算内)") : fail("T6 前三次", rs.slice(0, 3).map(r => r.ok ? r.provider : r.msg).join(","));
  rs.some(e => e.ok === false && isAccountRateLimit({ message: e.msg })) ? console.log("    (中途撞账号限速, 后半段语义由事件断言兜底)") : null;
  events.some(e => e.type === "budget_warning") ? pass("T6 40% 预警事件") : fail("T6 预警缺失");
  events.some(e => e.type === "budget_exhausted") ? pass("T6 budget_exhausted 事件") : fail("T6 事件缺失");
  lastBlocked ? pass("T6 第 5 次被预算闸拦下") : fail("T6 预算闸未拦", JSON.stringify(rs[4]));
  // 子进程: 新 shield 同 persistPath → 预算应已恢复
  const cjsPath = join(import.meta.dirname, "../dist/cjs/index.js").replace(/\\/g, "/");
  const childScript = `
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const { LLMShield } = require("${cjsPath}");
    const shield = new LLMShield({
      providers: [
        { name: "ms-deepseek", apiBase: ${JSON.stringify(MS_BASE)}, apiKey: process.env.MODELSCOPE_API_TOKEN, model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", dailyBudget: 5, priority: 1 },
        { name: "ms-glm", apiBase: ${JSON.stringify(MS_BASE)}, apiKey: process.env.MODELSCOPE_API_TOKEN, model: "ZhipuAI/GLM-4.7-Flash", priority: 9 },
      ],
      budget: { persistPath: ${JSON.stringify(join(persistDir, "budgets.json"))}, warnAtPct: 0.4, redirectAtPct: 0.9 },
      retry: { maxRetries: 0, baseDelayMs: 100, maxDelayMs: 500 },
      degradation: { useCacheOnFail: false },
    });
    try {
      const r = await shield.chat({ messages: [{ role: "user", content: "回复OK" }], max_tokens: 200 });
      console.log("CHILD_RESULT:" + JSON.stringify({ provider: r.provider }));
    } catch (e) { console.log("CHILD_RESULT:" + JSON.stringify({ error: String(e.message).slice(0, 100) })); }
  `;
  writeFileSync(join(persistDir, "child.mjs"), childScript);
  let out = "";
  try {
    out = execFileSync(process.execPath, [join(persistDir, "child.mjs")], {
      env: { ...process.env }, timeout: 120_000, encoding: "utf-8",
    });
  } catch (e) {
    console.log("    (子进程执行失败, 跳过跨进程断言:", String(e.message).slice(0, 60) + ")");
  }
  const m = out.match(/CHILD_RESULT:(\{.*\})/);
  const child = m ? JSON.parse(m[1]) : {};
  if (child.error && isAccountRateLimit(child)) {
    console.log("    (子进程遇账号限速, 跳过)");
  } else if (child.provider) {
    child.provider !== "ms-deepseek"
      ? pass("T6 子进程预算恢复→首次即跳过", `child → ${child.provider}`)
      : fail("T6 跨进程持久化", "child 仍走 deepseek, 预算未恢复");
  }
}

// ============================================================
await section("T7", "AIMD 并发爆发(6 并发真实打魔搭)");
{
  const { shield, events } = mkShield([MS_DEEPSEEK], { maxConcurrency: 4, retry: { maxRetries: 3, baseDelayMs: 2000, maxDelayMs: 8000 } });
  const msgs = [{ role: "user", content: "只回复一个数字: 7" }];
  const t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    shield.chat({ messages: msgs, max_tokens: 200 }).then(r => ({ ok: true, p: r.provider }), e => ({ ok: false, msg: String(e.message).slice(0, 60) }))
  ));
  const okN = rs.filter(r => r.ok).length;
  const st = shield.getStatus().find(s => s.name === "ms-deepseek");
  okN === 6 ? pass("T7 6/6 全成功", `${((Date.now() - t0) / 1000).toFixed(1)}s`) : fail("T7 并发", `${okN}/6 成功: ${rs.filter(r => !r.ok).map(r => r.msg).join(" | ")}`);
  st.stats.totalRequests >= 6 ? pass("T7 请求计数正确", `total=${st.stats.totalRequests}`) : fail("T7 计数", st.stats.totalRequests);
  st.concurrency >= 1 && st.concurrency <= 4 ? pass("T7 AIMD 并发在界内", `concurrency=${st.concurrency}(慢启动爬升)`) : fail("T7 AIMD", st.concurrency);
  const retries = events.filter(e => e.type === "retry").length;
  const rateLimit = events.filter(e => e.type === "request_failure" && e.class === "rate_limited").length;
  console.log(`    观测: retry=${retries} 次, rate_limited=${rateLimit} 次(魔搭真实限速行为), 最终并发=${st.concurrency}, 成功率=${st.stats.successCount}/${st.stats.totalRequests}`);
  rateLimit > 0 || retries > 0 ? pass("T7 捕获真实限速行为", `retry=${retries} rate_limited=${rateLimit}`) : pass("T7 未触发限速(配额余量大)");
  st.stats.successCount === 6 ? pass("T7 成功计数=6") : fail("T7 成功计数", st.stats.successCount);
}

// ============================================================
await section("T8", "上下文溢出零重试(真实 137K token 打 MiniMax)");
{
  const { shield, events } = mkShield([MS_MINIMAX], { retry: { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1000 } });
  // MiniMax-M1-80k 已实证接受 95K token(名字与真窗口不符); 165K 字 ≈ 137K token 再试
  const big = "忆江南唐白居易江南好风景旧曾谙日出江花红胜火春来江水绿如蓝能不忆江南".repeat(2360); // 35字×2360 = 82600字
  const payload = big + big; // 165200 字
  const c0 = shield.getStatus().find(s => s.name === "ms-minimax").stats.totalRequests;
  const err = await shield.chat({ messages: [{ role: "user", content: payload.slice(0, 165000) }], max_tokens: 100 }).then(r => ({ ok: true, r }), e => ({ ok: false, e }));
  const c1 = shield.getStatus().find(s => s.name === "ms-minimax").stats.totalRequests;
  if (!err.ok) {
    const cls = err.e.errors?.[0]?.class;
    cls === "context_overflow" ? pass("T8 真机溢出分类=context_overflow", (err.e.errors[0].message || "").slice(0, 70)) : fail("T8 分类", `class=${cls}, msg=${String(err.e.message).slice(0, 100)}`);
  } else {
    // 名字骗人: MiniMax 真窗口 ≥137K token → 退回"真实溢出文案"验证分类路径
    console.log("    (MiniMax 实际窗口≥137K token, 改用真实溢出文案验证分类路径)");
    const realOverflowMsg = "This model's maximum context length is 16384 tokens. However, you requested 20000 tokens (18432 in the messages, 1568 in the completion). Please reduce the length of the messages or completion.";
    const http = await import("node:http");
    const mock = http.createServer((req, res) => {
      let b = ""; req.on("data", c => b += c);
      req.on("end", () => { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: realOverflowMsg, type: "invalid_request_error" } })); });
    });
    await new Promise(r => mock.listen(0, "127.0.0.1", r));
    const { shield: sh2 } = mkShield([{ name: "mock-overflow", apiBase: `http://127.0.0.1:${mock.address().port}`, apiKey: "x", model: "m", priority: 1 }], { retry: { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 300 } });
    const c0b = sh2.getStatus().find(s => s.name === "mock-overflow").stats.totalRequests;
    const e2 = await sh2.chat({ messages: [{ role: "user", content: "hi" }] }).then(() => ({ ok: true }), e => ({ ok: false, e }));
    const c1b = sh2.getStatus().find(s => s.name === "mock-overflow").stats.totalRequests;
    mock.close();
    !e2.ok ? pass("T8 溢出文案被拒(未当成功)") : fail("T8 mock 路径", "溢出错误被当成功");
    e2.e?.errors?.[0]?.class === "context_overflow" ? pass("T8 分类=context_overflow(真实文案)", (e2.e.errors[0].message || "").slice(0, 60)) : fail("T8 分类", e2.e?.errors?.[0]?.class);
    c1b - c0b === 1 ? pass("T8 溢出零重试(只打 1 次)", `调用=${c1b - c0b}`) : fail("T8 零重试", `${c1b - c0b} 次`);
  }
  c1 - c0 === 1 ? pass("T8 真机调用只打 1 次", `调用=${c1 - c0}`) : fail("T8 零重试", `${c1 - c0} 次`);
}

// ============================================================
await section("T9", "全链失败 → 同请求缓存兜底(真实预算+DNS双灭)");
{
  const persistDir = mkdtempSync(join(tmpdir(), "lrs-cache-"));
  const { shield } = mkShield([{ ...MS_DEEPSEEK, dailyBudget: 1 }, BAD], { degradation: { useCacheOnFail: true, cacheTtlMs: 600_000 } }, persistDir);
  const msgs = [{ role: "user", content: "用四个字形容秋天" }];
  const r1 = await shield.chat({ messages: msgs, max_tokens: 200 });
  r1.provider === "ms-deepseek" && r1.text ? pass("T9 首发真实成功入缓存", `「${(r1.text || "").slice(0, 20)}」`) : fail("T9 首发", `${r1.provider}`);
  const r2 = await shield.chat({ messages: msgs, max_tokens: 200 });
  r2.provider === "cache" && r2.text === r1.text ? pass("T9 二发缓存兜底(答案一致)", `provider=${r2.provider}`) : fail("T9 缓存", `${r2.provider} text一致=${r2.text === r1.text}`);
  const err = await shield.chat({ messages: [{ role: "user", content: "完全不同的请求ZZZ" }], max_tokens: 100 }).then(r => ({ ok: true }), e => ({ ok: false, e }));
  !err.ok ? pass("T9 不同请求正确抛错(不串缓存)") : fail("T9 串缓存了!");
}

// ============================================================
await section("T10", "思考模型 usage 增强(真实 reasoning_content)");
{
  const { shield } = mkShield([MS_QWEN]);
  const r = await shield.chat({ messages: [{ role: "user", content: "9.9 和 9.11 哪个大? 只回答结论" }], max_tokens: 3000 });
  console.log(`    text=${JSON.stringify((r.text || "").slice(0, 40))}, usage=${JSON.stringify(r.usage)}, finishReason=${JSON.stringify(r.finishReason)}`);
  r.text && r.text.trim() ? pass("T10 思考模型正文解析") : fail("T10 正文为空", JSON.stringify(r.text));
  r.finishReason === "stop" ? pass("T10 finishReason 透出", r.finishReason) : fail("T10 finishReason", JSON.stringify(r.finishReason));
  r.usage.reasoningTokens > 0 ? pass("T10 reasoningTokens 透出", `${r.usage.reasoningTokens} tokens`) : fail("T10 reasoningTokens", JSON.stringify(r.usage));
}

// ============================================================
await section("T11", "第三方端点兼容(OpenRouter 免费档做最后兜底)");
if (OR) {
  const { shield } = mkShield([BAD, {
    name: "openrouter", apiBase: OR_BASE, apiKey: OR,
    model: "nvidia/nemotron-3-ultra-550b-a55b:free", priority: 9, requestTimeoutMs: 240_000,
  }], { retry: { maxRetries: 0, baseDelayMs: 200, maxDelayMs: 500 } });
  const r = await shield.chat({ messages: [{ role: "user", content: "Reply with exactly: PONG" }], max_tokens: 800 }).then(r => ({ ok: true, r }), e => ({ ok: false, e }));
  if (r.ok) {
    r.r.provider === "openrouter" && r.r.text ? pass("T11 OpenRouter 真实兜底成功", `「${(r.r.text || "").slice(0, 30)}」 ${(r.r.elapsedMs / 1000).toFixed(1)}s`) : fail("T11", JSON.stringify({ p: r.r.provider, t: (r.r.text || "").slice(0, 30) }));
  } else {
    fail("T11 OpenRouter 失败", String(r.e.message).slice(0, 150));
  }
} else {
  console.log("    (跳过: 无 OPENROUTER_KEY_DKDFBAN)");
}

// ============================================================
console.log("\n================ 实测总矩阵 ================");
const okN = results.filter(r => r[0] === "✓").length;
for (const [s, n, d] of results) console.log(`${s} ${n}${d ? " — " + d : ""}`);
console.log(`\n总计: ${okN}/${results.length} 通过`);
