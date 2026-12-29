import { check } from "./errors.js";
import { methods } from "./contract.js";
import { aliases, globals, registry, rpcSpec } from "./specs.js";

declare const __FLOW_SKILL__: string;
export const guide = __FLOW_SKILL__;

// Produce static scripts. Completing a command does not start a process, read
// project files or require a running server.
function completionRows() {
  const entries = new Map(registry);
  for (const method of methods) entries.set("rpc " + method, rpcSpec(method));
  const names = Object.entries(aliases).sort(([a], [b]) => b.length - a.length);
  for (const [alias, target] of names) {
    for (const [path, spec] of [...entries]) {
      if (path === target || path.startsWith(target + " ")) entries.set(alias + path.slice(target.length), spec);
    }
  }
  const table = new Map<string, Set<string>>();
  function row(path: string) {
    if (!table.has(path)) table.set(path, new Set());
    return table.get(path)!;
  }
  for (const [path, spec] of entries) {
    let prefix = "";
    for (const word of path.split(" ")) {
      row(prefix).add(word);
      prefix = (prefix + " " + word).trim();
    }
    const flags = row(path);
    for (const key of Object.keys(spec.flags)) flags.add("--" + key);
  }
  return [...table].map(([path, words]) => [path, [...words].sort().join(" ")] as const);
}

export function completion(shell: string) {
  check(["powershell", "pwsh", "bash", "zsh"].includes(shell), "请选择 powershell、bash 或 zsh。");
  const rows = completionRows();
  const globalFlags = Object.keys(globals).map(name => "--" + name).join(" ");
  const withValue = Object.entries(globals).filter(([, type]) => type !== "boolean").map(([name]) => "--" + name);
  if (shell === "bash" || shell === "zsh") {
    const zsh = shell === "zsh";
    return [
      ...(zsh ? ["#compdef flow"] : []),
      "_flow_complete() {",
      "  local key='' options='' word i",
      zsh ? '  local current="${words[CURRENT]}"' : '  local current="${COMP_WORDS[COMP_CWORD]}"',
      zsh ? "  for ((i=2; i<CURRENT; ++i)); do" : "  for ((i=1; i<COMP_CWORD; ++i)); do",
      zsh ? '    word="${words[i]}"' : '    word="${COMP_WORDS[i]}"',
      '    case "$word" in',
      "      " + withValue.join("|") + ") ((++i)) ;;",
      '      -*) ;;',
      '      *) key="${key:+$key }$word" ;;',
      "    esac",
      "  done",
      "  while true; do",
      '    case "$key" in',
      ...rows.map(([key, options]) => "      '" + key + "') options='" + options + "'; break ;;"),
      '      *" "*) key="${key% *}" ;;',
      '      *) return 1 ;;',
      "    esac",
      "  done",
      '  if [[ "$current" == -* ]]; then options="$options ' + globalFlags + '"; fi',
      zsh ? "  compadd -- ${=options}" : '  COMPREPLY=( $(compgen -W "$options" -- "$current") )',
      "}",
      zsh ? "compdef _flow_complete flow" : "complete -o default -F _flow_complete flow",
    ].join("\n");
  }
  return [
    "Register-ArgumentCompleter -Native -CommandName flow,flow.exe -ScriptBlock {",
    "  param($wordToComplete, $commandAst, $cursorPosition)",
    "  $table = @{",
    ...rows.map(([key, options]) => "    '" + key + "' = '" + options + "'"),
    "  }",
    "  $key = ''",
    "  $skipNext = $false",
    "  foreach ($part in ($commandAst.CommandElements | Select-Object -Skip 1)) {",
    "    if ($part.Extent.StartOffset -ge ($cursorPosition - $wordToComplete.Length)) { break }",
    "    if ($skipNext) { $skipNext = $false; continue }",
    "    $word = $part.Extent.Text",
    "    if ($word -in @('" + withValue.join("','") + "')) { $skipNext = $true; continue }",
    "    if ($word.StartsWith('-')) { continue }",
    "    $next = ($key + ' ' + $word).Trim()",
    "    if (!$table.ContainsKey($next)) { break }",
    "    $key = $next",
    "  }",
    "  $options = $table[$key]",
    "  if ($wordToComplete -like '-*') { $options += ' " + globalFlags + "' }",
    "  $options -split ' ' | Where-Object { $_ -and $_.StartsWith($wordToComplete) } | Sort-Object -Unique",
    "}",
  ].join("\n");
}
