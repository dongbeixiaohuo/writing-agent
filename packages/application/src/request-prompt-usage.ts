import { agentPersonas, personaForActor } from '../../writing-core/src/agent-personas.js';
import type { RolePromptDefinition, RolePromptUsageRecord } from '../../writing-core/src/role-prompts.js';
import { getRolePromptUsage } from '../../writing-core/src/role-prompt-usage.js';
import { redactText } from '../../writing-core/src/trace-text.js';
import type { RolePromptStore } from '../../storage/src/role-prompts.js';
import type { AgentRuntimeOptions } from '../../runtime/agent/src/index.js';
import { observePromptSelections } from './role-prompt.js';

type PromptUse = {
  roleId: string; group: string; useName: string; setName: string | null; start: number; end: number;
};

function actorGroup(actor: string, catalog: readonly RolePromptDefinition[]) {
  const persona = personaForActor(actor);
  return persona ? agentPersonas[persona] : catalog.find(role => role.id === `expert.${actor}`)?.group;
}

/**
 * Compare only the system instruction assembled for dispatch. A configured role by itself
 * is not evidence that the route used it. Save offsets, so future edits to the library do
 * not affect which words are shown for an earlier call.
 */
export function projectPromptMatcher(store: RolePromptStore | undefined, projectId: string, catalog: readonly RolePromptDefinition[]) {
  const config = store?.projectConfiguration(projectId);
  const definitions = catalog.filter(role => getRolePromptUsage(role.id)?.scope === 'project');
  for (const [oldId, currentId] of [['workflow.language', 'expert.language_review'], ['workflow.final_lint', 'expert.language_review'], ['workflow.title', 'expert.title']] as const) {
    const text = config?.values.get(oldId);
    const current = catalog.find(role => role.id === currentId);
    if (text && current && !config?.values.has(currentId)) definitions.push({ ...current, id: oldId, text });
  }
  const roles = definitions.map(role => {
    const selection = config?.selection;
    const setName = selection ? selection.sets[role.group] ?? (definitions.some(item => item.group === role.group && selection.legacyRoles.includes(item.id))
      ? '原有配置' : role.group === agentPersonas.assistant ? '日常写作' : '常用方案') : null;
    return { role, text: config?.values.get(role.id) ?? role.text, setName };
  });
  return (instruction: string, actor?: string, observed?: Set<string>): PromptUse[] => {
    const group = actorGroup(actor ?? '', catalog);
    const matches: PromptUse[] = [];
    for (const { role, text, setName } of roles) {
      if (!text || (observed && !observed.has(role.id))) continue;
      const start = instruction.indexOf(text);
      if (start < 0) continue;
      const end = start + text.length;
      // Short user-defined instructions must occupy their own line or message. Words inside
      // another instruction or a quoted example cannot identify the selected block.
      if (text.length < 20 && !observed?.has(role.id) && (role.group !== group || (start > 0 && instruction[start - 1] !== '\n') ||
        (end < instruction.length && instruction[end] !== '\n'))) continue;
      matches.push({ roleId: role.id, group: role.group, useName: getRolePromptUsage(role.id)?.name ?? role.name, setName, start, end });
    }
    // Text shared by multiple blocks is insufficient evidence for any one of them.
    return matches.filter(use => !matches.some(other => other !== use && other.start <= use.start && other.end >= use.end));
  };
}

export function traceProjectPolicy(store: RolePromptStore | undefined, projectId: string, catalog: readonly RolePromptDefinition[]): NonNullable<AgentRuntimeOptions['tracePolicy']> {
  const match = projectPromptMatcher(store, projectId, catalog);
  return build => (...args) => {
    const { policy, ids } = observePromptSelections(() => build(...args));
    return policy.systemPrompt ? { ...policy, promptUses: match(policy.systemPrompt, policy.actor, ids) } : policy;
  };
}

function isUse(value: unknown): value is PromptUse {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<PromptUse>;
  return typeof row.roleId === 'string' && typeof row.group === 'string' && typeof row.useName === 'string'
    && (row.setName === null || typeof row.setName === 'string') && typeof row.start === 'number' && typeof row.end === 'number'
    && Number.isInteger(row.start) && Number.isInteger(row.end) && row.start >= 0 && row.end > row.start;
}

export function sessionPromptUsage(store: RolePromptStore, input: {projectId: string; sessionId: string; group: string}, catalog: readonly RolePromptDefinition[]) {
  const match = projectPromptMatcher(store, input.projectId, catalog);
  const records: RolePromptUsageRecord[] = [];
  for (const row of store.requestInstructions(input.projectId, input.sessionId)) {
    const { runId, stepId, occurredAt, requestId, instruction } = row;
    const recorded = Array.isArray(row.receipt);
    const uses = Array.isArray(row.receipt) ? row.receipt.filter(isUse) : match(instruction, row.actor);
    const common = { runId, stepId, occurredAt, requestId };
    for (const use of uses.filter(use => use.group === input.group)) {
      records.push({ ...common, roleId: use.roleId, useName: use.useName, setName: recorded ? use.setName : null,
        basis: recorded ? 'recorded' : 'matched', instruction: use.end <= instruction.length ? redactText(instruction.slice(use.start, use.end)) : '' });
    }
    if (!uses.some(use => use.group === input.group) && actorGroup(row.actor, catalog) === input.group) {
      const reader = /^review_reader_([abc])$/u.exec(row.actor)?.[1];
      records.push({ ...common, roleId: reader ? `reader.${'abc'.indexOf(reader)}` : null, setName: null, basis: 'unknown',
        useName: reader ? `读者 ${reader.toUpperCase()} 试读` : `${input.group} · 当次请求`, instruction: redactText(instruction) });
    }
  }
  return { records };
}
