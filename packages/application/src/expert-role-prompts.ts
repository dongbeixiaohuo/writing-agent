import { buildExpertInstructions, EXPERT_INSTRUCTION_CATALOG, EXPERT_ROLES,
  getExpertRolePrompt, type ExpertRole } from '../../writing-pack/src/expert-instructions.js';
import { agentPersonas, personaForActor } from '../../writing-core/src/agent-personas.js';
import { defineRolePrompt, rolePrompt, selectedPromptText, type RolePrompt, type RolePromptOverrides } from './role-prompt.js';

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

export function expertInstructions(source: RolePromptOverrides, role: string, projectId: string, repairingTitle = false): string {
  if (role === 'language_review' || role === 'title') {
    const id = `expert.${role}`;
    const ids = role === 'title' ? [id, 'workflow.title'] : [id, 'workflow.final_lint', 'workflow.language'];
    let text: string | undefined;
    for (const candidate of ids) {
      const saved = source.getRolePromptOverride?.(candidate, projectId);
      if (saved !== undefined) { text = selectedPromptText(candidate, saved); break; }
    }
    if (role === 'title' && repairingTitle && text === undefined) {
      return buildExpertInstructions(role, '只修退回的编号。用全文反复展开并在结尾回答的主问题选切口，再挑陌生读者看得懂的具体发现。照顾作者要求，不扩写单段细节，保留其余候选，不改稿、不代选。');
    }
    text ??= selectedPromptText(id, getExpertRolePrompt(role));
    return role === 'title' ? buildExpertInstructions(role, text) : text;
  }
  const definition = expertPrompts.get(role as ProfileRole);
  return buildExpertInstructions(role, definition && rolePrompt(source, definition, projectId));
}
