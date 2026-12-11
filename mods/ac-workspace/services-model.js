// The parts of the Services view that only decide things: how a project's files become a list of
// services, and how one configuration becomes the command that runs it. Asserted in
// _tests/check.cjs (`node mods/ac-workspace/_tests/check.cjs`), so keep them free of Herdr.

const TERM_PREFIX = "svc-"; // names of the terminals launch.json configurations run in

export const term = (name) => TERM_PREFIX + String(name).replace(/[^\w.-]+/g, "-").slice(0, 24);

export const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// ${workspaceFolder}, ${workspaceFolder:name} and ${workspaceRoot} are the repository the file
// came from; ${env:V} is left to the shell, which runs with the user's own environment.
// A value for `export K=…`: single quotes keep it literal except where an ${env:…} reference
// became a shell variable, which has to stay in double quotes to expand.
export const shellValue = (value) => /[$`]/.test(String(value))
  ? `"${String(value).replace(/["\\]/g, "\\$&")}"`
  : quote(value);

export const expand = (value, root) => String(value ?? "")
  .replace(/\$\{workspaceFolder(?::[^}]*)?\}|\$\{workspaceRoot\}/g, root)
  .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => `$${name}`);

// VS Code's .jsonc: comments and trailing commas are allowed, JSON.parse is not. Rewritten
// character by character because "//" inside a string is a value, not a comment.
export function stripJSONC(text) {
  let out = "", i = 0, inString = false;
  while (i < text.length) {
    const ch = text[i], next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 2; continue; }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i++; continue; }
    if (ch === "/" && next === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

// A launch.json configuration as the command that runs it: build the program, then replace the
// shell with it (so stopping the terminal is stopping the service). `name` only names the binary
// when the configuration has no output of its own.
export function launchScript(config, root, name) {
  const output = config.output ?? `${root}/bin/${term(name)}`;
  const env = Object.entries(config.env ?? {})
    .map(([k, v]) => `export ${k}=${shellValue(expand(v, root))}`)
    .join("; ");
  const build = `go build ${config.buildFlags ?? ""} -o ${quote(output)} ${quote(config.program ?? "")}`.replace(/\s+/g, " ");
  const run = [quote(output), ...(config.args ?? []).map((a) => (/[$`"\s]/.test(a) ? quote(a) : a))].join(" ");
  return `${env ? `${env}; ` : ""}${build} && exec ${run}`;
}
