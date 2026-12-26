const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Formatting read-only editors", () => {
  let editor, main, lease;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, () => Promise.resolve());
    t.mock.method(lumine.application, "openWindow", () => Promise.resolve());
    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("code-format")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("start");
  });

  afterEach(() => {
    lease?.dispose();
    editor?.destroy();
    editor = main = lease = null;
  });

  function provide(format) {
    lease = lumine.packages.serviceHub.provide("code-format.file", "1.0.0", {
      packageName: "owned-formatter",
      grammarScopes: [editor.getGrammar().scopeName],
      formatEntireFile: format,
    });
  }
  const edits = () => [
    {
      oldRange: [
        [0, 0],
        [0, 5],
      ],
      newText: "formatted",
    },
  ];

  it("preserves a read-only editor when the formatting command is dispatched", async (t) => {
    provide(async () => edits());
    editor.setReadOnly(true);
    const format = t.mock.method(main.manager, "formatCommand");
    lumine.commands.dispatch(editor.getElement(), "code-format:format-code");
    assert.equal(lumine.commands.canDispatch(editor.element, "code-format:format-code"), false);
    assert.equal(lumine.commands.canDispatch(editor.element, "code-format:list-providers"), true);
    assert.deepEqual(
      lumine.keymaps.findKeyBindings({
        target: editor.element,
        command: "code-format:format-code",
      }),
      [],
    );
    assert.equal(format.mock.callCount(), 0);
    assert.equal(editor.getText(), "start");
  });

  it("discards an in-flight formatter result when its editor becomes read-only", async () => {
    let finish;
    provide(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const result = main.manager.formatEditor(editor);
    await waitForFrames(() => typeof finish === "function");
    editor.setReadOnly(true);
    finish(edits());
    await result;
    assert.equal(editor.getText(), "start");
  });
});
