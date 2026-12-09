// ============================================================
// 专项验证: HTTP 200 + 错误 body(GLM 过载丑例)的新代码行为
// 预期: bodyError 被分类为 server_error(可重试), 绝不返回空文本成功
// ============================================================

const { LLMShield } = await import("../dist/esm/index.js");

const MS = process.env.MODELSCOPE_API_TOKEN;
if (!MS) { console.error("缺 token"); process.exit(1); }

const events = [];
const shield = new LLMShield({
  providers: [
    { name: "glm", apiBase: "https://api-inference.modelscope.cn/v1", apiKey: MS, model: "ZhipuAI/GLM-4.7-Flash", priority: 1 },
  ],
  retry: { maxRetries: 1, baseDelayMs: 800, maxDelayMs: 3000 },
  budget: { persistPath: process.env.TEMP + "/lrs-bodyerror.json" },
  onEvent: (e) => events.push(e),
});

let bodyErrSeen = false, okSeen = false, emptySuccess = false;
for (let i = 0; i < 5; i++) {
  const r = await shield.chat({ messages: [{ role: "user", content: "回复OK两个字" }], max_tokens: 300 })
    .then(r => ({ ok: true, r }), e => ({ ok: false, e }));
  const bodyFail = events.filter(e => e.type === "request_failure" && String(e.error || "").includes("HTTP 200 body")).length;
  if (bodyFail > 0) bodyErrSeen = true;
  if (r.ok && (r.r.text || "").trim()) okSeen = true;
  if (r.ok && !(r.r.text || "").trim() && !r.r.toolCalls?.length) { emptySuccess = true; break; }
  console.log(`  轮${i + 1}: ${r.ok ? `成功 text=${JSON.stringify((r.r.text || "").slice(0, 20))}` : `失败 ${String(r.e.message).slice(0, 70)}`}`);
  await new Promise(res => setTimeout(res, 3000));
}

console.log("\n结果: 200+error出现=" + bodyErrSeen + ", 真实成功=" + okSeen + ", 空文本假成功=" + emptySuccess);
if (emptySuccess) { console.error("✗ 缺陷仍在: 200+error 被当成功"); process.exit(1); }
if (bodyErrSeen) {
  const cls = events.find(e => e.type === "request_failure" && String(e.error || "").includes("HTTP 200 body"));
  console.log(`✓ 200+error 被正确分类为 ${cls.class}(${cls.class === "server_error" ? "可重试 ✓" : "检查分类"})`);
} else if (okSeen) {
  console.log("✓ GLM 本轮未过载(正常返回), body-error 路径由单元逻辑覆盖");
}
console.log("事件流:", events.map(e => e.type + (e.class ? "/" + e.class : "")).join(" → "));
