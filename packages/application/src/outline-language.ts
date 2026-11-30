import type { PrewritingAssessment } from './prewriting.js';

export const OUTLINE_LANGUAGE = '给作者看的提纲统一用简体中文，包括标题、展开安排、选用的材料和引语。外文内容在本次提纲中直接译出，保留原意、数字、时间和说话人的归属。';

const kanaOrHangul = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// Catch untranslated sentences while allowing proper names, links and abbreviations in Chinese prose.
export function untranslatedOutlinePassage(content: string): string | undefined {
  return content.replace(/https?:\/\/[^\s)>]+/gu, '').split(/[\r\n。！？!?：]+/u).map(part => part.trim()).find(part =>
    kanaOrHangul.test(part) ||
    (!/\p{Script=Han}/u.test(part) && /\p{L}+(?:[\s,]+\p{L}+){3}/u.test(part)));
}

export function needsOutlineTranslation(text: string): boolean {
  return !!untranslatedOutlinePassage(text) || (/\p{Letter}/u.test(text) && !/\p{Script=Han}/u.test(text));
}

// A Chinese passage can contain names like MONOist, units and abbreviations.
// Check the text shown to the author separately from the exact source bookmark.
export function assertOutlineTranslations(plan: PrewritingAssessment) {
  const route = plan.readingRoute;
  if (!route) return;
  if (needsOutlineTranslation(route.question) && (!route.questionZh || !/\p{Script=Han}/u.test(route.questionZh) || needsOutlineTranslation(route.questionZh))) {
    throw new Error('prewriting.readingRoute.questionZh：请译出已确认的问题，question 保留作者的原话。');
  }
  for (const [index, moment] of route.moments.entries()) {
    const display = moment.quoteZh ?? moment.quote;
    if (untranslatedOutlinePassage(display) ||
        (/\p{Letter}/u.test(moment.quote) && !/\p{Script=Han}/u.test(display))) {
      throw new Error(`prewriting.readingRoute.moments[${index}].quoteZh：请补全这段材料的简体中文译文，quote 保留逐字原文以便核对。`);
    }
  }
}
