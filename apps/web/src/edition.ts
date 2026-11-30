import { useQuery } from '@tanstack/react-query';

/**
 * Editions: the same ERP4 code run as a separate product (its own server, database, domain and
 * name). The server says which one it is (ERP4_EDITION); the app shows only that product's
 * screens. Every edition keeps the same login, design, API, MCP and Engini connection.
 */
export type EditionKey = 'erp' | 'payables' | 'procure' | 'expenses';

export interface Edition {
  key: EditionKey;
  /** The product name (ERP4_BRAND_NAME on the server overrides it). */
  name: string;
  /** Pages in the menu, in order; null: every page (ERP4 itself). */
  pages: string[] | null;
}

const COMMON = ['mod:spend', 'connections', 'ai', 'migrate', 'tables'];

export const EDITIONS: Record<EditionKey, Omit<Edition, 'name'> & { name: string }> = {
  erp: { key: 'erp', name: 'ERP4', pages: null },
  payables: { key: 'payables', name: 'ERP4 Payables', pages: ['mod:apinv', ...COMMON] },
  procure: { key: 'procure', name: 'ERP4 Procure', pages: ['mod:proc', ...COMMON] },
  expenses: { key: 'expenses', name: 'ERP4 Expenses', pages: ['mod:exp', ...COMMON] },
};

export function useEdition(): Edition {
  const q = useQuery({
    queryKey: ['edition'],
    queryFn: async () =>
      (await (await fetch('/v1/edition')).json()) as { key: EditionKey; name: string | null },
    staleTime: Infinity,
  });
  const base = EDITIONS[q.data?.key ?? 'erp'] ?? EDITIONS.erp;
  return { ...base, name: q.data?.name || base.name };
}
