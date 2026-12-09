import { z } from 'zod';

export const ROLE_PROMPT_LIBRARY_MESSAGES = {
  ROLE_PROMPT_LIBRARY_UNAVAILABLE: '当前工作区无法读取角色提示词。',
  ROLE_PROMPT_INPUT_INVALID: '请检查组名和各用途的提示词内容。',
  ROLE_PROMPT_VERSION_NOT_FOUND: '找不到这套角色提示词，请重新选择。',
} as const;

const roleId = z.string().min(1).max(160);
const versionId = z.string().min(1).max(160);
const group = z.string().min(1).max(160);
const name = z.string().trim().min(1).max(100);
const text = z.string().min(1).max(32_000).refine(value => Boolean(value.trim()));

export function rolePromptTextLimit(id: string): number {
  // Fact requests share their 20k character budget with the manuscript and evidence.
  return id.startsWith('fact.') ? 8_000 : 32_000;
}

export const RolePromptCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({
    action: z.literal('save'), roleId, id: versionId.optional(), name, text,
  }).strict(),
  z.object({ action: z.literal('setDefault'), roleId, id: versionId }).strict(),
  z.object({ action: z.literal('listSets') }).strict(),
  z.object({ action: z.literal('usage'), projectId: z.string().min(1).max(512), sessionId: z.string().min(1).max(512), group }).strict(),
  z.object({ action: z.literal('saveSet'), group, id: versionId.optional(), name, values: z.record(roleId, text) }).strict(),
  z.object({ action: z.literal('setDefaultSet'), group, id: versionId }).strict(),
]).refine(command => {
  if (command.action === 'save') return command.text.length <= rolePromptTextLimit(command.roleId);
  if (command.action === 'saveSet') {
    return Object.entries(command.values).every(([id, value]) => value.length <= rolePromptTextLimit(id));
  }
  return true;
});

export type RolePromptCommand = z.infer<typeof RolePromptCommandSchema>;
export interface RolePromptDefinition { id: string; name: string; group: string; text: string }

export interface RolePromptUsageRecord {
  runId: string;
  stepId: string;
  requestId: string;
  occurredAt: string;
  roleId: string | null;
  useName: string;
  setName: string | null;
  basis: 'recorded' | 'matched' | 'unknown';
  instruction: string;
}
