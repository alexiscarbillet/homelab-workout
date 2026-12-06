import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { hashPassword, normalizeUsername, validatePassword } from "./passwords.js";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "workout.sqlite");
}

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS locations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, name),
      UNIQUE(id, user_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS location_equipment (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      location_id TEXT NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      created_at TEXT NOT NULL,
      UNIQUE(location_id, name),
      FOREIGN KEY(location_id, user_id)
        REFERENCES locations(id, user_id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS workouts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      location_id TEXT,
      type TEXT NOT NULL CHECK(type IN ('strength', 'run')),
      date TEXT NOT NULL,
      title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 100),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(id, user_id),
      FOREIGN KEY(location_id, user_id)
        REFERENCES locations(id, user_id),
      CHECK(type = 'run' OR location_id IS NOT NULL)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS workout_exercises (
      id TEXT PRIMARY KEY,
      workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      exercise_key TEXT NOT NULL,
      position INTEGER NOT NULL CHECK(position >= 0)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS strength_sets (
      id TEXT PRIMARY KEY,
      workout_exercise_id TEXT NOT NULL
        REFERENCES workout_exercises(id) ON DELETE CASCADE,
      set_number INTEGER NOT NULL CHECK(set_number >= 1),
      weight_kg REAL CHECK(weight_kg IS NULL OR weight_kg >= 0),
      reps INTEGER NOT NULL CHECK(reps >= 1),
      rest_seconds INTEGER NOT NULL CHECK(rest_seconds >= 0)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS run_intervals (
      id TEXT PRIMARY KEY,
      workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      interval_number INTEGER NOT NULL CHECK(interval_number >= 1),
      distance_km REAL NOT NULL CHECK(distance_km > 0),
      active_seconds INTEGER NOT NULL CHECK(active_seconds > 0),
      rest_seconds INTEGER NOT NULL CHECK(rest_seconds >= 0)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx
      ON auth_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS locations_owner_idx ON locations(user_id, name);
    CREATE INDEX IF NOT EXISTS equipment_location_idx
      ON location_equipment(location_id, name);
    CREATE INDEX IF NOT EXISTS workouts_owner_date_idx
      ON workouts(user_id, date DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS workout_exercises_order_idx
      ON workout_exercises(workout_id, position);
    CREATE INDEX IF NOT EXISTS strength_sets_order_idx
      ON strength_sets(workout_exercise_id, set_number);
    CREATE INDEX IF NOT EXISTS run_intervals_order_idx
      ON run_intervals(workout_id, interval_number);
  `);
  return database;
}

export async function createLocalUser(database, usernameValue, password) {
  const username = normalizeUsername(usernameValue);
  if (!username) {
    throw new Error("Usernames must be 3-32 letters, numbers, dots, underscores, or hyphens.");
  }
  validatePassword(password);
  if (database.prepare("SELECT 1 FROM users WHERE username = ?").get(username)) {
    throw new Error("That username already exists.");
  }

  const id = randomUUID();
  const passwordHash = await hashPassword(password);
  database.prepare(`
    INSERT INTO users(id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `).run(id, username, passwordHash, new Date().toISOString());
  return { id, username };
}

export async function resetLocalPassword(database, usernameValue, password) {
  const username = normalizeUsername(usernameValue);
  if (!username) {
    throw new Error("Provide a valid username.");
  }
  validatePassword(password);
  const user = database.prepare("SELECT id FROM users WHERE username = ?").get(username);
  if (!user) {
    throw new Error("User not found.");
  }

  const passwordHash = await hashPassword(password);
  database.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
    .run(passwordHash, user.id);
  database.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(user.id);
}
