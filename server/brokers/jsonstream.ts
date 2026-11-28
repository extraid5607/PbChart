// Pull the objects out of a very large JSON array one by one, without ever holding the whole parsed file. Upstox's NSE instrument
// file is tens of MB; a hub on a 512 MB free instance must not JSON.parse() all of it. Objects are flat (no nested braces except
// inside strings), which the scanner handles correctly in any case (it tracks strings and escapes).

import { StringDecoder } from 'node:string_decoder';

export class JsonArrayScanner {
  private readonly dec = new StringDecoder('utf8');
  private depth = 0;
  private inStr = false;
  private esc = false;
  private parts: string[] = [];
  private size = 0;

  constructor(private readonly maxObjectChars = 65_536) {}

  /** Feed the next chunk; calls `out` with the text of every object that completed in it. */
  feed(chunk: Buffer | string, out: (objectText: string) => void): void {
    const s = typeof chunk === 'string' ? chunk : this.dec.write(chunk);
    let from = this.depth > 0 ? 0 : -1;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (this.inStr) {
        if (this.esc) this.esc = false;
        else if (c === 92) this.esc = true;
        else if (c === 34) this.inStr = false;
        continue;
      }
      if (c === 34) {
        this.inStr = true;
      } else if (c === 123) {
        if (this.depth === 0) from = i;
        this.depth++;
      } else if (c === 125 && this.depth > 0) {
        this.depth--;
        if (this.depth === 0) {
          this.parts.push(s.slice(from, i + 1));
          const text = this.parts.length === 1 ? this.parts[0] : this.parts.join('');
          this.parts = [];
          this.size = 0;
          from = -1;
          out(text);
        }
      }
    }
    if (this.depth > 0 && from >= 0) {
      const rest = s.slice(from);
      this.size += rest.length;
      if (this.size > this.maxObjectChars) throw new Error('JSON object too large — file is not what was expected');
      this.parts.push(rest);
    }
  }
}
