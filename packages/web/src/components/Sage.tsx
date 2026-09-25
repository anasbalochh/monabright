import { lazy, Suspense, useEffect, useState } from 'react';
import { Orb, type OrbState } from './Orb.js';

export type { OrbState };

/**
 * Sage's presence on screen: the 3D form where it can run, the flat orb
 * while it loads and wherever it cannot.
 *
 * Loaded on its own, after the page, so the renderer never delays the first
 * paint of the conversation — the part people are actually waiting for.
 */
const Sage3D = lazy(() => import('./Sage3D.js').then((m) => ({ default: m.Sage3D })));

export function Sage({ state = 'idle', size = 240 }: { state?: OrbState; size?: number }) {
  return (
    <Suspense
      fallback={
        <div className="sage-fallback" style={{ width: size, height: size }}>
          <Orb state={state} />
        </div>
      }
    >
      <Sage3D state={state} size={size} />
    </Suspense>
  );
}

/** True below the width where the conversation drops to one column. */
export function useNarrow(breakpoint = 900): boolean {
  const query = `(max-width: ${breakpoint}px)`;
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return narrow;
}
