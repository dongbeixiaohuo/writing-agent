import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { NEXT_PROMPT_OUTCOMES, type NextPromptRecord } from '../../../packages/client-bridge/src/model-groups.js';

const hash = (id: string) => createHash('sha256').update(id).digest('hex');
const tokens = z.number().int().nonnegative().nullable();
const entry = z.object({
  session: z.string(), startedAt: z.string().datetime(), elapsedMs: z.number().nonnegative(),
  stage: z.string(), model: z.string().nullable(), outcome: z.enum(NEXT_PROMPT_OUTCOMES),
  attempts: z.array(z.object({ outputTokens: tokens, totalTokens: tokens })),
});

// Keep optional diagnostics out of the project's revision, event log and writing
// budget. Queue writes so a slow disk cannot delay a hint or reorder a deletion.
export class NextPromptHistory {
  #pending = Promise.resolve();
  constructor(private readonly workspacePath: string) {}

  #file(projectId: string) {
    return join(this.workspacePath, '.writing-agent', 'logs', 'next-prompt', hash(projectId) + '.jsonl');
  }

  append(projectId: string, sessionId: string, record: NextPromptRecord) {
    const file = this.#file(projectId);
    this.#pending = this.#pending.then(async () => {
      const line = entry.parse({ ...record, session: hash(sessionId) });
      await mkdir(dirname(file), { recursive: true });
      await appendFile(file, JSON.stringify(line) + '\n', 'utf8');
    }).catch(() => { /* An unavailable log must never interrupt writing. */ });
  }

  async read(projectId: string, sessionId: string): Promise<NextPromptRecord[]> {
    await this.#pending;
    const contents = await readFile(this.#file(projectId), 'utf8').catch(() => '');
    const selected = hash(sessionId);
    const records: NextPromptRecord[] = [];
    for (const line of contents.split('\n')) {
      if (!line) continue;
      try {
        const { session, ...record } = entry.parse(JSON.parse(line));
        if (session === selected) records.push(record);
      } catch { /* Ignore a damaged row without hiding earlier predictions. */ }
    }
    return records.reverse();
  }

  async remove(projectId: string) {
    this.#pending = this.#pending.then(() => rm(this.#file(projectId), { force: true })).catch(() => {});
    await this.#pending;
  }
}
