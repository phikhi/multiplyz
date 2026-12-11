import "server-only";
import { and, count, eq, gte, lt, inArray, sql, type SQL } from "drizzle-orm";
import { getWorldGenConfig, type WorldGenConfig } from "@/config/server-config";
import { CURATED_THEMES, type CuratedTheme } from "@/config/worldgen-themes";
import type { AppDatabase } from "@/lib/db";
import { jobs, progress, worlds, type JobStatus } from "@/lib/db/schema";
import { generateWorld, ESTIMATED_EUR_PER_IMAGE, type GeneratedWorld } from "./generate-world";
import {
  assessWorldAssetsAsync,
  defaultInspector,
  moderatedStatusAfterQaPass,
  type AsyncWorldInspector,
} from "./qa";
import { readHouseholdSettings } from "@/lib/parent/settings";
import { readMasterBytesFromDisk } from "./socle-assets";
import { assertFutureWorld } from "./future-worlds";
import { publishRuntimeCatalogue } from "./runtime-catalogue";

/**
 * **Worker daemon — logique cœur** (WORLDGEN §2/§3/§6, stories 6.4 + 6.5, épic #6). Consommé par
 * un process daemon **séparé** (`scripts/worldgen-worker.ts`, prêt à configurer sous Forge).
 * Le raccordement disque/vision est dans `runtime.ts`. Ce module conserve la **logique testable** :
 *
 * 1. `ensureBuffer` — maintient `bufferAhead` mondes d'avance sur le `world_index` courant
 *    (dérivé de `progress`) : chaque monde manquant de la fenêtre est **enqueue** (job
 *    `generate_world` `pending`), sous garde de **plafond budgétaire mensuel** (WORLDGEN §2).
 * 2. `processNextJob` — prend un job `pending` → `running` → appelle le générateur (6.3,
 *    **injecté/mockable** → zéro appel réseau réel en CI) → **QA kid-safe** (6.5, WORLDGEN §6) →
 *    persiste le statut de modération du monde (`active` auto OU `buffered` en attente d'approbation
 *    parent, selon le toggle ⚙️) + job `done`. Sur échec générateur (réseau) : `attempts += 1`,
 *    `failed` après `maxRetries`. Sur **rejet QA** : régénère, `failed` après `qa.maxAttempts`
 *    (le monde reste sur le fallback, jamais `active` sans QA — WORLDGEN §6).
 * 3. **Reprise après crash** : un job `running` **orphelin** (worker mort avant `done`) est
 *    remis `pending` au boot (`recoverStaleJobs`) → re-tentable, sans perte ni double.
 * 4. `approveWorld` — **mécanisme de validation parent** (6.5, WORLDGEN §6) : transitionne un monde
 *    `buffered` QA-validé → `active` en enregistrant l'identité **parent** (`approvedBy`). L'UI vit
 *    dans l'espace parent (épic #7) — ici seul le mécanisme de transition d'état.
 *
 * **Budget ⚙️ qui AGIT** (le cœur de 6.4, rétro #155) : 6.1/6.3 ont **posé** `monthlyBudgetEur`
 * et **rapporté** le coût sans rien enforcer ; 6.4 le **consomme**. La dépense du mois courant
 * est **dérivée des données existantes** (`worlds.createdAt` du mois × coût estimé/monde) —
 * **aucun** changement de contrat data (pas de colonne/table de coût ajoutée). Avant d'enqueue
 * un monde, si `dépense + coût_prochain > plafond` → on **cesse d'enqueue** (garde à effet
 * observable, mutation-prouvée).
 *
 * **Idempotence** (#82/#144) : re-jouer un job (même `world_index`) ne crée **jamais** un 2ᵉ
 * monde au même index. Deux couches : (1) `ensureBuffer` n'enqueue pas deux fois le même index
 * (monde déjà présent OU job actif en file) → pas de double **appel** `generate` par doublon de
 * job ; (2) l'unicité de **persistance** du monde est garantie par le générateur 6.3 lui-même,
 * qui upsert par **PK déterministe** `id` (`world:${worldIndex}`) via `onConflictDoUpdate` (testé
 * séparément en 6.3) — un rejeu écrase la même ligne, jamais une 2ᵉ.
 *
 * **SERVER-ONLY** (importe la couche DB + le générateur). `now`/générateur **injectés** (horloge
 * serveur + zéro I/O réseau en test, LEARNINGS #46).
 */

/** Statuts de job considérés **actifs** (déjà en file / en cours) — un monde à cet index est déjà pris en charge. */
export const ACTIVE_JOB_STATUSES: readonly JobStatus[] = ["pending", "running"] as const;

/** Type de job de génération de monde (WORLDGEN §3). Extensible (Stage A/B, QA). */
export const GENERATE_WORLD_JOB = "generate_world" as const;

/**
 * **Nombre d'images payantes par monde** (WORLDGEN §2 « ~10-12 images/monde » : fond + tuiles +
 * variante Teddy + 6-8 créatures + 1 légendaire). ⚙️ d'**estimation de coût** (pas d'enforcement
 * fin) : sert à borner **à l'avance** la dépense mensuelle sans générer. On retient la **borne
 * haute** → estimation **prudente** (surestime plutôt que sous-estime, pour ne jamais dépasser le
 * plafond). Le générateur produit `fond + tuiles + Teddy` (3 non-créature) + `eggPool` œufs + 1
 * légendaire, avec `eggPool + 1 = total ∈ [minTotal, maxTotal]` → borne haute d'images = 3 + `maxTotal`.
 */
export const MAX_PAID_IMAGES_PER_WORLD = 3 + 8;

/** Coût **estimé prudent** d'un monde en euros (borne haute d'images × coût/image, WORLDGEN §2). */
export const ESTIMATED_EUR_PER_WORLD = MAX_PAID_IMAGES_PER_WORLD * ESTIMATED_EUR_PER_IMAGE;

/**
 * **Thème d'un monde** — sélection **déterministe** cyclique sur le pool curaté (WORLDGEN §4.1/§7 :
 * reproductibilité, même `world_index` ⇒ même thème). Le cycle `mod` sur ≥ 6 thèmes espace
 * naturellement les répétitions bien au-delà de la fenêtre de buffer (2) → aucun doublon adjacent
 * (le générateur rejette de toute façon un slug récent). Pure.
 */
export function themeForWorld(worldIndex: number): CuratedTheme {
  // `worldIndex` ≥ 0 (position sur la carte infinie) ; le double `% + %` reste correct même si un
  // appelant passait un index négatif (cycle stable, jamais d'index de tableau négatif).
  const i = ((worldIndex % CURATED_THEMES.length) + CURATED_THEMES.length) % CURATED_THEMES.length;
  return CURATED_THEMES[i];
}

/** Dépendances injectables du worker (tests → zéro appel réseau réel, horloge déterministe). */
export interface WorkerDeps {
  afterActivate?: (db: Pick<AppDatabase, "insert" | "select">, world: GeneratedWorld) => void;
  /** Runtime may preserve socle/visited worlds and stop re-enqueueing exhausted jobs. */
  mayEnqueue?: (db: Pick<AppDatabase, "select">, worldIndex: number) => boolean;
  /** Optional runtime guard checked atomically with activation, after asynchronous QA. */
  beforeActivate?: (db: Pick<AppDatabase, "select">, worldIndex: number) => void;
  /**
   * Générateur de monde (défaut : `generateWorld` 6.3). **Mocké en test** (zéro appel réseau
   * réel, DoD). Reçoit la connexion, le thème, l'index, les thèmes récents.
   */
  generate: (
    db: AppDatabase,
    theme: string,
    worldIndex: number,
    recentThemeSlugs: readonly string[],
  ) => Promise<GeneratedWorld>;
  /** Horloge serveur injectée (jamais `Date.now()` interne, LEARNINGS #46). */
  now: () => Date;
  /** Config worldgen (défaut : config centrale). Injectée en test. */
  config: WorldGenConfig;
  /**
   * **Inspecteur vision kid-safe** (QA WORLDGEN §6, story 6.5). Produit les signaux (texte OCR,
   * score effrayant, score de style) de chaque asset généré. Défaut : `defaultInspector`
   * (**fail-closed** — lève tant qu'aucun classifieur vision réel n'est branché → le monde reste
   * sur le fallback, jamais actif). **Injecté en test** (signaux d'échec pour exercer chaque règle).
   */
  inspect: AsyncWorldInspector;
  /**
   * **Chargeur des octets RÉELS du master Teddy** pour l'ancrage img2img de la variante Teddy des
   * mondes **générés** (WORLDGEN §8, ADR 0009). Le worker prod le **passe à `generateWorld`** dans
   * ses deps (`{ loadMasterBytes }`) → l'ancrage sur le master figé (#158) devient **effectif sur le
   * chemin mondes-générés**, pas seulement sur le socle (#181). Défaut committé = `readMasterBytesFromDisk`
   * (vrai lecteur disque **contraint** sous `storage/reference/`, garde anti-traversal) — **symétrique
   * de l'owner-run du socle**. C'est un **point d'injection RÉEL** (rétro #184, raison d'être de cette
   * story #186) : **surchargeable** via l'argument de `resolveWorkerDeps`, mocké en test par un FAKE
   * (jamais de lecture disque réelle en CI, où le PNG master est gitignoré → 0 régression). Un master
   * **absent** au runtime prod → l'exception disque **remonte comme un échec générateur** (`processNextJob`
   * l'attrape : job `retry`/`failed`, monde jamais `active`) = **loud fail-closed**, **jamais** de repli
   * silencieux sur le marqueur `masterRefBytes` (qui produirait un Teddy hors-style, ADR 0009).
   */
  loadMasterBytes: (assetRef: string) => Buffer;
}

/** Résout les dépendances par défaut (prod), surchargées en test. */
export function resolveWorkerDeps(overrides?: Partial<WorkerDeps>): WorkerDeps {
  // Loader disque du master résolu EN AMONT du thunk `generate` (un object literal ne peut pas
  // référencer une sœur) : défaut committé = `readMasterBytesFromDisk`, surchargeable par l'argument.
  const loadMasterBytes = overrides?.loadMasterBytes ?? readMasterBytesFromDisk;
  return {
    mayEnqueue: overrides?.mayEnqueue,
    afterActivate: overrides?.afterActivate,
    beforeActivate: overrides?.beforeActivate,
    generate:
      overrides?.generate ??
      // **Injection RÉELLE** du loader disque dans les deps de `generateWorld` (ancrage img2img de la
      // variante Teddy sur le master figé, ADR 0009 / WORLDGEN §8) : tue le « faux point d'injection »
      // #184 où le défaut de `generateWorld` (`masterRefBytes` = marqueur, le chemin encodé) laissait
      // l'ancrage **inerte** sur le chemin mondes-générés (Teddy hors-style en prod, issue #186).
      // Symétrique de l'owner-run du socle (#181, `readMasterBytesFromDisk` injecté). Le défaut de
      // `generateWorld` reste **inchangé** (marqueur no-I/O) → isolation des tests 6.3 préservée.
      ((db, theme, worldIndex, recent) =>
        generateWorld(db, theme, worldIndex, recent, { loadMasterBytes })),
    loadMasterBytes,
    now: overrides?.now ?? (() => new Date()),
    config: overrides?.config ?? getWorldGenConfig(),
    inspect: overrides?.inspect ?? defaultInspector,
  };
}

/**
 * **Bornes du mois courant** (epoch ms) `[début, débutMoisSuivant[` en **UTC** — le plafond
 * budgétaire est **mensuel** (WORLDGEN §2). UTC (pas l'heure locale du serveur) = frontière de
 * mois **déterministe** et indépendante du fuseau du VPS (reproductible en test/prod). Pure.
 */
export function monthBounds(now: Date): { start: number; end: number } {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return { start, end };
}

/**
 * **Dépense estimée du mois courant** en euros (WORLDGEN §2), **dérivée des données existantes** :
 * nombre de mondes créés dans le mois × coût estimé prudent/monde. **Aucun** compteur persisté
 * (pas de changement de contrat data) : `worlds.createdAt` est la source. Un monde payé = un
 * `worlds` (cache permanent, WORLDGEN §1) → compter les lignes du mois estime la dépense engagée.
 */
export function currentMonthSpendEur(db: AppDatabase, now: Date): number {
  const { start, end } = monthBounds(now);
  // `count()` sur un agrégat renvoie TOUJOURS une ligne avec un entier ≥ 0 (jamais NULL, jamais
  // zéro-ligne) → pas de `?? 0` défensif (branche inatteignable = non testable, à ne pas poser —
  // rétro #143). `.get()` d'un agrégat est garanti défini.
  const worldsThisMonth = db
    .select({ n: count() })
    .from(worlds)
    .where(and(gte(worlds.createdAt, new Date(start)), lt(worlds.createdAt, new Date(end))))
    .get()!.n;
  return worldsThisMonth * ESTIMATED_EUR_PER_WORLD;
}

/**
 * Le plafond mensuel **autorise-t-il** un monde payant de plus, sachant une dépense **déjà
 * projetée** ? (garde budget WORLDGEN §2, rétro #155). `true` ⇔ `dépense + coût_prochain ≤
 * plafond`. Borne **inclusive** (`≤`) : atteindre pile le plafond est toléré, le **dépasser**
 * non. Pure.
 */
export function budgetAllowsNextWorld(spentEur: number, config: WorldGenConfig): boolean {
  return spentEur + ESTIMATED_EUR_PER_WORLD <= config.monthlyBudgetEur;
}

/** Un monde existe-t-il déjà à cet index ? (unicité `worlds.world_index`, WORLDGEN §5). */
export function worldExists(db: AppDatabase, worldIndex: number): boolean {
  const row = db
    .select({ index: worlds.index })
    .from(worlds)
    .where(eq(worlds.index, worldIndex))
    .get();
  return row !== undefined;
}

/**
 * **`world_index` encodé dans `jobs.payload`, extrait en SQL** (#177) — `json_extract(payload,
 * '$.worldIndex')` (clé posée par `serializeJobPayload`), **gardé par `json_valid`** : un payload
 * **malformé** (json corrompu) donne `NULL` (via le `CASE`) au lieu de faire **lever** `json_extract`
 * (« malformed JSON »). Cette garde préserve l'**équivalence** avec le filtre mémoire historique
 * (`parseWorldIndex` **tolérait** le json illisible en renvoyant `null` → non compté). Un payload
 * valide mais **sans** `worldIndex` → `json_extract` renvoie `NULL` → non compté (idem `parseWorldIndex`).
 */
function payloadWorldIndexSql(): SQL {
  return sql`CASE WHEN json_valid(${jobs.payload}) THEN json_extract(${jobs.payload}, '$.worldIndex') END`;
}

/**
 * Un job **actif** (`pending`/`running`) couvre-t-il déjà ce `world_index` ? (anti-doublon
 * d'enqueue, idempotence #82). Le `world_index` est encodé dans le `payload` json du job.
 *
 * **Filtre poussé en SQL** (#177) : `payloadWorldIndexSql() = ?` — SQLite lit l'index directement
 * dans le json du `payload`, au lieu de scanner **toutes** les lignes actives puis de filtrer en
 * mémoire (`parseWorldIndex`). Le `count` agrégé renvoie toujours une ligne (jamais NULL) → `> 0` =
 * un job actif couvre déjà cet index. Comportement **identique** à l'ancien scan mémoire (y compris
 * la tolérance au json malformé, cf. `payloadWorldIndexSql`).
 */
export function hasActiveJobForWorld(db: AppDatabase, worldIndex: number): boolean {
  return (
    db
      .select({ n: count() })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, GENERATE_WORLD_JOB),
          inArray(jobs.status, [...ACTIVE_JOB_STATUSES]),
          sql`${payloadWorldIndexSql()} = ${worldIndex}`,
        ),
      )
      .get()!.n > 0
  );
}

/** Charge utile d'un job `generate_world` : l'index du monde à générer (WORLDGEN §3). */
export interface GenerateWorldPayload {
  readonly worldIndex: number;
}

/** Sérialise la charge utile d'un job `generate_world` (json stocké dans `jobs.payload`). */
export function serializeJobPayload(worldIndex: number): string {
  return JSON.stringify({ worldIndex } satisfies GenerateWorldPayload);
}

/**
 * Extrait le `worldIndex` d'un `payload` json de job, ou `null` si illisible/absent (garde de
 * forme : le payload est stocké en texte → un json corrompu ne doit pas planter le worker).
 */
export function parseWorldIndex(payload: string): number | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "worldIndex" in parsed &&
      typeof (parsed as { worldIndex: unknown }).worldIndex === "number" &&
      Number.isInteger((parsed as { worldIndex: number }).worldIndex)
    ) {
      return (parsed as { worldIndex: number }).worldIndex;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * **`world_index` courant de l'enfant** (buffer WORLDGEN §3) = **max** `world_index` **atteint**
 * dans `progress` (la progression est la trace des mondes joués). `-1` si aucune progression
 * (base neuve) → la fenêtre de buffer démarre alors au monde 0 (`currentIndex + 1 = 0`).
 *
 * Mondes **partagés** entre profils du foyer (WORLDGEN §1, pas de FK profil sur `worlds`) → le
 * buffer suit le **foyer** : max sur **tous** les profils (le plus avancé tire l'avance pour tous).
 * Lecture seule. C'est la **source de vérité** du `currentIndex` passé à `ensureBuffer` en prod
 * (le daemon appelle ce dérivateur) ; les tests peuvent passer un `currentIndex` explicite.
 */
export function currentWorldIndexFromProgress(db: AppDatabase): number {
  const row = db
    .select({ max: sql<number | null>`max(${progress.worldIndex})` })
    .from(progress)
    .get();
  // `MAX` renvoie NULL sur zéro ligne (aucune progression) → base neuve, index courant `-1`.
  return row?.max ?? -1;
}

/**
 * **Indices cibles du buffer** (géométrie **invariante**, rétro #123) : la fenêtre d'avance
 * `[currentIndex + 1 .. currentIndex + bufferAhead]`. Le **nombre** d'indices ne dépend QUE de
 * `bufferAhead` (config) — jamais d'un autre état runtime (dette, mondes déjà générés, budget) :
 * ces derniers filtrent **ensuite** ce qui est réellement enqueue, mais la **cible géométrique**
 * reste constante pour un `currentIndex` donné. Pure.
 *
 * @param currentIndex dernier `world_index` **atteint** par l'enfant (`-1` = base neuve).
 * @param bufferAhead nombre de mondes d'avance ⚙️ (`WorldGenConfig.bufferAhead`).
 */
export function bufferTargetIndices(currentIndex: number, bufferAhead: number): number[] {
  const targets: number[] = [];
  for (let offset = 1; offset <= bufferAhead; offset += 1) {
    const idx = currentIndex + offset;
    // Le buffer ne vise jamais un index négatif (`currentIndex ≥ -1`, `offset ≥ 1` ⇒ `idx ≥ 0`).
    // Borne défensive explicite (jamais de job pour un monde inexistant côté carte).
    if (idx >= 0) targets.push(idx);
  }
  return targets;
}

/** Résultat d'un `ensureBuffer` : les index effectivement enqueue + ceux sautés (budget/déjà pris). */
export interface EnsureBufferResult {
  /** Index pour lesquels un job `generate_world` `pending` a été inséré (ordre croissant). */
  readonly enqueued: number[];
  /** Index **cibles** sautés car un plafond budgétaire a été atteint (WORLDGEN §2). */
  readonly skippedForBudget: number[];
  /** Index **cibles** sautés car déjà couverts (monde existant ou job actif) — idempotence. */
  readonly skippedExisting: number[];
}

/**
 * **Garantit le buffer d'avance** (WORLDGEN §3) : pour chaque index cible de la fenêtre
 * `[currentIndex + 1 .. currentIndex + bufferAhead]`, si le monde n'existe pas **et** qu'aucun
 * job actif ne le couvre déjà, on **enqueue** un job `generate_world` `pending` — tant que le
 * **plafond budgétaire mensuel** l'autorise (WORLDGEN §2, rétro #155).
 *
 * **Budget qui AGIT** : dès qu'un enqueue ferait `dépense + coût_prochain > plafond`, on cesse
 * d'enqueue (les index restants → `skippedForBudget`). La dépense **projetée** cumule la dépense
 * déjà engagée ce mois (mondes générés) + le coût des jobs enqueue **dans cet appel**, pour ne
 * jamais franchir le plafond en une seule rafale. Sans compteur de coût persisté (pas de
 * changement de contrat data), le coût enqueue est estimé au coût prudent/monde.
 *
 * **Idempotence** (#82) : un index déjà couvert (monde existant OU job actif) est **sauté** — on
 * n'enqueue jamais deux fois le même monde. **Géométrie invariante** (#123) : la **cible**
 * (`bufferTargetIndices`) ne dépend que de `currentIndex + bufferAhead`.
 *
 * @param currentIndex dernier `world_index` **atteint** par l'enfant (`-1` = base neuve).
 * @param overrides dépendances injectées (horloge, config) — le générateur n'est PAS utilisé ici.
 */
export function ensureBuffer(
  db: AppDatabase,
  currentIndex: number,
  overrides?: Partial<WorkerDeps>,
): EnsureBufferResult {
  const deps = resolveWorkerDeps(overrides);
  const { config } = deps;
  const now = deps.now();

  const targets = bufferTargetIndices(currentIndex, config.bufferAhead);
  const enqueued: number[] = [];
  const skippedForBudget: number[] = [];
  const skippedExisting: number[] = [];

  // Dépense déjà engagée ce mois (mondes générés). On y ajoute le coût des jobs qu'on enqueue
  // dans cet appel pour ne jamais franchir le plafond en une seule rafale d'enqueue.
  let projectedSpend = currentMonthSpendEur(db, now);

  for (const worldIndex of targets) {
    if (deps.mayEnqueue && !deps.mayEnqueue(db, worldIndex)) {
      skippedExisting.push(worldIndex);
      continue;
    }
    // Idempotence : ne jamais ré-enqueue un monde déjà présent ou déjà en file active (#82).
    if (worldExists(db, worldIndex) || hasActiveJobForWorld(db, worldIndex)) {
      skippedExisting.push(worldIndex);
      continue;
    }
    // Budget qui AGIT (WORLDGEN §2, rétro #155) : refuser d'enqueue si le prochain monde
    // dépasserait le plafond mensuel. Garde stricte sur le dépassement (`≤` toléré).
    if (!budgetAllowsNextWorld(projectedSpend, config)) {
      skippedForBudget.push(worldIndex);
      continue;
    }
    db.insert(jobs)
      .values({
        type: GENERATE_WORLD_JOB,
        payload: serializeJobPayload(worldIndex),
        status: "pending",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    projectedSpend += ESTIMATED_EUR_PER_WORLD;
    enqueued.push(worldIndex);
  }

  return { enqueued, skippedForBudget, skippedExisting };
}

/**
 * Résultat de `processNextJob` : le job traité + son issue (aucun job → `idle`). Pour `retry`/`failed`,
 * `attempts` = le compteur **de la phase qui a échoué** : échec générateur → `jobs.attempts` (vs
 * `maxRetries`) ; rejet QA → `jobs.qa_attempts` (vs `qa.maxAttempts`). Deux compteurs distincts.
 */
export type ProcessResult =
  | { readonly outcome: "idle" }
  | { readonly outcome: "done"; readonly jobId: number; readonly worldIndex: number }
  | {
      readonly outcome: "retry";
      readonly jobId: number;
      readonly worldIndex: number;
      readonly attempts: number;
    }
  | {
      readonly outcome: "failed";
      readonly jobId: number;
      readonly worldIndex: number;
      readonly attempts: number;
    };

/**
 * Prend le **prochain job `pending`** (FIFO par `id`), le passe `running`, appelle le générateur
 * (6.3, injecté → **zéro appel réseau réel** en test), passe le monde à la **QA kid-safe** (6.5),
 * puis persiste **atomiquement** le statut de modération du monde + le job `done`. Aucun job →
 * `{ outcome: "idle" }`.
 *
 * **Deux chemins d'échec, deux compteurs DB DISTINCTS et indépendants** (WORLDGEN §6, bornes exactes) :
 * - **Générateur qui lève** (réseau/gen) : `jobs.attempts += 1` + `last_error`, `pending` tant que
 *   `attempts ≤ maxRetries`, sinon `failed` (le monde reste sur le fallback 6.6).
 * - **Rejet QA** (asset avec texte parasite / effrayant / hors-charte, OU inspecteur fail-closed) :
 *   `jobs.qa_attempts += 1`, régénération `pending` tant que `qa_attempts ≤ qa.maxAttempts`, sinon
 *   `failed`. Le monde reste `buffered` (posé par 6.3) → **jamais** `active` tant que la QA n'a pas
 *   réussi (AC3). **Compteurs séparés** : d'éventuels échecs générateur antérieurs n'amputent PAS
 *   le budget de régénération QA (et inversement) — chaque borne est **exacte**.
 *
 * **Transaction multi-écritures** (#122/#124) : la génération (async) tourne **hors** transaction
 * (better-sqlite3 n'accepte pas d'`await` dans `db.transaction`) ; le générateur persiste déjà le
 * monde `worlds`/`characters` (6.3) — **avec `status = buffered`** (défaut colonne), **AVANT** que
 * cette fonction n'évalue la QA. Ce monde `buffered` pré-QA est donc **visible en base** (WAL) le
 * temps de l'inspection/régénération, éventuellement sur plusieurs tentatives (`pending`↔`running`).
 * La transaction du worker enveloppe les **≥2 écritures** de **finalisation** (uniquement quand la
 * QA a réussi) : (1) mise à jour du **statut de modération** du monde (`active` auto OU `buffered`
 * en attente d'approbation parent, selon le toggle ⚙️) puis (2) mise à jour du job en `status =
 * done`. Si la 2ᵉ (job `done`) échoue **après** la 1ʳᵉ, tout rollback → pas d'état partiel « monde
 * livré mais job jamais fermé ». Mutation-prouvé (test dédié). Un **job `done`** ne survient donc
 * **que** sur QA réussie ⇒ preuve de QA-validation (cf. `approveWorld`).
 *
 * **Garde `status = buffered` sur l'écriture (1) — anti-écrasement d'un rejet parent** (story 7.9,
 * rétro Backend PR #247) : un monde `buffered` **pré-QA ou mi-QA** (job pas encore `done`, cf.
 * ci-dessus) peut, dans cette fenêtre, être exposé côté parent SI la garde de lecture
 * (`world-approval.ts`) ou la garde directe (`rejectWorld`) sont contournées — le parent pourrait
 * alors le **rejeter** (`status = rejected`) AVANT que ce même job ne finisse par réussir sa QA sur
 * un retry ultérieur. Sans condition de statut sur l'UPDATE (1), cette finalisation **écraserait
 * silencieusement** `rejected` → `active`/`buffered`, annulant la décision du parent sans erreur ni
 * log. La garde `and(eq(index, worldIndex), eq(status, "buffered"))` rend l'UPDATE **sans effet**
 * (0 ligne) si le monde n'est plus `buffered` (déjà `rejected`, ou déjà `active` par une exécution
 * concurrente) — `rejected` reste **définitivement** `rejected` (ADR 0015, garantie terminale
 * réalisée ICI, pas par un invariant supposé sur `rejectWorld`). Mutation-prouvé (test dédié).
 *
 * **Marquage `running` séparé** (avant l'await) : un job pris est immédiatement `running` (visible
 * par la reprise après crash) — cette écriture est **distincte** de la transaction de finalisation.
 */
export async function processNextJob(
  db: AppDatabase,
  overrides?: Partial<WorkerDeps>,
): Promise<ProcessResult> {
  const deps = resolveWorkerDeps(overrides);
  const now = deps.now();

  // ── Prendre le prochain job pending (FIFO par id) ──
  // On ne lit QUE les colonnes consommées (`id`/`payload`/`attempts`/`qa_attempts`) — pas
  // `status`/`updated_at` (déjà connus/réécrits). Les **deux compteurs** sont lus séparément :
  // `attempts` borne les échecs générateur (vs `maxRetries`), `qa_attempts` borne les régénérations
  // QA (vs `qa.maxAttempts`) — budgets indépendants (schema.ts `jobs`). Sélection explicite (pas
  // `.select()` global) : garde la lecture amont découplée des colonnes que la finalisation ÉCRIT,
  // ce qui permet un test de rollback non-vacuous (la panne frappe l'écriture gardée — règle #122).
  const job = db
    .select({
      id: jobs.id,
      payload: jobs.payload,
      attempts: jobs.attempts,
      qaAttempts: jobs.qaAttempts,
    })
    .from(jobs)
    .where(and(eq(jobs.type, GENERATE_WORLD_JOB), eq(jobs.status, "pending")))
    .orderBy(jobs.id)
    .limit(1)
    .get();
  if (job === undefined) return { outcome: "idle" };

  const worldIndex = parseWorldIndex(job.payload);
  if (worldIndex === null) {
    // Payload corrompu = job non traitable → `failed` immédiat (jamais de boucle infinie sur un
    // job illisible). Écriture unique (pas d'état partiel à annuler) → pas de transaction.
    db.update(jobs)
      .set({
        status: "failed",
        lastError: "payload illisible (worldIndex manquant)",
        updatedAt: now,
      })
      .where(eq(jobs.id, job.id))
      .run();
    return { outcome: "failed", jobId: job.id, worldIndex: -1, attempts: job.attempts };
  }

  // ── Marquer `running` (écriture distincte, visible par la reprise après crash) ──
  db.update(jobs).set({ status: "running", updatedAt: now }).where(eq(jobs.id, job.id)).run();

  // ── Générer (async, HORS transaction — zéro appel réseau réel en test via override) ──
  let world: GeneratedWorld;
  try {
    world = await deps.generate(db, themeForWorld(worldIndex).slug, worldIndex, []);
  } catch (error) {
    // Échec : incrémenter le compteur d'essais + tracer l'erreur. Écriture unique par branche
    // (pas d'état partiel à annuler → pas de transaction, LEARNINGS #124).
    const attempts = job.attempts + 1;
    const lastError = error instanceof Error ? error.message : String(error);
    // `attempts` compte les essais CONSOMMÉS ; on tolère jusqu'à `maxRetries` **ré-essais** au-delà
    // du 1er → `failed` dès que `attempts > maxRetries` (1er essai = attempts 1, puis maxRetries
    // ré-essais → seuil `1 + maxRetries`). Le monde reste sur fallback 6.6 (`failed`).
    const nextStatus: JobStatus = attempts > deps.config.maxRetries ? "failed" : "pending";
    db.update(jobs)
      .set({ status: nextStatus, attempts, lastError, updatedAt: now })
      .where(eq(jobs.id, job.id))
      .run();
    return {
      outcome: nextStatus === "failed" ? "failed" : "retry",
      jobId: job.id,
      worldIndex,
      attempts,
    };
  }

  // ── QA kid-safe (WORLDGEN §6, story 6.5) : filtrer les assets générés AVANT toute activation ──
  // L'inspection asynchrone tourne HORS transaction ; les règles restent pures. L'inspecteur peut LEVER
  // (`defaultInspector` fail-closed) : on traite toute erreur d'inspection **comme un rejet QA**
  // (fail-closed) → jamais de monde non-vérifié en `active` (AC3). Le monde reste `buffered` (posé
  // par le générateur), donc un rejet QA n'a **aucun état partiel** à annuler (pas de transaction).
  let qaFailReason: string | null = null;
  try {
    const qa = await assessWorldAssetsAsync(world, deps.inspect, deps.config.qa);
    if (!qa.ok) {
      qaFailReason = `asset "${qa.failedAssetRef}" rejeté (règle ${qa.failedRule})`;
    }
  } catch (error) {
    qaFailReason = error instanceof Error ? error.message : String(error);
  }
  if (qaFailReason !== null) {
    // Régénérer jusqu'à `qa.maxAttempts` essais, sinon rester sur le fallback (WORLDGEN §6 « jusqu'à
    // N essais »). On incrémente le compteur **DÉDIÉ** `qa_attempts` (jamais `attempts`, le compteur
    // générateur) → budget de régénération QA **exact**, non amputé par d'éventuels échecs réseau
    // antérieurs sur le même job (bornes exactes, Backend #173). `failed` dès que
    // `qa_attempts > qa.maxAttempts`. Écriture unique par branche (LEARNINGS #124).
    const qaAttempts = job.qaAttempts + 1;
    const nextStatus: JobStatus = qaAttempts > deps.config.qa.maxAttempts ? "failed" : "pending";
    db.update(jobs)
      .set({
        status: nextStatus,
        qaAttempts,
        lastError: `QA kid-safe échouée : ${qaFailReason}`,
        updatedAt: now,
      })
      .where(eq(jobs.id, job.id))
      .run();
    // Le champ `attempts` du résultat porte le compteur de la phase qui a échoué (ici QA → `qa_attempts`).
    return {
      outcome: nextStatus === "failed" ? "failed" : "retry",
      jobId: job.id,
      worldIndex,
      attempts: qaAttempts,
    };
  }

  // ── QA réussie : finaliser ATOMIQUEMENT (statut de modération PUIS job `done`) ──
  // Transaction multi-écritures (#122) : la 2ᵉ écriture (job `done`) protégée derrière la 1ʳᵉ
  // (statut du monde). Une panne de la 2ᵉ rollback la 1ʳᵉ → jamais « monde livré, job ouvert ».
  // Statut cible = **validation des mondes** (WORLDGEN §6) : `active` auto (validation off) OU
  // `buffered` en attente d'approbation parent (validation on) — jamais `active` sans QA passée (AC3).
  // **Source de vérité = réglage parent persisté** (story 7.3) : le worker lit `household_settings`
  // via `readHouseholdSettings(db)` (pour un foyer neuf sans ligne, le défaut d'amorçage vient de
  // `resolveSettingsDefaults` → `getWorldGenConfig().qa.parentValidationEnabled`, le ⚙️ 6.5).
  // Câble ce ⚙️ 6.5 sur le toggle parent.
  const parentValidationEnabled = readHouseholdSettings(db).parentWorldValidation;
  const targetStatus = moderatedStatusAfterQaPass(parentValidationEnabled);
  db.transaction((tx) => {
    deps.beforeActivate?.(tx, worldIndex);
    // 1ʳᵉ écriture : statut de modération du monde QA-validé (WORLDGEN §6). Gardée sur
    // `status = buffered` (rétro Backend PR #247, story 7.9) : si le parent a déjà REJETÉ ce monde
    // dans la fenêtre pré-QA/mi-QA (`rejected`), cette écriture devient un no-op (0 ligne) — jamais
    // un écrasement silencieux de la décision parent. Sans effet sur le chemin normal (le monde est
    // TOUJOURS `buffered` à ce point quand aucun rejet n'a eu lieu).
    const activated = tx
      .update(worlds)
      .set({ status: targetStatus })
      .where(and(eq(worlds.index, worldIndex), eq(worlds.status, "buffered")))
      .run();
    if (activated.changes && targetStatus === "active") deps.afterActivate?.(tx, world);
    // 2ᵉ écriture (gardée) : fermer le job. Si elle échoue APRÈS la 1ʳᵉ → rollback complet.
    tx.update(jobs).set({ status: "done", updatedAt: now }).where(eq(jobs.id, job.id)).run();
  });

  return { outcome: "done", jobId: job.id, worldIndex };
}

/**
 * **Reprise après crash** (WORLDGEN §3, DoD 6.4) : au **boot** du worker, tout job resté `running`
 * est **orphelin** (le worker précédent est mort avant de le fermer — mono-worker, STACK.md : un
 * seul daemon consomme la file, donc aucun `running` n'est légitimement « en cours » au boot). On
 * les remet `pending` → **re-tentables**, sans perte (le job repart) ni double (l'idempotence de
 * `processNextJob`/`generateWorld` par `world_index` empêche un 2ᵉ monde). Renvoie le nombre de
 * jobs récupérés.
 *
 * **Écriture unique** (un seul `UPDATE … WHERE status = 'running'`) → aucun état partiel à annuler
 * ⇒ **pas de transaction** (un test de rollback serait vacuous, interdit — rétro #124).
 */
export function recoverStaleJobs(db: AppDatabase, overrides?: Partial<WorkerDeps>): number {
  const deps = resolveWorkerDeps(overrides);
  return db
    .update(jobs)
    .set({ status: "pending", updatedAt: deps.now() })
    .where(eq(jobs.status, "running"))
    .run().changes;
}

/** Résultat d'un tick de daemon : la reprise (au 1er tick) + le buffer + le traitement du job. */
export interface WorkerTickResult {
  /** Jobs orphelins récupérés (seulement au tick de boot, si `recover` demandé). */
  readonly recovered: number;
  /** Buffer garanti pour le `currentIndex` fourni (index enqueue / sautés). */
  readonly buffer: EnsureBufferResult;
  /** Issue du traitement d'un job (au plus un par tick). */
  readonly processed: ProcessResult;
}

/**
 * **Un tick de la boucle daemon** (orchestration fine, testable) : (0) au boot, récupère les jobs
 * orphelins (`recover`) ; (1) garantit le buffer d'avance pour `currentIndex` ; (2) traite **un**
 * job `pending`. Le daemon Forge appelle `runWorkerTick` en boucle (avec `recover: true` au 1er
 * tick seulement). Le générateur reste injecté → zéro appel réseau réel en test.
 *
 * @param currentIndex dernier `world_index` atteint par l'enfant (dérivé de `progress` par l'appelant).
 * @param options `recover` = exécuter la reprise après crash avant ce tick (boot).
 */
export async function runWorkerTick(
  db: AppDatabase,
  currentIndex: number,
  options: { readonly recover?: boolean } = {},
  overrides?: Partial<WorkerDeps>,
): Promise<WorkerTickResult> {
  const recovered = options.recover === true ? recoverStaleJobs(db, overrides) : 0;
  const buffer = ensureBuffer(db, currentIndex, overrides);
  const processed = await processNextJob(db, overrides);
  return { recovered, buffer, processed };
}

// ============================================================================
// Modération — validation parent (WORLDGEN §6, story 6.5)
// Le MÉCANISME de transition d'état (flag `approved_by`). L'UI d'approbation vit
// dans l'espace parent (épic #7, HORS scope ici).
// ============================================================================

/** Erreur de modération d'un monde (approbateur manquant, monde inconnu / non approuvable). */
export class WorldModerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorldModerationError";
  }
}

/**
 * Le monde a-t-il **passé la QA** ? ⇔ il existe un job `generate_world` **`done`** pour cet index.
 * Invariant maintenu par `processNextJob` : un job n'est marqué `done` **que** dans la transaction
 * de finalisation, atteinte **uniquement** après une QA réussie (un rejet QA laisse le job
 * `pending`/`failed`). Donc `done` ⟺ génération + QA réussies. Sert de garde à `approveWorld` (jamais
 * approuver un monde QA-rejeté). Lecture seule.
 *
 * NB (v1) : s'appuie sur la **persistance du job** (aucune purge de la file en v1 — single-tenant,
 * pas de cron, cf. `AuthConfig.gcSessionsOnLogin`). Si une purge de jobs arrive un jour, matérialiser
 * la preuve QA autrement (ex. colonne `worlds`) — hors scope 6.5.
 *
 * **Filtre poussé en SQL** (#177) : `payloadWorldIndexSql() = ?` — même patron que
 * `hasActiveJobForWorld` : SQLite filtre l'index dans le json du `payload` (jamais de scan pleine-table
 * + filtre mémoire `parseWorldIndex`). Un job `done` d'un **autre** index ne matche donc jamais.
 */
export function worldPassedQa(db: Pick<AppDatabase, "select">, worldIndex: number): boolean {
  return (
    db
      .select({ n: count() })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, GENERATE_WORLD_JOB),
          eq(jobs.status, "done"),
          sql`${payloadWorldIndexSql()} = ${worldIndex}`,
        ),
      )
      .get()!.n > 0
  );
}

/**
 * **Approbation parent** (mécanisme de la validation parent optionnelle, WORLDGEN §6). Transitionne
 * un monde `buffered` **QA-validé** → `active` en enregistrant l'identité **PARENT** (`approvedBy`,
 * jamais un enfant — donnée non-enfant, comme `teddyReferenceAssets.approvedBy`). L'UI d'approbation
 * est l'espace parent (épic #7) ; ici seulement le **mécanisme** de transition.
 *
 * Gardes (AC3 « jamais de monde non-QA en active ») — chacune à effet observable (mutation-prouvée) :
 * - `approvedBy` **non vide** (identité parent requise) — sinon `WorldModerationError`.
 * - le monde **existe** et est **`buffered`** (jamais ré-activer un `active`) — sinon erreur.
 * - le monde a **passé la QA** (`worldPassedQa`) → un monde QA-rejeté (job `failed`, jamais `done`)
 *   ne peut **jamais** être approuvé en `active`. Retirer cette garde = un monde non-QA devient
 *   actif (test rouge).
 *
 * **Écriture unique** (un seul `UPDATE worlds`) après les gardes de lecture → aucun état partiel à
 * annuler ⇒ **pas de transaction** (un test de rollback serait vacuous, interdit — rétro #124). Une
 * **2ᵉ approbation** d'un monde déjà `active` est **refusée** (`WorldModerationError` via la garde
 * « statut `buffered` requis ») — pas silencieusement idempotente (comportement prouvé par le test
 * dédié). La transition reste **monotone** (`buffered` → `active`, jamais l'inverse).
 */
export function approveWorld(db: AppDatabase, worldId: string, approvedBy: string): void {
  const who = approvedBy.trim();
  if (!who) {
    throw new WorldModerationError("approbation refusée : approbateur parent (approvedBy) requis.");
  }
  const world = db
    .select({ index: worlds.index, status: worlds.status })
    .from(worlds)
    .where(eq(worlds.id, worldId))
    .get();
  if (!world) {
    throw new WorldModerationError(`approbation refusée : monde "${worldId}" inconnu.`);
  }
  if (world.status !== "buffered") {
    throw new WorldModerationError(
      `approbation refusée : monde "${worldId}" pas en attente d'approbation (statut ${world.status}).`,
    );
  }
  if (!worldPassedQa(db, world.index)) {
    throw new WorldModerationError(
      `approbation refusée : monde "${worldId}" non QA-validé — jamais de monde non-QA en active (WORLDGEN §6).`,
    );
  }
  db.transaction((tx) => {
    // New runtime worlds may wait for a parent while a child reaches their fallback.
    // Never change the scenery or companion identities of that already-opened journey.
    const row = tx
      .select({ assetRefs: worlds.assetRefs })
      .from(worlds)
      .where(eq(worlds.id, worldId))
      .get();
    if (row?.assetRefs.includes("/runtime-")) {
      try {
        assertFutureWorld(tx, world.index);
        publishRuntimeCatalogue(tx, world.index, row.assetRefs);
      } catch {
        throw new WorldModerationError(
          "Ce monde ne peut plus être publié ; le parcours existant est préservé.",
        );
      }
    }
    tx.update(worlds)
      .set({ status: "active", approvedBy: who })
      .where(eq(worlds.id, worldId))
      .run();
  });
}

/**
 * **Rejet parent** d'un monde en attente (story 7.9, WORLDGEN §6, ADR 0015). Transitionne un monde
 * `buffered` → `rejected` (état **terminal**, jamais réactivé — ce mécanisme minimal ne rejette
 * jamais un monde déjà `active`, hors scope). Miroir d'`approveWorld`, en plus minimal :
 *
 * - **Aucune identité stockée** (pas de `rejectedBy` — ADR 0015, contrairement à `approvedBy` :
 *   aucune colonne/migration ajoutée pour cette story, symétrique de `deleteProfile` qui ne trace
 *   pas non plus l'agent de suppression).
 *
 * Gardes (mutation-prouvées) :
 * - le monde **existe** et est **`buffered`** — sinon `WorldModerationError` (monde inconnu, déjà
 *   `active`, ou déjà `rejected`). Pas d'idempotence silencieuse sur un second rejet (même
 *   comportement qu'`approveWorld` sur une 2ᵉ approbation).
 * - le monde a **passé la QA** (`worldPassedQa`) — **CORRIGÉ** (rétro Backend PR #247) : contrairement
 *   à l'affirmation initiale de cette story, un monde `status = buffered` n'a **PAS toujours** déjà
 *   passé la QA — `generateWorld` (6.3) écrit `status = buffered` **à la génération**, AVANT que
 *   `processNextJob` n'évalue la QA (fenêtre pré-QA/mi-QA, cf. JSDoc `processNextJob`). Sans cette
 *   garde, un parent pourrait rejeter un monde encore en cours de vérification. Défense en
 *   profondeur du chemin d'appel **direct** (symétrique d'`approveWorld`) — la garde primaire contre
 *   l'EXPOSITION de ces mondes au parent vit dans `world-approval.ts` (`listPendingWorlds`/
 *   `countPendingWorlds` ne filtrent QUE les mondes QA-passés) ; celle-ci empêche en plus toute
 *   régression future d'appeler `rejectWorld` directement sur un index mi-QA.
 *
 * **Écriture unique** → aucun état partiel à annuler ⇒ pas de transaction (rétro #124).
 *
 * **N'affecte NI `resolveWorld` NI `ensureBuffer`** (ADR 0015) : un monde `rejected` retombe
 * automatiquement sur le socle de secours (comme tout monde non-`active`) et son `world_index`
 * n'est **jamais régénéré** (comportement identique à un monde resté `buffered` indéfiniment —
 * pas une régression introduite ici). Ses assets ne sont **pas** purgés par
 * `purgeFailedWorldAssets` : celle-ci ne cible que les jobs `failed` sans reprise/succès, et la
 * garde `worldPassedQa` **ci-dessus** garantit désormais qu'un monde `rejected` a **toujours** un
 * job `done` pour son index (jamais `failed` sans `done`) → **exclu** par `hasNonFailedJobForWorld`.
 * Cette garantie est **réalisée par la garde**, pas un invariant préexistant de `processNextJob`
 * (celui-ci pose seulement `buffered` à la génération, bien avant `done`).
 */
export function rejectWorld(db: AppDatabase, worldId: string): void {
  const world = db
    .select({ index: worlds.index, status: worlds.status })
    .from(worlds)
    .where(eq(worlds.id, worldId))
    .get();
  if (!world) {
    throw new WorldModerationError(`rejet refusé : monde "${worldId}" inconnu.`);
  }
  if (world.status !== "buffered") {
    throw new WorldModerationError(
      `rejet refusé : monde "${worldId}" pas en attente d'approbation (statut ${world.status}).`,
    );
  }
  if (!worldPassedQa(db, world.index)) {
    throw new WorldModerationError(
      `rejet refusé : monde "${worldId}" pas encore QA-validé — un parent ne peut pas rejeter un ` +
        `monde en cours de vérification (WORLDGEN §6).`,
    );
  }
  db.update(worlds).set({ status: "rejected" }).where(eq(worlds.id, worldId)).run();
}

// ============================================================================
// Purge des assets de mondes définitivement rejetés (WORLDGEN §6, ART §6, #176)
// ============================================================================

/**
 * Dépendance **injectable** de la purge (rétro #184 : point d'injection RÉEL, pas un stub appelé en
 * dur). `removeWorldAssets(worldIndex)` supprime **les fichiers servables** accumulés sous
 * `world/<index>/…` (fond/tuiles/Teddy/créatures) pour un monde définitivement rejeté. Le **stockage
 * réel** (disque VPS servi par Nginx, WORLDGEN §5) est **injecté à l'exécution owner** — symétrique du
 * `writeAsset` du générateur (`defaultWriteAsset` pose la convention d'URL sans toucher au disque). En
 * test, on injecte un FAKE qui enregistre les index ciblés (aucune I/O disque réelle en CI).
 */
export interface PurgeFailedWorldsDeps {
  /**
   * Supprime **idempotemment** tous les assets servables `world/<index>/…` (idempotent côté FS).
   *
   * **Contrat d'appel (#184)** : `worldIndex` doit être un **entier non-négatif**, contraint par
   * l'appelant — le remover ne reçoit **jamais** une valeur non validée. `purgeFailedWorldAssets`
   * garde ce contrat en runtime (`Number.isInteger(idx) && idx >= 0`) avant tout appel, car
   * `json_extract` peut sortir une string/négatif/fractionnaire malgré le type TS `number`. Même
   * doctrine que `readMasterBytesFromDisk` : valider la forme reçue avant de toucher au FS.
   */
  removeWorldAssets: (worldIndex: number) => Promise<void>;
}

/**
 * **Remover par défaut committé = marqueur INERTE** (aucune I/O disque en CI, 0 régression). Comme
 * `defaultWriteAsset`, la suppression réelle des octets sur disque est **fournie à l'exécution owner**
 * (le daemon/hygiène owner injecte un remover qui `rm -rf world/<index>/` sous la racine servable).
 * Le défaut ne fait donc **rien** d'observable côté disque — il rend le mécanisme **branchable** sans
 * exécuter d'I/O par accident (rétro #184 : défaut committé inerte/sûr). Sans paramètre (l'index est
 * ignoré par le no-op) : assignable au type `removeWorldAssets: (worldIndex) => …` (arité tolérée).
 */
export function defaultRemoveWorldAssets(): Promise<void> {
  return Promise.resolve();
}

/**
 * Un index a-t-il un job `generate_world` **non-`failed`** (pending / running / **done**) ? Sert
 * d'**exclusion** à la purge : un index qui a repris (retry en file) OU **réussi** (`done` ⟹ QA
 * passée ⟹ éligible/déjà `active`) n'est **pas** un rejet définitif — ses assets restent. Filtre
 * `json_extract` en SQL (#177). Un monde devenu `active` a **forcément** un job `done` (posé dans la
 * même transaction de finalisation que `status = active`) → cet unique prédicat couvre déjà les
 * mondes `active` (pas de garde `status = 'active'` redondante — rétro #143).
 */
function hasNonFailedJobForWorld(db: AppDatabase, worldIndex: number): boolean {
  return (
    db
      .select({ n: count() })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, GENERATE_WORLD_JOB),
          inArray(jobs.status, ["pending", "running", "done"]),
          sql`${payloadWorldIndexSql()} = ${worldIndex}`,
        ),
      )
      .get()!.n > 0
  );
}

/**
 * **Purge idempotente des assets de mondes définitivement rejetés** (#176, hygiène disque, ART §6).
 *
 * ART §6 assume un **write-then-gate** (les octets rendus sont persistés PUIS la visibilité est gardée
 * par le statut ; il faut le pixel rendu pour l'inspecter en QA — cf. ART §6). Un monde **rejeté
 * définitivement** laisse donc des **fichiers servables orphelins** sur disque : c'est ce que cette
 * purge supprime.
 *
 * **« Monde failed » sans statut `failed`** — terminologie **distincte** du statut parent `rejected`
 * (story 7.9, ADR 0015) : `worlds.status` connaît `buffered` / `active` / `rejected` (rejet **parent**
 * explicite, sur un monde QA-validé), mais AUCUN de ces trois n'encode le rejet **QA/générateur**
 * ciblé ici (échec technique, jamais montré au parent). Un monde est **définitivement rejeté** au
 * sens de CETTE purge ⟺ il a un job `generate_world` **`failed`** (générateur épuisé après
 * `maxRetries`, OU QA épuisée après `qa.maxAttempts`) **et aucun** job non-`failed` pour le même
 * index (pas de retry en file, jamais réussi) — indépendamment de `worlds.status`.
 *
 * **Scope vs GARDE (honnêteté #143)** : le filtre `status = 'failed'` de la 1ʳᵉ requête est le **SCOPE**
 * (l'ensemble candidat = « les mondes qui ont échoué » ; efficacité : ne scanne que ces lignes) —
 * **pas** une garde de correction mutation-prouvée (le retirer laisse les tests **verts** : il est
 * outcome-équivalent à l'exclusion ci-dessous, car un index n'ayant QUE des jobs `failed` est de toute
 * façon retenu). La **GARDE de correction** — celle à effet observable, **mutation-prouvée** — est
 * `hasNonFailedJobForWorld` : elle **exclut** un index qui a **repris** (job `pending`/`running` en
 * file) OU **réussi** (job `done` ⟹ éventuellement `active`). La retirer ferait purger un monde
 * repris/réussi → **test rouge** (`un index qui a REPRIS (failed + done) n'est PAS purgé`). Un monde
 * **`buffered` légitime** (QA passée, attente d'approbation) et un monde **`active`** ont tous deux un
 * job `done` → **exclus** (intacts).
 *
 * **Idempotente** : la purge **ne mute jamais la DB** (lecture seule + effet de bord FS injecté). La
 * re-jouer re-cible le même monde rejeté (le job `failed` persiste — pas de purge de la file en v1,
 * cf. `worldPassedQa`) et `removeWorldAssets` est idempotent côté FS (supprimer un dossier absent =
 * no-op). Aucune écriture DB ⇒ **aucun état partiel à annuler** ⇒ **pas de transaction** (un test de
 * rollback serait vacuous, interdit — rétro #124).
 *
 * @returns le nombre de mondes dont les assets ont été purgés.
 */
export async function purgeFailedWorldAssets(
  db: AppDatabase,
  overrides?: Partial<PurgeFailedWorldsDeps>,
): Promise<number> {
  const removeWorldAssets = overrides?.removeWorldAssets ?? defaultRemoveWorldAssets;
  // SCOPE candidat : index DISTINCTS ayant un job `failed` (extraction `json_extract` en SQL, #177 ;
  // efficacité, PAS la garde de correction — cf. JSDoc). `NULL` = payload illisible → ignoré.
  const failedRows = db
    .selectDistinct({ idx: sql<number | null>`${payloadWorldIndexSql()}` })
    .from(jobs)
    .where(and(eq(jobs.type, GENERATE_WORLD_JOB), eq(jobs.status, "failed")))
    .all();

  let purged = 0;
  for (const { idx } of failedRows) {
    if (idx === null) continue; // payload illisible → pas d'index à purger.
    // Garde runtime (#184) : le type `sql<number | null>` est une **assertion TS**, pas une borne
    // runtime — `json_extract` peut renvoyer une string (`{"worldIndex":"../../../etc"}`), un négatif
    // ou un fractionnaire. Un payload malformé/négatif/fractionnaire est **ignoré**, jamais passé au
    // remover (symétrique de `readMasterBytesFromDisk`/`parseWorldIndex` qui valident la forme reçue).
    if (!Number.isInteger(idx) || idx < 0) continue;
    // Exclusion : un retry en file OU un succès (`done`, ⟹ éventuellement `active`) protège les assets.
    if (hasNonFailedJobForWorld(db, idx)) continue;
    await removeWorldAssets(idx);
    purged += 1;
  }
  return purged;
}
