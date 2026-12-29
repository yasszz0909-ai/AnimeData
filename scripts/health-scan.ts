/**
 * AnimeData health scan (read-only).
 *
 * Usage:
 *   npx tsx scripts/health-scan.ts
 *   npx tsx scripts/health-scan.ts --strict   # exit 1 jika ada anomali kritis
 *
 * Output:
 *   .health/health-scan.json
 *   .health/health-scan-summary.md
 */
import { appendFile, mkdir, writeFile } from "node:fs/promises";

import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import {
  findingsToMarkdown,
  scanAnomalies,
  summarizeFindings,
} from "./lib/doctor";

const sampleLimit = Math.max(0, Number(process.env.HEALTH_SAMPLE_LIMIT ?? 5));
const strict =
  process.argv.includes("--strict") || process.env.HEALTH_STRICT === "1";

async function main() {
  const client = createAnimeHubTursoClient();
  try {
    const findings = await scanAnomalies(client, { sampleLimit });
    const summary = summarizeFindings(findings);
    const result = {
      scannedAt: new Date().toISOString(),
      summary,
      findings,
    };

    await mkdir(".health", { recursive: true });
    await writeFile(
      ".health/health-scan.json",
      JSON.stringify(result, null, 2),
    );
    const markdown = findingsToMarkdown(findings);
    await writeFile(".health/health-scan-summary.md", markdown);

    console.log(markdown);
    console.log(JSON.stringify(summary, null, 2));

    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
    }

    if (strict && summary.critical > 0) {
      console.error("::error::Anomali kritis ditemukan pada health scan");
      process.exitCode = 1;
    }
  } finally {
    client.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
