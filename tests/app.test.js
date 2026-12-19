import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { EXERCISES, exercisesForEquipment } from "../src/exercises.js";
import { identityFromRequest, resetAuthzMetrics } from "../src/identity.js";

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role = "member") => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });

// fetch keeps connections alive; drop them so close() returns (and the database closes) at once.
function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => closeServer(server));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true" }) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-workout-test-"));
  const dbPath = join(directory, "workout.sqlite");
  const server = createApp({ dbPath, env, clock: () => new Date("2026-01-01T12:00:00.000Z") });
  // One hook, in order: hooks run in registration order, and Windows cannot delete an open database.
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function request(baseUrl, path, options = {}, identity = {}) {
  const headers = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...identity,
    ...(options.headers ?? {})
  };
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : await response.text();
  return { response, body };
}

async function addLocation(baseUrl, identity, name = "Home", equipment = []) {
  const result = await request(baseUrl, "/api/locations", {
    method: "POST",
    body: JSON.stringify({ name, equipment })
  }, identity);
  assert.equal(result.response.status, 201);
  return result.body.location;
}

test("identity: parses Traefik's header, rejects devices and look-alikes", () => {
  const env = { IDENTITY_REQUIRED: "true" };
  const req = (value) => ({ headers: value === undefined ? {} : { "x-forwarded-tls-client-cert-info": value } });
  assert.deepEqual(identityFromRequest(req(cert("admin", "alice")), env), { role: "admin", user: "alice" });
  assert.equal(identityFromRequest(req(encodeURIComponent('Subject="CN=device1"')), env), null);
  assert.equal(identityFromRequest(req(cert("root", "alice")), env), null);
  assert.equal(identityFromRequest(req(undefined), { ...env, DEV_IDENTITY: "admin:alice" }), null);
  assert.deepEqual(identityFromRequest(req(undefined), { DEV_IDENTITY: "member:bob" }),
    { role: "member", user: "bob" });
});

test("serves the page to anyone but keeps workout APIs to personal certificates", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const page = await request(baseUrl, "/");
  const locations = await request(baseUrl, "/api/locations");
  const device = await request(baseUrl, "/api/me", {}, {
    "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"')
  });
  const me = await request(baseUrl, "/api/me", {}, as("alice", "admin"));
  const metrics = await request(baseUrl, "/metrics");

  assert.equal(page.response.status, 200);
  assert.match(page.body, /Training log/);
  assert.equal(locations.response.status, 401);
  assert.match(locations.body.error, /certificate/);
  assert.equal(device.response.status, 401);
  assert.equal(me.response.status, 200);
  assert.equal(me.body.user.username, "alice");
  assert.equal(me.body.user.role, "admin");
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="unauthenticated",action="workout\.api",user="",role=""\} 1/);
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="unauthenticated",action="me\.read",user="",role=""\} 1/);
});

test("password sign-in is gone", async (t) => {
  const { baseUrl } = await startApp(t);
  for (const [method, path] of [["GET", "/api/setup"], ["POST", "/api/login"], ["POST", "/api/logout"]]) {
    const result = await request(baseUrl, path, { method }, as("alice"));
    assert.equal(result.response.status, 404, `${method} ${path}`);
  }
  const unknown = await request(baseUrl, "/nothing-here");
  assert.equal(unknown.response.status, 404);
});

test("filters exercises by each person's equipment and saves independent strength sets", async (t) => {
  const { baseUrl } = await startApp(t);
  const alice = as("alice");
  const bob = as("bob");
  const home = await addLocation(baseUrl, alice, "Home", ["dumbbell", "bench"]);
  const available = await request(
    baseUrl,
    `/api/exercises?locationId=${encodeURIComponent(home.id)}`,
    {},
    alice
  );
  const bobLocations = await request(baseUrl, "/api/locations", {}, bob);
  const foreignExercises = await request(
    baseUrl,
    `/api/exercises?locationId=${encodeURIComponent(home.id)}`,
    {},
    bob
  );

  assert.ok(available.body.exercises.some((exercise) => exercise.id === "dumbbell-row"));
  assert.ok(available.body.exercises.some((exercise) => exercise.id === "push-up"));
  assert.ok(!available.body.exercises.some((exercise) => exercise.id === "barbell-squat"));
  assert.deepEqual(bobLocations.body.locations, []);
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
  }, alice);
  const bobWorkouts = await request(baseUrl, "/api/workouts", {}, bob);

  assert.equal(created.response.status, 201);
  assert.deepEqual(
    created.body.workout.exercises[0].sets.map((set) => [set.weightKg, set.reps, set.restSeconds]),
    [[12, 12, 45], [16, 10, 60], [20, 8, 90]]
  );
  assert.deepEqual(bobWorkouts.body.workouts, []);
  const privateWorkout = await request(
    baseUrl,
    `/api/workouts/${created.body.workout.id}`,
    {},
    bob
  );
  assert.equal(privateWorkout.response.status, 404);
});

test("isolates workouts, even from an admin certificate", async (t) => {
  const { baseUrl } = await startApp(t);
  const run = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "run",
      date: "2026-01-03",
      intervals: [{ distanceKm: 1, activeSeconds: 300, restSeconds: 30 }]
    })
  }, as("bob"));
  const admin = as("alice", "admin");
  const list = await request(baseUrl, "/api/workouts", {}, admin);
  const read = await request(baseUrl, `/api/workouts/${run.body.workout.id}`, {}, admin);
  const remove = await request(baseUrl, `/api/workouts/${run.body.workout.id}`, { method: "DELETE" }, admin);
  const stillThere = await request(baseUrl, "/api/workouts", {}, as("bob"));

  assert.equal(run.response.status, 201);
  assert.deepEqual(list.body.workouts, []);
  assert.equal(read.response.status, 404);
  assert.equal(remove.response.status, 404);
  assert.equal(stillThere.body.workouts.length, 1);
});

test("rejects unavailable strength exercises and calculates run interval totals", async (t) => {
  const { baseUrl } = await startApp(t);
  const alice = as("alice");
  const home = await addLocation(baseUrl, alice, "Home", ["dumbbell"]);
  const unavailable = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "strength",
      date: "2026-01-03",
      locationId: home.id,
      exercises: [{ exerciseId: "barbell-squat", sets: [{ reps: 5 }] }]
    })
  }, alice);
  const invalidDate = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "run",
      date: "2026-02-30",
      intervals: [{ distanceKm: 1, activeSeconds: 300, restSeconds: 30 }]
    })
  }, alice);
  const invalidLocationType = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "run",
      date: "2026-01-03",
      locationId: 42,
      intervals: [{ distanceKm: 1, activeSeconds: 300, restSeconds: 30 }]
    })
  }, alice);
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
  }, alice);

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
  const { baseUrl } = await startApp(t);
  const alice = as("alice");
  const home = await addLocation(baseUrl, alice, "Home", ["dumbbell"]);
  const updatedLocation = await request(baseUrl, `/api/locations/${home.id}`, {
    method: "PUT",
    body: JSON.stringify({ name: "Garage gym", equipment: ["barbell", "squat rack"] })
  }, alice);
  const workout = await request(baseUrl, "/api/workouts", {
    method: "POST",
    body: JSON.stringify({
      type: "strength",
      date: "2026-01-03",
      locationId: home.id,
      exercises: [{ exerciseId: "barbell-squat", sets: [{ weightKg: 50, reps: 5, restSeconds: 120 }] }]
    })
  }, alice);
  const deleteUsedLocation = await request(
    baseUrl,
    `/api/locations/${home.id}`,
    { method: "DELETE" },
    alice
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
  }, alice);

  assert.equal(updatedLocation.response.status, 200);
  assert.equal(updatedLocation.body.location.name, "Garage gym");
  assert.deepEqual(updatedLocation.body.location.equipment, ["barbell", "squat rack"]);
  assert.equal(workout.response.status, 201);
  assert.equal(deleteUsedLocation.response.status, 409);
  assert.equal(updatedWorkout.response.status, 200);
  assert.equal(updatedWorkout.body.workout.date, "2026-01-04");
  assert.equal(updatedWorkout.body.workout.exercises[0].sets[0].weightKg, 55);
});

test("exposes health and aggregate metrics without user labels", async (t) => {
  const { baseUrl } = await startApp(t);
  await addLocation(baseUrl, as("alice"), "Home", ["dumbbell"]);
  const health = await request(baseUrl, "/healthz");
  const metrics = await request(baseUrl, "/metrics");

  assert.deepEqual(health.body, { status: "ok" });
  assert.match(metrics.body, /homelab_workout_db_up 1/);
  assert.match(metrics.body, /homelab_workout_locations_total 1/);
  assert.doesNotMatch(metrics.body, /alice|bob/);
});

test("with METRICS_PORT, /metrics is only on the metrics server", async (t) => {
  const { server, baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  const metricsUrl = await listen(createMetricsServer(server), t);
  const onApp = await request(baseUrl, "/metrics");
  const onMetrics = await request(metricsUrl, "/metrics");
  const otherPath = await request(metricsUrl, "/api/me", {}, as("alice"));

  assert.equal(onApp.response.status, 404);
  assert.equal(onMetrics.response.status, 200);
  assert.match(onMetrics.body, /homelab_workout_db_up 1/);
  assert.equal(otherPath.response.status, 404);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { baseUrl: base } = await startApp(t);
  const page = await (await fetch(`${base}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});

test("exercise catalogue has unique IDs, valid equipment and preserves existing entries", () => {
  const allowed = new Set([
    "bodyweight", "barbell", "bench", "dumbbell", "kettlebell",
    "pull-up bar", "resistance band", "rowing machine", "squat rack", "treadmill"
  ]);
  const ids = new Set();
  for (const exercise of EXERCISES) {
    assert.match(exercise.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, exercise.id);
    assert.equal(ids.has(exercise.id), false, `duplicate exercise id: ${exercise.id}`);
    ids.add(exercise.id);
    assert.ok(exercise.name.trim().length > 0, exercise.id);
    assert.ok(exercise.category.trim().length > 0, exercise.id);
    assert.ok(Array.isArray(exercise.equipment) && exercise.equipment.length > 0, exercise.id);
    for (const eq of exercise.equipment) {
      assert.ok(allowed.has(eq), `unsupported equipment ${eq} on ${exercise.id}`);
    }
  }

  for (const originalId of [
    "push-up", "plank", "bodyweight-squat", "pull-up", "goblet-squat",
    "dumbbell-row", "dumbbell-bench-press", "dumbbell-overhead-press",
    "barbell-squat", "barbell-deadlift", "barbell-bench-press", "barbell-overhead-press"
  ]) {
    assert.ok(ids.has(originalId), `missing original exercise id: ${originalId}`);
  }

  const dumbbellOnly = new Set(exercisesForEquipment(["dumbbell"]).map((e) => e.id));
  assert.ok(dumbbellOnly.has("dumbbell-bicep-curl"));
  assert.ok(dumbbellOnly.has("dumbbell-floor-press"));
  assert.ok(dumbbellOnly.has("dumbbell-bent-over-row"));
  assert.ok(!dumbbellOnly.has("dumbbell-bench-press"));
  assert.ok(exercisesForEquipment(["kettlebell"]).some((e) => e.id === "kettlebell-swing"));
  assert.ok(exercisesForEquipment(["resistance band"]).some((e) => e.id === "band-pull-apart"));
});
