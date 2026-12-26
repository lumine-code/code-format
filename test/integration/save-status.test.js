const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const windowService = require("../helpers/window-service");
const currentPackageRequire = require("../helpers/current-package-require");
describe("formatting save status", () => {
  let main, observedFiles;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("code-format");
    main = pack.mainModule;
    observedFiles = currentPackageRequire(pack)("./lib/observed-files");
  });
  afterEach(() => {
    observedFiles.clearObserved();
  });
  it("constructs optional tiles on demand and disposes the service edge", (t) => {
    lumine.config.set("code-format.showInStatusBar", true);
    const tiles = [];
    const statusBar = {
      addLeftTile: () => {
        const tile = { destroy: t.mock.fn() };
        tiles.push(tile);
        return tile;
      },
      addRightTile: () => {
        const tile = { destroy: t.mock.fn() };
        tiles.push(tile);
        return tile;
      },
    };
    const registration = main.consumeStatusBar(windowService(statusBar));
    assert.equal(tiles.length, 1);
    observedFiles.setObserved(__filename, true);
    assert.equal(tiles.length, 2);
    registration.dispose();
    assert.equal(
      tiles.every((tile) => tile.destroy.mock.callCount() === 1),
      true,
    );
  });
  it("releases an editor observer returned after its synchronous callback retires the view", (t) => {
    const SaveStatus = currentPackageRequire(lumine.packages.getActivePackage("code-format"))(
      "./lib/save-status",
    );
    const container = lumine.workspace.getMainWindow().getEditorContainer();
    const observe = container.observeActiveEmbeddedTextEditor.bind(container);
    const returned = [];
    t.mock.method(container, "observeActiveEmbeddedTextEditor", (callback) => {
      const subscription = observe(callback);
      t.mock.method(subscription, "dispose");
      returned.push(subscription);
      return subscription;
    });
    class RetiringStatus extends SaveStatus {
      watchEditor(editor) {
        super.watchEditor(editor);
        this.dispose();
      }
    }
    const tile = { destroy: t.mock.fn() };
    lumine.config.set("code-format.showInStatusBar", true);
    const view = new RetiringStatus({ addLeftTile: () => tile }, main.policy, {
      context: { editorContainer: container },
      isCurrent: () => true,
      dispatch() {},
    });
    assert.equal(returned.length, 1);
    assert.equal(returned[0].dispose.mock.callCount(), 1);
    assert.equal(tile.destroy.mock.callCount(), 1);
    view.dispose();
    assert.equal(returned[0].dispose.mock.callCount(), 1);
  });
  it("observes and renders the initial editor once and retains its subscriptions on a repeat", async (t) => {
    const editor = await lumine.workspace.open();
    lumine.config.set("code-format.showInStatusBar", true);
    const policy = t.mock.method(main.policy, "shouldFormat");
    const grammar = t.mock.method(editor, "onDidChangeGrammar");
    const path = t.mock.method(editor, "onDidChangePath");
    const statusBar = {
      addLeftTile: () => ({ destroy() {} }),
      addRightTile: () => ({ destroy() {} }),
    };
    const registration = main.consumeStatusBar(windowService(statusBar));
    try {
      const view = main.statusConnections.get(statusBar).view;
      view.watchEditor(editor);
      view.watchEditor(editor);
      assert.deepEqual(
        policy.mock.calls.map((call) => call.arguments),
        [[editor]],
      );
      assert.equal(grammar.mock.callCount(), 1);
      assert.equal(path.mock.callCount(), 1);
      assert.equal(view.element.textContent, "Format on Save: Off");
      observedFiles.setObserved(__filename, true);
      assert.ok(view.observedView.getElement().textContent.includes("Formatting (1)"));
    } finally {
      registration.dispose();
      editor.destroy();
    }
  });
  it("updates the current file after scoped policy and path changes", async () => {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(__filename);
    lumine.config.set("code-format.showInStatusBar", true);
    let item;
    const registration = main.consumeStatusBar(
      windowService({
        addLeftTile(options) {
          item = options.item;
          return { destroy() {} };
        },
        addRightTile() {
          return { destroy() {} };
        },
      }),
    );
    assert.equal(item.textContent, "Format on Save: Off");
    main.policy.toggle(editor);
    assert.equal(item.textContent, "Format on Save");
    lumine.config.set("code-format.excludedGlobs", ["*.js"], {
      scopeSelector: `.${editor.getGrammar().scopeName}`,
    });
    assert.equal(item.textContent, "Format on Save: Off");
    editor.getBuffer().setPath(__filename.replace(/\.js$/, ".txt"));
    assert.equal(item.textContent, "Format on Save");
    registration.dispose();
    editor.destroy();
  });
  it("shows every action and reads each checkbox independently when the menu opens", async (t) => {
    const tooltips = t.mock.method(lumine.tooltips, "add");
    const editor = await lumine.workspace.open();
    editor.element.focus();
    editor.getBuffer().setPath(__filename);
    lumine.config.set("code-format.showInStatusBar", true);
    let item;
    const registration = main.consumeStatusBar(
      windowService({
        addLeftTile(options) {
          item = options.item;
          return { destroy() {} };
        },
        addRightTile() {
          return { destroy() {} };
        },
      }),
    );
    const menu = () => lumine.contextMenu.templateForElement(item);
    assert.deepEqual(
      menu()
        .filter((entry) => entry.command)
        .map((entry) => entry.command),
      [
        "code-format:format-code",
        "code-format:toggle-format-on-save",
        "code-format:toggle-observed",
        "code-format:observed-files",
        "code-format:list-providers",
      ],
    );
    const options = tooltips.mock.calls.find((call) => call.arguments[0] === item).arguments[1];
    assert.equal(options.keyBindingCommand, "code-format:toggle-format-on-save");
    assert.equal(options.keyBindingTarget(), editor.getElement());
    assert.equal(options.html, false);
    assert.equal(options.keyBindingExtra, undefined);
    assert.equal(options.title(), "Format on save disabled. Toggle for this language.");
    observedFiles.setObserved(__filename, true);
    const entries = menu();
    assert.equal(
      entries.find((entry) => entry.command === "code-format:toggle-observed").checked,
      true,
    );
    assert.equal(
      entries.find((entry) => entry.command === "code-format:toggle-format-on-save").checked,
      false,
    );
    registration.dispose();
    editor.destroy();
  });
  it("keeps right-click free of side effects and dispatches middle-click formatting", async (t) => {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(__filename);
    lumine.config.set("code-format.showInStatusBar", true);
    const items = [];
    const addTile = (options) => {
      items.push(options.item);
      return { destroy() {} };
    };
    const registration = main.consumeStatusBar(
      windowService({ addLeftTile: addTile, addRightTile: addTile }),
    );
    observedFiles.setObserved(__filename, true);
    const dispatch = t.mock.method(lumine.commands, "dispatch", async () => {});
    for (const item of items) {
      item.remove();
      item.dispatchEvent(new MouseEvent("mousedown", { button: 2, bubbles: true }));
      const event = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true });
      item.dispatchEvent(event);
      assert.equal(event.defaultPrevented, false);
    }
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(observedFiles.isObserved(__filename), true);
    items[0].dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true }));
    assert.deepEqual(
      dispatch.mock.calls.map((call) => call.arguments),
      [[editor.element, "code-format:format-code"]],
    );
    assert.deepEqual(
      lumine.contextMenu
        .templateForElement(items[1])
        .filter((entry) => entry.command)
        .map((entry) => entry.command),
      ["code-format:observed-files", "code-format:clear-all-observed-files"],
    );
    registration.dispose();
    editor.destroy();
  });
});
