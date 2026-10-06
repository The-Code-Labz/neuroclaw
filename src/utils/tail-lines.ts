/**
 * tail-lines.ts — read a text file backwards, newest line first, in bounded
 * chunks.
 *
 * WHY: broker/audit.ts used to answer every dashboard audit query with
 * `fs.readFileSync(AUDIT_PATH, 'utf8').split('\n')` against a file that had
 * reached 105 MB — a 105 MB string allocation plus a ~700k-element array per
 * request, to return at most 2000 rows. Reading backwards and stopping once the
 * caller is satisfied makes the cost proportional to the answer, not the file.
 *
 * Yields lines in reverse order (last line of the file first). Blank lines are
 * skipped. Partial leading lines are stitched across chunk boundaries, so a
 * record straddling a chunk edge is never split.
 */
import fs from 'fs';

const CHUNK = 64 * 1024;

/**
 * Generator over the lines of `filePath`, last line first. Lazily reads 64 KB
 * at a time, so a consumer that breaks early never touches the rest of the file.
 */
export function* tailLinesBackward(filePath: string): Generator<string> {
  let size: number;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return;
    size = st.size;
  } catch {
    return;
  }
  if (size === 0) return;

  let fd: number;
  try { fd = fs.openSync(filePath, 'r'); } catch { return; }

  try {
    let pos = size;
    let carry = ''; // partial first line of the chunk we last read

    while (pos > 0) {
      const readSize = Math.min(CHUNK, pos);
      pos -= readSize;

      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, pos);
      const text = buf.toString('utf8') + carry;

      const lines = text.split('\n');
      // Unless we reached the start of the file, lines[0] may be truncated —
      // hold it over to be completed by the next (earlier) chunk.
      carry = pos > 0 ? lines.shift() ?? '' : '';

      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i]) yield lines[i];
      }
    }

    if (carry) yield carry;
  } finally {
    try { fs.closeSync(fd); } catch { /* non-fatal */ }
  }
}

/** Convenience: the last `n` lines in file order (oldest first). */
export function readLastLines(filePath: string, n: number): string[] {
  const out: string[] = [];
  for (const line of tailLinesBackward(filePath)) {
    out.push(line);
    if (out.length >= n) break;
  }
  return out.reverse();
}
