export function parseWorldgenMode(args: readonly string[]) {
  const mode = args[0] ?? "--check";
  if (args.length > 1 || (mode !== "--check" && mode !== "--daemon" && mode !== "--once"))
    throw new Error("Usage : worldgen-worker.ts [--check|--once|--daemon]");
  return { mode, automaticRecovery: mode === "--daemon" };
}
