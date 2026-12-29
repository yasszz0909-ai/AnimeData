import { createClient } from "@libsql/client";

const dbUrl = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;

if (!dbUrl || !authToken) {
  throw new Error("TURSO_DATABASE_URL dan TURSO_AUTH_TOKEN wajib diisi lewat env");
}

console.log("Testing connection to:", dbUrl);

try {
  const client = createClient({ url: dbUrl, authToken });
  
  // Test basic query
  const result = await client.execute("SELECT 1 as test");
  console.log("Connection successful! Result:", JSON.stringify(result.rows[0]));
  
  // Check if our schema tables exist
  const tables = await client.execute(`
    SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name
  `);
  console.log("Existing tables/views:", JSON.stringify(tables.rows.map(r => ({name: r.name, type: r.type}))));
  
} catch (error) {
  console.error("Connection failed:", error);
  process.exit(1);
}
