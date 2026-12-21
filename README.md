# homelab-workout

Private, multi-user strength and running log with equipment profiles for home
and gym locations.

## Features

- One private log per person, signed in by their household client certificate
  (no passwords): each person's locations, equipment, and workouts are private
  to them, whatever their role.
- Maintain location-specific equipment profiles. The exercise catalogue
  filters to exercises supported by the selected location; bodyweight
  exercises are always available.
- Log strength sessions with multiple exercises and independently entered
  weight, repetitions, and rest time for every set. An in-page rest timer can
  be started from each set.
- A session is a Run (intervals, outside or at a location), a Program (a saved
  program, filled in to adjust before saving) or Custom (exercises and sets at
  a location).
- Cardio machines are logged with what their display shows, with or without
  sets: a stepper's time, steps and floors, a treadmill's distance, speed and
  incline, a rowing machine's metres and stroke rate, and for all three calories
  and average heart rate. Every value is optional; the fields of each machine
  are in `src/exercises.js` (`MACHINE_FIELDS`). Photos (of the display, for example) can be added to them: the
  page shrinks each to at most 2000 px JPEG without the camera's metadata and
  sends it once the workout is saved. Up to 12 photos a workout; they stay
  when the workout is edited and are deleted with it.
- "Add exercise" opens a search: type an exercise, a machine or equipment, or a
  muscle group ("curl", "stepper", "triceps"); Enter adds the first match.
- Log running intervals with distance in kilometres and moving/rest time in
  seconds. Session totals and average moving pace are calculated automatically.
- Programs: save a session you repeat (strength exercises with their sets, or
  run intervals) once, then "Mark done" on the days you do it: it is logged as
  a workout with those sets, at the location you pick. "Adjust and log" opens
  it in the form first, for a day that differed; it still counts as done for
  the program. Any workout form can also be kept with "Save as program".
- Exercises tab to discover the catalogue: search, filter by muscle group or
  equipment (or what a location allows), "not tried yet", and "Surprise me".
  A front and back body diagram shows the main and helping muscles of the
  chosen exercise; clicking a muscle filters the list.
- History shows the muscles worked in the last 7 days on the same diagram.
- Edit and delete sessions and equipment locations. Locations used by saved
  workouts cannot be deleted until those sessions are edited.
- SQLite persistence, health check, aggregate Prometheus metrics, JSON error
  logs, non-root container, and API tests.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

In the homelab, Traefik checks the household client certificate and passes its
name (CN) and role (OU) to the app; `src/identity.js` (the same file in every
homelab app) reads them only when `IDENTITY_REQUIRED=true`. A person's log is
created on their first visit. Locally, pretend to be someone instead:

```sh
DEV_IDENTITY=member:alice npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/workout.sqlite`; set `PORT`, `HOST`, or `DB_PATH` to override the
server port, bind address, or database file location. With `METRICS_PORT`
set, `/metrics` is served only on that port. Photos are kept as JPEG files in
`photos/` next to the database (`PHOTOS_DIR` to change it), up to
`MAX_PHOTO_BYTES` in all (700 MB by default).

Run the API tests with `npm test`.

## Exercise catalogue and logging

The catalogue covers bodyweight, dumbbell (with and without a bench), kettlebell,
barbell, pull-up bar, parallel bars, resistance band, rowing machine, stepper and
treadmill exercises
grouped by muscle group / category. Supported equipment profile values are:
`barbell`, `bench`, `dumbbell`, `kettlebell`, `parallel bars`, `pull-up bar`,
`resistance band`, `rowing machine`, `squat rack`, `stepper`, and `treadmill`. Bodyweight is available at
every location. Equipment profile values are selected in the UI and may also be
sent as an array to the locations API.

Strength set weights use kilograms; leave weight blank for a bodyweight set.
Each set can have its own repetitions and rest seconds. Run interval summaries
sum the recorded distance, moving time, and rest time; pace is moving time
divided by distance.

## Programs and the body diagram

A program keeps the same JSON as a workout, without a date (table `programs`,
column `definition`), and goes through the same validation. Its location is
optional: a strength program without one is checked only for existing
exercises, and logging it needs a location. Logging
(`POST /api/programs/:id/log` with `{"date", "locationId"}`) validates again
against that location's equipment today. Workouts logged from a program keep
its id (`workouts.program_id`) for "times done" and "last done"; deleting the
program keeps them as ordinary workouts.

The diagram (`public/body-map.js`) draws one shape per muscle group of
`MUSCLES` in `src/exercises.js`, front and back, built with `createElementNS`
(no inline markup, as the CSP requires). Each tab has its own address
(`/#programs`, `/#exercises`, `/#history`).

## API and operations

- `GET /healthz` checks service/database health; `GET /metrics` exposes
  aggregate workout and location counts plus database availability, size, WAL
  size, and query duration, the number and size of photos, plus
  `homelab_authz_denied_total`. Metrics have no
  user or workout labels.
- `GET /api/me` returns the person and role from the certificate. Workout APIs
  answer 401 without a personal certificate.
- `GET/POST /api/locations`, `PUT/DELETE /api/locations/:id` manage the
  signed-in user's locations and equipment.
- `GET /api/exercises?locationId=:id` lists exercises available with the
  selected location's equipment.
- `GET /api/exercises?all=true` returns the whole catalogue, the muscle
  groups, the equipment names, and how often and when that user last logged
  each exercise.
- `GET/POST /api/workouts`, `GET/PUT/DELETE /api/workouts/:id` list and manage
  that user's strength and running sessions. A new workout may name the
  `programId` it was adjusted from. A cardio machine exercise may have no sets
  and takes `metrics`, an object of that machine's fields (for a stepper
  `{ "minutes": 30, "steps": 2400, "floors": 60 }`); another key is refused.
- `POST /api/workouts/:id/photos?exerciseId=:exercise` adds a JPEG photo
  (`Content-Type: image/jpeg`, 4 MB at most); `GET /api/photos/:id` serves it
  to its owner only, and `DELETE /api/photos/:id` removes it.
- `GET/POST /api/programs`, `GET/PUT/DELETE /api/programs/:id` manage that
  user's programs; `POST /api/programs/:id/log` logs one as a workout.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the database and the photos under `/data`. Mount persistent storage at `/data`. Restrict
access at the trusted network/Ingress layer and enforce the homelab's mTLS
policy. Structured error logs omit workout details and user identifiers. SQLite
contents are not encrypted by the app; protect storage with host encryption and
encrypted backups.

The GitHub Actions workflow runs syntax checks and the test suite, then builds
the Docker image. Publishing that image to the private registry and verifying
its in-toto provenance are part of the remaining deployment work.

## Remaining

- Deploy through GitOps behind mTLS and verify secure-cookie behavior through
  the ingress.
- Publish the tested image to the private registry and add/verify its
  provenance attestation.
- Add the SQLite database to encrypted backups and complete a restore drill.
- Validate the interface and accessibility in supported desktop and mobile
  browsers before using real workout data.
- Grow the exercise catalogue based on household needs.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set,
which the `homelab-app` chart does (`tracing.enabled`, on by default). It then traces every
incoming request except `/healthz` and `/metrics` as a child of Traefik's span, and every outgoing
`fetch()`, and sends the spans to VictoriaTraces (OTLP/protobuf). Without the variable, for
example with `npm start` on a laptop, it does nothing. The OpenTelemetry packages are the only
runtime dependencies (`package-lock.json`); CI scans them and the image with Trivy. Details:
homelab-docs `docs/observability.md#traces`.
