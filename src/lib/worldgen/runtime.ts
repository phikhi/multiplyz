import "server-only";
import { eq, and } from "drizzle-orm";
import { join } from "node:path";
import type { AppDatabase } from "@/lib/db";
import { jobs, worlds } from "@/lib/db/schema";
import type { WorldGenConfig } from "@/config/server-config";
import { generateImage } from "./image-client";
import {
  generateWorld,
  buildBackgroundPrompt,
  buildTilesPrompt,
  buildTeddyPrompt,
  ESTIMATED_EUR_PER_IMAGE,
  type GeneratedWorld,
} from "./generate-world";
import {
  catalogueSheets,
  creatureHistory,
  createCreaturePlanner,
  readCatalogueArt,
  savedCreatureDesign,
  type CreaturePlanner,
  type HistoricalCreature,
} from "./creature-design-runtime";
import { assertNewNames } from "./creature-design";
import {
  cutoutNewCreature,
  generateCreatureGrowth,
  generateCreatureStages,
} from "./creature-growth";
import { getApprovedMaster } from "./reference-assets";
import { readMasterBytesFromDisk } from "./socle-assets";
import { createWorldAssetStore, reserveRequest } from "./runtime-assets";
import { createVisionInspector } from "./vision-inspector";
import {
  publishRuntimeCatalogue,
  readRuntimeCatalogue,
  saveRuntimeCatalogue,
} from "./runtime-catalogue";
import { assertFutureWorld, lastReservedWorld, futureWorldTheme, socleSize } from "./future-worlds";
import {
  runWorkerTick,
  parseWorldIndex,
  worldPassedQa,
  GENERATE_WORLD_JOB,
  type WorkerDeps,
} from "./worker";
import {
  automaticDesignDirectory,
  durableOutput,
  imageInputKey,
  mayRetryWorld,
  readOutput,
} from "./runtime-recovery";
import { assessAsset } from "./qa";

export interface RuntimeOptions {
  cwd: string;
  apiKey: string;
  imageModel: string;
  qaModel: string;
  config: WorldGenConfig;
  /** Conservative per-request reservations. Set against the chosen models before operation. */
  imageReservationEur: number;
  qaReservationEur: number;
  fetchImpl?: typeof fetch;
  /** Explicit pilot recovery only: saved generated pixels still require full current QA. */
  reuseImage?: (input: Parameters<typeof generateImage>[0]) => Buffer | undefined;
  now?: () => Date;
  /** Public catalogue art may live outside the isolated pilot's generated storage. */
  publicArtRoot?: string;
  planCreatures?: CreaturePlanner;
  readHistoricalArt?: (ref: string) => Buffer;
  /** Continuous production worker only; isolated pilots keep manual retry controls. */
  automaticRecovery?: boolean;
}

/** Wiring only: the existing queue, generation, QA thresholds and parent toggle remain authoritative. */
export function createWorldRuntime(db: AppDatabase, options: RuntimeOptions) {
  const now = options.now ?? (() => new Date());
  const master = getApprovedMaster(db);
  if (!master) throw new Error("Master Teddy approuvé requis.");
  const masterBytes = readMasterBytesFromDisk(master.assetRef, { cwd: options.cwd });
  const loadMasterBytes = () => masterBytes;
  const storage = join(options.cwd, "storage", "generated");
  const ledger = join(options.cwd, "storage", "worldgen", "budget");
  const readHistoryArt =
    options.readHistoricalArt ??
    ((ref: string) =>
      readCatalogueArt(
        ref,
        storage,
        options.publicArtRoot ?? join(options.cwd, "public/generated"),
      ));
  let comparison:
    { world: GeneratedWorld; history: HistoricalCreature[]; sheets: Buffer[] } | undefined;
  const peerSheets = new Map<string, Promise<Buffer[]>>();
  const automatic = options.automaticRecovery ?? false;
  const stateRoot = join(options.cwd, "storage", "worldgen");
  const qaCache = join(stateRoot, "qa-cache-v1");
  const getHistory = (database: Pick<AppDatabase, "select">, index: number) =>
    creatureHistory(
      database,
      storage,
      index,
      automatic
        ? (row) =>
            row.status === "active" ||
            (row.status === "buffered" && worldPassedQa(database, row.index))
        : undefined,
    );
  const generateJobs = eq(jobs.type, GENERATE_WORLD_JOB);
  const forIndex = (database: Pick<AppDatabase, "select">, index: number) =>
    database
      .select()
      .from(jobs)
      .where(generateJobs)
      .all()
      .find((job) => parseWorldIndex(job.payload) === index);
  const eligible = (database: Pick<AppDatabase, "select">, index: number) => {
    try {
      assertFutureWorld(database, index);
    } catch {
      return false;
    }
    if (!automatic || index === lastReservedWorld(database) + 1 || index - 1 < socleSize(database))
      return true;
    const previous = database
      .select({ status: worlds.status })
      .from(worlds)
      .where(eq(worlds.index, index - 1))
      .get();
    return (
      !!previous &&
      (previous.status === "active" ||
        previous.status === "rejected" ||
        worldPassedQa(database, index - 1))
    );
  };
  function recoverFailed(current: number) {
    // At most one delayed retry per tick; completed and out-of-buffer worlds are immutable.
    for (let index = current + 1; index <= current + options.config.bufferAhead; index++) {
      if (!eligible(db, index)) continue;
      const job = forIndex(db, index);
      if (job?.status !== "failed" || !mayRetryWorld(job, now())) continue;
      db.update(jobs)
        .set({ status: "pending", updatedAt: now() })
        .where(and(eq(jobs.id, job.id), eq(jobs.status, "failed")))
        .run();
      break;
    }
  }
  let pendingReceipt: { input: string; bytes: Buffer } | undefined;
  const chargedFetch =
    (reservation: number): typeof fetch =>
    async (input, init) => {
      reserveRequest(ledger, reservation, options.config.monthlyBudgetEur, now());
      const timeout = AbortSignal.timeout(120_000);
      return (options.fetchImpl ?? fetch)(input, { ...init, signal: init?.signal ?? timeout });
    };
  const inspector = createVisionInspector({
    apiKey: options.apiKey,
    model: options.qaModel,
    style: options.config.prompts.style,
    readAsset: createWorldAssetStore(storage).read,
    readMaster: loadMasterBytes,
    fetchImpl: !automatic
      ? chargedFetch(options.qaReservationEur)
      : async (input, init) => {
          const cacheKey = JSON.stringify([String(input), init?.body]);
          const found = readOutput(qaCache, cacheKey);
          if (found) return new Response(new Uint8Array(found));
          const response = await chargedFetch(options.qaReservationEur)(input, init);
          if (response.ok)
            pendingReceipt = {
              input: cacheKey,
              bytes: Buffer.from(await response.clone().arrayBuffer()),
            };
          return response;
        },
    async designContext(asset) {
      if (asset.kind !== "creature") return;
      const state = comparison;
      if (!state) throw new Error("Contexte du catalogue absent ; comparaison impossible.");
      const owner = state.world.creatures.find(
        (c) => c.artRef === asset.ref || Object.values(c.stageArt ?? {}).includes(asset.ref),
      );
      if (!owner?.design || !state.world.habitat)
        throw new Error("Conception de la créature absente.");
      if (!peerSheets.has(owner.id))
        peerSheets.set(
          owner.id,
          catalogueSheets(
            state.world.creatures
              .filter((c) => c.id !== owner.id)
              .map((c) => ({
                id: c.id,
                name: c.nameDefault,
                artRefs: [c.artRef, ...(c.stageArt ? [c.stageArt[2], c.stageArt[3]] : [])],
              })),
            createWorldAssetStore(storage).read,
          ),
        );
      return {
        brief: JSON.stringify({ habitat: state.world.habitat, ...owner.design }),
        sheets: [...state.sheets, ...(await peerSheets.get(owner.id)!)],
      };
    },
  });
  const deps: Partial<WorkerDeps> = {
    now,
    config: options.config,
    loadMasterBytes,
    inspect: async (asset) => {
      pendingReceipt = undefined;
      const inspection = await inspector(asset);
      const receipt = pendingReceipt as { input: string; bytes: Buffer } | undefined;
      if (receipt && assessAsset(inspection, options.config.qa).ok)
        await durableOutput(qaCache, receipt.input, async () => receipt.bytes);
      return inspection;
    },
    beforeActivate(database, index) {
      assertFutureWorld(database, index);
      if (!comparison || comparison.world.worldIndex !== index)
        throw new Error("Comparaison du catalogue absente avant validation.");
      const currentHistory = getHistory(database, index);
      if (JSON.stringify(currentHistory) !== JSON.stringify(comparison.history))
        throw new Error(
          "Le catalogue a changé pendant la génération ; la comparaison doit être refaite.",
        );
      assertNewNames(
        comparison.world.creatures.map((c) => c.nameDefault),
        currentHistory.map((c) => c.name),
      );
    },
    afterActivate(database, world) {
      publishRuntimeCatalogue(database, world.worldIndex, JSON.stringify(world.assetRefs), storage);
    },
    mayEnqueue(database, index) {
      return eligible(database, index) && !forIndex(database, index);
    },
    async generate(database, _theme, index, recent) {
      assertFutureWorld(database, index);
      comparison = undefined;
      peerSheets.clear();
      const theme = futureWorldTheme(database, index);
      if (!eligible(database, index)) throw new Error("Monde précédent indisponible.");
      const history = getHistory(database, index);
      const sheets = await catalogueSheets(history, readHistoryArt);
      const job = forIndex(database, index);
      const store = createWorldAssetStore(storage);
      const providerGenerate = (input: Parameters<typeof generateImage>[0]) => {
        assertFutureWorld(database, index);
        return generateImage(input, {
          apiKey: options.apiKey,
          model: options.imageModel,
          config: options.config,
          fetchImpl: chargedFetch(options.imageReservationEur),
        });
      };
      // Retry only the rejected scene asset or lineage where possible, then apply the same QA.
      const badRef = job?.lastError?.match(/^QA kid-safe échouée : asset "([^"]+)" rejeté/);
      const previous = automatic
        ? database.select().from(worlds).where(eq(worlds.index, index)).get()
        : undefined;
      if (previous?.status === "buffered" && badRef) {
        const candidate = readRuntimeCatalogue(index, previous.assetRefs, storage);
        const kind = (["teddy", "background", "tiles"] as const).find(
          (k) => candidate.assetRefs[k] === badRef[1],
        );
        const slot = candidate.creatures.findIndex(
          (c) => c.stageArt?.[2] === badRef[1] || c.stageArt?.[3] === badRef[1],
        );
        if (kind || slot >= 0) {
          const generateCorrection = (input: Parameters<typeof generateImage>[0]) =>
            durableOutput(
              join(stateRoot, "image-cache-v1", String(index)),
              imageInputKey(options.imageModel, input, job?.qaAttempts ?? 0),
              () => providerGenerate(input),
            );
          let assetRefs = candidate.assetRefs;
          const creatures = [...candidate.creatures];
          let extraCalls = 1;
          if (kind) {
            const base =
              kind === "teddy"
                ? buildTeddyPrompt(options.config, theme)
                : kind === "tiles"
                  ? buildTilesPrompt(options.config, theme)
                  : buildBackgroundPrompt(options.config, theme);
            const prompt =
              base +
              (kind === "teddy"
                ? ""
                : "\nEnvironment and ecological setting: " + candidate.habitat) +
              "\nRetry this illustration without any lettering, numerals, signage, logos, watermarks or signatures. Leave clothing and accessories blank.";
            const input = {
              prompt,
              ...(kind === "teddy"
                ? { refImages: [{ mimeType: "image/png" as const, data: masterBytes }] }
                : {}),
            };
            assetRefs = {
              ...assetRefs,
              [kind]: await store.write(index, `${kind}.png`, await generateCorrection(input)),
            };
          } else {
            const creature = creatures[slot];
            const fromStage = creature.stageArt?.[2] === badRef[1] ? 2 : 3;
            extraCalls = fromStage === 2 ? 2 : 1;
            creatures[slot] = await generateCreatureStages(creature, index, slot, {
              config: options.config,
              fromStage,
              generate: generateCorrection,
              readAsset: store.read,
              writeAsset: store.write,
              correction: (stage) => {
                const growth = stage === 2 ? creature.design?.adolescent : creature.design?.adult;
                return `${growth ?? ""}. Redraw with a substantial visible change in torso, head ratio and development of the existing appendages compared to every younger reference. Keep the canonical species, colours and motifs, but make the age clearly recognizable at thumbnail size. No text or symbols`;
              },
            });
          }
          if (kind !== "background")
            assetRefs = {
              ...assetRefs,
              background: await store.write(
                index,
                "background.png",
                store.read(assetRefs.background),
              ),
            };
          const paidImageCalls = candidate.cost.paidImageCalls + extraCalls;
          const world: GeneratedWorld = {
            ...candidate,
            assetRefs,
            creatures,
            cost: {
              ...candidate.cost,
              paidImageCalls,
              estimatedEur: paidImageCalls * ESTIMATED_EUR_PER_IMAGE,
            },
          };
          saveRuntimeCatalogue(storage, world);
          assertFutureWorld(database, index);
          const result = database
            .update(worlds)
            .set({ assetRefs: JSON.stringify(world.assetRefs) })
            .where(
              and(
                eq(worlds.index, index),
                eq(worlds.status, "buffered"),
                eq(worlds.assetRefs, previous.assetRefs),
              ),
            )
            .run();
          if (result.changes !== 1) throw new Error("Candidat modifié pendant la correction.");
          comparison = { world, history, sheets };
          return world;
        }
      } else if (
        previous?.status === "buffered" &&
        job?.lastError?.startsWith("QA kid-safe échouée")
      ) {
        // A provider/budget error during QA does not invalidate already rendered pixels.
        const world = readRuntimeCatalogue(index, previous.assetRefs, storage);
        comparison = { world, history, sheets };
        return world;
      }
      const designRoot = join(stateRoot, "designs");
      const design = await savedCreatureDesign(
        automatic ? automaticDesignDirectory(designRoot, index, theme.slug) : designRoot,
        { index, theme: theme.slug, history, sheets },
        options.planCreatures ??
          createCreaturePlanner({
            apiKey: options.apiKey,
            model: options.qaModel,
            fetchImpl: chargedFetch(options.qaReservationEur),
          }),
      );
      assertFutureWorld(database, index);
      const generate = (input: Parameters<typeof generateImage>[0]) => {
        assertFutureWorld(database, index);
        const cached = options.reuseImage?.(input);
        if (cached) return Promise.resolve(cached);
        if (!automatic) return providerGenerate(input);
        return durableOutput(
          join(stateRoot, "image-cache-v1", String(index)),
          imageInputKey(options.imageModel, input, job?.qaAttempts ?? 0),
          () => providerGenerate(input),
        );
      };
      const babyWorld = await generateWorld(database, theme.slug, index, recent, {
        creatureDesign: design,
        config: {
          ...options.config,
          prompts: {
            ...options.config.prompts,
            creature:
              options.config.prompts.creature.replace(
                /transparent background/gi,
                "plain uniform white background",
              ) +
              ". BABY proportions, one full-body companion, 10% empty margin. No floor shadow, no detached particles, no checkerboard.",
          },
        },
        loadMasterBytes,
        now,
        beforePersist: assertFutureWorld,
        deferCreatures: true,
        writeAsset: async (worldIndex, name, bytes) => {
          const png = /^(creature-\d+|legendary)\.png$/.test(name)
            ? await cutoutNewCreature(bytes)
            : bytes;
          return store.write(worldIndex, name, png);
        },
        generate,
      });
      const world = await generateCreatureGrowth(babyWorld, {
        config: options.config,
        generate,
        writeAsset: store.write,
        readAsset: store.read,
      });
      assertFutureWorld(database, index);
      saveRuntimeCatalogue(storage, world);
      comparison = { world, history, sheets };
      return world;
    },
  };
  return {
    async tick(recover = false) {
      try {
        const current = lastReservedWorld(db);
        // Recover orphaned running jobs first on startup. A later tick applies delayed recovery.
        if (automatic && !recover) recoverFailed(current);
        return await runWorkerTick(db, current, { recover }, deps);
      } catch (error) {
        // An activation guard or storage failure must not leave a live process with a stuck job.
        // Keep the world buffered and ineligible for parental approval (no successful QA receipt).
        db.update(jobs)
          .set({
            status: "failed",
            lastError: "Publication interrompue ; le parcours existant est conservé.",
            updatedAt: now(),
          })
          .where(and(eq(jobs.type, GENERATE_WORLD_JOB), eq(jobs.status, "running")))
          .run();
        throw error;
      }
    },
  };
}
