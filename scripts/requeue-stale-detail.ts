import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();
const now = Date.now();
const res = await client.execute({
  sql: `UPDATE jobs SET status='QUEUED', lease_owner=NULL, lease_until=NULL, updated_at=?
        WHERE status='RUNNING' AND type='detail' AND lease_until IS NOT NULL AND lease_until <= ?`,
  args: [now, now],
});
console.log(`Job detail kedaluwarsa dikembalikan ke QUEUED: ${res.rowsAffected}`);
client.close();
