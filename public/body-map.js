// Front and back body diagram with one shape per muscle group of src/exercises.js (MUSCLES).
// createBodyMap() builds the SVG once; paintBodyMap() colours it again: primary and secondary
// muscles of an exercise or a program, a heat level per muscle (this week), and the muscle chosen
// as a filter. Colours live in styles.css (.muscle, .is-primary, .is-secondary, .heat-1..4,
// .is-selected). Built with createElementNS only: the page's CSP allows no inline markup.

const SVG = "http://www.w3.org/2000/svg";

// Shapes on a 420 × 400 canvas: the front view is centred on x = 100, the back view on x = 320.
// Mirrored pairs are written once for the left side and flipped.
const FRONT = 100;
const BACK = 320;

const ellipse = (cx, cy, rx, ry) => ({ kind: "ellipse", cx, cy, rx, ry });
const path = (d) => ({ kind: "path", d });

function mirrorPath(d, axis) {
  // Flips every x of an absolute path ("M x y L x y Q x y x y Z") around the axis.
  return d.replace(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g, (_, x, y) => `${2 * axis - Number(x)} ${y}`);
}

function pair(shape, axis) {
  if (shape.kind === "ellipse") {
    return [shape, { ...shape, cx: 2 * axis - shape.cx }];
  }
  return [shape, { kind: "path", d: mirrorPath(shape.d, axis) }];
}

// Outline of the body (not a muscle), drawn first.
const SILHOUETTE = (axis) => [
  ellipse(axis, 34, 21, 25),
  path(`M ${axis - 9} 56 L ${axis + 9} 56 L ${axis + 10} 70 L ${axis - 10} 70 Z`),
  path(`M ${axis - 30} 70 L ${axis + 30} 70 Q ${axis + 52} 72 ${axis + 52} 96 L ${axis + 58} 150 L ${axis + 60} 196 `
    + `L ${axis + 52} 214 L ${axis + 44} 196 L ${axis + 40} 152 L ${axis + 34} 120 L ${axis + 32} 186 `
    + `L ${axis + 34} 290 L ${axis + 30} 366 L ${axis + 36} 384 L ${axis + 10} 384 L ${axis + 10} 366 `
    + `L ${axis + 4} 290 L ${axis} 214 L ${axis - 4} 290 L ${axis - 10} 366 L ${axis - 10} 384 `
    + `L ${axis - 36} 384 L ${axis - 30} 366 L ${axis - 34} 290 L ${axis - 32} 186 L ${axis - 34} 120 `
    + `L ${axis - 40} 152 L ${axis - 44} 196 L ${axis - 52} 214 L ${axis - 60} 196 L ${axis - 58} 150 `
    + `L ${axis - 52} 96 Q ${axis - 52} 72 ${axis - 30} 70 Z`)
];

const FRONT_MUSCLES = {
  traps: [path("M 91 60 L 74 72 L 92 72 Z")].flatMap((s) => pair(s, FRONT)),
  shoulders: [ellipse(64, 86, 13, 13)].flatMap((s) => pair(s, FRONT)),
  chest: [path("M 99 76 L 78 76 Q 70 92 76 110 Q 90 116 99 110 Z")].flatMap((s) => pair(s, FRONT)),
  biceps: [ellipse(57, 120, 8, 19)].flatMap((s) => pair(s, FRONT)),
  forearms: [path("M 50 142 Q 44 168 47 192 L 55 192 Q 60 168 60 144 Z")].flatMap((s) => pair(s, FRONT)),
  abs: [path("M 89 116 L 111 116 L 112 178 Q 100 186 88 178 Z")],
  obliques: [path("M 86 116 L 75 114 Q 70 148 78 180 L 86 180 Z")].flatMap((s) => pair(s, FRONT)),
  "hip flexors": [path("M 80 186 L 96 190 L 93 206 L 84 200 Z")].flatMap((s) => pair(s, FRONT)),
  adductors: [path("M 99 208 L 99 258 Q 92 246 91 226 Q 92 212 99 208 Z")].flatMap((s) => pair(s, FRONT)),
  quads: [path("M 70 200 Q 66 238 74 280 L 88 282 Q 92 250 90 210 L 82 202 Z")].flatMap((s) => pair(s, FRONT)),
  calves: [ellipse(80, 324, 8, 28)].flatMap((s) => pair(s, FRONT))
};

const BACK_MUSCLES = {
  "upper back": [path("M 318 80 L 294 88 Q 290 108 298 124 L 318 130 Z")].flatMap((s) => pair(s, BACK)),
  lats: [path("M 296 126 Q 284 146 296 176 L 316 180 L 316 134 Z")].flatMap((s) => pair(s, BACK)),
  traps: [path("M 320 58 L 294 78 L 320 122 L 346 78 Z")],
  shoulders: [ellipse(284, 86, 13, 13)].flatMap((s) => pair(s, BACK)),
  triceps: [ellipse(277, 120, 8, 19)].flatMap((s) => pair(s, BACK)),
  forearms: [path("M 270 142 Q 264 168 267 192 L 275 192 Q 280 168 280 144 Z")].flatMap((s) => pair(s, BACK)),
  "lower back": [path("M 309 172 L 331 172 L 333 202 L 307 202 Z")],
  glutes: [ellipse(306, 214, 15, 15)].flatMap((s) => pair(s, BACK)),
  hamstrings: [path("M 292 228 Q 290 256 296 284 L 312 284 Q 316 256 316 232 L 306 230 Z")].flatMap((s) => pair(s, BACK)),
  calves: [ellipse(302, 322, 10, 27)].flatMap((s) => pair(s, BACK))
};

export const MUSCLE_LABELS = {
  chest: "Chest", shoulders: "Shoulders", biceps: "Biceps", triceps: "Triceps", forearms: "Forearms",
  traps: "Traps", "upper back": "Upper back", lats: "Lats", "lower back": "Lower back", abs: "Abs",
  obliques: "Obliques", "hip flexors": "Hip flexors", glutes: "Glutes", quads: "Quads",
  hamstrings: "Hamstrings", adductors: "Adductors", calves: "Calves"
};

function svgElement(tag, attributes = {}) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) {
    node.setAttribute(name, String(value));
  }
  return node;
}

function shapeElement(shape, className) {
  return shape.kind === "ellipse"
    ? svgElement("ellipse", { cx: shape.cx, cy: shape.cy, rx: shape.rx, ry: shape.ry, class: className })
    : svgElement("path", { d: shape.d, class: className });
}

/**
 * options.label: accessible name. options.onSelect(muscle): makes the muscles clickable (a filter).
 * options.compact: smaller, without the Front / Back captions.
 */
export function createBodyMap({ label = "Muscles worked", onSelect = null, compact = false } = {}) {
  const svg = svgElement("svg", {
    viewBox: compact ? "0 0 420 392" : "0 0 420 400",
    class: `body-map${compact ? " body-map-compact" : ""}${onSelect ? " body-map-interactive" : ""}`,
    role: onSelect ? "group" : "img",
    "aria-label": label
  });
  for (const axis of [FRONT, BACK]) {
    const outline = svgElement("g", { class: "body-outline", "aria-hidden": "true" });
    SILHOUETTE(axis).forEach((shape) => outline.append(shapeElement(shape, "")));
    svg.append(outline);
  }
  for (const [view, muscles] of [["front", FRONT_MUSCLES], ["back", BACK_MUSCLES]]) {
    for (const [muscle, shapes] of Object.entries(muscles)) {
      const group = svgElement("g", { class: "muscle", "data-muscle": muscle });
      const title = svgElement("title");
      title.textContent = `${MUSCLE_LABELS[muscle]} (${view})`;
      group.append(title);
      shapes.forEach((shape) => group.append(shapeElement(shape, "")));
      if (onSelect) {
        group.setAttribute("tabindex", "0");
        group.setAttribute("role", "button");
        group.setAttribute("aria-label", `Filter: ${MUSCLE_LABELS[muscle]}`);
        group.addEventListener("click", () => onSelect(muscle));
        group.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect(muscle);
          }
        });
      }
      svg.append(group);
    }
  }
  if (!compact) {
    for (const [axis, text] of [[FRONT, "Front"], [BACK, "Back"]]) {
      const caption = svgElement("text", { x: axis, y: 398, class: "body-caption", "text-anchor": "middle" });
      caption.textContent = text;
      svg.append(caption);
    }
  }
  return svg;
}

/** heat: { muscle: 0..1 }; primary, secondary: muscle lists; selected: one muscle or null. */
export function paintBodyMap(svg, { primary = [], secondary = [], heat = null, selected = null } = {}) {
  const primarySet = new Set(primary);
  const secondarySet = new Set(secondary);
  for (const group of svg.querySelectorAll(".muscle")) {
    const muscle = group.dataset.muscle;
    group.classList.toggle("is-primary", primarySet.has(muscle));
    group.classList.toggle("is-secondary", !primarySet.has(muscle) && secondarySet.has(muscle));
    group.classList.toggle("is-selected", muscle === selected);
    const level = heat && heat[muscle] > 0 ? Math.min(4, Math.ceil(heat[muscle] * 4)) : 0;
    for (let index = 1; index <= 4; index += 1) {
      group.classList.toggle(`heat-${index}`, level === index);
    }
    if (group.getAttribute("role") === "button") {
      group.setAttribute("aria-pressed", String(muscle === selected));
    }
  }
}
