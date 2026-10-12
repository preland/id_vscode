# id language — VS Code extension

Syntax highlighting and linting for the `id` language (checked by `bin/idc`).

- **Coloring** — a TextMate grammar for comments, keywords (`if else while
  return`, `export import`), types (`int float string void`), the builtins
  (`print input read_all len character_code_at chr to_int push pop put flush getkey
  sleep_ms ticks`), strings with escapes, numbers, function names, and
  operators.
- **Linting** — runs `bin/idc --check` in the background and turns its
  `file:line: error|warning: …` output into editor diagnostics (red/yellow
  squiggles), updating as you type.

## Install (from source)

This extension isn't published to the Marketplace. To run it:

```sh
# open the extension folder in VS Code and press F5 ("Run Extension"),
# or install it into your editor:
cd editors/vscode-id
npx @vscode/vsce package        # produces id-lang-0.1.0.vsix
code --install-extension id-lang-0.1.0.vsix
```

Open any `.id` file and you get coloring immediately; linting starts once
`bin/idc` is found.

## How linting finds `bin/idc`

By default the extension searches upward from the edited file for `bin/idc` or
`idc/bin/idc` (so it just works inside this repo). Override it with the
`id.idcPath` setting. It lints by invoking `bin/idc <target> --check`, which
runs the rules only (action limit, function-per-file limit, name/type
consistency, export/import access, type checking, uniqueness) and builds
nothing. It needs idstd, which `bin/idc` finds through `$IDSTD_HOME` or a
sibling `idstd/` checkout.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `id.idcPath` | `""` | Path to `bin/idc`. Empty = search upward from the file. |
| `id.lint.scope` | `directory` | `directory` compiles the file's whole folder as one program (catches cross-file and import errors, matching how `id` programs are built); `file` compiles just the open file. |
| `id.lint.run` | `onType` | `onType`, `onSave`, or `off`. |
| `id.lint.debounce` | `400` | Milliseconds idle before linting while typing. |

Command: **id: Lint now** re-runs the linter on demand.

## Notes

- `id` programs are usually a directory of files compiled together, so the
  default `directory` scope is the most accurate. Switch to `file` scope for
  stand-alone snippets if cross-file references produce false positives.
