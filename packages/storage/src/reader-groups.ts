import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_READER_GROUP, ReaderGroupSchema, type ReaderGroup, type ReaderLibraryCommand, type ReaderLibraryResult } from '../../writing-core/src/reader-group.js';

export class ReaderGroupStore {
  constructor(private readonly database: DatabaseSync, private readonly readOnly: boolean) {}

  get(id: string): ReaderGroup | undefined {
    if (id === DEFAULT_READER_GROUP.id) return DEFAULT_READER_GROUP;
    const row = this.database.prepare('SELECT group_json FROM reader_groups WHERE id = ?').get(id);
    return row ? ReaderGroupSchema.parse(JSON.parse(row.group_json as string)) : undefined;
  }

  selected(projectId: string): ReaderGroup {
    // Old projects and projects whose custom group was deleted have no selection row.
    const row = this.database.prepare(`
      SELECT reader_groups.group_json
      FROM project_reader_groups
      JOIN reader_groups ON reader_groups.id = project_reader_groups.group_id
      WHERE project_reader_groups.project_id = ?
    `).get(projectId);
    return row ? ReaderGroupSchema.parse(JSON.parse(row.group_json as string)) : DEFAULT_READER_GROUP;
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
    switch (command.action) {
      case 'list': return { groups: this.list() };
      case 'selection':
        this.requireProject(command.projectId);
        return { groups: this.list(), selectedId: this.selected(command.projectId).id };
      case 'select':
        this.select(command.projectId, command.groupId);
        return { groups: this.list(), selectedId: this.selected(command.projectId).id };
      case 'save': {
        const savedId = this.save(command.group);
        return { groups: this.list(), savedId };
      }
      case 'delete':
        this.remove(command.id);
        return { groups: this.list() };
    }
  }

  private list(): ReaderGroup[] {
    const saved = this.database.prepare('SELECT group_json FROM reader_groups ORDER BY rowid DESC').all();
    return [DEFAULT_READER_GROUP, ...saved.map(row => ReaderGroupSchema.parse(JSON.parse(row.group_json as string)))];
  }

  private save(draft: Extract<ReaderLibraryCommand, { action: 'save' }>['group']): string {
    this.requireWritable();
    this.requireCustomGroup(draft.id);
    const group = ReaderGroupSchema.parse({ ...draft, id: draft.id ?? randomUUID() });
    const json = JSON.stringify(group);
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
    this.requireCustomGroup(id);
    const result = this.database.prepare('DELETE FROM reader_groups WHERE id = ?').run(id);
    if (result.changes === 0) throw new Error('READER_GROUP_NOT_FOUND');
  }

  private requireProject(id: string): void {
    if (!this.database.prepare('SELECT id FROM projects WHERE id = ?').get(id)) throw new Error('PROJECT_NOT_FOUND');
  }

  private requireCustomGroup(id: string | undefined): void {
    if (id === DEFAULT_READER_GROUP.id) throw new Error('READER_GROUP_BUILTIN_READ_ONLY');
  }

  private requireWritable(): void {
    if (this.readOnly) throw new Error('STORAGE_READ_ONLY');
  }
}
