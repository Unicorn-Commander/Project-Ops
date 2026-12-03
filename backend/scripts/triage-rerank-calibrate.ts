/**
 * PO-TRIAGE-RERANK-FB-1 step 1: calibrate the reranker fallback bar.
 *
 * Input: a JSONL file, one object per line:
 *   { "text": string, "candidates": string[] ("<number>: <title>"),
 *     "truth": string | null }  // project number a human approved, null = none
 *
 * For each line it calls the reranker exactly the way the non-org-route
 * branch of TriageService.rerank does (same INFINITY_RERANK_URL env and
 * default, same INFINITY_RERANK_MODEL env and default, same body shape and
 * top_n), takes the top result's score and whether its candidate number
 * equals truth, then prints the threshold table as JSON on stdout.
 *
 * Run (no DB, host with LAN access to the reranker only):
 *   npx ts-node scripts/triage-rerank-calibrate.ts /path/to/approved.jsonl
 */
import { readFileSync } from 'fs';
import { buildCalibrationTable, type CalibrationSample } from '../src/triage/rerank-calibration';

type CalibrateLine = {
  text: string;
  candidates: string[];
  truth: string | null;
};

// Same env names and defaults as TriageService.rerankUrl / rerankModel.
const RERANK_URL_DEFAULT = 'http://198.51.100.14:8083';
const RERANK_MODEL_DEFAULT = 'BAAI/bge-reranker-v2-m3';

function candidateNumber(doc: string): string {
  const i = doc.indexOf(':');
  return (i >= 0 ? doc.slice(0, i) : doc).trim();
}

async function rerankTop(line: CalibrateLine): Promise<CalibrationSample> {
  const url = process.env.INFINITY_RERANK_URL ?? RERANK_URL_DEFAULT;
  const model = process.env.INFINITY_RERANK_MODEL ?? RERANK_MODEL_DEFAULT;
  const res = await fetch(`${url}/rerank`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      query: line.text,
      documents: line.candidates,
      top_n: Math.min(4, line.candidates.length),
    }),
  });
  if (!res.ok) throw new Error(`rerank upstream status=${res.status}`);
  const data: any = await res.json();
  const results: any[] = data.results ?? [];
  if (results.length === 0) return { score: 0, correct: false };
  const top = results[0];
  const doc = line.candidates[top.index] ?? '';
  const correct = line.truth !== null && candidateNumber(doc) === line.truth;
  return { score: top.relevance_score ?? 0, correct };
}

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: ts-node scripts/triage-rerank-calibrate.ts <input.jsonl>');
    process.exitCode = 1;
    return;
  }
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as CalibrateLine);
  const samples: CalibrationSample[] = [];
  for (const line of lines) samples.push(await rerankTop(line));
  console.log(JSON.stringify(buildCalibrationTable(samples), null, 2));
}

main().catch((err) => {
  console.error(`triage-rerank-calibrate failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
