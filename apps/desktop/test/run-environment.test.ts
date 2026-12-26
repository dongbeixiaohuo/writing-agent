import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveDesktopRunEnvironment, resolveWritingWorkspace } from "../src/run-environment.js";

test("reinstall opens the selected Documents workspace without accepting paths or malformed names", (t) => {
  const documents = mkdtempSync(join(tmpdir(), "writing-documents-"));
  t.after(() => rmSync(documents, { recursive: true, force: true }));
  const root = join(documents, "Writing Agent");
  const selector = join(root, "active-workspace.txt");
  assert.equal(resolveWritingWorkspace(documents), join(root, "Workspace"));
  mkdirSync(root);
  for (const name of ["Workspace-1", "Workspace-12", "Workspace"]) {
    writeFileSync(selector, name);
    assert.equal(resolveWritingWorkspace(documents), join(root, name));
  }
  for (const name of ["", "../Workspace", "D:\\other", "Workspace-0", "Workspace-01", "Workspace-1\\..",
    "Workspace-2147483648", "Workspace\nOther", "workspace-2"]) {
    writeFileSync(selector, name);
    assert.throws(() => resolveWritingWorkspace(documents), /DESKTOP_WORKSPACE_SELECTION_INVALID/u);
  }
});

test("desktop run environment keeps production, smoke, and visible UX data isolated", () => {
  const tempPath = "C:\\Temp";

  assert.deepEqual(resolveDesktopRunEnvironment({ tempPath }), {
    mode: "production",
    id: null,
    root: null,
    showWindow: true,
    disableHardwareAcceleration: false,
  });
  assert.deepEqual(resolveDesktopRunEnvironment({ tempPath, smokeId: "smoke-12345678" }), {
    mode: "smoke",
    id: "smoke-12345678",
    root: join(tempPath, "writing-agent-desktop-smoke-smoke-12345678"),
    showWindow: false,
    disableHardwareAcceleration: true,
  });
  assert.deepEqual(resolveDesktopRunEnvironment({ tempPath, testId: "ux-final-20260918" }), {
    mode: "test",
    id: "ux-final-20260918",
    root: join(tempPath, "writing-agent-desktop-test-ux-final-20260918"),
    showWindow: true,
    disableHardwareAcceleration: false,
  });
});

test("desktop run environment rejects path-shaped IDs and conflicting isolation modes", () => {
  assert.throws(
    () => resolveDesktopRunEnvironment({ tempPath: "C:\\Temp", testId: "..\\escape" }),
    /DESKTOP_TEST_ID_INVALID/u,
  );
  assert.throws(
    () => resolveDesktopRunEnvironment({
      tempPath: "C:\\Temp",
      smokeId: "smoke-12345678",
      testId: "ux-final-20260918",
    }),
    /DESKTOP_RUN_MODE_CONFLICT/u,
  );
});
