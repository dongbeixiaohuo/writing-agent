export const REDACTED = '[已隐藏敏感信息]';
export const PRIVATE = '[不展示私有推理或服务商续传数据]';
export const SECRET_KEY = /^(?:authorization|proxyAuthorization|api[-_]?key|access[-_]?token|refresh[-_]?token|secret|client[-_]?secret|password|credential(?:Reference)?|cookie|set-cookie|signature)$/iu;
export const PRIVATE_KEY = /^(?:reasoning(?:_content)?|thinking|providerContinuation|encrypted_content|reasoning_details)$/iu;

export function redactText(text: string): string {
  return text
    .replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, PRIVATE)
    .replace(/\b(?:sk|tvly|sk-ant)-[\w-]{8,}/gu, REDACTED)
    .replace(/\bBearer\s+[A-Za-z\d._~+\/-]+=*/giu, `Bearer ${REDACTED}`)
    .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret|authorization|credentialReference)\s*[=:]\s*["']?)[^\s"',;&}\]]+/giu, `$1${REDACTED}`)
    .replace(/https?:\/\/[^\s<>"']+/giu, value => {
      try {
        const url = new URL(value);
        if (url.username || url.password) { url.username = ''; url.password = ''; }
        for (const key of [...url.searchParams.keys()]) if (SECRET_KEY.test(key) || /token|signature|secret|key/iu.test(key)) url.searchParams.set(key, REDACTED);
        return url.toString();
      } catch { return value; }
    })
    .replace(/\b[A-Z]:[\\/][^\r\n"<>]+/giu, '[本机路径已隐藏]')
    .replace(/\/(?:Users|home)\/[^\s"<>]+/gu, '[本机路径已隐藏]');
}
