import * as vscode from "vscode";
import type { AgentAdapter, AgentRegistry } from "./agents";
import type { AttachmentHost } from "./attachmentHost";
import { ChatSession, chatHtml, type SetupPort } from "./chat";
import type { ChatHistoryStore } from "./history";

/** The persistent Activity Bar chat: shows only the conversation while capture records everything. */
export class PromptIQSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private chat?: ChatSession;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly registry: AgentRegistry,
    private readonly onAdapter: (adapter: AgentAdapter) => void,
    private readonly setup: SetupPort,
    private readonly history: ChatHistoryStore,
    private readonly attachments?: AttachmentHost
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    // Attachment thumbnails load from the private attachments folder or the workspace.
    view.webview.options = { enableScripts: true, localResourceRoots: [media, ...(this.attachments?.resourceRoots() ?? [])] };
    view.webview.html = chatHtml(
      view.webview.cspSource,
      view.webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.js")).toString(),
      view.webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.css")).toString()
    );
    const chat = new ChatSession(this.registry, this.onAdapter, (m) => void view.webview.postMessage(m), this.setup, this.history,
      this.attachments?.portFor(view.webview));
    this.chat = chat;
    this.disposables.push(
      view.webview.onDidReceiveMessage((message: unknown) => void chat.handle(message)),
      view.onDidDispose(() => {
        chat.close();
        void chat.dispose();
        this.chat = undefined;
      })
    );
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
    this.chat?.close();
    void this.chat?.dispose();
  }
}
