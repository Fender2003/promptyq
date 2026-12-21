import * as vscode from "vscode";
import type { AgentAdapter, AgentRegistry } from "./agents";
import type { AttachmentHost } from "./attachmentHost";
import { ChatSession, chatHtml, type SetupPort } from "./chat";
import type { ChatHistoryStore } from "./history";

/** The same chat as the sidebar, opened as an editor tab ("PromptyQ: Open Agent Workspace"). */
export class PromptIQPanel {
  private readonly panel: vscode.WebviewPanel;

  constructor(
    extensionUri: vscode.Uri,
    registry: AgentRegistry,
    onAdapter: (adapter: AgentAdapter) => void,
    setup: SetupPort,
    history: ChatHistoryStore,
    attachments?: AttachmentHost
  ) {
    const media = vscode.Uri.joinPath(extensionUri, "media");
    this.panel = vscode.window.createWebviewPanel("promptyq", "PromptyQ", vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      // Attachment thumbnails load from the private attachments folder or the workspace.
      localResourceRoots: [media, ...(attachments?.resourceRoots() ?? [])]
    });
    const webview = this.panel.webview;
    webview.html = chatHtml(
      webview.cspSource,
      webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.js")).toString(),
      webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.css")).toString()
    );
    const chat = new ChatSession(registry, onAdapter, (m) => void webview.postMessage(m), setup, history, attachments?.portFor(webview));
    webview.onDidReceiveMessage((message: unknown) => void chat.handle(message));
    this.panel.onDidDispose(() => {
      chat.close();
      void chat.dispose();
    });
  }
}
