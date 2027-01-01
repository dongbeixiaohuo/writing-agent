import type { ModelError } from './types.js';

/** Carries structured provider evidence to the host without changing the tool's error code. */
export class ModelRequestFailure extends Error {
  constructor(code: string, readonly provider: string, readonly model: string, readonly failure: ModelError) {
    super(code);
  }
}

/** Known request refusals. The same writing assignment can be retried after correction. */
export const MODEL_SERVICE_PAUSE_CODES = [
  'QUOTA_EXCEEDED', 'AUTH_FAILED', 'MODEL_UNSUPPORTED', 'INVALID_REQUEST', 'RATE_LIMITED', 'PROVIDER_UNAVAILABLE', 'MODEL_CONTENT_FILTERED',
] as const;

export function isModelServicePause(code: unknown): boolean {
  return MODEL_SERVICE_PAUSE_CODES.some(value => value === code);
}

export const INVALID_MESSAGE_START = 'message_start 缺少稳定的 message id 或出现重复';
export const UNKNOWN_FINISH_REASON = '模型返回了未知结束原因';
export const CONFLICTING_RESPONSE_ID = '模型流包含冲突的响应 id';
export const PROVIDER_STREAM_ERROR = '模型服务在流中报告错误';
export const EMPTY_TOOL_FINISH = '模型声明了工具调用结束原因，但没有返回工具调用';
export const MODEL_CONTENT_FILTER_MESSAGE = '模型服务因内容审核停止了这次回复';

export function isModelContentFilter(code: unknown, type: unknown, detail: unknown): boolean {
  const explicit = (value: unknown) => typeof value === 'string' &&
    /^(?:content_filter(?:ed)?|content_policy_violation|content_moderation|responsibleaipolicyviolation|sensitive_content(?:_error)?|data_inspection_failed)$/iu.test(value.trim());
  return explicit(code) || explicit(type) || (typeof detail === 'string' &&
    /^output data may contain inappropriate content[.!。]?$/iu.test(detail.trim()));
}

/** Some gateways report an HTTP error inside an otherwise successful event stream. */
export function gatewayMaintenance(detail: unknown): boolean {
  return typeof detail === 'string' && /(?:\b(?:gateway_upgrading|gateway_maintenance|maintenance_mode)\b|(?:网关|服务|系统)正在(?:升级|维护))/iu.test(detail);
}

export function serviceUnavailableInStream(detail: unknown): boolean {
  return gatewayMaintenance(detail) || (typeof detail === 'string' && /\bHTTP(?:\/\d(?:\.\d)?)?\s+503\b/iu.test(detail));
}

export function recordedModelFailureCode<T extends string | null>(code: T, providerDetail: unknown): T | 'MODEL_CONTENT_FILTERED' | 'PROVIDER_UNAVAILABLE' {
  if (code !== 'MODEL_RESPONSE_INVALID') return code;
  if (isModelContentFilter(null, null, providerDetail)) return 'MODEL_CONTENT_FILTERED';
  return serviceUnavailableInStream(providerDetail) ? 'PROVIDER_UNAVAILABLE' : code;
}

export function isModelQuotaError(status: number | undefined, fields: string): boolean {
  if (status === 402 || /insufficient[ _-]?(?:quota|credits?|balance)|billing[ _-]?(?:not[ _-]?active|inactive|disabled|error|(?:hard[ _-]?)?limit)|no (?:remaining |available )?credits?|credit balance (?:is too low|exhausted)|spend[ _-]?limit[ _-]?(?:exceeded|reached)|(?:余额|额度)不足|(?:额度|配额|余额)已(?:耗尽|用完)/iu.test(fields)) return true;
  if (/rate[ _-]?limit|(?:requests?|tokens?)\s*(?:per|\/)\s*(?:second|minute|hour)|\b(?:rpm|tpm)\b|每(?:秒|分钟|小时)/iu.test(fields)) return false;
  return /quota[ _-]?(?:exceeded|exhausted)|account[ _-]?limit[ _-]?(?:exceeded|reached)/iu.test(fields);
}


export function modelNetworkFailure(error: unknown, providerRequestId?: string): ModelError {
  let connectionIssue: ModelError['connectionIssue'];
  for (let cursor = error, depth = 0; cursor && typeof cursor === 'object' && depth < 4; depth++) {
    const { code, cause } = cursor as { code?: string; cause?: unknown };
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') connectionIssue = 'dns';
    else if (typeof code === 'string' && /^(?:CERT_|ERR_TLS_|UNABLE_TO_VERIFY_LEAF_SIGNATURE$|UNABLE_TO_GET_ISSUER_CERT|SELF_SIGNED_CERT_IN_CHAIN$|DEPTH_ZERO_SELF_SIGNED_CERT$)/u.test(code)) connectionIssue = 'tls';
    else if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') connectionIssue = 'disconnected';
    else if (code === 'ECONNREFUSED') connectionIssue = 'refused';
    if (connectionIssue) break;
    cursor = cause;
  }
  return { code: 'NETWORK_ERROR', message: '无法连接模型服务', retryable: true,
    ...(connectionIssue ? { connectionIssue } : {}), ...(providerRequestId ? { providerRequestId } : {}) };
}
