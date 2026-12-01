import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_READER_GROUP, ReaderGroupSchema, type ReaderGroup, type ReaderLibraryCommand, type ReaderLibraryResult } from '../../writing-core/src/reader-group.js';

export class ReaderGroupStore {
  constructor(private readonly database: DatabaseSync, private readonly readOnly: boolean) {}

  get(id: string): ReaderGroup | undefined {
    const row = this.database.prepare('SELECT group_json FROM reader_groups WHERE id = ?').get(id);
    return row ? ReaderGroupSchema.parse(JSON.parse(row.group_json as string))
      : id === DEFAULT_READER_GROUP.id ? DEFAULT_READER_GROUP : undefined;
  }

  selected(projectId: string): ReaderGroup {
    // Old projects and projects whose custom group was deleted have no selection row.
    const row = this.database.prepare(`
      SELECT reader_groups.group_json
      FROM project_reader_groups
      JOIN reader_groups ON reader_groups.id = project_reader_groups.group_id
      WHERE project_reader_groups.project_id = ?
    `).get(projectId);
    return row ? ReaderGroupSchema.parse(JSON.parse(row.group_json as string)) : this.get(DEFAULT_READER_GROUP.id)!;
  }

  defaultId(): string {
    const row = this.database.prepare('SELECT group_id FROM reader_group_default WHERE singleton = 1').get();
    return row ? String(row.group_id) : DEFAULT_READER_GROUP.id;
  }

  select(projectId: string, groupId: string): void {
    this.requireWritable();
    this.requireProject(projectId);
    if (groupId === DEFAULT_READER_GROUP.id) {
      this.database.prepare('DELETE FROM project_reader_groups WHERE project_id = ?').run(projectId);
      return;
    }
    const result = this.database.prepare(`
      INSERT INTO project_reader_groups(project_id, group_id)
      SELECT ?, id FROM reader_groups WHERE id = ?
      ON CONFLICT(project_id) DO UPDATE SET group_id = excluded.group_id
    `).run(projectId, groupId);
    if (result.changes === 0) throw new Error('READER_GROUP_NOT_FOUND');
  }

  execute(command: ReaderLibraryCommand): ReaderLibraryResult {
    if (command.action === 'setDefault') {
      this.requireWritable();
      if (command.groupId === DEFAULT_READER_GROUP.id) this.database.exec('DELETE FROM reader_group_default');
      else {
        const result = this.database.prepare(`
          INSERT INTO reader_group_default(singleton, group_id) SELECT 1, id FROM reader_groups WHERE id = ?
          ON CONFLICT(singleton) DO UPDATE SET group_id = excluded.group_id
        `).run(command.groupId);
        if (!result.changes) throw new Error('READER_GROUP_NOT_FOUND');
      }
      return { groups: this.list(), defaultId: this.defaultId() };
    }
    switch (command.action) {
      case 'list': return { groups: this.list(), defaultId: this.defaultId() };
      case 'selection':
        this.requireProject(command.projectId);
        return { groups: this.list(), selectedId: this.selected(command.projectId).id, defaultId: this.defaultId() };
      case 'select':
        this.select(command.projectId, command.groupId);
        return { groups: this.list(), selectedId: this.selected(command.projectId).id, defaultId: this.defaultId() };
      case 'save': {
        const savedId = this.save(command.group);
        return { groups: this.list(), savedId, defaultId: this.defaultId() };
      }
      case 'delete':
        this.remove(command.id);
        return { groups: this.list(), defaultId: this.defaultId() };
    }
  }

  private list(): ReaderGroup[] {
    const saved = this.database.prepare('SELECT group_json FROM reader_groups WHERE id <> ? ORDER BY rowid DESC').all(DEFAULT_READER_GROUP.id);
    return [this.get(DEFAULT_READER_GROUP.id)!, ...saved.map(row => ReaderGroupSchema.parse(JSON.parse(row.group_json as string)))];
  }

  private save(draft: Extract<ReaderLibraryCommand, { action: 'save' }>['group']): string {
    this.requireWritable();
    const group = ReaderGroupSchema.parse({ ...draft, id: draft.id ?? randomUUID() });
    const json = JSON.stringify(group);
    if (group.id === DEFAULT_READER_GROUP.id) {
      this.database.prepare(`
        INSERT INTO reader_groups(id, group_json) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET group_json = excluded.group_json
      `).run(group.id, json);
      return group.id;
    }
    if (draft.id === undefined) {
      this.database.prepare('INSERT INTO reader_groups(id, group_json) VALUES (?, ?)').run(group.id, json);
      return group.id;
    }
    const result = this.database.prepare('UPDATE reader_groups SET group_json = ? WHERE id = ?').run(json, group.id);
    if (result.changes === 0) throw new Error('READER_GROUP_NOT_FOUND');
    return group.id;
  }

  private remove(id: string): void {
    this.requireWritable();
    if (id === DEFAULT_READER_GROUP.id) throw new Error('READER_GROUP_BUILTIN_READ_ONLY');
    const result = this.database.prepare('DELETE FROM reader_groups WHERE id = ?').run(id);
    if (result.changes === 0) throw new Error('READER_GROUP_NOT_FOUND');
  }

  private requireProject(id: string): void {
    if (!this.database.prepare('SELECT id FROM projects WHERE id = ?').get(id)) throw new Error('PROJECT_NOT_FOUND');
  }

  private requireWritable(): void {
    if (this.readOnly) throw new Error('STORAGE_READ_ONLY');
  }
}
