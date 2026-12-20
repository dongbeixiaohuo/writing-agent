import { contextBridge, ipcRenderer } from "electron";
import type { DesktopUpdateState } from '../../../packages/client-bridge/src/desktop-update.js';

import {
  UI_BRIDGE_PROTOCOL_VERSION,
  type BridgeSnapshot,
} from "../../../packages/client-bridge/src/protocol.js";
import type {
  DesktopFailureAnalysisStatus,
  DesktopFailureAnalysisResult,
  DesktopHostApi,
  DesktopWorkspaceBackupResultView,
  DesktopWorkspaceRestorePreviewView,
  DesktopWorkspaceRestoreResultView,
  DesktopProviderConnectionResultView,
  DesktopProviderSetupInput,
  DesktopProviderStatusView,
  DesktopSavedProviderView,
  DesktopRpcRequest,
  DesktopRpcResponse,
  DesktopPublicationSaveInput,
  DesktopPublicationSaveResult,
} from "../../../packages/client-bridge/src/desktop-bridge.js";
import {
  DESKTOP_BRIDGE_CHANNEL,
  DESKTOP_SNAPSHOT_CHANNEL,
  DESKTOP_UPDATE_CHANNEL,
  DESKTOP_UPDATE_STATE_CHANNEL,
} from "./channels.js";

const invoke = (request: DesktopRpcRequest): Promise<DesktopRpcResponse> =>
  ipcRenderer.invoke(DESKTOP_BRIDGE_CHANNEL, request) as Promise<DesktopRpcResponse>;

const api: DesktopHostApi = {
  updates: {
    request: action => ipcRenderer.invoke(DESKTOP_UPDATE_CHANNEL, action) as Promise<DesktopUpdateState>,
    subscribe(listener) {
      const wrapped = (_event: Electron.IpcRendererEvent, state: DesktopUpdateState) => listener(state);
      ipcRenderer.on(DESKTOP_UPDATE_STATE_CHANNEL, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_UPDATE_STATE_CHANNEL, wrapped);
    },
  },
  invoke,
  async styleLibrary(command) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'styleLibrary', args: [command] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as import('../../../packages/writing-core/src/style-profile.js').StyleLibraryResult;
  },
  async readerLibrary(command) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'readerLibrary', args: [command] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as import('../../../packages/writing-core/src/reader-group.js').ReaderLibraryResult;
  },
  async searchStatus() {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'searchStatus', args: [] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as import('../../../packages/client-bridge/src/desktop-bridge.js').SearchSettingsView;
  },
  async configureSearch(input) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'configureSearch', args: [input] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as import('../../../packages/client-bridge/src/desktop-bridge.js').SearchSettingsView;
  },
  async testSearchConnection(provider) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'testSearchConnection', args: [provider] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as import('../../../packages/client-bridge/src/desktop-bridge.js').SearchSettingsView;
  },
  async savePublicationAs(input: DesktopPublicationSaveInput): Promise<DesktopPublicationSaveResult> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'savePublicationAs', args: [input] });
    // contextBridge retains standard Error fields, but drops custom code fields.
    if (!response.ok) throw new Error(response.error.code);
    return response.result as DesktopPublicationSaveResult;
  },
  async exportProjectRecovery(projectId) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'exportProjectRecovery', args: [projectId] });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as { cancelled: boolean; fileName?: string };
  },
  async repairProjectFromBackup(projectId) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'repairProjectFromBackup', args: [projectId] });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as { cancelled: boolean; message?: string };
  },
  async revealPublication(receiptId: string): Promise<void> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'revealPublication', args: [receiptId] });
    if (!response.ok) throw new Error(response.error.code);
  },
  async revealProviderConfig(): Promise<void> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'revealProviderConfig', args: [] });
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
  },
  subscribe(listener: (snapshot: BridgeSnapshot) => void): () => void {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: BridgeSnapshot): void => {
      listener(snapshot);
    };
    ipcRenderer.on(DESKTOP_SNAPSHOT_CHANNEL, wrapped);
    return () => ipcRenderer.removeListener(DESKTOP_SNAPSHOT_CHANNEL, wrapped);
  },
  async providerStatus(mode?: 'summary'): Promise<DesktopProviderStatusView> {
    const response = await invoke({
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "providerStatus",
      args: [mode],
    });
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result as DesktopProviderStatusView;
  },
  async providerDetails(profileId: string): Promise<DesktopSavedProviderView> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'providerDetails', args: [profileId] });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as DesktopSavedProviderView;
  },
  async configureProvider(
    input: DesktopProviderSetupInput,
  ): Promise<DesktopProviderStatusView> {
    const response = await invoke({
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "configureProvider",
      args: [input],
    });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as DesktopProviderStatusView;
  },
  async selectProvider(profileId: string, model: string): Promise<DesktopProviderStatusView> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'selectProvider', args: [profileId, model] });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as DesktopProviderStatusView;
  },
  async listProviderModels(input: DesktopProviderSetupInput): Promise<readonly string[]> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'listProviderModels', args: [input] });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as readonly string[];
  },
  async configureModelGroups(groups: import('../../../packages/client-bridge/src/model-groups.js').ModelGroupSelections): Promise<DesktopProviderStatusView> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'configureModelGroups', args: [groups] });
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result as DesktopProviderStatusView;
  },
  async configureNextPrompt(settings) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'configureNextPrompt', args: [settings] });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as import('../../../packages/client-bridge/src/model-groups.js').NextPromptSettings;
  },
  async nextPromptSuggestion(turnId, action) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'nextPromptSuggestion', args: [turnId, action] });
    return response.ok && typeof response.result === 'string' ? response.result : null;
  },
  async nextPromptHistory(projectId, sessionId) {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'nextPromptHistory', args: [projectId, sessionId] });
    return response.ok && Array.isArray(response.result) ? response.result : [];
  },
  async testProviderConnection(target?: import('../../../packages/client-bridge/src/model-groups.js').GroupModelSelection): Promise<DesktopProviderConnectionResultView> {
    const response = await invoke({
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "testProviderConnection",
      args: [target],
    });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as DesktopProviderConnectionResultView;
  },
  async backupWorkspace(): Promise<DesktopWorkspaceBackupResultView> {
    const response = await invoke({
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "backupWorkspace",
      args: [],
    });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as DesktopWorkspaceBackupResultView;
  },
  async failureAnalysisStatus(): Promise<DesktopFailureAnalysisStatus> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'failureAnalysisStatus', args: [] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as DesktopFailureAnalysisStatus;
  },
  async configureFailureAnalysisModel(selection): Promise<DesktopFailureAnalysisStatus> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'configureFailureAnalysisModel', args: [selection] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as DesktopFailureAnalysisStatus;
  },
  async analyzeRunFailure(target): Promise<DesktopFailureAnalysisResult> {
    const response = await invoke({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'analyzeRunFailure', args: [target] });
    if (!response.ok) throw new Error(response.error.message);
    return response.result as DesktopFailureAnalysisResult;
  },
  async selectWorkspaceRestoreBackup(): Promise<DesktopWorkspaceRestorePreviewView | null> {
    const response = await invoke({
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "selectWorkspaceRestoreBackup",
      args: [],
    });
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result as DesktopWorkspaceRestorePreviewView | null;
  },
  async applyWorkspaceRestore(
    confirmationHash: string,
    confirmationPhrase: string,
  ): Promise<DesktopWorkspaceRestoreResultView> {
    const response = await invoke({
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "applyWorkspaceRestore",
      args: [confirmationHash, confirmationPhrase],
    });
    if (!response.ok) throw new Error(response.error.code);
    return response.result as DesktopWorkspaceRestoreResultView;
  },
  async deleteProject(
    projectId: string,
    confirmedName: string,
  ): Promise<{ readonly projectId: string; readonly deleted: true }> {
    const response = await invoke({
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "deleteProject",
      args: [projectId, confirmedName],
    });
    // Electron contextBridge drops custom Error properties. Preserve the safe
    // public code in the standard message so the renderer can explain it.
    if (!response.ok) throw new Error(response.error.code);
    return response.result as { readonly projectId: string; readonly deleted: true };
  },
};

contextBridge.exposeInMainWorld("writingAgentDesktop", api);
