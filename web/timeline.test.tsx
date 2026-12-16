import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { TimelinePanel } from './TimelinePanel.tsx';
import { api } from './api.ts';
import type { TimelineView } from '../src/shared/timeline.ts';

const window=new Window({url:'http://localhost/'});
Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement,Blob:window.Blob,URL:window.URL,IS_REACT_ACT_ENVIRONMENT:true});
const {createRoot}=await import('react-dom/client');
after(()=>window.happyDOM.close());

const timeline:TimelineView={traceId:'11111111-1111-4111-8111-111111111111',taskId:'11111111-1111-4111-8111-111111111111',truncated:false,
 warning:'Observability only',events:[
  {kind:'message',id:'m1',at:1,traceId:'11111111-1111-4111-8111-111111111111',messageId:'22222222-2222-4222-8222-222222222222',seq:1,
   authorId:'brain',authorName:'Brain',authorRole:'brain',source:'hive',eventType:'assignment',taskAction:'assign',relation:null,bodyBytes:20,bodySha256:'abc',
   references:{evidenceSeqs:[],artifactCount:0,checkCount:0}},
  {kind:'message',id:'m2',at:2,traceId:'11111111-1111-4111-8111-111111111111',messageId:'33333333-3333-4333-8333-333333333333',seq:2,
   authorId:'worker',authorName:'Worker',authorRole:'worker',source:'hive',eventType:'progress',taskAction:null,
   relation:{kind:'inferred',messageId:'22222222-2222-4222-8222-222222222222'},bodyBytes:10,bodySha256:'def',
   references:{evidenceSeqs:[],artifactCount:0,checkCount:0}},
  {kind:'delivery',id:'d1',at:3,traceId:'11111111-1111-4111-8111-111111111111',messageId:'22222222-2222-4222-8222-222222222222',seq:1,
   agentId:'worker',agentName:'Worker',agentRole:'worker',stage:'offered',deliveryId:'44444444-4444-4444-8444-444444444444',attempt:1,wakeReason:'task'},
 ]};

test('timeline UI distinguishes inferred causality and transport wake reason',async t=>{
 t.mock.method(api,'taskTimeline',async()=>({timeline}));
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
 try{
  await act(async()=>root.render(<TimelinePanel taskId={timeline.taskId!}/>));
  const summary=host.querySelector('summary') as HTMLElement; await act(async()=>summary.click());
  assert.match(host.textContent!,/inferred thread parent/);
  assert.match(host.textContent!,/offered → Worker · task/);
  assert.match(host.textContent!,/Observability only/);
 }finally{await act(async()=>root.unmount());host.remove();}
});

test('timeline UI names an authorization request and the decision Human gave, with who and what', async t => {
  const trace = '11111111-1111-4111-8111-111111111111';
  const base = { kind: 'message' as const, traceId: trace, source: 'hive' as const, taskAction: null, relation: null, bodyBytes: 1, bodySha256: 'x',
    references: { evidenceSeqs: [], artifactCount: 0, checkCount: 0 } };
  const view: TimelineView = { traceId: trace, taskId: trace, truncated: false, warning: 'Observability only', events: [
    { ...base, id: 'm1', at: 1, messageId: '22222222-2222-4222-8222-222222222222', seq: 1, authorId: 'worker', authorName: 'Forge', authorRole: 'worker',
      eventType: 'question', authorization: { action: 'merge_pull_request', request: 'Merge pull request 12 into main' } },
    { ...base, id: 'm2', at: 2, messageId: '33333333-3333-4333-8333-333333333333', seq: 2, authorId: 'worker', authorName: 'Forge', authorRole: 'worker',
      eventType: 'question', authorization: { action: 'merge_pull_request', request: 'Merge pull request 12 into main' } },
    { ...base, id: 'm3', at: 3, messageId: '44444444-4444-4444-8444-444444444444', seq: 3, authorId: 'human', authorName: 'Human', authorRole: 'human',
      eventType: 'decision', authorization: { action: 'merge_pull_request', request: 'Merge pull request 12 into main', decision: 'other',
        questionId: '33333333-3333-4333-8333-333333333333', questionSeq: 2, other: 'Yes, after the release tag' } },
    { ...base, id: 'm4', at: 4, messageId: '55555555-5555-4555-8555-555555555555', seq: 4, authorId: 'human', authorName: 'Human', authorRole: 'human',
      eventType: 'decision', authorization: { action: 'merge_pull_request', request: 'Merge pull request 12 into main', decision: 'approved',
        questionId: '22222222-2222-4222-8222-222222222222', questionSeq: 1 } },
  ] };
  t.mock.method(api, 'taskTimeline', async () => ({ timeline: view }));
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<TimelinePanel taskId={trace} />));
    const items = Array.from(host.querySelectorAll('.timeline-list li')).map(item => item.textContent);
    // Two alike requests and their decisions, answered out of order, stay apart by the request's seq.
    assert.match(items[0]!, /Forge · question · authorization requested: merge_pull_request \(request #1\)/);
    assert.match(items[0]!, /Merge pull request 12 into main/);
    assert.match(items[1]!, /Forge · question · authorization requested: merge_pull_request \(request #2\)/);
    assert.match(items[2]!, /Human · decision · authorization answered in words: merge_pull_request \(request #2\)/);
    assert.match(items[2]!, /Human's words: Yes, after the release tag/);
    assert.match(items[3]!, /Human · decision · authorization approved: merge_pull_request \(request #1\)/);
    assert.doesNotMatch(items[3]!, /Human's words/);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test('timeline UI names the brain a request is for, its decision and reason, and a request that escalated to Human', async t => {
  const trace = '11111111-1111-4111-8111-111111111111';
  const base = { kind: 'message' as const, traceId: trace, source: 'hive' as const, taskAction: null, relation: null, bodyBytes: 1, bodySha256: 'x',
    references: { evidenceSeqs: [], artifactCount: 0, checkCount: 0 } };
  const push = { action: 'push_branch' as const, request: 'Push the importer branch' };
  const escalatedAt = new Date(2026, 11, 16, 9, 30).getTime();
  const view: TimelineView = { traceId: trace, taskId: trace, truncated: false, warning: 'Observability only', events: [
    { ...base, id: 'm1', at: 1, messageId: '22222222-2222-4222-8222-222222222222', seq: 1, authorId: 'worker', authorName: 'Forge', authorRole: 'worker',
      eventType: 'question', authorization: { ...push, approver: { name: 'Atlas' } } },
    { ...base, id: 'm2', at: 2, messageId: '33333333-3333-4333-8333-333333333333', seq: 2, authorId: 'brain', authorName: 'Atlas', authorRole: 'brain',
      eventType: 'decision', authorization: { ...push, decision: 'denied', questionId: '22222222-2222-4222-8222-222222222222', questionSeq: 1,
        reason: 'CI is red on the branch' } },
    { ...base, id: 'm3', at: 3, messageId: '44444444-4444-4444-8444-444444444444', seq: 3, authorId: 'worker', authorName: 'Forge', authorRole: 'worker',
      eventType: 'question', authorization: { ...push, approver: { name: 'Atlas', escalated: { at: escalatedAt, reason: 'timeout' } } } },
    { ...base, id: 'm4', at: 4, messageId: '55555555-5555-4555-8555-555555555555', seq: 4, authorId: 'worker', authorName: 'Forge', authorRole: 'worker',
      eventType: 'question', authorization: { action: 'other', request: 'Rerun the CI job', rule: 'Rerun a flaky CI job', approver: { name: 'Atlas' } } },
  ] };
  t.mock.method(api, 'taskTimeline', async () => ({ timeline: view }));
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<TimelinePanel taskId={trace} />));
    const items = Array.from(host.querySelectorAll('.timeline-list li')).map(item => item.textContent);
    assert.match(items[0]!, /Forge · question · authorization requested: push_branch \(request #1\) · for Atlas/);
    assert.doesNotMatch(items[0]!, /escalated/);
    assert.match(items[1]!, /Atlas · decision · authorization denied: push_branch \(request #1\)/);
    assert.match(items[1]!, /Reason: CI is red on the branch/);
    assert.match(items[2]!, /authorization requested: push_branch \(request #3\) · for Atlas/);
    assert.match(items[2]!, new RegExp(`${new Date(escalatedAt).toLocaleTimeString()} · escalated to Human: the brain did not answer in time`));
    assert.doesNotMatch(items[0]!, /custom rule/);
    // A request under a custom rule names that rule.
    assert.match(items[3]!, /Rerun the CI jobUnder the custom rule: Rerun a flaky CI job/);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
