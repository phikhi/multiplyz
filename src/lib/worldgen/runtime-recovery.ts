import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type FailedWorld = {
  lastError: string | null;
  updatedAt: Date;
  attempts: number;
  qaAttempts: number;
};

const budgetError = "Plafond mensuel de génération atteint.";
const transient =
  /(?:HTTP (?:408|429|500|502|503|504)\b|timed? ?out|timeout|fetch failed|network)/iu;

/** Leave fallback available without hammering a failing provider or permanently losing a slot. */
export function mayRetryWorld(job: FailedWorld, now: Date): boolean {
  const reason = job.lastError ?? "";
  if (reason.includes(budgetError))
    return job.updatedAt.toISOString().slice(0, 7) !== now.toISOString().slice(0, 7);
  if (/HTTP 4(?!08\b|29\b)\d{2}\b/.test(reason)) return false;
  const retryable =
    transient.test(reason) ||
    reason.startsWith("QA kid-safe échouée") ||
    reason.startsWith("Plan déjà réservé pour un autre milieu") ||
    reason.startsWith("Conception déjà demandée sans plan valide") ||
    reason.startsWith("Publication interrompue") ||
    reason.startsWith("Monde précédent indisponible");
  if (!retryable) return false;
  const failures = Math.max(job.attempts, job.qaAttempts);
  const wait = Math.min(24 * 60, 10 * 2 ** Math.min(8, Math.max(0, failures - 1)));
  return now.getTime() >= job.updatedAt.getTime() + wait * 60_000;
}

function readJson(path: string) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

/** Preserve every previous plan and request marker; never assign an old plan to a new habitat. */
export function automaticDesignDirectory(root: string, index: number, theme: string): string {
  if (!/^[a-z0-9-]+$/.test(theme)) throw new Error("Milieu invalide.");
  const stem = `world-${index}`;
  const legacy = readJson(join(root, stem + ".json"));
  if (legacy?.theme === theme) return root;
  const legacyRequest = readJson(join(root, stem + "-requested.json"));
  const legacyFailure = readJson(join(root, stem + "-failed.json"));
  if (legacyRequest?.theme === theme && !legacyFailure?.reason?.match(transient)) return root;
  const themed = join(root, "themes", theme);
  for (let attempt = 0; ; attempt++) {
    const dir = attempt === 0 ? themed : join(themed, stem + "-retry-" + attempt);
    if (existsSync(join(dir, stem + ".json"))) return dir;
    const failed = readJson(join(dir, stem + "-failed.json"));
    // Unknown or interrupted responses remain fail-closed. Confirmed transient failures can retry.
    if (
      !failed ||
      typeof failed.reason !== "string" ||
      (!transient.test(failed.reason) && !failed.reason.includes(budgetError))
    )
      return dir;
  }
}

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Store only completed provider outputs, private to the worker and keyed by exact request data. */
export function readOutput(directory: string, input: string): Buffer | undefined {
  const path = join(directory, hash(input));
  return existsSync(path) ? readFileSync(path) : undefined;
}

export function durableOutput(directory: string, input: string, producer: () => Promise<Buffer>) {
  const path = join(directory, hash(input));
  if (existsSync(path)) return Promise.resolve(readFileSync(path));
  return producer().then((bytes) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const staged = `${path}.${randomUUID()}.tmp`;
    writeFileSync(staged, bytes, { flag: "wx", mode: 0o600 });
    renameSync(staged, path);
    return bytes;
  });
}

export function imageInputKey(
  model: string,
  input: { prompt: string; refImages?: readonly { mimeType: string; data: Buffer }[] },
  revision: number,
) {
  return JSON.stringify([
    model,
    revision,
    input.prompt,
    input.refImages?.map((ref) => [ref.mimeType, hash(ref.data)]),
  ]);
}
