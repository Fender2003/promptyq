import { randomBytes } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import * as path from "node:path";

/** A file the developer attached to a chat message. Paths are absolute and were produced by the extension itself. */
export interface Attachment {
  path: string;
  name: string;
  kind: AttachmentKind;
  /** Size in bytes, filled in right before sending. */
  size?: number;
}

export type AttachmentKind = "image" | "file";

/** What capture records about an attachment: metadata only, never the contents or the local path. */
export interface AttachmentMeta {
  name: string;
  kind: AttachmentKind;
  size: number | null;
  extension: string;
}

export const MAX_ATTACHMENTS = 10;
/** Limit for pasted / dropped data that has to be copied into the extension's storage. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Total size of the private attachments folder; new copies are refused above it until old ones expire. */
export const MAX_STORE_BYTES = 200 * 1024 * 1024;
const MAX_NAME_LENGTH = 100;
const MAX_NAME_BYTES = 255;
/** Image types every supported agent can look at (Codex `--image`, Claude/Gemini file readers). */
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

export function attachmentKind(file: string): AttachmentKind {
  return IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase()) ? "image" : "file";
}

/**
 * A safe file name for storing pasted / dropped data: no directories, no leading dots, no characters that are
 * special in shells or CLI argument lists (Codex splits `--image` values on commas), at most 100 characters.
 */
export function sanitizeFileName(name: string): string {
  const base = String(name).split(/[\\/]/).pop() ?? "";
  let clean = base
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"|?*,;`$&'!#%{}[\]^~=+]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if ([...clean].length > MAX_NAME_LENGTH || Buffer.byteLength(clean, "utf8") > MAX_NAME_BYTES) {
    clean = truncateName(clean);
  }
  return clean || "attachment";
}

/**
 * Shortens a name to 100 code points and 255 UTF-8 bytes (NAME_MAX on Linux), keeping a short extension.
 * Works on code points so an emoji is never cut in half.
 */
function truncateName(name: string): string {
  const rawExt = path.extname(name);
  const ext = [...rawExt].length <= 16 ? rawExt : "";
  const stem = [...name.slice(0, name.length - ext.length)];
  const maxChars = MAX_NAME_LENGTH - [...ext].length;
  const maxBytes = MAX_NAME_BYTES - Buffer.byteLength(ext, "utf8");
  let out = "";
  let chars = 0;
  let bytes = 0;
  for (const ch of stem) {
    const size = Buffer.byteLength(ch, "utf8");
    if (chars + 1 > maxChars || bytes + size > maxBytes) break;
    out += ch;
    chars += 1;
    bytes += size;
  }
  out = out.replace(/[.\s]+$/, "");
  return out ? out + ext : ext.replace(/^\./, "") || "attachment";
}

export function attachmentMeta(attachment: Attachment): AttachmentMeta {
  return {
    name: attachment.name,
    kind: attachment.kind,
    size: typeof attachment.size === "number" ? attachment.size : null,
    extension: path.extname(attachment.name).slice(1).toLowerCase()
  };
}

/** Appends absolute paths of attached files so the agent can open them with its own file tools. */
export function promptWithFileList(prompt: string, files: Attachment[]): string {
  const text = prompt.trim() ? prompt : "Please look at the attached files.";
  if (!files.length) {
    return text;
  }
  // Control characters (e.g. a newline in a file name) could forge extra prompt lines; show them as "?".
  const line = (file: Attachment): string => `- ${file.path.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "?")}`;
  return `${text}\n\nAttached files:\n${files.map(line).join("\n")}`;
}

function realOrResolved(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export function isInside(file: string, folder: string): boolean {
  const root = folder.length > 1 ? folder.replace(/[\\/]+$/, "") : folder;
  return file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * Folders of attached files that lie outside `cwd`, for agents that only read inside allowed directories.
 * Symlinks are resolved for the comparison (a workspace under /var is the same as /private/var). Files outside
 * the workspace are copied into the private attachments store first, so these are only its per-file folders.
 */
export function outsideDirectories(files: Attachment[], cwd: string): string[] {
  const roots = [path.resolve(cwd), realOrResolved(cwd)];
  const dirs = files
    .map((file) => path.dirname(path.resolve(file.path)))
    .filter((dir) => !roots.some((root) => isInside(dir, root) || isInside(realOrResolved(dir), root)));
  return [...new Set(dirs)];
}

/**
 * Validates attachments sent by the webview. Only paths this extension handed to the same webview (picker result,
 * saved paste/drop, workspace drop) are accepted; name and kind always come from the extension's own record.
 */
export function acceptAttachments(raw: unknown, offered: ReadonlyMap<string, Attachment>): Attachment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const accepted: Attachment[] = [];
  for (const item of raw) {
    if (accepted.length >= MAX_ATTACHMENTS) break;
    const entry = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
    if (typeof entry.path !== "string" || (entry.kind !== "image" && entry.kind !== "file")
        || (entry.name !== undefined && typeof entry.name !== "string")) {
      continue;
    }
    const known = offered.get(entry.path);
    if (known && !accepted.some((a) => a.path === known.path)) {
      accepted.push({ ...known });
    }
  }
  return accepted;
}

/** Adds the current file size; files that disappeared since they were attached are returned separately. */
export async function withSizes(attachments: Attachment[]): Promise<{ ready: Attachment[]; missing: Attachment[] }> {
  const ready: Attachment[] = [];
  const missing: Attachment[] = [];
  for (const attachment of attachments) {
    try {
      const stat = await fs.stat(attachment.path);
      if (stat.isFile()) {
        ready.push({ ...attachment, size: stat.size });
        continue;
      }
    } catch {
      // fall through
    }
    missing.push(attachment);
  }
  return { ready, missing };
}

/** Private copies of pasted / dropped files: `<root>/<random>/<name>`, readable only by the current user. */
export class AttachmentStore {
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    readonly root: string,
    private readonly now: () => number = Date.now,
    private readonly maxStoreBytes = MAX_STORE_BYTES
  ) {}

  /** Saves base64 data and returns the absolute path. Throws an Error with a user-facing message. */
  async saveBase64(name: string, base64: string): Promise<string> {
    const fileName = sanitizeFileName(name);
    // Cheap check before decoding: base64 is 4 characters per 3 bytes.
    if (base64.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4) {
      throw new Error(tooLarge(fileName));
    }
    // Node decodes leniently (skipping junk), so validate first: standard or URL-safe alphabet, whitespace allowed.
    const compact = base64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)) {
      throw new Error(unreadable(fileName));
    }
    const data = Buffer.from(compact, "base64");
    if (data.length === 0) {
      throw new Error(unreadable(fileName));
    }
    if (data.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(tooLarge(fileName));
    }
    return this.write(fileName, data);
  }

  /**
   * Copies a file from outside the workspace into the store, so agents are only ever granted the copy's own
   * private folder, never the original's parent directory. Throws an Error with a user-facing message.
   */
  async copyIn(source: string): Promise<string> {
    const fileName = sanitizeFileName(path.basename(source));
    const stat = await fs.stat(source).catch(() => undefined);
    if (!stat?.isFile()) {
      throw new Error(`“${fileName}” could not be read.`);
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(tooLarge(fileName));
    }
    const data = await fs.readFile(source);
    if (data.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(tooLarge(fileName));
    }
    return this.write(fileName, data);
  }

  contains(file: string): boolean {
    const resolved = path.resolve(file);
    return resolved.startsWith(path.resolve(this.root) + path.sep);
  }

  /**
   * Writes are serialised per store (paste several images at once, sidebar + panel share one store), so the
   * quota check and the write it guards happen together and parallel saves can't overshoot `maxStoreBytes`.
   */
  private write(fileName: string, data: Buffer): Promise<string> {
    const run = this.writing.then(() => this.writeNow(fileName, data));
    this.writing = run.catch(() => undefined);
    return run;
  }

  private async writeNow(fileName: string, data: Buffer): Promise<string> {
    if ((await this.usage()) + data.length > this.maxStoreBytes) {
      throw new Error(`Attachment storage is full (${Math.round(this.maxStoreBytes / (1024 * 1024))} MB). `
        + "Older attachments are removed after 7 days; attach files from your workspace instead.");
    }
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    await fs.chmod(this.root, 0o700).catch(() => undefined); // mkdir's mode is masked by umask / ignored if it existed
    const dir = path.join(this.root, randomBytes(8).toString("hex"));
    await fs.mkdir(dir, { mode: 0o700 });
    const file = path.join(dir, fileName);
    await fs.writeFile(file, data, { mode: 0o600, flag: "wx" });
    return file;
  }

  /** Bytes currently held in the store (`<root>/<dir>/<file>`). */
  private async usage(): Promise<number> {
    let total = 0;
    const dirs = await fs.readdir(this.root).catch(() => [] as string[]);
    for (const entry of dirs) {
      const dir = path.join(this.root, entry);
      const files = await fs.readdir(dir).catch(() => [] as string[]);
      for (const file of files) {
        total += (await fs.lstat(path.join(dir, file)).catch(() => undefined))?.size ?? 0;
      }
    }
    return total;
  }

  /** Best effort: removes attachment folders older than `maxAgeMs`; never throws. */
  async cleanup(maxAgeMs = ATTACHMENT_MAX_AGE_MS): Promise<number> {
    let removed = 0;
    let entries: string[];
    try {
      entries = await fs.readdir(this.root);
    } catch {
      return 0;
    }
    const cutoff = this.now() - maxAgeMs;
    for (const entry of entries) {
      const dir = path.join(this.root, entry);
      try {
        const stat = await fs.lstat(dir);
        if (stat.mtimeMs < cutoff) {
          await fs.rm(dir, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
    return removed;
  }
}

function unreadable(name: string): string {
  return `“${name}” could not be read (it is empty or not valid data).`;
}

function tooLarge(name: string): string {
  return `“${name}” is larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB and can't be attached.`;
}
