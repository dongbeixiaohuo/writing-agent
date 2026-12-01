import assert from 'node:assert/strict';
import type { RuntimeEvent } from '../../../runtime/session/src/index.js';
import { restoreFactJudgment } from '../../src/fact-judgment-wire.js';

/** Provider fixtures resolve source pointers using only what the model reads. */
export function factInputForModel(content: string) {
  const input = JSON.parse(content);
  if (input.factPhase === 'extract') {
    return { ...input, body: input.body ?? Object.values(input.paragraphs ?? {}).join('') };
  }
  if (input.factPhase === 'verify' && input.sources) {
    const claims = input.claims.map((claim: { evidence: { id: string; ref: string }[] }) => ({
      ...claim,
      evidence: claim.evidence.map(pointer => {
        const source = input.sources[pointer.ref];
        assert.ok(source, `Missing delivered source ${pointer.ref}`);
        return { ...source, id: pointer.id };
      }),
    }));
    return { ...input, claims };
  }
  return input;
}

export function dispatchedFactGroups(events: readonly RuntimeEvent[], requestId: string, content: string) {
  const event = events.find(row => row.type === 'request.dispatch_attempted' && row.payload.requestId === requestId);
  assert.ok(event, 'missing judgment dispatch');
  const input = JSON.parse(content);
  assert.equal(input.factPhase, 'verify');
  const claims = restoreFactJudgment(input, event.payload.fixedFactEvidence);
  assert.ok(claims, 'dispatch references do not match their provenance');
  return claims;
}
