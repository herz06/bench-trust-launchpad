import { DocsPaper } from "@/app/components/site/docs-view";

/** With no header above the paper, a heading counts as being read a little below the window's top. */
const READING_LINE = 48;

/**
 * The public Docs page, served as plain files at bench.markets/docs
 * (decided 2026-11-24): the concept paper with its contents column and
 * nothing around it, no header and no footer. The same paper the app shows
 * at /docs inside its shell (docs-view.tsx).
 */
export default function DocsExportPage() {
  return (
    <div className="v-terms shell docs-bare">
      <main className="wrap">
        <DocsPaper readingLine={READING_LINE} />
      </main>
    </div>
  );
}
