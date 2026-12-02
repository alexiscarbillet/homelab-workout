import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { createDatabase, createLocalUser, resetLocalPassword } from "../src/database.js";

const PASSWORD = "correct horse battery staple";

async function startApp(t, users = []) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-workout-test-"));
  const dbPath = join(directory, "workout.sqlite");
  const database = createDatabase(dbPath);
  for (const username of users) {
    await createLocalUser(database, username, PASSWORD);
  }
  database.close();

  let currentTime = new Date("2026-01-01T12:00:00.000Z");
  const server = createApp({
    dbPath,
    clock: () => new Date(currentTime),
    secureCookie: false
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await rm(directory, { recursive: true, force: true });
  });
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    advanceTime(milliseconds) {
      currentTime = new Date(currentTime.getTime() + milliseconds);
    }
  };
}

async function request(baseUrl, path, options = {}, cookie = null) {
  const headers = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.headers ?? {})
  };
  if (cookie) {
    headers.Cookie = cookie;
  }
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : await response.text();
  return { response, body };
}

async function signIn(baseUrl, username) {
  const result = await request(baseUrl, "/api/login", {
    method: "POST",
    body: JSON.stringify({ username, password: PASSWORD })
  });
  assert.equal(result.response.status, 200);
  assert.match(result.response.headers.get("set-cookie"), /HttpOnly/);
  assert.match(result.response.headers.get("set-cookie"), /SameSite=Lax/);
  return result.response.headers.get("set-cookie").split(";")[0];
}

async function addLocation(baseUrl, cookie, name = "Home", equipment = []) {
  const result = await request(baseUrl, "/api/locations", {
    method: "POST",
    body: JSON.stringify({ name, equipment })
  }, cookie);
  assert.equal(result.response.status, 201);
  return result.body.location;
}

test("serves the app while keeping workout data private", async (t) => {
  const { baseUrl } = await startApp(t);
  const setup = await request(baseUrl, "/api/setup");
  const page = await request(baseUrl, "/");
  const locations = await request(baseUrl, "/api/locations");

  assert.deepEqual(setup.body, { accountSetupRequired: true });
  assert.equal(page.response.status, 200);
  assert.match(page.body, /Training log/);
  assert.equal(locations.response.status, 401);
});

test("filters exercises by each user's equipment and saves independent strength sets", async (t) => {
  const { baseUrl } = await startApp(t, ["alex", "spouse"]);
  const alexCookie = await signIn(baseUrl, "alex");
  const home = await addLocation(baseUrl, alexCookie, "Home", ["dumbbell", "bench"]);
  const available = await request(
    baseUrl,
    `/api/exercises?locationId=${encodeURIComponent(home.id)}`,
    {},
    alexCookie
  );
  const spouseCookie = await signIn(baseUrl, "spouse");
  const spouseLocations = await request(baseUrl, "/api/locations", {}, spouseCookie);
  const foreignExercises = await request(
    baseUrl,
    `/api/exercises?locationId=${encodeURIComponent(home.id)}`,
    {},
    spouseCookie
  );

  assert.ok(available.body.exercises.some((exercise) => exercise.id === "dumbbell-row"));
  assert.ok(available.body.exercises.some((exercise) => exercise.id === "push-up"));
  assert.ok(!available.body.exercises.some((exercise) => exercise.id === "barbell-squat"));
  assert.deepEqual(spouseLocations.body.locations, []);
  assert.equal(foreignExercises.response.status, 404);

  const created = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "strength",
      date: "2026-01-03",
      locationId: home.id,
      title: "Pull day",
      exercises: [{
        exerciseId: "dumbbell-row",
        sets: [
          { weightKg: 12, reps: 12, restSeconds: 45 },
          { weightKg: 16, reps: 10, restSeconds: 60 },
          { weightKg: 20, reps: 8, restSeconds: 90 }
        ]
      }]
    })
  }, alexCookie);
  const spouseWorkouts = await request(baseUrl, "/api/workouts", {}, spouseCookie);

  assert.equal(created.response.status, 201);
  assert.deepEqual(
    created.body.workout.exercises[0].sets.map((set) => [set.weightKg, set.reps, set.restSeconds]),
    [[12, 12, 45], [16, 10, 60], [20, 8, 90]]
  );
  assert.deepEqual(spouseWorkouts.body.workouts, []);
  const privateWorkout = await request(
    baseUrl,
    `/api/workouts/${created.body.workout.id}`,
    {},
    spouseCookie
  );
  assert.equal(privateWorkout.response.status, 404);
});

test("rejects unavailable strength exercises and calculates run interval totals", async (t) => {
  const { baseUrl } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  const home = await addLocation(baseUrl, cookie, "Home", ["dumbbell"]);
  const unavailable = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "strength",
      date: "2026-01-03",
      locationId: home.id,
      exercises: [{ exerciseId: "barbell-squat", sets: [{ reps: 5 }] }]
    })
  }, cookie);
  const invalidDate = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "run",
      date: "2026-02-30",
      intervals: [{ distanceKm: 1, activeSeconds: 300, restSeconds: 30 }]
    })
  }, cookie);
  const invalidLocationType = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "run",
      date: "2026-01-03",
      locationId: 42,
      intervals: [{ distanceKm: 1, activeSeconds: 300, restSeconds: 30 }]
    })
  }, cookie);
  const run = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "run",
      date: "2026-01-03",
      title: "Intervals",
      intervals: [
        { distanceKm: 3, activeSeconds: 1200, restSeconds: 300 },
        { distanceKm: 2, activeSeconds: 700, restSeconds: 120 }
      ]
    })
  }, cookie);

  assert.equal(unavailable.response.status, 400);
  assert.equal(invalidDate.response.status, 400);
  assert.equal(invalidLocationType.response.status, 400);
  assert.equal(run.response.status, 201);
  assert.deepEqual(run.body.workout.totals, {
    distanceKm: 5,
    activeSeconds: 1900,
    restSeconds: 420,
    paceSecondsPerKm: 380
  });
});

test("updates equipment and workout data, protects used locations from deletion", async (t) => {
  const { baseUrl } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  const home = await addLocation(baseUrl, cookie, "Home", ["dumbbell"]);
  const updatedLocation = await request(baseUrl, `/api/locations/${home.id}`, {
    method: "PUT",
    body: JSON.stringify({ name: "Garage gym", equipment: ["barbell", "squat rack"] })
  }, cookie);
  const workout = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "strength",
      date: "2026-01-03",
      locationId: home.id,
      exercises: [{ exerciseId: "barbell-squat", sets: [{ weightKg: 50, reps: 5, restSeconds: 120 }] }]
    })
  }, cookie);
  const deleteUsedLocation = await request(
    baseUrl,
    `/api/locations/${home.id}`,
    { method: "DELETE" },
    cookie
  );
  const updatedWorkout = await request(baseUrl, `/api/workouts/${workout.body.workout.id}`, {
    method: "PUT",
    body: JSON.stringify({
      type: "strength",
      date: "2026-01-04",
      locationId: home.id,
      title: "Squats",
      exercises: [{ exerciseId: "barbell-squat", sets: [{ weightKg: 55, reps: 5, restSeconds: 150 }] }]
    })
  }, cookie);

  assert.equal(updatedLocation.response.status, 200);
  assert.equal(updatedLocation.body.location.name, "Garage gym");
  assert.deepEqual(updatedLocation.body.location.equipment, ["barbell", "squat rack"]);
  assert.equal(workout.response.status, 201);
  assert.equal(deleteUsedLocation.response.status, 409);
  assert.equal(updatedWorkout.response.status, 200);
  assert.equal(updatedWorkout.body.workout.date, "2026-01-04");
  assert.equal(updatedWorkout.body.workout.exercises[0].sets[0].weightKg, 55);
});

test("password reset revokes sessions and operational endpoints expose aggregate data only", async (t) => {
  const { baseUrl, dbPath } = await startApp(t, ["alex"]);
  const cookie = await signIn(baseUrl, "alex");
  const database = createDatabase(dbPath);
  await resetLocalPassword(database, "alex", "a-new-and-unique-secret");
  database.close();

  const oldSession = await request(baseUrl, "/api/me", {}, cookie);
  const health = await request(baseUrl, "/healthz");
  const metrics = await request(baseUrl, "/metrics");
  const newPassword = await request(baseUrl, "/api/login", {
    method: "POST",
    body: JSON.stringify({ username: "alex", password: "a-new-and-unique-secret" })
  });

  assert.equal(oldSession.response.status, 401);
  assert.deepEqual(health.body, { status: "ok" });
  assert.match(metrics.body, /homelab_workout_db_up 1/);
  assert.doesNotMatch(metrics.body, /alex|spouse/);
  assert.equal(newPassword.response.status, 200);
});
