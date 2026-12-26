const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Range, TextBuffer } = require("lumine");

function deferred() {
  let resolve;
  const promise = new Promise((reply) => {
    resolve = reply;
  });
  return { promise, resolve };
}

describe("format executor ownership and arbitration", () => {
  let editor, main, registrations, tempDir, filePath;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    main = (await lumine.packages.activatePackage(path.resolve(__dirname, "../.."))).mainModule;
    registrations = [];
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "format-executor-"));
    filePath = path.join(tempDir, "sample.txt");
    fs.writeFileSync(filePath, "aaa bbb ccc\n");
    editor = await lumine.workspace.open(filePath);
    editor.getBuffer().clearUndoStack();
  });
  afterEach(async () => {
    registrations.forEach((item) => item.dispose());
    await lumine.packages.deactivatePackage("code-format");
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const register = (method, provider) => {
    const value = {
      packageName: "test-formatter",
      grammarScopes: [editor.getGrammar().scopeName],
      ...provider,
    };
    const registration = main[method](value);
    registrations.push(registration);
    return registration;
  };
  const replacement = (text) => [{ oldRange: editor.getBuffer().getRange(), newText: text }];

  it("does not copy text or invoke even a wildcard formatter for None", async (t) => {
    const grammar = editor.getGrammar();
    const format = t.mock.fn(() => []);
    const canFormat = t.mock.fn(() => true);
    register("consumeCodeFormatFile", {
      grammarScopes: undefined,
      canFormat,
      formatEntireFile: format,
    });
    editor.setGrammar(lumine.grammars.nullGrammar);
    const read = t.mock.method(editor.getBuffer(), "getText");
    assert.equal(await main.manager.formatEditor(editor), null);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(canFormat.mock.callCount(), 0);
    assert.equal(format.mock.callCount(), 0);
    editor.setGrammar(grammar);
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(format.mock.callCount(), 1);
  });

  it("falls through a declined provider and stops at a successful no-op", async (t) => {
    const last = t.mock.fn(() => replacement("unexpected\n"));
    const noOp = t.mock.fn(() => []);
    const decline = t.mock.fn(() => null);
    register("consumeCodeFormatFile", { priority: 3, formatEntireFile: decline });
    register("consumeCodeFormatFile", { priority: 2, formatEntireFile: noOp });
    register("consumeCodeFormatFile", { priority: 1, formatEntireFile: last });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(decline.mock.callCount(), 1);
    assert.equal(noOp.mock.callCount(), 1);
    assert.equal(last.mock.callCount(), 0);
    assert.equal(editor.getText(), "aaa bbb ccc\n");
    assert.equal(editor.getBuffer().undo(), false);
  });

  it("keeps source requests lazy when no formatter reads a full string", async (t) => {
    const read = t.mock.method(editor.getBuffer(), "getText", () => {
      throw new Error("full source read");
    });
    assert.equal(await main.manager.formatEditor(editor), false);
    register("consumeCodeFormatFile", {
      formatEntireFile: (_editor, request) => {
        assert.equal(request.textSource.slice(0, 3), "aaa");
        return [{ oldRange: new Range([0, 0], [0, 3]), newText: "AAA" }];
      },
    });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(read.mock.callCount(), 0);
    read.mock.restore();
    assert.equal(editor.getText(), "AAA bbb ccc\n");
    editor.undo();
    assert.equal(editor.getText(), "aaa bbb ccc\n");
  });

  it("rejects a legacy string-only request before materializing an oversized source", async (t) => {
    const { MAX_STRING_LENGTH } = require("node:buffer").constants;
    const source = { length: MAX_STRING_LENGTH + 1, toString: t.mock.fn() };
    t.mock.method(editor.getBuffer(), "getTextSnapshot", () => source);
    register("consumeCodeFormatFile", { formatEntireFile: (_editor, request) => request.text });
    await assert.rejects(main.manager.formatEditor(editor), /single string/);
    assert.equal(source.toString.mock.callCount(), 0);
    assert.equal(main.manager.operations.size, 0);
  });

  it("classifies a bulk on-type event without reading lazy text", async () => {
    const source = { length: 600_000_000 };
    const change = {
      oldTextSource: source,
      newTextSource: source,
      get oldText() {
        throw new Error("old string read");
      },
      get newText() {
        throw new Error("new string read");
      },
    };
    assert.equal(
      await main.manager.formatOnType(editor, {
        transactions: [{ origin: "edit", changes: [change] }],
      }),
      false,
    );
  });

  it("retires a detached editor's formatter through None and resumes before its old result", async (t) => {
    const detached = lumine.workspace.buildTextEditor();
    detached.setGrammar(editor.getGrammar());
    detached.setText("detached source\n");
    const watchSave = t.mock.method(detached.getBuffer(), "onWillSave");
    const watchTyping = t.mock.method(detached.getBuffer(), "onDidStopChanging");
    const held = deferred();
    let request;
    const format = t.mock.fn((_editor, current) => {
      if (!request) {
        request = current;
        return held.promise;
      }
      return [];
    });
    register("consumeCodeFormatFile", { formatEntireFile: format });
    try {
      let retired = false;
      const pending = main.manager.formatEditor(detached).then((value) => {
        retired = true;
        return value;
      });
      await globalThis.conditionPromise(() => !!request, "formatter request", 5000, 10);
      const grammar = detached.getGrammar();
      detached.setGrammar(lumine.grammars.nullGrammar);
      detached.setGrammar(grammar);
      for (let index = 0; index < 10; index++) await Promise.resolve();
      assert.equal(request.signal.aborted, true);
      assert.equal(retired, true);
      assert.equal(await main.manager.formatEditor(detached), true);
      held.resolve([]);
      assert.equal(await pending, null);
      assert.equal(detached.getText(), "detached source\n");
      assert.equal(watchSave.mock.callCount(), 0);
      assert.equal(watchTyping.mock.callCount(), 0);
    } finally {
      held.resolve([]);
      detached.destroy();
    }
  });

  it("treats an unchanged complete plan as a successful no-op", async (t) => {
    const fallback = t.mock.fn(() => replacement("unexpected\n"));
    register("consumeCodeFormatFile", {
      priority: 2,
      formatEntireFile: (_editor, request) => ({
        text: request.text,
        edits: [],
        isCurrent: request.isCurrent,
      }),
    });
    register("consumeCodeFormatFile", { priority: 1, formatEntireFile: fallback });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(editor.getText(), "aaa bbb ccc\n");
    assert.equal(editor.getBuffer().undo(), false);
  });

  it("selects a path-based provider and skips one declining eligibility", async (t) => {
    const unavailable = t.mock.fn();
    register("consumeCodeFormatFile", {
      priority: 10,
      canFormat: async () => false,
      formatEntireFile: unavailable,
    });
    let captured;
    register("consumeCodeFormatFile", {
      grammarScopes: undefined,
      canFormat: async (_editor, request) => request.path.endsWith("sample.txt"),
      formatEntireFile: (_editor, request) => {
        captured = request;
        return replacement("formatted\n");
      },
    });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(unavailable.mock.callCount(), 0);
    assert.equal(captured.text, "aaa bbb ccc\n");
    assert.equal(captured.path, filePath);
    assert.equal(captured.reason, "manual");
    assert.equal(captured.kind, "file");
    assert.equal(editor.getText(), "formatted\n");
  });

  it("honors the scoped package preference and a one-request override strictly", async (t) => {
    const automatic = t.mock.fn(() => []);
    const preferred = t.mock.fn(() => []);
    register("consumeCodeFormatFile", {
      packageName: "automatic",
      priority: 100,
      formatEntireFile: automatic,
    });
    register("consumeCodeFormatFile", { packageName: "preferred", formatEntireFile: preferred });
    lumine.config.set("code-format.defaultProvider", "preferred", {
      scopeSelector: `.${editor.getGrammar().scopeName}`,
    });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(preferred.mock.callCount(), 1);
    assert.equal(automatic.mock.callCount(), 0);
    assert.equal(await main.manager.formatEditor(editor, { provider: "missing" }), false);
    assert.equal(automatic.mock.callCount(), 0);
    assert.equal(await main.manager.formatEditor(editor, { provider: "automatic" }), true);
    assert.equal(automatic.mock.callCount(), 1);
  });

  it("falls from an on-save decline to a file provider", async (t) => {
    const file = t.mock.fn(() => []);
    register("consumeCodeFormatOnSave", { formatOnSave: () => undefined });
    register("consumeCodeFormatFile", { formatEntireFile: file });
    assert.equal(await main.manager.formatEditor(editor, { reason: "save" }), true);
    assert.equal(file.mock.callCount(), 1);
  });

  it("reports a save-policy error while allowing the disk write", async (t) => {
    main.manager.shouldFormatOnSave = async () => {
      throw new Error("Invalid save policy");
    };
    const notification = t.mock.method(lumine.notifications, "addError", () => {});
    editor.setText("unformatted user text\n");
    await editor.save();
    globalThis.assertCalledWith(notification, "code-format: failed to format on save", {
      detail: "Invalid save policy",
    });
    assert.equal(fs.readFileSync(filePath, "utf8"), "unformatted user text\n");
    assert.equal(editor.getFileState(), "unmodified");
  });

  it("retires a save decision across a path round trip before any provider runs", async (t) => {
    const policy = deferred();
    main.manager.shouldFormatOnSave = () => policy.promise;
    const formatter = t.mock.fn(() => []);
    register("consumeCodeFormatOnSave", { formatOnSave: formatter });
    const pending = main.manager.formatOnSave(editor);
    editor.getBuffer().setPath(path.join(tempDir, "other.txt"));
    editor.getBuffer().setPath(filePath);
    policy.resolve(true);
    assert.equal(await pending, null);
    assert.equal(formatter.mock.callCount(), 0);
  });

  it("does not apply an earlier save decision to the user's new text", async (t) => {
    const policy = deferred();
    main.manager.shouldFormatOnSave = () => policy.promise;
    const formatter = t.mock.fn(() => replacement("old\n"));
    register("consumeCodeFormatOnSave", { formatOnSave: formatter });
    const pending = main.manager.formatOnSave(editor);
    editor.setText("my changes\n");
    policy.resolve(true);
    assert.equal(await pending, null);
    assert.equal(formatter.mock.callCount(), 0);
    assert.equal(editor.getText(), "my changes\n");
  });

  it("releases a stalled policy within the save deadline", async (t) => {
    const policy = deferred();
    main.manager.shouldFormatOnSave = () => policy.promise;
    editor.setText("save me\n");
    const format = t.mock.method(main.manager, "formatEditor");
    await editor.save();
    assert.equal(fs.readFileSync(filePath, "utf8"), "save me\n");
    policy.resolve(true);
    await Promise.resolve();
    assert.equal(format.mock.callCount(), 0);
  });

  it("invalidates an eventual response after the save deadline", async () => {
    const completion = deferred();
    let request;
    register("consumeCodeFormatOnSave", {
      formatOnSave: (_editor, value) => {
        request = value;
        return completion.promise;
      },
    });
    lumine.config.set("code-format.formatOnSave", true);
    const source = editor.getText();
    const saved = editor.save();
    await globalThis.conditionPromise(() => request !== undefined, "formatter request", 5000, 10);
    await saved;
    assert.equal(request.signal.aborted, true);
    assert.equal(request.isCurrent(), false);
    completion.resolve(replacement("late response\n"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(editor.getText(), source);
    assert.equal(editor.getFileState(), "unmodified");
    assert.equal(fs.readFileSync(filePath, "utf8"), source);
  });

  it("runs one save and type formatter through the active split without scanning editors", async (t) => {
    const other = editor.copy();
    const pane = lumine.workspace.getActivePane().splitRight({ items: [other] });
    pane.activateItem(other, { activatePane: true });
    assert.equal(lumine.workspace.getActiveTextEditor(), other);
    assert.equal(other.getBuffer(), editor.getBuffer());
    const onSave = t.mock.fn(() => []);
    const onType = t.mock.fn(() => []);
    register("consumeCodeFormatOnSave", { formatOnSave: onSave });
    register("consumeCodeFormatOnType", { formatAtPosition: onType });
    lumine.config.set("code-format.formatOnSave", true);
    lumine.config.set("code-format.formatOnType", true);

    const scan = t.mock.method(lumine.workspace, "getTextEditors");
    await editor.save();
    assert.equal(onSave.mock.callCount(), 1);
    assert.equal(onSave.mock.calls[0].arguments[0], other);
    assert.equal(onSave.mock.calls[0].arguments[1].reason, "save");
    other.setCursorBufferPosition([0, 5]);
    other.insertText("x");
    await globalThis.conditionPromise(
      () => onType.mock.callCount() > 0,
      "formatter request",
      5000,
      10,
    );
    assert.equal(onType.mock.callCount(), 1);
    const [target, position, character, request] = onType.mock.calls[0].arguments;
    assert.equal(target, other);
    assert.deepEqual(position.serialize(), [0, 6]);
    assert.equal(character, "x");
    assert.equal(request.reason, "type");
    assert.equal(scan.mock.callCount(), 0);

    pane.activateItem(lumine.workspace.buildTextEditor(), { activatePane: true });
    scan.mock.resetCalls();
    onSave.mock.resetCalls();
    await other.save();
    assert.equal(onSave.mock.callCount(), 1);
    assert.equal(onSave.mock.calls[0].arguments[0], editor);
    assert.equal(onSave.mock.calls[0].arguments[1].reason, "save");
    assert.equal(scan.mock.callCount(), 0);
  });

  it("releases automatic hooks when a retained buffer loses its last editor and reattaches once", async (t) => {
    const buffer = new TextBuffer({
      text: "retained\n",
      filePath: path.join(tempDir, "retained.txt"),
    });
    buffer.retain();
    const watchSave = t.mock.method(buffer, "onWillSave");
    const formatter = t.mock.fn(() => []);
    register("consumeCodeFormatOnSave", { formatOnSave: formatter });
    lumine.config.set("code-format.formatOnSave", true);
    const pane = lumine.workspace.getActivePane();
    const attach = () => {
      const view = lumine.workspace.buildTextEditor({ buffer });
      view.setGrammar(editor.getGrammar());
      pane.activateItem(view);
      return view;
    };
    let first, second;
    try {
      first = attach();
      assert.equal(watchSave.mock.callCount(), 1);
      const releaseSave = t.mock.method(watchSave.mock.calls.at(0).result, "dispose");

      first.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(releaseSave.mock.callCount(), 1);
      await buffer.save();
      assert.equal(formatter.mock.callCount(), 0);

      second = attach();
      assert.equal(watchSave.mock.callCount(), 2);
      await second.save();
      assert.equal(formatter.mock.callCount(), 1);
      assert.equal(formatter.mock.calls[0].arguments[0], second);
      assert.equal(formatter.mock.calls[0].arguments[1].reason, "save");
    } finally {
      first?.destroy();
      second?.destroy();
      buffer.release();
    }
  });

  it("does not recursively format its own single-character insertion but formats later typing", async (t) => {
    const typedEditor = await lumine.workspace.open(path.join(tempDir, "typing.txt"));
    let stopped = 0;
    registrations.push(
      typedEditor.getBuffer().onDidStopChanging(() => {
        stopped++;
      }),
    );
    const formatter = t.mock.fn((_editor, position) => [
      { oldRange: new Range(position, position), newText: "_" },
    ]);
    register("consumeCodeFormatOnType", { formatAtPosition: formatter });
    lumine.config.set("code-format.formatOnType", true);
    typedEditor.insertText("a");
    await globalThis.conditionPromise(() => stopped >= 2, "formatter request", 5000, 10);
    assert.equal(formatter.mock.callCount(), 1);
    assert.equal(typedEditor.getText(), "a_");
    typedEditor.insertText("b");
    await globalThis.conditionPromise(() => stopped >= 4, "formatter request", 5000, 10);
    assert.equal(formatter.mock.callCount(), 2);
    assert.equal(typedEditor.getText(), "a_b_");
  });

  it("cancels the previous operation when a newer request owns the buffer", async () => {
    const completion = deferred();
    let request,
      calls = 0;
    register("consumeCodeFormatFile", {
      formatEntireFile: (_editor, value) => {
        calls++;
        if (calls === 1) {
          request = value;
          return completion.promise;
        }
        return replacement("new operation\n");
      },
    });
    const first = main.manager.formatEditor(editor);
    await globalThis.conditionPromise(() => request !== undefined, "formatter request", 5000, 10);
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(await first, null);
    assert.equal(request.signal.aborted, true);
    completion.resolve(replacement("old operation\n"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(editor.getText(), "new operation\n");
  });

  it("keeps a formatter started during cancellation as the new owner", async (t) => {
    const held = deferred();
    let firstRequest, reentrant;
    const manager = main.manager;
    const format = t.mock.fn((_editor, request) => {
      if (firstRequest) return replacement("reentrant request\n");
      firstRequest = request;
      request.signal.addEventListener(
        "abort",
        () => {
          reentrant = manager.formatEditor(editor);
        },
        { once: true },
      );
      return held.promise;
    });
    register("consumeCodeFormatFile", { formatEntireFile: format });
    try {
      const first = manager.formatEditor(editor);
      await globalThis.conditionPromise(() => !!firstRequest, "formatter request", 5000, 10);
      const second = manager.formatEditor(editor);
      assert.equal(await second, null);
      assert.equal(await first, null);
      assert.equal(await reentrant, true);
      assert.equal(format.mock.callCount(), 2);
      assert.equal(editor.getText(), "reentrant request\n");
    } finally {
      held.resolve(replacement("stale request\n"));
    }
  });

  it("does not report a missing formatter when typing cancels a command", async (t) => {
    const completion = deferred();
    let request;
    register("consumeCodeFormatFile", {
      formatEntireFile: (_editor, value) => {
        request = value;
        return completion.promise;
      },
    });
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const pending = main.manager.formatCommand({ target: lumine.views.getView(editor) });
    await globalThis.conditionPromise(() => request !== undefined, "formatter request", 5000, 10);
    editor.setText("user's newer text\n");
    assert.equal(await pending, null);
    completion.resolve([]);
    assert.equal(warning.mock.callCount(), 0);
  });

  for (const change of [
    "source",
    "path",
    "grammar",
    "selection",
    "reverse",
    "deactivate",
    "provider",
    "destroy",
  ]) {
    it(`rejects ordinary edit arrays after ${change} changes`, async () => {
      editor.setSelectedBufferRange(new Range([0, 0], [0, 3]));
      const completion = deferred();
      let request;
      const registration = register("consumeCodeFormatFile", {
        formatEntireFile: (_editor, value) => {
          request = value;
          return completion.promise;
        },
      });
      const edits = replacement("stale edits\n");
      const pending = main.manager.formatEditor(editor, { range: editor.getBuffer().getRange() });
      await globalThis.conditionPromise(() => request !== undefined, "formatter request", 5000, 10);
      if (change === "source") editor.setText("user's later text\n");
      if (change === "path") editor.getBuffer().setPath(path.join(tempDir, "renamed.txt"));
      if (change === "grammar") {
        const original = editor.getGrammar();
        if (original === lumine.grammars.nullGrammar)
          await lumine.packages.activatePackage("language-json");
        const next =
          original === lumine.grammars.nullGrammar
            ? lumine.grammars.grammarForScopeName("source.json")
            : lumine.grammars.nullGrammar;
        assert.notEqual(next, original);
        editor.setGrammar(next);
      }
      if (change === "selection") editor.setCursorBufferPosition([0, 1]);
      if (change === "reverse")
        editor.getSelections()[0].setBufferRange(new Range([0, 0], [0, 3]), { reversed: true });
      if (change === "deactivate") await lumine.packages.deactivatePackage("code-format");
      if (change === "provider") registration.dispose();
      if (change === "destroy") editor.destroy();
      assert.equal(request.isCurrent(), false);
      assert.equal(request.text, "aaa bbb ccc\n");
      completion.resolve(edits);
      if (change === "provider") assert.equal(await pending, false);
      else assert.equal(await pending, null);
      if (change !== "destroy")
        assert.equal(
          editor.getText(),
          change === "source" ? "user's later text\n" : "aaa bbb ccc\n",
        );
    });
  }

  it("formats every selection against the original source as one undo step", async () => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const requests = [];
    register("consumeCodeFormatRange", {
      formatCode: (_editor, range, request) => {
        requests.push(request);
        return [{ oldRange: range, newText: editor.getTextInBufferRange(range).toUpperCase() }];
      },
    });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(requests.length, 2);
    assert.equal(
      requests.every((request) => request.text === "aaa bbb ccc\n"),
      true,
    );
    assert.equal(editor.getText(), "AAA bbb CCC\n");
    editor.undo();
    assert.equal(editor.getText(), "aaa bbb ccc\n");
    assert.equal(editor.getBuffer().undo(), false);
  });

  it("shares frozen request ranges across providers while isolating mutable range arguments", async () => {
    const supplied = new Range([0, 0], [0, 3]);
    let captured;
    register("consumeCodeFormatRange", {
      priority: 2,
      formatCode(_editor, range, request) {
        captured = request.ranges;
        assert.equal(Object.isFrozen(captured), true);
        assert.equal(Object.isFrozen(captured[0]), true);
        assert.equal(Object.isFrozen(captured[0].start), true);
        assert.equal(Object.isFrozen(captured[0].end), true);
        range.end.column = 8;
        return null;
      },
    });
    register("consumeCodeFormatRange", {
      priority: 1,
      formatCode(_editor, range, request) {
        assert.equal(request.ranges, captured);
        assert.deepEqual(range, new Range([0, 0], [0, 3]));
        return [{ oldRange: range, newText: "AAA" }];
      },
    });

    const pending = main.manager.formatEditor(editor, { range: supplied });
    supplied.end.column = 7;
    assert.equal(await pending, true);
    assert.equal(supplied.end.column, 7);
    assert.equal(editor.getText(), "AAA bbb ccc\n");
    editor.undo();
    assert.equal(editor.getText(), "aaa bbb ccc\n");
    assert.equal(editor.getBuffer().undo(), false);
  });

  it("applies one batch of range edits in one undo step", async (t) => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const formatCode = t.mock.fn();
    const formatCodeRanges = t.mock.fn((_editor, ranges, request) => {
      assert.equal(ranges, request.ranges);
      assert.equal(request.isCurrent(), true);
      return ranges.map((oldRange) => ({
        oldRange,
        newText: editor.getTextInBufferRange(oldRange).toUpperCase(),
      }));
    });
    register("consumeCodeFormatRange", { formatCode, formatCodeRanges });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(formatCodeRanges.mock.callCount(), 1);
    assert.equal(formatCode.mock.callCount(), 0);
    assert.equal(editor.getText(), "AAA bbb CCC\n");
    editor.undo();
    assert.equal(editor.getText(), "aaa bbb ccc\n");
    assert.equal(editor.getBuffer().undo(), false);
  });

  it("distinguishes batch decline from a request to fall back to the same provider", async (t) => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const declined = t.mock.fn(() => []);
    register("consumeCodeFormatRange", {
      priority: 3,
      formatCode: declined,
      formatCodeRanges: () => null,
    });
    const formatCode = t.mock.fn(() => []);
    register("consumeCodeFormatRange", {
      priority: 2,
      formatCode,
      formatCodeRanges: () => undefined,
    });
    const fallback = t.mock.fn(() => []);
    register("consumeCodeFormatRange", { priority: 1, formatCode: fallback });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(declined.mock.callCount(), 0);
    assert.equal(formatCode.mock.callCount(), 2);
    assert.equal(fallback.mock.callCount(), 0);
  });

  it("applies a complete multi-range plan once", async (t) => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const formatter = t.mock.fn((_editor, _range, request) => {
      assert.equal(request.ranges.length, 2);
      const text = "AAA bbb CCC\n";
      return {
        text,
        edits: editor.getBuffer().getChangesToText(text),
        isCurrent: request.isCurrent,
      };
    });
    register("consumeCodeFormatRange", { formatCode: formatter });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(formatter.mock.callCount(), 1);
    assert.equal(editor.getText(), "AAA bbb CCC\n");
  });

  it("deduplicates identical expansion edits and rejects differing overlaps atomically", async () => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const range = new Range([0, 0], [0, 11]);
    let conflict = false,
      calls = 0;
    register("consumeCodeFormatRange", {
      formatCode: () => {
        calls++;
        return [
          { oldRange: range, newText: conflict && calls % 2 === 0 ? "different" : "combined" },
        ];
      },
    });
    assert.equal(await main.manager.formatEditor(editor), true);
    assert.equal(editor.getText(), "combined\n");
    editor.undo();
    conflict = true;
    assert.equal(await main.manager.formatEditor(editor), false);
    assert.equal(editor.getText(), "aaa bbb ccc\n");
  });
});
