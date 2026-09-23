/**
 * Sage's mark.
 *
 * The gradient orb and leaf come verbatim from the brief for Sage's Test
 * Chamber, and the instruction there is worth keeping in front of whoever
 * edits this file next:
 *
 *   "an abstract placeholder, not a human face, since Sage should never look
 *    or read as a real person"
 *
 * So: no photograph, no generated face, no initial standing in for a person.
 * If someone later drops a headshot in here, that is the line being crossed.
 *
 * Around it sits a dot sphere — a Fibonacci lattice so the points spread
 * evenly rather than bunching at the poles, projected flat, with far-side dots
 * drawn smaller and fainter. That is what reads as depth. The ring is also the
 * live indicator: still while idle, pulsing outward while Sage is speaking or
 * listening, which the brief asks for instead of a separate spinner.
 *
 * No canvas, no library, no animation loop — one SVG and CSS, so it costs
 * nothing while somebody is mid-conversation.
 */

const POINTS = 340;
const R = 88;

const dots = Array.from({ length: POINTS }, (_, i) => {
  const t = (i + 0.5) / POINTS;
  const phi = Math.acos(1 - 2 * t);
  const theta = Math.PI * (1 + Math.sqrt(5)) * i;
  const x = Math.sin(phi) * Math.cos(theta);
  const y = Math.sin(phi) * Math.sin(theta);
  const z = Math.cos(phi);
  return { x: 95 + x * R, y: 95 + y * R, depth: (z + 1) / 2 };
});

export type OrbState = 'idle' | 'thinking' | 'speaking' | 'listening';

export function Orb({ state = 'idle' }: { state?: OrbState }) {
  return (
    <div className={`orb ${state}`} aria-hidden="true">
      <svg viewBox="0 0 190 190" width="190" height="190">
        <g className="ring">
          {dots.map((d, i) => (
            <circle
              key={i}
              cx={d.x}
              cy={d.y}
              r={0.7 + d.depth * 1.5}
              fill="#6B9080"
              opacity={0.14 + d.depth * 0.5}
            />
          ))}
        </g>
      </svg>

      <div className="core">
        {/* Verbatim from the Sage brief. Do not replace with a face. */}
        <svg width="200" height="200" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <radialGradient id="sageGradient" cx="35%" cy="30%" r="75%">
              <stop offset="0%" stopColor="#A8C7A5" />
              <stop offset="55%" stopColor="#6B9080" />
              <stop offset="100%" stopColor="#3F5B4C" />
            </radialGradient>
          </defs>
          <circle cx="100" cy="100" r="98" fill="url(#sageGradient)" />
          <path
            d="M100 60 C120 70 130 95 115 120 C105 135 90 138 78 128 C95 122 108 105 100 60 Z"
            fill="#F4F7F2"
            opacity="0.9"
          />
          <path
            d="M100 60 C90 78 88 105 100 128"
            stroke="#3F5B4C"
            strokeWidth="2"
            fill="none"
            opacity="0.5"
          />
        </svg>
      </div>
    </div>
  );
}
