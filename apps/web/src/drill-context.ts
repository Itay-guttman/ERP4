import { createContext, useContext } from 'react';

/**
 * Drill-down (Priority's F6 twice): open the record a value points at, in a window on top of the
 * current screen. Windows stack, so you can keep going down (item → its kit components → ...).
 */
export type DrillTarget =
  | { kind: 'record'; source: string; id: string }
  | { kind: 'rows'; source: string; title: string; ids: string[] }
  | { kind: 'screen'; source: string };

export const DrillContext = createContext<(t: DrillTarget) => void>(() => undefined);
export const useDrill = () => useContext(DrillContext);
