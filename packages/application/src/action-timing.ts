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

// A witnessed sequence can show how a choice played out even when another
// source already explains the incentives. Never join two sentences to infer it.
export function reportedSequence(sentence: string) {
  if (/[？?]|如果|假如|假设|倘若|预计|计划|拟于|将于|建议|应当|有望|可以|可能|将会|打算|准备|(?:未|没|没有)(?:能)?(?:拍到|目睹|看到|见到)/u.test(sentence)) return false;
  // Keep both observations together. A schedule or second-hand speculation
  // alone is not an account of someone returning and seeing a change.
  if (/据说|传言|网传|听说|有消息称|未经证实|尚未|未曾|并未|未能|本打算|原定|假若|将要|或将/u.test(sentence)) return false;
  const revisit = /(?:早上|上午|中午|下午|傍晚|晚上|当天|当日|第一趟|第一次|首次)[^。！？]+[，；,](?:当天|当日|中午|下午|傍晚|晚上|次日|第二天|第二趟|第二次|后来)[^，；,。！？]*(?:再次|又|再度|再来|再去|重返|回到)[^，；,。！？]*(?:[，,]也?)?(?:看到|发现|已经|依然|仍然|几乎|只剩|只[^，；,。！？]*了)/u;
  if (revisit.test(sentence)) return true;
  return /(?:拍到|目睹|看到|见到|记录下|赶到|递交|递上|接到|收到|交给|取出|送到|拿出|走进|带着).+[，；,](?:随后|接着|转身|当场|后来|当天|次日|最后|最终|直接|立刻).*(?:了|到|进|出|回|走|交|改|换|跟|追|拒|退|送)/u.test(sentence);
}
