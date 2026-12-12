const { CompositeDisposable, Range, SourceRequest, waitWithSignal } = require("lumine");
const { MAX_STRING_LENGTH } = require("node:buffer").constants;

function scopedSetting(key, editor) {
  return lumine.config.get(key, { scope: editor.getRootScopeDescriptor() });
}

function copyRanges(value) {
  const ranges = Array.isArray(value) && typeof value[0]?.[0] !== "number" ? value : [value];
  return ranges.map((range) => Range.fromObject(range).copy());
}

module.exports = {
  requestedRanges(editor, { range, reason, fullRange = editor.getBuffer().getRange() }) {
    if (range !== undefined) return copyRanges(range);
    if (reason === "save" || reason === "type") return [fullRange];
    const selections = editor.getSelectedBufferRanges().filter((item) => !item.isEmpty());
    return selections.length > 0 ? selections : [fullRange];
  },

  async formatEditor(editor, options = {}, saveTimeout) {
    if (this.disposed || !editor || editor.isDestroyed() || editor.isReadOnly()) return null;
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return null;
    const buffer = editor.getBuffer();
    const revision = buffer.getTextRevision();
    const path = editor.getPath();
    const currentSource = SourceRequest.capture(editor);
    const currentSelections = editor.captureSelectionState();
    const operation = { revision, controller: new AbortController(), applying: false };
    const previous = this.operations.get(buffer);
    this.operations.set(buffer, operation);
    const subscriptions = new CompositeDisposable();
    const cancel = () => {
      if (!operation.applying) operation.controller.abort();
    };
    const isCurrent = () =>
      !this.disposed &&
      !operation.controller.signal.aborted &&
      this.operations.get(buffer) === operation &&
      currentSource() &&
      !editor.isReadOnly() &&
      currentSelections();
    let timer;
    try {
      subscriptions.add(
        buffer.onDidApplyChanges(cancel),
        buffer.onDidChangePath(cancel),
        buffer.onDidChangeLanguageMode(cancel),
        buffer.onWillReload(cancel),
        editor.onDidChangeSelectionBufferRange(cancel),
        editor.onDidDestroy(cancel),
      );
      // Aborting a provider can synchronously start another format. Publish
      // this owner first and check it again before asking any provider.
      previous?.controller.abort();
      if (!isCurrent()) return null;

      const reason = options.reason ?? "manual";
      const fullRange = buffer.getRange();
      const ranges = this.requestedRanges(editor, { range: options.range, reason, fullRange });
      const wholeFile = ranges.length === 1 && ranges[0].isEqual(fullRange);
      // Providers share one immutable snapshot. The single-range callback still
      // gets its own mutable argument and caller-supplied ranges stay private.
      for (const range of ranges) range.freeze();
      Object.freeze(ranges);
      const kinds = reason === "type" ? ["onType"] : wholeFile ? ["file", "range"] : ["range"];
      if (reason === "save") kinds.unshift("onSave");
      const selectedProvider =
        options.provider ?? scopedSetting("code-format.defaultProvider", editor) ?? "";
      const textSource = buffer.getTextSnapshot();
      let text;
      const readText = () => {
        if (textSource.length > MAX_STRING_LENGTH) {
          const error = new RangeError(
            "This formatter requires a single string that exceeds the JavaScript limit. Use a formatter that reads request.textSource and returns range edits.",
          );
          error.code = "ERR_FORMAT_TEXT_TOO_LARGE";
          error.length = textSource.length;
          error.limit = MAX_STRING_LENGTH;
          throw error;
        }
        return (text ??= textSource.toString());
      };
      if (reason === "save") timer = setTimeout(cancel, saveTimeout);
      const result = this.runCandidates(
        editor,
        {
          textSource,
          readText,
          path,
          reason,
          ranges,
          signal: operation.controller.signal,
          isCurrent,
        },
        kinds,
        selectedProvider,
        options,
        operation,
      );
      return await waitWithSignal(result, operation.controller.signal, () => null);
    } finally {
      clearTimeout(timer);
      if (this.operations.get(buffer) === operation) this.operations.delete(buffer);
      subscriptions.dispose();
    }
  },

  async runCandidates(editor, context, kinds, selectedProvider, options, operation) {
    const { readText, ...requestContext } = context;
    for (const kind of kinds) {
      const candidates = this.providers[kind].candidatesForEditor(editor, selectedProvider);
      for (const entry of candidates) {
        const { provider } = entry;
        const request = Object.freeze({
          ...requestContext,
          get text() {
            return readText();
          },
          kind,
          isCurrent: () => entry.active && context.isCurrent(),
        });
        if (!context.isCurrent()) return null;
        if (!entry.active) continue;
        let result;
        try {
          const canFormat = provider.canFormat;
          if (!request.isCurrent()) {
            if (!context.isCurrent()) return null;
            continue;
          }
          if (canFormat) {
            const eligible = await canFormat.call(provider, editor, request);
            if (!context.isCurrent()) return null;
            if (!eligible || !entry.active) continue;
          }
          if (kind === "range") result = await this.formatRanges(provider, editor, request);
          else {
            const method =
              provider[
                kind === "onType"
                  ? "formatAtPosition"
                  : kind === "onSave"
                    ? "formatOnSave"
                    : "formatEntireFile"
              ];
            if (!request.isCurrent()) return null;
            result =
              kind === "onType"
                ? await method.call(provider, editor, options.position, options.character, request)
                : await method.call(provider, editor, request);
          }
        } catch (error) {
          if (!request.isCurrent()) return null;
          throw error;
        }
        if (!context.isCurrent()) return null;
        if (!entry.active || result == null) continue;
        if (kind === "onType" && !Array.isArray(result)) return false;
        if (!Array.isArray(result)) {
          const plan = result;
          if (typeof plan.isCurrent !== "function") return false;
          if (!plan.isCurrent()) return null;
          result = { ...plan, isCurrent: () => request.isCurrent() && plan.isCurrent() };
        }
        // All awaited work ends before this transaction; a multi-selection
        // request cannot leave partially formatted text in the editor.
        operation.applying = true;
        try {
          if (!require("./apply-edits").applyEdits(editor, result, request.isCurrent)) return false;
          const buffer = editor.getBuffer();
          const revision = buffer.getTextRevision();
          if (revision !== operation.revision) this.lastFormattedRevision.set(buffer, revision);
          if (kind === "onType" && provider.keepCursorPosition)
            editor.setCursorBufferPosition(options.position);
          return true;
        } finally {
          operation.applying = false;
        }
      }
    }
    return false;
  },

  async formatRanges(provider, editor, request) {
    if (request.ranges.length > 1 && typeof provider.formatCodeRanges === "function") {
      if (!request.isCurrent()) return null;
      const result = await provider.formatCodeRanges(editor, request.ranges, request);
      if (!request.isCurrent()) return null;
      if (result !== undefined) return result;
    }
    const [first, ...remaining] = request.ranges;
    if (!first) return [];
    const format = (range) => {
      if (!request.isCurrent()) return null;
      const method = provider.formatCode;
      if (!request.isCurrent()) return null;
      return method.call(provider, editor, range.copy(), request);
    };
    const result = await format(first);
    if (!request.isCurrent() || result == null) return null;
    // A complete plan accounts for request.ranges as a whole.
    if (!Array.isArray(result)) return result;
    const rest = await Promise.all(remaining.map(format));
    if (!request.isCurrent() || rest.some((edits) => edits == null)) return null;
    if (rest.some((edits) => !Array.isArray(edits)))
      throw new Error("A complete range plan must be returned for the first range");
    return result.concat(...rest);
  },
};
