const { CompositeDisposable, Disposable, ServiceSelection, SourceRequest } = require("lumine");
const ProviderRegistry = require("./provider-registry");

const SAVE_TIMEOUT = 500;
let formatRuntime;
const getFormatRuntime = () => (formatRuntime ||= require("./format-runtime"));

function scopedSetting(key, editor) {
  return lumine.config.get(key, { scope: editor.getRootScopeDescriptor() });
}

module.exports = class CodeFormatManager {
  constructor({ shouldFormatOnSave } = {}) {
    this.shouldFormatOnSave = shouldFormatOnSave;
    this.providers = {
      range: new ProviderRegistry(),
      file: new ProviderRegistry(),
      onType: new ProviderRegistry(),
      onSave: new ProviderRegistry(),
    };
    this.lastFormattedRevision = new WeakMap();
    this.operations = new Map();
    this.pendingPolicies = new WeakMap();
    this.bracketMatcherSelection = new ServiceSelection();
    this.subscriptions = new CompositeDisposable(
      lumine.commands.add("lumine-text-editor:not([mini]):not([readonly])", {
        "code-format:format-code": {
          description: "Format the selection, or the whole file when nothing is selected.",
          isAvailable: (event) => this.hasFormatProvider(this.resolveEditor(event)),
          didDispatch: (event) => this.formatCommand(event),
        },
      }),
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "code-format:list-providers": {
          description: "Report which packages can format this file.",
          didDispatch: (event) => this.listProviders(event),
        },
      }),
    );
    const observation = lumine.workspace.observeTextEditorBuffers((buffer, getEditor) =>
      this.watchBuffer(buffer, getEditor),
    );
    if (this.disposed) observation.dispose();
    else this.subscriptions.add(observation);
  }

  dispose() {
    this.disposed = true;
    this.bracketMatcherSelection.dispose();
    for (const operation of this.operations.values()) operation.controller.abort();
    this.operations.clear();
    this.subscriptions.dispose();
  }

  watchBuffer(buffer, getEditor) {
    if (this.disposed) return;
    let revisionAtReload = -1;
    return new CompositeDisposable(
      buffer.onWillReload(() => {
        revisionAtReload = buffer.getTextRevision();
      }),
      buffer.onDidStopChanging((event) => {
        // Formatting can itself insert one character. Its stop-change event
        // must not start another formatter, while a later user edit still can.
        const revision = buffer.getTextRevision();
        if (revision === revisionAtReload || this.lastFormattedRevision.get(buffer) === revision)
          return;
        const editor = getEditor();
        if (!editor || !scopedSetting("code-format.formatOnType", editor)) return;
        this.formatOnType(editor, event).catch((error) => {
          console.warn("code-format: failed to format on type", error);
        });
      }),
      buffer.onWillSave(() => {
        const editor = getEditor();
        if (editor) return this.formatOnSave(editor);
      }),
    );
  }

  resolveEditor(event) {
    if (event)
      return lumine.workspace.getTextEditorForElement(event.target, { includeMini: false }) ?? null;
    return lumine.workspace.getActiveTextEditor() ?? null;
  }

  async formatCommand(event) {
    const editor = this.resolveEditor(event);
    if (!editor) return false;
    try {
      const handled = await this.formatEditor(editor);
      if (handled === false && !editor.isDestroyed())
        lumine.notifications.addWarning("code-format: no formatter available for this editor");
      return handled;
    } catch (error) {
      lumine.notifications.addError("code-format: failed to format code", {
        detail: error.message,
      });
      return false;
    }
  }

  hasFormatProvider(editor) {
    if (this.disposed || !editor || editor.isDestroyed() || editor.isReadOnly()) return false;
    const preferred = scopedSetting("code-format.defaultProvider", editor) ?? "";
    if (this.providers.range.candidatesForEditor(editor, preferred).length > 0) return true;
    if (this.providers.file.candidatesForEditor(editor, preferred).length === 0) return false;
    let wholeFileSelected = false;
    for (const selection of editor.getSelections()) {
      const range = selection.getBufferRange();
      if (range.isEmpty()) continue;
      if (wholeFileSelected || !range.isEqual(editor.getBuffer().getRange())) return false;
      wholeFileSelected = true;
    }
    return true;
  }

  async formatOnSave(editor) {
    if (this.disposed || editor.isDestroyed() || editor.isReadOnly()) return null;
    const buffer = editor.getBuffer();
    const pathRevision = buffer.getPathRevision();
    const current = () =>
      !this.disposed &&
      !editor.isDestroyed() &&
      editor.getBuffer() === buffer &&
      buffer.getPathRevision() === pathRevision;
    this.pendingPolicies.get(buffer)?.dispose();
    try {
      const decision =
        this.shouldFormatOnSave?.(editor) ?? scopedSetting("code-format.formatOnSave", editor);
      if (!decision) return false;
      let timeout = SAVE_TIMEOUT;
      if (typeof decision.then === "function") {
        const policy = new SourceRequest(editor, this.subscriptions);
        this.pendingPolicies.set(buffer, policy);
        const deadline = performance.now() + timeout;
        const timer = setTimeout(() => policy.dispose(), timeout);
        try {
          const enabled = await policy.wait(decision);
          if (!policy.current()) return null;
          if (!enabled) return false;
          timeout = deadline - performance.now();
        } finally {
          clearTimeout(timer);
          policy.dispose();
          if (this.pendingPolicies.get(buffer) === policy) this.pendingPolicies.delete(buffer);
        }
      } else {
        // Let synchronous save hooks finish before capturing the source.
        await Promise.resolve();
      }
      if (!current() || timeout <= 0) return null;
      return await this.formatEditor(editor, { reason: "save" }, timeout);
    } catch (error) {
      if (!current()) return null;
      lumine.notifications.addError("code-format: failed to format on save", {
        detail: error.message,
      });
      return false;
    }
  }

  requestedRanges(editor, options) {
    return getFormatRuntime().requestedRanges.call(this, editor, options);
  }

  async formatEditor(editor, options = {}, timeout = SAVE_TIMEOUT) {
    if (this.disposed || !editor) return null;
    if (!editor.isDestroyed()) this.pendingPolicies.get(editor.getBuffer())?.dispose();
    return getFormatRuntime().formatEditor.call(this, editor, options, timeout);
  }

  async runCandidates(editor, context, kinds, selectedProvider, options, operation) {
    return getFormatRuntime().runCandidates.call(
      this,
      editor,
      context,
      kinds,
      selectedProvider,
      options,
      operation,
    );
  }

  async formatRanges(provider, editor, request) {
    return getFormatRuntime().formatRanges.call(this, provider, editor, request);
  }

  async formatOnType(editor, event) {
    const lastTransaction = event.transactions.at(-1);
    if (lastTransaction?.origin !== "edit") return false;
    const { changes } = lastTransaction;
    if (changes.length !== 1) return false;
    const [change] = changes;
    const oldText = change.oldTextSource ?? change.oldText;
    const newText = change.newTextSource ?? change.newText;
    if (oldText.length !== 0 || newText.length === 0) return false;
    const matcher = this.bracketMatcherSelection.current;
    if (
      newText.length > 1 &&
      matcher?.isAutomaticPairInsertion(editor.getBuffer(), change) !== true
    )
      return false;
    return this.formatEditor(editor, {
      reason: "type",
      position: editor.getCursorBufferPosition().copy(),
      character: newText.slice(-1),
    });
  }

  addBracketMatcher(service, delivery) {
    if (typeof service?.isAutomaticPairInsertion !== "function") return new Disposable();
    return this.bracketMatcherSelection.add(service, delivery);
  }

  listProviders(event) {
    const editor = this.resolveEditor(event);
    if (!editor) return;
    const selected = scopedSetting("code-format.defaultProvider", editor) || "Automatic";
    const lines = [`Preferred formatter: ${selected}`, ""];
    for (const [kind, label] of [
      ["range", "Range"],
      ["file", "File"],
      ["onType", "On-type"],
      ["onSave", "On-save"],
    ]) {
      const names = this.providers[kind]
        .providersForEditor(editor)
        .map((provider) => provider.packageName ?? "Unnamed provider");
      lines.push(`- ${label}: ${names.join(", ") || "None"}`);
    }
    lumine.notifications.addInfo("Code formatting providers", {
      description: lines.join("\n"),
      dismissable: true,
    });
  }

  addRangeProvider(provider) {
    return this.addProvider(this.providers.range, provider, "formatCode");
  }
  addFileProvider(provider) {
    return this.addProvider(this.providers.file, provider, "formatEntireFile");
  }
  addOnTypeProvider(provider) {
    return this.addProvider(this.providers.onType, provider, "formatAtPosition");
  }
  addOnSaveProvider(provider) {
    return this.addProvider(this.providers.onSave, provider, "formatOnSave");
  }

  addProvider(registry, provider, method) {
    if (typeof provider?.[method] !== "function") {
      console.warn(`code-format: ignoring a provider without ${method}`, provider);
      return new Disposable(() => {});
    }
    const registration = registry.addProvider(provider);
    lumine.commands.invalidateAvailability();
    return new Disposable(() => {
      registration.dispose();
      lumine.commands.invalidateAvailability();
    });
  }
};

module.exports.SAVE_TIMEOUT = SAVE_TIMEOUT;
