import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";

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
      password_hash TEXT NOT NULL DEFAULT '!certificate', -- unused since certificate sign-in
      created_at TEXT NOT NULL
    ) STRICT;

    -- Password sessions, replaced by certificate sign-in (src/identity.js).
    DROP TABLE IF EXISTS auth_sessions;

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

    -- A program is a saved session (strength exercises with their sets, or run intervals) that is
    -- logged as a workout in one step. Its content is the same JSON a workout is sent with, checked
    -- by the same validation; the location is optional (choose one when logging).
    CREATE TABLE IF NOT EXISTS programs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE CHECK(length(name) BETWEEN 1 AND 100),
      type TEXT NOT NULL CHECK(type IN ('strength', 'run')),
      location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
      definition TEXT NOT NULL CHECK(json_valid(definition)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, name)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS locations_owner_idx ON locations(user_id, name);
    CREATE INDEX IF NOT EXISTS programs_owner_idx ON programs(user_id, name);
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
  // Workouts logged from a program remember it (last done, times done). Added 2026-12-20.
  const workoutColumns = database.prepare("PRAGMA table_info(workouts)").all().map((column) => column.name);
  if (!workoutColumns.includes("program_id")) {
    database.exec("ALTER TABLE workouts ADD COLUMN program_id TEXT");
  }
  database.exec("CREATE INDEX IF NOT EXISTS workouts_program_idx ON workouts(program_id, date DESC)");
  // Cardio machines: what the display showed, as JSON ({"minutes": 30, "steps": 2400, ...}; the
  // fields are in src/exercises.js). Added 2026-12-21; the first version that day had three
  // columns (time, distance, calories), moved into the JSON here.
  const exerciseColumns = database.prepare("PRAGMA table_info(workout_exercises)").all().map((column) => column.name);
  if (!exerciseColumns.includes("machine_metrics")) {
    database.exec("ALTER TABLE workout_exercises ADD COLUMN machine_metrics TEXT CHECK(machine_metrics IS NULL OR json_valid(machine_metrics))");
  }
  if (exerciseColumns.includes("duration_seconds")) {
    database.exec("BEGIN");
    try {
      const update = database.prepare("UPDATE workout_exercises SET machine_metrics = ? WHERE id = ?");
      for (const row of database.prepare(`
        SELECT id, exercise_key, duration_seconds, distance_km, calories FROM workout_exercises
        WHERE duration_seconds IS NOT NULL OR distance_km IS NOT NULL OR calories IS NOT NULL
      `).all()) {
        const metrics = {};
        if (row.duration_seconds !== null) metrics.minutes = Math.round(row.duration_seconds / 6) / 10;
        if (row.distance_km !== null) {
          if (row.exercise_key === "rowing-machine") metrics.distanceMeters = Math.round(row.distance_km * 1000);
          else metrics.distanceKm = row.distance_km;
        }
        if (row.calories !== null) metrics.calories = row.calories;
        update.run(JSON.stringify(metrics), row.id);
      }
      for (const column of ["duration_seconds", "distance_km", "calories"]) {
        database.exec(`ALTER TABLE workout_exercises DROP COLUMN ${column}`);
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
  // Photos of a session (a machine's display, for example), kept as JPEG files next to the
  // database. They belong to the workout, labelled with the exercise, so editing the workout
  // (which rewrites its exercises) keeps them. Added 2026-12-21.
  database.exec(`
    CREATE TABLE IF NOT EXISTS workout_photos (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      exercise_key TEXT,
      bytes INTEGER NOT NULL CHECK(bytes > 0),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS workout_photos_workout_idx ON workout_photos(workout_id, created_at);
  `);
  return database;
}
