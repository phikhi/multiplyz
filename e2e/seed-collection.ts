/** Collection fixture in the fresh E2E database: five real, reachable catalogue entries. */
import Database from "better-sqlite3";
import { hash } from "@node-rs/argon2";
import { resolveDatabasePath } from "../src/lib/db/config";
import { nameKey } from "../src/lib/auth/validation";

export const COLLECTION_PROFILE_NAME = "Nino";
export const COLLECTION_PROFILE_PIN = "6666";
export const COLLECTION_PROFILE_AVATAR = "owl";
export const COLLECTION_SESSION_TOKEN = "e2e-266-collection-session-token";
export const COLLECTION_CREATURES = [
  { id: "creature:0:0" },
  { id: "creature:0:1" },
  { id: "creature:0:2" },
  { id: "creature:0:3" },
  { id: "legendary:0" },
] as const;

export async function seedCollection(): Promise<number> {
  const pinHash = await hash(COLLECTION_PROFILE_PIN);
  const db = new Database(resolveDatabasePath());
  try {
    db.pragma("busy_timeout = 5000");
    db.pragma("foreign_keys = ON");
    const existing = db
      .prepare("SELECT id FROM profiles WHERE name = ?")
      .get(COLLECTION_PROFILE_NAME) as { id: number } | undefined;
    const profileId =
      existing?.id ??
      Number(
        db
          .prepare("INSERT INTO profiles (name, name_key, avatar, pin_hash) VALUES (?, ?, ?, ?)")
          .run(
            COLLECTION_PROFILE_NAME,
            nameKey(COLLECTION_PROFILE_NAME),
            COLLECTION_PROFILE_AVATAR,
            pinHash,
          ).lastInsertRowid,
      );
    const now = Math.floor(Date.now() / 1000);
    db.prepare(
      "INSERT OR IGNORE INTO sessions (token, profile_id, kind, expires_at) VALUES (?, ?, 'child', ?)",
    ).run(COLLECTION_SESSION_TOKEN, profileId, now + 3600);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO collection (id, profile_id, character_id, count, stage, unlocked_at) VALUES (?, ?, ?, 1, 1, ?)",
    );
    for (const [index, creature] of COLLECTION_CREATURES.entries())
      insert.run(
        `${profileId}:${creature.id}`,
        profileId,
        creature.id,
        now - COLLECTION_CREATURES.length + index,
      );
    return profileId;
  } finally {
    db.close();
  }
}
