const MAX_ALIGNMENT_CELLS = 250_000;
const MAX_LINES_PER_SIDE = 100;
const MAX_CHARS_PER_LINE = 384;

interface ChangedLine {
  kind: "removed" | "added";
  number: number;
  text: string;
  clippedStart: boolean;
  clippedEnd: boolean;
}

export interface RemoteTextDiff {
  lines: ChangedLine[];
  removed: number;
  added: number;
  exact: boolean;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

function differenceStart(before: string, after: string): number {
  const limit = Math.min(before.length, after.length);
  let start = 0;
  while (start < limit && before[start] === after[start]) start++;
  return start;
}

/** Compare LF-normalized text. End-of-file newlines and other encoding metadata are reviewed separately. */
export function diffRemoteText(before: string, after: string): RemoteTextDiff {
  const left = splitLines(before);
  const right = splitLines(after);
  const result: RemoteTextDiff = { lines: [], removed: 0, added: 0, exact: true };
  const shown = { removed: 0, added: 0 };

  function addLines(kind: ChangedLine["kind"], source: string[], start: number, end: number, anchor: number) {
    const limit = Math.min(end, start + MAX_LINES_PER_SIDE - shown[kind]);
    for (let index = start; index < limit; index++) {
      const line = source[index];
      const clipStart = Math.max(0, Math.min(line.length - MAX_CHARS_PER_LINE, anchor - 64));
      const clipEnd = clipStart + MAX_CHARS_PER_LINE;
      result.lines.push({
        kind,
        number: index + 1,
        text: line.slice(clipStart, clipEnd),
        clippedStart: clipStart > 0,
        clippedEnd: clipEnd < line.length,
      });
      shown[kind]++;
    }
    result[kind] += end - start;
  }

  function addChange(leftStart: number, leftEnd: number, rightStart: number, rightEnd: number) {
    const oneReplacement = leftEnd - leftStart === 1 && rightEnd - rightStart === 1;
    const anchor = oneReplacement ? differenceStart(left[leftStart], right[rightStart]) : 0;
    addLines("removed", left, leftStart, leftEnd, anchor);
    addLines("added", right, rightStart, rightEnd, anchor);
  }

  let start = 0;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (start < leftEnd && start < rightEnd && left[start] === right[start]) start++;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd--;
    rightEnd--;
  }

  const leftCount = leftEnd - start;
  const rightCount = rightEnd - start;
  if (leftCount === 0 || rightCount === 0) {
    addChange(start, leftEnd, start, rightEnd);
    return result;
  }

  const stride = rightCount + 1;
  const cells = (leftCount + 1) * stride;
  if (cells > MAX_ALIGNMENT_CELLS) {
    result.exact = false;
    addChange(start, leftEnd, start, rightEnd);
    return result;
  }

  // The table aligns the changed region. Large inputs never allocate a quadratic table.
  const lcs = new Uint16Array(cells);
  for (let i = leftCount - 1; i >= 0; i--) {
    for (let j = rightCount - 1; j >= 0; j--) {
      const cell = i * stride + j;
      lcs[cell] = left[start + i] === right[start + j]
        ? 1 + lcs[cell + stride + 1]
        : Math.max(lcs[cell + stride], lcs[cell + 1]);
    }
  }

  let i = 0;
  let j = 0;
  let leftStart = start;
  let rightStart = start;
  while (i < leftCount && j < rightCount) {
    if (left[start + i] === right[start + j]) {
      addChange(leftStart, start + i, rightStart, start + j);
      leftStart = start + ++i;
      rightStart = start + ++j;
    } else if (lcs[(i + 1) * stride + j] >= lcs[i * stride + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  addChange(leftStart, leftEnd, rightStart, rightEnd);
  return result;
}
