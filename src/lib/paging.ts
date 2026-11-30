// Long back-office lists are shown a page at a time (QA 2026-11-29, AGN_140, ADM_222): ?page=2 in the
// address, so a page can be linked to and the browser's Back returns to it. Pure, tested in
// tests/paging.test.ts.

export const rowsPerPage = 20;

/** ?page= in the address, from 1; anything else is the first page. */
export function parsePage(value: string | string[] | undefined): number {
  const text = Array.isArray(value) ? value[0] : value;
  return text && /^[1-9]\d{0,3}$/.test(text) ? Number(text) : 1;
}

export type Page<T> = { rows: T[]; page: number; pages: number };

/** The rows of one page; a page past the end is the last one. There is always at least one page. */
export function paginate<T>(rows: readonly T[], page: number, size = rowsPerPage): Page<T> {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(1, page), pages);
  return { rows: rows.slice((current - 1) * size, current * size), page: current, pages };
}

/** The query for a page: the first page keeps the plain address. */
export function pageQuery(page: number): { page?: string } {
  return page > 1 ? { page: String(page) } : {};
}
