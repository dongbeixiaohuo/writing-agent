import type { AgentRequestPolicy } from '../../runtime/agent/src/index.js';
import { buildExpertInstructions } from '../../writing-pack/src/expert-instructions.js';

export const SIMULATED_READERS = [
  { id: 'a', actor: 'review_reader_a', name: '陈悦', occupation: '门店运营', introduction: '你叫陈悦，28 岁，在商场做门店运营，平时坐地铁上下班，路上常用手机看文章。' },
  { id: 'b', actor: 'review_reader_b', name: '周远', occupation: '物流调度', introduction: '你叫周远，37 岁，在一家物流公司做调度，工作中常要在司机、仓库和客户之间协调。' },
  { id: 'c', actor: 'review_reader_c', name: '林秋', occupation: '社区图书馆工作人员', introduction: '你叫林秋，52 岁，在社区图书馆工作，家里有长辈需要照顾，平时既读报也看手机上的文章。' },
] as const;

const readerInvitation = buildExpertInstructions('review_reader');

export function createReaderTextTasks(input: {
  article: string;
  title?: string;
  distributionCopy?: string;
  confirmationRequired?: boolean;
  standalone?: boolean;
}): NonNullable<AgentRequestPolicy['parallelTextTasks']> {
  // A confirmed publication title replaces the leading working heading for trial reading.
  const body = input.title ? input.article.replace(/^ {0,3}#[\t ]+[^\r\n]*(?:\r?\n|$)/u, '').trimStart() : input.article;
  const article = [input.title ? `# ${input.title}` : '', input.distributionCopy, body].filter(Boolean).join('\n\n');
  return {
    timeoutMs: 90000,
    maxOutputTokens: 2048,
    tasks: SIMULATED_READERS.map(reader => ({
      id: reader.id,
      actor: reader.actor,
      messages: [
        { role: 'system', content: `${reader.introduction}\n${readerInvitation}` },
        { role: 'user', content: article },
      ],
    })),
    validate: text => text.trim().length > 0,
    combine: results => [
      '# 模拟读者反应',
      '以下是三位模拟读者各自读完同一篇文章的感受。',
      ...SIMULATED_READERS.map(reader => {
        const heading = `## 模拟读者 ${reader.id.toUpperCase()} · ${reader.name}（${reader.occupation}）`;
        const result = results.find(item => item.id === reader.id);
        if (result?.ok) {
          const quote = result.text.trim().split(/\r\n|[\r\n]/u).map(line => `> ${line}`).join('\n');
          return `${heading}\n\n${quote}`;
        }
        const reason = result?.code === 'TIMEOUT' || result?.code === 'PARALLEL_TASK_TIMEOUT'
          ? '这位读者等待较久，暂时没能完成反馈。'
          : result?.code === 'PARALLEL_TEXT_INVALID' ? '这位读者的反馈暂时无法使用。' : '这位读者暂时没能完成反馈。';
        return `${heading} · 反馈未完成\n\n${reason}`;
      }),
      input.standalone
        ? '正文未自动改动。下一步，你可以保留现稿，也可以告诉我哪些感受值得参考、哪里想改。'
        : input.confirmationRequired === false
          ? '下一步由写作导演结合文章目标解读这些感受，再交给修订主笔。'
          : '你可以说说自己的看法。确认后，写作导演会结合文章目标和你的取舍解读这些感受，再交给修订主笔。',
    ].join('\n\n'),
  };
}
