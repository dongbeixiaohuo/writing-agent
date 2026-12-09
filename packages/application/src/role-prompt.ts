export interface RolePrompt {
  readonly id: string;
  readonly name: string;
  readonly group: string;
  readonly text: string;
}

export interface RolePromptOverrides {
  getRolePromptOverride?(id: string, projectId?: string): string | undefined;
}

// Policy assembly is synchronous. Keep selections local to that invocation, including nested calls.
let observed: Set<string> | undefined;
export function observePromptSelections<T>(build: () => T) {
  const previous = observed;
  const ids = new Set<string>();
  observed = ids;
  try { return { policy: build(), ids }; }
  finally { observed = previous; }
}

export function selectedPromptText(id: string, text: string) {
  observed?.add(id);
  return text;
}

export function defineRolePrompt(id: string, name: string, group: string, text: string): RolePrompt {
  return Object.freeze({ id, name, group, text });
}

export function rolePrompt(source: RolePromptOverrides | undefined, prompt: RolePrompt, projectId?: string): string {
  const override = source?.getRolePromptOverride?.(prompt.id, projectId);
  return selectedPromptText(prompt.id, override === undefined || override === prompt.text ? prompt.text : `${override}\n`);
}
