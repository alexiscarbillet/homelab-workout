import { MUSCLE_LABELS, createBodyMap, paintBodyMap } from "./body-map.js";

const loginPanel = document.querySelector("#login-panel");
const loginError = document.querySelector("#login-error");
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
  "parallel bars", "resistance band", "rowing machine", "squat rack", "stepper", "treadmill"
];

let user = null;
let locations = [];
let workouts = [];
let programs = [];
let availableExercises = [];
let editingWorkoutId = null;
// Photos already saved with the workout being edited (deleted at once from the form).
let editingPhotos = [];
// Photos picked in the form, uploaded once the workout is saved.
const pendingPhotos = new WeakMap();
// The workout form also edits programs: formMode "program" hides the date and saves to /api/programs.
let formMode = "workout";
let editingProgramId = null;
// From a program's "Adjust and log": the workout counts as done for that program.
let loggingProgramId = null;
let exerciseLoadSequence = 0;
// Full catalogue with this person's usage (Exercises tab, muscles of the week).
let catalogue = null;
let catalogueStale = true;
let selectedExerciseId = null;
let resultLimit = 30;
let exploreMap = null;
let weekMap = null;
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

// A confirmation in the status line (green); errors keep writing appError.textContent (red).
function showStatus(message) {
  appError.textContent = message;
  appError.classList.add("is-ok");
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
    if (response.status === 401) {
      showLogin(error.message);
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

// Sign-in is the household certificate (no passwords): a 401 means this browser did not send one.
function showLogin(message) {
  user = null;
  locations = [];
  workouts = [];
  programs = [];
  catalogue = null;
  availableExercises = [];
  editingWorkoutId = null;
  stopTimer();
  appShell.hidden = true;
  userTools.hidden = true;
  userName.textContent = "";
  loginPanel.hidden = false;
  loginError.textContent = message ?? "";
}

const VIEWS = ["train", "programs", "exercises", "history", "locations"];

function selectView(view) {
  activeView = view;
  // Each tab has its own address (#programs, #exercises...) for bookmarks and the back button.
  if (window.location.hash.slice(1) !== view) {
    history.replaceState(null, "", view === "train" ? window.location.pathname : `#${view}`);
  }
  document.querySelectorAll(".tab-button[data-view]").forEach((button) => {
    const selected = button.dataset.view === view;
    button.setAttribute("aria-pressed", String(selected));
  });
  for (const name of VIEWS) {
    document.querySelector(`#${name}-view`).hidden = view !== name;
  }
  appError.textContent = "";
  appError.classList.remove("is-ok");
  if (view === "exercises") {
    (catalogueStale ? loadCatalogue() : Promise.resolve()).then(renderExplore).catch((error) => {
      appError.classList.remove("is-ok");
      appError.textContent = error.message;
    });
  }
}

function renderLocationSelect(selectedId = workoutLocation.value) {
  workoutLocation.replaceChildren();
  const empty = makeElement("option", "", formMode === "program"
    ? "Any location (choose when logging)" : "Choose a saved location");
  empty.value = "";
  workoutLocation.append(empty);
  for (const location of locations) {
    const option = makeElement("option", "", location.name);
    option.value = location.id;
    workoutLocation.append(option);
  }
  if (selectedId && locations.some((location) => location.id === selectedId)) {
    workoutLocation.value = selectedId;
  } else if (workoutType.value === "strength" && formMode === "workout" && locations.length > 0) {
    workoutLocation.value = locations[0].id;
  }
  renderNoLocationHint();
}

// A strength session needs a saved location; say so instead of leaving a bare required field.
function renderNoLocationHint() {
  document.querySelector("#no-location-hint").hidden =
    !(workoutType.value === "strength" && formMode === "workout" && locations.length === 0);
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

function machineValue(card, key) {
  const value = card.querySelector(`[data-machine="${key}"]`)?.value ?? "";
  return value === "" ? null : Number(value);
}

function collectExercises() {
  return [...exerciseList.querySelectorAll(".exercise-card")].map((card) => {
    const minutes = machineValue(card, "minutes");
    return {
      exerciseId: card.querySelector("[data-exercise-select]").value,
      sets: setRowsForCard(card),
      durationSeconds: minutes === null ? null : Math.round(minutes * 60),
      distanceKm: machineValue(card, "distance"),
      calories: machineValue(card, "calories") === null ? null : Math.round(machineValue(card, "calories")),
      pendingPhotos: pendingPhotos.get(card) ?? []
    };
  });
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

// The builder's filters (name, machine, body part) narrow every "Choose exercise" list; an exercise
// already chosen in a card always stays in its own list.
const builderSearch = document.querySelector("#builder-search");
const builderEquipment = document.querySelector("#builder-equipment");
const builderMuscle = document.querySelector("#builder-muscle");

function foldText(text) {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function builderFiltered() {
  const words = foldText(builderSearch.value).split(/\s+/).filter(Boolean);
  const equipment = builderEquipment.value;
  const muscle = builderMuscle.value;
  return availableExercises.filter((exercise) => {
    const text = foldText([exercise.name, exercise.category, ...exercise.equipment].join(" "));
    if (!words.every((word) => text.includes(word))) return false;
    if (equipment === "bodyweight" && exercise.equipment.some((name) => name !== "bodyweight")) return false;
    if (equipment && equipment !== "bodyweight" && !exercise.equipment.includes(equipment)) return false;
    if (muscle && !exercise.primaryMuscles.includes(muscle) && !exercise.secondaryMuscles.includes(muscle)) return false;
    return true;
  });
}

function fillExerciseSelect(select, exerciseId = select.value) {
  const placeholder = makeElement("option", "", "Choose exercise");
  placeholder.value = "";
  select.replaceChildren(placeholder);
  const shown = builderFiltered();
  const chosen = exerciseId && availableExercises.find((exercise) => exercise.id === exerciseId);
  if (exerciseId && !chosen) {
    const missing = makeElement("option", "", "No longer available at this location");
    missing.value = exerciseId;
    select.append(missing);
  } else if (chosen && !shown.includes(chosen)) {
    shown.push(chosen);
  }
  const groups = new Map();
  for (const exercise of shown) {
    if (!groups.has(exercise.category)) {
      groups.set(exercise.category, []);
    }
    groups.get(exercise.category).push(exercise);
  }
  for (const [category, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const group = makeElement("optgroup");
    group.label = category;
    for (const exercise of [...items].sort((a, b) => a.name.localeCompare(b.name))) {
      const option = makeElement("option", "", exercise.name);
      option.value = exercise.id;
      group.append(option);
    }
    select.append(group);
  }
  select.value = exerciseId || "";
}

function fillBuilderFilters() {
  const equipment = builderEquipment.value;
  const names = [...new Set(availableExercises.flatMap((exercise) => exercise.equipment))]
    .filter((name) => name !== "bodyweight").sort();
  builderEquipment.replaceChildren(new Option("Any equipment", ""), new Option("Bodyweight only", "bodyweight"),
    ...names.map((name) => new Option(name, name)));
  builderEquipment.value = [...builderEquipment.options].some((option) => option.value === equipment) ? equipment : "";

  const muscle = builderMuscle.value;
  const muscles = [...new Set(availableExercises.flatMap((exercise) => exercise.primaryMuscles))]
    .sort((a, b) => (MUSCLE_LABELS[a] ?? a).localeCompare(MUSCLE_LABELS[b] ?? b));
  builderMuscle.replaceChildren(new Option("Any muscle", ""),
    ...muscles.map((name) => new Option(MUSCLE_LABELS[name] ?? name, name)));
  builderMuscle.value = muscles.includes(muscle) ? muscle : "";
}

function applyBuilderFilters() {
  for (const select of exerciseList.querySelectorAll("[data-exercise-select]")) {
    fillExerciseSelect(select);
  }
  const filtering = builderSearch.value.trim() || builderEquipment.value || builderMuscle.value;
  document.querySelector("#builder-filter-count").textContent = filtering
    ? `${builderFiltered().length} of ${availableExercises.length} exercises match.`
    : `${availableExercises.length} exercises at this location.`;
}

builderSearch.addEventListener("input", applyBuilderFilters);
builderEquipment.addEventListener("change", applyBuilderFilters);
builderMuscle.addEventListener("change", applyBuilderFilters);

const DEFAULT_SETS = [{ reps: 8, restSeconds: 90 }];

function exerciseById(id) {
  return availableExercises.find((exercise) => exercise.id === id)
    ?? catalogue?.exercises.find((exercise) => exercise.id === id);
}

// What the form keeps of a saved exercise (workout or program) to show it again.
function formItem(exercise) {
  return {
    exerciseId: exercise.exerciseId,
    sets: exercise.sets,
    durationSeconds: exercise.durationSeconds ?? null,
    distanceKm: exercise.distanceKm ?? null,
    calories: exercise.calories ?? null
  };
}

function isUntouchedDefaultSet(card) {
  const rows = setRowsForCard(card);
  return rows.length === 1 && rows[0].weightKg === "" && rows[0].reps === "8" && rows[0].restSeconds === "90";
}

function makeMachineField(label, key, value, step) {
  const wrap = makeElement("label", "field-wrap");
  wrap.append(makeElement("span", "", label));
  const input = makeElement("input");
  input.type = "number";
  input.min = "0";
  input.step = step;
  input.inputMode = "decimal";
  input.value = value ?? "";
  input.dataset.machine = key;
  wrap.append(input);
  return wrap;
}

function photoThumb(url, label, onRemove) {
  const item = makeElement("div", "photo-thumb");
  const link = makeElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener";
  const image = makeElement("img");
  image.src = url;
  image.alt = label;
  image.loading = "lazy";
  link.append(image);
  item.append(link);
  if (onRemove) {
    const remove = makeButton("×", "photo-remove", onRemove);
    remove.setAttribute("aria-label", `Remove ${label.toLowerCase()}`);
    item.append(remove);
  }
  return item;
}

function renderCardPhotos(card) {
  const list = card.querySelector(".photo-list");
  if (!list) return;
  const exerciseId = card.querySelector("[data-exercise-select]").value;
  list.replaceChildren();
  for (const photo of editingPhotos.filter((item) => item.exerciseId === exerciseId)) {
    list.append(photoThumb(photo.url, "Saved photo", async () => {
      if (!window.confirm("Delete this photo? This cannot be undone.")) return;
      try {
        const response = await request(photo.url, { method: "DELETE" });
        editingPhotos = response.workout.photos;
        workouts = workouts.map((workout) => workout.id === response.workout.id ? response.workout : workout);
        renderWorkoutList();
        renderCardPhotos(card);
      } catch (error) {
        workoutError.textContent = error.message;
      }
    }));
  }
  const pending = pendingPhotos.get(card) ?? [];
  pending.forEach((photo, index) => {
    list.append(photoThumb(photo.url, "New photo", () => {
      URL.revokeObjectURL(photo.url);
      pending.splice(index, 1);
      renderCardPhotos(card);
    }));
  });
}

// Time, distance and calories as the machine shows them, and photos of its display.
function makeMachineBlock(card, values) {
  const block = makeElement("div", "machine-block");
  const fields = makeElement("div", "machine-fields");
  fields.append(
    makeMachineField("Time (min)", "minutes", values.durationSeconds ? Math.round(values.durationSeconds / 6) / 10 : "", "0.5"),
    makeMachineField("Distance (km)", "distance", values.distanceKm, "0.01"),
    makeMachineField("Calories (kcal)", "calories", values.calories, "1")
  );
  block.append(fields);
  if (formMode === "workout") {
    const photos = makeElement("div", "machine-photos");
    const pick = makeElement("label", "button button-quiet photo-pick", "Add photos");
    const input = makeElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.multiple = true;
    input.className = "sr-only";
    input.addEventListener("change", () => {
      const pending = pendingPhotos.get(card) ?? [];
      for (const file of input.files) {
        pending.push({ file, url: URL.createObjectURL(file) });
      }
      pendingPhotos.set(card, pending);
      input.value = "";
      renderCardPhotos(card);
    });
    pick.append(input);
    photos.append(pick, makeElement("div", "photo-list"));
    block.append(photos);
  }
  return block;
}

function updateMachineBlock(card, values = {}) {
  const exercise = exerciseById(card.querySelector("[data-exercise-select]").value);
  const current = card.querySelector(".machine-block");
  if (!exercise?.machine) {
    current?.remove();
    return;
  }
  if (!current) {
    card.append(makeMachineBlock(card, values));
  }
  renderCardPhotos(card);
}

function makeExerciseCard(exerciseId = "", sets = DEFAULT_SETS, extra = {}) {
  const card = makeElement("article", "exercise-card");
  const heading = makeElement("div", "card-heading");
  heading.append(makeElement("span", "exercise-index", `Exercise ${exerciseList.children.length + 1}`));
  const label = makeElement("label", "exercise-pick");
  label.append(makeElement("span", "sr-only", "Exercise"));
  const select = makeElement("select");
  select.dataset.exerciseSelect = "";
  select.setAttribute("aria-label", `Exercise ${exerciseList.children.length + 1}`);
  fillExerciseSelect(select, exerciseId);
  select.addEventListener("change", () => {
    // A machine is logged with its display's numbers: drop the set nobody filled in yet.
    if (exerciseById(select.value)?.machine && isUntouchedDefaultSet(card)) {
      card.querySelector(".set-list").replaceChildren();
    }
    updateMachineBlock(card);
  });
  label.append(select);
  heading.append(label);
  heading.append(makeButton("Add set", "button button-secondary", () => {
    const setList = card.querySelector(".set-list");
    const previous = setRowsForCard(card).at(-1) ?? {};
    setList.append(makeSetRow(setList.children.length, previous));
  }));
  heading.append(makeButton("Remove", "text-button text-button-danger", () => {
    for (const photo of pendingPhotos.get(card) ?? []) URL.revokeObjectURL(photo.url);
    card.remove();
    renumberExercises();
  }));
  const setList = makeElement("div", "set-list");
  for (const [index, set] of sets.entries()) {
    setList.append(makeSetRow(index, set));
  }
  card.append(heading, setList);
  if (extra.pendingPhotos?.length) {
    pendingPhotos.set(card, extra.pendingPhotos);
  }
  updateMachineBlock(card, extra);
  return card;
}

function renderExerciseList(items) {
  exerciseList.replaceChildren();
  for (const item of items) {
    exerciseList.append(makeExerciseCard(item.exerciseId, item.sets, item));
  }
  renumberExercises();
  applyBuilderFilters();
  document.querySelector("#builder-filters").hidden = availableExercises.length === 0;
  document.querySelector("#no-exercises").hidden = availableExercises.length > 0;
  document.querySelector("#add-exercise").disabled = availableExercises.length === 0;
}

// Only the latest request renders: an older, slower answer must not replace a program just loaded.
async function loadExercises(preserve = true, items = null) {
  const sequence = ++exerciseLoadSequence;
  const current = items ?? (preserve ? collectExercises() : []);
  const locationId = workoutLocation.value;
  // A program without a location may use any exercise; a workout without one only bodyweight.
  const query = locationId ? `?locationId=${encodeURIComponent(locationId)}`
    : formMode === "program" ? "?all=true" : "";
  const response = await request(`/api/exercises${query}`);
  if (sequence !== exerciseLoadSequence) {
    return;
  }
  availableExercises = response.exercises;
  fillBuilderFilters();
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
  workoutLocation.required = isStrength && formMode === "workout";
  renderNoLocationHint();
}

function setFormMode(mode, { heading, editing = false } = {}) {
  formMode = mode;
  const isProgram = mode === "program";
  document.querySelector("#date-field").hidden = isProgram;
  workoutDate.required = !isProgram;
  workoutTitle.required = isProgram;
  document.querySelector("#title-label").textContent = isProgram ? "Program name" : "Title";
  workoutTitle.placeholder = isProgram ? "e.g. Push day, Legs, 5 km easy" : "Optional session name";
  document.querySelector("#form-eyebrow").textContent = isProgram ? "Program" : "New session";
  document.querySelector("#form-heading").textContent = heading
    ?? (isProgram ? "New program" : "What did you work on?");
  document.querySelector("#save-workout").textContent = isProgram
    ? (editing ? "Save program" : "Create program")
    : (editing ? "Save changes" : "Save workout");
  document.querySelector("#save-as-program").hidden = isProgram || editing;
  document.querySelector("#cancel-edit").hidden = !isProgram && !editing && !loggingProgramId;
  renderWorkoutType();
}

function resetWorkoutForm() {
  editingWorkoutId = null;
  editingPhotos = [];
  editingProgramId = null;
  loggingProgramId = null;
  workoutForm.reset();
  setFormMode("workout");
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
          appError.classList.remove("is-ok");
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
      const values = [
        exercise.sets.map((set) =>
          `${set.weightKg === null ? "Bodyweight" : `${set.weightKg} kg`} × ${set.reps}`
        ).join(", "),
        machineText(exercise)
      ].filter(Boolean).join(", ");
      return values ? `${exercise.name}: ${values}` : exercise.name;
    }).join(" · ");
    detail = `${plural(workout.exercises.length, "exercise")}${sets ? ` · ${plural(sets, "set")}` : ""}${detail ? ` — ${detail}` : ""}`;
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
  card.append(heading, makeElement("p", "workout-detail", detail));
  if (workout.photos?.length) {
    const names = new Map(workout.exercises.map((exercise) => [exercise.exerciseId, exercise.name]));
    const gallery = makeElement("div", "photo-list");
    for (const photo of workout.photos) {
      gallery.append(photoThumb(photo.url, names.get(photo.exerciseId) ? `Photo, ${names.get(photo.exerciseId)}` : "Photo"));
    }
    card.append(gallery);
  }
  card.append(actions);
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
  const [locationResponse, workoutResponse, programResponse] = await Promise.all([
    request("/api/locations"),
    request("/api/workouts"),
    request("/api/programs")
  ]);
  locations = locationResponse.locations;
  workouts = workoutResponse.workouts;
  programs = programResponse.programs;
  catalogueStale = true;
  if (!catalogue || activeView === "exercises") {
    await loadCatalogue();
  }
  renderLocationSelect();
  renderLocationList();
  renderWorkoutList();
  renderProgramList();
  renderWeek();
  if (activeView === "exercises") {
    renderExplore();
  }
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
    showStatus("Rest timer complete.");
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
  editingPhotos = workout.photos ?? [];
  editingProgramId = null;
  loggingProgramId = null;
  selectView("train");
  setFormMode("workout", { heading: "Edit workout", editing: true });
  workoutType.value = workout.type;
  workoutDate.value = workout.date;
  workoutTitle.value = workout.title;
  renderLocationSelect(workout.location?.id ?? "");
  workoutLocation.value = workout.location?.id ?? "";
  renderWorkoutType();
  workoutError.textContent = "";
  if (workout.type === "strength") {
    await loadExercises(false, workout.exercises.map(formItem));
  } else {
    intervalList.replaceChildren(...workout.intervals.map(makeIntervalRow));
    renumberIntervals();
    updateRunSummary();
  }
}

async function loadCurrentUser() {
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
    const requested = window.location.hash.slice(1);
    if (VIEWS.includes(requested) && requested !== activeView) {
      selectView(requested);
    }
  } catch (error) {
    if (error.status === 401) {
      return;
    }
    throw error;
  }
}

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
    // The first exercise the filters leave, so typing "stepper" then "Add exercise" adds a stepper one.
    const card = makeExerciseCard("");
    const select = card.querySelector("[data-exercise-select]");
    select.value = select.querySelector("optgroup option")?.value ?? "";
    select.dispatchEvent(new Event("change"));
    exerciseList.append(card);
    renumberExercises();
  }
});

document.querySelector("#add-interval").addEventListener("click", () => {
  intervalList.append(makeIntervalRow());
  renumberIntervals();
  updateRunSummary();
});

function formPayload() {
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
      durationSeconds: exercise.durationSeconds,
      distanceKm: exercise.distanceKm,
      calories: exercise.calories,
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
  return payload;
}

function programPayload(payload) {
  const { date, title, ...rest } = payload;
  return { ...rest, name: title.trim() };
}

workoutForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  workoutError.textContent = "";
  const payload = formPayload();

  if (formMode === "program") {
    try {
      const path = editingProgramId ? `/api/programs/${encodeURIComponent(editingProgramId)}` : "/api/programs";
      await request(path, { method: editingProgramId ? "PUT" : "POST", body: JSON.stringify(programPayload(payload)) });
      const name = payload.title.trim();
      resetWorkoutForm();
      await loadData();
      selectView("programs");
      showStatus(`Program "${name}" saved.`);
    } catch (error) {
      workoutError.textContent = error.message;
    }
    return;
  }
  if (loggingProgramId && !editingWorkoutId) {
    payload.programId = loggingProgramId;
  }

  // Photos picked in the form, with the exercise they belong to, sent once the workout exists.
  const photos = payload.type === "strength"
    ? collectExercises().flatMap((exercise) => exercise.pendingPhotos.map((photo) => ({ ...photo, exerciseId: exercise.exerciseId })))
    : [];
  let saved;
  try {
    const path = editingWorkoutId
      ? `/api/workouts/${encodeURIComponent(editingWorkoutId)}`
      : "/api/workouts";
    const method = editingWorkoutId ? "PUT" : "POST";
    saved = (await request(path, { method, body: JSON.stringify(payload) })).workout;
  } catch (error) {
    workoutError.textContent = error.message;
    return;
  }
  const failed = [];
  for (const [index, photo] of photos.entries()) {
    showStatus(`Workout saved. Sending photo ${index + 1} of ${photos.length}…`);
    try {
      await uploadPhoto(saved.id, photo.exerciseId, photo.file);
    } catch (error) {
      failed.push(error.message);
    }
  }
  for (const photo of photos) URL.revokeObjectURL(photo.url);
  resetWorkoutForm();
  await loadData().catch(() => {});
  selectView("history");
  if (failed.length) {
    document.querySelector("#history-error").textContent =
      `The workout is saved, but ${plural(failed.length, "photo")} could not be sent: ${failed[0]} Edit the workout to add it again.`;
  }
  showStatus(photos.length && !failed.length ? `Workout saved with ${plural(photos.length, "photo")}.` : "Workout saved.");
});

// The photo is drawn again at most 2000 px wide or high and saved as JPEG: smaller to send and
// store, and without the camera's metadata (place, phone).
async function shrinkPhoto(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const factor = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * factor);
  canvas.height = Math.round(bitmap.height * factor);
  const context = canvas.getContext("2d");
  // JPEG has no transparency: a screenshot with see-through parts gets a white background.
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const quality of [0.85, 0.75, 0.6]) {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= 3.8 * 1024 * 1024) return blob;
  }
  throw new Error("This photo is too large, even made smaller.");
}

async function uploadPhoto(workoutId, exerciseId, file) {
  let blob;
  try {
    blob = await shrinkPhoto(file);
  } catch (error) {
    throw new Error(error.message?.includes("too large") ? error.message : `"${file.name}" could not be read as a photo.`);
  }
  await request(`/api/workouts/${encodeURIComponent(workoutId)}/photos?exerciseId=${encodeURIComponent(exerciseId)}`, {
    method: "POST",
    body: blob,
    headers: { "Content-Type": "image/jpeg" }
  });
}

document.querySelector("#cancel-edit").addEventListener("click", resetWorkoutForm);

document.querySelector("#save-as-program").addEventListener("click", async () => {
  workoutError.textContent = "";
  const payload = formPayload();
  if (!payload.title.trim()) {
    workoutError.textContent = "Give the session a title first: it becomes the program name.";
    workoutTitle.focus();
    return;
  }
  try {
    await request("/api/programs", { method: "POST", body: JSON.stringify(programPayload(payload)) });
    programs = (await request("/api/programs")).programs;
    renderProgramList();
    showStatus(`Saved as the program "${payload.title.trim()}": find it in Programs.`);
  } catch (error) {
    workoutError.textContent = error.message;
  }
});

document.querySelector("#new-program").addEventListener("click", () => {
  startProgramForm().catch((error) => {
    workoutError.textContent = error.message;
  });
});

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
  appError.classList.remove("is-ok");
  appError.textContent = error.message;
});

document.querySelector("#go-locations").addEventListener("click", () => selectView("locations"));

// ---------------------------------------------------------------- Programs

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(`${value}T12:00:00`));
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

// "3 × 10 @ 20 kg" when every set is the same, else each set.
// "30 min, 2.4 km, 310 kcal": what a cardio machine's display showed.
function machineText(exercise) {
  return [
    exercise.durationSeconds ? `${Math.round(exercise.durationSeconds / 6) / 10} min` : "",
    exercise.distanceKm ? `${exercise.distanceKm} km` : "",
    exercise.calories ? `${exercise.calories} kcal` : ""
  ].filter(Boolean).join(", ");
}

function setsText(sets) {
  if (!sets.length) return "";
  const weight = (set) => set.weightKg === null || set.weightKg === undefined ? "" : ` @ ${set.weightKg} kg`;
  const same = sets.every((set) => set.reps === sets[0].reps && set.weightKg === sets[0].weightKg);
  return same
    ? `${sets.length} × ${sets[0].reps}${weight(sets[0])}`
    : `${sets.map((set) => `${set.reps}${weight(set)}`).join(", ")} reps`;
}

function programSummary(program) {
  if (program.type === "strength") {
    const sets = program.exercises.reduce((total, exercise) => total + exercise.sets.length, 0);
    return `${plural(program.exercises.length, "exercise")}${sets ? ` · ${plural(sets, "set")}` : ""}`;
  }
  const distance = program.intervals.reduce((total, interval) => total + interval.distanceKm, 0);
  const active = program.intervals.reduce((total, interval) => total + interval.activeSeconds, 0);
  return `${distance.toFixed(2)} km · ${formatDuration(active)} moving`;
}

async function startProgramForm(program = null) {
  resetWorkoutForm();
  selectView("train");
  setFormMode("program", { heading: program ? `Edit "${program.name}"` : "New program", editing: Boolean(program) });
  editingProgramId = program?.id ?? null;
  workoutType.value = program?.type ?? "strength";
  workoutTitle.value = program?.name ?? "";
  renderLocationSelect(program?.location?.id ?? "");
  workoutLocation.value = program?.location?.id ?? "";
  renderWorkoutType();
  if (program?.type === "run") {
    intervalList.replaceChildren(...program.intervals.map(makeIntervalRow));
    renumberIntervals();
    updateRunSummary();
  }
  await loadExercises(false, program?.type === "strength"
    ? program.exercises.map(formItem)
    : []);
  workoutTitle.focus();
}

// Opens the program in the workout form, dated today, to change what differed before saving.
async function adjustAndLog(program, date, locationId) {
  resetWorkoutForm();
  loggingProgramId = program.id;
  selectView("train");
  setFormMode("workout", { heading: `Log "${program.name}"` });
  workoutType.value = program.type;
  workoutTitle.value = program.name;
  workoutDate.value = date || localDateValue();
  renderLocationSelect(locationId || program.location?.id || "");
  renderWorkoutType();
  if (program.type === "run") {
    intervalList.replaceChildren(...program.intervals.map(makeIntervalRow));
    renumberIntervals();
    updateRunSummary();
  } else {
    await loadExercises(false, program.exercises.map(formItem));
  }
}

function renderProgramCard(program) {
  const today = localDateValue();
  const card = makeElement("article", "program-card");
  const main = makeElement("div", "program-main");

  const heading = makeElement("div", "card-heading");
  const title = makeElement("div");
  title.append(
    makeElement("h3", "", program.name),
    makeElement("p", "card-meta", [
      program.type === "strength" ? "Strength" : "Run",
      program.type === "strength" ? (program.location?.name ?? "any location") : null,
      programSummary(program)
    ].filter(Boolean).join(" · "))
  );
  heading.append(title);
  if (program.lastDone === today) {
    heading.append(makeElement("span", "done-badge", "Done today"));
  }
  main.append(heading);

  const items = makeElement("ul", "program-items");
  if (program.type === "strength") {
    for (const exercise of program.exercises) {
      const item = makeElement("li");
      const text = [setsText(exercise.sets), machineText(exercise)].filter(Boolean).join(", ");
      item.append(makeElement("strong", "", exercise.name), document.createTextNode(text ? ` ${text}` : ""));
      items.append(item);
    }
  } else {
    program.intervals.forEach((interval, index) => {
      items.append(makeElement("li", "", `Interval ${index + 1}: ${interval.distanceKm} km in ${formatDuration(interval.activeSeconds)}`
        + (interval.restSeconds ? `, rest ${formatDuration(interval.restSeconds)}` : "")));
    });
  }
  main.append(items);
  main.append(makeElement("p", "program-status", program.timesDone
    ? `Done ${plural(program.timesDone, "time")} · last ${formatDate(program.lastDone)}`
    : "Not done yet"));

  // Log row: date, location (strength), done.
  const log = makeElement("div", "program-log");
  const dateLabel = makeElement("label", "field-wrap");
  dateLabel.append(makeElement("span", "", "Day"));
  const dateInput = makeElement("input");
  dateInput.type = "date";
  dateInput.value = today;
  dateInput.max = today;
  dateInput.setAttribute("aria-label", `Day ${program.name} was done`);
  dateLabel.append(dateInput);
  log.append(dateLabel);
  let locationSelect = null;
  if (program.type === "strength") {
    const locationLabel = makeElement("label", "field-wrap");
    locationLabel.append(makeElement("span", "", "Where"));
    locationSelect = makeElement("select");
    locationSelect.setAttribute("aria-label", `Where ${program.name} was done`);
    for (const location of locations) {
      const option = makeElement("option", "", location.name);
      option.value = location.id;
      locationSelect.append(option);
    }
    if (locations.length === 0) {
      const option = makeElement("option", "", "No location yet");
      option.value = "";
      locationSelect.append(option);
    }
    locationSelect.value = program.location?.id ?? locations[0]?.id ?? "";
    locationLabel.append(locationSelect);
    log.append(locationLabel);
  }
  const done = makeButton("Mark done", "button button-primary", async () => {
    const errorLine = document.querySelector("#programs-error");
    errorLine.textContent = "";
    done.disabled = true;
    try {
      await request(`/api/programs/${encodeURIComponent(program.id)}/log`, {
        method: "POST",
        body: JSON.stringify({ date: dateInput.value, ...(locationSelect ? { locationId: locationSelect.value || null } : {}) })
      });
      await loadData();
      showStatus(`Logged "${program.name}" for ${formatDate(dateInput.value)}.`);
    } catch (error) {
      errorLine.textContent = `${program.name}: ${error.message}`;
    } finally {
      done.disabled = false;
    }
  });
  done.setAttribute("aria-label", `Mark ${program.name} as done`);
  log.append(done);
  main.append(log);

  const actions = makeElement("div", "card-actions");
  actions.append(
    makeButton("Adjust and log", "text-button", () => {
      adjustAndLog(program, dateInput.value, locationSelect?.value).catch((error) => {
        workoutError.textContent = error.message;
      });
    }),
    makeButton("Edit", "text-button", () => {
      startProgramForm(program).catch((error) => {
        workoutError.textContent = error.message;
      });
    }),
    makeButton("Delete", "text-button text-button-danger", async () => {
      if (!window.confirm(`Delete the program "${program.name}"? Workouts already logged from it stay.`)) {
        return;
      }
      try {
        await request(`/api/programs/${encodeURIComponent(program.id)}`, { method: "DELETE" });
        await loadData();
      } catch (error) {
        document.querySelector("#programs-error").textContent = error.message;
      }
    })
  );
  main.append(actions);
  card.append(main);

  if (program.type === "strength") {
    const figure = makeElement("div", "program-map");
    const map = createBodyMap({ compact: true, label: `Muscles worked by ${program.name}: `
      + `${program.muscles.primary.map((muscle) => MUSCLE_LABELS[muscle]).join(", ") || "none"}` });
    paintBodyMap(map, program.muscles);
    figure.append(map);
    card.append(figure);
  }
  return card;
}

function renderProgramList() {
  document.querySelector("#program-list").replaceChildren(...programs.map(renderProgramCard));
  document.querySelector("#programs-empty").hidden = programs.length > 0;
}

// ---------------------------------------------------------------- Exercises (discovery)

const searchInput = document.querySelector("#exercise-search");
const muscleFilter = document.querySelector("#muscle-filter");
const equipmentFilter = document.querySelector("#equipment-filter");
const untriedFilter = document.querySelector("#untried-filter");

async function loadCatalogue() {
  catalogue = await request("/api/exercises?all=true");
  catalogueStale = false;
  fillExploreFilters();
}

function fillExploreFilters() {
  const muscle = muscleFilter.value;
  muscleFilter.replaceChildren(new Option("Any muscle", ""),
    ...catalogue.muscles.map((name) => new Option(MUSCLE_LABELS[name] ?? name, name)));
  muscleFilter.value = muscle;

  const equipment = equipmentFilter.value;
  equipmentFilter.replaceChildren(new Option("Any equipment", ""));
  if (locations.length) {
    const group = makeElement("optgroup");
    group.label = "Possible at";
    locations.forEach((location) => group.append(new Option(location.name, `location:${location.id}`)));
    equipmentFilter.append(group);
  }
  const uses = makeElement("optgroup");
  uses.label = "Uses";
  catalogue.equipment.forEach((name) => uses.append(new Option(name === "bodyweight" ? "bodyweight only" : name, `uses:${name}`)));
  equipmentFilter.append(uses);
  equipmentFilter.value = [...equipmentFilter.options].some((option) => option.value === equipment) ? equipment : "";
}

const fold = (text) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function filteredExercises() {
  const words = fold(searchInput.value).split(/\s+/).filter(Boolean);
  const muscle = muscleFilter.value;
  const equipment = equipmentFilter.value;
  let possible = null;
  if (equipment.startsWith("location:")) {
    const location = locations.find((item) => item.id === equipment.slice(9));
    possible = new Set(["bodyweight", ...(location?.equipment ?? [])]);
  }
  const list = catalogue.exercises.filter((exercise) => {
    const text = fold([exercise.name, exercise.category, ...exercise.equipment,
      ...exercise.primaryMuscles, ...exercise.secondaryMuscles].join(" "));
    if (!words.every((word) => text.includes(word))) return false;
    if (muscle && !exercise.primaryMuscles.includes(muscle) && !exercise.secondaryMuscles.includes(muscle)) return false;
    if (possible && !exercise.equipment.every((name) => possible.has(name))) return false;
    if (equipment === "uses:bodyweight" && exercise.equipment.some((name) => name !== "bodyweight")) return false;
    if (equipment.startsWith("uses:") && equipment !== "uses:bodyweight" && !exercise.equipment.includes(equipment.slice(5))) return false;
    if (untriedFilter.checked && catalogue.usage[exercise.id]) return false;
    return true;
  });
  // With a muscle chosen, exercises where it does the main work come first.
  const rank = (exercise) => (muscle && !exercise.primaryMuscles.includes(muscle) ? 1 : 0);
  return list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

function muscleNames(list) {
  return list.map((muscle) => MUSCLE_LABELS[muscle] ?? muscle).join(", ");
}

function renderExerciseResult(exercise) {
  const selected = exercise.id === selectedExerciseId;
  const card = makeElement("article", `exercise-result${selected ? " is-selected" : ""}`);
  card.dataset.exerciseId = exercise.id;
  const top = makeElement("div", "card-heading");
  const titleButton = makeButton(exercise.name, "result-title", () => {
    selectedExerciseId = selected ? null : exercise.id;
    renderExplore();
  });
  titleButton.setAttribute("aria-pressed", String(selected));
  titleButton.title = "Show it on the body";
  top.append(titleButton);
  const usage = catalogue.usage[exercise.id];
  top.append(usage
    ? makeElement("span", "usage-note", `Done ${plural(usage.count, "time")} · last ${formatDate(usage.lastDate)}`)
    : makeElement("span", "new-badge", "New to you"));
  card.append(top);

  const chips = makeElement("div", "equipment-chips");
  chips.append(makeElement("span", "category-chip", exercise.category));
  exercise.equipment.forEach((name) => chips.append(makeElement("span", "equipment-chip", name)));
  card.append(chips);

  const muscles = makeElement("p", "result-muscles");
  muscles.append(makeElement("strong", "", "Main: "), document.createTextNode(muscleNames(exercise.primaryMuscles)));
  if (exercise.secondaryMuscles.length) {
    muscles.append(makeElement("span", "muted", ` · also ${muscleNames(exercise.secondaryMuscles)}`));
  }
  card.append(muscles);

  const base = exercise.variantOf ? catalogue.exercises.find((item) => item.id === exercise.variantOf) : null;
  const variants = catalogue.exercises.filter((item) => item.variantOf === exercise.id);
  if (base || variants.length) {
    const related = makeElement("p", "result-related");
    const link = (item) => makeButton(item.name, "link-button", () => {
      searchInput.value = "";
      selectedExerciseId = item.id;
      revealSelected();
    });
    if (base) {
      related.append(document.createTextNode("Variant of "), link(base));
    }
    if (variants.length) {
      related.append(document.createTextNode(`${base ? " · " : ""}Variants: `));
      variants.forEach((item, index) => {
        if (index) related.append(document.createTextNode(", "));
        related.append(link(item));
      });
    }
    card.append(related);
  }

  const footer = makeElement("div", "result-footer");
  const details = makeElement("details", "result-how");
  details.append(makeElement("summary", "", "How to do it"), makeElement("p", "", exercise.instructions));
  details.open = selected;
  footer.append(details, makeButton(formMode === "program" ? "Add to program" : "Add to workout", "text-button", () => addToForm(exercise)));
  card.append(footer);
  return card;
}

function renderExplore() {
  if (!catalogue) {
    return;
  }
  if (!exploreMap) {
    exploreMap = createBodyMap({
      label: "Body diagram: choose a muscle to filter the exercises",
      onSelect: (muscle) => {
        muscleFilter.value = muscleFilter.value === muscle ? "" : muscle;
        selectedExerciseId = null;
        resultLimit = 30;
        renderExplore();
      }
    });
    document.querySelector("#explore-map").append(exploreMap);
  }
  const list = filteredExercises();
  const muscle = muscleFilter.value || null;
  const selected = catalogue.exercises.find((exercise) => exercise.id === selectedExerciseId) ?? null;
  document.querySelector("#exercise-count").textContent = `${list.length} of ${catalogue.exercises.length} exercises`;
  document.querySelector("#exercise-results").replaceChildren(...list.slice(0, resultLimit).map(renderExerciseResult));
  document.querySelector("#exercises-empty").hidden = list.length > 0;
  document.querySelector("#show-more").hidden = list.length <= resultLimit;
  paintBodyMap(exploreMap, selected
    ? { primary: selected.primaryMuscles, secondary: selected.secondaryMuscles, selected: muscle }
    : { primary: muscle ? [muscle] : [], selected: muscle });
  document.querySelector("#map-caption").textContent = selected
    ? `${selected.name}: strong green for the main muscles, soft green for the ones that help.`
    : muscle
      ? `${MUSCLE_LABELS[muscle]}: ${plural(list.length, "exercise")}, main work first. Click it again to clear.`
      : "Click a muscle to see the exercises that work it.";
}

// Shows the selected exercise in the list (past "Show more" if needed) and scrolls to it.
function revealSelected() {
  const index = filteredExercises().findIndex((exercise) => exercise.id === selectedExerciseId);
  if (index === -1) {
    muscleFilter.value = "";
    equipmentFilter.value = "";
    untriedFilter.checked = false;
  }
  const position = filteredExercises().findIndex((exercise) => exercise.id === selectedExerciseId);
  resultLimit = Math.max(resultLimit, position + 1);
  renderExplore();
  const card = document.querySelector(`.exercise-result[data-exercise-id="${CSS.escape(selectedExerciseId)}"]`);
  card?.scrollIntoView({ behavior: "smooth", block: "center" });
  card?.querySelector(".result-title")?.focus({ preventScroll: true });
}

async function addToForm(exercise) {
  selectView("train");
  if (workoutType.value !== "strength") {
    workoutType.value = "strength";
    renderWorkoutType();
    await loadExercises(true);
  }
  if (!availableExercises.some((item) => item.id === exercise.id)) {
    const needs = exercise.equipment.filter((name) => name !== "bodyweight").join(" and ");
    workoutError.textContent = `${exercise.name} needs ${needs || "equipment"}: choose a location that has it, then add it again.`;
    return;
  }
  // Replace an untouched empty first card instead of adding below it.
  const cards = [...exerciseList.querySelectorAll(".exercise-card")];
  if (cards.length === 1 && !cards[0].querySelector("[data-exercise-select]").value) {
    cards[0].remove();
  }
  const card = makeExerciseCard(exercise.id);
  exerciseList.append(card);
  renumberExercises();
  workoutError.textContent = "";
  card.scrollIntoView({ behavior: "smooth", block: "center" });
}

for (const control of [muscleFilter, equipmentFilter, untriedFilter]) {
  control.addEventListener("change", () => {
    selectedExerciseId = null;
    resultLimit = 30;
    renderExplore();
  });
}
searchInput.addEventListener("input", () => {
  resultLimit = 30;
  renderExplore();
});
document.querySelector("#show-more").addEventListener("click", () => {
  resultLimit += 30;
  renderExplore();
});
document.querySelector("#clear-filters").addEventListener("click", () => {
  searchInput.value = "";
  muscleFilter.value = "";
  equipmentFilter.value = "";
  untriedFilter.checked = false;
  selectedExerciseId = null;
  resultLimit = 30;
  renderExplore();
});
document.querySelector("#surprise-me").addEventListener("click", () => {
  const list = filteredExercises();
  const fresh = list.filter((exercise) => !catalogue.usage[exercise.id]);
  const pool = fresh.length ? fresh : list;
  if (!pool.length) {
    return;
  }
  selectedExerciseId = pool[Math.floor(Math.random() * pool.length)].id;
  revealSelected();
});

// ---------------------------------------------------------------- Muscles this week (History)

function renderWeek() {
  const panel = document.querySelector("#week-panel");
  if (!catalogue || workouts.length === 0) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const today = new Date(`${localDateValue()}T12:00:00`);
  const start = new Date(today);
  start.setDate(start.getDate() - 6);
  const from = start.toISOString().slice(0, 10);
  const byId = new Map(catalogue.exercises.map((exercise) => [exercise.id, exercise]));
  const score = Object.fromEntries(catalogue.muscles.map((muscle) => [muscle, 0]));
  for (const workout of workouts) {
    if (workout.type !== "strength" || workout.date < from || workout.date > localDateValue()) continue;
    for (const item of workout.exercises) {
      const exercise = byId.get(item.exerciseId);
      if (!exercise) continue;
      // A cardio machine logged with its display only counts like three sets.
      const weight = item.sets.length || (exercise.machine ? 3 : 0);
      exercise.primaryMuscles.forEach((muscle) => { score[muscle] += weight; });
      exercise.secondaryMuscles.forEach((muscle) => { score[muscle] += weight / 2; });
    }
  }
  const max = Math.max(...Object.values(score));
  if (!weekMap) {
    weekMap = createBodyMap({ compact: true, label: "Muscles worked in the last 7 days" });
    document.querySelector("#week-map").append(weekMap);
  }
  paintBodyMap(weekMap, { heat: max > 0 ? Object.fromEntries(Object.entries(score).map(([muscle, value]) => [muscle, value / max])) : null });
  const ranked = Object.entries(score).filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]);
  const list = document.querySelector("#week-list");
  list.replaceChildren(...ranked.slice(0, 6).map(([muscle, value]) => {
    const item = makeElement("li");
    item.append(makeElement("strong", "", MUSCLE_LABELS[muscle]), document.createTextNode(` ${plural(Math.round(value * 2) / 2, "set")}`));
    return item;
  }));
  const rested = Object.entries(score).filter(([, value]) => value === 0).map(([muscle]) => MUSCLE_LABELS[muscle]);
  document.querySelector("#week-rested").textContent = ranked.length === 0
    ? "No strength session in the last 7 days."
    : rested.length ? `Not worked: ${rested.join(", ")}.` : "Every muscle group got some work.";
}
