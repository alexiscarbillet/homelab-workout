export const EXERCISES = [
  { id: "push-up", name: "Push-up", category: "Chest", equipment: ["bodyweight"] },
  { id: "plank", name: "Plank", category: "Core", equipment: ["bodyweight"] },
  { id: "bodyweight-squat", name: "Bodyweight squat", category: "Legs", equipment: ["bodyweight"] },
  { id: "pull-up", name: "Pull-up", category: "Back", equipment: ["pull-up bar"] },
  { id: "goblet-squat", name: "Goblet squat", category: "Legs", equipment: ["dumbbell"] },
  { id: "dumbbell-row", name: "Dumbbell row", category: "Back", equipment: ["dumbbell", "bench"] },
  { id: "dumbbell-bench-press", name: "Dumbbell bench press", category: "Chest", equipment: ["dumbbell", "bench"] },
  { id: "dumbbell-overhead-press", name: "Dumbbell overhead press", category: "Shoulders", equipment: ["dumbbell"] },
  { id: "barbell-squat", name: "Barbell squat", category: "Legs", equipment: ["barbell", "squat rack"] },
  { id: "barbell-deadlift", name: "Barbell deadlift", category: "Legs", equipment: ["barbell"] },
  { id: "barbell-bench-press", name: "Barbell bench press", category: "Chest", equipment: ["barbell", "bench"] },
  { id: "barbell-overhead-press", name: "Barbell overhead press", category: "Shoulders", equipment: ["barbell"] }
];

export function exercisesForEquipment(equipment) {
  const available = new Set(["bodyweight", ...equipment.map((name) => name.trim().toLowerCase())]);
  return EXERCISES.filter((exercise) =>
    exercise.equipment.every((required) => available.has(required))
  );
}
