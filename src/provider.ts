// ============================================================
// llm-shield OpenAI 兼容 HTTP 提供者 — Chat Completions 线格式
// 零外部依赖: 使用 Node 18+ 原生 fetch
// ============================================================

import type { ChatRequest, ProviderConfig, ToolCallResult } from "./types.js";

/**
 * 调用 Chat Completions 端点
 * 兼容: OpenAI / 魔搭 / DeepSeek / Ollama / vLLM / LiteLLM / 任意 OpenAI 兼容端点
 */
export async function chatCompletions(
  config: ProviderConfig,
  messages: ChatRequest["messages"],
  tools?: ChatRequest["tools"],
  temperature?: number,
  maxTokens?: number
): Promise<{ text: string; toolCalls: ToolCallResult[]; finishReason?: string; usage: { input: number; cached: number; output: number; reasoning: number } }> {
  const url = normalizeBase(config.apiBase) + "/chat/completions";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
  }
  if (config.extraHeaders) {
    Object.assign(headers, config.extraHeaders);
  }

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    stream: false,
  };
  if (tools?.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = "auto";
  }
  if (temperature !== undefined) body.temperature = temperature;
  if (maxTokens !== undefined) body.max_tokens = maxTokens;

  const timeoutMs = config.requestTimeoutMs ?? 120_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw Object.assign(new Error(`HTTP ${resp.status}: ${body.slice(0, 400)}`), {
        status: resp.status,
        provider: config.name,
      });
    }

    const data = (await resp.json()) as {
      choices?: Array<{
        message?: { content?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> };
        finish_reason?: string;
      }>;
      usage?: {
        prompt_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
      error?: unknown;
    };

    // 真实世界丑例: 部分端点(如魔搭 GLM 过载时)返回 HTTP 200 + 错误 JSON body
    if (data.error) {
      const msg = typeof data.error === "string"
        ? data.error
        : ((data.error as any)?.message ?? JSON.stringify(data.error));
      throw Object.assign(
        new Error(`Provider error in HTTP 200 body: ${String(msg).slice(0, 300)}`),
        { bodyError: String(msg), provider: config.name }
      );
    }

    const choice = data.choices?.[0];
    const text = choice?.message?.content ?? "";
    const toolCalls: ToolCallResult[] = (choice?.message?.tool_calls ?? []).map((tc) => ({
      id: tc.id ?? "",
      name: tc.function?.name ?? "",
      arguments: tc.function?.arguments ?? "{}",
    }));

    return {
      text,
      toolCalls,
      finishReason: choice?.finish_reason as string | undefined,
      usage: {
        input: data.usage?.prompt_tokens ?? 0,
        cached: data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        output: data.usage?.completion_tokens ?? 0,
        reasoning: data.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeBase(base: string): string {
  return base.replace(/\/+$/, "");
}
