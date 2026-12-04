/** Repeatable `--flag value` arguments; values accumulate rather than overwrite. */
export function parseArgs(argv: string[], booleanFlags: ReadonlySet<string> = new Set(["yes"])): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const value = booleanFlags.has(key) ? "true" : (argv[++i] ?? "");
    out.set(key, [...(out.get(key) ?? []), value]);
  }
  return out;
}
