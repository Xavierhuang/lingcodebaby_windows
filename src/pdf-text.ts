// Loaded only when a PDF is attached. Keep the worker in our own bundle.
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

export async function extractPdf(data: ArrayBuffer) {
  const task = getDocument({
    data: new Uint8Array(data), isEvalSupported: false, useWorkerFetch: false,
    disableFontFace: true, useSystemFonts: false, isOffscreenCanvasSupported: false,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 250) throw new Error("Choose a PDF with at most 250 pages.");
    let text = "";
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item)) continue;
        text += item.str + (item.hasEOL ? "\n" : " ");
        if (text.length > 1_048_576) throw new Error("This PDF has too much text. Attach a shorter excerpt.");
      }
      text += "\n\n";
      page.cleanup();
    }
    if (!text.trim()) throw new Error("No selectable text found. Attach a screenshot of a scanned page instead.");
    const bytes = new TextEncoder().encode(text.trim());
    if (bytes.byteLength > 1_048_576) throw new Error("Extracted text exceeds 1 MiB. Attach a shorter excerpt.");
    return bytes.buffer;
  } catch (e) {
    if (e instanceof Error && e.name === "PasswordException") throw new Error("Choose a PDF without a password.");
    throw e;
  } finally {
    await task.destroy();
  }
}
