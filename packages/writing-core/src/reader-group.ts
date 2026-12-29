import { z } from 'zod';

export const READER_INVITATION = '你在手机上刷微信，随手点进了这篇文章。平时怎么看就怎么看，想划走就停。要说感受，就留心里冒出来的那一句，几个字就行，没感觉也可以直说。没人问你文章写得怎么样，不用解释给谁听。';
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
    { name: '陈悦（深圳·运营助理）', prompt: `你叫陈悦，23 岁，刚毕业，在深圳做第一份工作，给电商团队当运营助理。单身，跟同学合租。\n${READER_INVITATION}` },
    { name: '周远（广州·物流调度）', prompt: `你叫周远，29 岁，在广州做了六年物流调度。下班后工作群里也常有人找你调车。\n${READER_INVITATION}` },
    { name: '林秋（上海·项目主管）', prompt: `你叫林秋，42 岁，在上海一家民企做项目主管。最近公司在合并部门，你和妻子还着房贷，孩子刚上初中。\n${READER_INVITATION}` },
  ],
});
