import type { RolePromptLibrary } from './protocol.js';
import { RolePromptCommandSchema, type RolePromptCommand } from '../../writing-core/src/role-prompts.js';

export function dispatchRolePromptCommand(api: RolePromptLibrary | undefined, input: unknown) {
  if (!api) throw new Error('ROLE_PROMPT_LIBRARY_UNAVAILABLE');
  const parsed = RolePromptCommandSchema.safeParse(input);
  if (!parsed.success) throw new Error('ROLE_PROMPT_INPUT_INVALID');
  const command = parsed.data;
  switch (command.action) {
    case 'list': return api.list();
    case 'listSets': return api.listSets();
    case 'usage': {
      if (!api.usage) throw new Error('ROLE_PROMPT_LIBRARY_UNAVAILABLE');
      return api.usage({ projectId: command.projectId, sessionId: command.sessionId, group: command.group });
    }
    case 'setDefault': return api.setDefault({ roleId: command.roleId, id: command.id });
    case 'setDefaultSet': return api.setDefaultSet({ group: command.group, id: command.id });
    case 'save': return api.save({ roleId: command.roleId, name: command.name, text: command.text,
      ...(command.id === undefined ? {} : { id: command.id }) });
    case 'saveSet': return api.saveSet({ group: command.group, name: command.name, values: command.values,
      ...(command.id === undefined ? {} : { id: command.id }) });
  }
}

export function rolePromptLibrary(invoke: (command: RolePromptCommand) => Promise<unknown>): RolePromptLibrary {
  return {
    list: async () => await invoke({ action: 'list' }) as Awaited<ReturnType<RolePromptLibrary['list']>>,
    usage: async input => await invoke({ ...input, action: 'usage' }) as Awaited<ReturnType<NonNullable<RolePromptLibrary['usage']>>>,
    save: async input => await invoke({ ...input, action: 'save' }) as string,
    setDefault: async input => { await invoke({ ...input, action: 'setDefault' }); },
    listSets: async () => await invoke({ action: 'listSets' }) as Awaited<ReturnType<RolePromptLibrary['listSets']>>,
    saveSet: async input => await invoke({ ...input, action: 'saveSet' }) as string,
    setDefaultSet: async input => { await invoke({ ...input, action: 'setDefaultSet' }); },
  };
}
