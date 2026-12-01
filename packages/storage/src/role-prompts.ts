import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RolePromptCommand, RolePromptDefinition } from '../../writing-core/src/role-prompts.js';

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

  pinDefaults(projectId: string): void {
    this.database.prepare(`
      INSERT INTO project_role_prompts(project_id, role_id, text)
      SELECT ?, v.role_id, v.text FROM role_prompt_versions v
      JOIN role_prompt_defaults d ON d.role_id = v.role_id AND d.version_id = v.id
    `).run(projectId);
  }

  override(roleId: string, projectId?: string): string | undefined {
    const row = projectId === undefined
      ? this.database.prepare(`
          SELECT v.text FROM role_prompt_defaults d
          JOIN role_prompt_versions v ON v.role_id = d.role_id AND v.id = d.version_id
          WHERE d.role_id = ?
        `).get(roleId)
      : this.database.prepare('SELECT text FROM project_role_prompts WHERE project_id = ? AND role_id = ?').get(projectId, roleId);
    return row && String(row.text);
  }

  private requireWritable(): void {
    if (this.readOnly) throw new Error('STORAGE_READ_ONLY');
  }
}
