import { useCallback, useEffect, useRef, useState } from "react";

export const MIN_REFRESH_SPIN_MS = 600;
export const REFRESH_SPIN_CLASS = "motion-safe:animate-refresh-spin";

/**
 * Keeps a refresh icon spinning for at least one full rotation (600ms) even
 * when local database round-trips resolve in a few milliseconds, and continues
 * spinning seamlessly while `active` remains true.
 */
export function useMinSpin(
  active: boolean,
  minDurationMs = MIN_REFRESH_SPIN_MS,
): { spinning: boolean; trigger: () => void } {
  const [holding, setHolding] = useState(false);
  const timerRef = useRef<number | null>(null);
  const prevActiveRef = useRef(false);

  const trigger = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setHolding(false);
    }, minDurationMs);
  }, [minDurationMs]);

  useEffect(() => {
    if (active && !prevActiveRef.current) {
      trigger();
    }
    prevActiveRef.current = active;
  }, [active, trigger]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  return { spinning: active || holding, trigger };
}
