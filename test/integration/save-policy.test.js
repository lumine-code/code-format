const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { TextEditor } = require("lumine");
const currentPackageRequire = require("../helpers/current-package-require");

describe("format-on-save policy", () => {
  let editor, observedFiles, policy;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    const pack = await lumine.packages.activatePackage("code-format");
    observedFiles = currentPackageRequire(pack)("./lib/observed-files");
    policy = pack.mainModule.policy;
    editor = new TextEditor({ buffer: new (require("lumine").TextBuffer)({ text: "source" }) });
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    editor.getBuffer().setPath(path.resolve("project/src/index.js"));
  });
  afterEach(() => {
    observedFiles.clearObserved();
    editor.destroy();
  });
  it("uses grammar settings and observed opt-ins before glob selection", () => {
    assert.equal(policy.shouldFormat(editor), false);
    lumine.config.set("code-format.formatOnSave", true);
    lumine.config.set("code-format.excludedGlobs", ["*.js"]);
    assert.equal(policy.shouldFormat(editor), false);
    observedFiles.setObserved(editor.getPath(), true);
    assert.equal(policy.shouldFormat(editor), true);
    observedFiles.clearObserved();
    lumine.config.set("code-format.includedGlobs", ["index.js"]);
    assert.equal(policy.shouldFormat(editor), true);
    lumine.config.set("code-format.includedGlobs", ["*.ts"]);
    assert.equal(policy.shouldFormat(editor), false);
  });
  it("normalizes platform paths and matches slashless globs on basenames", () => {
    assert.equal(policy.matches(["**/src/**"], "project/src/index.js"), true);
    assert.equal(policy.matches(["index.js"], "project/src/index.js"), true);
    assert.equal(policy.matches(["*.ts"], "project/src/index.js"), false);
  });
  it("preserves a file opt-in through close and reopen and normalizes its path", () => {
    observedFiles.setObserved(editor.getPath(), true);
    assert.equal(
      observedFiles.isObserved(path.join(path.dirname(editor.getPath()), ".", "index.js")),
      true,
    );
    const filePath = editor.getPath();
    editor.destroy();
    editor = new TextEditor({ buffer: new (require("lumine").TextBuffer)() });
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    editor.getBuffer().setPath(filePath);
    assert.equal(policy.shouldFormat(editor), true);
  });

  it("suspends global and observed save policies for None without losing the opt-in", () => {
    const grammar = editor.getGrammar();
    lumine.config.set("code-format.formatOnSave", true);
    observedFiles.setObserved(editor.getPath(), true);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(policy.shouldFormat(editor), false);
    assert.equal(observedFiles.isObserved(editor.getPath()), true);
    editor.setGrammar(grammar);
    assert.equal(policy.shouldFormat(editor), true);
  });
});
