"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { saveAs } from "file-saver";
import { Document, Packer, Paragraph } from "docx";

(pdfjsLib as any).GlobalWorkerOptions.workerSrc =
  `https://cdn.jsdelivr.net/npm/pdfjs-dist@4.6.82/build/pdf.worker.min.js`;

// --- Helpers ---
const sleep = (ms:number)=>new Promise(r=>setTimeout(r,ms));

function normalizeUnicode(s:string){
  // Normalize to NFC and fix common OCR hyphenation artifacts
  return s
    .normalize("NFC")
    .replace(/([^\S\r\n]*)-\n([^\S\r\n]*)/g, "")          // join broken hyphenated words
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n");                           // trim EOL spaces
}

function devDigitsToAscii(s:string){
  // Convert Devanagari digits to ASCII to stabilize FIR nos/dates
  const map:any = { "०":"0","१":"1","२":"2","३":"3","४":"4","५":"5","६":"6","७":"7","८":"8","९":"9" };
  return s.replace(/[०-९]/g, d => map[d] ?? d);
}

type PageJob = {
  index: number;
  img?: string;
  text?: string;
};

export default function Home(){
  const [busy,setBusy]=useState(false);
  const [stage,setStage]=useState<"idle"|"render"|"extract"|"translate"|"done"|"error">("idle");
  const [status,setStatus]=useState<string>("Idle");
  const [log,setLog]=useState<string[]>([]);
  const [markdown,setMarkdown]=useState<string>("");
  const [progress,setProgress]=useState({ done:0, total:0, etaSec:0 });
  const [concurrency,setConcurrency]=useState(3);
  const [glossaryText,setGlossaryText]=useState<string>(`Nashik => Nashik
Bhadrakali => Bhadrakali
Satpur => Satpur
Indiranagar => Indiranagar
Sr. PI => Senior Police Inspector`);

  const t0Ref = useRef<number>(0);
  const perPageTimes = useRef<number[]>([]);

  function logLine(s:string){ setLog(p=>[...p,s]); }
  function setETA(done:number,total:number, lastDur?:number){
    if (lastDur) perPageTimes.current.push(lastDur);
    const avg = perPageTimes.current.length
      ? perPageTimes.current.reduce((a,b)=>a+b,0)/perPageTimes.current.length
      : 0;
    const remain = Math.max(total-done,0);
    setProgress({ done, total, etaSec: Math.round(avg*remain/1000) });
  }
  const etaFormatted = useMemo(()=>{
    const s = progress.etaSec;
    const m = Math.floor(s/60), r = s%60;
    return (m?`${m}m `:"")+`${r}s`;
  },[progress]);

  function parseGlossary(text:string){
    const map:Record<string,string> = {};
    text.split("\n").map(l=>l.trim()).filter(Boolean).forEach(line=>{
      const [k, v] = line.split("=>").map(x=>x?.trim());
      if (k && v) map[k]=v;
    });
    return map;
  }

  async function handlePDF(file: File){
    setBusy(true); setStage("render"); setStatus("Loading PDF…");
    setLog([]); setMarkdown(""); setProgress({done:0,total:0,etaSec:0});
    perPageTimes.current = []; t0Ref.current = performance.now();

    try{
      const arrayBuf = await file.arrayBuffer();
      const pdf = await (pdfjsLib as any).getDocument({ data: arrayBuf }).promise;
      setStatus(`PDF loaded (${pdf.numPages} pages).`);
      setStage("extract");

      const jobs: PageJob[] = [];
      // Try extracting selectable text first (fast path)
      for(let i=1;i<=pdf.numPages;i++){
        const page = await pdf.getPage(i);
        let textContent="";
        try{
          const tc = await page.getTextContent();
          textContent = tc.items.map((it:any)=>("str" in it ? it.str : "")).join("\n");
          textContent = devDigitsToAscii(normalizeUnicode(textContent || ""));
        } catch { /* some scans have no text layer */ }

        if (textContent && textContent.replace(/\s+/g,"").length>10){
          jobs.push({ index:i-1, text:textContent });
        }else{
          // Render image (2.2x scale for sharper OCR)
          const viewport = page.getViewport({ scale: 2.2 });
          const canvas = document.createElement("canvas");
          const ctx = canvas.getContext("2d")!;
          canvas.width = viewport.width; canvas.height = viewport.height;
          await page.render({ canvasContext: ctx, viewport }).promise;

          // Simple enhancement: grayscale + contrast boost
          const imgData = ctx.getImageData(0,0,canvas.width,canvas.height);
          const data = imgData.data;
          for (let p=0;p<data.length;p+=4){
            const y = 0.2126*data[p] + 0.7152*data[p+1] + 0.0722*data[p+2];
            let g = Math.max(0, Math.min(255, (y-128)*1.15 + 128)); // contrast 1.15
            data[p]=data[p+1]=data[p+2]=g;
          }
          ctx.putImageData(imgData,0,0);
          jobs.push({ index:i-1, img: canvas.toDataURL("image/png") });
        }
      }

      setProgress({ done:0, total:jobs.length, etaSec:0 });
      setStage("translate"); setStatus("Translating pages…");

      // Concurrency throttle
      const glossary = parseGlossary(glossaryText);
      const results: { index:number; md:string }[] = [];
      let inFlight = 0; let cursor = 0;

      async function runOne(job: PageJob){
        const start = performance.now();
        try{
          setStatus(job.text
            ? `Page ${job.index+1}: Translating extracted text…`
            : `Page ${job.index+1}: OCR + translate from image…`);
          const res = await fetch("/api/translate/page",{
            method:"POST",
            headers:{ "Content-Type": "application/json" },
            body: JSON.stringify({
              pageText: job.text ?? undefined,
              imageBase64: job.img ?? undefined,
              glossary
            })
          });
          const json = await res.json();
          if (!res.ok) throw new Error(json?.error || "Translate failed");
          results.push({ index: job.index, md: json.markdown ?? "" });
          logLine(`✓ Page ${job.index+1} done`);
        }catch(e:any){
          logLine(`✗ Page ${job.index+1} error: ${e.message || e}`);
          results.push({ index: job.index, md: `> _Error on page ${job.index+1}: ${e.message}_` });
        }finally{
          const dur = performance.now() - start;
          setETA(++progress.done, jobs.length, dur);
        }
      }

      async function scheduler(){
        while (cursor < jobs.length || inFlight>0){
          while (inFlight < concurrency && cursor < jobs.length){
            runOne(jobs[cursor++]); inFlight++;
            // tiny delay so the UI updates
            await sleep(50);
          }
          // wait a bit and check again
          await sleep(200);
          // reduce inFlight by counting finished from progress vs last tick
          // (rough heuristic so we don't track per-task promises explicitly)
          inFlight = Math.max(0, concurrency - Math.max(0, concurrency - (jobs.length - cursor)));
        }
      }
      // Simpler: just Promise.all with limited parallelism
      async function runAllLimited(){
        const pool: Promise<void>[] = [];
        let q = [...jobs];
        async function worker(){
          while(q.length){
            const job = q.shift()!;
            await runOne(job);
          }
        }
        for(let i=0;i<concurrency;i++) pool.push(worker());
        await Promise.all(pool);
      }
      await runAllLimited();

      results.sort((a,b)=>a.index-b.index);
      const joined = results.map(r=>`\n\n<!-- PAGE ${r.index+1} -->\n\n${r.md}`).join("\n");
      setMarkdown(joined);
      setStage("done"); setStatus("Complete.");

    }catch(e:any){
      console.error(e); setStage("error"); setStatus(e.message || "Error");
    }finally{
      setBusy(false);
    }
  }

  async function downloadDocx(){
    const paragraphs = markdown.split("\n").map(line => new Paragraph({ text: line }));
    const doc = new Document({ sections: [{ children: paragraphs }] });
    const blob = await Packer.toBlob(doc);
    saveAs(blob, "translated_document.docx");
  }
  function downloadMarkdown(){
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    saveAs(blob, "translated_document.md");
  }

  return (
    <main className="min-h-screen p-6 flex flex-col items-center gap-6 bg-gray-50">
      <div className="w-full max-w-4xl bg-white rounded-2xl shadow p-6">
        <h1 className="text-2xl font-semibold">Marathi PDF ➜ English (Nashik DCR – OCR+Translate)</h1>
        <p className="text-sm text-gray-600 mt-2">
          Fast path uses selectable text when available; otherwise Vision OCR. Preserves crime-report structure.
        </p>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <div className="col-span-1">
            <label className="text-sm font-medium">Upload PDF</label>
            <input type="file" accept="application/pdf" onChange={(e)=>{
              const f = e.target.files?.[0]; if (f) handlePDF(f);
            }} className="block w-full border rounded p-2 mt-1"/>
          </div>
          <div>
            <label className="text-sm font-medium">Parallel pages</label>
            <input type="number" min={1} max={6} value={concurrency}
                   onChange={e=>setConcurrency(Math.max(1,Math.min(6,parseInt(e.target.value||"3",10))))}
                   className="block w-28 border rounded p-2 mt-1"/>
            <p className="text-xs text-gray-500 mt-1">Higher = faster, but watch rate limits.</p>
          </div>
        </div>

        {/* Glossary */}
        <div className="mt-4">
          <label className="text-sm font-medium">Pinned Glossary (one per line: Marathi => English)</label>
          <textarea className="w-full h-28 border rounded p-2 font-mono text-xs"
            value={glossaryText} onChange={e=>setGlossaryText(e.target.value)} />
          <p className="text-xs text-gray-500 mt-1">Use to lock station names, localities, designations, etc.</p>
        </div>

        {/* Progress */}
        <div className="mt-6">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">Status</h2>
            <span className="text-xs text-gray-500">{stage.toUpperCase()}</span>
          </div>
          <div className="text-sm mt-1">{status}</div>
          <div className="w-full h-3 bg-gray-200 rounded mt-2 overflow-hidden">
            <div className="h-3 bg-blue-600 transition-all"
                 style={{ width: progress.total? `${(progress.done/progress.total)*100}%` : "0%" }} />
          </div>
          <div className="text-xs text-gray-600 mt-1">
            {progress.total ? `${progress.done}/${progress.total} pages · ETA ${etaFormatted}` : "—"}
          </div>
          <div className="h-28 overflow-auto border rounded p-2 text-xs bg-gray-50 mt-2">{log.map((l,i)=><div key={i}>• {l}</div>)}</div>
        </div>

        {/* Output */}
        <div className="mt-6">
          <h2 className="font-medium mb-2">Preview (Markdown)</h2>
          <textarea className="w-full h-72 border rounded p-2 font-mono text-sm"
            value={markdown} onChange={(e)=>setMarkdown(e.target.value)} />
        </div>

        <div className="mt-4 flex gap-3">
          <button disabled={!markdown || busy} onClick={downloadMarkdown}
            className="px-3 py-2 rounded bg-gray-800 text-white disabled:opacity-50">Download .md</button>
          <button disabled={!markdown || busy} onClick={downloadDocx}
            className="px-3 py-2 rounded bg-blue-600 text-white disabled:opacity-50">Download .docx</button>
        </div>
      </div>

      <footer className="text-xs text-gray-500">
        Unicode-safe; keeps sections & numbers exact. API key remains server-side.
      </footer>
    </main>
  );
}
