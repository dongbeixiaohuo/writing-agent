import type { WritingBrief } from '../../writing-core/src/index.js';

type ArticleUse = NonNullable<WritingBrief['sourceArticleUse']>;

// Only the chosen option and the author's own instructions can set this.
// The source text, unchosen options and the model's proposal are never scanned.
const responseLabel = /^(?:回应原文|读后感)\s*[｜|：:]/u;
const responseForm = /读后感|读后随笔|读后评论|读后心得|读完.{0,12}(?:感想|感受)|驳文|商榷|(?:回应|评论|反驳|点评|评析|评述|评一评)(?:一下)?(?:这篇|这条|该文|原文|文中|作者的|这位作者|他(?:的|文中))/u;
const independentForm = /独立(?:成文|写|选题)|只(?:[作当用借]|.{0,4}作为).{0,5}(?:灵感|素材|参考)/u;
const directRequest = /^(?:(?:请|就|帮我|给我|我要|我想|想|这次|麻烦|针对这篇(?:微信)?文章|针对这篇链接)\s*)*(?:写(?:一?篇)?(?:针对(?:这篇文章|原文)的)?(?:读后感|读后随笔|回应原文的文章)|(?:回应|反驳|点评)(?:一下)?(?:这篇文章|原文|作者的观点))(?:吧|即可)?$/u;

function declaredUse(text: string, grounded: boolean): ArticleUse | undefined {
  // A URL (including its query string) is evidence of a supplied article only.
  const instruction = text.replace(/https?:\/\/[^\s，。！？；）)]+/giu, '').trim();
  if (!instruction) return undefined;
  if (responseLabel.test(instruction)) return 'response';
  // A full grounded message may contain a change of mind. Honour its last
  // applicable clause without turning a quoted title or a question into consent.
  for (const part of instruction.replace(/《[^》]*》/gu, '').split(/[，,。！!；;\n]+/u).reverse()) {
    const clause = part.trim();
    if (!clause || /[？?]$|^(?:假如|如果|要是|能否|是否)|(?:吗|么)$/u.test(clause)) continue;
    if (independentForm.test(clause)) return 'inspiration';
    const response = responseForm.exec(clause);
    if (!response) continue;
    const prefix = clause.slice(0, response.index);
    if (/(?:别|不要|不用|不必|不想|不写|不是|没(?:有)?(?:说|让|打算)|避免)[^，。]{0,16}$/u.test(prefix)) return 'inspiration';
    if (directRequest.test(clause) || clause === '读后感' || grounded) return 'response';
  }
  return undefined;
}

export function fitsSourceArticleUse(text: string, use: ArticleUse | undefined): boolean {
  if (use !== 'inspiration') return true;
  const suggestion = text.replace(/^建议(?:本次|本篇)?/u, '').trim();
  if (declaredUse(suggestion, false) === 'response') return false;
  return !/^(?:以|把|将)[^。；]{0,100}(?:原文|这篇|该文|链接|微信文章|《[^》]+》)[^。；]{0,40}(?:为|作为|当作)(?:全文的?)?对话对象/u.test(suggestion);
}

export function resolveSourceArticleUse(input: {
  authorMessages: readonly string[];
  currentMessage: string;
  selectedDirection: string | undefined;
  responseRequestQuote: unknown;
  previousUse?: ArticleUse | undefined;
}): ArticleUse {
  const proof = typeof input.responseRequestQuote === 'string' ? input.responseRequestQuote.trim() : '';
  const useOf = (text: string) => declaredUse(text, Boolean(proof) && text.trim() === proof);
  const current = useOf(input.currentMessage);
  if (current) return current;
  if (input.selectedDirection) {
    const selected = useOf(input.selectedDirection);
    if (selected) return selected;
    if (/^(?:直接|正面|专门)?(?:回应|反驳|评论|点评)(?:原文|该文|这篇文章|作者的观点)/u.test(input.selectedDirection)) return 'response';
  }
  // A subsequent preference supersedes an earlier request. Source terms in a
  // webpage, assistant suggestion or arbitrary substring cannot bind a quote.
  for (const message of [...input.authorMessages].reverse()) {
    if (message === input.currentMessage) continue;
    const previous = useOf(message);
    if (previous) return previous;
  }
  return input.previousUse ?? 'inspiration';
}
