// id language support for VS Code: linting by running bin/idc --check and turning its
// `file:line: error|warning: message` output into diagnostics. (Syntax
// highlighting is declarative -- see syntaxes/id.tmLanguage.json.)

const vscode = require("vscode");
const cp = require("child_process");
const path = require("path");
const fs = require("fs");

let diagnostics;
const timers = new Map();   // document uri string -> debounce timer

function activate(context) {
  diagnostics = vscode.languages.createDiagnosticCollection("id");
  context.subscriptions.push(diagnostics);

  context.subscriptions.push(
    vscode.commands.registerCommand("id.lint", () => {
      const ed = vscode.window.activeTextEditor;
      if (ed && ed.document.languageId === "id") {
        lint(ed.document);
      }
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => maybeLint(doc, true))
  );
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => maybeLint(doc, true))
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (cfg().get("lint.run") === "onType") {
        debounce(e.document);
      }
    })
  );
  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.languageId === "id") {
        diagnostics.delete(doc.uri);
      }
    })
  );

  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider("id", { provideDefinition })
  );
  context.subscriptions.push(
    vscode.languages.registerReferenceProvider("id", { provideReferences })
  );
  context.subscriptions.push(
    vscode.languages.registerDocumentSymbolProvider("id", {
      provideDocumentSymbols,
    })
  );

  // lint anything already open
  vscode.workspace.textDocuments.forEach((doc) => maybeLint(doc, true));
}

const WORD = /[A-Za-z_][A-Za-z0-9_]*/;
const FUNCTION_LINE = /^(?:pure |native )?([A-Za-z_][A-Za-z0-9_]*)\(/;
const STRUCT_LINE = /^struct ([A-Za-z_][A-Za-z0-9_]*)/;
const GLOBAL_LINE = /^[a-z]+(?:\[\])* ([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const NOT_FUNCTIONS = new Set(["given", "then", "import", "if", "while", "return", "chain"]);

// The project a file belongs to: the nearest directory above it holding a
// conf.id, which is the root idc reads; the file's own directory without one.
function confRoot(filePath) {
  let dir = path.dirname(filePath);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, "conf.id"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir || isBoundary(dir)) break;
    dir = parent;
  }
  return path.dirname(filePath);
}

// The standard library bin/idc would compile against, in the order bin/idc
// looks for it: $IDSTD_HOME, then an idstd beside or above the compiler.
function stdlibRoot(idc) {
  if (process.env.IDSTD_HOME && fs.existsSync(process.env.IDSTD_HOME)) {
    return process.env.IDSTD_HOME;
  }
  const root = path.dirname(path.dirname(idc));
  for (const rel of [["..", "idstd"], ["..", "..", "idstd"]]) {
    const candidate = path.resolve(root, ...rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// Every top-level name a file defines: functions, natives, structs and
// module-level values, each with its 0-based line.
function definitionsIn(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = FUNCTION_LINE.exec(line);
    if (m && !NOT_FUNCTIONS.has(m[1])) {
      out.push({ name: m[1], line: i, kind: vscode.SymbolKind.Function, text: line });
      continue;
    }
    m = STRUCT_LINE.exec(line);
    if (m) {
      out.push({ name: m[1], line: i, kind: vscode.SymbolKind.Struct, text: line });
      continue;
    }
    m = GLOBAL_LINE.exec(line);
    if (m) {
      out.push({ name: m[1], line: i, kind: vscode.SymbolKind.Variable, text: line });
    }
  }
  return out;
}

function readText(file) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
  if (open) return open.getText();
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    return "";
  }
}

function wordAt(doc, position) {
  const range = doc.getWordRangeAtPosition(position, WORD);
  return range ? doc.getText(range) : null;
}

// Asks bin/idc where a function is (idc --where NAME ROOT searches the project
// and idstd), and falls back to scanning both trees for a struct or a
// module-level value of that name.
function provideDefinition(doc, position) {
  const name = wordAt(doc, position);
  if (!name) return null;
  const idc = findIdc(doc.uri.fsPath);
  const root = confRoot(doc.uri.fsPath);
  return new Promise((resolve) => {
    if (!idc) return resolve(scanDefinition(name, [root]));
    const cwd = path.dirname(path.dirname(idc));
    cp.execFile(
      idc,
      ["--where", name, root],
      { cwd, timeout: 5000 },
      (err, stdout) => {
        const found = [];
        for (const raw of (stdout || "").split(/\r?\n/)) {
          const m = /^(.*?):(\d+):/.exec(raw);
          if (!m) continue;
          const file = path.resolve(cwd, m[1]);
          const line = Math.max(0, parseInt(m[2], 10) - 1);
          found.push(new vscode.Location(vscode.Uri.file(file), new vscode.Position(line, 0)));
        }
        if (found.length) return resolve(found);
        const roots = [root];
        const std = stdlibRoot(idc);
        if (std) roots.push(std);
        resolve(scanDefinition(name, roots));
      }
    );
  });
}

function scanDefinition(name, roots) {
  const found = [];
  for (const root of roots) {
    for (const file of idFilesIn(root)) {
      for (const d of definitionsIn(readText(file))) {
        if (d.name === name) {
          found.push(new vscode.Location(vscode.Uri.file(file), new vscode.Position(d.line, 0)));
        }
      }
    }
  }
  return found;
}

// Every whole-word use of the name in the file's project, and in idstd when
// the name is defined there.
function provideReferences(doc, position, context) {
  const name = wordAt(doc, position);
  if (!name) return [];
  const roots = [confRoot(doc.uri.fsPath)];
  const idc = findIdc(doc.uri.fsPath);
  const std = idc ? stdlibRoot(idc) : null;
  if (std && !roots[0].startsWith(std) && scanDefinition(name, [std]).length) {
    roots.push(std);
  }
  const re = new RegExp("\\b" + name + "\\b", "g");
  const out = [];
  for (const root of roots) {
    for (const file of idFilesIn(root)) {
      const lines = readText(file).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(lines[i]))) {
          if (!context.includeDeclaration && definitionsIn(lines[i]).some((d) => d.name === name)) {
            continue;
          }
          out.push(
            new vscode.Location(
              vscode.Uri.file(file),
              new vscode.Range(i, m.index, i, m.index + name.length)
            )
          );
        }
      }
    }
  }
  return out;
}

function provideDocumentSymbols(doc) {
  return definitionsIn(doc.getText()).map(
    (d) =>
      new vscode.SymbolInformation(
        d.name,
        d.kind,
        "",
        new vscode.Location(doc.uri, new vscode.Range(d.line, 0, d.line, d.text.length))
      )
  );
}

function cfg() {
  return vscode.workspace.getConfiguration("id");
}

function maybeLint(doc, immediate) {
  if (doc.languageId !== "id") return;
  if (cfg().get("lint.run") === "off") return;
  if (immediate) lint(doc);
  else debounce(doc);
}

function debounce(doc) {
  if (doc.languageId !== "id") return;
  if (cfg().get("lint.run") === "off") return;
  const key = doc.uri.toString();
  clearTimeout(timers.get(key));
  const ms = cfg().get("lint.debounce") || 400;
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      lint(doc);
    }, ms)
  );
}

// Count a directory's entries the way idc does: .id files + non-hidden
// subdirectories (other files don't count).
function dirEntryCount(dir) {
  let n = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory() || e.name.endsWith(".id")) n++;
    }
  } catch (e) {
    return 0;
  }
  return n;
}

function hasIdFiles(dir) {
  for (const f of idFilesIn(dir)) return true; // eslint-disable-line no-unused-vars
  return false;
}

function isBoundary(dir) {
  return (
    fs.existsSync(path.join(dir, "bin", "idc")) ||
    fs.existsSync(path.join(dir, ".git"))
  );
}

// Find the project root for a file. A project is a directory tree with at most
// 3 entries per directory, so its root's parent -- a mere container of several
// projects, or the repo itself -- will have >3 entries (or be the repo
// boundary). Walk up while the parent still looks like part of one project.
function findProjectRoot(filePath) {
  let dir = path.dirname(filePath);
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (isBoundary(parent)) break;
    if (dirEntryCount(parent) > 3) break;
    if (!hasIdFiles(parent)) break;
    dir = parent;
  }
  return dir;
}

// Locate bin/idc: the configured path, or the nearest one walking up from the
// edited file (checking each directory's own bin/idc, then its idc/bin/idc).
function findIdc(filePath) {
  const configured = (cfg().get("idcPath") || "").trim();
  if (configured) {
    return configured;
  }
  let dir = path.dirname(filePath);
  for (let i = 0; i < 64; i++) {
    for (const rel of [["bin", "idc"], ["idc", "bin", "idc"]]) {
      const candidate = path.join(dir, ...rel);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function lint(doc) {
  const filePath = doc.uri.fsPath;
  const idc = findIdc(filePath);
  if (!idc) {
    return; // no bin/idc found and none configured -- silently skip
  }
  const scope = cfg().get("lint.scope") || "directory";
  const target =
    scope === "file" ? filePath : findProjectRoot(filePath);
  cp.execFile(
    idc,
    [target, "--check"],
    { cwd: path.dirname(path.dirname(idc)), timeout: 15000 },
    (err, stdout, stderr) => {
      publish(parseDiagnostics(stderr || ""), target, scope);
    }
  );
}

// Parse `path:line: error|warning: message` lines into per-file diagnostics.
function parseDiagnostics(text) {
  const re = /^(.*?):(\d+):\s*(error|warning):\s*(.*)$/;
  const byFile = new Map(); // absolute fsPath -> Diagnostic[]
  for (const raw of text.split(/\r?\n/)) {
    const m = re.exec(raw);
    if (!m) continue;
    const file = path.resolve(m[1]);
    const line = Math.max(0, parseInt(m[2], 10) - 1);
    const severity =
      m[3] === "warning"
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error;
    const range = lineRange(file, line);
    const d = new vscode.Diagnostic(range, m[4], severity);
    d.source = "idc";
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(d);
  }
  return byFile;
}

// A range covering the offending line's text (first non-space to end), so the
// squiggle lands on the code rather than the indentation.
function lineRange(file, line) {
  let text = "";
  const open = vscode.workspace.textDocuments.find(
    (d) => d.uri.fsPath === file
  );
  if (open && line < open.lineCount) {
    text = open.lineAt(line).text;
  } else {
    try {
      text = (fs.readFileSync(file, "utf8").split(/\r?\n/)[line] || "");
    } catch (e) {
      /* ignore */
    }
  }
  const start = text.length - text.replace(/^\s+/, "").length;
  const end = Math.max(start + 1, text.length);
  return new vscode.Range(line, start, line, end);
}

// Replace diagnostics for every .id file in the linted scope, so fixed errors
// clear (idc reports one error at a time, plus any warnings).
function publish(byFile, target, scope) {
  const files =
    scope === "file" ? [target] : idFilesIn(target);
  for (const f of files) {
    const abs = path.resolve(f);
    const uri = vscode.Uri.file(abs);
    diagnostics.set(uri, byFile.get(abs) || []);
    byFile.delete(abs);
  }
  // any remaining files named in messages but outside the scope set
  for (const [abs, diags] of byFile) {
    diagnostics.set(vscode.Uri.file(abs), diags);
  }
}

// Every .id file in a project tree (so fixed errors clear across the project).
function idFilesIn(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith(".id")) out.push(p);
    }
  }
  return out;
}

function deactivate() {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  if (diagnostics) diagnostics.clear();
}

module.exports = { activate, deactivate };
