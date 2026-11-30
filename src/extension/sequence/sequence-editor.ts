import * as vscode from 'vscode';
import { Disposable, disposeAll } from '../dispose';
import { getNonce } from '../util';
import { type SequenceState, SequenceFileUtils } from '../../common/sequence';
import { type ExternallyEditableDocument, watchExternalChanges } from '../utils/external-changes';

/**
 * Define the type of edits used in pseq files.
 */
interface PGMSequenceDocumentEdit {
  readonly state: SequenceState;
}

interface PGMSequenceDocumentDelegate {
  getFileData(): Promise<Uint8Array>;
}

/**
 * Define the document (the data model) used in pseq files.
 */
class PGMSequenceDocument extends Disposable implements vscode.CustomDocument, ExternallyEditableDocument {
  static async create(uri: vscode.Uri, backupId: string | undefined, delegate: PGMSequenceDocumentDelegate): Promise<PGMSequenceDocument | PromiseLike<PGMSequenceDocument>> {
    // If we have a backup, read that. Otherwise read the resource from the workspace
    const isBackup = typeof backupId === 'string';
    const dataFile = isBackup ? vscode.Uri.parse(backupId) : uri;
    const file = await PGMSequenceDocument.readFile(dataFile);
    return new PGMSequenceDocument(uri, file.data, isBackup ? null : file.raw, delegate);
  }

  private static async readFile(uri: vscode.Uri): Promise<{ data: SequenceState, raw: Uint8Array | null }> {
    const defaultFile = SequenceFileUtils.getDefaultFile();

    if (uri.scheme === 'untitled') {
      return { data: defaultFile, raw: null };
    }

    let raw: Uint8Array;
    let content = null;
    try {
      raw = await vscode.workspace.fs.readFile(uri);
      content = Buffer.from(raw).toString('utf8');
    } catch (e) {
      vscode.window.showErrorMessage('Could not load the sequence file.');
      return { data: defaultFile, raw: null };
    }

    if (content.trim().length === 0) {
      return { data: defaultFile, raw };
    }

    let JSONContent = null;
    try {
      JSONContent = JSON.parse(content);
    } catch (e) {
      vscode.window.showErrorMessage('Could not load the sequence file. It is not a valid JSON file.');
      return { data: defaultFile, raw };
    }

    try {
      const sanitized: SequenceState | null = SequenceFileUtils.sanitize(JSONContent);
      if (sanitized === null) {
        return { data: defaultFile, raw };
      }
      return { data: sanitized, raw };
    } catch (e: any) {
      vscode.window.showErrorMessage(`Could not load the sequence file: ${e.message}`);
      return { data: defaultFile, raw };
    }
  }

  private readonly _uri: vscode.Uri;

  private _documentData: SequenceState;
  private _edits: PGMSequenceDocumentEdit[] = [];
  private _savedEdits: PGMSequenceDocumentEdit[] = [];

  /** Content last read from or written to disk, null if unknown (untitled or restored from a backup) */
  private _diskContent: Uint8Array | null;
  /** Incremented when the content is reloaded from disk, to invalidate the older undo/redo entries */
  private _generation = 0;

  private readonly _delegate: PGMSequenceDocumentDelegate;

  private constructor(uri: vscode.Uri, initialContent: SequenceState, diskContent: Uint8Array | null, delegate: PGMSequenceDocumentDelegate) {
    super();
    this._uri = uri;
    this._documentData = initialContent;
    this._diskContent = diskContent;
    this._delegate = delegate;
  }

  public get uri() {
    return this._uri;
  }

  public get documentData(): SequenceState {
    return this._documentData;
  }

  public get isDirty(): boolean {
    return this._diskContent === null
      || this._edits.length !== this._savedEdits.length
      || this._edits.some((edit, i) => edit !== this._savedEdits[i]);
  }

  public isSameAsDisk(content: Uint8Array): boolean {
    return this._diskContent !== null && Buffer.from(content).equals(this._diskContent);
  }

  private readonly _onDidDispose = this._register(new vscode.EventEmitter<void>());

  /**
   * Fired when the document is disposed of.
   */
  public readonly onDidDispose = this._onDidDispose.event;

  private readonly _onDidChangeDocument = this._register(new vscode.EventEmitter<{
    readonly content?: SequenceState;
    readonly edits: readonly PGMSequenceDocumentEdit[];
  }>());

  /**
   * Fired to notify webviews that the document has changed.
   */
  public readonly onDidChangeContent = this._onDidChangeDocument.event;

  private readonly _onDidChange = this._register(new vscode.EventEmitter<{
    readonly label: string,
    undo(): void,
    redo(): void,
  }>());

  /**
   * Fired to tell VS Code that an edit has occurred in the document.
   *
   * This updates the document's dirty indicator.
   */
  public readonly onDidChange = this._onDidChange.event;

  /**
   * Called by VS Code when there are no more references to the document.
   *
   * This happens when all editors for it have been closed.
   */
  dispose(): void {
    this._onDidDispose.fire();
    super.dispose();
  }

  /**
   * Called when the user edits the document in a webview.
   *
   * This fires an event to notify VS Code that the document has been edited.
   */
  makeEdit(edit: PGMSequenceDocumentEdit) {
    this._edits.push(edit);
    const generation = this._generation;

    this._onDidChange.fire({
      label: 'Edit',
      undo: async () => {
        if (generation !== this._generation) {
          return;
        }
        this._edits.pop();
        this._onDidChangeDocument.fire({
          edits: this._edits,
        });
      },
      redo: async () => {
        if (generation !== this._generation) {
          return;
        }
        this._edits.push(edit);
        this._onDidChangeDocument.fire({
          edits: this._edits,
        });
      }
    });
  }

  /**
   * Called by VS Code when the user saves the document.
   */
  async save(cancellation: vscode.CancellationToken): Promise<void> {
    await this.saveAs(this.uri, cancellation);
    this._savedEdits = Array.from(this._edits);
  }

  /**
   * Called by VS Code when the user saves the document to a new location.
   */
  async saveAs(targetResource: vscode.Uri, cancellation: vscode.CancellationToken): Promise<void> {
    const fileData = await this._delegate.getFileData();
    if (cancellation.isCancellationRequested) {
      return;
    }
    if (targetResource.toString() === this.uri.toString()) {
      this._diskContent = fileData;
    }
    await vscode.workspace.fs.writeFile(targetResource, fileData);
  }

  /**
   * Called by VS Code when the user calls `revert` on a document.
   */
  async revert(_cancellation: vscode.CancellationToken): Promise<void> {
    await this.reloadFromDisk();
  }

  /**
   * Replace the content by the file content. The reloaded content becomes the
   * new initial state: older undo/redo entries are ignored.
   */
  async reloadFromDisk(): Promise<void> {
    const file = await PGMSequenceDocument.readFile(this.uri);
    this._documentData = file.data;
    this._diskContent = file.raw;
    this._generation++;
    this._edits = [];
    this._savedEdits = [];
    this._onDidChangeDocument.fire({
      content: file.data,
      edits: this._edits,
    });
  }

  /**
   * Called by VS Code to backup the edited document.
   *
   * These backups are used to implement hot exit.
   */
  async backup(destination: vscode.Uri, cancellation: vscode.CancellationToken): Promise<vscode.CustomDocumentBackup> {
    await this.saveAs(destination, cancellation);

    return {
      id: destination.toString(),
      delete: async () => {
        try {
          await vscode.workspace.fs.delete(destination);
        } catch {
          // noop
        }
      }
    };
  }
}

/**
 */
export class PGMSequenceFileEditorProvider implements vscode.CustomEditorProvider<PGMSequenceDocument>/*, vscode.DocumentDropEditProvider*/ {

  private static newFileId = 1;

  public static register(context: vscode.ExtensionContext): vscode.Disposable {
    vscode.commands.registerCommand('apleno.pseq.new', () => {
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders) {
        vscode.window.showErrorMessage("Creating a new Apleno sequence file currently requires opening a workspace");
        return;
      }

      const uri = vscode.Uri.joinPath(workspaceFolders[0].uri, `new-${PGMSequenceFileEditorProvider.newFileId++}.pseq`)
        .with({ scheme: 'untitled' });

      vscode.commands.executeCommand('vscode.openWith', uri, PGMSequenceFileEditorProvider.viewType);
    });

    return vscode.window.registerCustomEditorProvider(
      PGMSequenceFileEditorProvider.viewType,
      new PGMSequenceFileEditorProvider(context),
      {
        webviewOptions: {
          retainContextWhenHidden: true, // Keeps the webview alive when not visible, should be set to false
        },
        supportsMultipleEditorsPerDocument: false,
      });
  }

  private static readonly viewType = 'apleno.pseq';

  /**
   * Tracks all known webviews
   */
  private readonly webviews = new WebviewCollection();

  constructor(
    private readonly _context: vscode.ExtensionContext
  ) { }

  //#region CustomEditorProvider

  async openCustomDocument(uri: vscode.Uri, openContext: { backupId?: string }, _token: vscode.CancellationToken): Promise<PGMSequenceDocument> {
    const document: PGMSequenceDocument = await PGMSequenceDocument.create(uri, openContext.backupId, {
      getFileData: async () => {
        const webviewsForDocument = Array.from(this.webviews.get(document.uri));
        if (!webviewsForDocument.length) {
          throw new Error('Could not find webview to save for');
        }
        const panel = webviewsForDocument[0];
        const response = await this.postMessageWithResponse<SequenceState>(panel, 'getFileData', {});

        // The runtime reads the v3 format
        return Buffer.from(JSON.stringify(SequenceFileUtils.toV3(response), null, '\t'), 'utf8');
      }
    });

    const listeners: vscode.Disposable[] = [];

    listeners.push(document.onDidChange(e => {
      // Tell VS Code that the document has been edited by the use.
      this._onDidChangeCustomDocument.fire({
        document,
        ...e,
      });
    }));

    listeners.push(document.onDidChangeContent(e => {
      // Update all webviews when the document changes
      for (const webviewPanel of this.webviews.get(document.uri)) {
        this.postMessage(webviewPanel, 'update', {
          edits: e.edits,
          content: e.content,
        });
      }
    }));

    listeners.push(watchExternalChanges(document));

    document.onDidDispose(() => disposeAll(listeners));

    return document;
  }

  async resolveCustomEditor(document: PGMSequenceDocument, webviewPanel: vscode.WebviewPanel, _token: vscode.CancellationToken): Promise<void> {
    // Add the webview to our internal set of active webviews
    this.webviews.add(document.uri, webviewPanel);

    // Setup initial content for the webview
    webviewPanel.webview.options = { enableScripts: true };
    webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview);
    webviewPanel.webview.onDidReceiveMessage(e => this.onMessage(document, webviewPanel, e));
  }

  private readonly _onDidChangeCustomDocument = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<PGMSequenceDocument>>();
  public readonly onDidChangeCustomDocument = this._onDidChangeCustomDocument.event;

  public saveCustomDocument(document: PGMSequenceDocument, cancellation: vscode.CancellationToken): Thenable<void> {
    return document.save(cancellation);
  }

  public saveCustomDocumentAs(document: PGMSequenceDocument, destination: vscode.Uri, cancellation: vscode.CancellationToken): Thenable<void> {
    return document.saveAs(destination, cancellation);
  }

  public revertCustomDocument(document: PGMSequenceDocument, cancellation: vscode.CancellationToken): Thenable<void> {
    return document.revert(cancellation);
  }

  public backupCustomDocument(document: PGMSequenceDocument, context: vscode.CustomDocumentBackupContext, cancellation: vscode.CancellationToken): Thenable<vscode.CustomDocumentBackup> {
    return document.backup(context.destination, cancellation);
  }

  //#endregion

  /**
   * Get the static HTML used for in our editor's webviews.
   */
  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this._context.extensionUri, 'media/sequence/sequence.min.js'));
    const styleMainUri = webview.asWebviewUri(vscode.Uri.joinPath(this._context.extensionUri, 'media/sequence/sequence.min.css'));
    const nonce = getNonce(); // Use a nonce to whitelist scripts

    return `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">

        <!--
        Use a content security policy to only allow loading images from https or from our extension directory,
        and only allow scripts that have a specific nonce.
        -->
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} blob:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">

        <meta name="viewport" content="width=device-width, initial-scale=1.0">

        <link href="${styleMainUri}" rel="stylesheet" />

        <title>P</title>
      </head>
      <body>
        <script nonce="${nonce}" src="${scriptUri}"></script>
      </body>
      </html>`;
  }

  private _requestId = 1;
  private readonly _callbacks = new Map<number, (response: any) => void>();

  private postMessageWithResponse<R = unknown>(panel: vscode.WebviewPanel, type: string, body: any): Promise<R> {
    const requestId = this._requestId++;
    const p = new Promise<R>(resolve => this._callbacks.set(requestId, resolve));
    panel.webview.postMessage({ type, requestId, body });
    return p;
  }

  /**
   * Let the user pick a script, interface or sequence file of the workspace to
   * add as a step. Returns its workspace-relative path, or null if cancelled.
   */
  private async pickWorkspaceStepFile(currentDocument: vscode.Uri): Promise<string | null> {
    const groups: { label: string; icon: string; extensions: string[] }[] = [
      { label: 'Scripts', icon: 'file-code', extensions: ['.r', '.py'] },
      { label: 'User interfaces', icon: 'layout', extensions: ['.pgui'] },
      { label: 'Sequences', icon: 'type-hierarchy-sub', extensions: ['.pseq'] },
    ];
    const uris = await vscode.workspace.findFiles('**/*.{r,R,py,pgui,pseq}', '**/node_modules/**');
    const paths = uris
      .filter(uri => uri.toString() !== currentDocument.toString())
      .map(uri => vscode.workspace.asRelativePath(uri, false))
      .sort((a, b) => a.localeCompare(b));
    if (paths.length === 0) {
      vscode.window.showInformationMessage('No script (.R, .py), interface (.pgui) or sequence (.pseq) file found in the workspace.');
      return null;
    }

    const items: (vscode.QuickPickItem & { path?: string })[] = [];
    for (const group of groups) {
      const groupPaths = paths.filter(p => group.extensions.some(ext => p.toLowerCase().endsWith(ext)));
      if (groupPaths.length === 0) {
        continue;
      }
      items.push({ label: group.label, kind: vscode.QuickPickItemKind.Separator });
      for (const path of groupPaths) {
        const slash = path.lastIndexOf('/');
        items.push({
          label: `$(${group.icon}) ${path.substring(slash + 1)}`,
          description: slash >= 0 ? path.substring(0, slash) : undefined,
          path
        });
      }
    }

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select a file to add as a step',
      matchOnDescription: true
    });
    return picked?.path ?? null;
  }

  /**
   * Find a file in the workspace by its name only (files dropped from the OS
   * file manager don't expose their path to the webview). Asks the user to
   * pick one when several files share the same name.
   */
  private async findWorkspaceFileByName(name: string): Promise<string | null> {
    // Escape glob special characters in the file name
    const escaped = name.replace(/[[\]{}*?]/g, c => `[${c}]`);
    const matches = await vscode.workspace.findFiles(`**/${escaped}`, '**/node_modules/**', 50);
    if (matches.length === 0) {
      vscode.window.showWarningMessage(`"${name}" was not found in the workspace. Only files of the workspace can be added to a sequence.`);
      return null;
    }
    if (matches.length === 1) {
      return vscode.workspace.asRelativePath(matches[0], false);
    }
    const paths = matches.map(uri => vscode.workspace.asRelativePath(uri, false)).sort();
    const picked = await vscode.window.showQuickPick(paths, { placeHolder: `Several files are named "${name}", which one should be added?` });
    return picked ?? null;
  }

  private postMessage(panel: vscode.WebviewPanel, type: string, body: any): void {
    panel.webview.postMessage({ type, body });
  }

  private async onMessage(document: PGMSequenceDocument, webviewPanel: vscode.WebviewPanel, message: any) {
    if (message.type === 'ready') {
      if (document.uri.scheme === 'untitled') {
        this.postMessage(webviewPanel, 'init', {
          untitled: true,
          editable: true
        });
      } else {
        const editable = vscode.workspace.fs.isWritableFileSystem(document.uri.scheme);
        this.postMessage(webviewPanel, 'init', {
          value: document.documentData,
          editable
        });
      }
      return;
    }
    if (message.type === 'GetFileRelative') {
      if (typeof message.path === 'string' && message.path.length > 0) {
        // The webview may send a URI ("file:///q%3A/...") or a plain filesystem path
        const uri = /^[a-z][a-z0-9+.-]+:\/\//i.test(message.path) ? vscode.Uri.parse(message.path) : vscode.Uri.file(message.path);
        this.postMessage(webviewPanel, 'GetFileRelativeResponse', vscode.workspace.asRelativePath(uri, false));
      }
      return;
    }
    if (message.type === 'PickFile') {
      const relativePath = await this.pickWorkspaceStepFile(document.uri);
      if (relativePath !== null) {
        this.postMessage(webviewPanel, 'GetFileRelativeResponse', relativePath);
      }
      return;
    }
    if (message.type === 'FindFileByName') {
      if (typeof message.name !== 'string' || message.name.length === 0) {
        return;
      }
      const relativePath = await this.findWorkspaceFileByName(message.name);
      if (relativePath !== null) {
        this.postMessage(webviewPanel, 'GetFileRelativeResponse', relativePath);
      }
      return;
    }
    if (message.type === 'CheckFiles') {
      if (!Array.isArray(message.paths) || vscode.workspace.workspaceFolders === undefined || vscode.workspace.workspaceFolders?.length === 0) {
        this.postMessage(webviewPanel, 'CheckFilesResponse', {});
        return;
      }

      const results = [];
      for (let i = 0; i < message.paths.length; ++i) {
        try {
          const result = await vscode.workspace.fs.stat(vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, message.paths[i]));
          results.push({ path: message.paths[i], exists: result && result.type === vscode.FileType.File });
        }
        catch {
          results.push({ path: message.paths[i], exists: false });
        }
      }
      this.postMessage(webviewPanel, 'CheckFilesResponse', results);
      return;
    }
    if (message.type === 'OnDidChange') {
      document.makeEdit(message.edit as PGMSequenceDocumentEdit);
      return;
    }
    if (message.type === 'response') {
      const callback = this._callbacks.get(message.requestId);
      callback?.(message.body);
      return;
    }
  }
}

/**
 * Tracks all webviews.
 */
class WebviewCollection {

  private readonly _webviews = new Set<{
    readonly resource: string;
    readonly webviewPanel: vscode.WebviewPanel;
  }>();

  /**
   * Get all known webviews for a given uri.
   */
  public *get(uri: vscode.Uri): Iterable<vscode.WebviewPanel> {
    const key = uri.toString();
    for (const entry of this._webviews) {
      if (entry.resource === key) {
        yield entry.webviewPanel;
      }
    }
  }

  /**
   * Add a new webview to the collection.
   */
  public add(uri: vscode.Uri, webviewPanel: vscode.WebviewPanel) {
    const entry = { resource: uri.toString(), webviewPanel };
    this._webviews.add(entry);
    webviewPanel.onDidDispose(() => {
      this._webviews.delete(entry);
    });
  }
}