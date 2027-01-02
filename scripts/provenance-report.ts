/**
 * Laporan provenance metadata: field mana diisi oleh sumber apa.
 * Dipakai di enrich-loop untuk audit kelengkapan per sumber.
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const client = createAnimeHubTursoClient();
await ensureTursoSchema(client);

const grouped = await client.execute(
  `SELECT source, field, COUNT(*) AS n
   FROM metadata_provenance
   GROUP BY 1, 2
   ORDER BY 3 DESC`,
);
const total = await client.execute(`SELECT COUNT(*) AS n FROM metadata_provenance`);

console.log(
  JSON.stringify({
    total: Number((total.rows[0] as unknown as { n: number } | undefined)?.n ?? 0),
    rows: (grouped.rows as unknown as Array<{ source: string; field: string; n: number }>).map(
      (row) => ({ source: row.source, field: row.field, n: Number(row.n) }),
    ),
  }),
);

client.close();
