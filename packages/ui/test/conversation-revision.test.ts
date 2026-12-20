import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDeterministicMockBridge } from '../../client-bridge/src/mock-bridge.ts';
import { acceptedRevisionMessage, keptBodyMessage, revisionErrorMessage } from '../src/shell/document-action-messages.ts';

it('shows model-generated paragraph changes and acceptance in the main conversation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wa-revision-card-'));
  try {
    const output = join(directory, 'render.cjs');
    buildSync({ stdin: { contents: `
      import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
      import { ConversationRevisionCard } from './packages/ui/src/shell/ConversationRevisionCard.tsx';
      export function render(body='b1') { return renderToStaticMarkup(React.createElement(ConversationRevisionCard, {
        bridge:{}, onContentChange:()=>{}, snapshot:{ mode:'application', connection:'ready', activeRunId:null,
          revisionWorkspace:{bodyVersionId:body,versions:[{id:'b1',ordinal:1},{id:'new-body',ordinal:2}],proposals:[{id:'proposal',status:'proposed',baseBodyVersionId:'b1',instruction:'缩短第二段',
            diff:[{type:'replace',targetBlockId:'paragraph',before:'原段落',after:'新段落'}]}]} }
      })); }
    `, resolveDir: resolve('.'), loader: 'tsx' }, bundle: true, platform: 'node', format: 'cjs', outfile: output,
      jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
    const { render } = createRequire(import.meta.url)(output);
    const html = render();
    assert.match(html, /原段落/u); assert.match(html, /新段落/u);
    assert.match(html, /接受这次修改/u); assert.match(html, /保留原稿/u);
    assert.doesNotMatch(html, /<details/u);
    assert.match(render('new-body'), /<details[^>]*><summary>查看旧版修改建议（已过期）/u);
    assert.doesNotMatch(render('new-body'), /<details[^>]*open|尚未应用/u);
    assert.match(render('new-body'), /稿件已变化/u);
    assert.match(render('new-body'), /正文 v1.*正文 v2/u);
    assert.match(render('new-body'), /<button[^>]*disabled=""[^>]*>接受这次修改/u);
    assert.doesNotMatch(render('new-body'), /<button[^>]*disabled=""[^>]*>保留原稿/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('distinguishes a new version, an unchanged body, and a keep decision that failed to save', () => {
  const bridge = createDeterministicMockBridge({ latencyMs: 0 });
  try {
    const snapshot = bridge.getSnapshot();
    const version = snapshot.revisionWorkspace.versions.find(version => version.current)!;
    const locked = snapshot.revisionWorkspace.blocks.find(block => block.locked)!;
    const created = acceptedRevisionMessage(snapshot, { status: 'created', versionId: version.id });
    const unchanged = acceptedRevisionMessage(snapshot, { status: 'no_change', versionId: version.id });
    assert.match(created, new RegExp(`已保存为正文 v${version.ordinal}.*重新核查`, 'u'));
    assert.match(unchanged, new RegExp(`建议与原稿相同.*正文 v${version.ordinal}`, 'u'));
    assert.doesNotMatch(unchanged, /新版本|重新核查/u);
    assert.match(keptBodyMessage(snapshot), /已记录你的选择.*原稿|已记录你的选择.*正文 v/u);
    const rejected = revisionErrorMessage({ code: 'STORAGE_WRITE_FAILED' }, 'keep', snapshot);
    assert.match(rejected, /未能记录「保留原稿」的选择.*保留了正文 v\d+.*再点「保留原稿」/u);
    assert.doesNotMatch(rejected, /应用|STORAGE_WRITE_FAILED/u);
    const lockError = revisionErrorMessage({ code: 'LOCK_CONFLICT', blockId: locked.id }, 'accept', snapshot);
    assert.match(lockError, /已锁定.*未被覆盖.*稿件与差异.*解锁.*重新生成修改建议/u);
    assert.doesNotMatch(lockError, /LOCK_CONFLICT/u);
  } finally { bridge.dispose(); }
});
