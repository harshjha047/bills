import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

/** One text item with its position on the page (PDF units, y grows upwards). */
export interface TextItem {
  str: string;
  x: number;
  y: number;
  w: number;
}

export interface Layout {
  pages: string[]; // the text, as lines
  items: TextItem[][]; // the same text with positions, per page
}

/** Items on the same baseline become one line; a wide horizontal gap becomes "  " so columns stay apart. */
function toLines(items: TextItem[]) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: TextItem[][] = [];
  for (const it of sorted) {
    const line = lines.at(-1);
    if (line && Math.abs(line[0]!.y - it.y) < 3) line.push(it);
    else lines.push([it]);
  }
  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);
      let out = "";
      let end = -Infinity;
      for (const it of line) {
        if (out) out += it.x - end > 6 ? "  " : it.x - end > 0.5 ? " " : "";
        out += it.str.trim();
        end = it.x + it.w;
      }
      return out;
    })
    .join("\n");
}

/**
 * Extracts the text layer, top to bottom: lines per page, plus the positioned items for parsers that
 * need columns (e.g. statements whose rows wrap). Empty when the PDF has no text layer (a scan).
 */
export async function extractLayout(data: Uint8Array): Promise<Layout> {
  const task = getDocument({ data, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const items: TextItem[][] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const content = await (await pdf.getPage(n)).getTextContent();
      const page: TextItem[] = [];
      for (const it of content.items) {
        if (!("str" in it) || !it.str.trim()) continue;
        page.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width });
      }
      items.push(page);
    }
    if (!items.some((p) => p.length)) return { pages: [], items: [] };
    return { pages: items.map(toLines), items };
  } finally {
    await task.destroy();
  }
}

/** Lines per page only. */
export const extractPages = async (data: Uint8Array) => (await extractLayout(data)).pages;
