const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const { Icon } = require("lumine");
const currentPackageRequire = require("../helpers/current-package-require");

describe("code-format item actions", () => {
  let observedList, list, iconRegistration, observedFiles, ObservedFilesList;

  beforeEach(async () => {
    window.attachToDOM(lumine.views.getView(lumine.workspace));
    const pack = await lumine.packages.activatePackage("code-format");
    const requireCurrent = currentPackageRequire(pack);
    observedFiles = requireCurrent("./lib/observed-files");
    ObservedFilesList = requireCurrent("./lib/observed-list");

    observedList = new ObservedFilesList();
    list = observedList.selectList;
  });

  afterEach(async () => {
    iconRegistration?.dispose();
    await observedList.destroy();
    observedFiles.clearObserved();
    await lumine.packages.deactivatePackage("code-format");
  });

  it("routes observed file paths through the shared icon registry", async () => {
    const filePath = path.join(os.tmpdir(), "code-format-item-actions.js");
    observedFiles.setObserved(filePath, true);
    const renderedList = new ObservedFilesList();
    await renderedList.update();
    const line = renderedList.selectList.getElement().querySelector(".primary-line");
    assert.ok(line.classList.contains("icon-file-text"));

    iconRegistration = lumine.icons.addProvider(
      {
        id: "code-format-observed-files-spec",
        handles: ["path"],
        usesContext: true,
        iconFor(target) {
          return target.context === "code-format-observed-files"
            ? Icon.classes(["icon-flame"])
            : null;
        },
      },
      { priority: 100 },
    );
    assert.ok(line.classList.contains("icon-flame"));
    await renderedList.destroy();
  });

  it("derives its item and list actions from command registrations and the keymap", async () => {
    const filePath = path.join(os.tmpdir(), "code-format-item-actions.js");
    observedFiles.setObserved(filePath, true);
    observedList.selectListHost.getPanel();
    await observedList.update();
    const actions = list.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));

    assert.deepEqual(
      actions.map((action) => action.command),
      [
        "code-format:open-selected-file",
        "code-format:open",
        "code-format:open-external",
        "code-format:show-in-folder",
        "code-format:unobserve-selected-file",
        "code-format:clear-all-observed-files",
        "select-list:toggle-keep-open",
      ],
    );

    const open = byCommand.get("code-format:open-selected-file");
    assert.equal(open.name, "Open Selected File");
    assert.equal(
      open.description,
      "Open the selected observed file, reusing its pane if it is already open.",
    );
    assert.equal(open.primary, true);
    assert.equal(open.context, "item");

    const unobserve = byCommand.get("code-format:unobserve-selected-file");
    assert.equal(unobserve.name, "Unobserve Selected File");
    assert.equal(
      unobserve.description,
      "Stop formatting the selected file on save and drop it from this list.",
    );
    assert.deepEqual(unobserve.keystrokes, [process.platform === "darwin" ? "cmd-d" : "ctrl-d"]);
    // Resolve at the query editor: an ancestor binding loses to select-word.
    assert.equal(
      lumine.keymaps.findKeyBindings({
        target: list.getQueryEditor().getElement(),
        keystrokes: unobserve.keystrokes[0],
      })[0]?.command,
      "code-format:unobserve-selected-file",
    );
    assert.equal(unobserve.context, "item");

    const clear = byCommand.get("code-format:clear-all-observed-files");
    assert.equal(clear.description, "Stop formatting every file that was set to format on save.");
    assert.deepEqual(clear.keystrokes, []);
    assert.equal(clear.context, "dialog");
    assert.equal(clear.tone, "danger");
    assert.equal(list.getItemId({ filePath }), filePath);
  });

  it("keeps list actions without a selection and hides Clear All when the source is empty", async () => {
    const filePath = path.join(os.tmpdir(), "code-format-item-actions.js");
    observedFiles.setObserved(filePath, true);
    await observedList.update();
    list.setItems([]);

    assert.deepEqual(
      list.getAvailableActions().map((action) => action.command),
      ["code-format:clear-all-observed-files", "select-list:toggle-keep-open"],
    );

    observedFiles.clearObserved();
    await observedList.update();
    assert.deepEqual(
      list.getAvailableActions().map(({ command }) => command),
      ["select-list:toggle-keep-open"],
    );
  });

  for (const keepOpen of [false, true]) {
    it(`removes the last observed file with keep-open mode ${keepOpen}`, async () => {
      observedFiles.setObserved(path.join(os.tmpdir(), "last-observed.js"), true);
      await observedList.show();
      await list.setKeepOpen(keepOpen);

      await list.runAction("code-format:unobserve-selected-file");

      assert.equal(observedFiles.getObservedCount(), 0);
      assert.deepEqual(list.getItems(), []);
      assert.equal(observedList.selectListHost.isVisible(), keepOpen);
    });
  }

  it("shows the actions as a flow step and runs one against the master list", async () => {
    // Two observed files, so removing one keeps the list open.
    const fileA = path.join(os.tmpdir(), "code-format-item-actions-a.js");
    const fileB = path.join(os.tmpdir(), "code-format-item-actions-b.js");
    observedFiles.setObserved(fileA, true);
    observedFiles.setObserved(fileB, true);
    await observedList.show();

    await observedList.selectListHost.showActions();

    assert.deepEqual(lumine.workspace.getModalTrail(), ["Observed Files", "Actions"]);

    lumine.workspace.popModal();
    await list.runAction("code-format:unobserve-selected-file");

    assert.equal(observedFiles.getObservedCount(), 1);
    assert.ok(observedList.selectListHost.isVisible());
  });
});
