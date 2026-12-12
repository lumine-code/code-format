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

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Formatter did not start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("format executor ownership and arbitration", () => {
  let editor, main, registrations, tempDir, filePath;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.useRealClock();
    main = (await lumine.packages.activatePackage(path.resolve(__dirname, ".."))).mainModule;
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

  it("does not copy text or invoke even a wildcard formatter for None", async () => {
    const grammar = editor.getGrammar();
    const format = jasmine.createSpy("format").and.returnValue([]);
    const canFormat = jasmine.createSpy("eligible").and.returnValue(true);
    register("consumeCodeFormatFile", {
      grammarScopes: undefined,
      canFormat,
      formatEntireFile: format,
    });
    editor.setGrammar(lumine.grammars.nullGrammar);
    const read = spyOn(editor.getBuffer(), "getText").and.callThrough();
    expect(await main.manager.formatEditor(editor)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(canFormat).not.toHaveBeenCalled();
    expect(format).not.toHaveBeenCalled();
    editor.setGrammar(grammar);
    expect(await main.manager.formatEditor(editor)).toBeTrue();
    expect(format).toHaveBeenCalledTimes(1);
  });

  it("falls through a declined provider and stops at a successful no-op", async () => {
    const last = jasmine.createSpy("last").and.returnValue(replacement("unexpected\n"));
    const noOp = jasmine.createSpy("no-op").and.returnValue([]);
    const decline = jasmine.createSpy("decline").and.returnValue(null);
    register("consumeCodeFormatFile", { priority: 3, formatEntireFile: decline });
    register("consumeCodeFormatFile", { priority: 2, formatEntireFile: noOp });
    register("consumeCodeFormatFile", { priority: 1, formatEntireFile: last });
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(decline).toHaveBeenCalledTimes(1);
    expect(noOp).toHaveBeenCalledTimes(1);
    expect(last).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("aaa bbb ccc\n");
    expect(editor.getBuffer().undo()).toBe(false);
  });

  it("keeps source requests lazy when no formatter reads a full string", async () => {
    const read = spyOn(editor.getBuffer(), "getText").and.throwError("full source read");
    expect(await main.manager.formatEditor(editor)).toBe(false);
    register("consumeCodeFormatFile", {
      formatEntireFile: (_editor, request) => {
        expect(request.textSource.slice(0, 3)).toBe("aaa");
        return [{ oldRange: new Range([0, 0], [0, 3]), newText: "AAA" }];
      },
    });
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    read.and.callThrough();
    expect(editor.getText()).toBe("AAA bbb ccc\n");
    editor.undo();
    expect(editor.getText()).toBe("aaa bbb ccc\n");
  });

  it("rejects a legacy string-only request before materializing an oversized source", async () => {
    const { MAX_STRING_LENGTH } = require("node:buffer").constants;
    const source = { length: MAX_STRING_LENGTH + 1, toString: jasmine.createSpy("materialize") };
    spyOn(editor.getBuffer(), "getTextSnapshot").and.returnValue(source);
    register("consumeCodeFormatFile", { formatEntireFile: (_editor, request) => request.text });
    await expectAsync(main.manager.formatEditor(editor)).toBeRejectedWithError(/single string/);
    expect(source.toString).not.toHaveBeenCalled();
    expect(main.manager.operations.size).toBe(0);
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
    expect(
      await main.manager.formatOnType(editor, {
        transactions: [{ origin: "edit", changes: [change] }],
      }),
    ).toBe(false);
  });

  it("retires a detached editor's formatter through None and resumes before its old result", async () => {
    const detached = lumine.workspace.buildTextEditor();
    detached.setGrammar(editor.getGrammar());
    detached.setText("detached source\n");
    const watchSave = spyOn(detached.getBuffer(), "onWillSave").and.callThrough();
    const watchTyping = spyOn(detached.getBuffer(), "onDidStopChanging").and.callThrough();
    const held = deferred();
    let request;
    const format = jasmine.createSpy("format").and.callFake((_editor, current) => {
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
      await until(() => !!request);
      const grammar = detached.getGrammar();
      detached.setGrammar(lumine.grammars.nullGrammar);
      detached.setGrammar(grammar);
      for (let index = 0; index < 10; index++) await Promise.resolve();
      expect(request.signal.aborted).toBeTrue();
      expect(retired).toBeTrue();
      expect(await main.manager.formatEditor(detached)).toBeTrue();
      held.resolve([]);
      expect(await pending).toBeNull();
      expect(detached.getText()).toBe("detached source\n");
      expect(watchSave).not.toHaveBeenCalled();
      expect(watchTyping).not.toHaveBeenCalled();
    } finally {
      held.resolve([]);
      detached.destroy();
    }
  });

  it("treats an unchanged complete plan as a successful no-op", async () => {
    const fallback = jasmine.createSpy("fallback").and.returnValue(replacement("unexpected\n"));
    register("consumeCodeFormatFile", {
      priority: 2,
      formatEntireFile: (_editor, request) => ({
        text: request.text,
        edits: [],
        isCurrent: request.isCurrent,
      }),
    });
    register("consumeCodeFormatFile", { priority: 1, formatEntireFile: fallback });
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("aaa bbb ccc\n");
    expect(editor.getBuffer().undo()).toBe(false);
  });

  it("selects a path-based provider and skips one declining eligibility", async () => {
    const unavailable = jasmine.createSpy("unavailable");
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
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(unavailable).not.toHaveBeenCalled();
    expect(captured.text).toBe("aaa bbb ccc\n");
    expect(captured.path).toBe(filePath);
    expect(captured.reason).toBe("manual");
    expect(captured.kind).toBe("file");
    expect(editor.getText()).toBe("formatted\n");
  });

  it("honors the scoped package preference and a one-request override strictly", async () => {
    const automatic = jasmine.createSpy("automatic").and.returnValue([]);
    const preferred = jasmine.createSpy("preferred").and.returnValue([]);
    register("consumeCodeFormatFile", {
      packageName: "automatic",
      priority: 100,
      formatEntireFile: automatic,
    });
    register("consumeCodeFormatFile", { packageName: "preferred", formatEntireFile: preferred });
    lumine.config.set("code-format.defaultProvider", "preferred", {
      scopeSelector: `.${editor.getGrammar().scopeName}`,
    });
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(preferred).toHaveBeenCalledTimes(1);
    expect(automatic).not.toHaveBeenCalled();
    expect(await main.manager.formatEditor(editor, { provider: "missing" })).toBe(false);
    expect(automatic).not.toHaveBeenCalled();
    expect(await main.manager.formatEditor(editor, { provider: "automatic" })).toBe(true);
    expect(automatic).toHaveBeenCalledTimes(1);
  });

  it("falls from an on-save decline to a file provider", async () => {
    const file = jasmine.createSpy("file").and.returnValue([]);
    register("consumeCodeFormatOnSave", { formatOnSave: () => undefined });
    register("consumeCodeFormatFile", { formatEntireFile: file });
    expect(await main.manager.formatEditor(editor, { reason: "save" })).toBe(true);
    expect(file).toHaveBeenCalledTimes(1);
  });

  it("reports a save-policy error while allowing the disk write", async () => {
    main.manager.shouldFormatOnSave = async () => {
      throw new Error("Invalid save policy");
    };
    const notification = spyOn(lumine.notifications, "addError");
    editor.setText("unformatted user text\n");
    await editor.save();
    expect(notification).toHaveBeenCalledWith("code-format: failed to format on save", {
      detail: "Invalid save policy",
    });
    expect(fs.readFileSync(filePath, "utf8")).toBe("unformatted user text\n");
    expect(editor.getFileState()).toBe("unmodified");
  });

  it("retires a save decision across a path round trip before any provider runs", async () => {
    const policy = deferred();
    main.manager.shouldFormatOnSave = () => policy.promise;
    const formatter = jasmine.createSpy("save formatter").and.returnValue([]);
    register("consumeCodeFormatOnSave", { formatOnSave: formatter });
    const pending = main.manager.formatOnSave(editor);
    editor.getBuffer().setPath(path.join(tempDir, "other.txt"));
    editor.getBuffer().setPath(filePath);
    policy.resolve(true);
    expect(await pending).toBeNull();
    expect(formatter).not.toHaveBeenCalled();
  });

  it("does not apply an earlier save decision to the user's new text", async () => {
    const policy = deferred();
    main.manager.shouldFormatOnSave = () => policy.promise;
    const formatter = jasmine.createSpy("save formatter").and.returnValue(replacement("old\n"));
    register("consumeCodeFormatOnSave", { formatOnSave: formatter });
    const pending = main.manager.formatOnSave(editor);
    editor.setText("my changes\n");
    policy.resolve(true);
    expect(await pending).toBeNull();
    expect(formatter).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("my changes\n");
  });

  it("releases a stalled policy within the save deadline", async () => {
    const policy = deferred();
    main.manager.shouldFormatOnSave = () => policy.promise;
    editor.setText("save me\n");
    const format = spyOn(main.manager, "formatEditor").and.callThrough();
    await editor.save();
    expect(fs.readFileSync(filePath, "utf8")).toBe("save me\n");
    policy.resolve(true);
    await Promise.resolve();
    expect(format).not.toHaveBeenCalled();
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
    await until(() => request !== undefined);
    await saved;
    expect(request.signal.aborted).toBe(true);
    expect(request.isCurrent()).toBe(false);
    completion.resolve(replacement("late response\n"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(editor.getText()).toBe(source);
    expect(editor.getFileState()).toBe("unmodified");
    expect(fs.readFileSync(filePath, "utf8")).toBe(source);
  });

  it("runs one save and type formatter through the active split without scanning editors", async () => {
    const other = editor.copy();
    const pane = lumine.workspace.getActivePane().splitRight({ items: [other] });
    pane.activateItem(other, { activatePane: true });
    expect(lumine.workspace.getActiveTextEditor()).toBe(other);
    expect(other.getBuffer()).toBe(editor.getBuffer());
    const onSave = jasmine.createSpy("on-save formatter").and.returnValue([]);
    const onType = jasmine.createSpy("on-type formatter").and.returnValue([]);
    register("consumeCodeFormatOnSave", { formatOnSave: onSave });
    register("consumeCodeFormatOnType", { formatAtPosition: onType });
    lumine.config.set("code-format.formatOnSave", true);
    lumine.config.set("code-format.formatOnType", true);

    const scan = spyOn(lumine.workspace, "getTextEditors").and.callThrough();
    await editor.save();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.calls.argsFor(0)[0]).toBe(other);
    expect(onSave.calls.argsFor(0)[1].reason).toBe("save");
    other.setCursorBufferPosition([0, 5]);
    other.insertText("x");
    await until(() => onType.calls.any());
    expect(onType).toHaveBeenCalledTimes(1);
    const [target, position, character, request] = onType.calls.argsFor(0);
    expect(target).toBe(other);
    expect(position.serialize()).toEqual([0, 6]);
    expect(character).toBe("x");
    expect(request.reason).toBe("type");
    expect(scan).not.toHaveBeenCalled();

    pane.activateItem(lumine.workspace.buildTextEditor(), { activatePane: true });
    scan.calls.reset();
    onSave.calls.reset();
    await other.save();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.calls.argsFor(0)[0]).toBe(editor);
    expect(onSave.calls.argsFor(0)[1].reason).toBe("save");
    expect(scan).not.toHaveBeenCalled();
  });

  it("releases automatic hooks when a retained buffer loses its last editor and reattaches once", async () => {
    const buffer = new TextBuffer({
      text: "retained\n",
      filePath: path.join(tempDir, "retained.txt"),
    });
    buffer.retain();
    const watchSave = spyOn(buffer, "onWillSave").and.callThrough();
    const formatter = jasmine.createSpy("on-save formatter").and.returnValue([]);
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
      expect(watchSave).toHaveBeenCalledTimes(1);
      const releaseSave = spyOn(watchSave.calls.first().returnValue, "dispose").and.callThrough();

      first.destroy();
      expect(buffer.isDestroyed()).toBeFalse();
      expect(releaseSave).toHaveBeenCalledTimes(1);
      await buffer.save();
      expect(formatter).not.toHaveBeenCalled();

      second = attach();
      expect(watchSave).toHaveBeenCalledTimes(2);
      await second.save();
      expect(formatter).toHaveBeenCalledTimes(1);
      expect(formatter.calls.argsFor(0)[0]).toBe(second);
      expect(formatter.calls.argsFor(0)[1].reason).toBe("save");
    } finally {
      first?.destroy();
      second?.destroy();
      buffer.release();
    }
  });

  it("does not recursively format its own single-character insertion but formats later typing", async () => {
    const typedEditor = await lumine.workspace.open(path.join(tempDir, "typing.txt"));
    let stopped = 0;
    registrations.push(
      typedEditor.getBuffer().onDidStopChanging(() => {
        stopped++;
      }),
    );
    const formatter = jasmine
      .createSpy("on-type formatter")
      .and.callFake((_editor, position) => [
        { oldRange: new Range(position, position), newText: "_" },
      ]);
    register("consumeCodeFormatOnType", { formatAtPosition: formatter });
    lumine.config.set("code-format.formatOnType", true);
    typedEditor.insertText("a");
    await until(() => stopped >= 2);
    expect(formatter).toHaveBeenCalledTimes(1);
    expect(typedEditor.getText()).toBe("a_");
    typedEditor.insertText("b");
    await until(() => stopped >= 4);
    expect(formatter).toHaveBeenCalledTimes(2);
    expect(typedEditor.getText()).toBe("a_b_");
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
    await until(() => request !== undefined);
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(await first).toBeNull();
    expect(request.signal.aborted).toBe(true);
    completion.resolve(replacement("old operation\n"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(editor.getText()).toBe("new operation\n");
  });

  it("keeps a formatter started during cancellation as the new owner", async () => {
    const held = deferred();
    let firstRequest, reentrant;
    const manager = main.manager;
    const format = jasmine.createSpy("file formatter").and.callFake((_editor, request) => {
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
      await until(() => !!firstRequest);
      const second = manager.formatEditor(editor);
      expect(await second).toBeNull();
      expect(await first).toBeNull();
      expect(await reentrant).toBeTrue();
      expect(format).toHaveBeenCalledTimes(2);
      expect(editor.getText()).toBe("reentrant request\n");
    } finally {
      held.resolve(replacement("stale request\n"));
    }
  });

  it("does not report a missing formatter when typing cancels a command", async () => {
    const completion = deferred();
    let request;
    register("consumeCodeFormatFile", {
      formatEntireFile: (_editor, value) => {
        request = value;
        return completion.promise;
      },
    });
    const warning = spyOn(lumine.notifications, "addWarning");
    const pending = main.manager.formatCommand({ target: lumine.views.getView(editor) });
    await until(() => request !== undefined);
    editor.setText("user's newer text\n");
    expect(await pending).toBeNull();
    completion.resolve([]);
    expect(warning).not.toHaveBeenCalled();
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
      await until(() => request !== undefined);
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
        expect(next).not.toBe(original);
        editor.setGrammar(next);
      }
      if (change === "selection") editor.setCursorBufferPosition([0, 1]);
      if (change === "reverse")
        editor.getSelections()[0].setBufferRange(new Range([0, 0], [0, 3]), { reversed: true });
      if (change === "deactivate") await lumine.packages.deactivatePackage("code-format");
      if (change === "provider") registration.dispose();
      if (change === "destroy") editor.destroy();
      expect(request.isCurrent()).toBe(false);
      expect(request.text).toBe("aaa bbb ccc\n");
      completion.resolve(edits);
      if (change === "provider") expect(await pending).toBe(false);
      else expect(await pending).toBeNull();
      if (change !== "destroy")
        expect(editor.getText()).toBe(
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
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(requests.length).toBe(2);
    expect(requests.every((request) => request.text === "aaa bbb ccc\n")).toBe(true);
    expect(editor.getText()).toBe("AAA bbb CCC\n");
    editor.undo();
    expect(editor.getText()).toBe("aaa bbb ccc\n");
    expect(editor.getBuffer().undo()).toBe(false);
  });

  it("shares frozen request ranges across providers while isolating mutable range arguments", async () => {
    const supplied = new Range([0, 0], [0, 3]);
    let captured;
    register("consumeCodeFormatRange", {
      priority: 2,
      formatCode(_editor, range, request) {
        captured = request.ranges;
        expect(Object.isFrozen(captured)).toBeTrue();
        expect(Object.isFrozen(captured[0])).toBeTrue();
        expect(Object.isFrozen(captured[0].start)).toBeTrue();
        expect(Object.isFrozen(captured[0].end)).toBeTrue();
        range.end.column = 8;
        return null;
      },
    });
    register("consumeCodeFormatRange", {
      priority: 1,
      formatCode(_editor, range, request) {
        expect(request.ranges).toBe(captured);
        expect(range).toEqual(new Range([0, 0], [0, 3]));
        return [{ oldRange: range, newText: "AAA" }];
      },
    });

    const pending = main.manager.formatEditor(editor, { range: supplied });
    supplied.end.column = 7;
    expect(await pending).toBeTrue();
    expect(supplied.end.column).toBe(7);
    expect(editor.getText()).toBe("AAA bbb ccc\n");
    editor.undo();
    expect(editor.getText()).toBe("aaa bbb ccc\n");
    expect(editor.getBuffer().undo()).toBeFalse();
  });

  it("applies one batch of range edits in one undo step", async () => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const formatCode = jasmine.createSpy("single-range");
    const formatCodeRanges = jasmine.createSpy("batch").and.callFake((_editor, ranges, request) => {
      expect(ranges).toBe(request.ranges);
      expect(request.isCurrent()).toBeTrue();
      return ranges.map((oldRange) => ({
        oldRange,
        newText: editor.getTextInBufferRange(oldRange).toUpperCase(),
      }));
    });
    register("consumeCodeFormatRange", { formatCode, formatCodeRanges });
    expect(await main.manager.formatEditor(editor)).toBeTrue();
    expect(formatCodeRanges).toHaveBeenCalledTimes(1);
    expect(formatCode).not.toHaveBeenCalled();
    expect(editor.getText()).toBe("AAA bbb CCC\n");
    editor.undo();
    expect(editor.getText()).toBe("aaa bbb ccc\n");
    expect(editor.getBuffer().undo()).toBeFalse();
  });

  it("distinguishes batch decline from a request to fall back to the same provider", async () => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const declined = jasmine.createSpy("declined single-range").and.returnValue([]);
    register("consumeCodeFormatRange", {
      priority: 3,
      formatCode: declined,
      formatCodeRanges: () => null,
    });
    const formatCode = jasmine.createSpy("single-range").and.returnValue([]);
    register("consumeCodeFormatRange", {
      priority: 2,
      formatCode,
      formatCodeRanges: () => undefined,
    });
    const fallback = jasmine.createSpy("fallback").and.returnValue([]);
    register("consumeCodeFormatRange", { priority: 1, formatCode: fallback });
    expect(await main.manager.formatEditor(editor)).toBeTrue();
    expect(declined).not.toHaveBeenCalled();
    expect(formatCode).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("applies a complete multi-range plan once", async () => {
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 3]), new Range([0, 8], [0, 11])]);
    const formatter = jasmine.createSpy("plan").and.callFake((_editor, _range, request) => {
      expect(request.ranges.length).toBe(2);
      const text = "AAA bbb CCC\n";
      return {
        text,
        edits: editor.getBuffer().getChangesToText(text),
        isCurrent: request.isCurrent,
      };
    });
    register("consumeCodeFormatRange", { formatCode: formatter });
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(formatter).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("AAA bbb CCC\n");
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
    expect(await main.manager.formatEditor(editor)).toBe(true);
    expect(editor.getText()).toBe("combined\n");
    editor.undo();
    conflict = true;
    expect(await main.manager.formatEditor(editor)).toBe(false);
    expect(editor.getText()).toBe("aaa bbb ccc\n");
  });
});
