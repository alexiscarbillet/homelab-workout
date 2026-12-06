# homelab-workout

Private, multi-user strength and running log with equipment profiles for home
and gym locations.

## Features

- Separate local accounts; each user's locations, equipment, and workouts are
  private to that account.
- Maintain location-specific equipment profiles. The exercise catalogue
  filters to exercises supported by the selected location; bodyweight
  exercises are always available.
- Log strength sessions with multiple exercises and independently entered
  weight, repetitions, and rest time for every set. An in-page rest timer can
  be started from each set.
- Log running intervals with distance in kilometres and moving/rest time in
  seconds. Session totals and average moving pace are calculated automatically.
- Edit and delete sessions and equipment locations. Locations used by saved
  workouts cannot be deleted until those sessions are edited.
- SQLite persistence, health check, aggregate Prometheus metrics, JSON error
  logs, non-root container, and API tests.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

Create a separate local account before signing in. Passwords must be 12-256
characters; account creation and password resets are local CLI operations,
not public signup routes.

```sh
WORKOUT_USER_PASSWORD='use-a-unique-secret-of-your-own' npm run user -- add alex
WORKOUT_USER_PASSWORD='use-a-different-secret-of-your-own' npm run user -- add spouse
npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/workout.sqlite`; set `PORT`, `HOST`, or `DB_PATH` to override the
server port, bind address, or database file location. In production, the
container sets `COOKIE_SECURE=true`, so the session cookie is only sent over
HTTPS.

Reset a password and revoke that user's active sessions with:

```sh
WORKOUT_USER_PASSWORD='new-unique-secret-of-your-own' npm run user -- password alex
```

For a container deployment, run the same account command inside the app
container so it uses the database mounted at `/data`:

```sh
WORKOUT_USER_PASSWORD='use-a-unique-secret-of-your-own' \
  docker exec -e WORKOUT_USER_PASSWORD "$CONTAINER" node scripts/manage-user.js add alex
```

Run the API tests with `npm test`.

## Exercise catalogue and logging

The initial catalogue includes bodyweight movements plus selected dumbbell and
barbell exercises. Supported equipment profile values are: `barbell`, `bench`,
`dumbbell`, `kettlebell`, `pull-up bar`, `resistance band`, `rowing machine`,
`squat rack`, and `treadmill`. Bodyweight is available at every location.
Equipment profile values are selected in the UI and may also be sent as an
array to the locations API.

Strength set weights use kilograms; leave weight blank for a bodyweight set.
Each set can have its own repetitions and rest seconds. Run interval summaries
sum the recorded distance, moving time, and rest time; pace is moving time
divided by distance.

## API and operations

- `GET /healthz` checks service/database health; `GET /metrics` exposes
  aggregate workout and location counts plus database availability, size, WAL
  size, and query duration. Metrics have no user or workout labels.
- `POST /api/login`, `POST /api/logout`, and `GET /api/me` manage local
  sessions. Workout APIs require authentication.
- `GET/POST /api/locations`, `PUT/DELETE /api/locations/:id` manage the
  signed-in user's locations and equipment.
- `GET /api/exercises?locationId=:id` lists exercises available with the
  selected location's equipment.
- `GET/POST /api/workouts`, `GET/PUT/DELETE /api/workouts/:id` list and manage
  that user's strength and running sessions.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the database under `/data`. Mount persistent storage at `/data`. Restrict
access at the trusted network/Ingress layer and enforce the homelab's mTLS
policy. Login failures are rate-limited per source IP in memory. Structured
error logs omit passwords, workout details, and user identifiers. SQLite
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
