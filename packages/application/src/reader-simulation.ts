import type { AgentRequestPolicy } from '../../runtime/agent/src/index.js';
import { DEFAULT_READER_GROUP, READER_INVITATION, type ReaderGroup } from '../../writing-core/src/reader-group.js';

// Compatibility for existing fixture consumers; the core group is the sole prompt source.
export const SIMULATED_READERS = DEFAULT_READER_GROUP.readers.map((reader, index) => {
  const id = (['a', 'b', 'c'] as const)[index]!;
  const [, name = reader.name, occupation = ''] = /^(.*?)（(.*?)）$/u.exec(reader.name) ?? [];
  return { id, actor: `review_reader_${id}`, name, occupation,
    introduction: reader.prompt.replace(`\n${READER_INVITATION}`, '') };
});

export function createReaderTextTasks(input: {
  article: string;
  title?: string;
  distributionCopy?: string;
  confirmationRequired?: boolean;
  standalone?: boolean;
  readerGroup?: ReaderGroup | undefined;
}): NonNullable<AgentRequestPolicy['parallelTextTasks']> {
  // A confirmed publication title replaces the leading working heading for trial reading.
  const body = input.title ? input.article.replace(/^ {0,3}#[\t ]+[^\r\n]*(?:\r?\n|$)/u, '').trimStart() : input.article;
  const article = [input.title ? `# ${input.title}` : '', input.distributionCopy, body].filter(Boolean).join('\n\n');
  const readers = (input.readerGroup ?? DEFAULT_READER_GROUP).readers.map((reader, index) => {
    const id = ['a', 'b', 'c'][index]!;
    return { ...reader, id, actor: `review_reader_${id}` };
  });
  return {
    timeoutMs: 90000,
    maxOutputTokens: 2048,
    tasks: readers.map(reader => ({
      id: reader.id,
      actor: reader.actor,
      messages: [
        { role: 'system', content: reader.prompt },
        { role: 'user', content: article },
      ],
    })),
    validate: text => text.trim().length > 0,
    combine: results => [
      '# 模拟读者反应',
      '以下是三位模拟读者各自读完同一篇文章的感受。',
      ...readers.map(reader => {
        const heading = `## 模拟读者 ${reader.id.toUpperCase()} · ${reader.name}`;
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
