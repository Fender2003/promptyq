import { promises as fs, realpathSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AttachmentStore, attachmentKind, isInside } from "./attachments";
import type { AttachmentPort } from "./chat";

/** Schemes whose `fsPath` is a real file for the extension host (local, or the remote host in Remote-SSH etc.). */
const FILE_SCHEMES = new Set(["file", "vscode-remote"]);

function realOrResolved(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * Editor side of chat attachments: the native picker, private storage for pasted / dropped data
 * (`<globalStorage>/attachments/<random>/<name>`) and the workspace check for files dropped from the Explorer.
 * Workspace files are passed by path; anything else is copied into the store first, so agents that need a folder
 * grant (Claude `--add-dir`, Gemini `--include-directories`) only ever get that copy's private folder.
 */
export class AttachmentHost {
  readonly store: AttachmentStore;

  constructor(storageDir: string) {
    this.store = new AttachmentStore(path.join(storageDir, "attachments"));
  }

  /** Folders chat webviews may load image thumbnails from (in addition to the extension's media folder). */
  resourceRoots(): vscode.Uri[] {
    return [vscode.Uri.file(this.store.root), ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri)];
  }

  /** Best effort: drops attachment copies older than 7 days. */
  cleanup(): Promise<number> {
    return this.store.cleanup().catch(() => 0);
  }

  portFor(webview: vscode.Webview): AttachmentPort {
    return {
      pick: async () => {
        const uris = await vscode.window.showOpenDialog({
          canSelectMany: true,
          canSelectFiles: true,
          canSelectFolders: false,
          openLabel: "Attach",
          title: "Attach files to your message",
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri
        });
        const paths: string[] = [];
        const errors: string[] = [];
        const folders = this.workspaceFolders();
        for (const uri of uris ?? []) {
          if (!FILE_SCHEMES.has(uri.scheme)) continue;
          const real = realOrResolved(uri.fsPath);
          if (folders.some((folder) => isInside(real, folder)) || this.store.contains(real)) {
            paths.push(real);
            continue;
          }
          try {
            paths.push(await this.store.copyIn(real));
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
        return { paths, errors };
      },
      save: (name, base64) => this.store.saveBase64(name, base64),
      resolveUris: (uris) => this.workspaceFiles(uris),
      preview: (file) => {
        if (attachmentKind(file) !== "image") return undefined;
        const real = realOrResolved(file);
        const allowed = this.store.contains(real) || this.workspaceFolders().some((folder) => isInside(real, folder));
        return allowed ? webview.asWebviewUri(vscode.Uri.file(real)).toString() : undefined;
      }
    };
  }

  /** Real paths of the local workspace folders. */
  private workspaceFolders(): string[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => FILE_SCHEMES.has(folder.uri.scheme))
      .map((folder) => realOrResolved(folder.uri.fsPath));
  }

  /** Existing regular files inside a workspace folder (symlinks and `..` resolved first); everything else is dropped. */
  private async workspaceFiles(uris: string[]): Promise<string[]> {
    const folders = this.workspaceFolders();
    const files: string[] = [];
    for (const raw of uris) {
      try {
        const uri = vscode.Uri.parse(raw, true);
        if (!FILE_SCHEMES.has(uri.scheme)) continue;
        const real = await fs.realpath(uri.fsPath);
        if (folders.some((folder) => isInside(real, folder)) && (await fs.stat(real)).isFile()) {
          files.push(real);
        }
      } catch {
        // unparsable, missing or unreadable: dropped
      }
    }
    return files;
  }
}
