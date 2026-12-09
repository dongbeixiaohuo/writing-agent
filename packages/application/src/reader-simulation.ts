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
  standalone?: boolean;
  readerGroup?: ReaderGroup | undefined;
}): NonNullable<AgentRequestPolicy['parallelTextTasks']> {
  // A confirmed publication title replaces the leading working heading for trial reading.
  const body = input.title ? input.article.replace(/^ {0,3}#[\t ]+[^\r\n]*(?:\r?\n|$)/u, '').trimStart() : input.article;
  const article = [input.title ? `# ${input.title}` : '', input.distributionCopy, body].filter(Boolean).join('\n\n');
  const group = input.readerGroup ?? DEFAULT_READER_GROUP;
  const readers = group.readers.map((reader, index) => {
    const id = ['a', 'b', 'c'][index]!;
    return { ...reader, id, actor: `review_reader_${id}` };
  });
  return {
    timeoutMs: 90000,
    maxOutputTokens: 2048,
    tasks: readers.map((reader, index) => ({
      id: reader.id,
      actor: reader.actor,
      promptUses: [{ roleId: `reader.${index}`, group: '读者三人组', useName: `读者 ${reader.id.toUpperCase()} · ${reader.name}`,
        setName: group.name, start: 0, end: reader.prompt.length }],
      messages: [
        { role: 'system', content: reader.prompt },
        { role: 'user', content: article },
      ],
    })),
    validate: text => text.trim().length > 0,
    combine: results => [
      ...(input.standalone ? ['# 读者试读'] : []),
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
    ].join('\n\n'),
  };
}
