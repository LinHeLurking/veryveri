export type Row = Readonly<{ id: string }>;

export function uniqueIds(rows: Row[]): boolean {
  return new Set(rows.map(row => row.id)).size === rows.length;
}

export function tableRows(rows: Row[]): Row[] {
  return Array.from(new Map(rows.map(row => [row.id, row] as const)).values());
}
