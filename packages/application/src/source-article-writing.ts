import { needsOutlineTranslation } from './outline-language.js';
import { isWechatUrl } from '../../runtime/tools/src/index.js';
import type { MaterialRecord, WritingBrief } from '../../writing-core/src/index.js';
import type { PrewritingAssessment } from './prewriting.js';

type SourceArticleUse = NonNullable<WritingBrief['sourceArticleUse']>;

export function wechatArticleMaterials(materials: readonly MaterialRecord[]) {
  return materials.filter((material): material is MaterialRecord & { sourceReference: string } => material.sourceKind === 'web_snapshot' &&
    material.id.startsWith('author-web-') && isWechatUrl(material.sourceReference ?? undefined));
}

export type SourceArticleMaterial = ReturnType<typeof wechatArticleMaterials>[number];

const evidenceText = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

/** A separate host can still be carrying the same article. */
export function coversInspirationReference(title: string, text: string, material: SourceArticleMaterial) {
  const referenceTitle = evidenceText(material.displayName);
  const headline = evidenceText(title);
  if (referenceTitle.length >= 8 && (headline.includes(referenceTitle) || evidenceText(text).includes(referenceTitle))) return true;
  if (material.sourceAuthor && (title.includes(material.sourceAuthor) || text.includes(material.sourceAuthor)) &&
      /(?:原文|长文|发文|全文|文中|公众号|撰文|文章|认为|表示|提出)/u.test(title + text)) return true;
  const normalized = evidenceText(text);
  const reference = evidenceText(material.content);
  for (let start = 0; start + 48 <= normalized.length; start += 24) {
    if (reference.includes(normalized.slice(start, start + 48))) return true;
  }
  return false;
}

export function independentInspirationQuote(quote: string, excerpt: string, references: readonly SourceArticleMaterial[]) {
  const normalized = evidenceText(quote);
  return normalized.length >= 16 && excerpt.includes(quote) &&
    references.every(reference => !evidenceText(reference.content).includes(normalized));
}

export function expectsIndependentEvidence(brief: WritingBrief | undefined) {
  return brief?.sourceArticleUse === 'inspiration' && brief.lengthTarget.targetCharacters >= 1500 &&
    (brief.genre === 'argument_commentary' || brief.genre === 'explanatory_analysis');
}

export function isInspirationReferenceUrl(url: string, articles: ReturnType<typeof sourceArticleReferences>) {
  return articles.some(article => article.url.split('#')[0] === url.split('#')[0]);
}

export function sourceArticleReferences(materials: readonly SourceArticleMaterial[]) {
  return materials.map(material => ({ url: material.sourceReference,
    ...(material.sourceAuthor ? { author: material.sourceAuthor } : {}),
    ...(material.sourceAccount ? { account: material.sourceAccount } : {}),
    ...(!material.displayName.startsWith('Web source:') ? { title: material.displayName } : {}) }));
}

// With inspiration-only sources the original headline can otherwise take
// over the approved angle even when the article itself was not selected.
export function articleCreditsForReadings(use: SourceArticleUse | undefined, articles: ReturnType<typeof sourceArticleReferences>,
  readings: readonly { url: string }[]) {
  if (!use) return {};
  const sourceArticles = use === 'inspiration'
    ? articles.filter(article => readings.some(r => isInspirationReferenceUrl(r.url, [article]))) : articles;
  return sourceArticles.length ? { sourceArticles } : {};
}

export function sourceArticleUseInstructions(use: SourceArticleUse | undefined, stage: 'outline' | 'draft') {
  if (!use) return '';
  if (use === 'inspiration') return '\n作者选择「只作创作灵感」。这条已确认的要求优先于其他阅读路线、选材及开头指令。以作者选定的题目和自己的问题组织文章，独立设计开头、主线和结尾。原文作者、人物的出场及故事推进不能充当本文结构；原文片段只是可选材料。只有正文实际引用或转述原文的观点、叙述或案例时，才在使用处交代出处；来源信息中的 author 是网页明确展示的署名，引用时可使用该署名，account 是公众号名称，不能当作作者。' +
    (stage === 'outline' ? '结构化提纲用 narrativePlan 交代独立开头、推进和结尾。围绕选题安排每节要回答的问题，别依次转述原作者的判断、答案和收尾。优先选能检验本文判断的独立材料，原文书签可留空。实用指南可用 guideSteps。' : '按提纲自己的问题和材料推进。直接引介真正带来新信息的出处。已经能从原文交代的论点，不再引用媒体对同一篇文章的概括。');
  return '\n作者选择「围绕原文回应」。这条已确认的要求优先于其他阅读路线和开头指令。找出原文中与作者选题相关的具体说法或案例，让文章逐步回应这些内容，清楚区分原文所述与本文判断。第一次介绍原文时写出已知篇名，可自然附原文链接。来源信息中的 author 是网页明确展示的署名，account 是公众号名称；首次介绍原文时可使用已知署名，不能把公众号名称当作作者，也不从网址或正文人称猜测署名。' +
    (stage === 'outline' ? '结构化提纲说明要回应的原文内容和本文准备怎样展开；已提供原文就保留能定位的对应书签。' : '用原文上下文核对被回应的观点或案例，避免把文章写成可以脱离原文的泛论。');
}

export function sourceArticleOutlineNote(use: SourceArticleUse, articles: ReturnType<typeof sourceArticleReferences>) {
  if (use === 'inspiration') return '## 参考文章的用途\n\n只作创作灵感。按选题独立展开，实际引用或转述原文内容时注明出处。';
  const titles = articles.flatMap(article => article.title && !needsOutlineTranslation(article.title)
    ? [`《${article.title}》`] : []);
  const attribution = titles.length ? `首次介绍时写出篇名${titles.join('、')}` : '首次介绍时用中文交代所回应的文章及出处';
  const bylines = articles.flatMap(article => article.author ? [`${article.title && !needsOutlineTranslation(article.title) ? `《${article.title}》` : article.url}的署名为${article.author}`] : []);
  return `## 参考文章的用途\n\n围绕原文回应，${attribution}。${bylines.length ? `${bylines.join('；')}。` : ''}区分原文所述与本文判断。`;
}

// Match instructions to start from the source, even if the rest of the plan is independent.
const sourceLedOpening = /^(?:开头[：:\s，,]*|直接\s*)?(?:(?:从|以)(?:原文(?:作者)?|这篇文章的作者|作者(?:所)?(?:写到|提到|描述|讲述|记录|回忆))|先(?:介绍|复述|跟随)(?:原文|这篇文章))/u;

export function assertSourceArticleOutline(plan: PrewritingAssessment, use: SourceArticleUse,
  articles: ReturnType<typeof sourceArticleReferences>, readingSelection: boolean) {
  if (plan.decision !== 'ready') return;
  if (!plan.readingRoute) {
    if (readingSelection) throw new Error('请提交提纲及原文书签列表。只作创作灵感时，原文书签可以留空。');
    return;
  }
  const opening = plan.narrativePlan?.openingSituation;
  if (use === 'inspiration') {
    if (!opening && !plan.guideSteps?.length) throw new Error('请提交围绕作者选题的独立开头、推进与结尾，原文书签可留空。');
    if (opening && sourceLedOpening.test(opening)) {
      throw new Error('已选择只作创作灵感。请把开头改为从作者选题或本文自己的场景切入，原文人物和观点仅在需要时用作辅助材料并注明出处。');
    }
  } else if (articles.length && !plan.readingRoute.moments.some(moment => articles.some(article => article.url === moment.sourceUrl))) {
    throw new Error('已选择围绕原文回应。请在提纲中选入要回应的原文具体说法或案例，并提供该原文的准确书签。');
  }
}
