import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { agentPersonas } from '../../writing-core/src/agent-personas.js';
import type { RolePromptCommand, RolePromptDefinition } from '../../writing-core/src/role-prompts.js';

interface PromptSet {
  id: string;
  name: string;
  values: Record<string, string>;
}

const globalPrompts = `
  WITH selected_prompts AS (
    SELECT entry.key AS role_id, entry.value AS text
    FROM role_prompt_set_defaults d
    JOIN role_prompt_sets s ON s.role_group = d.role_group AND s.id = d.set_id
    JOIN json_each(s.values_json) entry
  ), active_prompts AS (
    SELECT role_id, text FROM selected_prompts
    UNION ALL
    SELECT v.role_id, v.text
    FROM role_prompt_versions v
    JOIN role_prompt_defaults d ON d.role_id = v.role_id AND d.version_id = v.id
    WHERE NOT EXISTS (SELECT 1 FROM selected_prompts s WHERE s.role_id = v.role_id)
  )
`;

export class RolePromptStore {
  constructor(private readonly database: DatabaseSync, private readonly readOnly: boolean) {}

  list(catalog: readonly RolePromptDefinition[]) {
    const defaults = new Map(this.database.prepare('SELECT role_id, version_id FROM role_prompt_defaults').all()
      .map(row => [String(row.role_id), String(row.version_id)]));
    const versions = this.database.prepare('SELECT role_id, id, name, text FROM role_prompt_versions ORDER BY rowid').all();
    return { roles: catalog.map(role => ({
      ...role, defaultId: defaults.get(role.id) ?? 'builtin',
      versions: versions.filter(row => row.role_id === role.id)
        .map(row => ({ id: String(row.id), name: String(row.name), text: String(row.text) })),
    })) };
  }

  save(input: Extract<RolePromptCommand, { action: 'save' }>): string {
    this.requireWritable();
    if (input.id === undefined) {
      const id = randomUUID();
      this.database.prepare('INSERT INTO role_prompt_versions(role_id, id, name, text) VALUES (?, ?, ?, ?)')
        .run(input.roleId, id, input.name, input.text);
      return id;
    }
    const result = this.database.prepare('UPDATE role_prompt_versions SET name = ?, text = ? WHERE role_id = ? AND id = ?')
      .run(input.name, input.text, input.roleId, input.id);
    if (!result.changes) throw new Error('ROLE_PROMPT_VERSION_NOT_FOUND');
    return input.id;
  }

  setDefault(roleId: string, id: string): void {
    this.requireWritable();
    if (id === 'builtin') {
      this.database.prepare('DELETE FROM role_prompt_defaults WHERE role_id = ?').run(roleId);
      return;
    }
    const result = this.database.prepare(`
      INSERT INTO role_prompt_defaults(role_id, version_id)
      SELECT role_id, id FROM role_prompt_versions WHERE role_id = ? AND id = ?
      ON CONFLICT(role_id) DO UPDATE SET version_id = excluded.version_id
    `).run(roleId, id);
    if (!result.changes) throw new Error('ROLE_PROMPT_VERSION_NOT_FOUND');
  }

  listSets(catalog: readonly RolePromptDefinition[]) {
    const legacy = this.list(catalog).roles;
    const defaults = new Map(this.database.prepare('SELECT role_group, set_id FROM role_prompt_set_defaults').all()
      .map(row => [String(row.role_group), String(row.set_id)]));
    const saved = this.database.prepare('SELECT role_group, id, name, values_json FROM role_prompt_sets ORDER BY rowid').all();
    const groupNames = new Set(catalog.map(role => role.group));
    return { groups: [...groupNames].map(group => {
      const uses = catalog.filter(role => role.group === group);
      const builtInValues = Object.fromEntries(uses.map(role => [role.id, role.text]));
      const legacyUses = legacy.filter(role => role.group === group);
      const legacyDefaults = legacyUses.flatMap(role => {
        const version = role.versions.find(version => version.id === role.defaultId);
        return version ? [[role.id, version.text] as const] : [];
      });
      const legacyValues = { ...builtInValues, ...Object.fromEntries(legacyDefaults) };
      const builtInName = group === agentPersonas.assistant ? '日常写作' : '常用方案';
      const sets = new Map<string, PromptSet>([['builtin', { id: 'builtin', name: builtInName, values: builtInValues }]]);
      // The v12 rows keep their IDs and text. Project each one into a complete, editable set.
      if (legacyDefaults.length > 0) sets.set('legacy-default', { id: 'legacy-default', name: '原有配置', values: legacyValues });
      for (const role of legacyUses) {
        for (const version of role.versions) {
          const id = `legacy:${version.id}`;
          sets.set(id, { id, name: version.name, values: { ...legacyValues, [role.id]: version.text } });
        }
      }
      for (const row of saved.filter(row => row.role_group === group)) {
        const id = String(row.id);
        const values = JSON.parse(String(row.values_json)) as Record<string, string>;
        sets.set(id, { id, name: String(row.name), values: Object.fromEntries(uses.map(role => [role.id, values[role.id] ?? role.text])) });
      }
      const defaultId = defaults.get(group) ?? (legacyDefaults.length > 0 ? 'legacy-default' : 'builtin');
      return { group, uses, defaultId, sets: [...sets.values()] };
    }) };
  }

  saveSet(catalog: readonly RolePromptDefinition[], input: Extract<RolePromptCommand, { action: 'saveSet' }>): string {
    return this.writeSet(() => {
      const group = this.requireGroup(catalog, input.group);
      if (Object.keys(input.values).length !== group.uses.length || group.uses.some(use => !Object.hasOwn(input.values, use.id))) {
        throw new Error('ROLE_PROMPT_INPUT_INVALID');
      }
      if (input.id !== undefined && !group.sets.some(set => set.id === input.id)) {
        throw new Error('ROLE_PROMPT_VERSION_NOT_FOUND');
      }
      const id = input.id ?? randomUUID();
      this.upsertSet(input.group, { id, name: input.name, values: input.values });
      if (id === group.defaultId) this.selectSet(input.group, id);
      return id;
    });
  }

  setDefaultSet(catalog: readonly RolePromptDefinition[], groupName: string, id: string): void {
    this.writeSet(() => {
      const group = this.requireGroup(catalog, groupName);
      const set = group.sets.find(set => set.id === id);
      if (!set) throw new Error('ROLE_PROMPT_VERSION_NOT_FOUND');
      this.upsertSet(groupName, set);
      this.selectSet(groupName, id);
    });
  }

  pinDefaults(projectId: string): void {
    this.database.prepare(`
      ${globalPrompts}
      INSERT INTO project_role_prompts(project_id, role_id, text)
      SELECT ?, role_id, text FROM active_prompts
    `).run(projectId);
  }

  override(roleId: string, projectId?: string): string | undefined {
    const row = projectId === undefined
      ? this.database.prepare(`${globalPrompts} SELECT text FROM active_prompts WHERE role_id = ?`).get(roleId)
      : this.database.prepare('SELECT text FROM project_role_prompts WHERE project_id = ? AND role_id = ?').get(projectId, roleId);
    return row && String(row.text);
  }

  private requireGroup(catalog: readonly RolePromptDefinition[], name: string) {
    const group = this.listSets(catalog.filter(role => role.group === name)).groups[0];
    if (!group) throw new Error('ROLE_PROMPT_INPUT_INVALID');
    return group;
  }

  private upsertSet(group: string, set: PromptSet): void {
    this.database.prepare(`
      INSERT INTO role_prompt_sets(role_group, id, name, values_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(role_group, id) DO UPDATE SET name = excluded.name, values_json = excluded.values_json
    `).run(group, set.id, set.name, JSON.stringify(set.values));
  }

  private selectSet(group: string, id: string): void {
    this.database.prepare(`
      INSERT INTO role_prompt_set_defaults(role_group, set_id) VALUES (?, ?)
      ON CONFLICT(role_group) DO UPDATE SET set_id = excluded.set_id
    `).run(group, id);
  }

  private writeSet<T>(write: () => T): T {
    this.requireWritable();
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private requireWritable(): void {
    if (this.readOnly) throw new Error('STORAGE_READ_ONLY');
  }
}
