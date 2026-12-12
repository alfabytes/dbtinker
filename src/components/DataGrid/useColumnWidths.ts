import { useCallback, useEffect, useRef, useState } from "react";

export const DEFAULT_COLUMN_WIDTH = 190;
export const MIN_COLUMN_WIDTH = 72;
export const MAX_COLUMN_WIDTH = 800;
export const AUTO_FIT_MAX_WIDTH = 520;

const sessionWidths = new Map<string, Record<string, number>>();

export function clearSessionColumnWidths() {
  sessionWidths.clear();
}

function clampWidth(width: number): number {
  return Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Math.round(width)));
}

export function useColumnWidths(
  scopeKey: string,
  defaultWidth = DEFAULT_COLUMN_WIDTH,
) {
  const [widths, setWidths] = useState<Record<string, number>>(
    () => sessionWidths.get(scopeKey) ?? {},
  );
  const [resizingKey, setResizingKey] = useState<string | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const widthsRef = useRef(widths);
  widthsRef.current = widths;

  useEffect(() => {
    setWidths(sessionWidths.get(scopeKey) ?? {});
  }, [scopeKey]);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const setWidth = useCallback(
    (columnKey: string, width: number) => {
      const clamped = clampWidth(width);
      setWidths((prev) => {
        if (prev[columnKey] === clamped) return prev;
        const next = { ...prev, [columnKey]: clamped };
        sessionWidths.set(scopeKey, next);
        return next;
      });
    },
    [scopeKey],
  );

  const getWidth = useCallback(
    (columnKey: string) => widths[columnKey] ?? defaultWidth,
    [widths, defaultWidth],
  );

  const startResize = useCallback(
    (columnKey: string, event: React.MouseEvent, initialWidth?: number) => {
      event.preventDefault();
      event.stopPropagation();
      cleanupRef.current?.();

      const startX = event.clientX;
      const baseWidth =
        initialWidth ?? widthsRef.current[columnKey] ?? defaultWidth;
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;

      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      setResizingKey(columnKey);

      const onMove = (moveEvent: MouseEvent) => {
        setWidth(columnKey, baseWidth + (moveEvent.clientX - startX));
      };

      const finish = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", finish);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        setResizingKey(null);
        cleanupRef.current = null;
      };

      cleanupRef.current = finish;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", finish);
    },
    [defaultWidth, setWidth],
  );

  const autoFit = useCallback(
    (
      columnKey: string,
      headerLabel: string,
      sampleTexts: string[],
      extraPx = 28,
    ) => {
      let maxPx = headerLabel.length * 7.5 + 64;
      for (const sample of sampleTexts) {
        const cappedLen = Math.min(sample.length, 80);
        const estimated = cappedLen * 7.2 + extraPx;
        if (estimated > maxPx) maxPx = estimated;
      }
      const fitted = Math.max(
        MIN_COLUMN_WIDTH,
        Math.min(AUTO_FIT_MAX_WIDTH, Math.ceil(maxPx)),
      );
      setWidth(columnKey, fitted);
    },
    [setWidth],
  );

  return {
    widths,
    resizingKey,
    getWidth,
    setWidth,
    startResize,
    autoFit,
  };
}
