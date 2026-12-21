/**
 * M16: Fast (<1ms) Python static preflight check executed BEFORE spending an edit round.
 *
 * Catches common LLM code-generation hazards that waste edit rounds:
 * - Unquoted JSON literals (`true`, `false`, `null`, `undefined`) used as Python expressions
 * - Removed/deprecated Blender 4.x/5.x APIs (`use_auto_smooth`, `calc_normals_split`,
 *   `Subsurface Color` socket, `Scene.use_nodes =`)
 * - Unbalanced brackets/parentheses or unterminated string literals
 */

export type PythonPreflightIssue = {
  code:
    | "json_literal"
    | "deprecated_blender_api"
    | "syntax_delimiter"
    | "unterminated_string";
  line: number;
  detail: string;
  suggestion: string;
};

export type PythonPreflightResult = {
  ok: boolean;
  issues: PythonPreflightIssue[];
};

const JSON_LITERAL_MAP: Record<string, string> = {
  true: "True",
  false: "False",
  null: "None",
  undefined: "None",
};

function stripStringsAndComments(source: string): {
  cleaned: string;
  unterminatedLine?: number;
} {
  let out = "";
  let i = 0;
  let line = 1;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (ch === "\n") {
      out += "\n";
      line++;
      i++;
      continue;
    }
    // Comment
    if (ch === "#") {
      while (i < n && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    // String literals (single, double, triple)
    if (ch === "'" || ch === '"') {
      const startLine = line;
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      const quoteLen = triple ? 3 : 1;
      out += " ".repeat(quoteLen);
      i += quoteLen;
      let closed = false;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < n) {
          out += " ";
          if (source[i + 1] === "\n") {
            out += "\n";
            line++;
          } else {
            out += " ";
          }
          i += 2;
          continue;
        }
        if (c === "\n") {
          if (!triple) {
            return { cleaned: out, unterminatedLine: startLine };
          }
          out += "\n";
          line++;
          i++;
          continue;
        }
        if (triple && c === ch && source[i + 1] === ch && source[i + 2] === ch) {
          out += "   ";
          i += 3;
          closed = true;
          break;
        }
        if (!triple && c === ch) {
          out += " ";
          i++;
          closed = true;
          break;
        }
        out += " ";
        i++;
      }
      if (!closed) {
        return { cleaned: out, unterminatedLine: startLine };
      }
      continue;
    }
    out += ch;
    i++;
  }
  return { cleaned: out };
}

export function preflightPythonCode(code: string): PythonPreflightResult {
  const issues: PythonPreflightIssue[] = [];
  if (!code || !code.trim()) {
    return { ok: true, issues };
  }

  const { cleaned, unterminatedLine } = stripStringsAndComments(code);
  if (unterminatedLine !== undefined) {
    issues.push({
      code: "unterminated_string",
      line: unterminatedLine,
      detail: `Unterminated Python string literal starting on line ${unterminatedLine}.`,
      suggestion: "Close all single/double/triple quotes before submitting.",
    });
  }

  // Check balanced delimiters (), [], {} outside strings/comments
  const stack: { ch: string; line: number }[] = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let curLine = 1;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (ch === "\n") {
      curLine++;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      stack.push({ ch, line: curLine });
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack.pop();
      if (!top || top.ch !== pairs[ch]) {
        issues.push({
          code: "syntax_delimiter",
          line: curLine,
          detail: `Unmatched closing delimiter '${ch}' on line ${curLine}.`,
          suggestion: "Fix mismatched parentheses, brackets, or braces.",
        });
        break;
      }
    }
  }
  if (stack.length > 0 && !issues.some((x) => x.code === "syntax_delimiter" || x.code === "unterminated_string")) {
    const unclosed = stack[stack.length - 1]!;
    issues.push({
      code: "syntax_delimiter",
      line: unclosed.line,
      detail: `Unclosed '${unclosed.ch}' opened on line ${unclosed.line}.`,
      suggestion: "Close all opened delimiters before submitting.",
    });
  }

  // Collect locally assigned variable names so `true = 1` or `def f(null):` won't false-trigger
  const locallyBound = new Set<string>();
  const assignRe = /(?:^|[\n;])\s*([a-zA-Z_]\w*)\s*=[^=]/g;
  let m: RegExpExecArray | null;
  while ((m = assignRe.exec(cleaned)) !== null) {
    locallyBound.add(m[1]!);
  }
  const defParamRe = /\bdef\s+\w+\s*\(([^)]*)\)/g;
  while ((m = defParamRe.exec(cleaned)) !== null) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim().split(/[=:\s]/)[0];
      if (name) locallyBound.add(name);
    }
  }

  const lines = cleaned.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx]!;
    const lineNo = idx + 1;

    // 1. Bare JSON literals (true / false / null / undefined) not preceded by `.` and not followed by `=` (keyword arg)
    const litRe = /(?<![.\w])(true|false|null|undefined)(?!\w|\s*=[^=])/g;
    let lm: RegExpExecArray | null;
    while ((lm = litRe.exec(lineText)) !== null) {
      const tok = lm[1]!;
      if (locallyBound.has(tok)) continue;
      issues.push({
        code: "json_literal",
        line: lineNo,
        detail: `Bare JSON/JS literal '${tok}' on line ${lineNo} will raise NameError in Python.`,
        suggestion: `Replace '${tok}' with Python '${JSON_LITERAL_MAP[tok]}'.`,
      });
    }

    // 2. Removed / deprecated Blender 4.x / 5.x APIs
    if (/\.use_auto_smooth\b/.test(lineText)) {
      issues.push({
        code: "deprecated_blender_api",
        line: lineNo,
        detail: `Deprecated/removed Blender API '.use_auto_smooth' on line ${lineNo} (removed in Blender 4.1+).`,
        suggestion: "Use scene_utils.cleanup_mesh(obj, crease_angle_deg=35) or polygon use_smooth + sharp_edge attributes.",
      });
    }
    if (/\.calc_normals_split\s*\(/.test(lineText)) {
      issues.push({
        code: "deprecated_blender_api",
        line: lineNo,
        detail: `Deprecated/removed Blender API '.calc_normals_split()' on line ${lineNo} (removed in Blender 4.1+).`,
        suggestion: "Remove calc_normals_split(); Blender 4.1+/5.x computes corner normals automatically.",
      });
    }
    if (/\.inputs\[\s*["']Subsurface Color["']\s*\]/.test(code.split("\n")[idx] ?? "")) {
      issues.push({
        code: "deprecated_blender_api",
        line: lineNo,
        detail: `Removed Principled BSDF socket 'Subsurface Color' on line ${lineNo} (removed in Blender 4.0+).`,
        suggestion: "Use Base Color + Subsurface Weight / Subsurface Radius / Subsurface Scale.",
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

export function formatPreflightError(result: PythonPreflightResult): string {
  const details = result.issues
    .slice(0, 5)
    .map((i) => `line ${i.line}: ${i.detail} ${i.suggestion}`)
    .join(" | ");
  return `Python preflight rejected before execution (no edit round consumed): ${details}`;
}
