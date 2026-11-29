import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../../storage/src/index.js';
import { type FactSearchConfiguration } from '../../src/fact-search.js';
import { WritingApplicationService } from '../../src/index.js';
import { replayProject, replaySession } from './fixed-fact-replay.js';

export const timeoutQuery = 'rc122 omega fixture first search';
export const successQuery = 'rc122 lambda fixture second search';
const claims = [
  { articleQuote: '54个人，分四个阶段。', claimText: '实验有54人，分四个阶段', suggestedQuery: timeoutQuery, location: 'body' },
  { articleQuote: '法官4月11日、12日两次下令提交九份意见原文。', claimText: '法官两次下令提交九份意见', suggestedQuery: successQuery, location: 'body' },
];

export class FactSearchReplayProvider extends ModelProviderBase {
  readonly phases: string[] = [];
  constructor() { super('fixed-fact-search-replay', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    const input = JSON.parse(request.messages[1]!.content);
    this.phases.push(input.factPhase);
    const output = input.factPhase === 'extract'
      ? { claims, noFactualClaimsReason: '' }
      : { judgments: input.claims.map((item: { claimId: string; evidence: { id: string }[] }) => ({
        claimId: item.claimId, status: item.evidence.length ? 'SUPPORTED' : 'UNSUPPORTED', important: true,
        summary: item.evidence.length ? '保存的来源支持该表述。' : '未取得可核实的来源。', action: '人工核实。',
        evidenceIds: item.evidence.slice(0, 1).map(source => source.id),
      })) };
    yield { type: 'text_delta', delta: JSON.stringify(output) };
    yield { type: 'completed', finishReason: 'stop' };
  }
}

export function replaySearchConfiguration(overrides: Partial<FactSearchConfiguration> = {}): FactSearchConfiguration {
  return { parallelEnabled: false, tavilyEnabled: true, getTavilyKey: async () => 'replay-key', searchLimit: 2,
    authorizationMode: 'enabled_services', ...overrides };
}

// A separate copy of the application process is killed while the paid request is awaiting a result.
if (process.argv[2] === '--search-crash-worker') {
  const storage = openWorkspaceStorage({ workspacePath: process.argv[3]! });
  const app = new WritingApplicationService({ storage, provider: new FactSearchReplayProvider(),
    factSearchConfiguration: () => replaySearchConfiguration({ searchLimit: 1 }) });
  globalThis.fetch = async (_url, init) => {
    const { query } = JSON.parse(String(init?.body));
    process.stdout.write(`${JSON.stringify({ query, runId: handle.runId })}\n`);
    return new Promise<Response>(() => {});
  };
  const handle = app.startFactCheck({ projectId: replayProject, sessionId: replaySession,
    expectedProjectRevision: storage.inspectProject(replayProject)!.revision, model: 'offline-search', parameters: {} });
  const keepAlive = setInterval(() => {}, 1000);
  const result = await handle.result;
  clearInterval(keepAlive);
  throw new Error(`Search worker reached an unexpected terminal result: ${JSON.stringify(result)}`);
}
