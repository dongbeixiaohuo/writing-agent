"""Run after npm run build:desktop, with a development Electron executable as argv[1]."""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

PREDICTOR = "猜猜作者下一句会怎么说，优先看故事里的细节。"
SUGGESTION = "先写末班车上的人。" + "再写沿途的街景。" * 28 + "议论留到最后。"


class ModelProbe(BaseHTTPRequestHandler):
    """Record the actual chat/completions messages for both purposes of one turn."""

    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.prompts.append("\n".join(m["content"] for m in payload["messages"] if m["role"] == "system"))
        reply = "你想从哪一段通勤经历写起？"
        if PREDICTOR in self.server.prompts[-1]:
            assert not payload.get("tools")
            assert payload["max_tokens"] == 4096
            if self.server.prompts.count(PREDICTOR) == 1:
                delta, finish = {"content": '{"suggestion":"incomplete'}, "length"
            else:
                delta, finish = {"content": json.dumps({"suggestion": SUGGESTION})}, "stop"
        elif payload.get("tool_choice") == "required":
            arguments = {"reply": reply, "summary": "通勤观察", "questions": []}
            delta = {"tool_calls": [{"index": 0, "id": "call_save", "type": "function",
                                     "function": {"name": "respond_writing_intake", "arguments": json.dumps(arguments)}}]}
            finish = "tool_calls"
        else:
            delta, finish = {"content": reply}, "stop"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for change, reason in [(delta, None), ({}, finish)]:
            chunk = {"id": "prompt-set-test", "object": "chat.completion.chunk", "model": "probe",
                     "choices": [{"index": 0, "delta": change, "finish_reason": reason}]}
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *args):
        pass

    def handle(self):
        # Chromium can abandon unused preconnected loopback sockets during teardown.
        try:
            super().handle()
        except ConnectionResetError:
            pass


def exercise_writer(dialog, roster, reopen):
    writer = roster.get_by_role("button", name="主笔周一稿", exact=True)
    writer.click()
    expect(dialog.locator("textarea:visible")).to_have_count(2)
    expect(dialog.locator("textarea")).to_have_count(16)
    draft = dialog.get_by_label("写初稿", exact=True)
    revision = dialog.get_by_label("集中修订", exact=True)
    other = dialog.get_by_text("其他用途", exact=False)
    layout = dialog.get_by_label("分节位置修复", exact=True)
    expect(draft).to_be_editable()
    expect(revision).to_be_editable()
    expect(draft).to_have_accessible_description(re.compile("提纲已排好阅读路线"))
    expect(revision).to_have_accessible_description(re.compile("有需逐条处理的意见"))
    assert "按作者确认的问题" in draft.input_value()
    assert "## 跨段修订" in revision.input_value()
    expect(layout).to_be_hidden()
    dialog.get_by_role("button", name="新建一套").click()
    dialog.get_by_label("组名", exact=True).fill("专栏主笔")
    dialog.get_by_role("button", name="创建", exact=True).click()
    draft.fill("专栏主笔：从具体动作写起。")
    other.click()
    expect(layout).to_be_editable()
    expect(layout).to_have_accessible_description(re.compile("找每节的起点"))
    expect(dialog.get_by_label("风格试写", exact=True)).to_have_accessible_description(re.compile("下次调用时读取当前默认组"))
    layout.fill("沿用作者确认的顺序标出分节。")
    other.click()
    expect(dialog.locator("textarea:visible")).to_have_count(2)
    dialog.get_by_role("button", name="保存", exact=True).click()
    expect(dialog.get_by_role("status")).to_contain_text("已保存")
    dialog.get_by_role("button", name="设为默认", exact=True).click()
    reopen()
    writer.click()
    expect(dialog.locator("textarea:visible")).to_have_count(2)
    expect(draft).to_have_value("专栏主笔：从具体动作写起。")
    expect(dialog.get_by_role("button", name=re.compile("专栏主笔.*默认"))).to_have_attribute("aria-pressed", "true")
    other.click()
    expect(layout).to_have_value("沿用作者确认的顺序标出分节。")
    dialog.get_by_role("button", name="常用方案", exact=True).click()
    expect(draft).not_to_have_value("专栏主笔：从具体动作写起。")
    expect(dialog.get_by_text("把这套设为默认后，之后新建的项目", exact=False)).to_be_visible()


def exercise(page, prompts):
    dialog = page.get_by_role("dialog", name="角色提示词")
    open_library = page.get_by_role("button", name="角色提示词", exact=True)
    close_library = dialog.get_by_role("button", name="关闭角色提示词")
    clarification = dialog.get_by_label("对话式需求澄清", exact=True)
    receipt = dialog.get_by_label("需求回复保存", exact=True)

    def reopen():
        close_library.click()
        open_library.click()
        expect(clarification).to_be_editable()

    open_library.click()
    expect(dialog.locator("textarea")).to_have_count(4)
    dialog.get_by_role("button", name="专项角色").click()
    roster = dialog.get_by_role("navigation", name="角色列表")
    roles = roster.locator("button[aria-current]").evaluate_all("buttons => buttons.map(b => b.getAttribute('aria-label'))")
    assert len(roles) >= 23 and {"读者三人组", "应用工具", "指令预测全知之眼"}.issubset(roles)
    usage_count = 0
    for role in roles:
        role_button = roster.get_by_role("button", name=role, exact=True)
        if not role_button.count():
            roster.get_by_role("button", name="专项角色").click()
        role_button.click()
        expect(role_button).to_have_attribute("aria-current", "true")
        expect(dialog.locator("textarea").first).to_be_editable()
        assert all(field.input_value().strip() for field in dialog.locator("textarea").all())
        assert dialog.locator("textarea").evaluate_all("""fields => fields.every(field => {
          const description = document.getElementById(field.getAttribute('aria-describedby'))
          return description?.textContent.includes('什么时候用')
        })"""), f"Missing use explanation for {role}"
        usage_count += dialog.locator("textarea").count()
    assert usage_count == 66, usage_count

    roster.get_by_role("button", name="指令预测全知之眼", exact=True).click()
    prediction = dialog.get_by_label("下一步指令预测", exact=True)
    expect(prediction).to_be_editable()
    assert "240 个字符" in prediction.input_value()
    assert "只有建议和点击按钮做的是同一件事" in prediction.input_value()
    dialog.get_by_role("button", name="新建一套").click()
    dialog.get_by_label("组名", exact=True).fill("侧重故事")
    dialog.get_by_role("button", name="创建", exact=True).click()
    prediction.fill(PREDICTOR)
    expect(dialog.get_by_role("status")).to_contain_text("已自动保存", timeout=10000)
    dialog.get_by_role("button", name="设为默认", exact=True).click()
    reopen()
    roster.get_by_role("button", name="指令预测全知之眼", exact=True).click()
    expect(prediction).to_have_value(PREDICTOR)
    expect(dialog.locator("button[aria-pressed]").filter(has_text="侧重故事")).to_have_count(1)

    exercise_writer(dialog, roster, reopen)

    roster.get_by_role("button", name="读者三人组", exact=True).click()
    expect(dialog.locator("textarea")).to_have_count(3)
    expect(dialog.get_by_text("下次试读或重测", exact=False)).to_be_visible()
    expect(dialog.get_by_label("读者 A提示词", exact=True)).to_have_accessible_description(re.compile("第一位读者"))
    dialog.locator("textarea").first.fill("读者甲只说自己的感受。")
    dialog.get_by_role("button", name="保存", exact=True).click()
    expect(dialog.get_by_role("status")).to_contain_text(re.compile("已(自动)?保存"))
    reopen()
    roster.get_by_role("button", name="读者三人组", exact=True).click()
    expect(dialog.locator("textarea").first).to_have_value("读者甲只说自己的感受。")
    reopen()
    clarification.fill("默认组：先问写作场景。")
    dialog.get_by_role("button", name="保存", exact=True).click()
    expect(dialog.get_by_role("status")).to_contain_text("已保存")
    reopen()
    expect(clarification).to_have_value("默认组：先问写作场景。")

    dialog.get_by_role("button", name="新建一套").click()
    dialog.get_by_label("组名", exact=True).fill("访谈采写")
    dialog.get_by_role("button", name="创建", exact=True).click()
    expect(clarification).to_have_value("默认组：先问写作场景。")
    interview = "访谈组：请作者说说最近的一次通勤经历。"
    save_reply = "访谈组：保存作者刚才说的那一段。"
    clarification.fill(interview)
    receipt.fill(save_reply)
    # Observe the automatic receipt before navigating, so a flush on close can't mask a broken timer.
    expect(dialog.get_by_role("status")).to_contain_text("已自动保存", timeout=9000)
    dialog.get_by_role("button", name="设为默认", exact=True).click()
    reopen()
    expect(clarification).to_have_value(interview)
    expect(receipt).to_have_value(save_reply)
    expect(dialog.locator("button[aria-pressed]").filter(has_text="访谈采写")).to_have_count(1)
    expect(dialog.get_by_role("button", name=re.compile("访谈采写.*默认"))).to_have_attribute("aria-pressed", "true")

    close_library.click()
    page.get_by_role("textbox", name="写作指令").fill("我想写一篇通勤观察")
    page.get_by_role("button", name="发送", exact=True).click()
    expect(page.get_by_text("你想从哪一段通勤经历写起？", exact=True).first).to_be_visible(timeout=15000)
    expect(page.get_by_role("button", name="停止生成")).to_have_count(0, timeout=15000)
    hint = page.locator("#next-prompt-hint span").first
    assert len(SUGGESTION) == 240
    expect(hint).to_have_text(SUGGESTION, timeout=10000)
    assert prompts[2:] == [PREDICTOR, PREDICTOR], "Only the truncated prediction should retry, using the selected prompt"
    composer = page.get_by_role("textbox", name="写作指令")
    composer.press("Tab")
    expect(composer).to_have_text(SUGGESTION)
    expect(hint).not_to_be_visible()
    composer.fill("")
    page.get_by_role("button", name=re.compile("^运行记录")).click()
    predictions = page.locator(".run-predictions")
    expect(predictions.locator("summary")).to_contain_text("已生成建议")
    predictions.locator("summary").click()
    expect(predictions.locator("article")).to_have_count(1)
    expect(predictions).to_contain_text("首次截断，已精简上下文重试 1 次")
    expect(predictions).not_to_contain_text(SUGGESTION)
    page.get_by_role("button", name="对话", exact=True).click()
    expect(hint).not_to_be_visible()
    assert len(prompts) == 4, "Accepting a suggestion or inspecting the record must not send another message"
    for sent, required, excluded in [(prompts[0], interview, save_reply), (prompts[1], save_reply, interview)]:
        assert required in sent and excluded not in sent and "默认组：先问写作场景。" not in sent
    open_library.click()
    history = dialog.get_by_role("region", name="本会话实际使用")
    history.get_by_role("button", name="查看本会话实际使用").click()
    record = history.locator("summary").filter(has_text="需求回复保存")
    expect(record).to_be_visible()
    expect(record).to_contain_text("访谈采写")
    record.click()
    expect(history.locator("pre:visible")).to_contain_text(save_reply)
    roster.get_by_role("button", name="读者三人组").click()
    expect(history.locator("pre")).to_have_count(0)
    history.get_by_role("button", name="查看本会话实际使用").click()
    expect(history.get_by_text("本会话暂无该角色的可查使用记录。")).to_be_visible()
    close_library.click()
    page.get_by_label("读者三人组", exact=True).select_option("__manage__")
    expect(dialog.locator("textarea")).to_have_count(3)
    expect(dialog.locator("textarea").first).to_have_value("读者甲只说自己的感受。")
    close_library.click()
    print(f"{len(roles)} roles, {usage_count} use descriptions, writer disclosure, manual and automatic readback, selected prompts on the wire, and role usage history: passed.")


def run(electron, root, server):
    profile = {"profileId": "offline", "model": "probe"}
    config = {"schemaVersion": 3, "activeProfileId": "offline", "modelRouting": "groups",
              "modelGroups": {g: profile for g in ("planning", "writing", "review")},
              "profiles": [{"id": "offline", "displayName": "离线验收", "models": ["probe"],
                            "verifiedAt": "2026-01-01T00:00:00Z",
                            "config": {"schemaVersion": 2, "kind": "openai_compatible", "providerId": "offline",
                                       "baseURL": f"http://127.0.0.1:{server.server_port}/v1", "allowInsecureHttp": True, "model": "probe",
                                       "credentialRef": "env:WA_PROMPT_TEST_KEY", "tools": "supported", "usage": "unknown"}}]}
    (root / "user-data").mkdir()
    (root / "user-data/provider.json").write_text(json.dumps(config), encoding="utf-8")
    main = Path("apps/desktop/dist/package/main.cjs").resolve(strict=True)
    bootstrap = root / "test-main.cjs"
    bootstrap.write_text("const {app, BrowserWindow} = require('electron'); app.disableHardwareAcceleration();\n"
                         "BrowserWindow.prototype.show = function () {};\n"
                         "app.on('browser-window-created', (_, win) => win.webContents.setBackgroundThrottling(false));\nrequire(" +
                         json.dumps(str(main)) + ");", encoding="utf-8")
    env = dict(os.environ, WRITING_AGENT_DESKTOP_TEST=root.name.removeprefix("writing-agent-desktop-test-"),
               WA_PROMPT_TEST_KEY="local-test-only", NO_PROXY="127.0.0.1,localhost")
    for key in ("ELECTRON_RUN_AS_NODE", "WRITING_AGENT_DESKTOP_SMOKE"):
        env.pop(key, None)
    args = [electron, str(bootstrap), "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
            "--disable-background-timer-throttling", "--disable-renderer-backgrounding"]
    process = subprocess.Popen(args, env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        endpoint = root / "user-data/DevToolsActivePort"
        deadline = time.monotonic() + 20
        while process.poll() is None and time.monotonic() < deadline:
            if endpoint.is_file():
                parts = endpoint.read_text(encoding="ascii").splitlines()
                if len(parts) == 2:
                    websocket = f"ws://127.0.0.1:{int(parts[0])}{parts[1]}"
                    break
            time.sleep(.1)
        else:
            raise RuntimeError(f"The isolated desktop app did not open (exit={process.poll()})")
        with sync_playwright() as playwright:
            browser = playwright.chromium.connect_over_cdp(websocket)
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.wait_for_event("page")
            exercise(page, server.prompts)
            browser.close()
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=10)


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), ModelProbe) as server:
        server.prompts = []
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory(prefix="writing-agent-desktop-test-") as directory:
                run(sys.argv[1], Path(directory), server)
        finally:
            server.shutdown()
