import { z } from 'zod';

const roleId = z.string().min(1).max(160);
const versionId = z.string().min(1).max(160);

export function rolePromptTextLimit(id: string): number {
  // Fact requests share their 20k character budget with the manuscript and evidence.
  return id.startsWith('fact.') ? 8_000 : 32_000;
}

export const RolePromptCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({
    action: z.literal('save'), roleId, id: versionId.optional(), name: z.string().trim().min(1).max(100),
    text: z.string().min(1).max(32_000).refine(value => Boolean(value.trim())),
  }).strict(),
  z.object({ action: z.literal('setDefault'), roleId, id: versionId }).strict(),
]).refine(command => command.action !== 'save' || command.text.length <= rolePromptTextLimit(command.roleId));

export type RolePromptCommand = z.infer<typeof RolePromptCommandSchema>;
export interface RolePromptDefinition { id: string; name: string; group: string; text: string }
