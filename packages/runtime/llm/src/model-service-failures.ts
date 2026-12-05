/** Known request refusals. The same writing assignment can be retried after correction. */
export const MODEL_SERVICE_PAUSE_CODES = [
  'QUOTA_EXCEEDED', 'AUTH_FAILED', 'MODEL_UNSUPPORTED', 'INVALID_REQUEST', 'RATE_LIMITED', 'PROVIDER_UNAVAILABLE',
] as const;

export function isModelServicePause(code: unknown): boolean {
  return MODEL_SERVICE_PAUSE_CODES.some(value => value === code);
}

export const INVALID_MESSAGE_START = 'message_start 缺少稳定的 message id 或出现重复';

export function isModelQuotaError(status: number | undefined, fields: string): boolean {
  return status === 402 ||
    /insufficient[ _-]?(?:quota|credits?|balance)|quota[ _-]?(?:exceeded|exhausted)|billing[ _-]?(?:error|(?:hard[ _-]?)?limit)|credit balance (?:is too low|exhausted)|(?:account|spend)[ _-]?limit[ _-]?(?:exceeded|reached)|(?:余额|额度)不足|(?:额度|配额|余额)已(?:耗尽|用完)/iu.test(fields);
}
