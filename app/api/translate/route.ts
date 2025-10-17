import { NextRequest, NextResponse } from "next/server";

const VISION_MODEL = process.env.OPENAI_VISION_MODEL || "gpt-4o-mini";
const TEXT_MODEL = process.env.OPENAI_TEXT_MODEL || "gpt-4o-mini";

type PageJob = {
  pageIndex: number;
  imageBase64: string; // data:image/png;base64,....
};

export const runtime = "nodejs"; // standard runtime (not edge) to keep request size comfortable

export async function POST(req: NextRequest) {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return NextResponse.json({ error: "Missing OPENAI_API_KEY" }, { status: 500 });
    }

    const body = (await req.json()) as { pages: PageJob[] };
    if (!body?.pages?.length) {
      return NextResponse.json({ error: "No pages received" }, { status: 400 });
    }

    // Process sequentially to keep token load sane; you can parallelize with Promise.allSettled if desired.
    const results: { pageIndex: number; markdown: string }[] = [];

    for (const page of body.pages) {
      const markdown = await ocrAndTranslate(page.imageBase64);
      results.push({ pageIndex: page.pageIndex, markdown });
    }

    // Sort by page order and join with page breaks
    results.sort((a, b) => a.pageIndex - b.pageIndex);
    const joined = results.map(r => `\n\n<!-- PAGE ${r.pageIndex + 1} -->\n\n${r.markdown}`).join("\n\n");

    return NextResponse.json({ markdown: joined });
  } catch (err: any) {
    console.error(err);
    return NextResponse.json({ error: err?.message || "Server error" }, { status: 500 });
  }
}

async function ocrAndTranslate(imageDataUrl: string): Promise<string> {
  // OpenAI Responses API (vision) with image input
  const systemPrompt = `
You are a professional translator and document restorer.
Input is a scanned page image of a Marathi PDF.
Tasks:
1) **OCR** all visible text (Marathi).
2) **Translate to English**, preserving structure:
   - Keep headings, lists, tables as **Markdown**.
   - Convert tables to Markdown tables.
   - Keep page numbers, footnotes, section labels if present.
3) Preserve numbers, dates, legal citations, and names accurately.
4) No summaries. **Return only English Markdown** for this page.
If a diagram has labels, translate labels as bullet list after the diagram header.
If a page is mostly images without text, return a short note like: "_No transcribable text_".
`.trim();

  // Extract base64 without prefix if needed
  let base64 = imageDataUrl;
  if (imageDataUrl.startsWith("data:image")) {
    base64 = imageDataUrl.split(",")[1];
  }

  const payload = {
    model: VISION_MODEL,
    temperature: 0,
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          { type: "input_text", text: "Please OCR and translate this page to English Markdown." },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${base64}`
          }
        ]
      }
    ]
  };

  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const t = await res.text();
    throw new Error(`OpenAI error: ${res.status} ${t}`);
  }
  const data = await res.json();
  // Extract the text output (Responses API returns output_text for convenience)
  const text = data?.output_text ?? data?.choices?.[0]?.message?.content ?? "";
  return String(text).trim();
}
