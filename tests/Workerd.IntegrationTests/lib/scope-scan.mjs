// Static check of module (global) scope for WT-STARTUP (DEC-75, DEC-15): a Worker module must not read the clock, draw random numbers, start timers or do I/O while it is loaded;
// workerd forbids async I/O and timers there and a deployed Worker fails validation (error 10021). The scanner blanks comments, strings, templates and regular expressions, then reports
// the forbidden calls that sit at brace depth 0 and not inside an arrow function or function expression of the same statement.

const FORBIDDEN = [
  ["Math.random()", /\bMath\s*\.\s*random\s*\(/g],
  ["Date.now()", /\bDate\s*\.\s*now\s*\(/g],
  ["new Date()", /\bnew\s+Date\s*\(\s*\)/g],
  ["performance.now()", /\bperformance\s*\.\s*now\s*\(/g],
  ["setTimeout()", /\bsetTimeout\s*\(/g],
  ["setInterval()", /\bsetInterval\s*\(/g],
  ["fetch()", /(?<![.\w])fetch\s*\(/g],
  ["crypto random", /\bcrypto\s*\.\s*(getRandomValues|randomUUID)\s*\(/g],
  ["WebAssembly.compile/instantiate", /\bWebAssembly\s*\.\s*(compile|instantiate)\s*\(/g],
];

/** Replaces comments, strings, template literals and regex literals by spaces (newlines kept), so patterns and braces in them do not count. @param {string} source */
export function blankNonCode(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  const blank = (/** @type {string} */ c) => (c === "\n" ? "\n" : " ");
  // A "/" starts a regex when the previous significant character cannot end an expression.
  let prev = "";
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && source[i] !== "\n") out += (i++, " ");
      continue;
    }
    if (c === "/" && d === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      while (i < stop) out += blank(source[i++]);
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += " ";
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\") {
          out += " ";
          i++;
        }
        out += blank(source[i] ?? " ");
        i++;
      }
      out += " ";
      i++;
      prev = "a";
      continue;
    }
    if (c === "/" && !/[\w)\]]/.test(prev)) {
      // regex literal
      out += " ";
      i++;
      let inClass = false;
      while (i < n && (source[i] !== "/" || inClass) && source[i] !== "\n") {
        if (source[i] === "\\") {
          out += " ";
          i++;
        } else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        out += " ";
        i++;
      }
      out += " ";
      i++;
      prev = "a";
      continue;
    }
    out += c;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

/**
 * The forbidden module-scope calls of a module's source.
 * @param {string} source
 * @returns {{ what: string, line: number }[]}
 */
export function moduleScopeViolations(source) {
  const code = blankNonCode(source);
  const depth = new Int32Array(code.length + 1);
  let d = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") d++;
    depth[i] = d;
    if (code[i] === "}") d--;
  }
  /** @type {{ what: string, line: number }[]} */
  const found = [];
  for (const [what, pattern] of FORBIDDEN) {
    for (const m of code.matchAll(pattern)) {
      const at = /** @type {number} */ (m.index);
      if (depth[at] !== 0) continue;
      // The statement the call is in: from the last `;` or closing brace at depth 0 to the call.
      let start = at;
      while (start > 0 && !(code[start - 1] === ";" || (code[start - 1] === "}" && depth[start - 1] === 1))) start--;
      const statement = code.slice(start, at);
      if (/=>|\bfunction\b|\bclass\b/.test(statement)) continue;
      found.push({ what, line: code.slice(0, at).split("\n").length });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}
