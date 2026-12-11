import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  automaticDesignDirectory,
  durableOutput,
  imageInputKey,
  mayRetryWorld,
} from "./runtime-recovery";

describe("production recovery", () => {
  it("waits for the following calendar month after the budget cap rather than spinning the queue", () => {
    const job = {
      lastError: "QA kid-safe échouée : Plafond mensuel de génération atteint.",
      updatedAt: new Date("2026-12-11T11:30:00Z"),
      attempts: 1,
      qaAttempts: 1,
    };
    expect(mayRetryWorld(job, new Date("2026-12-31T23:59:59Z"))).toBe(false);
    expect(mayRetryWorld(job, new Date("2027-01-01T00:00:00Z"))).toBe(true);
    expect(
      mayRetryWorld(
        { ...job, lastError: "Image refusée (HTTP 403)." },
        new Date("2027-01-01T00:00:00Z"),
      ),
    ).toBe(false);
  });

  it("chooses a separate plan when a preceding world claims the old theme, without altering the old plan", () => {
    const dir = mkdtempSync(join(tmpdir(), "teddy-theme-"));
    try {
      const file = join(dir, "world-9.json");
      writeFileSync(file, JSON.stringify({ theme: "galaxy" }));
      expect(automaticDesignDirectory(dir, 9, "galaxy")).toBe(dir);
      expect(automaticDesignDirectory(dir, 9, "ocean")).toBe(join(dir, "themes", "ocean"));
      expect(readFileSync(file, "utf8")).toContain("galaxy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not repeat a paid request when its exact inputs and revision were already saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teddy-request-"));
    try {
      const producer = vi.fn(async () => Buffer.from("result"));
      const input = {
        prompt: "Test",
        refImages: [{ mimeType: "image/png", data: Buffer.from("original") }],
      };
      const key = imageInputKey("model", input, 0);
      await durableOutput(dir, key, producer);
      expect(await durableOutput(dir, key, producer)).toEqual(Buffer.from("result"));
      expect(producer).toHaveBeenCalledTimes(1);
      await durableOutput(dir, imageInputKey("model", input, 1), producer);
      expect(producer).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("will not duplicate a planning request whose result is unknown", () => {
    const root = mkdtempSync(join(tmpdir(), "teddy-request-"));
    try {
      const dir = join(root, "themes", "galaxy");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "world-9-requested.json"), "{}");
      expect(automaticDesignDirectory(root, 9, "galaxy")).toBe(dir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
