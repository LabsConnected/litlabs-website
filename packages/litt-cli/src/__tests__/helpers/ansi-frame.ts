/**
 * ANSI grid emulator for frame assertions — cursor moves, erases and plain
 * text, ignoring color/private-mode sequences.
 *
 * Shared by the desktop collision suite (shell-ansi-grid) and the phone
 * height/composer suite (composer-visibility) so both read the same bytes
 * the same way.
 */

/** The raw parameter text of the CSI sequence starting at i, ending at j. */
function seqOf(buf: string, i: number, j: number): string {
  return buf.slice(i + 2, j);
}

export function emulateAnsiFrame(buf: string): string[] {
  const grid: string[][] = [];
  let row = 0;
  let col = 0;
  let i = 0;
  const ensure = (r: number) => {
    while (grid.length <= r) grid.push([]);
  };
  const put = (ch: string) => {
    if (ch === "\n") { row += 1; col = 0; return; }
    if (ch === "\r") { col = 0; return; }
    if (row < 0) row = 0;
    if (col < 0) col = 0;
    ensure(row);
    grid[row][col] = ch;
    col += 1;
  };
  while (i < buf.length) {
    const ch = buf[i];
    if (ch === "\x1b") {
      // Non-CSI escape (OSC, ESC 7, charset…) — no grid geometry.
      if (buf[i + 1] !== "[") { i += 2; continue; }
      // CSI: param bytes 0x30-0x3F, intermediate bytes 0x20-0x2F,
      // then ONE final byte 0x40-0x7E. This covers private modes
      // (?25h cursor show, ?2026l synchronized output), SGR colors,
      // and anything else Ink/chalk emit — unknown finals are ignored.
      let j = i + 2;
      while (j < buf.length && /[\x20-\x3f]/.test(buf[j])) j++;
      if (j >= buf.length) break;
      const cmd = buf[j];
      if (cmd === "A") {
        row -= parseInt(seqOf(buf, i, j) || "1", 10) || 1;
      } else if (cmd === "B") {
        row += parseInt(seqOf(buf, i, j) || "1", 10) || 1;
      } else if (cmd === "C") {
        col += parseInt(seqOf(buf, i, j) || "1", 10) || 1;
      } else if (cmd === "D") {
        col -= parseInt(seqOf(buf, i, j) || "1", 10) || 1;
      } else if (cmd === "H" || cmd === "f") {
        const parts = seqOf(buf, i, j).split(";");
        row = Math.max(0, (parseInt(parts[0] || "1", 10) || 1) - 1);
        col = Math.max(0, (parseInt(parts[1] || "1", 10) || 1) - 1);
      } else if (cmd === "G") {
        // CHA — absolute column. Ink's diff writer uses this to jump to a
        // changed cell; ignoring it painted text at the previous column and
        // produced phantom "rows exceed width" failures.
        col = Math.max(0, (parseInt(seqOf(buf, i, j) || "1", 10) || 1) - 1);
      } else if (cmd === "d") {
        // VPA — absolute row.
        row = Math.max(0, (parseInt(seqOf(buf, i, j) || "1", 10) || 1) - 1);
      } else if (cmd === "J") {
        const mode = parseInt(seqOf(buf, i, j) || "0", 10);
        if (mode === 2 || mode === 3) { grid.length = 0; row = 0; col = 0; }
      } else if (cmd === "K") {
        if (row < 0) row = 0;
        ensure(row);
        const mode = parseInt(seqOf(buf, i, j) || "0", 10);
        if (mode === 2 || mode === 0) {
          for (let x = mode === 2 ? 0 : col; x < grid[row].length; x++) grid[row][x] = " ";
        }
      }
      // m/h/l/s/u/g/n/X/@/q/… — no geometry effect.
      i = j + 1;
      continue;
    }
    put(ch);
    i += 1;
  }
  return grid.map((r) => (r || []).join("").replace(/ +$/g, ""));
}
