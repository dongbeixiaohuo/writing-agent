const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain } = require('electron');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const id = process.env.WRITING_AGENT_DESKTOP_TEST;
if (!/^update-[a-f0-9]{32}$/.test(id ?? '')) throw new Error('Isolated desktop update ID required');
const directory = join(app.getPath('temp'), `writing-agent-desktop-test-${id}`);
const { DesktopUpdate, UPDATE_INTERVAL_MS } = require(join(directory, 'update.cjs'));
const launch = process.env.WA_UPDATE_TEST_LAUNCH;
const draft = '更新之前还没发出的新主题';
const stateChannel = 'writing-agent:desktop-update-state';
let now = 0;
let published = false;
let busy = true;
let allowedWillQuit = false;
let installRequests = 0;
let downloads = 0;
let checks = 0;
let window;
const version = '1.0.0-rc.9999';
const asset = name => ({ name, state: 'uploaded', size: 16 });
const releaseSummary = '读者试读显示三人的原话。';
const fakeRelease = { tag_name: `desktop-v${version}`, draft: false, published_at: '2026-11-26',
  body: `- **读者试读**｜${releaseSummary}\n- [外部链接](https://example.com/)\n- ![图示](https://example.com/image.png)`, assets: [
  asset(`Writing-Agent-Setup-${version}-x64.exe`), asset('SHA256SUMS.txt'), asset('latest.yml'),
] };

const update = new DesktopUpdate({
  version: '1.0.0-rc.116', canInstallInApp: true, now: () => now,
  async listReleases() { checks++; return published ? [fakeRelease] : []; },
  async download(_release, progress) { downloads++; progress(37); await wait(300); return 'verified-fixture'; },
  safeToRestart: () => !busy,
  async install(path) {
    assert.equal(path, 'verified-fixture');
    allowedWillQuit = true;
    window.webContents.session.flushStorageData();
    writeFileSync(join(directory, 'installed.json'), JSON.stringify({ downloads, checks, installRequests }));
    app.quit();
  },
  openRelease: async () => assert.fail('should handle fixture update in app'),
  publish: state => window.webContents.send(stateChannel, state),
  logFailure: (_operation, error) => assert.fail(String(error)),
});

const original = ipcMain.handle.bind(ipcMain);
function patchSnapshot(value) {
  if (value?.workspaceId && value.settings) value.settings.credentialReference = 'test-no-network';
  return value;
}
ipcMain.handle = (channel, handler) => original(channel, async (event, action) => {
  if (channel === 'writing-agent:desktop-update' && launch === 'upgrade') {
    if (action === 'install') installRequests++;
    return update.request(action);
  }
  const response = await handler(event, action);
  patchSnapshot(response?.snapshot);
  patchSnapshot(response?.result);
  return response;
});
app.disableHardwareAcceleration();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label) {
  for (let i = 0; i < 150; i++) { if (await fn()) return; await wait(50); }
  throw Error(`Timed out waiting for ${label}`);
}

app.once('browser-window-created', (_event, browserWindow) => {
  window = browserWindow;
  // Cover the narrow layout used on Windows runners as well as local desktops.
  window.setSize(1000, 720);
  const send = window.webContents.send.bind(window.webContents);
  window.webContents.send = (channel, ...args) => send(channel, ...args.map(patchSnapshot));
  window.webContents.once('did-finish-load', async () => {
    const js = code => window.webContents.executeJavaScript(code);
    const bodyIncludes = text => js(`document.body.innerText.includes(${JSON.stringify(text)})`);
    const updateButton = label => `button[aria-label="${label}"][aria-haspopup="dialog"]`;
    const updateDialog = '[role="dialog"][aria-label="软件更新"]';
    const exists = selector => js(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    const clickSelector = selector => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const click = text => js(`(() => {
      const button = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === ${JSON.stringify(text)});
      if (!button) throw new Error('Button missing'); button.click();
    })()`);
    const composer = '[aria-label="写作指令"]';
    const type = text => js(`(() => {
      const input = document.querySelector(${JSON.stringify(composer)});
      input.focus(); input.textContent = ${JSON.stringify(text)};
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    })()`);
    try {
      // Select the same real, pre-seeded conversation on both launches.
      await until(() => js(`(() => {
        if (document.querySelector('[aria-label="夜跑随想"]')) return true;
        document.querySelector('[aria-label="展开侧边栏"]')?.click();
        return false;
      })()`), 'saved project in sidebar');
      await js(`document.querySelector('[aria-label="夜跑随想"]').click()`);
      await until(() => js(`document.querySelector(${JSON.stringify(composer)})?.isContentEditable`), 'composer');
      if (launch === 'reopen') {
        assert.equal(await js(`document.querySelector(${JSON.stringify(composer)}).textContent`), draft);
        writeFileSync(join(directory, 'reopened.json'), JSON.stringify({ project: '夜跑随想', draftRestored: true }));
        app.quit();
        return;
      }

      await until(() => exists(updateButton('检查更新')), 'manual update entry');
      await clickSelector(updateButton('检查更新'));
      await until(() => bodyIncludes('当前已是最新版本。'), 'manual check on current app');
      await clickSelector('button[aria-label="关闭更新说明"]');
      assert.equal(await bodyIncludes('发现新版本'), false);
      published = true;
      now += UPDATE_INTERVAL_MS;
      await update.check();
      await until(() => exists(updateButton('有更新')), 'proactive update on already open window');
      assert.equal(await exists(updateDialog), false);
      await clickSelector(updateButton('有更新'));
      await until(() => bodyIncludes('发现新版本 RC9999'), 'new version in the update panel');
      assert.ok(await bodyIncludes('当前 RC116 → RC9999'));
      assert.ok(await bodyIncludes(releaseSummary));
      assert.equal(await exists(`${updateDialog} a, ${updateDialog} img`), false);
      assert.ok(await js(`(() => {
        const dialog = document.querySelector(${JSON.stringify(updateDialog)});
        const rect = dialog.getBoundingClientRect();
        return dialog.contains(document.elementFromPoint(rect.right - 16, rect.top + 16));
      })()`), 'update panel is visible beyond the sidebar edge');
      await click('稍后');
      await until(async () => !await exists(updateDialog), 'dismissed panel');
      now += UPDATE_INTERVAL_MS;
      await update.check();
      assert.ok(await exists(updateButton('有更新')));
      assert.equal(await bodyIncludes('发现新版本'), false);
      await click('设置');
      await click('关于');
      await until(() => bodyIncludes(releaseSummary), 'same update still available in About');
      await js(`(() => {
        window.savedSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = () => { throw new Error('fixture quota failure'); };
      })()`);
      // Type on the real UI before launching the download, with simulated localStorage failure.
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));`);
      await until(async () => !await bodyIncludes('发现新版本'), 'closed About');
      await type(draft + '（暂存失败）');
      await until(() => bodyIncludes('草稿保存失败'), 'draft remains in failed local save state');
      await click('设置');
      await click('关于');
      await click('立即更新');
      await until(() => js(`document.querySelector('progress[aria-label="更新下载进度"]')?.value === 37`), 'download progress');
      await until(() => bodyIncludes('已下载'), 'verified update waits to install');
      await wait(250);
      assert.equal(installRequests, 0, 'an in-memory draft blocks even the install request');
      await js(`Storage.prototype.setItem = window.savedSetItem; document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));`);
      await type(draft);
      await until(() => installRequests > 0, 'retry after draft persisted');
      assert.equal(allowedWillQuit, false, 'busy writer blocks installer after draft is saved');
      busy = false;
      // The next readiness check will grant installation without a second button click.
    } catch (error) {
      const visibleText = await js('document.body.innerText.slice(-1400)').catch(() => 'renderer text unavailable');
      writeFileSync(join(directory, 'failure.txt'), `${error.stack ?? error}\n${visibleText}`);
      app.exit(1);
    }
  });
});
require(join(process.env.WA_UPDATE_TEST_STAGE, 'main.cjs'));
