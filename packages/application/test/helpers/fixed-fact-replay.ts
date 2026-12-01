import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../../runtime/llm/src/index.js';
import { migrateWorkspaceStorage, openWorkspaceStorage } from '../../../storage/src/index.js';
import { factInputForModel } from './fact-judgment-wire.js';
export const replayProject = 'project:ba478348-7ba6-4d8e-93b4-cf0ab47c5b7a';
export const replaySession = '711442c4-3a51-4e3a-9f83-575f87e833d1';
export const replaySource = 'd2477489-6776-4f6e-b0bc-1267bfce53f9';
export async function copyFactReplay() {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-rc122-replay-'));
  const directory = join(workspacePath, '.writing-agent');
  mkdirSync(directory);
  copyFileSync(resolve('.tmp/rc122-probe/ws.sqlite3'), join(directory, 'workspace.sqlite3'));
  let storage;
  try {
    try {
      storage = openWorkspaceStorage({ workspacePath });
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'SCHEMA_MIGRATION_REQUIRED') throw error;
      await migrateWorkspaceStorage({ workspacePath });
      storage = openWorkspaceStorage({ workspacePath });
    }
  } catch (error) {
    rmSync(workspacePath, { recursive: true, force: true });
    throw error;
  }
  return {
    workspacePath,
    storage,
    projectId: replayProject,
    sessionId: replaySession,
    sourceRunId: replaySource,
    cleanup() {
      try {
        storage.close();
      } finally {
        rmSync(workspacePath, {
          recursive: true,
          force: true
        });
      }
    }
  };
}

// Recorded article spans and the actual queries in events 480, 641 and 473.
const samples = [['LoDuca没有。他后来在法庭上说，他信任这位共事超过二十五年的同事会交出可靠的东西。', '共事年限与引语场合', 'Mata v. Avianca LoDuca testified trusted colleague 25 years Fastcase F.3d third division'], ['其中一个叫“Varghese”的假判决，法官的评价是“gibberish”，里面还引用了其他不存在的案例。', '假判决的法律分析和内部引证', 'Castel Mata Avianca Varghese "gibberish" fake opinion cited other nonexistent cases'], ['78%的员工是自己带AI工具去上班的，不等公司配。79%的企业领导说公司必须上AI才能保持竞争力，但真正有清晰AI推进方案的没多少。', '78% 的统计分母', 'Microsoft 2024 Work Trend Index 78% bring own AI tools 79% business leaders competitive']] as const;
export type ReplayRow = {
  id: string;
  text: string;
  sourceCallId?: string;
  resultNumber?: number;
  sourceLabel?: string;
};
export function replayJudgment(claim: {
  claimId: string;
  articleQuote: string;
  evidence: ReplayRow[];
}) {
  const rows = claim.evidence;
  let selected: ReplayRow[] = [],
    status = 'UNSUPPORTED',
    summary = '没有足够依据',
    action = '补充来源',
    partial = false;
  if (claim.articleQuote.includes('LoDuca')) {
    selected = rows.filter(r => /LoDuca.*?relied on\s+a belief.*?colleague of more than twenty-five years.*?reliable\.\s*\(LoDuca May 25 Aff/is.test(r.text));
    if (selected.length) {
      status = 'CONTRADICTED';
      action = '将“在法庭上说”改为“在宣誓书里说”。';
      summary = '信任与共事年限出自宣誓书。';
    }
  } else if (claim.articleQuote.includes('Varghese')) {
    const first = rows.find(r => (r.sourceCallId === 'chatcmpl-tool-b68123246467760a' && [3, 4].includes(r.resultNumber ?? 0) ||
      !r.sourceCallId && ['abovethelaw.com', 'national.clla.org'].includes(r.sourceLabel ?? '')) && /Varghese/i.test(r.text) && /legal analysis is gibberish/i.test(r.text));
    const second = rows.find(r => (r.sourceCallId === 'call_be5470f859c149f08cde8f5b' && [1, 2].includes(r.resultNumber ?? 0) || r.sourceCallId === 'call_3956af44baed4622a2bc7d76' && r.resultNumber === 5 ||
      !r.sourceCallId && ['caselaw.findlaw.com', 'www.iowabar.org', 'law.justia.com'].includes(r.sourceLabel ?? '')) && /Varghese.{0,12}decision includes internal citations and quotes from decisions that are themselves non-existent/is.test(r.text));
    selected = [first, second].filter((r): r is ReplayRow => !!r);
    if (first && second) {
      status = 'SUPPORTED';
      action = '无需修改';
      summary = '裁定的评价和假判决的内部引证均有依据。';
    } else if (first) {
      summary = '仅法官评价有据，内部引证未获确认。';
      partial = true;
    }
  } else {
    selected = rows.filter(r => /78% of AI users/i.test(r.text) && /bring|bringing/i.test(r.text));
    if (selected.length) {
      status = 'CONTRADICTED';
      action = '将“78%的员工”改为“78%的AI使用者”。';
      summary = '调查统计的是使用 AI 的人。';
    }
  }
  return {
    claimId: claim.claimId,
    status,
    summary,
    action,
    important: true,
    partial,
    evidenceIds: selected.map(r => r.id)
  };
}
export class FactReplayProvider extends ModelProviderBase {
  readonly requests: ModelRequest[] = [];
  constructor(readonly querySuffix = '') {
    super('fixed-fact-replay', '1', {
      protocol: 'mock',
      streaming: 'supported',
      tools: 'supported',
      usage: 'unknown'
    });
  }
  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(request);
    const input = factInputForModel(request.messages[1]!.content);
    const output = input.factPhase === 'extract' ? {
      claims: samples.map(([articleQuote, claimText, suggestedQuery]) => ({
        articleQuote,
        claimText,
        suggestedQuery: suggestedQuery + this.querySuffix,
        location: 'body'
      })),
      noFactualClaimsReason: ''
    } : {
      judgments: input.claims.map(replayJudgment)
    };
    yield {
      type: 'text_delta',
      delta: JSON.stringify(output)
    };
    yield {
      type: 'completed',
      finishReason: 'stop'
    };
  }
}
