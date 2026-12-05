import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createDatabase, defaultDatabasePath } from "./database.js";
import { DUMMY_PASSWORD_HASH, normalizeUsername, verifyPassword } from "./passwords.js";
import { EXERCISES, exercisesForEquipment } from "./exercises.js";

const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_ATTEMPT_LIMIT = 8;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_EQUIPMENT = 40;
const MAX_EXERCISES = 20;
const MAX_SETS = 40;
const MAX_INTERVALS = 100;
const EQUIPMENT_OPTIONS = new Set([
  "barbell", "bench", "dumbbell", "kettlebell", "pull-up bar",
  "resistance band", "rowing machine", "squat rack", "treadmill"
]);
const EXERCISE_BY_ID = new Map(EXERCISES.map((exercise) => [exercise.id, exercise]));
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]]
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
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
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

function readCookies(request) {
  const cookies = new Map();
  for (const pair of (request.headers.cookie ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator > 0) {
      cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
    }
  }
  return cookies;
}

function hashSessionToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function sessionCookie(token, secureCookie) {
  return `workout_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secureCookie ? "; Secure" : ""}`;
}

function clearSessionCookie(secureCookie) {
  return `workout_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie ? "; Secure" : ""}`;
}

function currentUser(database, request, clock) {
  const token = readCookies(request).get("workout_session");
  if (!token || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) {
    return null;
  }
  const tokenHash = hashSessionToken(token);
  const row = database.prepare(`
    SELECT u.id, u.username
    FROM auth_sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `).get(tokenHash, clock().toISOString());
  if (!row) {
    database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return row;
}

function requireUser(database, request, clock) {
  const user = currentUser(database, request, clock);
  if (!user) {
    throw new HttpError(401, "Please sign in to continue.");
  }
  return user;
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

function normalizeWorkout(database, userId, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "A JSON object is required.");
  }
  if (!["strength", "run"].includes(payload.type)) {
    throw new HttpError(400, "Workout type must be strength or run.");
  }
  const type = payload.type;
  const date = validateDate(payload.date);
  const title = typeof payload.title === "string" && payload.title.trim()
    ? payload.title.trim()
    : type === "strength" ? "Strength session" : "Run";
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
  if (type === "strength" && !location) {
    throw new HttpError(400, "Strength sessions need a saved location.");
  }

  if (type === "strength") {
    if (!Array.isArray(payload.exercises) || payload.exercises.length < 1 ||
        payload.exercises.length > MAX_EXERCISES) {
      throw new HttpError(400, `Add between 1 and ${MAX_EXERCISES} exercises.`);
    }
    const availableIds = new Set(exercisesForEquipment(
      equipmentAtLocation(database, userId, location.id)
    ).map((exercise) => exercise.id));
    const exercises = payload.exercises.map((exercise, position) => {
      if (!exercise || typeof exercise !== "object" || !EXERCISE_BY_ID.has(exercise.exerciseId)) {
        throw new HttpError(400, "Choose a listed exercise.");
      }
      if (!availableIds.has(exercise.exerciseId)) {
        throw new HttpError(400, "That exercise needs equipment not available at this location.");
      }
      if (!Array.isArray(exercise.sets) || exercise.sets.length < 1 ||
          exercise.sets.length > MAX_SETS) {
        throw new HttpError(400, `Each exercise needs between 1 and ${MAX_SETS} sets.`);
      }
      const sets = exercise.sets.map((set) => {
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
      return { exerciseId: exercise.exerciseId, position, sets };
    });
    return { type, date, title, locationId: location.id, exercises, intervals: [] };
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

function readWorkout(database, row) {
  const exercises = database.prepare(`
    SELECT id, exercise_key, position
    FROM workout_exercises WHERE workout_id = ? ORDER BY position
  `).all(row.id).map((exercise) => ({
    id: exercise.id,
    exerciseId: exercise.exercise_key,
    name: EXERCISE_BY_ID.get(exercise.exercise_key)?.name ?? "Unknown exercise",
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
    exercises,
    intervals,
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
    SELECT w.id, w.type, w.date, w.title, w.location_id,
      l.name AS location_name, w.created_at, w.updated_at
    FROM workouts w
    LEFT JOIN locations l ON l.id = w.location_id AND l.user_id = w.user_id
    WHERE w.id = ? AND w.user_id = ?
  `).get(workoutId, userId);
  return row ? readWorkout(database, row) : null;
}

function listWorkouts(database, userId) {
  return database.prepare(`
    SELECT w.id, w.type, w.date, w.title, w.location_id,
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
    INSERT INTO workouts(id, user_id, location_id, type, date, title, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    workoutId, userId, workout.locationId, workout.type,
    workout.date, workout.title, timestamp, timestamp
  );
  const insertExercise = database.prepare(`
    INSERT INTO workout_exercises(id, workout_id, exercise_key, position)
    VALUES (?, ?, ?, ?)
  `);
  const insertSet = database.prepare(`
    INSERT INTO strength_sets(id, workout_exercise_id, set_number, weight_kg, reps, rest_seconds)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const exercise of workout.exercises) {
    const exerciseId = randomUUID();
    insertExercise.run(exerciseId, workoutId, exercise.exerciseId, exercise.position);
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
  const insertExercise = database.prepare(`
    INSERT INTO workout_exercises(id, workout_id, exercise_key, position)
    VALUES (?, ?, ?, ?)
  `);
  const insertSet = database.prepare(`
    INSERT INTO strength_sets(id, workout_exercise_id, set_number, weight_kg, reps, rest_seconds)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const exercise of workout.exercises) {
    const exerciseId = randomUUID();
    insertExercise.run(exerciseId, workoutId, exercise.exerciseId, exercise.position);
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
  const dbSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath));
  const walSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`));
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
  ].join("\n");
}

function sendMetrics(response, database, dbPath) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(metricsText(database, dbPath));
}

function checkLoginAttempts(attempts, key, now) {
  const entry = attempts.get(key);
  if (entry && now - entry.startedAt >= LOGIN_WINDOW_MS) {
    attempts.delete(key);
    return;
  }
  if (entry && entry.count >= LOGIN_ATTEMPT_LIMIT) {
    throw new HttpError(429, "Too many sign-in attempts. Try again later.");
  }
}

function updateLoginAttempts(attempts, key, now, succeeded) {
  const entry = attempts.get(key);
  if (succeeded) {
    attempts.delete(key);
  } else if (!entry || now - entry.startedAt >= LOGIN_WINDOW_MS) {
    attempts.set(key, { startedAt: now, count: 1 });
  } else {
    entry.count += 1;
  }
}

export function createApp({
  dbPath = defaultDatabasePath(),
  clock = () => new Date(),
  secureCookie = process.env.COOKIE_SECURE === "true" ||
    (process.env.COOKIE_SECURE !== "false" && process.env.NODE_ENV === "production")
} = {}) {
  const database = createDatabase(dbPath);
  const loginAttempts = new Map();
  database.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?")
    .run(clock().toISOString());

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, database, dbPath);
      }
      if (request.method === "GET" && pathname === "/api/setup") {
        const users = database.prepare("SELECT COUNT(*) AS count FROM users").get().count;
        return sendJson(response, 200, { accountSetupRequired: users === 0 });
      }
      if (request.method === "POST" && pathname === "/api/login") {
        const key = request.socket.remoteAddress ?? "unknown";
        const now = clock().getTime();
        checkLoginAttempts(loginAttempts, key, now);
        const payload = await readJson(request);
        const username = normalizeUsername(payload?.username);
        const password = typeof payload?.password === "string" &&
          payload.password.length <= 256 ? payload.password : "";
        const user = username
          ? database.prepare("SELECT id, username, password_hash FROM users WHERE username = ?").get(username)
          : null;
        const valid = await verifyPassword(password, user?.password_hash ?? DUMMY_PASSWORD_HASH);
        if (!user || !valid) {
          updateLoginAttempts(loginAttempts, key, now, false);
          throw new HttpError(401, "Username or password is incorrect.");
        }
        updateLoginAttempts(loginAttempts, key, now, true);
        const token = randomBytes(32).toString("base64url");
        const timestamp = clock();
        database.prepare(`
          INSERT INTO auth_sessions(token_hash, user_id, created_at, expires_at)
          VALUES (?, ?, ?, ?)
        `).run(
          hashSessionToken(token), user.id, timestamp.toISOString(),
          new Date(timestamp.getTime() + SESSION_MS).toISOString()
        );
        return sendJson(response, 200, {
          user: { id: user.id, username: user.username }
        }, { "Set-Cookie": sessionCookie(token, secureCookie) });
      }
      if (request.method === "POST" && pathname === "/api/logout") {
        const token = readCookies(request).get("workout_session");
        if (token) {
          database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
            .run(hashSessionToken(token));
        }
        return sendJson(response, 200, { loggedOut: true }, {
          "Set-Cookie": clearSessionCookie(secureCookie)
        });
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }

      const user = requireUser(database, request, clock);
      if (request.method === "GET" && pathname === "/api/me") {
        return sendJson(response, 200, {
          user: { id: user.id, username: user.username }
        });
      }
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
      if (request.method === "GET" && pathname === "/api/workouts") {
        return sendJson(response, 200, { workouts: listWorkouts(database, user.id) });
      }
      if (request.method === "POST" && pathname === "/api/workouts") {
        const workout = normalizeWorkout(database, user.id, await readJson(request));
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
        const result = database.prepare("DELETE FROM workouts WHERE id = ? AND user_id = ?")
          .run(workoutId, user.id);
        if (result.changes === 0) {
          throw new HttpError(404, "Workout not found.");
        }
        return sendNoContent(response);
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
  server.on("close", () => database.close());
  return server;
}
