import { buildExpertInstructions, EXPERT_INSTRUCTION_CATALOG, EXPERT_ROLES,
  getExpertRolePrompt, type ExpertRole } from '../../writing-pack/src/expert-instructions.js';
import { agentPersonas, personaForActor } from '../../writing-core/src/agent-personas.js';
import { defineRolePrompt, rolePrompt, type RolePrompt, type RolePromptOverrides } from './role-prompt.js';

type ProfileRole = Exclude<ExpertRole, 'review_reader'>;

const expertPrompts = new Map<ProfileRole, RolePrompt>();
for (const role of EXPERT_ROLES) {
  if (role === 'review_reader') continue;
  const { displayName } = EXPERT_INSTRUCTION_CATALOG[role];
  const persona = personaForActor(role);
  const group = persona ? agentPersonas[persona] : role === 'illustrator' ? '配图策划' : displayName;
  expertPrompts.set(role, defineRolePrompt(`expert.${role}`, role === 'language_review' ? displayName : persona ? `${displayName} · 通用方法` : '专业对话',
    group, getExpertRolePrompt(role)));
}

export const EXPERT_ROLE_PROMPTS = [...expertPrompts.values()];

export function expertInstructions(source: RolePromptOverrides, role: string, projectId: string): string {
  if (role === 'language_review') {
    return source.getRolePromptOverride?.('expert.language_review', projectId)
      ?? source.getRolePromptOverride?.('workflow.final_lint', projectId)
      ?? source.getRolePromptOverride?.('workflow.language', projectId)
      ?? getExpertRolePrompt(role);
  }
  if (role === 'title') {
    const saved = source.getRolePromptOverride?.('expert.title', projectId)
      ?? source.getRolePromptOverride?.('workflow.title', projectId);
    return buildExpertInstructions(role, saved);
  }
  const definition = expertPrompts.get(role as ProfileRole);
  return buildExpertInstructions(role, definition && rolePrompt(source, definition, projectId));
}
