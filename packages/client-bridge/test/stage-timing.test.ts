import assert from 'node:assert/strict'
import test from 'node:test'
import { stageActiveDurations } from '../src/stage-timing.js'
import { runStageActivity } from '../src/run-stage-activity.js'
import type { DomainEvent } from '../../writing-core/src/index.js'

test('stage timing keeps completed research separate and accumulates outline retries across user waits', () => {
  const event = (type: string, operationId: string, seconds: number, payload: Record<string, unknown> = {}) => ({
    type, operationId, runId: 'run', occurredAt: new Date(seconds * 1000).toISOString(), payload,
  })
  const durations = stageActiveDurations([
    event('request.dispatch_attempted', 'research', 0, { actor: 'research' }),
    event('request.completed', 'research', 268),
    event('request.dispatch_attempted', 'outline', 320, { actor: 'outline' }),
    event('request.outcome_unknown', 'outline', 340),
    event('run.waiting_user', 'pause', 340),
    event('run.resumed', 'resume', 1000),
    event('request.dispatch_attempted', 'retry', 1002, { actor: 'outline' }),
    event('request.completed', 'retry', 1042),
    event('tool.requested', 'save', 1042, { actor: 'outline', toolName: 'submit_writing_stage', arguments: { stage: 'outline' } }),
    event('tool.completed', 'save', 1043),
  ], 'run')
  assert.equal(durations.get('research'), 268000)
  assert.equal(durations.get('outline'), 61000)
  assert.equal(durations.has('draft'), false)
})

test('overlapping requests and tools count once and unterminated legacy requests never count resume gaps', () => {
  const event = (type: string, operationId: string, seconds: number) => ({ type, operationId, runId: 'r',
    occurredAt: new Date(seconds * 1000).toISOString(), payload: { actor: 'fact_check' } })
  const durations = stageActiveDurations([
    event('request.dispatch_attempted', 'model', 0), event('tool.requested', 'tool', 5),
    event('tool.completed', 'tool', 15), event('request.completed', 'model', 20),
    event('request.dispatch_attempted', 'legacy', 21), event('run.resumed', 'resume', 200),
    event('request.completed', 'legacy', 210),
  ], 'r')
  assert.equal(durations.get('fact_check'), 20000)
})

test('title planning has its own persisted activity duration', () => {
  const event = (type: string, seconds: number) => ({ type, operationId: 'title-model', runId: 'r',
    occurredAt: new Date(seconds * 1000).toISOString(), payload: { actor: 'title' } })
  assert.equal(stageActiveDurations([event('request.dispatch_attempted', 5), event('request.completed', 30)], 'r').get('title'), 25000)
})

test('fact extraction and verification both contribute to fact-check stage time', () => {
  const event = (type: string, operationId: string, seconds: number, actor: string) => ({ type, operationId, runId: 'r',
    occurredAt: new Date(seconds * 1000).toISOString(), payload: { actor } })
  assert.equal(stageActiveDurations([
    event('request.dispatch_attempted', 'extract', 0, 'fact_extract'),
    event('request.completed', 'extract', 10, 'fact_extract'),
    event('request.dispatch_attempted', 'verify', 10, 'fact_check'),
    event('request.completed', 'verify', 30, 'fact_check'),
  ], 'r').get('fact_check'), 30000)
})

test('three overlapping reader requests show wall time once, not the sum of three model durations', () => {
  const event = (type:string, id:string, seconds:number, actor:string) => ({type, operationId:id, runId:'r',
    occurredAt:new Date(seconds * 1000).toISOString(), payload:{actor}})
  assert.equal(stageActiveDurations([
    event('request.dispatch_attempted', 'a', 5, 'review_reader_a'),
    event('request.dispatch_attempted', 'b', 6, 'review_reader_b'),
    event('request.dispatch_attempted', 'c', 7, 'review_reader_c'),
    event('request.completed', 'b', 25, 'review_reader_b'),
    event('request.failed', 'c', 27, 'review_reader_c'),
    event('request.completed', 'a', 30, 'review_reader_a'),
  ], 'r').get('review_reader'), 25000)
})

function activityFixture() {
  const events: DomainEvent[] = []
  function add(type: string, operationId: string, second: number, payload: DomainEvent['payload'] = {}) {
    const projectSeq = events.length + 1
    const id = `e${projectSeq}`
    events.push({ id, projectSeq, projectId: 'p', runId: 'r', operationId, type,
      actor: { kind: 'agent', id: 'agent-runtime', runId: 'r' }, occurredAt: new Date(second * 1000).toISOString(), payload })
    return id
  }
  return { add, events }
}

test('stage activity tracks actual dispatch targets, excludes waits, and reconciles fact recovery receipts', () => {
  const { add, events } = activityFixture()
  add('run.started', 'start', 0)
  const overview = add('request.dispatch_attempted', 'overview', 1, { actor: 'director', requestId: 'setup' })
  add('request.completed', 'overview', 2, { usage: { totalTokens: 10 } })
  const director = add('request.dispatch_attempted', 'route-model', 2, { actor: 'director', requestId: 'route' })
  add('request.completed', 'route-model', 5, { usage: { totalTokens: 60 }, toolCallIds: ['route-call'] })
  const assignment = add('tool.requested', 'route-tool', 5, { actor: 'director', requestId: 'route', callId: 'route-call',
    toolName: 'director_decide', arguments: { stage: 'fact_check', action: 'dispatch' } })
  add('tool.completed', 'route-tool', 6, { result: { ok: true, result: { collaboration: { stage: 'title', actor: 'title', status: 'dispatched' } } } })
  const title = add('request.dispatch_attempted', 'title', 6, { actor: 'title', requestId: 'title-draft' })
  add('request.completed', 'title', 8, { usage: { totalTokens: 0 } })
  add('run.waiting_user', 'select-title', 8)
  add('run.resumed', 'accept-title', 50)
  const fact = add('request.dispatch_attempted', 'fact', 51, { actor: 'fact_extract', requestId: 'fact' })
  add('request.failed', 'fact', 53)
  const original = add('tool.requested', 'original', 53, { actor: 'fact_check', toolName: 'submit_fact_check' })
  add('run.interrupted', 'interrupted', 54)
  const receipt = add('tool.requested', 'recovered', 90, { actor: 'fact_check', toolName: 'submit_fact_check', recoveryOfOperationId: 'original' })
  add('tool.completed', 'recovered', 90, { recoveryOfOperationId: 'original' })
  add('run.resumed', 'recheck', 100)
  const rework = add('tool.requested', 'rework', 101, { stage: 'language_review', toolName: 'director_rework' })
  add('tool.completed', 'rework', 101)
  const revision = add('request.dispatch_attempted', 'revision', 102, { actor: 'language_review' })
  add('request.completed', 'revision', 103, { usage: { totalTokens: 15 } })
  const activity = runStageActivity(events, 'r', ['language_review', 'fact_check'], true)
  assert.deepEqual(activity.stages.get('title'), {
    roles: ['写作导演', '标题策划'], activeDurationMs: 6000, modelRequests: 2, toolCalls: 1,
    reportedTokens: 60, missingTokenRequests: 0, traceStepIds: [director, assignment, title],
  })
  assert.deepEqual(activity.stages.get('fact_check'), {
    roles: ['提取待查事实', '事实核查'], activeDurationMs: 3000, modelRequests: 1, toolCalls: 1,
    reportedTokens: null, missingTokenRequests: 1, traceStepIds: [fact, original, receipt],
  })
  assert.deepEqual(activity.stages.get('language_review'), {
    roles: ['写作导演', '语言终审'], activeDurationMs: 1000, modelRequests: 1, toolCalls: 0,
    reportedTokens: 15, missingTokenRequests: 0, traceStepIds: [rework, revision],
  })
  assert.deepEqual(activity.unassigned.traceStepIds, [overview])
  assert.equal(activity.total.modelRequests, 5)
  assert.equal(activity.total.toolCalls, 2)
  assert.equal(activity.total.reportedTokens, 85)
  assert.equal(activity.total.missingTokenRequests, 1)
  assert.equal(new Set(activity.total.traceStepIds).size, activity.total.traceStepIds.length)
})

test('legacy and resumed operations retain unknown stage or usage when the identity is ambiguous', () => {
  const { add, events } = activityFixture()
  const oldModel = add('request.dispatch_attempted', 'old-attempt', 0, { requestId: 'reused' })
  add('request.completed', 'old-attempt', 1, { toolCallIds: ['fact-call'] })
  add('run.resumed', 'resume', 9)
  const nextModel = add('request.dispatch_attempted', 'new-attempt', 10, { requestId: 'reused' })
  add('request.completed', 'new-attempt', 12, { toolCallIds: ['fact-call'], usage: { totalTokens: 0 } })
  const tool = add('tool.requested', 'saved', 12, { requestId: 'reused', callId: 'fact-call', toolName: 'submit_fact_check' })
  add('tool.completed', 'saved', 13)
  const pending = add('request.dispatch_attempted', 'pending', 14, { actor: 'fact_check' })
  const activity = runStageActivity(events, 'r', ['fact_check'], false)
  assert.deepEqual(activity.unassigned.traceStepIds, [oldModel])
  assert.equal(activity.unassigned.reportedTokens, null)
  assert.equal(activity.unassigned.missingTokenRequests, 1)
  const fact = activity.stages.get('fact_check')
  assert.deepEqual(fact?.traceStepIds, [nextModel, tool, pending])
  assert.equal(fact?.reportedTokens, 0)
  assert.equal(fact?.missingTokenRequests, 0)
  assert.equal(fact?.activeDurationMs, 3000)
  assert.deepEqual(runStageActivity(events, 'r', [], false).unassigned.traceStepIds, [oldModel, nextModel, tool, pending])
})
