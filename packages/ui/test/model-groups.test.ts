import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_MODEL_GROUPS } from '../../client-bridge/src/model-groups.ts';

test('three simple group selectors show advice and only verified choices, retaining invalid selections visibly', () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-model-groups-ui-'));
  try {
    const output = join(root, 'render.cjs');
    buildSync({ stdin: { resolveDir: resolve('.'), sourcefile: 'model-groups-render.tsx', contents: `
      import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
      import { ModelGroupSettings, NextPromptModelSettings } from './packages/ui/src/shell/ModelGroupSettings.tsx';
      export const prediction = status => renderToStaticMarkup(React.createElement(NextPromptModelSettings, { status, busy:false, onChange:()=>{} }));
      export const render = status => renderToStaticMarkup(React.createElement(ModelGroupSettings, { status, busy:false, onChange:()=>{} }));
      export const choose = (status, value) => {
        let changed;
        const tree = ModelGroupSettings({status,busy:false,onChange:groups=>{changed=groups}});
        const visit = node => {
          if (!node || typeof node!=='object') return;
          if (node.type==='select' && node.props['aria-label']==='进阶模型') node.props.onChange({target:{value}});
          React.Children.forEach(node.props?.children, visit);
        };
        visit(tree); return changed;
      };
    ` }, outfile: output, bundle:true, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'text'} });
    const api = createRequire(import.meta.url)(output);
    const status = { model:null, modelGroups: DEFAULT_MODEL_GROUPS, profiles:[
      { profileId:'p', displayName:'测试供应商', model:'tested-model', models:['tested-model','untested-model'], tools:'supported', credentialChecked:false,
        verifiedModels:{'tested-model':'2026-11-06T00:00:00Z'} },
    ] };
    const html = api.render(status);
    assert.equal((html.match(/<select/g) ?? []).length, 3);
    for (const text of ['进阶','均衡','轻量','汤大姆','托尼老师','包打听','三档都用','测试供应商 / tested-model']) assert.ok(html.includes(text), text);
    assert.equal((html.match(/<li><strong>[^<]+<\/strong>（[^<]+）<\/li>/gu) ?? []).length, 13);
    assert.match(html, /汤大姆<\/strong>（写作助手，聊选题、理需求）/u);
    assert.doesNotMatch(html, /跟随默认|设为默认/u);
    assert.ok(!html.includes('untested-model'));
    assert.deepEqual(api.choose(status, JSON.stringify(['p','tested-model'])), { ...DEFAULT_MODEL_GROUPS, writing:{profileId:'p',model:'tested-model'} });
    assert.equal(api.choose(status, ''), undefined);
    const invalid = api.render({...status, modelGroups:{...DEFAULT_MODEL_GROUPS, writing:{profileId:'p', model:'untested-model'}}});
    assert.match(invalid, /untested-model · 不可用，请重新验证或选择/);
    const missingKey = api.render({...status, profiles:status.profiles.map(p=>({...p,credentialChecked:true,configured:false}))});
    assert.ok(!missingKey.includes('测试供应商 / tested-model'));
    const planning = { profileId:'p', model:'tested-model' };
    const following = api.prediction({ ...status, modelGroups: { ...DEFAULT_MODEL_GROUPS, planning } });
    assert.match(following, /4096 Token.*60 秒.*被截断.*重试 1 次.*计费/);
    assert.doesNotMatch(following, /最多额外调用一次/);
    assert.match(following, /role="switch"[^>]+checked=""/);
    assert.match(following, /selected="">跟随均衡模型 · 测试供应商 \/ tested-model/);
    assert.doesNotMatch(following, /untested-model/);
    const custom = api.prediction({ ...status, nextPrompt: { enabled:false, selection:planning } });
    assert.match(custom, /已关闭/);
    assert.match(custom, /selected="">测试供应商 \/ tested-model/);
    const removed = api.prediction({ ...status, profiles:[], nextPrompt: { enabled:true, selection:planning } });
    assert.match(removed, /tested-model · 不可用，请重新验证或选择/);
  } finally { rmSync(root, {recursive:true,force:true}); }
});
