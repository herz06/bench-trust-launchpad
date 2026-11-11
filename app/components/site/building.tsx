/**
 * Stands where a page of step 9 isn't built yet (docs/docs-index.md, step 9,
 * lists the parts). Each part replaces one use of it; the last one removes
 * the file.
 */
export function Building({ what }: { what: string }) {
  return <div className="empty">{what} is being built.</div>;
}
