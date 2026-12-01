import { z } from 'zod';

export const READER_INVITATION = '读完这篇文章，说说你自己的感受。';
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
    { name: '陈悦（门店运营）', prompt: `你叫陈悦，28 岁，在商场做门店运营，平时坐地铁上下班，路上常用手机看文章。\n${READER_INVITATION}` },
    { name: '周远（物流调度）', prompt: `你叫周远，37 岁，在一家物流公司做调度，工作中常要在司机、仓库和客户之间协调。\n${READER_INVITATION}` },
    { name: '林秋（社区图书馆工作人员）', prompt: `你叫林秋，52 岁，在社区图书馆工作，家里有长辈需要照顾，平时既读报也看手机上的文章。\n${READER_INVITATION}` },
  ],
});
