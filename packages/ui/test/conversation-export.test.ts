import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDeterministicMockBridge } from '../../client-bridge/src/mock-bridge.ts';
import { factCheckStartErrorMessage, workingCopyErrorMessage, workspaceBackupErrorMessage } from '../src/shell/document-action-messages.ts';

test('export errors explain safe desktop codes even when Electron strips custom Error properties', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wa-export-errors-'));
  try {
    const output = join(directory, 'errors.cjs');
    buildSync({ entryPoints: ['packages/ui/src/shell/ConversationExportCard.tsx'], bundle: true,
      platform: 'node', format: 'cjs', outfile: output, jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
    const { publicationErrorMessage } = createRequire(import.meta.url)(output);
    assert.equal(typeof publicationErrorMessage, 'function');
    assert.match(publicationErrorMessage(new Error('EXPORT_WRITING_ACTIVE')), /当前项目.*处理中/u);
    assert.match(publicationErrorMessage(new Error('FACT_GATE_NOT_PASSED')), /尚未通过事实核查/u);
    assert.match(publicationErrorMessage({ code: 'EXPORT_SELECTION_CHANGED' }), /稿件或项目已变化/u);
    assert.match(publicationErrorMessage(new Error('EXPORT_SAVE_FAILED')), /保存未完成/u);
    for (const error of [new Error('DESKTOP_COMMAND_FAILED'), new Error('private-path D:/private/article.html'), null]) {
      const message = publicationErrorMessage(error);
      assert.match(message, /原因尚未确认/u);
      assert.doesNotMatch(message, /权限|空间|private|article\.html/u);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('work copy and workspace failures explain the save location while recheck failures guide the author to its inputs', () => {
  const bridge = createDeterministicMockBridge({ latencyMs: 0 });
  try {
    const snapshot = bridge.getSnapshot();
    const unwritable = workingCopyErrorMessage(new Error('EXPORT_WRITE_FAILED'), snapshot);
    assert.match(unwritable, /未写出工作备份.*正文 v\d+仍在本机.*写入权限.*点「保存工作备份」/u);
    assert.doesNotMatch(unwritable, /证据|发布标题|EXPORT_WRITE_FAILED/u);
    assert.match(workingCopyErrorMessage({ code: 'WORKING_COPY_INCOMPLETE' }, snapshot), /文件已写出.*尚未确认完整/u);
    const unknown = workingCopyErrorMessage(new Error('private-path D:/private/exports'), snapshot);
    assert.match(unknown, /无法确认工作备份是否写出/u);
    assert.doesNotMatch(unknown, /private-path/u);
    assert.match(factCheckStartErrorMessage(new Error('PUBLICATION_SELECTION_REQUIRED'), snapshot), /核查尚未开始.*正文 v\d+仍在本机.*主对话确认.*发布标题/u);
    assert.match(factCheckStartErrorMessage(new Error('MODEL_CONFIGURATION_REQUIRED'), snapshot), /设置 → 模型.*验证连接/u);
    assert.match(workspaceBackupErrorMessage(new Error('WORKSPACE_BACKUP_WRITE_FAILED')), /会话和稿件版本仍在.*写入权限.*「选择位置并备份」/u);
    assert.match(workspaceBackupErrorMessage(new Error('BACKUP_DESTINATION_EXISTS')), /目标文件已存在.*未写入.*换一个文件名/u);
  } finally { bridge.dispose(); }
});

test('main conversation links to the current manuscript while export settings live in the workbench', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wa-conversation-export-'));
  try {
    const output = join(directory, 'render.cjs');
    buildSync({ stdin: { contents: `
      import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
      import { WritingAgentShell } from './packages/ui/src/shell/WritingAgentShell.tsx';
      import { ConversationExportCard } from './packages/ui/src/shell/ConversationExportCard.tsx';
      import { WritingWorkbenchPanel } from './packages/writing-ui/src/WritingWorkbenchPanel.tsx';
      import { createDeterministicMockBridge } from './packages/client-bridge/src/mock-bridge.ts';
      export function render(status, connection='ready', stopReason=null, view=null, interruption=null, plainCheckpoint=false) {
        const mock=createDeterministicMockBridge(); const original=mock.getSnapshot();
        const snapshot={...original,mode:'application',connection,activeRunId:null,recoverableRuns:[],runRecords:[],
          previewDocument:{...original.previewDocument,status:'ready',body:'# 一篇文章'},
          factCheckWorkspace:{...original.factCheckWorkspace,status},
          deliveryWorkspace:{...original.deliveryWorkspace,bodyVersionId:'body1',gateStatus:status,formalExportEnabled:status==='passed'}};
        if(stopReason) snapshot.recoverableRuns=[{runId:'waiting',sessionId:snapshot.selectedSessionId,status:'waiting_user',stopReason,
          checkpointStage:'outline',nextStage:'draft',inputRequest:{kind:'publication_selection',reason:'选一个标题，确认后继续核查',questions:[],
          candidates:[{title:'功劳不是特权',rationale:'克制的观察',distributionCopy:null}]}}];
        if(stopReason==='MULTIPLE') snapshot.recoverableRuns=[
          {runId:'older-unknown',sessionId:snapshot.selectedSessionId,status:'interrupted',stopReason:'UNKNOWN_EXTERNAL_OUTCOME',checkpointStage:null,nextStage:null},
          {runId:'newer-checkpoint',sessionId:snapshot.selectedSessionId,status:'waiting_user',stopReason:'CO_CREATION_CHECKPOINT',checkpointStage:'outline',nextStage:'draft'},
        ];
        if(stopReason==='MULTIPLE_CHECKPOINTS') snapshot.recoverableRuns=[
          {runId:'older-checkpoint',sessionId:snapshot.selectedSessionId,status:'waiting_user',stopReason:'CO_CREATION_CHECKPOINT',checkpointStage:'research',nextStage:'outline'},
          {runId:'newer-checkpoint',sessionId:snapshot.selectedSessionId,status:'waiting_user',stopReason:'CO_CREATION_CHECKPOINT',checkpointStage:'outline',nextStage:'draft'},
        ];
        if(stopReason==='INPUT_AND_CHECKPOINT') snapshot.recoverableRuns=[
          {runId:'required-input',sessionId:snapshot.selectedSessionId,status:'waiting_user',stopReason:'WRITING_INPUT_REQUIRED',checkpointStage:null,nextStage:'research',inputRequest:{reason:'请补充事实材料',questions:['有哪些可核验事实？']}},
          {runId:'newer-checkpoint',sessionId:snapshot.selectedSessionId,status:'waiting_user',stopReason:'CO_CREATION_CHECKPOINT',checkpointStage:'outline',nextStage:'draft'},
        ];
        if(stopReason==='UNKNOWN_EXTERNAL_OUTCOME') delete snapshot.recoverableRuns[0].inputRequest;
        if(plainCheckpoint) delete snapshot.recoverableRuns[0].inputRequest;
        if(interruption) snapshot.recoverableRuns[0].interruption=interruption;
        const bridge={...mock,getSnapshot:()=>snapshot};
        if(view==='background') snapshot.sessions=[...snapshot.sessions,{id:'other-running',projectId:snapshot.selectedProjectId,title:'另一个对话',relativeTime:'刚刚',status:'running'}];
        if(view==='handoff') snapshot.lastError={code:'CONVERSATION_HANDOFF_FAILED',message:'确认后稿件发生变化，请核对当前版本。'};
        if(connection==='running') { snapshot.activeRunId='live'; snapshot.liveReply=view==='waiting' ? null : {runId:'live',requestId:'request',text:'这是一段正在到达的回复'}; }
        const extensions={extensionIds:[],listLaunchers:()=>[],getPanel:()=>undefined};
        snapshot.timelineBySession={...snapshot.timelineBySession,[snapshot.selectedSessionId]:[
          {id:'read',kind:'tool',label:'读取参考材料',detail:'已完成',state:'success'},
          {id:'guard',kind:'tool',label:'内部检查',detail:'系统已阻止直接写作',state:'failure'},
          {id:'fail',kind:'tool',label:'运行失败',detail:'网络中断，请重试',state:'failure',audience:'conversation'},
          {id:'reply',kind:'message',role:'assistant',stage:'fact_check',activeDurationMs:61000,body:plainCheckpoint?'唯一的提纲正文\\n\\n**这个方向可以吗？确认后我继续写初稿，也可以直接告诉我怎么改。**':'请确认这份提纲',createdAt:'12:00'}]};
        if(plainCheckpoint) snapshot.materialProcessWorkspace={...snapshot.materialProcessWorkspace,outline:{content:'唯一的提纲正文'}};
        if(view==='title-turn') {
          const batch = (id,title) => ({id,kind:'message',role:'assistant',body:'标题候选',createdAt:'14:28',
            publicationBatch:{versionId:id,candidates:[{title,rationale:'标题说明',distributionCopy:null}]}});
          const rows=[batch('old','旧一批标题'),{id:'request',kind:'message',role:'user',body:'重新拟六个标题',createdAt:'14:51'}];
          if(connection!=='running') rows.push(batch('new','新一批标题'));
          snapshot.timelineBySession[snapshot.selectedSessionId]=rows;
          snapshot.recoverableRuns[0].inputRequest.candidateVersionId=connection==='running'?'old':'new';
          snapshot.liveReply=null;
        }
        const exportControls=React.createElement(ConversationExportCard,{bridge,snapshot,onInspect:()=>{},onContentChange:()=>{},hostConfiguration:{savePublicationAs:async()=>({cancelled:true})}});
        const html=renderToStaticMarkup(view && !['waiting','background','handoff','title-turn'].includes(view) ? React.createElement(WritingWorkbenchPanel,{bridge,snapshot,initialView:view,closePanel:()=>{},exportControls}) : React.createElement(WritingAgentShell,{bridge,extensions,
          hostConfiguration:{savePublicationAs:async()=>({cancelled:true})}})); mock.dispose(); return html;
      }
    `, resolveDir: resolve('.'), loader: 'tsx' }, bundle: true, platform: 'node', format: 'cjs', outfile: output,
      jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' }, logLevel: 'silent' });
    const { render } = createRequire(import.meta.url)(output);
    const passed = render('passed');
    const regenerating = render('not_checked','running','WRITING_INPUT_REQUIRED','title-turn');
    assert.match(regenerating, /旧一批标题[\s\S]*重新拟六个标题[\s\S]*data-conversation-working/u);
    assert.doesNotMatch(regenerating, /aria-label="待选标题"/u);
    const regenerated = render('not_checked','ready','WRITING_INPUT_REQUIRED','title-turn');
    assert.match(regenerated, /旧一批标题[\s\S]*重新拟六个标题[\s\S]*新一批标题[\s\S]*aria-label="待选标题"/u);
    assert.equal(regenerated.match(/aria-label="待选标题"/gu)?.length, 1);
    assert.match(render('not_checked','ready',null,'background'), /查看运行进度/);
    assert.match(render('not_checked','ready',null,'handoff'), /确认后稿件发生变化，请核对当前版本/);
    assert.match(passed, />查看当前稿件</u);
    assert.match(passed, /已通过核查/u);
    assert.doesNotMatch(passed, /aria-label="文章导出"|导出文件格式|读取参考材料|系统已阻止直接写作/u);
    assert.match(passed, /网络中断，请重试/u);
    assert.match(passed, /请确认这份提纲/u);
    assert.match(passed, /处理用时 61 秒/u);
    assert.match(passed, /核查员查有据/u);
    const streaming = render('not_checked', 'running');
    assert.match(streaming, /这是一段正在到达的回复/u);
    assert.match(streaming, /正在生成.*尚未保存/u);
    assert.match(render('not_checked', 'running', null, 'waiting'), /role="status">写作助手汤大姆在看你的消息/u);
    assert.match(render('not_checked', 'running', null, 'waiting'), /data-conversation-message="status"/u);
    assert.match(render('passed', 'ready', null, 'delivery'), /aria-label="文章导出"/u);
    assert.match(render('passed', 'ready', null, 'read'), /<h1>一篇文章<\/h1>/u);
    for (const status of ['blocked', 'stale', 'error', 'not_checked', 'checking']) {
      const html = render(status);
      assert.doesNotMatch(html, /已通过核查/u);
      assert.match(html, />查看当前稿件</u);
      assert.match(render(status, 'ready', null, 'delivery'), /<button[^>]*disabled=""[^>]*>导出文章<\/button>/u);
    }
    assert.match(render('passed', 'offline', null, 'delivery'), /<button[^>]*disabled=""[^>]*>导出文章<\/button>/u);
    for (const reason of ['WRITING_INPUT_REQUIRED', 'CO_CREATION_CHECKPOINT']) {
      const html = render('not_checked', 'ready', reason);
      assert.match(html, /功劳不是特权/u);
      assert.doesNotMatch(html, /<textarea|>发送意见<|>补充并继续</u);
      assert.equal((html.match(/aria-label="写作指令"/gu) ?? []).length, 1);
      assert.match(html, /下方.*主对话/u);
      assert.match(html, /data-conversation-recovery="true"/u);
    }
    assert.match(render('not_checked', 'ready', 'UNKNOWN_EXTERNAL_OUTCOME'), /确认重试并继续/u);
    const multiple = render('not_checked', 'ready', 'MULTIPLE');
    assert.match(multiple, /还无法确认上次操作是否完成/u);
    assert.match(multiple, />认可当前阶段，交给内容主笔</u);
    assert.equal((multiple.match(/>结束本轮</gu) ?? []).length, 2);
    assert.equal((render('not_checked', 'ready', 'MULTIPLE_CHECKPOINTS').match(/>认可当前阶段，交给内容主笔</gu) ?? []).length, 1);
    assert.equal((render('not_checked', 'ready', 'INPUT_AND_CHECKPOINT').match(/>认可当前阶段，交给内容主笔</gu) ?? []).length, 0);
    const checkpoint = render('not_checked', 'ready', 'CO_CREATION_CHECKPOINT', null, null, true);
    assert.equal((checkpoint.match(/唯一的提纲正文/gu) ?? []).length, 1);
    assert.match(checkpoint, /这个方向可以吗？确认后我继续写初稿/);
    assert.doesNotMatch(checkpoint, /aria-label="共创决策"|本阶段成果|已自动展开|打开稿件与过程/);
    assert.equal((checkpoint.match(/aria-label="写作指令"/gu) ?? []).length, 1);
    assert.match(checkpoint, />认可当前阶段，交给内容主笔</);
    assert.match(checkpoint, />结束本轮</);
    const runningCheckpoint = render('not_checked', 'running', 'CO_CREATION_CHECKPOINT', null, null, true);
    assert.match(runningCheckpoint, /<button[^>]*disabled=""[^>]*>认可当前阶段，交给内容主笔<\/button>/u);
    const staleCheckpoint = render('stale', 'ready', 'CO_CREATION_CHECKPOINT', null, null, true);
    assert.match(staleCheckpoint, /这个方向可以吗/);
    assert.doesNotMatch(staleCheckpoint, /当前稿件的核查结果已失效/);
    assert.match(render('stale'), /当前稿件的核查结果已失效/);
    const timeout = render('not_checked', 'ready', 'UNKNOWN_EXTERNAL_OUTCOME', null,
      {source:'model',cause:'timeout',replyAccepted:true,actorLabel:'编辑审校',timeoutPhase:'stream_idle',timeoutMs:90000});
    assert.match(timeout, /已收到你的回复/u);
    assert.match(timeout, /src="\/agent-avatars\/editor\.png" width="36" height="36"/u);
    assert.match(timeout, /模型回复到一半停了/u);
    assert.match(timeout, /已保存的稿件仍可在「稿件与版本」查看/u);
    assert.match(timeout, /重试会再请求一次模型，服务商可能另行计费/u);
    assert.match(timeout, />重试这一步</u);
    assert.match(timeout, /data-conversation-recovery="true"/u);
    assert.doesNotMatch(timeout, /避免重复写入|aria-label="本阶段成果"|外部请求的结果未知/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
