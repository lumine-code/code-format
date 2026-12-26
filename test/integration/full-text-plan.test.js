const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Point, Range } = require("lumine");

describe("validated complete format plans", () => {
  let editor, main, applyEdits, registrations;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    main = (await lumine.packages.activatePackage(path.resolve(__dirname, "../.."))).mainModule;
    // Reacquire the helper from the package generation activated for this test.
    ({ applyEdits } = require("../../lib/apply-edits"));
    editor = await lumine.workspace.open();
    registrations = [];
  });
  afterEach(async () => {
    registrations.forEach((item) => item.dispose());
    editor.destroy();
    await lumine.packages.deactivatePackage("code-format");
  });
  const plan = (source, target) => ({
    text: target,
    edits: editor.getBuffer().getChangesToText(target),
    isCurrent: () => editor.getText() === source,
  });

  it("validates a complete string plan without flattening the original source", (t) => {
    editor.setText("alpha\nbeta\n");
    const read = t.mock.method(editor.getBuffer(), "getText", () => {
      throw new Error("original string read");
    });
    const result = applyEdits(editor, {
      text: "ALPHA\nbeta\n",
      edits: [{ oldRange: new Range([0, 0], [0, 5]), newText: "ALPHA" }],
      isCurrent: () => true,
    });
    assert.equal(result, true);
    assert.equal(read.mock.callCount(), 0);
    read.mock.restore();
    assert.equal(editor.getText(), "ALPHA\nbeta\n");
    editor.undo();
    assert.equal(editor.getText(), "alpha\nbeta\n");
  });

  it("updates layout once for sparse edits and complete plans while preserving undo", (t) => {
    const source = "foo bar baz\n".repeat(100);
    const text = "longer  baz\n".repeat(100);
    const edits = Array.from({ length: 100 }, (_, row) => [
      {
        oldRange: [
          [row, 0],
          [row, 3],
        ],
        newText: "longer",
      },
      {
        oldRange: [
          [row, 4],
          [row, 7],
        ],
        newText: "",
      },
    ]).flat();
    const layout = t.mock.method(editor.getBuffer(), "updateDisplayLayersForChange");
    for (const completePlan of [false, true]) {
      editor.setText(source);
      editor.getBuffer().clearUndoStack();
      const marker = editor.getBuffer().markRange(
        [
          [50, 8],
          [50, 11],
        ],
        { invalidate: "never" },
      );
      layout.mock.resetCalls();
      assert.equal(
        applyEdits(editor, completePlan ? { text, edits, isCurrent: () => true } : edits),
        true,
      );
      assert.equal(editor.getText(), text);
      assert.equal(layout.mock.callCount(), 1);
      if (!completePlan) assert.equal(editor.getBuffer().getTextInRange(marker.getRange()), "baz");
      editor.undo();
      assert.equal(editor.getText(), source);
      editor.redo();
      assert.equal(editor.getText(), text);
      marker.destroy();
    }
  });

  it("batches multiline edits and preserves CRLF, gap markers and one-step undo", (t) => {
    const source = "foo();\r\nbar();\r\ngap();\r\n".repeat(100);
    editor.setText(source);
    editor.getBuffer().clearUndoStack();
    const marker = editor.getBuffer().markRange(
      [
        [152, 0],
        [152, 6],
      ],
      { invalidate: "never" },
    );
    const layout = t.mock.method(editor.getBuffer(), "updateDisplayLayersForChange");
    assert.equal(
      applyEdits(
        editor,
        Array.from({ length: 100 }, (_, i) => ({
          oldRange: [
            [i * 3, 0],
            [i * 3 + 1, 6],
          ],
          newText: "first();\nsecond();\nthird();",
        })),
      ),
      true,
    );
    assert.equal(editor.getText(), "first();\r\nsecond();\r\nthird();\r\ngap();\r\n".repeat(100));
    assert.equal(editor.getBuffer().getTextInRange(marker.getRange()), "gap();");
    assert.equal(layout.mock.callCount(), 1);
    editor.undo();
    assert.equal(editor.getText(), source);
    assert.deepEqual(marker.getRange().serialize(), [
      [152, 0],
      [152, 6],
    ]);
    editor.redo();
    assert.equal(editor.getBuffer().getTextInRange(marker.getRange()), "gap();");
    marker.destroy();
  });

  it("rejects direct formatting of a read-only editor before changing selections", () => {
    editor.setText("foo bar");
    editor.setSelectedBufferRange([
      [0, 4],
      [0, 7],
    ]);
    editor.setReadOnly(true);
    assert.equal(
      applyEdits(editor, [
        {
          oldRange: [
            [0, 0],
            [0, 3],
          ],
          newText: "longer",
        },
      ]),
      false,
    );
    assert.equal(
      applyEdits(editor, {
        text: "longer bar",
        edits: [
          {
            oldRange: [
              [0, 0],
              [0, 3],
            ],
            newText: "longer",
          },
        ],
        isCurrent: () => true,
      }),
      false,
    );
    assert.equal(editor.getText(), "foo bar");
    assert.equal(editor.getSelectedText(), "bar");
  });

  it("validates sparse edits through a snapshot without flattening the source", (t) => {
    editor.setText("const value = '😀';\n".repeat(1000));
    const buffer = editor.getBuffer();
    const read = t.mock.method(buffer, "getText");
    assert.equal(
      applyEdits(editor, [
        {
          oldRange: [
            [0, 6],
            [0, 11],
          ],
          newText: "answer",
        },
      ]),
      true,
    );
    assert.equal(read.mock.callCount(), 0);
    assert.equal(buffer.lineForRow(0), "const answer = '😀';");
  });
  const registerFile = (provider) => {
    registrations.push(
      main.consumeCodeFormatFile({ grammarScopes: [editor.getGrammar().scopeName], ...provider }),
    );
  };

  it("applies 1000 edits with one replacement and one undo step", async (t) => {
    const source = Array.from(
      { length: 1000 },
      (_, index) => `#%% ${index}\nvalue_${index}=1\n`,
    ).join("");
    const target = source.replaceAll("=1", " = 1");
    editor.setText(source);
    editor.getBuffer().clearUndoStack();
    const result = plan(source, target);
    const replace = t.mock.method(editor, "setText");
    const individual = t.mock.method(editor.getBuffer(), "setTextInRange");
    registerFile({ formatEntireFile: () => result });
    await main.manager.formatEditor(editor, { range: editor.getBuffer().getRange() });
    assert.equal(replace.mock.callCount(), 1);
    assert.equal(individual.mock.callCount(), 1);
    assert.equal(editor.getText(), target);
    editor.undo();
    assert.equal(editor.getText(), source);
    editor.redo();
    assert.equal(editor.getText(), target);
  });

  it("derives target ranges independently and preserves reversed multiple selections and CRLF", () => {
    const source = "#%% Title\r\nx=1; chosen=2\r\n",
      target = "#%% Title\r\nx = 1; chosen = 2\r\n";
    editor.setText(source);
    editor.getBuffer().clearUndoStack();
    editor.setSelectedBufferRanges([new Range([0, 0], [0, 9]), new Range([1, 5], [1, 11])]);
    editor.getSelections()[1].setBufferRange(new Range([1, 5], [1, 11]), { reversed: true });
    const original = editor.getSelectedBufferRanges().map((range) => range.copy());
    const result = plan(source, target);
    result.edits.forEach((edit) => {
      edit.newRange = new Range([99, 99], [100, 100]);
    });
    applyEdits(editor, result);
    assert.deepEqual(
      editor.getSelections().map((selection) => selection.getText()),
      ["#%% Title", "chosen "],
    );
    assert.equal(editor.getSelections()[1].isReversed(), true);
    editor.undo();
    assert.equal(editor.getText(), source);
    assert.deepEqual(editor.getSelectedBufferRanges(), original);
    editor.redo();
    assert.equal(editor.getText(), target);
  });

  it("maps insertion and replacement-end endpoints without moving selections backward", () => {
    for (const reversed of [false, true]) {
      editor.setText("abc");
      editor.setSelectedBufferRange(new Range([0, 1], [0, 3]), { reversed });
      applyEdits(editor, {
        text: "YYbc",
        edits: [
          {
            oldRange: [
              [0, 0],
              [0, 1],
            ],
            newText: "YY",
          },
        ],
        isCurrent: () => true,
      });
      assert.deepEqual(editor.getSelectedBufferRange(), new Range([0, 2], [0, 4]));
      assert.equal(editor.getSelectedText(), "bc");
      assert.equal(editor.getSelections()[0].isReversed(), reversed);
      editor.setText("abc");
      editor.setSelectedBufferRange(new Range([0, 1], [0, 2]), { reversed });
      applyEdits(editor, {
        text: "a_bc",
        edits: [
          {
            oldRange: [
              [0, 1],
              [0, 1],
            ],
            newText: "_",
          },
        ],
        isCurrent: () => true,
      });
      assert.deepEqual(editor.getSelectedBufferRange(), new Range([0, 2], [0, 3]));
      assert.equal(editor.getSelectedText(), "b");
      assert.equal(editor.getSelections()[0].isReversed(), reversed);
    }
  });

  it("uses buffer rows for standalone CR characters while translating selections", () => {
    const source = "x=1\ry=2",
      target = "x = 1\ry = 2";
    editor.setText(source);
    editor.setSelectedBufferRange(new Range([0, 4], [0, 5]));
    applyEdits(editor, plan(source, target));
    assert.equal(editor.getText(), target);
    assert.deepEqual(editor.getSelectedBufferRange(), new Range([0, 6], [0, 8]));
    assert.equal(editor.getSelectedText(), "y ");
  });

  it("rejects overlap, invalid coordinates, surrogate boundaries and inconsistent target text atomically", (t) => {
    const source = "value=1\nemoji='😀'\n";
    editor.setText(source);
    editor.getBuffer().clearUndoStack();
    const cases = [
      [
        {
          oldRange: [
            [0, 0],
            [0, 3],
          ],
          newText: "x",
        },
        {
          oldRange: [
            [0, 2],
            [0, 5],
          ],
          newText: "y",
        },
      ],
      [
        {
          oldRange: [
            [0, 0],
            [0, 999],
          ],
          newText: "x",
        },
      ],
      [
        {
          oldRange: [
            [-1, 0],
            [0, 0],
          ],
          newText: "x",
        },
      ],
      [
        {
          oldRange: [
            [0, 0.5],
            [0, 1],
          ],
          newText: "x",
        },
      ],
      [
        {
          oldRange: [
            [1, 8],
            [1, 9],
          ],
          newText: "x",
        },
      ],
      [
        {
          oldRange: [
            [0, 0],
            [0, 1],
          ],
          newText: "x",
        },
      ],
    ];
    const replace = t.mock.method(editor, "setText");
    for (const edits of cases)
      applyEdits(editor, { text: "invalid", edits, isCurrent: () => true });
    assert.equal(replace.mock.callCount(), 0);
    assert.equal(editor.getText(), source);
    assert.equal(editor.getBuffer().undo(), false);
  });

  it("does not apply a no-op or a plan whose final current callback refuses", (t) => {
    const source = "value=1\n";
    editor.setText(source);
    const replace = t.mock.method(editor, "setText");
    applyEdits(editor, plan(source, source));
    const result = plan(source, "value = 1\n");
    let calls = 0;
    result.isCurrent = () => ++calls < 3;
    applyEdits(editor, result);
    assert.equal(calls, 3);
    assert.equal(replace.mock.callCount(), 0);
    assert.equal(editor.getText(), source);
  });

  for (const change of [
    "path",
    "selection",
    "reverse",
    "dispose",
    "abort",
    "destroy",
    "revision",
  ]) {
    it(`discards a completed plan after ${change} changes during its request`, async (t) => {
      const source = "value=1\n";
      editor.setText(source);
      editor.setSelectedBufferRange(new Range([0, 0], [0, 3]));
      let resolve,
        aborted = false;
      const result = plan(source, "value = 1\n"),
        current = result.isCurrent;
      result.isCurrent = () => !aborted && current();
      const completion = new Promise((reply) => {
        resolve = reply;
      });
      registerFile({ formatEntireFile: () => completion });
      const pending = main.manager.formatEditor(editor, { range: editor.getBuffer().getRange() });
      if (change === "revision") editor.setText("changed source\n");
      const replace = t.mock.method(editor, "setText");
      if (change === "path") editor.getBuffer().setPath(path.join(__dirname, "renamed.txt"));
      if (change === "selection") editor.setCursorBufferPosition(new Point(0, 1));
      if (change === "reverse")
        editor.getSelections()[0].setBufferRange(new Range([0, 0], [0, 3]), { reversed: true });
      if (change === "dispose") main.manager.dispose();
      if (change === "abort") aborted = true;
      if (change === "destroy") editor.destroy();
      resolve(result);
      await pending;
      assert.equal(replace.mock.callCount(), 0);
      if (change !== "destroy")
        assert.equal(editor.getText(), change === "revision" ? "changed source\n" : source);
    });
  }

  it("accepts a complete range plan accounting for all selected ranges", async () => {
    const source = "value=1\n";
    editor.setText(source);
    registrations.push(
      main.consumeCodeFormatRange({
        grammarScopes: [editor.getGrammar().scopeName],
        formatCode: () => plan(source, "value = 1\n"),
      }),
    );
    await main.manager.formatEditor(editor, { range: new Range([0, 0], [0, 3]) });
    assert.equal(editor.getText(), "value = 1\n");
  });
});
