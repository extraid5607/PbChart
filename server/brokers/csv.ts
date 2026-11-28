// Minimal CSV reader for the brokers' instrument files: quoted fields, doubled quotes, CRLF, a BOM. Header names are matched
// loosely (case, spaces and trailing ";" ignored) because broker files are not consistent about them.

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQ = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (inQ) {
      if (c === 34) {
        if (text.charCodeAt(i + 1) === 34) {
          field += '"';
          i += 2;
          continue;
        }
        inQ = false;
      } else field += text[i];
      i++;
      continue;
    }
    if (c === 34) inQ = true;
    else if (c === 44) {
      row.push(field);
      field = '';
    } else if (c === 10 || c === 13) {
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += text[i];
    i++;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

const norm = (h: string): string => h.trim().replace(/;+$/, '').replace(/[\s_]+/g, '').toLowerCase();

/** header → column index lookup: `col('pSymbol')` finds "pSymbol", " psymbol;" … */
export function columns(header: string[]): (name: string) => number {
  const idx = new Map<string, number>();
  header.forEach((h, i) => {
    const k = norm(h);
    if (!idx.has(k)) idx.set(k, i);
  });
  return (name) => idx.get(norm(name)) ?? -1;
}

/**
 * Keep the header and only the lines `keep` accepts, WITHOUT parsing the rest. For files with far more rows than we need (Groww's
 * instrument list carries every option contract): a cheap line test first, a real CSV parse only of what survives. A record with
 * an embedded line break inside quotes would be split — acceptable here, such a row is simply not kept.
 */
export function keepCsvLines(text: string, keep: (line: string) => boolean): string {
  const out: string[] = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let first = true;
  const n = text.length;
  while (i < n) {
    let j = text.indexOf('\n', i);
    if (j < 0) j = n;
    const line = text.slice(i, j > i && text.charCodeAt(j - 1) === 13 ? j - 1 : j);
    i = j + 1;
    if (line === '') continue;
    if (first) {
      out.push(line);
      first = false;
    } else if (keep(line)) out.push(line);
  }
  return out.join('\n');
}
