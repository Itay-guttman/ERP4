import { useSyncExternalStore } from 'react';

/** What the assistant knows about where you are: the screen and the record you selected. */
export interface AssistantContext {
  screen?: string | undefined;
  screenLabel?: string | undefined;
  record?: Record<string, unknown> | undefined;
}

let current: AssistantContext = {};
const listeners = new Set<() => void>();

export function setAssistantContext(next: AssistantContext): void {
  current = next;
  for (const l of listeners) l();
}
export const getAssistantContext = (): AssistantContext => current;
export function useAssistantContext(): AssistantContext {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
