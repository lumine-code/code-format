const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");
const currentPackageRequire = require("../helpers/current-package-require");

describe("code-format observed file opening gestures", () => {
  let list, host, model, external, scratch, selectedPath, rootPath, items, leases;

  beforeEach(async (t) => {
    window.attachToDOM(lumine.workspace.getElement());
    scratch = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "code-format-observed-gestures-")),
    );
    selectedPath = path.join(scratch, "second.js");
    rootPath = path.join(scratch, "root.js");
    const firstPath = path.join(scratch, "first.js");
    for (const filePath of [firstPath, selectedPath, rootPath])
      fs.writeFileSync(filePath, "observed source\n");
    const pack = await lumine.packages.activatePackage("code-format");
    const ObservedList = currentPackageRequire(pack)("./lib/observed-list");
    items = [firstPath, selectedPath].map((filePath) => ({
      filePath,
      displayPath: path.basename(filePath),
      rootPath,
      rootDisplayPath: path.basename(rootPath),
      outputDisplayPath: "output.pdf",
    }));
    t.mock.method(ObservedList.prototype, "buildItems", () => items);
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    t.mock.method(lumine.shell, "openPath", async () => "");
    t.mock.method(lumine.shell, "showItemInFolder", async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    leases = new CompositeDisposable();
    await pack.mainModule.showObserved(lumine.workspace.getMainWindow());
    list = pack.mainModule.observedList;
    host = list.selectListHost;
    model = list.selectList;
    await model.selectItemById(items[0].filePath);
  });

  afterEach(async () => {
    leases?.dispose();
    await list.destroy();
    await lumine.packages.deactivatePackage("launcher");
    await lumine.packages.deactivatePackage("open-external");
    await lumine.packages.deactivatePackage("code-format");
    for (const pane of lumine.workspace.getPanes()) {
      for (const item of [...pane.getItems()]) {
        const itemPath = item.getPath?.() ?? item.getURI?.();
        if (itemPath?.startsWith(scratch + path.sep)) await pane.destroyItem(item);
      }
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Observed fixture escaped its temporary root");
    // Keep the renderer event loop available while Windows releases file
    // handles; synchronous retries can block the remaining teardown work.
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function rowFor(filePath) {
    const index = model.getDisplayedItems().findIndex((item) => item.filePath === filePath);
    return model.getElement().querySelectorAll('[role="option"]')[index];
  }

  function launcherService() {
    return {
      open: mock.fn(async () => {}),
      create: mock.fn(async () => {}),
    };
  }

  function provideLauncher(service) {
    const lease = lumine.packages.serviceHub.provide("launcher", "1.0.0", service);
    leases.add(lease);
    return lease;
  }

  it("selects the next filtered row when a refresh removes the selected file", async () => {
    items = [...items, { filePath: rootPath, displayPath: path.basename(rootPath) }];
    await list.update();
    await model.setQuery("js");
    const [first, selected, next] = model.getFilteredItems();
    await model.selectItemById(selected.filePath);

    items = items.filter((item) => item.filePath !== selected.filePath);
    await list.update();

    assert.deepEqual(model.getFilteredItems(), [first, next]);
    assert.equal(model.getSelectedItem(), next);
  });

  it("keeps the selection empty when the active filter has no results", async () => {
    await model.setQuery("no-such-observed-file-987654321");
    await assert.doesNotReject(list.update());
    assert.equal(model.getSelectedItem(), null);
  });

  it("preserves a newer query while an observed source update settles", async () => {
    await model.setQuery("first");
    const updating = list.update();
    await model.clearQuery();
    await updating;
    assert.equal(model.getQuery(), "");
    assert.equal(model.getSelectedItem(), items[0]);
  });

  it("owns failures from a refresh started by a file observer", async (t) => {
    await model.setQuery("first");
    t.mock.method(model, "matchInWorker", async () => {
      throw new Error("worker unavailable");
    });
    const unhandled = [];
    const onRejection = (event) => unhandled.push(event.reason?.message);
    window.addEventListener("unhandledrejection", onRejection);
    try {
      void list.update();
      await conditionPromise(() => model.getStatus()?.message === "worker unavailable");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
      await assert.rejects(list.update(), { message: "worker unavailable" });
    } finally {
      window.removeEventListener("unhandledrejection", onRejection);
    }
  });

  function nextAction() {
    return new Promise((resolve) => {
      const lease = model.onDidFinishAction((result) => {
        lease.dispose();
        resolve(result);
      });
    });
  }

  async function click(modifiers = {}) {
    const finished = nextAction();
    rowFor(selectedPath)
      .querySelector(".primary-line")
      .dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...modifiers }),
      );
    const result = await finished;
    await flushMicrotasks();
    return result;
  }

  it("pushes Launcher for the clicked source file instead of its compile root", async () => {
    const chooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    const result = await click({ altKey: true });
    assert.equal(result.status, "success");
    assert.equal(result.command, "code-format:open");
    const child = chooser.pickers.get(lumine.workspace.getMainWindow());
    assert.equal(child.context.path, selectedPath);
    assert.notEqual(child.context.path, rootPath);
    assert.equal(child.context.window, host.window);
    assert.equal(child.context.pane, host.window.getEditorContainer().getActivePane());
    assert.equal(child.host.isVisible(), true);
    assert.equal(host.isVisible(), false);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Observed Files", "Open"]);
    assert.equal(lumine.workspace.popModal(), true);
    await child.host.destroy();
    assert.equal(host.isVisible(), true);
    assert.equal(model.getSelectedItem().filePath, selectedPath);
  });

  it("opens the selected observed file through Alt-Enter", async () => {
    const service = launcherService();
    provideLauncher(service);
    const pane = host.window.getEditorContainer().getActivePane();
    const trail = lumine.workspace.getModalTrail();
    await model.selectItemById(selectedPath);
    const finished = nextAction();
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: model.getQueryEditor().getElement() });
    lumine.keymaps.handleKeyboardEvent(event);
    const result = await finished;
    assert.equal(result.status, "success");
    assert.equal(result.command, "code-format:open");
    assert.deepEqual(
      service.open.mock.calls.map((call) => call.arguments),
      [[{ path: selectedPath, pane }]],
    );
    assert.equal(host.isVisible(), true);
    assert.deepEqual(lumine.workspace.getModalTrail(), trail);
  });

  it("reports an unavailable Launcher in the observed list without activating it", async () => {
    assert.equal(lumine.packages.isPackageActive("launcher"), false);

    const result = await click({ altKey: true });

    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), {
      type: "error",
      message: "The Launcher package is not available.",
    });
    assert.equal(host.isVisible(), true);
    assert.equal(lumine.packages.isPackageActive("launcher"), false);
  });

  it("uses the latest live Launcher edge and releases duplicate deliveries independently", async () => {
    const original = launcherService();
    const replacement = launcherService();
    const first = provideLauncher(original);
    const second = provideLauncher(original);
    const latest = provideLauncher(replacement);
    const options = { path: selectedPath, pane: host.window.getEditorContainer().getActivePane() };

    first.dispose();
    await click({ altKey: true });
    assert.deepEqual(
      replacement.open.mock.calls.map((call) => call.arguments),
      [[options]],
    );
    assert.equal(original.open.mock.callCount(), 0);

    latest.dispose();
    await click({ altKey: true });
    assert.deepEqual(
      original.open.mock.calls.map((call) => call.arguments),
      [[options]],
    );

    second.dispose();
    const result = await click({ altKey: true });
    assert.equal(result.status, "error");
    assert.equal(original.open.mock.callCount(), 1);
    assert.equal(replacement.open.mock.callCount(), 1);
  });

  for (const pending of [false, true])
    it("keeps ordinary clicks on the default opener with previews " + pending, async (t) => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      const open = t.mock.method(lumine.workspace, "open");
      const result = await click();
      assert.equal(result.command, "code-format:open-selected-file");
      assert.equal(open.mock.calls.at(-1).arguments[0], selectedPath);
      assert.equal(open.mock.calls.at(-1).arguments[1].pending, pending);
      const editor = await open.mock.calls.at(-1).result;
      assert.equal(editor.getText(), "observed source\n");
      assert.equal(lumine.workspace.paneForItem(editor).getPendingItem() === editor, pending);
    });

  for (const [modifiers, method, command] of [
    [{ ctrlKey: true, altKey: true }, "openExternal", "open-external"],
    [{ altKey: true, shiftKey: true }, "showInFolder", "show-in-folder"],
  ])
    it("runs " + command + " exactly once for the clicked source file", async (t) => {
      const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
      const action = t.mock.method(external, method, async () => "");
      const result = await click(modifiers);
      assert.equal(result.status, "success");
      assert.equal(result.command, "code-format:" + command);
      assert.deepEqual(
        action.mock.calls.map((call) => call.arguments),
        [[selectedPath]],
      );
      assert.equal(workspaceOpen.mock.callCount(), 0);
      assert.deepEqual(lumine.workspace.getPaneItems(), []);
      assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    });

  it("uses the latest live Open External edge and releases duplicate deliveries independently", async (t) => {
    await lumine.packages.deactivatePackage("open-external");
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
    const original = {
      openExternal: t.mock.fn(async () => ""),
      showInFolder: t.mock.fn(async () => ""),
    };
    const replacement = {
      openExternal: t.mock.fn(async () => ""),
      showInFolder: t.mock.fn(async () => ""),
    };
    const hub = lumine.packages.serviceHub;
    const first = hub.provide("open-external", "1.0.0", original);
    const second = hub.provide("open-external", "1.0.0", original);
    const latest = hub.provide("open-external", "1.0.0", replacement);
    leases.add(first, second, latest);

    first.dispose();
    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    assert.deepEqual(
      replacement.openExternal.mock.calls.map((call) => call.arguments),
      [[selectedPath]],
    );
    assert.equal(original.openExternal.mock.callCount(), 0);

    latest.dispose();
    await list.show();
    assert.equal((await click({ altKey: true, shiftKey: true })).status, "success");
    assert.deepEqual(
      original.showInFolder.mock.calls.map((call) => call.arguments),
      [[selectedPath]],
    );
    assert.equal(replacement.showInFolder.mock.callCount(), 0);

    second.dispose();
    await list.show();
    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "error");
    assert.deepEqual(model.getStatus(), {
      type: "error",
      message: "The Open External service is not available.",
    });
    assert.equal(host.isVisible(), true);
    assert.equal(lumine.packages.isPackageActive("open-external"), false);
    assert.equal(workspaceOpen.mock.callCount(), 0);
    assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
  });

  it("lets Open External fall back to the system when a handler declines", async (t) => {
    const openExternal = t.mock.fn(async () => undefined);
    leases.add(external.registerHandler({ priority: 1, openExternal }));

    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    assert.deepEqual(
      openExternal.mock.calls.map((call) => call.arguments),
      [[selectedPath]],
    );
    assert.deepEqual(
      lumine.shell.openPath.mock.calls.map((call) => call.arguments),
      [[selectedPath]],
    );
  });

  it("retains native error state and the picker when a system action fails", async () => {
    lumine.shell.showItemInFolder.mock.mockImplementation(async () => {
      throw new Error("Reveal failed");
    });
    const result = await click({ altKey: true, shiftKey: true });
    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), { type: "error", message: "Reveal failed" });
    assert.equal(host.isVisible(), true);
  });

  it("removes row modifier handlers when filtering retires the row", async () => {
    const service = launcherService();
    provideLauncher(service);
    const retired = rowFor(selectedPath);
    await model.setQuery("first");
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      altKey: true,
    });
    retired.querySelector(".primary-line").dispatchEvent(event);
    await flushMicrotasks();
    assert.equal(event.defaultPrevented, false);
    assert.equal(service.open.mock.callCount(), 0);
  });

  it("binds the standard local Enter variants and advertises no F12 aliases", () => {
    const input = model.getQueryEditor().getElement();
    for (const [key, command] of [
      ["alt-enter", "open"],
      ["ctrl-alt-enter", "open-external"],
      ["alt-shift-enter", "show-in-folder"],
    ])
      assert.equal(
        lumine.keymaps.findKeyBindings({ target: input, keystrokes: key })[0]?.command,
        "code-format:" + command,
      );
    const actions = model.getAvailableActions();
    for (const command of ["open-external", "show-in-folder"]) {
      assert.equal(
        actions
          .find((action) => action.command === "code-format:" + command)
          .keystrokes.some((key) => key.includes("f12")),
        false,
      );
    }
  });

  for (const ctrlKey of [false, true])
    it(
      "uses " + (ctrlKey ? "Ctrl-Shift-click" : "Shift-click") + " only to select the clicked row",
      async (t) => {
        const service = launcherService();
        provideLauncher(service);
        const open = t.mock.method(lumine.workspace, "open");
        const actions = t.mock.fn();
        const lease = model.onDidFinishAction(actions);
        const event = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          shiftKey: true,
          ctrlKey,
        });
        rowFor(selectedPath).querySelector(".primary-line").dispatchEvent(event);
        await flushMicrotasks();
        lease.dispose();
        assert.equal(model.getSelectedItem().filePath, selectedPath);
        assert.equal(event.defaultPrevented, true);
        assert.equal(actions.mock.callCount(), 0);
        assert.equal(host.isVisible(), true);
        assert.equal(lumine.application.openWindow.mock.callCount(), 0);
        assert.equal(service.open.mock.callCount(), 0);
        assert.equal(open.mock.callCount(), 0);
        assert.equal(lumine.shell.openPath.mock.callCount(), 0);
        assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      },
    );

  it("exposes no Open Pending command or obsolete Enter alias", () => {
    const input = model.getQueryEditor().getElement();
    assert.equal(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "code-format:open-pending"),
      false,
    );
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"]) {
      assert.equal(
        lumine.keymaps
          .findKeyBindings({ target: input, keystrokes })
          .some((binding) => binding.command.startsWith("code-format:")),
        false,
      );
    }
  });
});
