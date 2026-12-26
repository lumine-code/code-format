const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const windowService = require("../helpers/window-service");
const currentPackageRequire = require("../helpers/current-package-require");
describe("Code Format runtime ownership", () => {
  let main, editor, hub, consumers, providers, bars, StatusBarView, cleanups, observedFiles;
  const statusTiles = (bar) =>
    bar.getLeftTiles().filter((tile) => tile.getItem().matches?.(".code-format-save-status"));
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    StatusBarView = lumine.packages.getActivePackage("status-bar").mainModule.statusBar.constructor;
    const pack = await lumine.packages.activatePackage("code-format");
    main = pack.mainModule;
    observedFiles = currentPackageRequire(pack)("./lib/observed-files");
    hub = new lumine.packages.serviceHub.constructor();
    consumers = [];
    providers = [];
    bars = [];
    cleanups = [];
    editor = await lumine.workspace.open();
    editor.setText("original");
  });
  afterEach(async () => {
    cleanups.forEach((cleanup) => cleanup());
    consumers.forEach((consumer) => consumer.dispose());
    providers.forEach((provider) => provider.dispose());
    await lumine.packages.deactivatePackage("code-format");
    editor.destroy();
    bars.forEach((bar) => bar.destroy());
  });
  function provide(service, value) {
    const provider = hub.provide(
      service,
      service === "status-bar" ? "2.0.0" : "1.0.0",
      service === "status-bar" ? windowService(value) : value,
    );
    providers.push(provider);
    return provider;
  }
  function consume(service, method) {
    consumers.push(
      hub.consume(service, service === "status-bar" ? "^2.0.0" : "^1.0.0", (value) =>
        main[method](value),
      ),
    );
  }
  function bar() {
    const value = new StatusBarView();
    bars.push(value);
    window.attachToDOM(value.element);
    return value;
  }
  function provider(method) {
    return {
      packageName: "owned-format",
      grammarScopes: [editor.getGrammar().scopeName],
      formatEntireFile: method,
    };
  }

  it("keeps each exact status payload's tiles until its final lease ends", () => {
    lumine.config.set("code-format.showInStatusBar", true);
    consume("status-bar", "consumeStatusBar");
    const a = bar(),
      b = bar();
    const firstA = provide("status-bar", a),
      secondA = provide("status-bar", a),
      edgeB = provide("status-bar", b);
    assert.equal(statusTiles(a).length, 1);
    assert.equal(statusTiles(b).length, 1);
    firstA.dispose();
    assert.equal(statusTiles(a).length, 1);
    edgeB.dispose();
    assert.equal(statusTiles(a).length, 1);
    secondA.dispose();
    assert.equal(statusTiles(a).length, 0);
  });

  it("does not rebuild a retired status view from a copied config callback", (t) => {
    lumine.config.set("code-format.showInStatusBar", false);
    const earlier = lumine.config.onDidChange("code-format.showInStatusBar", () =>
      main.deactivate(),
    );
    cleanups.push(() => earlier.dispose());
    const tooltips = t.mock.method(lumine.tooltips, "addComposite");
    cleanups.push(() => tooltips.mock.calls.forEach((call) => call.result?.dispose()));
    const value = bar();
    const lease = main.consumeStatusBar(windowService(value));
    cleanups.push(() => lease.dispose());

    lumine.config.set("code-format.showInStatusBar", true);

    assert.equal(statusTiles(value).length, 0);
  });

  it("does not rebuild a retired status view from copied observed-file callbacks", (t) => {
    lumine.config.set("code-format.showInStatusBar", true);
    const earlier = observedFiles.onDidChange(() => main.deactivate());
    cleanups.push(() => earlier.dispose());
    const tooltips = t.mock.method(lumine.tooltips, "addComposite");
    cleanups.push(() => tooltips.mock.calls.forEach((call) => call.result?.dispose()));
    const value = bar();
    const lease = main.consumeStatusBar(windowService(value));
    cleanups.push(() => lease.dispose());
    observedFiles.setObserved(__filename, true);
    assert.equal(statusTiles(value).length, 0);
  });

  it("retires status resources returned after deactivation during real tile allocation", (t) => {
    lumine.config.set("code-format.showInStatusBar", true);
    const value = bar();
    const add = value.addLeftTile.bind(value);
    t.mock.method(value, "addLeftTile", (options) => {
      const tile = add(options);
      main.deactivate();
      return tile;
    });
    const lease = main.consumeStatusBar(windowService(value));
    cleanups.push(() => lease.dispose());
    assert.equal(statusTiles(value).length, 0);
  });

  it("counts the outer lease before an inner same-payload lease ends during allocation", (t) => {
    lumine.config.set("code-format.showInStatusBar", true);
    const value = bar();
    const add = value.addLeftTile.bind(value);
    let nested = false;
    t.mock.method(value, "addLeftTile", (options) => {
      const tile = add(options);
      if (!nested) {
        nested = true;
        main.consumeStatusBar(windowService(value)).dispose();
      }
      return tile;
    });
    const lease = main.consumeStatusBar(windowService(value));
    cleanups.push(() => lease.dispose());
    assert.equal(statusTiles(value).length, 1);
    lease.dispose();
    assert.equal(statusTiles(value).length, 0);
  });

  for (const restore of [false, true]) {
    it(`follows a synchronous status config change during allocation (restore=${restore})`, (t) => {
      lumine.config.set("code-format.showInStatusBar", true);
      const value = bar();
      const add = value.addLeftTile.bind(value);
      let changed = false;
      t.mock.method(value, "addLeftTile", (options) => {
        const tile = add(options);
        if (!changed) {
          changed = true;
          lumine.config.set("code-format.showInStatusBar", false);
          if (restore) lumine.config.set("code-format.showInStatusBar", true);
        }
        return tile;
      });
      const lease = main.consumeStatusBar(windowService(value));
      cleanups.push(() => lease.dispose());
      assert.equal(statusTiles(value).length, restore ? 1 : 0);
      if (restore) assert.equal(statusTiles(value)[0].getItem().isConnected, true);
      lease.dispose();
      assert.equal(statusTiles(value).length, 0);
    });
  }

  it("discards a withdrawn formatter's late failure in the actual format command", async (t) => {
    let reject;
    const held = new Promise((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    const format = t.mock.fn(() => held);
    consume("code-format.file", "consumeCodeFormatFile");
    const edge = provide("code-format.file", provider(format));
    const command = t.mock.method(main.manager, "formatCommand");
    const errors = t.mock.method(lumine.notifications, "addError", () => {});
    const warnings = t.mock.method(lumine.notifications, "addWarning", () => {});
    lumine.commands.dispatch(editor.element, "code-format:format-code");
    await conditionPromise(() => format.mock.callCount() === 1);
    edge.dispose();
    reject(new Error("Retired formatter failure"));
    await command.mock.calls.at(-1).result;
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(warnings.mock.callCount(), 0);
    assert.equal(editor.getText(), "original");
  });

  it("does not call eligibility returned after its registration was retired", async (t) => {
    consume("code-format.file", "consumeCodeFormatFile");
    const eligibility = t.mock.fn(() => true);
    const value = provider(() => []);
    let edge;
    Object.defineProperty(value, "canFormat", {
      get() {
        edge.dispose();
        return eligibility;
      },
    });
    edge = provide("code-format.file", value);
    await main.manager.formatEditor(editor);
    assert.equal(eligibility.mock.callCount(), 0);
  });

  for (const duringRemaining of [false, true]) {
    it(`does not call a range method returned after withdrawal (remaining=${duringRemaining})`, async (t) => {
      consume("code-format.range", "consumeCodeFormatRange");
      editor.setSelectedBufferRanges(
        duringRemaining
          ? [
              [
                [0, 0],
                [0, 2],
              ],
              [
                [0, 3],
                [0, 5],
              ],
            ]
          : [
              [
                [0, 0],
                [0, 2],
              ],
            ],
      );
      const format = t.mock.fn(() => []);
      const value = { packageName: "owned-range", grammarScopes: [editor.getGrammar().scopeName] };
      let edge,
        armed = false,
        calls = 0;
      Object.defineProperty(value, "formatCode", {
        get() {
          if (armed && ++calls === (duringRemaining ? 2 : 1)) edge.dispose();
          return format;
        },
      });
      edge = provide("code-format.range", value);
      armed = true;
      await main.manager.formatEditor(editor);
      assert.equal(format.mock.callCount(), duringRemaining ? 1 : 0);
    });
  }

  it("does not register buffer hooks from a copied retired workspace observer", async (t) => {
    editor.destroy();
    await lumine.packages.deactivatePackage("code-format");
    let manager, onWillSave;
    const earlier = lumine.workspace.observeTextEditors((added) => {
      if (manager) {
        onWillSave = t.mock.method(added.getBuffer(), "onWillSave");
        manager.dispose();
      }
    });
    cleanups.push(() => earlier.dispose());
    main = (await lumine.packages.activatePackage("code-format")).mainModule;
    manager = main.manager;
    editor = await lumine.workspace.open();
    assert.equal(onWillSave.mock.callCount(), 0);
  });
});
