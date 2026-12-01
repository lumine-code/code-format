const { Point, Range } = require("lumine");

function sourceEqualsText(source, text) {
  if (source.length !== text.length) return false;
  let offset = 0;
  for (const chunk of source.chunks()) {
    if (text.slice(offset, offset + chunk.length) !== chunk) return false;
    offset += chunk.length;
  }
  return true;
}

function extent(text) {
  let rows = 0,
    last = 0;
  const endings = /\r?\n/g;
  while (endings.exec(text)) {
    rows++;
    last = endings.lastIndex;
  }
  return new Point(rows, text.length - last);
}

function applyPlan(editor, plan) {
  if (
    typeof plan?.text !== "string" ||
    !Array.isArray(plan.edits) ||
    typeof plan.isCurrent !== "function" ||
    editor.isDestroyed() ||
    !plan.isCurrent()
  )
    return false;
  const buffer = editor.getBuffer(),
    source = buffer.getTextSnapshot();
  const edits = [];
  for (const edit of plan.edits) {
    if (!edit?.oldRange || typeof edit.newText !== "string") return false;
    let oldRange;
    try {
      oldRange = Range.fromObject(edit.oldRange);
    } catch {
      return false;
    }
    if (
      ![oldRange.start.row, oldRange.start.column, oldRange.end.row, oldRange.end.column].every(
        (value) => Number.isInteger(value) && value >= 0,
      )
    )
      return false;
    edits.push({ ...edit, oldRange });
  }
  edits.sort((a, b) => a.oldRange.start.compare(b.oldRange.start));
  const replacements = [];
  let offset = 0,
    oldEnd = new Point(0, 0),
    newEnd = new Point(0, 0);
  const splitsPair = (index) =>
    index > 0 &&
    source.charCodeAt(index - 1) >= 0xd800 &&
    source.charCodeAt(index - 1) <= 0xdbff &&
    source.charCodeAt(index) >= 0xdc00 &&
    source.charCodeAt(index) <= 0xdfff;
  let previousRange;
  for (const edit of edits) {
    const range = edit.oldRange;
    if (
      typeof edit.newText !== "string" ||
      !buffer.clipPosition(range.start).isEqual(range.start) ||
      !buffer.clipPosition(range.end).isEqual(range.end)
    )
      return false;
    const start = buffer.characterIndexForPosition(range.start),
      end = buffer.characterIndexForPosition(range.end);
    if (
      start < offset ||
      previousRange?.start.isEqual(range.start) ||
      splitsPair(start) ||
      splitsPair(end)
    )
      return false;
    previousRange = range;
    replacements.push({ start, end, text: edit.newText });
    offset = end;
    const newStart = newEnd.traverse(range.start.traversalFrom(oldEnd));
    newEnd = newStart.traverse(extent(edit.newText));
    oldEnd = range.end;
    // Derive target coordinates independently of provider metadata.
    edit.newRange = new Range(newStart, newEnd);
  }
  if (!sourceEqualsText(source.replaceAll(replacements), plan.text) || !plan.isCurrent())
    return false;
  if (sourceEqualsText(source, plan.text)) return true;
  const translate = (point, affinity) => {
    let low = 0,
      high = edits.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (edits[middle].oldRange.start.compare(point) <= 0) low = middle + 1;
      else high = middle;
    }
    const change = edits[low - 1];
    if (!change) return point.copy();
    if (point.compare(change.oldRange.end) <= 0)
      return (
        affinity === "left" && !change.oldRange.isEmpty() && point.isEqual(change.oldRange.start)
          ? change.newRange.start
          : change.newRange.end
      ).copy();
    return change.newRange.end.traverse(point.traversalFrom(change.oldRange.end));
  };
  const selections = editor.getSelections().map((selection) => {
    const range = selection.getBufferRange();
    return {
      range: new Range(
        translate(range.start, range.isEmpty() ? "right" : "left"),
        translate(range.end, "right"),
      ),
      reversed: selection.isReversed(),
    };
  });
  if (!plan.isCurrent()) return false;
  editor.transact(() => {
    // Complete plans already supply and validate the final text. A single
    // write avoids replaying dense formatter changes through every observer.
    editor.setText(plan.text);
    editor.setSelectedBufferRanges(
      selections.map((selection) => selection.range),
      { autoscroll: false },
    );
    editor.getSelections().forEach((selection, index) =>
      selection.setBufferRange(selections[index].range, {
        reversed: selections[index].reversed,
        autoscroll: false,
      }),
    );
  });
  return true;
}

// Provider edits ({ oldRange, newText }) address one original revision. The
// buffer owns coordinate translation and normalizes each replacement against
// its original start row. One undo reverts the whole format.
function applyEdits(editor, edits, isCurrent = () => true) {
  if (editor.isDestroyed() || editor.isReadOnly() || !isCurrent()) return false;
  if (edits && !Array.isArray(edits)) return applyPlan(editor, edits);
  if (!Array.isArray(edits)) return false;
  if (edits.length === 0) return true;
  const buffer = editor.getBuffer();
  const source = buffer.getTextSnapshot();
  const sorted = [];
  for (const edit of edits) {
    if (!edit?.oldRange || typeof edit.newText !== "string") return false;
    let oldRange;
    try {
      oldRange = Range.fromObject(edit.oldRange);
    } catch {
      return false;
    }
    if (
      ![oldRange.start.row, oldRange.start.column, oldRange.end.row, oldRange.end.column].every(
        (value) => Number.isInteger(value) && value >= 0,
      ) ||
      !buffer.clipPosition(oldRange.start).isEqual(oldRange.start) ||
      !buffer.clipPosition(oldRange.end).isEqual(oldRange.end)
    )
      return false;
    for (const point of [oldRange.start, oldRange.end]) {
      const offset = buffer.characterIndexForPosition(point);
      if (
        offset > 0 &&
        source.charCodeAt(offset - 1) >= 0xd800 &&
        source.charCodeAt(offset - 1) <= 0xdbff &&
        source.charCodeAt(offset) >= 0xdc00 &&
        source.charCodeAt(offset) <= 0xdfff
      )
        return false;
    }
    sorted.push({ oldRange, newText: edit.newText });
  }
  sorted.sort((a, b) => a.oldRange.compare(b.oldRange));
  const unique = [];
  for (const edit of sorted) {
    const previous = unique.at(-1);
    if (previous?.oldRange.isEqual(edit.oldRange) && previous.newText === edit.newText) continue;
    if (
      previous &&
      (previous.oldRange.end.compare(edit.oldRange.start) > 0 ||
        previous.oldRange.start.isEqual(edit.oldRange.start))
    )
      return false;
    unique.push(edit);
  }
  if (!isCurrent()) return false;
  editor.transact(() =>
    buffer.setTextInIndependentRanges(
      unique.map((edit) => ({ range: edit.oldRange, text: edit.newText })),
      { normalizeLineEndings: true },
    ),
  );
  return true;
}

module.exports = { applyEdits };
