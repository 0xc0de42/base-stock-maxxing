/** Fusion's static mark and dependency-free extruded 3D loader. */
const RIBBONS = [
  {
    name: "upper",
    points: [
      [4, 7],
      [22, 7],
      [40, 25],
      [28, 25],
      [17, 14],
      [4, 14],
    ],
    path: "M4 7H22L40 25H28L17 14H4Z",
  },
  {
    name: "lower",
    points: [
      [44, 41],
      [26, 41],
      [8, 23],
      [20, 23],
      [31, 34],
      [44, 34],
    ],
    path: "M44 41H26L8 23H20L31 34H44Z",
  },
] as const;

export function FusionMark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 48 48"
      fill="currentColor"
      className={className}
      data-fusion-mark="static"
    >
      {RIBBONS.map(({ name, path }) => (
        <path key={name} d={path} />
      ))}
    </svg>
  );
}

/** Six side walls and two caps per ribbon, projected with native CSS perspective. */
export function FusionLoader({ className }: { className?: string }) {
  return (
    <div aria-hidden="true" className={className} data-fusion-loader="">
      <span className="fusion-3d-shadow" />
      <div className="fusion-3d-stage">
        {RIBBONS.map(({ name, points }) => (
          <div key={name} className={`fusion-3d-ribbon fusion-3d-ribbon--${name}`}>
            <span className="fusion-3d-face fusion-3d-face--back" />
            {points.map((_, i) => (
              <span key={i} className={`fusion-3d-edge fusion-3d-edge--${i}`} />
            ))}
            <span className="fusion-3d-face fusion-3d-face--front" />
          </div>
        ))}
      </div>
    </div>
  );
}

// Keep geometry in CSS rules, not inline style attributes. Browsers normalize
// inline CSS precision and shorthand properties before React hydrates the DOM.
const cssNumber = (value: number) => Number(value.toFixed(4));
const RIBBON_GEOMETRY_CSS = RIBBONS.map(({ name, points }) => {
  const selector = `.fusion-3d-ribbon--${name}`;
  const clipPath = `polygon(${points.map(([x, y]) => `${cssNumber((x / 48) * 100)}% ${cssNumber((y / 48) * 100)}%`).join(",")})`;
  const edges = points.map(([x, y], i) => {
    const [nx, ny] = points[(i + 1) % points.length];
    const dx = nx - x,
      dy = ny - y;
    const angle = Math.atan2(dy, dx);
    const light = (1 + Math.sin(angle + 0.65)) / 2;
    const color = `rgb(${Math.round(67 + 103 * light)},${Math.round(88 + 120 * light)},${Math.round(10 * light)})`;
    return `${selector} .fusion-3d-edge--${i} { left:${x * 2}px; top:${y * 2 - 6}px; width:${cssNumber(Math.hypot(dx, dy) * 2)}px; background-color:${color}; transform:rotateZ(${cssNumber((angle * 180) / Math.PI)}deg) rotateX(90deg); }`;
  });
  return `${selector} .fusion-3d-face { clip-path:${clipPath}; }\n${edges.join("\n")}`;
}).join("\n");

export const FUSION_MOTION_CSS = `
${RIBBON_GEOMETRY_CSS}
[data-fusion-loader] { position:relative; display:grid; place-items:center; perspective:420px; isolation:isolate; }
.fusion-3d-stage { position:relative; width:96px; height:96px; transform-style:preserve-3d; animation:fusion-3d-turn-x 2.8s linear infinite; }
.fusion-3d-ribbon { position:absolute; inset:0; transform-style:preserve-3d; }
.fusion-3d-ribbon--upper { animation:fusion-3d-upper 2.8s cubic-bezier(.55,.05,.22,1) infinite; }
.fusion-3d-ribbon--lower { animation:fusion-3d-lower 2.8s cubic-bezier(.55,.05,.22,1) infinite; }
.fusion-3d-face { position:absolute; inset:0; background:linear-gradient(145deg,#efffb0 0%,var(--fusion-accent,#D0FF00) 36%,#b7e600 100%); }
.fusion-3d-face--front { transform:translateZ(6px); }
.fusion-3d-face--back { transform:translateZ(-6px); background:linear-gradient(145deg,#b9e900,#769700); }
.fusion-3d-edge { position:absolute; height:12px; transform-origin:0 50%; }
.fusion-3d-shadow { position:absolute; width:74px; height:18px; bottom:0; border-radius:50%; background:#a2d000; filter:blur(12px); opacity:.16; animation:fusion-3d-shadow 2.8s ease-in-out infinite; }
@keyframes fusion-3d-turn-x {
from { transform:rotateX(0deg) rotateY(-18deg); }
  to { transform:rotateX(360deg) rotateY(-18deg); }
}
@keyframes fusion-3d-upper {
  0%,100% { transform:translate3d(-11px,-10px,17px); }
  36%,64% { transform:translate3d(0,0,0); }
}
@keyframes fusion-3d-lower {
  0%,100% { transform:translate3d(11px,10px,-17px); }
  36%,64% { transform:translate3d(0,0,0); }
}
@keyframes fusion-3d-shadow { 0%,100% { transform:scaleX(1.2); opacity:.12; } 53% { transform:scaleX(.8); opacity:.27; } }
@media (prefers-reduced-motion:reduce) {
  .fusion-3d-stage,.fusion-3d-ribbon,.fusion-3d-shadow { animation:none; }
  .fusion-3d-stage { transform:rotateX(12deg) rotateY(-16deg); }
}
`;
