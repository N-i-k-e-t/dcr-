import { NextRequest, NextResponse } from "next/server";

const VISION_MODEL = process.env.OPENAI_VISION_MODEL || "gpt-4o-mini";
const TEXT_MODEL   = process.env.OPENAI_TEXT_MODEL   || "gpt-4o-mini";

export const runtime = "nodejs";

function buildCrimeAwareSystem(glossary?: Record<string,string>) {
  const glossaryPairs = glossary && Object.keys(glossary).length
    ? "\nGLOSSARY (pin these translations exactly):\n" +
      Object.entries(glossary).map(([k,v])=>`- ${k} => ${v}`).join("\n")
    : "";
  return `
You are a professional **Marathi→English** translator and **document restorer** for Indian police records.
Input: Either page text (Marathi) or a rendered page image (PNG).
Goal: Output **English Markdown** preserving the crime report structure precisely.

REQUIRED STRUCTURE PER PAGE:
- **Heading** (if present)
- **FIR / Crime No.** (keep exact number; convert Devanagari digits to ASCII)
- **Police Station**, **District**, **Date/Time of Offence**, **Date/Time of Reporting**
- **Sections** (IPC/BNS/IT/Arms/Narcotics etc.) keep section numbers exact.
- **Complainant / Informant**
- **Accused** (names, aliases, age, address—keep as list)
- **Victim** (if applicable)
- **Place of Occurrence**
- **Brief Facts / Narrative** (keep chronological bullet points)
- **Property/Seizure** (items with quantity/value/identifiers)
- **Action Taken / Investigation Status**
- **Officer Name/Rank/Signature** (if visible)

FORMATTING RULES:
- Use clear **Markdown**. Convert any table to a **Markdown table**.
- Keep all **numbers, dates, section codes** exact. Use ASCII digits.
- **Transliterate proper nouns** when appropriate (e.g., station/locality names), but translate generic words.
- If a label is embedded in an image, list as bullets under "Diagram/Stamp Labels".
- If a page has no text, return "_No transcribable text_".
${glossaryPairs}
`.trim();
}

// Text translation (if we could read selectable text)
async function translatePlainTextMarathiToEnglish(mdInput: string, glossary?: Record<string,string>) {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: TEXT_MODEL,
      temperature: 0,
      messages: [
        { role: "system", content: buildCrimeAwareSystem(glossary) },
        { role: "user", content: [
          { type: "input_text", text:
`This is the Marathi page text (already extracted, may include line breaks and minor OCR noise).
Please translate to English Markdown with the required crime-report structure:

---PAGE-START---
${mdInput}
---PAGE-END---` }
        ] }
      ]
    })
  });
  if (!res.ok) throw new Error(`OpenAI text error: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return (data?.output_text ?? "").trim();
}

async function ocrAndTranslateFromImage(pngDataUrl: string, glossary?: Record<string,string>) {
  const base64 = pngDataUrl.startsWith("data:image") ? pngDataUrl.split(",")[1] : pngDataUrl;
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: VISION_MODEL,
      temperature: 0,
      messages: [
        { role: "system", content: buildCrimeAwareSystem(glossary) },
        { role: "user", content: [
            { type: "input_text", text: "OCR this page image and translate to English Markdown with required sections." },
            { type: "input_image", image_url: `data:image/png;base64,${base64}` }
        ]}
      ]
    })
  });
  if (!res.ok) throw new Error(`OpenAI vision error: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return (data?.output_text ?? "").trim();
}

export async function POST(req: NextRequest) {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return NextResponse.json({ error: "Missing OPENAI_API_KEY" }, { status: 500 });
    }
    const body = await req.json() as {
      imageBase64?: string;
      pageText?: string;               // when we could extract selectable text
      glossary?: Record<string,string> // optional pinned translations
    };

    if (!body.imageBase64 && !body.pageText) {
      return NextResponse.json({ error: "Provide imageBase64 or pageText" }, { status: 400 });
    }

    const out = body.pageText
      ? await translatePlainTextMarathiToEnglish(body.pageText, body.glossary)
      : await ocrAndTranslateFromImage(body.imageBase64!, body.glossary);

    return NextResponse.json({ markdown: out });
  } catch (e:any) {
    console.error(e);
    return NextResponse.json({ error: e.message || "Server error" }, { status: 500 });
  }
}
