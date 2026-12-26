const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("format on save window context", () => {
  let provider;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    await lumine.packages.activatePackage("code-format");
    lumine.config.set("code-format.showInStatusBar", true);
  });
  afterEach(async () => {
    provider?.dispose();
    provider = null;
    await lumine.workspace.discardEditorWindows();
  });
  it("changes the policy for the invoking window's editor instead of another globally active view", async (t) => {
    const workspace = lumine.workspace;
    const main = workspace.getMainWindow();
    const editor = await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const other = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(other, { activatePane: true });
    const module = lumine.packages.getActivePackage("code-format").mainModule;
    const toggle = t.mock.method(module.policy, "toggle", () => {});
    main.getElement().querySelector(".code-format-save-status").click();
    assert.deepEqual(
      toggle.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    toggle.mock.resetCalls();
    extra.getElement().querySelector(".code-format-save-status").click();
    assert.deepEqual(
      toggle.mock.calls.map((call) => call.arguments),
      [[other]],
    );
  });
  it("formats and lists providers for the window selected through its status menu", async (t) => {
    const workspace = lumine.workspace;
    await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const other = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(other, { activatePane: true });
    const main = lumine.packages.getActivePackage("code-format").mainModule;
    provider = main.manager.addFileProvider({ canFormat: () => true, formatEntireFile() {} });
    const format = t.mock.method(main.manager, "formatEditor", async () => true);
    const resolve = t.mock.method(main.manager, "resolveEditor");
    const tile = extra.getElement().querySelector(".code-format-save-status");
    assert.equal(lumine.commands.canDispatch(tile, "code-format:format-code"), false);
    await lumine.commands.dispatch(other.element, "code-format:format-code");
    assert.deepEqual(
      format.mock.calls.map((call) => call.arguments),
      [[other]],
    );
    await lumine.commands.dispatch(other.element, "code-format:list-providers");
    assert.equal(resolve.mock.calls.at(-1).result, other);
  });
  it("shows the actual formatting shortcut and policy of the invoking window", async () => {
    const workspace = lumine.workspace;
    const mainWindow = workspace.getMainWindow();
    const editor = await workspace.open();
    editor.getBuffer().setPath(__filename);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.getElement().focus();
    await lumine.packages.activatePackage("language-json");
    const extra = await workspace.openEditorWindow({ show: false });
    const other = workspace.buildTextEditor();
    other.getBuffer().setPath(__filename + ".json");
    other.setGrammar(lumine.grammars.grammarForScopeName("source.json"));
    extra.getEditorContainer().getActivePane().activateItem(other, { activatePane: true });
    other.getElement().focus();
    const main = lumine.packages.getActivePackage("code-format").mainModule;
    lumine.config.set("code-format.formatOnSave", true, { scopeSelector: ".source.json" });
    main.toggleObserved(other);
    assert.equal(workspace.getActiveTextEditor(), other);
    const ownMenu = lumine.contextMenu.templateForElement(
      mainWindow.getElement().querySelector(".code-format-save-status"),
    );
    const otherMenu = lumine.contextMenu.templateForElement(
      extra.getElement().querySelector(".code-format-save-status"),
    );
    const command = (items, name) => items.find((item) => item.command === "code-format:" + name);
    const label = process.platform === "darwin" ? "⌘K ⇧C" : "Ctrl+K Shift+C";
    assert.equal(command(ownMenu, "format-code").keyBindingLabel, label);
    assert.equal(command(otherMenu, "format-code").keyBindingLabel, label);
    assert.equal(command(ownMenu, "toggle-format-on-save").checked, false);
    assert.equal(command(otherMenu, "toggle-format-on-save").checked, true);
    assert.equal(command(ownMenu, "toggle-observed").checked, false);
    assert.equal(command(otherMenu, "toggle-observed").checked, true);
    const pdfElement = document.createElement("div");
    pdfElement.tabIndex = -1;
    const item = {
      filePath: __filename.replace(/\.js$/, ".pdf"),
      getTitle: () => "PDF",
      getElement: () => pdfElement,
    };
    mainWindow.getEditorContainer().getActivePane().activateItem(item);
    pdfElement.focus();
    const noEditorMenu = lumine.contextMenu.templateForElement(
      mainWindow.getElement().querySelector(".code-format-save-status"),
    );
    assert.equal(command(noEditorMenu, "format-code").keyBindingLabel, undefined);
    assert.equal(command(noEditorMenu, "format-code").enabled, false);
    assert.equal(command(noEditorMenu, "toggle-format-on-save").checked, false);
    assert.equal(command(noEditorMenu, "toggle-observed").checked, false);
    await mainWindow.getEditorContainer().getActivePane().destroyItem(item);
  });
  it("shows user-assigned editor shortcuts for actions without default bindings", async () => {
    const workspace = lumine.workspace;
    const mainWindow = workspace.getMainWindow();
    const editor = await workspace.open();
    editor.getBuffer().setPath(__filename);
    editor.getElement().classList.add("code-format-user-shortcuts");
    editor.getElement().focus();
    const commands = ["toggle-format-on-save", "toggle-observed", "list-providers"];
    const userBindings = lumine.keymaps.add("code-format-status-user-shortcuts", {
      "lumine-text-editor.code-format-user-shortcuts:not([mini])": {
        f9: "code-format:toggle-format-on-save",
        f10: "code-format:toggle-observed",
        f11: "code-format:list-providers",
      },
    });
    try {
      const extra = await workspace.openEditorWindow({ show: false });
      const other = workspace.buildTextEditor();
      extra.getEditorContainer().getActivePane().activateItem(other, { activatePane: true });
      other.getElement().focus();
      assert.equal(workspace.getActiveTextEditor(), other);
      const menu = (editorWindow) =>
        lumine.contextMenu.templateForElement(
          editorWindow.getElement().querySelector(".code-format-save-status"),
        );
      const row = (items, command) =>
        items.find((item) => item.command === "code-format:" + command);
      const ownMenu = menu(mainWindow);
      const otherMenu = menu(extra);
      for (const [index, command] of commands.entries()) {
        assert.equal(row(ownMenu, command).keyBindingLabel, "F" + (9 + index));
        assert.equal(row(otherMenu, command).keyBindingLabel, undefined);
      }
      const element = document.createElement("div");
      element.tabIndex = -1;
      const pdf = {
        filePath: __filename + ".pdf",
        getTitle: () => "PDF",
        getElement: () => element,
      };
      const pane = mainWindow.getEditorContainer().getActivePane();
      pane.activateItem(pdf);
      element.focus();
      const pdfMenu = menu(mainWindow);
      for (const command of commands)
        assert.equal(row(pdfMenu, command).keyBindingLabel, undefined);
      await pane.destroyItem(pdf);
    } finally {
      userBindings.dispose();
    }
  });
  it("formats the embedded editor offered by the active document", async (t) => {
    const workspace = lumine.workspace;
    const editor = workspace.buildTextEditor();
    const element = document.createElement("div");
    const item = {
      getTitle: () => "Embedded source",
      getElement: () => element,
      getActiveEmbeddedTextEditor: () => editor,
    };
    workspace.getActivePane().activateItem(item);
    element.appendChild(editor.element);
    const main = lumine.packages.getActivePackage("code-format").mainModule;
    provider = main.manager.addFileProvider({ canFormat: () => true, formatEntireFile() {} });
    const format = t.mock.method(main.manager, "formatEditor", async () => true);
    await lumine.commands.dispatch(editor.element, "code-format:format-code");
    assert.deepEqual(
      format.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    workspace.getActivePane().destroyItem(item);
    editor.destroy();
  });
});
