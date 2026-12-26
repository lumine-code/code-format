const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Code Format command availability", () => {
  let main, editor, provider;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("code-format")).mainModule;
    editor = await lumine.workspace.open();
  });
  afterEach(async () => {
    provider?.dispose();
    editor.destroy();
    await lumine.packages.deactivatePackage("code-format");
    provider = null;
  });
  it("declines an unsaved observed-file toggle", () => {
    assert.equal(lumine.commands.canDispatch(editor.element, "code-format:toggle-observed"), false);
  });
  it("refreshes all menu aliases when observed files change outside command dispatch", (t) => {
    const currentPackageRequire = require("../helpers/current-package-require");
    const observedFiles = currentPackageRequire(lumine.packages.getActivePackage("code-format"))(
      "./lib/observed-files",
    );
    editor.getBuffer().setPath(__filename);
    const invalidate = t.mock.method(lumine.commands, "invalidateAvailability");
    const state = () =>
      lumine.commands.getCommandState("code-format:toggle-observed", { target: editor.element });

    observedFiles.setObserved(__filename, true);
    assert.ok(
      invalidate.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, []),
      ),
    );
    assert.deepEqual(state(), { type: "checkbox", checked: true });
    invalidate.mock.resetCalls();
    observedFiles.clearObserved();
    assert.ok(
      invalidate.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, []),
      ),
    );
    assert.deepEqual(state(), { type: "checkbox", checked: false });
  });
  it("uses provider metadata without calling its expensive capability probe", (t) => {
    const selections = t.mock.method(editor, "getSelectedBufferRanges");
    assert.equal(lumine.commands.canDispatch(editor.element, "code-format:format-code"), false);
    assert.equal(selections.mock.callCount(), 0);
    const canFormat = t.mock.fn(async () => true);
    provider = main.manager.addFileProvider({ canFormat, formatEntireFile() {} });
    assert.equal(lumine.commands.canDispatch(editor.element, "code-format:format-code"), true);
    assert.equal(canFormat.mock.callCount(), 0);
    editor.setText("one\ntwo");
    editor.setSelectedBufferRange([
      [0, 0],
      [0, 2],
    ]);
    assert.equal(lumine.commands.canDispatch(editor.element, "code-format:format-code"), false);
    assert.equal(canFormat.mock.callCount(), 0);
    editor.selectAll();
    assert.equal(lumine.commands.canDispatch(editor.element, "code-format:format-code"), true);
  });
});
