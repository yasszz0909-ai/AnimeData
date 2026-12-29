import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const id = process.argv[2];
if (!id) throw new Error("Pemakaian: npx tsx scripts/job-payload.ts <jobId>");
const client = createAnimeHubTursoClient();
const res = await client.execute({
  sql: `SELECT id, type, source_key, status, attempts, last_error, payload FROM jobs WHERE id = ?`,
  args: [id],
});
for (const row of res.rows) {
  console.log(JSON.stringify(row, null, 2));
}
client.close();
