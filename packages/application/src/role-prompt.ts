export interface RolePrompt {
  readonly id: string;
  readonly name: string;
  readonly group: string;
  readonly text: string;
}

export interface RolePromptOverrides {
  getRolePromptOverride?(id: string, projectId?: string): string | undefined;
}

export function defineRolePrompt(id: string, name: string, group: string, text: string): RolePrompt {
  return Object.freeze({ id, name, group, text });
}

export function rolePrompt(source: RolePromptOverrides | undefined, prompt: RolePrompt, projectId?: string): string {
  const override = source?.getRolePromptOverride?.(prompt.id, projectId);
  return override === undefined || override === prompt.text ? prompt.text : `${override}\n`;
}
