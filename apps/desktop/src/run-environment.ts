import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The installer selects an existing workspace in place, or creates a new sibling.
 * Older installations have no selector. Never interpret its contents as a path. */
export function resolveWritingWorkspace(documents: string): string {
  const root = join(documents, "Writing Agent");
  let name: string;
  try {
    name = readFileSync(join(root, "active-workspace.txt"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return join(root, "Workspace");
    throw error;
  }
  // Keep in sync with waValidateName in build/history.nsh (NSIS signed integers).
  if (name !== "Workspace" &&
      (!/^Workspace-[1-9]\d*$/u.test(name) || Number(name.slice("Workspace-".length)) > 0x7fffffff)) {
    throw new Error("DESKTOP_WORKSPACE_SELECTION_INVALID");
  }
  return join(root, name);
}

export type DesktopRunMode = "production" | "smoke" | "test";

export interface DesktopRunEnvironment {
  readonly mode: DesktopRunMode;
  readonly id: string | null;
  readonly root: string | null;
  readonly showWindow: boolean;
  readonly disableHardwareAcceleration: boolean;
}

export interface DesktopRunEnvironmentInput {
  readonly tempPath: string;
  readonly smokeId?: string | undefined;
  readonly testId?: string | undefined;
}

const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/u;

function parseId(value: string | undefined, code: string): string | null {
  if (value === undefined || value.length === 0) return null;
  if (!SAFE_ID.test(value)) throw new Error(code);
  return value;
}

export function resolveDesktopRunEnvironment(
  input: DesktopRunEnvironmentInput,
): DesktopRunEnvironment {
  const smokeId = parseId(input.smokeId, "DESKTOP_SMOKE_ID_INVALID");
  const testId = parseId(input.testId, "DESKTOP_TEST_ID_INVALID");
  if (smokeId !== null && testId !== null) throw new Error("DESKTOP_RUN_MODE_CONFLICT");
  if (smokeId !== null) {
    return {
      mode: "smoke",
      id: smokeId,
      root: join(input.tempPath, `writing-agent-desktop-smoke-${smokeId}`),
      showWindow: false,
      disableHardwareAcceleration: true,
    };
  }
  if (testId !== null) {
    return {
      mode: "test",
      id: testId,
      root: join(input.tempPath, `writing-agent-desktop-test-${testId}`),
      showWindow: true,
      disableHardwareAcceleration: false,
    };
  }
  return {
    mode: "production",
    id: null,
    root: null,
    showWindow: true,
    disableHardwareAcceleration: false,
  };
}
