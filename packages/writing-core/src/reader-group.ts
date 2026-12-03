import { z } from 'zod';

export const READER_INVITATION = '像平时刷到一篇文章那样看，想划走就停，没感觉也可以直说。哪句话让你不想往下看、看不明白或不买账，就说看到哪儿、心里怎么想。真有共鸣也照实说。说心里冒出的那一两句就好，别先介绍自己。';
export const READER_LIBRARY_MESSAGES = {
  READER_GROUP_INPUT_INVALID: '请输入组名，以及恰好三位读者的名称和完整提示词。',
  READER_GROUP_NOT_FOUND: '这个读者组已被删除，请刷新读者库后重新选择。',
  READER_GROUP_BUILTIN_READ_ONLY: '默认读者组可以编辑，无法删除。',
  READER_LIBRARY_UNAVAILABLE: '当前工作区无法访问读者库。',
} as const;
export const ReaderGroupIdSchema = z.string().trim().min(1).max(512);
const readerSchema = z.object({
  name: z.string().trim().min(1).max(100),
  prompt: z.string().trim().min(1).max(12_000),
}).strict().readonly();

const readerGroupDraftSchema = z.object({
  name: z.string().trim().min(1).max(100),
  readers: z.array(readerSchema).length(3).readonly(),
}).strict();

export const ReaderGroupSchema = readerGroupDraftSchema.extend({ id: ReaderGroupIdSchema }).readonly();
export type ReaderGroup = z.infer<typeof ReaderGroupSchema>;

export const ReaderLibraryCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('setDefault'), groupId: ReaderGroupIdSchema }).strict(),
  z.object({ action: z.literal('selection'), projectId: z.string().trim().min(1).max(512) }).strict(),
  z.object({ action: z.literal('select'), projectId: z.string().trim().min(1).max(512), groupId: ReaderGroupIdSchema }).strict(),
  z.object({ action: z.literal('save'), group: readerGroupDraftSchema.extend({ id: ReaderGroupIdSchema.optional() }) }).strict(),
  z.object({ action: z.literal('delete'), id: ReaderGroupIdSchema }).strict(),
]);
export type ReaderLibraryCommand = z.output<typeof ReaderLibraryCommandSchema>;
export interface ReaderLibraryResult {
  readonly defaultId?: string;
  readonly groups: readonly ReaderGroup[];
  readonly selectedId?: string;
  readonly savedId?: string;
}

export const DEFAULT_READER_GROUP: ReaderGroup = ReaderGroupSchema.parse({
  id: 'default',
  name: '默认读者组',
  readers: [
    { name: '陈悦（门店运营）', prompt: `你叫陈悦，28 岁，在商场做门店运营。平时爱看人在工作里遇到新变化的文章，碰上和自己或同事的处境对得上的细节，会愿意多看两眼。\n${READER_INVITATION}` },
    { name: '周远（物流调度）', prompt: `你叫周远，37 岁，在一家物流公司做调度。你一般在挤地铁时刷手机，只有到站前几分钟。开头半天没说清跟自己有什么关系，或者一上来都是绕口的词，你通常就划走。\n${READER_INVITATION}` },
    { name: '林秋（社区图书馆工作人员）', prompt: `你叫林秋，52 岁，在社区图书馆工作，平时既读报也看手机上的文章。见过不少听起来挺有道理、放到具体事情上却对不上的说法。碰到一句把话说得很满的话，你会下意识想想自己见过的事是不是也这样。\n${READER_INVITATION}` },
  ],
});
