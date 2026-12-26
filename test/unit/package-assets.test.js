const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Guards for the pulsar-code-format -> code-format rebrand and modernization.
// The command prefix, config namespace, and package name all move to
// `code-format`; the TypeScript build, the dedent dependency, and the empty
// stylesheet are gone.
describe("code-format package assets", () => {
  it("ships the keymap and menu as JSON under the code-format name", () => {
    assert.equal(exists("keymaps/main.json"), true);
    assert.equal(exists("menus/main.json"), true);
    assert.equal(exists("keymaps/pulsar-code-format.json"), false);
    assert.equal(exists("menus/pulsar-code-format.json"), false);

    // The pure cmd/ctrl platform split collapses into one cmdorctrl binding.
    const keymap = JSON.parse(read("keymaps/main.json"));
    assert.equal(
      keymap["lumine-text-editor:not([mini]):not([readonly])"]["cmdorctrl-k shift-c"],
      "code-format:format-code",
    );

    const menu = JSON.parse(read("menus/main.json"));
    const flat = JSON.stringify(menu);
    assert.ok(flat.includes("Format Code"));
    assert.ok(flat.includes("code-format:format-code"));
    assert.ok(!flat.includes("pulsar-code-format"));
  });

  it("is named `code-format` and points at lumine-code", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "code-format");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/code-format");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/code-format/issues");
    assert.equal(pkg.main, "./lib/main");
    assert.equal(pkg.description, "Format code on demand or on save using registered providers.");
    assert.equal(read("README.md").split(/\r?\n/)[2], pkg.description);
  });

  it("consumes the four code-format services and provides background tips", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.consumedServices["code-format.range"].versions["^1.0.0"],
      "consumeCodeFormatRange",
    );
    assert.equal(
      pkg.consumedServices["code-format.file"].versions["^1.0.0"],
      "consumeCodeFormatFile",
    );
    assert.equal(
      pkg.consumedServices["code-format.on-type"].versions["^1.0.0"],
      "consumeCodeFormatOnType",
    );
    assert.equal(
      pkg.consumedServices["code-format.on-save"].versions["^1.0.0"],
      "consumeCodeFormatOnSave",
    );
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
  });

  it("keeps its settings in the code-format namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.equal(schema.formatOnSave.type, "boolean");
    assert.equal(schema.formatOnSave.default, false);
    assert.equal(schema.formatOnType.type, "boolean");
    assert.equal(schema.formatOnType.default, false);
    assert.equal(schema.defaultProvider.type, "string");
    assert.equal(schema.defaultProvider.default, "");
    for (const entry of Object.values(schema)) {
      assert.equal(entry.order, undefined);
    }
  });

  it("ships its UI and glob matcher without upstream leftovers in lib", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.notEqual(pkg.dependencies.picomatch, undefined);
    assert.equal(exists("tsconfig.json"), false);
    assert.equal(exists("dist"), false);
    assert.equal(exists("styles/main.css"), true);
    const libDir = path.join(root, "lib");
    for (const file of fs.readdirSync(libDir)) {
      assert.equal(file.endsWith(".js"), true);
      const src = fs.readFileSync(path.join(libDir, file), "utf8");
      assert.ok(!src.includes("pulsar-code-format"));
      assert.ok(!src.includes("dedent"));
      assert.ok(!src.includes("atom-ide-base"));
    }
  });
});
