import type { AgentRequestPolicy } from '../../runtime/agent/src/index.js';
import { DEFAULT_READER_GROUP, READER_INVITATION, type ReaderGroup } from '../../writing-core/src/reader-group.js';

const NEXT_SCREEN = '下一屏';
const LEAVE = '划走';
const REACTION = '刚才心里冒出了什么？把那一瞬间的念头直接说出来，几个字就够了。没想法也行。';
const MAX_SCREENS = 4;

// Keep the opening small even on long manuscripts. Prefer whole paragraphs,
// then sentences. The last screens share the remainder within the request cap.
function readingScreens(article: string): string[] {
  const screens: string[] = [];
  let rest = article;
  while (screens.length < MAX_SCREENS - 1 && rest.length > 460) {
    const target = screens.length === 0 ? 400 : Math.max(400, Math.ceil(rest.length / (MAX_SCREENS - screens.length)));
    const window = rest.slice(0, target + 40);
    const paragraph = [...window.matchAll(/\r?\n[ \t]*\r?\n/gu)].findLast(match =>
      !/(?:^|\n) {0,3}#{1,6}\s[^\n]*$/u.test(window.slice(0, match.index)));
    const sentence = [...window.matchAll(/[。！？][”’」』]?/gu)].at(-1);
    const end = [paragraph, sentence].find(match => match && match.index >= target * 0.65);
    let cut = end ? end.index + end[0].length : target;
    if (/[\uD800-\uDBFF]/u.test(rest[cut - 1]!)) cut++;
    screens.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return [...screens, rest];
}

function screenMessage(screen: string, last: boolean): string {
  const action = last ? `到文章末尾了。${REACTION}`
    : `看到这一屏，你会接着往下翻，还是退出去刷别的？只回“${NEXT_SCREEN}”或“${LEAVE}”，先不用说感受。`;
  return `${action}\n\n${screen}`;
}

function readingPosition(screens: readonly string[], turn: number, left: boolean): string {
  if (screens.length === 1) return '';
  if (turn === screens.length) return `滑到第 ${turn} 屏（末屏）\n\n`;
  const tail = screens[turn - 1]!.trim().split(/\r?\n/u).at(-1)!;
  const chars = Array.from(tail);
  const excerpt = chars.length > 36 ? `…${chars.slice(-35).join('')}` : tail;
  const status = left ? `第 ${turn} 屏划走` : `展示到第 ${turn} 屏`;
  return `${status} · 这屏到「${excerpt}」\n\n`;
}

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
  const screens = readingScreens(article);
  const paged = screens.length > 1;
  const group = input.readerGroup ?? DEFAULT_READER_GROUP;
  const readers = group.readers.map((reader, index) => {
    const id = ['a', 'b', 'c'][index]!;
    return { ...reader, id, actor: `review_reader_${id}` };
  });
  return {
    timeoutMs: 90000,
    maxOutputTokens: 2048,
    ...(paged ? { followUp: {
      reply: NEXT_SCREEN,
      userMessages: screens.slice(1).map((screen, i) => screenMessage(screen, i === screens.length - 2)),
      close: { reply: LEAVE, userMessage: REACTION },
    } } : {}),
    tasks: readers.map((reader, index) => ({
      id: reader.id,
      actor: reader.actor,
      promptUses: [{ roleId: `reader.${index}`, group: '读者三人组', useName: `读者 ${reader.id.toUpperCase()} · ${reader.name}`,
        setName: group.name, start: 0, end: reader.prompt.length }],
      messages: [
        { role: 'system', content: reader.prompt },
        { role: 'user', content: paged ? screenMessage(screens[0]!, false) : article },
      ],
    })),
    validate: text => !!text.trim() && (!paged || ![NEXT_SCREEN, LEAVE].includes(text.trim())),
    combine: results => [
      ...(input.standalone ? ['# 读者试读'] : []),
      ...readers.map(reader => {
        const heading = `## 模拟读者 ${reader.id.toUpperCase()} · ${reader.name}`;
        const result = results.find(item => item.id === reader.id);
        if (result?.ok) {
          const quote = result.text.trim().split(/\r\n|[\r\n]/u).map(line => `> ${line}`).join('\n');
          return `${heading}\n\n${readingPosition(screens, result.turn ?? 1, result.closing === true)}${quote}`;
        }
        const serviceReasons: Readonly<Record<string, string>> = {
          AUTH_FAILED: '模型服务拒绝了访问，请在模型设置验证试读所用的连接。',
          QUOTA_EXCEEDED: '试读所用的模型服务额度不足，请检查服务账户。',
          RATE_LIMITED: '试读所用的模型服务请求过多，可稍后重试。',
          NETWORK_ERROR: '试读时与模型服务的连接中断，可在运行记录验证试读所用的连接。',
          PROVIDER_UNAVAILABLE: '试读所用的模型服务暂时不可用，可稍后重试。',
        };
        const reason = result?.code === 'TIMEOUT' || result?.code === 'PARALLEL_TASK_TIMEOUT'
          ? '这位读者等待较久，暂时没能完成反馈。'
          : result?.code === 'PARALLEL_TEXT_INVALID' ? '这位读者的反馈暂时无法使用。'
          : (result?.code && serviceReasons[result.code]) || '这位读者暂时没能完成反馈。';
        return `${heading} · 反馈未完成\n\n${reason}`;
      }),
    ].join('\n\n'),
  };
}
