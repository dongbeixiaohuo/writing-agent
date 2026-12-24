// A local proofread may change one small word and reverse the time of an
// entire action. Compare the same subject and predicate, never just a verb.
export function completedActionClauses(text: string) {
  return text.split(/[。！？!?；;，,：:\r\n]/u).flatMap(part => {
    const clause = part.trim();
    const hit = /^([^“”「」]+?)已(?:经)?([^“”「」]+)$/u.exec(clause);
    if (!hit || /^(?:假如|如果|若|假设)|是否|能否|尚未/u.test(clause)) return [];
    const subject = hit[1]!;
    const action = hit[2]!.replace(/^将(?=会)/u, '');
    return [{ clause, plans: ['将', '拟', '计划', '打算', '准备', '预计'].map(word => subject + word + action) }];
  });
}

export function upgradesPlannedAction(before: string, after: string) {
  return completedActionClauses(after).some(({ clause, plans }) => {
    if (before.includes(clause)) return false;
    if (plans.some(plan => before.includes(plan))) return true;
    // A mixed marker needs the original source. Dropping the future marker
    // alone is not a meaning-preserving correction.
    return clause.includes('已会') && before.includes(clause.replace('已会', '已将会'));
  });
}
