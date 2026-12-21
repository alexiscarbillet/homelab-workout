import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createDatabase, defaultDatabasePath } from "./database.js";
import { authzMetrics, identityFromRequest, recordDenied } from "./identity.js";
import { EXERCISES, METRIC_FIELDS, MUSCLES, exercisesForEquipment } from "./exercises.js";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_EQUIPMENT = 40;
const MAX_EXERCISES = 20;
const MAX_SETS = 40;
const MAX_INTERVALS = 100;
const MAX_PROGRAMS = 100;
// Photos (a machine's display, for example): JPEG only, re-encoded by the page to at most 2000 px.
const MAX_PHOTO_UPLOAD = 4 * 1024 * 1024;
const MAX_PHOTOS_PER_WORKOUT = 12;
const DEFAULT_MAX_PHOTO_BYTES = 700 * 1024 * 1024;
const PHOTO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EQUIPMENT_OPTIONS = new Set([
  "barbell", "bench", "dumbbell", "kettlebell", "pull-up bar",
  "parallel bars", "resistance band", "rowing machine", "squat rack", "stepper", "treadmill"
]);
const EXERCISE_BY_ID = new Map(EXERCISES.map((exercise) => [exercise.id, exercise]));
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/body-map.js", ["body-map.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

function sendNoContent(response) {
  response.writeHead(204, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end();
}

// Static files are small and immutable per image: keep them in memory with a gzip copy and a
// content ETag, so browsers revalidate with a 304 instead of downloading them on every load.
// Outside production they are re-read on each request, so edits show up without a restart.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request?.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request?.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

// Certificate sign-in (src/identity.js, homelab-docs app-identity.md): the person is the
// certificate's CN. Their user row (locations, workouts) is created on the first visit.
// Each person sees only their own workouts; the role (admin or member) changes nothing here.
// password_hash stays from the password era (NOT NULL in existing databases): never checked.
function userFor(database, identity, clock) {
  database.prepare(`
    INSERT INTO users(id, username, password_hash, created_at) VALUES (?, ?, '!certificate', ?)
    ON CONFLICT(username) DO NOTHING
  `).run(randomUUID(), identity.user, clock().toISOString());
  return database.prepare("SELECT id, username FROM users WHERE username = ?")
    .get(identity.user);
}

function requireUser(database, request, clock, env, action) {
  const identity = identityFromRequest(request, env);
  if (!identity) {
    recordDenied({
      reason: "unauthenticated",
      action,
      path: new URL(request.url, "http://localhost").pathname
    });
    throw new HttpError(401, "Open this page with your personal lab certificate.");
  }
  return { ...userFor(database, identity, clock), role: identity.role };
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }
    if (Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
      request.resume();
      rejectBody(new HttpError(413, "Request body is too large."));
      return;
    }

    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        if (!oversized) {
          oversized = true;
          request.resume();
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      if (!oversized) {
        chunks.push(chunk);
      }
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(new HttpError(400, "Request body must contain valid JSON."));
      }
    });
    request.on("error", rejectBody);
  });
}

function readPhoto(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = (request.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.startsWith("image/jpeg")) {
      request.resume();
      rejectBody(new HttpError(415, "Send the photo as a JPEG image."));
      return;
    }
    if (Number(request.headers["content-length"] ?? 0) > MAX_PHOTO_UPLOAD) {
      request.resume();
      rejectBody(new HttpError(413, "The photo is too large (4 MB at most)."));
      return;
    }
    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_PHOTO_UPLOAD) {
        if (!oversized) {
          oversized = true;
          request.resume();
          rejectBody(new HttpError(413, "The photo is too large (4 MB at most)."));
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      const bytes = Buffer.concat(chunks);
      // A JPEG starts with FF D8 FF and ends with FF D9.
      if (bytes.length < 100 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff
        || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
        rejectBody(new HttpError(400, "The photo must be a JPEG image."));
        return;
      }
      resolveBody(bytes);
    });
    request.on("error", rejectBody);
  });
}

function routeId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Resource ID is not valid URL encoding.");
  }
}

function withTransaction(database, callback) {
  database.exec("BEGIN");
  try {
    const value = callback();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function validateDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(400, "Workout date must use YYYY-MM-DD.");
  }
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || year > 9999 || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, "Workout date is not a valid calendar date.");
  }
  return value;
}

function normalizeLocation(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "A JSON object is required.");
  }
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  if (name.length < 1 || name.length > 60) {
    throw new HttpError(400, "Location name must be between 1 and 60 characters.");
  }
  if (!Array.isArray(payload.equipment) || payload.equipment.length > MAX_EQUIPMENT) {
    throw new HttpError(400, `Equipment must be a list of up to ${MAX_EQUIPMENT} items.`);
  }
  const equipment = [];
  const seen = new Set();
  for (const value of payload.equipment) {
    if (typeof value !== "string") {
      throw new HttpError(400, "Each equipment item must be text.");
    }
    const nameValue = value.trim().toLowerCase();
    if (!EQUIPMENT_OPTIONS.has(nameValue)) {
      throw new HttpError(400, `Unsupported equipment: ${value}.`);
    }
    if (!seen.has(nameValue)) {
      seen.add(nameValue);
      equipment.push(nameValue);
    }
  }
  return { name, equipment };
}

function findLocation(database, userId, locationId) {
  return database.prepare(`
    SELECT id, name FROM locations WHERE id = ? AND user_id = ?
  `).get(locationId, userId) ?? null;
}

function equipmentAtLocation(database, userId, locationId) {
  return database.prepare(`
    SELECT e.name
    FROM location_equipment e
    JOIN locations l ON l.id = e.location_id AND l.user_id = e.user_id
    WHERE e.user_id = ? AND e.location_id = ?
    ORDER BY e.name
  `).all(userId, locationId).map((row) => row.name);
}

function readLocation(database, row) {
  return {
    id: row.id,
    name: row.name,
    equipment: equipmentAtLocation(database, row.user_id, row.id),
    createdAt: row.created_at
  };
}

function listLocations(database, userId) {
  return database.prepare(`
    SELECT id, user_id, name, created_at
    FROM locations WHERE user_id = ?
    ORDER BY name COLLATE NOCASE
  `).all(userId).map((row) => readLocation(database, row));
}

// A workout, or a program (program: true): a program has no date, and a strength program may have
// no location (its exercises are then only checked to exist; logging it needs a location).
function normalizeSession(database, userId, payload, { program = false } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "A JSON object is required.");
  }
  if (!["strength", "run"].includes(payload.type)) {
    throw new HttpError(400, "Workout type must be strength or run.");
  }
  const type = payload.type;
  const date = program ? null : validateDate(payload.date);
  const title = typeof payload.title === "string" && payload.title.trim()
    ? payload.title.trim()
    : type === "strength" ? "Workout" : "Run";
  if (payload.title !== undefined && payload.title !== null && typeof payload.title !== "string") {
    throw new HttpError(400, "Workout title must be text.");
  }
  if (title.length > 100) {
    throw new HttpError(400, "Workout title must be 100 characters or fewer.");
  }

  if (payload.locationId !== null && payload.locationId !== undefined &&
      payload.locationId !== "" && typeof payload.locationId !== "string") {
    throw new HttpError(400, "Location ID must be text.");
  }
  const locationId = payload.locationId === null || payload.locationId === undefined || payload.locationId === ""
    ? null : payload.locationId;
  let location = null;
  if (locationId) {
    location = findLocation(database, userId, locationId);
    if (!location) {
      throw new HttpError(400, "Choose one of your saved locations.");
    }
  }
  if (type === "strength" && !location && !program) {
    throw new HttpError(400, "Custom sessions need a saved location.");
  }

  if (type === "strength") {
    if (!Array.isArray(payload.exercises) || payload.exercises.length < 1 ||
        payload.exercises.length > MAX_EXERCISES) {
      throw new HttpError(400, `Add between 1 and ${MAX_EXERCISES} exercises.`);
    }
    const availableIds = new Set((location
      ? exercisesForEquipment(equipmentAtLocation(database, userId, location.id))
      : EXERCISES).map((exercise) => exercise.id));
    const exercises = payload.exercises.map((exercise, position) => {
      if (!exercise || typeof exercise !== "object" || !EXERCISE_BY_ID.has(exercise.exerciseId)) {
        throw new HttpError(400, "Choose a listed exercise.");
      }
      if (!availableIds.has(exercise.exerciseId)) {
        throw new HttpError(400, "That exercise needs equipment not available at this location.");
      }
      const machine = EXERCISE_BY_ID.get(exercise.exerciseId).machine;
      // A cardio machine may be logged with its display's numbers only, without sets.
      const sets = exercise.sets ?? [];
      if (!Array.isArray(sets) || sets.length < (machine ? 0 : 1) || sets.length > MAX_SETS) {
        throw new HttpError(400, `Each exercise needs between 1 and ${MAX_SETS} sets.`);
      }
      const setValues = sets.map((set) => {
        if (!set || typeof set !== "object") {
          throw new HttpError(400, "Each set must include its values.");
        }
        const weightKg = set.weightKg === null || set.weightKg === ""
          ? null : set.weightKg;
        const reps = set.reps;
        const restSeconds = set.restSeconds ?? 0;
        if (weightKg !== null && typeof weightKg !== "number") {
          throw new HttpError(400, "Set weight must be a number or empty.");
        }
        if (weightKg !== null && (!Number.isFinite(weightKg) || weightKg < 0 || weightKg > 2000)) {
          throw new HttpError(400, "Set weight must be between 0 and 2000 kg, or empty.");
        }
        if (typeof reps !== "number" || !Number.isInteger(reps) || reps < 1 || reps > 1000) {
          throw new HttpError(400, "Repetitions must be a whole number between 1 and 1000.");
        }
        if (typeof restSeconds !== "number" || !Number.isInteger(restSeconds) || restSeconds < 0 || restSeconds > 3600) {
          throw new HttpError(400, "Set rest must be between 0 and 3600 seconds.");
        }
        return { weightKg, reps, restSeconds };
      });
      const metrics = machine ? machineMetrics(EXERCISE_BY_ID.get(exercise.exerciseId), exercise) : null;
      return { exerciseId: exercise.exerciseId, position, sets: setValues, metrics };
    });
    return { type, date, title, locationId: location?.id ?? null, exercises, intervals: [] };
  }

  if (!Array.isArray(payload.intervals) || payload.intervals.length < 1 ||
      payload.intervals.length > MAX_INTERVALS) {
    throw new HttpError(400, `Add between 1 and ${MAX_INTERVALS} running intervals.`);
  }
  const intervals = payload.intervals.map((interval) => {
    if (!interval || typeof interval !== "object") {
      throw new HttpError(400, "Each interval must include its values.");
    }
    const distanceKm = interval.distanceKm;
    const activeSeconds = interval.activeSeconds;
    const restSeconds = interval.restSeconds ?? 0;
    if (typeof distanceKm !== "number" || !Number.isFinite(distanceKm) ||
        distanceKm <= 0 || distanceKm > 500) {
      throw new HttpError(400, "Interval distance must be greater than 0 and no more than 500 km.");
    }
    if (typeof activeSeconds !== "number" || !Number.isInteger(activeSeconds) ||
        activeSeconds < 1 || activeSeconds > 86400) {
      throw new HttpError(400, "Active time must be between 1 and 86400 whole seconds.");
    }
    if (typeof restSeconds !== "number" || !Number.isInteger(restSeconds) ||
        restSeconds < 0 || restSeconds > 86400) {
      throw new HttpError(400, "Rest time must be between 0 and 86400 whole seconds.");
    }
    return { distanceKm, activeSeconds, restSeconds };
  });
  return { type, date, title, locationId: location?.id ?? null, exercises: [], intervals };
}

// The first version (2026-12-21) sent time, distance and calories as their own keys; programs
// saved then still hold them.
function legacyMetrics(exercise) {
  const metrics = {};
  if (typeof exercise.durationSeconds === "number") metrics.minutes = Math.round(exercise.durationSeconds / 6) / 10;
  if (typeof exercise.distanceKm === "number") metrics.distanceKm = exercise.distanceKm;
  if (typeof exercise.calories === "number") metrics.calories = exercise.calories;
  return metrics;
}

// What the machine's display showed: only the fields of that machine, each a number in range.
function machineMetrics(catalogueExercise, exercise) {
  const allowed = new Set(catalogueExercise.metricFields.map((field) => field.key));
  // Old saved values keep only what this machine has; values sent now must all belong to it.
  const given = exercise.metrics ?? Object.fromEntries(
    Object.entries(legacyMetrics(exercise)).filter(([key]) => allowed.has(key)));
  if (!given || typeof given !== "object" || Array.isArray(given)) {
    throw new HttpError(400, "Machine values must be an object.");
  }
  const metrics = {};
  for (const [key, value] of Object.entries(given)) {
    if (value === null || value === undefined || value === "") continue;
    if (!allowed.has(key)) {
      throw new HttpError(400, `${catalogueExercise.name} has no "${key}" value.`);
    }
    const field = METRIC_FIELDS[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > field.max ||
        (field.integer && !Number.isInteger(value))) {
      throw new HttpError(400, `${field.label} must be ${field.integer ? "a whole number " : ""}above 0 and at most ${field.max}, or empty.`);
    }
    metrics[key] = value;
  }
  return Object.keys(metrics).length ? metrics : null;
}

function normalizeWorkout(database, userId, payload) {
  return normalizeSession(database, userId, payload);
}

function normalizeProgram(database, userId, payload) {
  const name = typeof payload?.name === "string" ? payload.name.trim() : "";
  if (name.length < 1 || name.length > 100) {
    throw new HttpError(400, "Give the program a name of 1 to 100 characters.");
  }
  const session = normalizeSession(database, userId, { ...payload, title: name }, { program: true });
  return {
    name,
    type: session.type,
    locationId: session.locationId,
    exercises: session.exercises.map(({ exerciseId, sets, metrics }) => ({ exerciseId, sets, metrics })),
    intervals: session.intervals
  };
}

// Muscles a list of exercises works: primary wins over secondary.
function musclesWorked(exerciseIds) {
  const primary = new Set();
  const secondary = new Set();
  for (const id of exerciseIds) {
    const exercise = EXERCISE_BY_ID.get(id);
    exercise?.primaryMuscles.forEach((muscle) => primary.add(muscle));
    exercise?.secondaryMuscles.forEach((muscle) => secondary.add(muscle));
  }
  return {
    primary: MUSCLES.filter((muscle) => primary.has(muscle)),
    secondary: MUSCLES.filter((muscle) => secondary.has(muscle) && !primary.has(muscle))
  };
}

const PROGRAM_COLUMNS = `
  p.id, p.name, p.type, p.location_id, l.name AS location_name, p.definition,
  p.created_at, p.updated_at,
  (SELECT MAX(w.date) FROM workouts w WHERE w.program_id = p.id AND w.user_id = p.user_id) AS last_done,
  (SELECT COUNT(*) FROM workouts w WHERE w.program_id = p.id AND w.user_id = p.user_id) AS times_done
`;

function readProgram(row) {
  const definition = JSON.parse(row.definition);
  const exercises = (definition.exercises ?? []).map((exercise) => ({
    exerciseId: exercise.exerciseId,
    name: EXERCISE_BY_ID.get(exercise.exerciseId)?.name ?? "Unknown exercise",
    machine: EXERCISE_BY_ID.get(exercise.exerciseId)?.machine ?? false,
    sets: exercise.sets,
    metrics: exercise.metrics ?? (Object.keys(legacyMetrics(exercise)).length ? legacyMetrics(exercise) : null)
  }));
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    location: row.location_id ? { id: row.location_id, name: row.location_name } : null,
    exercises,
    intervals: definition.intervals ?? [],
    muscles: musclesWorked(exercises.map((exercise) => exercise.exerciseId)),
    lastDone: row.last_done ?? null,
    timesDone: row.times_done,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function programRow(database, userId, programId) {
  return database.prepare(`
    SELECT ${PROGRAM_COLUMNS}
    FROM programs p
    LEFT JOIN locations l ON l.id = p.location_id AND l.user_id = p.user_id
    WHERE p.id = ? AND p.user_id = ?
  `).get(programId, userId) ?? null;
}

function listPrograms(database, userId) {
  return database.prepare(`
    SELECT ${PROGRAM_COLUMNS}
    FROM programs p
    LEFT JOIN locations l ON l.id = p.location_id AND l.user_id = p.user_id
    WHERE p.user_id = ?
    ORDER BY p.name COLLATE NOCASE
  `).all(userId).map(readProgram);
}

// How often and when each exercise was last logged, for "not tried yet" in the catalogue.
function exerciseUsage(database, userId) {
  const usage = {};
  for (const row of database.prepare(`
    SELECT we.exercise_key AS id, COUNT(DISTINCT w.id) AS count, MAX(w.date) AS last_date
    FROM workout_exercises we
    JOIN workouts w ON w.id = we.workout_id
    WHERE w.user_id = ?
    GROUP BY we.exercise_key
  `).all(userId)) {
    usage[row.id] = { count: row.count, lastDate: row.last_date };
  }
  return usage;
}

function readWorkout(database, row) {
  const exercises = database.prepare(`
    SELECT id, exercise_key, position, machine_metrics
    FROM workout_exercises WHERE workout_id = ? ORDER BY position
  `).all(row.id).map((exercise) => ({
    id: exercise.id,
    exerciseId: exercise.exercise_key,
    name: EXERCISE_BY_ID.get(exercise.exercise_key)?.name ?? "Unknown exercise",
    machine: EXERCISE_BY_ID.get(exercise.exercise_key)?.machine ?? false,
    metrics: exercise.machine_metrics ? JSON.parse(exercise.machine_metrics) : null,
    sets: database.prepare(`
      SELECT id, set_number, weight_kg, reps, rest_seconds
      FROM strength_sets WHERE workout_exercise_id = ? ORDER BY set_number
    `).all(exercise.id).map((set) => ({
      id: set.id,
      setNumber: set.set_number,
      weightKg: set.weight_kg,
      reps: set.reps,
      restSeconds: set.rest_seconds
    }))
  }));
  const intervals = database.prepare(`
    SELECT id, interval_number, distance_km, active_seconds, rest_seconds
    FROM run_intervals WHERE workout_id = ? ORDER BY interval_number
  `).all(row.id).map((interval) => ({
    id: interval.id,
    intervalNumber: interval.interval_number,
    distanceKm: interval.distance_km,
    activeSeconds: interval.active_seconds,
    restSeconds: interval.rest_seconds
  }));
  const distanceKm = intervals.reduce((total, interval) => total + interval.distanceKm, 0);
  const activeSeconds = intervals.reduce((total, interval) => total + interval.activeSeconds, 0);
  const restSeconds = intervals.reduce((total, interval) => total + interval.restSeconds, 0);
  return {
    id: row.id,
    type: row.type,
    date: row.date,
    title: row.title,
    location: row.location_id ? { id: row.location_id, name: row.location_name } : null,
    programId: row.program_id ?? null,
    exercises,
    intervals,
    photos: database.prepare(`
      SELECT id, exercise_key FROM workout_photos WHERE workout_id = ? ORDER BY created_at, id
    `).all(row.id).map((photo) => ({
      id: photo.id,
      exerciseId: photo.exercise_key,
      url: `/api/photos/${photo.id}`
    })),
    totals: {
      distanceKm: Number(distanceKm.toFixed(3)),
      activeSeconds,
      restSeconds,
      paceSecondsPerKm: distanceKm > 0 ? Math.round(activeSeconds / distanceKm) : null
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function findWorkout(database, userId, workoutId) {
  const row = database.prepare(`
    SELECT w.id, w.type, w.date, w.title, w.location_id, w.program_id,
      l.name AS location_name, w.created_at, w.updated_at
    FROM workouts w
    LEFT JOIN locations l ON l.id = w.location_id AND l.user_id = w.user_id
    WHERE w.id = ? AND w.user_id = ?
  `).get(workoutId, userId);
  return row ? readWorkout(database, row) : null;
}

function listWorkouts(database, userId) {
  return database.prepare(`
    SELECT w.id, w.type, w.date, w.title, w.location_id, w.program_id,
      l.name AS location_name, w.created_at, w.updated_at
    FROM workouts w
    LEFT JOIN locations l ON l.id = w.location_id AND l.user_id = w.user_id
    WHERE w.user_id = ?
    ORDER BY w.date DESC, w.created_at DESC
    LIMIT 100
  `).all(userId).map((row) => readWorkout(database, row));
}

function insertWorkout(database, userId, workout, workoutId, timestamp) {
  database.prepare(`
    INSERT INTO workouts(id, user_id, location_id, type, date, title, program_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    workoutId, userId, workout.locationId, workout.type,
    workout.date, workout.title, workout.programId ?? null, timestamp, timestamp
  );
  insertContent(database, workout, workoutId);
}

function insertContent(database, workout, workoutId) {
  const insertExercise = database.prepare(`
    INSERT INTO workout_exercises(id, workout_id, exercise_key, position, machine_metrics)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertSet = database.prepare(`
    INSERT INTO strength_sets(id, workout_exercise_id, set_number, weight_kg, reps, rest_seconds)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const exercise of workout.exercises) {
    const exerciseId = randomUUID();
    insertExercise.run(exerciseId, workoutId, exercise.exerciseId, exercise.position,
      exercise.metrics ? JSON.stringify(exercise.metrics) : null);
    exercise.sets.forEach((set, index) => {
      insertSet.run(randomUUID(), exerciseId, index + 1, set.weightKg, set.reps, set.restSeconds);
    });
  }
  const insertInterval = database.prepare(`
    INSERT INTO run_intervals(id, workout_id, interval_number, distance_km, active_seconds, rest_seconds)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  workout.intervals.forEach((interval, index) => {
    insertInterval.run(
      randomUUID(), workoutId, index + 1,
      interval.distanceKm, interval.activeSeconds, interval.restSeconds
    );
  });
}

function replaceWorkout(database, userId, workout, workoutId, timestamp) {
  database.prepare(`
    UPDATE workouts
    SET location_id = ?, type = ?, date = ?, title = ?, updated_at = ?
    WHERE id = ? AND user_id = ?
  `).run(
    workout.locationId, workout.type, workout.date, workout.title,
    timestamp, workoutId, userId
  );
  database.prepare("DELETE FROM workout_exercises WHERE workout_id = ?").run(workoutId);
  database.prepare("DELETE FROM run_intervals WHERE workout_id = ?").run(workoutId);
  insertContent(database, workout, workoutId);
}

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function metricsText(database, dbPath) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const counts = database.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN type = 'strength' THEN 1 ELSE 0 END) AS strength,
      SUM(CASE WHEN type = 'run' THEN 1 ELSE 0 END) AS runs
    FROM workouts
  `).get();
  const locations = database.prepare("SELECT COUNT(*) AS count FROM locations").get().count;
  const programs = database.prepare("SELECT COUNT(*) AS count FROM programs").get().count;
  const dbSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath));
  const walSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`));
  const photos = database.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM workout_photos").get();
  return [
    "# HELP homelab_workout_sessions_total Number of saved workout sessions.",
    "# TYPE homelab_workout_sessions_total gauge",
    `homelab_workout_sessions_total ${counts.total}`,
    "# HELP homelab_workout_strength_sessions_total Number of saved strength sessions.",
    "# TYPE homelab_workout_strength_sessions_total gauge",
    `homelab_workout_strength_sessions_total ${counts.strength ?? 0}`,
    "# HELP homelab_workout_run_sessions_total Number of saved run sessions.",
    "# TYPE homelab_workout_run_sessions_total gauge",
    `homelab_workout_run_sessions_total ${counts.runs ?? 0}`,
    "# HELP homelab_workout_locations_total Number of saved workout locations.",
    "# TYPE homelab_workout_locations_total gauge",
    `homelab_workout_locations_total ${locations}`,
    "# HELP homelab_workout_programs_total Number of saved workout programs.",
    "# TYPE homelab_workout_programs_total gauge",
    `homelab_workout_programs_total ${programs}`,
    "# HELP homelab_workout_photos Photos attached to workouts.",
    "# TYPE homelab_workout_photos gauge",
    `homelab_workout_photos ${photos.count}`,
    "# HELP homelab_workout_photo_bytes Size of the photos attached to workouts.",
    "# TYPE homelab_workout_photo_bytes gauge",
    `homelab_workout_photo_bytes ${photos.bytes}`,
    "# HELP homelab_workout_db_up Whether the workout database is responding.",
    "# TYPE homelab_workout_db_up gauge",
    "homelab_workout_db_up 1",
    "# HELP homelab_workout_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_workout_db_size_bytes gauge",
    `homelab_workout_db_size_bytes ${dbSize}`,
    "# HELP homelab_workout_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_workout_db_wal_size_bytes gauge",
    `homelab_workout_db_wal_size_bytes ${walSize}`,
    "# HELP homelab_workout_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_workout_db_query_duration_seconds gauge",
    `homelab_workout_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, database, dbPath) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(metricsText(database, dbPath));
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the user port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.database, app.dbPath);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

export function createApp({
  dbPath = defaultDatabasePath(),
  env = process.env,
  clock = () => new Date(),
  photosDir = env.PHOTOS_DIR || join(dirname(resolve(dbPath === ":memory:" ? "./data/workout.sqlite" : dbPath)), "photos")
} = {}) {
  const database = createDatabase(dbPath);
  mkdirSync(photosDir, { recursive: true });
  const photoFile = (id) => join(photosDir, `${id}.jpg`);
  const maxPhotoBytes = Number(env.MAX_PHOTO_BYTES) > 0 ? Number(env.MAX_PHOTO_BYTES) : DEFAULT_MAX_PHOTO_BYTES;
  const separateMetrics = Boolean(env.METRICS_PORT);

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, database, dbPath);
      }
      if (request.method === "GET" && pathname === "/api/me") {
        const user = requireUser(database, request, clock, env, "me.read");
        return sendJson(response, 200, {
          user: { id: user.id, username: user.username, role: user.role }
        });
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }

      // Unknown paths answer 404 without asking for a certificate.
      if (!pathname.startsWith("/api/")) {
        return sendJson(response, 404, { error: "Not found." });
      }
      const user = requireUser(database, request, clock, env, "workout.api");
      if (request.method === "GET" && pathname === "/api/locations") {
        return sendJson(response, 200, { locations: listLocations(database, user.id) });
      }
      if (request.method === "POST" && pathname === "/api/locations") {
        const payload = normalizeLocation(await readJson(request));
        const duplicate = database.prepare(`
          SELECT 1 FROM locations WHERE user_id = ? AND name = ? COLLATE NOCASE
        `).get(user.id, payload.name);
        if (duplicate) {
          throw new HttpError(409, "A location with that name already exists.");
        }
        const id = randomUUID();
        const createdAt = clock().toISOString();
        withTransaction(database, () => {
          database.prepare(`
            INSERT INTO locations(id, user_id, name, created_at) VALUES (?, ?, ?, ?)
          `).run(id, user.id, payload.name, createdAt);
          const insertEquipment = database.prepare(`
            INSERT INTO location_equipment(id, user_id, location_id, name, created_at)
            VALUES (?, ?, ?, ?, ?)
          `);
          for (const name of payload.equipment) {
            insertEquipment.run(randomUUID(), user.id, id, name, createdAt);
          }
        });
        const location = listLocations(database, user.id).find((item) => item.id === id);
        return sendJson(response, 201, { location });
      }

      const locationId = routeId(pathname, /^\/api\/locations\/([^/]+)$/);
      if (locationId && request.method === "PUT") {
        const existing = findLocation(database, user.id, locationId);
        if (!existing) {
          throw new HttpError(404, "Location not found.");
        }
        const payload = normalizeLocation(await readJson(request));
        const duplicate = database.prepare(`
          SELECT 1 FROM locations
          WHERE user_id = ? AND name = ? COLLATE NOCASE AND id != ?
        `).get(user.id, payload.name, locationId);
        if (duplicate) {
          throw new HttpError(409, "A location with that name already exists.");
        }
        withTransaction(database, () => {
          database.prepare("UPDATE locations SET name = ? WHERE id = ? AND user_id = ?")
            .run(payload.name, locationId, user.id);
          database.prepare("DELETE FROM location_equipment WHERE location_id = ? AND user_id = ?")
            .run(locationId, user.id);
          const insertEquipment = database.prepare(`
            INSERT INTO location_equipment(id, user_id, location_id, name, created_at)
            VALUES (?, ?, ?, ?, ?)
          `);
          for (const name of payload.equipment) {
            insertEquipment.run(randomUUID(), user.id, locationId, name, clock().toISOString());
          }
        });
        const location = listLocations(database, user.id).find((item) => item.id === locationId);
        return sendJson(response, 200, { location });
      }
      if (locationId && request.method === "DELETE") {
        if (!findLocation(database, user.id, locationId)) {
          throw new HttpError(404, "Location not found.");
        }
        const used = database.prepare(`
          SELECT 1 FROM workouts WHERE user_id = ? AND location_id = ? LIMIT 1
        `).get(user.id, locationId);
        if (used) {
          throw new HttpError(409, "This location is used by saved workouts. Edit those workouts first.");
        }
        database.prepare("DELETE FROM locations WHERE id = ? AND user_id = ?")
          .run(locationId, user.id);
        return sendNoContent(response);
      }

      if (request.method === "GET" && pathname === "/api/exercises" && url.searchParams.get("all") === "true") {
        return sendJson(response, 200, {
          exercises: EXERCISES,
          muscles: MUSCLES,
          equipment: ["bodyweight", ...EQUIPMENT_OPTIONS],
          usage: exerciseUsage(database, user.id)
        });
      }
      if (request.method === "GET" && pathname === "/api/exercises") {
        const locationIdValue = url.searchParams.get("locationId");
        let equipment = [];
        if (locationIdValue) {
          if (!findLocation(database, user.id, locationIdValue)) {
            throw new HttpError(404, "Location not found.");
          }
          equipment = equipmentAtLocation(database, user.id, locationIdValue);
        }
        return sendJson(response, 200, { exercises: exercisesForEquipment(equipment) });
      }
      if (request.method === "GET" && pathname === "/api/programs") {
        return sendJson(response, 200, { programs: listPrograms(database, user.id) });
      }
      if (request.method === "POST" && pathname === "/api/programs") {
        const program = normalizeProgram(database, user.id, await readJson(request));
        const count = database.prepare("SELECT COUNT(*) AS count FROM programs WHERE user_id = ?").get(user.id).count;
        if (count >= MAX_PROGRAMS) {
          throw new HttpError(409, `You can keep up to ${MAX_PROGRAMS} programs. Delete one first.`);
        }
        if (database.prepare("SELECT 1 FROM programs WHERE user_id = ? AND name = ?").get(user.id, program.name)) {
          throw new HttpError(409, "A program with that name already exists.");
        }
        const id = randomUUID();
        const timestamp = clock().toISOString();
        database.prepare(`
          INSERT INTO programs(id, user_id, name, type, location_id, definition, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, user.id, program.name, program.type, program.locationId,
          JSON.stringify({ exercises: program.exercises, intervals: program.intervals }), timestamp, timestamp);
        return sendJson(response, 201, { program: readProgram(programRow(database, user.id, id)) });
      }
      const logProgramId = routeId(pathname, /^\/api\/programs\/([^/]+)\/log$/);
      if (logProgramId && request.method === "POST") {
        const row = programRow(database, user.id, logProgramId);
        if (!row) {
          throw new HttpError(404, "Program not found.");
        }
        const body = await readJson(request);
        const definition = JSON.parse(row.definition);
        // The same checks as a workout typed by hand: the location may have lost equipment since.
        const workout = normalizeWorkout(database, user.id, {
          type: row.type,
          date: body?.date,
          title: row.name,
          locationId: body?.locationId !== undefined ? body.locationId : row.location_id,
          exercises: definition.exercises,
          intervals: definition.intervals
        });
        workout.programId = row.id;
        const workoutId = randomUUID();
        withTransaction(database, () => {
          insertWorkout(database, user.id, workout, workoutId, clock().toISOString());
        });
        return sendJson(response, 201, { workout: findWorkout(database, user.id, workoutId) });
      }
      const programId = routeId(pathname, /^\/api\/programs\/([^/]+)$/);
      if (programId && request.method === "GET") {
        const row = programRow(database, user.id, programId);
        if (!row) {
          throw new HttpError(404, "Program not found.");
        }
        return sendJson(response, 200, { program: readProgram(row) });
      }
      if (programId && request.method === "PUT") {
        if (!programRow(database, user.id, programId)) {
          throw new HttpError(404, "Program not found.");
        }
        const program = normalizeProgram(database, user.id, await readJson(request));
        if (database.prepare("SELECT 1 FROM programs WHERE user_id = ? AND name = ? AND id != ?")
          .get(user.id, program.name, programId)) {
          throw new HttpError(409, "A program with that name already exists.");
        }
        database.prepare(`
          UPDATE programs SET name = ?, type = ?, location_id = ?, definition = ?, updated_at = ?
          WHERE id = ? AND user_id = ?
        `).run(program.name, program.type, program.locationId,
          JSON.stringify({ exercises: program.exercises, intervals: program.intervals }),
          clock().toISOString(), programId, user.id);
        return sendJson(response, 200, { program: readProgram(programRow(database, user.id, programId)) });
      }
      if (programId && request.method === "DELETE") {
        const deleted = withTransaction(database, () => {
          // The workouts logged from it stay, as ordinary workouts.
          database.prepare("UPDATE workouts SET program_id = NULL WHERE program_id = ? AND user_id = ?")
            .run(programId, user.id);
          return database.prepare("DELETE FROM programs WHERE id = ? AND user_id = ?").run(programId, user.id).changes;
        });
        if (deleted === 0) {
          throw new HttpError(404, "Program not found.");
        }
        return sendNoContent(response);
      }
      if (request.method === "GET" && pathname === "/api/workouts") {
        return sendJson(response, 200, { workouts: listWorkouts(database, user.id) });
      }
      if (request.method === "POST" && pathname === "/api/workouts") {
        const payload = await readJson(request);
        const workout = normalizeWorkout(database, user.id, payload);
        // Logged from a program after adjusting it: it still counts as done for that program.
        if (payload.programId !== undefined && payload.programId !== null) {
          if (typeof payload.programId !== "string" || !programRow(database, user.id, payload.programId)) {
            throw new HttpError(400, "That program does not exist.");
          }
          workout.programId = payload.programId;
        }
        const workoutId = randomUUID();
        const timestamp = clock().toISOString();
        withTransaction(database, () => {
          insertWorkout(database, user.id, workout, workoutId, timestamp);
        });
        return sendJson(response, 201, {
          workout: findWorkout(database, user.id, workoutId)
        });
      }

      const workoutId = routeId(pathname, /^\/api\/workouts\/([^/]+)$/);
      if (workoutId && request.method === "GET") {
        const workout = findWorkout(database, user.id, workoutId);
        if (!workout) {
          throw new HttpError(404, "Workout not found.");
        }
        return sendJson(response, 200, { workout });
      }
      if (workoutId && request.method === "PUT") {
        if (!findWorkout(database, user.id, workoutId)) {
          throw new HttpError(404, "Workout not found.");
        }
        const workout = normalizeWorkout(database, user.id, await readJson(request));
        withTransaction(database, () => {
          replaceWorkout(database, user.id, workout, workoutId, clock().toISOString());
        });
        return sendJson(response, 200, {
          workout: findWorkout(database, user.id, workoutId)
        });
      }
      if (workoutId && request.method === "DELETE") {
        const photoIds = database.prepare("SELECT id FROM workout_photos WHERE workout_id = ? AND user_id = ?")
          .all(workoutId, user.id).map((photo) => photo.id);
        const result = database.prepare("DELETE FROM workouts WHERE id = ? AND user_id = ?")
          .run(workoutId, user.id);
        if (result.changes === 0) {
          throw new HttpError(404, "Workout not found.");
        }
        for (const id of photoIds) {
          rmSync(photoFile(id), { force: true });
        }
        return sendNoContent(response);
      }

      const photoWorkoutId = routeId(pathname, /^\/api\/workouts\/([^/]+)\/photos$/);
      if (photoWorkoutId && request.method === "POST") {
        const workout = findWorkout(database, user.id, photoWorkoutId);
        if (!workout) {
          request.resume();
          throw new HttpError(404, "Workout not found.");
        }
        const exerciseKey = url.searchParams.get("exerciseId") || null;
        if (exerciseKey && !EXERCISE_BY_ID.has(exerciseKey)) {
          request.resume();
          throw new HttpError(400, "Choose a listed exercise for the photo.");
        }
        if (workout.photos.length >= MAX_PHOTOS_PER_WORKOUT) {
          request.resume();
          throw new HttpError(400, `A workout keeps at most ${MAX_PHOTOS_PER_WORKOUT} photos.`);
        }
        const used = database.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM workout_photos").get().bytes;
        if (used >= maxPhotoBytes) {
          request.resume();
          throw new HttpError(507, "The space for photos is full: delete some old ones first.");
        }
        const bytes = await readPhoto(request);
        const id = randomUUID();
        const temporary = `${photoFile(id)}.part`;
        writeFileSync(temporary, bytes);
        renameSync(temporary, photoFile(id));
        database.prepare(`
          INSERT INTO workout_photos(id, user_id, workout_id, exercise_key, bytes, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, user.id, photoWorkoutId, exerciseKey, bytes.length, clock().toISOString());
        return sendJson(response, 201, { workout: findWorkout(database, user.id, photoWorkoutId) });
      }

      const photoId = routeId(pathname, /^\/api\/photos\/([^/]+)$/);
      if (photoId && (request.method === "GET" || request.method === "DELETE")) {
        const photo = PHOTO_ID.test(photoId) && database.prepare(
          "SELECT id, workout_id FROM workout_photos WHERE id = ? AND user_id = ?"
        ).get(photoId, user.id);
        if (!photo) {
          throw new HttpError(404, "Photo not found.");
        }
        if (request.method === "DELETE") {
          database.prepare("DELETE FROM workout_photos WHERE id = ?").run(photo.id);
          rmSync(photoFile(photo.id), { force: true });
          return sendJson(response, 200, { workout: findWorkout(database, user.id, photo.workout_id) });
        }
        let bytes;
        try {
          bytes = readFileSync(photoFile(photo.id));
        } catch (error) {
          if (error.code === "ENOENT") {
            throw new HttpError(404, "Photo not found.");
          }
          throw error;
        }
        response.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": bytes.length,
          "Cache-Control": "private, max-age=604800, immutable",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Content-Type-Options": "nosniff"
        });
        return response.end(bytes);
      }

      throw new HttpError(404, "Route not found.");
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(response, error.status, { error: error.message });
      }
      logError("request_failed", error, request);
      return sendJson(response, 500, { error: "An unexpected error occurred." });
    }
  });
  server.database = database;
  server.dbPath = dbPath;
  server.on("close", () => database.close());
  return server;
}
