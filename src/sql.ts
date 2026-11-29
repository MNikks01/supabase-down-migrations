/**
 * Splits a SQL script into statements at top-level semicolons. Understands single-quoted strings
 * (with '' escapes), E'' strings, double-quoted identifiers, -- and nested /* *\/ comments, and
 * dollar-quoted bodies ($$ … $$, $fn$ … $fn$), so function bodies are never cut.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      cur += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; } else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; } else j++;
      }
      cur += sql.slice(i, j);
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      const backslash = c === "'" && (sql[i - 1] === 'E' || sql[i - 1] === 'e');
      while (j < n) {
        if (backslash && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      cur += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end === -1 ? n : end + tag.length;
        cur += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === ';') {
      if (stripComments(cur).trim()) out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (stripComments(cur).trim()) out.push(cur.trim());
  return out;
}

/** Removes comments outside strings and dollar quotes (good enough for analysing single statements). */
export function stripComments(stmt: string): string {
  return stmt.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/** Whitespace-insensitive form, for comparing statements recorded in the history with the files. */
export const normalize = (s: string) => stripComments(s).replace(/\s+/g, ' ').trim().toLowerCase();
