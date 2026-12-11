import { expect, it } from "vitest";
import { parseWorldgenMode } from "./worker-mode";

it("enables recovery for the exact flag used by the Forge launcher", () => {
  expect(parseWorldgenMode(["--daemon"])).toEqual({ mode: "--daemon", automaticRecovery: true });
});

it("keeps check and one-shot modes from running unattended recovery", () => {
  expect(parseWorldgenMode([])).toEqual({ mode: "--check", automaticRecovery: false });
  expect(parseWorldgenMode(["--once"]).automaticRecovery).toBe(false);
  expect(() => parseWorldgenMode(["daemon"])).toThrow(/Usage/);
  expect(() => parseWorldgenMode(["--daemon", "--once"])).toThrow(/Usage/);
});
