/** Original titles and quoted passages stay in the evidence ledger. */
export interface ResearchDisplayTranslation {
  titleZh?: string;
  quoteZh?: string;
}

export const RESEARCH_TITLE_ZH_MAX = 240;
export const RESEARCH_QUOTE_ZH_MAX = 1_800;
export const RESEARCH_DISPLAY_SOURCE_MAX = 900;

export function needsResearchTranslation(text: string): boolean {
  const prose = text.replace(/https?:\/\/[^\s<]+|<[^>]+>/giu, ' ');
  const words = prose.match(/\b[A-Za-z][A-Za-z'-]*\b/gu) ?? [];
  const chinese = prose.match(/\p{Script=Han}/gu)?.length ?? 0;
  if (!chinese && words.length === 1) return /^[A-Z]?[a-z]{4,}$/u.test(words[0]!);
  return words.length >= 2 && words.length > chinese;
}

export function readResearchDisplayTranslation(value: { titleZh?: unknown; quoteZh?: unknown }): ResearchDisplayTranslation {
  const read = (text: unknown, limit: number) => typeof text === 'string' && text.length <= limit &&
    /\p{Script=Han}/u.test(text) && !needsResearchTranslation(text) ? text.trim() : undefined;
  const titleZh = read(value.titleZh, RESEARCH_TITLE_ZH_MAX);
  const quoteZh = read(value.quoteZh, RESEARCH_QUOTE_ZH_MAX);
  return { ...(titleZh ? { titleZh } : {}), ...(quoteZh ? { quoteZh } : {}) };
}
