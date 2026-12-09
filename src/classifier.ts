// ============================================================
// llm-shield 错误分类器 — 六类判定(限速/配额/5xx/网络/上下文溢出/永久)
// ============================================================

export enum ErrorClass {
  RateLimited = "rate_limited",
  QuotaExhausted = "quota_exhausted",
  ServerError = "server_error",
  NetworkError = "network_error",
  ContextOverflow = "context_overflow",
  Terminal = "terminal",
}

export interface ClassifiedError {
  class: ErrorClass;
  status?: number;
  /** Retry-After 头的秒数(如果服务端提供) */
  retryAfter?: number;
  /** 配额重置时间戳 ms(如果可推断) */
  resetsAt?: number;
  /** 原始错误信息 */
  raw: string;
  /** 是否建议重试(同供应商) */
  retryable: boolean;
}

/** 网络层错误关键词(不可达/超时/SSL) */
const NETWORK_PATTERNS = [
  /ECONNREFUSED/i, /ETIMEDOUT/i, /ECONNRESET/i, /ENOTFOUND/i,
  /socket hang ?up/i, /network/i, /timeout/i, /SSL/i, /certificate/i,
  /fetch failed/i, /abort/i,
];

/** 上下文溢出关键词 */
const OVERFLOW_PATTERNS = [
  /context length/i, /context window/i, /maximum context/i,
  /too many tokens/i, /token limit/i, /prompt is too long/i,
  /input token count.*exceeds/i, /exceeds.*context/i,
];

/** 配额耗尽关键词 */
const QUOTA_PATTERNS = [
  /insufficient balance/i, /quota exceeded/i, /quota exhausted/i,
  /daily limit/i, /usage limit/i, /billing/i,
  /credit/i, /balance.*insufficient/i,
];

/** 模型不可用关键词 */
const MODEL_UNAVAILABLE_PATTERNS = [
  /no provider supported/i, /model not found/i, /model.*unavailable/i,
  /does not exist/i, /decommissioned/i,
];

/** 永久错误关键词 */
const TERMINAL_PATTERNS = [
  /invalid api key/i, /unauthorized/i, /forbidden/i, /authentication/i,
  /permission denied/i, /invalid request/i, /malformed/i,
];

/** 过载/繁忙关键词(HTTP 200 但 body 是错误, 或无状态码可依时) */
const BUSY_PATTERNS = [
  /访问量过大/i, /稍后再试/i, /请求过于频繁/i, /服务繁忙/i,
  /overloaded/i, /too busy/i, /try again/i, /temporarily unavailable/i,
];

/**
 * 分类"藏在 HTTP 200 body 里的错误"(真实世界: 魔搭 GLM 过载返回 200 + 错误 JSON)
 */
export function classifyBodyError(bodyMsg: string): ClassifiedError {
  const raw = `BodyError: ${bodyMsg.slice(0, 300)}`;
  if (QUOTA_PATTERNS.some((p) => p.test(bodyMsg))) {
    return { class: ErrorClass.QuotaExhausted, raw, retryable: false };
  }
  if (OVERFLOW_PATTERNS.some((p) => p.test(bodyMsg))) {
    return { class: ErrorClass.ContextOverflow, raw, retryable: false };
  }
  if (BUSY_PATTERNS.some((p) => p.test(bodyMsg))) {
    return { class: ErrorClass.ServerError, raw, retryable: true };
  }
  // 未知 body 错误: 按可重试的 server_error 处理(退避重试后再切)
  return { class: ErrorClass.ServerError, raw, retryable: true };
}

/**
 * 从 HTTP 错误分类
 */
export function classifyHttpError(
  status: number,
  body: string,
  headers?: Record<string, string>,
): ClassifiedError {
  const raw = `HTTP ${status}: ${body.slice(0, 500)}`;

  // 429 = 限速
  if (status === 429) {
    const retryAfter = headers?.["retry-after"]
      ? parseInt(headers["retry-after"], 10)
      : undefined;
    // 检查是否是配额耗尽(而非纯限速)
    if (isQuotaError(body)) {
      return { class: ErrorClass.QuotaExhausted, status, raw, retryable: false };
    }
    return {
      class: ErrorClass.RateLimited,
      status,
      retryAfter: retryAfter ? retryAfter * 1000 : undefined,
      raw,
      retryable: true,
    };
  }

  // 401/403 = 认证/权限(永久)
  if (status === 401 || status === 403) {
    return { class: ErrorClass.Terminal, status, raw, retryable: false };
  }

  // 404 = 模型/端点不存在
  if (status === 404) {
    if (isModelUnavailable(body)) {
      return { class: ErrorClass.Terminal, status, raw, retryable: false };
    }
    return { class: ErrorClass.Terminal, status, raw, retryable: false };
  }

  // 400 = 请求错误(检查是否上下文溢出)
  if (status === 400) {
    if (OVERFLOW_PATTERNS.some((p) => p.test(body))) {
      return { class: ErrorClass.ContextOverflow, status, raw, retryable: false };
    }
    return { class: ErrorClass.Terminal, status, raw, retryable: false };
  }

  // 402 = 付费墙(配额/余额)
  if (status === 402) {
    return { class: ErrorClass.QuotaExhausted, status, raw, retryable: false };
  }

  // 422 = 不可处理的实体
  if (status === 422) {
    if (OVERFLOW_PATTERNS.some((p) => p.test(body))) {
      return { class: ErrorClass.ContextOverflow, status, raw, retryable: false };
    }
    return { class: ErrorClass.Terminal, status, raw, retryable: false };
  }

  // 5xx = 服务端故障(可重试)
  if (status >= 500) {
    return { class: ErrorClass.ServerError, status, raw, retryable: true };
  }

  // 其他 = 终态
  return { class: ErrorClass.Terminal, status, raw, retryable: false };
}

/**
 * 从网络错误分类(fetch 抛出的 TypeError / AbortError 等)
 */
export function classifyNetworkError(err: Error): ClassifiedError {
  const msg = err.message || "";
  const raw = `Network: ${msg}`;

  if (NETWORK_PATTERNS.some((p) => p.test(msg))) {
    return { class: ErrorClass.NetworkError, raw, retryable: true };
  }
  return { class: ErrorClass.NetworkError, raw, retryable: true };
}

/**
 * 从错误体文本细分类(当状态码不够判定时)
 */
function isQuotaError(body: string): boolean {
  return QUOTA_PATTERNS.some((p) => p.test(body));
}

function isModelUnavailable(body: string): boolean {
  return MODEL_UNAVAILABLE_PATTERNS.some((p) => p.test(body));
}

/**
 * 判断是否可重试(同供应商, 同请求)
 */
export function isRetryable(err: ClassifiedError): boolean {
  switch (err.class) {
    case ErrorClass.RateLimited:
      return true; // 限速: 退避后可重试
    case ErrorClass.ServerError:
      return true; // 5xx: 可能是暂时的
    case ErrorClass.NetworkError:
      return true; // 网络: 可能是暂时的
    case ErrorClass.ContextOverflow:
      return false; // 上下文溢出: 需要自修复
    case ErrorClass.QuotaExhausted:
      return false; // 配额耗尽: 切供应商
    case ErrorClass.Terminal:
      return false; // 永久: 不重试
    default:
      return false;
  }
}

/**
 * 判断是否应切供应商(而非重试同供应商)
 */
export function shouldSwitchProvider(err: ClassifiedError): boolean {
  switch (err.class) {
    case ErrorClass.QuotaExhausted:
      return true; // 配额耗尽: 该供应商今天完了
    case ErrorClass.Terminal:
      return true; // 永久: 换供应商
    case ErrorClass.RateLimited:
      return false; // 限速: 可退避重试
    case ErrorClass.ServerError:
      return false; // 5xx: 可退避重试
    case ErrorClass.NetworkError:
      return false; // 网络: 可退避重试
    case ErrorClass.ContextOverflow:
      return false; // 需要截断上下文(自修复)
    default:
      return false;
  }
}
