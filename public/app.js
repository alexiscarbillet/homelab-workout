const loginPanel = document.querySelector("#login-panel");
const loginForm = document.querySelector("#login-form");
const loginError = document.querySelector("#login-error");
const setupHelp = document.querySelector("#setup-help");
const appShell = document.querySelector("#app-shell");
const userTools = document.querySelector("#user-tools");
const userName = document.querySelector("#user-name");
const workoutForm = document.querySelector("#workout-form");
const workoutType = document.querySelector("#workout-type");
const workoutDate = document.querySelector("#workout-date");
const workoutTitle = document.querySelector("#workout-title");
const workoutLocation = document.querySelector("#workout-location");
const strengthSection = document.querySelector("#strength-section");
const runSection = document.querySelector("#run-section");
const exerciseList = document.querySelector("#exercise-list");
const intervalList = document.querySelector("#interval-list");
const workoutError = document.querySelector("#workout-error");
const locationForm = document.querySelector("#location-form");
const locationError = document.querySelector("#location-error");
const appError = document.querySelector("#app-error");

const equipmentOptions = [
  "barbell", "bench", "dumbbell", "kettlebell", "pull-up bar",
  "resistance band", "rowing machine", "squat rack", "treadmill"
];

let user = null;
let locations = [];
let workouts = [];
let availableExercises = [];
let editingWorkoutId = null;
let activeView = "train";
let timerDeadline = 0;
let timerInterval = null;

function makeElement(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text) {
    node.textContent = text;
  }
  return node;
}

function makeButton(label, className, handler) {
  const button = makeElement("button", className, label);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers
    }
  });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : null;
  if (!response.ok) {
    const error = new Error(body?.error ?? `Request failed (${response.status}).`);
    error.status = response.status;
    if (response.status === 401 && user && path !== "/api/login") {
      showLogin(false);
      loginError.textContent = "Your session expired. Please sign in again.";
    }
    throw error;
  }
  return body;
}

function localDateValue() {
  const date = new Date();
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 10);
}

function formatDuration(seconds) {
  const safeSeconds = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remaining = safeSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`;
}

function showLogin(showSetup) {
  user = null;
  locations = [];
  workouts = [];
  availableExercises = [];
  editingWorkoutId = null;
  stopTimer();
  appShell.hidden = true;
  userTools.hidden = true;
  userName.textContent = "";
  loginPanel.hidden = false;
  setupHelp.hidden = !showSetup;
  loginError.textContent = "";
}

function selectView(view) {
  activeView = view;
  document.querySelectorAll(".tab-button[data-view]").forEach((button) => {
    const selected = button.dataset.view === view;
    button.setAttribute("aria-pressed", String(selected));
  });
  document.querySelector("#train-view").hidden = view !== "train";
  document.querySelector("#history-view").hidden = view !== "history";
  document.querySelector("#locations-view").hidden = view !== "locations";
  appError.textContent = "";
}

function renderLocationSelect(selectedId = workoutLocation.value) {
  workoutLocation.replaceChildren();
  const empty = makeElement("option", "", "Choose a saved location");
  empty.value = "";
  workoutLocation.append(empty);
  for (const location of locations) {
    const option = makeElement("option", "", location.name);
    option.value = location.id;
    workoutLocation.append(option);
  }
  if (selectedId && locations.some((location) => location.id === selectedId)) {
    workoutLocation.value = selectedId;
  } else if (workoutType.value === "strength" && locations.length > 0) {
    workoutLocation.value = locations[0].id;
  }
  renderNoLocationHint();
}

// A strength session needs a saved location; say so instead of leaving a bare required field.
function renderNoLocationHint() {
  document.querySelector("#no-location-hint").hidden = !(workoutType.value === "strength" && locations.length === 0);
}

function selectedEquipment() {
  return [...document.querySelectorAll("#equipment-options input:checked")]
    .map((input) => input.value);
}

function renderEquipmentOptions(selected = []) {
  const container = document.querySelector("#equipment-options");
  container.replaceChildren();
  for (const name of equipmentOptions) {
    const label = makeElement("label", "equipment-option");
    const input = makeElement("input");
    input.type = "checkbox";
    input.value = name;
    input.checked = selected.includes(name);
    label.append(input, makeElement("span", "", name));
    container.append(label);
  }
}

function setRowsForCard(card) {
  return [...card.querySelectorAll(".set-row")].map((row) => ({
    weightKg: row.querySelector("[data-set-weight]").value,
    reps: row.querySelector("[data-set-reps]").value,
    restSeconds: row.querySelector("[data-set-rest]").value
  }));
}

function collectExercises() {
  return [...exerciseList.querySelectorAll(".exercise-card")].map((card) => ({
    exerciseId: card.querySelector("[data-exercise-select]").value,
    sets: setRowsForCard(card)
  }));
}

function makeSetRow(index, values = {}) {
  const row = makeElement("div", "set-row");
  row.append(makeElement("span", "set-index", `Set ${index + 1}`));

  const fields = [
    { key: "weight", label: "Weight (kg)", value: values.weightKg ?? "", placeholder: "Bodyweight" },
    { key: "reps", label: "Reps", value: values.reps ?? 8, placeholder: "8" },
    { key: "rest", label: "Rest (sec)", value: values.restSeconds ?? 90, placeholder: "90" }
  ];
  for (const field of fields) {
    const wrap = makeElement("label", "field-wrap");
    wrap.append(makeElement("span", "", field.label));
    const input = makeElement("input");
    input.type = field.key === "weight" ? "number" : "number";
    input.min = field.key === "weight" ? "0" : field.key === "reps" ? "1" : "0";
    input.step = field.key === "weight" ? "0.25" : "1";
    input.placeholder = field.placeholder;
    input.value = field.value;
    input.setAttribute("aria-label", `Set ${index + 1} ${field.label.toLowerCase()}`);
    input.dataset[`set${field.key[0].toUpperCase()}${field.key.slice(1)}`] = "";
    wrap.append(input);
    row.append(wrap);
  }

  const restInput = row.querySelector("[data-set-rest]");
  const timerButton = makeButton("Start rest", "button button-quiet timer-button", () => {
    startTimer(Number(restInput.value));
  });
  timerButton.setAttribute("aria-label", `Start ${index + 1} set rest timer`);
  row.append(timerButton);
  const remove = makeButton("×", "remove-button", () => {
    row.remove();
    renumberSets(row.parentElement);
  });
  remove.setAttribute("aria-label", `Remove set ${index + 1}`);
  row.append(remove);
  return row;
}

function renumberSets(container) {
  [...container.querySelectorAll(".set-row")].forEach((row, index) => {
    row.querySelector(".set-index").textContent = `Set ${index + 1}`;
    for (const input of row.querySelectorAll("input")) {
      const field = input.dataset.setWeight !== undefined ? "weight"
        : input.dataset.setReps !== undefined ? "reps" : "rest";
      const label = field === "weight" ? "weight (kg)" : field === "reps" ? "reps" : "rest (sec)";
      input.setAttribute("aria-label", `Set ${index + 1} ${label}`);
    }
    row.querySelector(".timer-button").setAttribute("aria-label", `Start ${index + 1} set rest timer`);
    row.querySelector(".remove-button").setAttribute("aria-label", `Remove set ${index + 1}`);
  });
}

function renumberExercises() {
  [...exerciseList.querySelectorAll(".exercise-card")].forEach((card, index) => {
    card.querySelector(".exercise-index").textContent = `Exercise ${index + 1}`;
    card.querySelector("[data-exercise-select]")
      .setAttribute("aria-label", `Exercise ${index + 1}`);
  });
}

function makeExerciseCard(exerciseId = "", sets = [{ reps: 8, restSeconds: 90 }]) {
  const card = makeElement("article", "exercise-card");
  const heading = makeElement("div", "card-heading");
  heading.append(makeElement("span", "exercise-index", `Exercise ${exerciseList.children.length + 1}`));
  const label = makeElement("label");
  label.append(makeElement("span", "sr-only", "Exercise"));
  const select = makeElement("select");
  select.dataset.exerciseSelect = "";
  select.setAttribute("aria-label", `Exercise ${exerciseList.children.length + 1}`);
  const placeholder = makeElement("option", "", "Choose exercise");
  placeholder.value = "";
  select.append(placeholder);
  if (exerciseId && !availableExercises.some((exercise) => exercise.id === exerciseId)) {
    const missing = makeElement("option", "", "No longer available at this location");
    missing.value = exerciseId;
    missing.selected = true;
    select.append(missing);
  }
  for (const exercise of availableExercises) {
    const option = makeElement("option", "", `${exercise.name} · ${exercise.category}`);
    option.value = exercise.id;
    select.append(option);
  }
  if (exerciseId) {
    select.value = exerciseId;
  }
  label.append(select);
  heading.append(label);
  heading.append(makeButton("Add set", "button button-secondary", () => {
    const setList = card.querySelector(".set-list");
    const previous = setRowsForCard(card).at(-1) ?? {};
    setList.append(makeSetRow(setList.children.length, previous));
  }));
  heading.append(makeButton("Remove", "text-button text-button-danger", () => {
    card.remove();
    renumberExercises();
  }));
  const setList = makeElement("div", "set-list");
  for (const [index, set] of sets.entries()) {
    setList.append(makeSetRow(index, set));
  }
  card.append(heading, setList);
  return card;
}

function renderExerciseList(items) {
  exerciseList.replaceChildren();
  for (const item of items) {
    exerciseList.append(makeExerciseCard(item.exerciseId, item.sets));
  }
  renumberExercises();
  document.querySelector("#no-exercises").hidden = availableExercises.length > 0;
  document.querySelector("#add-exercise").disabled = availableExercises.length === 0;
}

async function loadExercises(preserve = true) {
  const current = preserve ? collectExercises() : [];
  const locationId = workoutLocation.value;
  const query = locationId ? `?locationId=${encodeURIComponent(locationId)}` : "";
  const response = await request(`/api/exercises${query}`);
  availableExercises = response.exercises;
  renderExerciseList(current);
}

function renumberIntervals() {
  [...intervalList.querySelectorAll(".interval-row")].forEach((row, index) => {
    row.querySelector(".interval-index").textContent = `Interval ${index + 1}`;
    for (const input of row.querySelectorAll("input")) {
      input.setAttribute("aria-label", `Interval ${index + 1} ${input.dataset.interval.replace(/([A-Z])/g, " $1").toLowerCase()}`);
    }
    row.querySelector(".remove-button").setAttribute("aria-label", `Remove interval ${index + 1}`);
  });
}

function makeIntervalRow(values = {}, index = intervalList.children.length) {
  const row = makeElement("div", "interval-row");
  row.append(makeElement("span", "interval-index", `Interval ${index + 1}`));
  const fields = [
    { key: "distanceKm", label: "Distance (km)", value: values.distanceKm ?? 1, min: "0.01", step: "0.01" },
    { key: "activeSeconds", label: "Moving time (sec)", value: values.activeSeconds ?? 600, min: "1", step: "1" },
    { key: "restSeconds", label: "Rest (sec)", value: values.restSeconds ?? 0, min: "0", step: "1" }
  ];
  for (const field of fields) {
    const wrap = makeElement("label", "field-wrap");
    wrap.append(makeElement("span", "", field.label));
    const input = makeElement("input");
    input.type = "number";
    input.min = field.min;
    input.step = field.step;
    input.value = field.value;
    input.dataset.interval = field.key;
    input.setAttribute("aria-label", `Interval ${index + 1} ${field.label.toLowerCase()}`);
    input.addEventListener("input", updateRunSummary);
    wrap.append(input);
    row.append(wrap);
  }
  const remove = makeButton("×", "remove-button", () => {
    row.remove();
    renumberIntervals();
    updateRunSummary();
  });
  remove.setAttribute("aria-label", `Remove interval ${index + 1}`);
  row.append(remove);
  return row;
}

function collectIntervals() {
  return [...intervalList.querySelectorAll(".interval-row")].map((row) => ({
    distanceKm: row.querySelector('[data-interval="distanceKm"]').value,
    activeSeconds: row.querySelector('[data-interval="activeSeconds"]').value,
    restSeconds: row.querySelector('[data-interval="restSeconds"]').value
  }));
}

function updateRunSummary() {
  const intervals = collectIntervals();
  const distance = intervals.reduce((total, item) => total + (Number(item.distanceKm) || 0), 0);
  const active = intervals.reduce((total, item) => total + (Number(item.activeSeconds) || 0), 0);
  const rest = intervals.reduce((total, item) => total + (Number(item.restSeconds) || 0), 0);
  const pace = distance > 0 ? formatDuration(Math.round(active / distance)) : "--:--";
  document.querySelector("#run-summary").textContent = intervals.length
    ? `${distance.toFixed(2)} km · ${formatDuration(active)} moving · ${formatDuration(rest)} resting · ${pace} min/km`
    : "";
}

function renderWorkoutType() {
  const isStrength = workoutType.value === "strength";
  strengthSection.hidden = !isStrength;
  runSection.hidden = isStrength;
  document.querySelector("#location-field").hidden = false;
  workoutLocation.required = isStrength;
  renderNoLocationHint();
}

function resetWorkoutForm() {
  editingWorkoutId = null;
  document.querySelector("#form-heading").textContent = "What did you work on?";
  document.querySelector("#save-workout").textContent = "Save workout";
  document.querySelector("#cancel-edit").hidden = true;
  workoutForm.reset();
  workoutType.value = "strength";
  workoutDate.value = localDateValue();
  workoutTitle.value = "";
  workoutError.textContent = "";
  renderLocationSelect("");
  renderWorkoutType();
  intervalList.replaceChildren();
  intervalList.append(makeIntervalRow());
  updateRunSummary();
  loadExercises(false).catch((error) => {
    workoutError.textContent = error.message;
  });
}

function renderLocationList() {
  const container = document.querySelector("#location-list");
  container.replaceChildren();
  for (const location of locations) {
    const card = makeElement("article", "location-card");
    const heading = makeElement("div", "card-heading");
    const title = makeElement("div");
    title.append(
      makeElement("h3", "", location.name),
      makeElement("p", "card-meta", `${location.equipment.length} equipment items`)
    );
    heading.append(title);
    const chips = makeElement("div", "equipment-chips");
    for (const name of ["bodyweight", ...location.equipment]) {
      chips.append(makeElement("span", "equipment-chip", name));
    }
    const actions = makeElement("div", "card-actions");
    actions.append(
      makeButton("Edit", "text-button", () => editLocation(location)),
      makeButton("Delete", "text-button text-button-danger", async () => {
        if (!window.confirm(`Delete "${location.name}"? Locations used by saved workouts cannot be removed.`)) {
          return;
        }
        try {
          await request(`/api/locations/${encodeURIComponent(location.id)}`, { method: "DELETE" });
          await loadData();
        } catch (error) {
          appError.textContent = error.message;
        }
      })
    );
    card.append(heading, chips, actions);
    container.append(card);
  }
}

function renderWorkoutCard(workout) {
  const card = makeElement("article", "workout-card");
  const heading = makeElement("div", "card-heading");
  const title = makeElement("div");
  const date = new Date(`${workout.date}T12:00:00`);
  const dateLabel = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium"
  }).format(date);
  title.append(
    makeElement("h3", "", workout.title),
    makeElement("p", "card-meta", `${dateLabel} · ${workout.type === "strength" ? "Strength" : "Run"}${workout.location ? ` · ${workout.location.name}` : ""}`)
  );
  heading.append(title);
  let detail;
  if (workout.type === "strength") {
    const sets = workout.exercises.reduce((total, exercise) => total + exercise.sets.length, 0);
    detail = workout.exercises.map((exercise) => {
      const values = exercise.sets.map((set) =>
        `${set.weightKg === null ? "Bodyweight" : `${set.weightKg} kg`} × ${set.reps}`
      ).join(", ");
      return `${exercise.name}: ${values}`;
    }).join(" · ");
    detail = `${workout.exercises.length} exercises · ${sets} sets${detail ? ` — ${detail}` : ""}`;
  } else {
    detail = `${workout.totals.distanceKm.toFixed(2)} km · ${formatDuration(workout.totals.activeSeconds)} moving · ${formatDuration(workout.totals.restSeconds)} resting · ${formatDuration(workout.totals.paceSecondsPerKm)} min/km`;
  }
  const actions = makeElement("div", "card-actions");
  actions.append(
    makeButton("Edit", "text-button", () => editWorkout(workout)),
    makeButton("Delete", "text-button text-button-danger", async () => {
      if (!window.confirm(`Delete "${workout.title}"? This cannot be undone.`)) {
        return;
      }
      try {
        await request(`/api/workouts/${encodeURIComponent(workout.id)}`, { method: "DELETE" });
        await loadData();
      } catch (error) {
        document.querySelector("#history-error").textContent = error.message;
      }
    })
  );
  card.append(heading, makeElement("p", "workout-detail", detail), actions);
  return card;
}

function renderWorkoutList() {
  const container = document.querySelector("#workout-list");
  container.replaceChildren(...workouts.map(renderWorkoutCard));
  document.querySelector("#workout-count").textContent =
    `${workouts.length} ${workouts.length === 1 ? "session" : "sessions"}`;
  document.querySelector("#history-empty").hidden = workouts.length > 0;
}

async function loadData() {
  const [locationResponse, workoutResponse] = await Promise.all([
    request("/api/locations"),
    request("/api/workouts")
  ]);
  locations = locationResponse.locations;
  workouts = workoutResponse.workouts;
  renderLocationSelect();
  renderLocationList();
  renderWorkoutList();
  await loadExercises(true);
}

function startTimer(seconds) {
  if (!Number.isInteger(seconds) || seconds < 1) {
    workoutError.textContent = "Enter a rest time of at least one second to start the timer.";
    return;
  }
  workoutError.textContent = "";
  timerDeadline = Date.now() + seconds * 1000;
  document.querySelector("#rest-dock").hidden = false;
  if (timerInterval) {
    clearInterval(timerInterval);
  }
  updateTimer();
  timerInterval = setInterval(updateTimer, 250);
}

function updateTimer() {
  const remaining = Math.ceil((timerDeadline - Date.now()) / 1000);
  if (remaining <= 0) {
    stopTimer();
    document.querySelector("#rest-time").textContent = "00:00";
    appError.textContent = "Rest timer complete.";
    return;
  }
  document.querySelector("#rest-time").textContent = formatDuration(remaining);
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  timerDeadline = 0;
  const dock = document.querySelector("#rest-dock");
  if (dock) {
    dock.hidden = true;
  }
}

function editLocation(location) {
  document.querySelector("#location-id").value = location.id;
  document.querySelector("#location-name").value = location.name;
  renderEquipmentOptions(location.equipment);
  document.querySelector("#save-location").textContent = "Update location";
  document.querySelector("#cancel-location").hidden = false;
  locationError.textContent = "";
  document.querySelector("#location-name").focus();
}

function resetLocationForm() {
  locationForm.reset();
  document.querySelector("#location-id").value = "";
  document.querySelector("#save-location").textContent = "Add location";
  document.querySelector("#cancel-location").hidden = true;
  locationError.textContent = "";
  renderEquipmentOptions();
}

async function editWorkout(workout) {
  editingWorkoutId = workout.id;
  selectView("train");
  document.querySelector("#form-heading").textContent = "Edit workout";
  document.querySelector("#save-workout").textContent = "Save changes";
  document.querySelector("#cancel-edit").hidden = false;
  workoutType.value = workout.type;
  workoutDate.value = workout.date;
  workoutTitle.value = workout.title;
  renderLocationSelect(workout.location?.id ?? "");
  workoutLocation.value = workout.location?.id ?? "";
  renderWorkoutType();
  workoutError.textContent = "";
  if (workout.type === "strength") {
    await loadExercises(false);
    renderExerciseList(workout.exercises.map((exercise) => ({
      exerciseId: exercise.exerciseId,
      sets: exercise.sets
    })));
  } else {
    intervalList.replaceChildren(...workout.intervals.map(makeIntervalRow));
    renumberIntervals();
    updateRunSummary();
  }
}

async function loadCurrentUser() {
  const setup = await request("/api/setup");
  try {
    const response = await request("/api/me");
    user = response.user;
    loginPanel.hidden = true;
    appShell.hidden = false;
    userTools.hidden = false;
    userName.textContent = user.username;
    renderEquipmentOptions();
    resetWorkoutForm();
    await loadData();
  } catch (error) {
    if (error.status === 401) {
      showLogin(setup.accountSetupRequired);
      return;
    }
    throw error;
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  const formData = new FormData(loginForm);
  try {
    await request("/api/login", {
      method: "POST",
      body: JSON.stringify({
        username: formData.get("username"),
        password: formData.get("password")
      })
    });
    await loadCurrentUser();
  } catch (error) {
    loginError.textContent = error.message;
  }
});

document.querySelector("#logout").addEventListener("click", async () => {
  try {
    await request("/api/logout", { method: "POST" });
    showLogin(false);
  } catch (error) {
    appError.textContent = error.message;
  }
});

document.querySelectorAll(".tab-button[data-view]").forEach((button) => {
  button.addEventListener("click", () => selectView(button.dataset.view));
});

workoutType.addEventListener("change", () => {
  renderWorkoutType();
  workoutError.textContent = "";
});

workoutLocation.addEventListener("change", () => {
  loadExercises(true).catch((error) => {
    workoutError.textContent = error.message;
  });
});

document.querySelector("#add-exercise").addEventListener("click", () => {
  if (availableExercises.length > 0) {
    exerciseList.append(makeExerciseCard(availableExercises[0].id));
  }
});

document.querySelector("#add-interval").addEventListener("click", () => {
  intervalList.append(makeIntervalRow());
  renumberIntervals();
  updateRunSummary();
});

workoutForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  workoutError.textContent = "";
  const type = workoutType.value;
  const payload = {
    type,
    date: workoutDate.value,
    title: workoutTitle.value,
    locationId: workoutLocation.value || null
  };
  if (type === "strength") {
    payload.exercises = collectExercises().map((exercise) => ({
      exerciseId: exercise.exerciseId,
      sets: exercise.sets.map((set) => ({
        weightKg: set.weightKg === "" ? null : Number(set.weightKg),
        reps: Number(set.reps),
        restSeconds: Number(set.restSeconds)
      }))
    }));
  } else {
    payload.intervals = collectIntervals().map((interval) => ({
      distanceKm: Number(interval.distanceKm),
      activeSeconds: Number(interval.activeSeconds),
      restSeconds: Number(interval.restSeconds)
    }));
  }

  try {
    const path = editingWorkoutId
      ? `/api/workouts/${encodeURIComponent(editingWorkoutId)}`
      : "/api/workouts";
    const method = editingWorkoutId ? "PUT" : "POST";
    await request(path, { method, body: JSON.stringify(payload) });
    resetWorkoutForm();
    await loadData();
    selectView("history");
    appError.textContent = "Workout saved.";
  } catch (error) {
    workoutError.textContent = error.message;
  }
});

document.querySelector("#cancel-edit").addEventListener("click", resetWorkoutForm);

locationForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  locationError.textContent = "";
  const locationId = document.querySelector("#location-id").value;
  const payload = {
    name: document.querySelector("#location-name").value,
    equipment: selectedEquipment()
  };
  try {
    await request(locationId
      ? `/api/locations/${encodeURIComponent(locationId)}`
      : "/api/locations", {
      method: locationId ? "PUT" : "POST",
      body: JSON.stringify(payload)
    });
    resetLocationForm();
    await loadData();
  } catch (error) {
    locationError.textContent = error.message;
  }
});

document.querySelector("#cancel-location").addEventListener("click", resetLocationForm);
document.querySelector("#stop-timer").addEventListener("click", stopTimer);

renderEquipmentOptions();
workoutDate.value = localDateValue();
renderWorkoutType();
loadCurrentUser().catch((error) => {
  appError.textContent = error.message;
});

document.querySelector("#go-locations").addEventListener("click", () => selectView("locations"));
