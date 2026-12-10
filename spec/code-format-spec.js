const fs = require("fs");
const os = require("os");
const path = require("path");

const packageRoot = path.join(__dirname, "..");

// Polls a real-clock condition; requires jasmine.useRealClock().
async function until(predicate, description = "condition", timeout = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("code-format", () => {
  let mainModule;
  let tempDir;
  let filePath;
  let editor;
  let disposables;
  let saveTimeout;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    lumine.notifications.clear();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-format-spec-"));
    filePath = path.join(tempDir, "sample.txt");
    fs.writeFileSync(filePath, "abc\n");

    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    saveTimeout = require("../lib/code-format-manager").SAVE_TIMEOUT;
    editor = await lumine.workspace.open(filePath);
    disposables = [];
  });

  afterEach(async () => {
    for (const disposable of disposables) disposable.dispose();
    await lumine.packages.deactivatePackage("code-format");
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
    // Retries because destroying an editor tears its file watcher down
    // asynchronously, and Windows keeps a directory non-empty until the last
    // handle on a child closes -- `force` only swallows ENOENT, not ENOTEMPTY.
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const scopeName = () => editor.getGrammar().scopeName;
  const dispatch = (command) => lumine.commands.dispatch(lumine.views.getView(editor), command);

  function addProvider(consume, overrides = {}) {
    const provider = {
      priority: 1,
      packageName: "code-format-spec",
      get grammarScopes() {
        return [scopeName()];
      },
      ...overrides,
    };
    disposables.push(mainModule[consume](provider));
    return provider;
  }

  for (const reason of ["command", "save"]) {
    it(`keeps the reading position when a complete format plan is applied by ${reason}`, async () => {
      const source = Array.from({ length: 240 }, (_, row) => `row ${row}`).join("\n");
      const text = `${source}!`;
      editor.setText(source);
      addProvider("consumeCodeFormatFile", {
        formatEntireFile: (_, { isCurrent }) => ({
          text,
          edits: editor.getBuffer().getChangesToText(text),
          isCurrent,
        }),
      });
      const element = editor.getElement();
      element.style.height = "300px";
      element.setUpdatedSynchronously(false);
      editor.setCursorBufferPosition([0, 0], { autoscroll: false });
      const component = element.getComponent();
      component.updateSync();
      const row = editor.screenPositionForBufferPosition([96, 0]).row;
      const scrollTop = component.pixelPositionAfterBlocksForRow(row) + 2.5;
      element.setScrollTop(scrollTop);
      component.updateSync();
      expect(element.getScrollTop()).toBe(scrollTop);

      if (reason === "save") {
        lumine.config.set("code-format.formatOnSave", true, { scopeSelector: `.${scopeName()}` });
        await editor.save();
      } else {
        await dispatch("code-format:format-code");
      }
      component.updateSync();

      expect(editor.getText()).toBe(text);
      expect(editor.getCursorBufferPosition()).toEqual([0, 0]);
      expect(element.getScrollTop()).toBe(scrollTop);
    });
  }

  describe("activation", () => {
    it("watches editors that are already open when the package activates", async () => {
      // observeTextEditors fires synchronously for the existing editor while
      // the manager is still constructing.
      await lumine.packages.deactivatePackage("code-format");
      const pack = await lumine.packages.activatePackage(packageRoot);
      mainModule = pack.mainModule;

      lumine.config.set("code-format.formatOnSave", true, { scopeSelector: `.${scopeName()}` });
      addProvider("consumeCodeFormatOnSave", {
        formatOnSave: () =>
          Promise.resolve([
            {
              oldRange: [
                [0, 0],
                [0, 3],
              ],
              newText: "def",
            },
          ]),
      });
      await editor.save();
      expect(editor.getText()).toBe("def\n");
    });
  });

  describe("the format-code command", () => {
    it("applies file-provider edits bottom-up as a single undo step", async () => {
      // The first edit changes the line length; only a bottom-up application
      // inside one transaction leaves both target ranges valid.
      addProvider("consumeCodeFormatFile", {
        formatEntireFile: () =>
          Promise.resolve([
            {
              oldRange: [
                [0, 0],
                [0, 1],
              ],
              newText: "XY",
            },
            {
              oldRange: [
                [0, 2],
                [0, 3],
              ],
              newText: "Z",
            },
          ]),
      });
      await dispatch("code-format:format-code");
      expect(editor.getText()).toBe("XYbZ\n");
      editor.undo();
      expect(editor.getText()).toBe("abc\n");
    });

    it("formats only the selection through a range provider", async () => {
      editor.setText("aaa bbb ccc\n");
      let receivedRange = null;
      addProvider("consumeCodeFormatRange", {
        formatCode: (item, range) => {
          receivedRange = range.copy();
          return Promise.resolve([
            {
              oldRange: [range.start, range.end],
              newText: item.getTextInBufferRange(range).toUpperCase(),
            },
          ]);
        },
      });
      editor.setSelectedBufferRange([
        [0, 4],
        [0, 7],
      ]);
      await dispatch("code-format:format-code");
      expect(
        receivedRange.isEqual([
          [0, 4],
          [0, 7],
        ]),
      ).toBe(true);
      expect(editor.getText()).toBe("aaa BBB ccc\n");
    });

    it("runs only the highest-priority provider by default", async () => {
      const low = jasmine.createSpy("low").and.resolveTo([]);
      const high = jasmine.createSpy("high").and.resolveTo([
        {
          oldRange: [
            [0, 0],
            [0, 3],
          ],
          newText: "def",
        },
      ]);
      addProvider("consumeCodeFormatFile", { priority: 1, formatEntireFile: low });
      addProvider("consumeCodeFormatFile", { priority: 2, formatEntireFile: high });
      await dispatch("code-format:format-code");
      expect(high).toHaveBeenCalled();
      expect(low).not.toHaveBeenCalled();
      expect(editor.getText()).toBe("def\n");
    });

    it("discards stale edits without formatting the user's newer text", async () => {
      let calls = 0;
      const resolvers = [];
      addProvider("consumeCodeFormatFile", {
        formatEntireFile: () => {
          calls++;
          return new Promise((resolve) => resolvers.push(resolve));
        },
      });
      const dispatched = dispatch("code-format:format-code");
      await until(() => resolvers.length === 1, "first provider call");

      // A request belongs to the user's original text; a stale request never
      // starts a new formatting operation against a later edit.
      editor.getBuffer().append("zzz");
      resolvers[0]([
        {
          oldRange: [
            [0, 0],
            [0, 3],
          ],
          newText: "def",
        },
      ]);
      await dispatched;
      expect(calls).toBe(1);
      expect(editor.getText()).not.toContain("def");
      expect(editor.getText()).toContain("zzz");
    });
  });

  describe("format on save", () => {
    it("applies on-save edits before the buffer hits the disk, per-language scoped", async () => {
      // Enabled only for this grammar; the global default stays off.
      lumine.config.set("code-format.formatOnSave", true, { scopeSelector: `.${scopeName()}` });
      expect(lumine.config.get("code-format.formatOnSave")).toBe(false);
      addProvider("consumeCodeFormatOnSave", {
        formatOnSave: () =>
          Promise.resolve([
            {
              oldRange: [
                [0, 0],
                [0, 3],
              ],
              newText: "def",
            },
          ]),
      });
      await editor.save();
      expect(editor.getText()).toBe("def\n");
      expect(fs.readFileSync(filePath, "utf8")).toBe("def\n");
    });

    it("lets the save proceed unformatted when the provider misses the timeout", async () => {
      lumine.config.set("code-format.formatOnSave", true, { scopeSelector: `.${scopeName()}` });
      addProvider("consumeCodeFormatOnSave", {
        formatOnSave: () => new Promise(() => {}),
      });
      const start = Date.now();
      await editor.save();
      expect(Date.now() - start).toBeGreaterThanOrEqual(saveTimeout - 50);
      expect(editor.getText()).toBe("abc\n");
      expect(fs.readFileSync(filePath, "utf8")).toBe("abc\n");
    });
  });

  describe("format on type", () => {
    it("formats around the cursor after the buffer stops changing", async () => {
      lumine.config.set("code-format.formatOnType", true, { scopeSelector: `.${scopeName()}` });
      const typePath = path.join(tempDir, "ontype.txt");
      fs.writeFileSync(typePath, "");
      const typeEditor = await lumine.workspace.open(typePath);

      let receivedCharacter = null;
      addProvider("consumeCodeFormatOnType", {
        keepCursorPosition: false,
        formatAtPosition: (item, position, character) => {
          receivedCharacter = character;
          return Promise.resolve([
            {
              oldRange: [
                [0, 0],
                [0, 1],
              ],
              newText: "A",
            },
          ]);
        },
      });

      typeEditor.insertText("a");
      await until(() => typeEditor.getText() === "A", "on-type edits applied");
      expect(receivedCharacter).toBe("a");
    });

    it("uses a substitute pair classifier only while its service is connected", async () => {
      lumine.config.set("code-format.formatOnType", true, { scopeSelector: `.${scopeName()}` });
      const buffer = editor.getBuffer();
      const classify = jasmine
        .createSpy("pair classifier")
        .and.callFake((source, change) => source === buffer && change.newText === "⟦⟧");
      const lease = lumine.packages.serviceHub.provide("bracket-matcher", "1.0.0", {
        isAutomaticPairInsertion: classify,
      });
      disposables.push(lease);
      const formatAtPosition = jasmine.createSpy("formatAtPosition").and.returnValue([]);
      addProvider("consumeCodeFormatOnType", { formatAtPosition });

      async function insertAndSettle(text) {
        const stopped = new Promise((resolve) => {
          const subscription = buffer.onDidStopChanging(() => {
            subscription.dispose();
            resolve();
          });
        });
        await editor.insertText(text);
        await stopped;
      }

      await insertAndSettle("abc");
      expect(classify).toHaveBeenCalledTimes(1);
      expect(formatAtPosition).not.toHaveBeenCalled();

      await insertAndSettle("⟦⟧");
      expect(classify).toHaveBeenCalledTimes(2);
      expect(formatAtPosition).toHaveBeenCalledTimes(1);
      expect(formatAtPosition.calls.mostRecent().args[2]).toBe("⟧");

      lease.dispose();
      await insertAndSettle("⟦⟧");
      expect(classify).toHaveBeenCalledTimes(2);
      expect(formatAtPosition).toHaveBeenCalledTimes(1);

      await insertAndSettle(";");
      expect(formatAtPosition).toHaveBeenCalledTimes(2);
      expect(formatAtPosition.calls.mostRecent().args[2]).toBe(";");
    });
  });
});
