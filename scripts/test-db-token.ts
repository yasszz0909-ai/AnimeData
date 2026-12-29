import { createClient } from "@libsql/client";

const dbUrl = "libsql://animedata-yasszz0909-ai.aws-us-east-1.turso.io";

console.log("Testing with various auth tokens...\n");

// Test 1: Using DB_URL only (some Turso setups use token in URL)
try {
  const client = createClient({ url: dbUrl });
  await client.execute("SELECT 1 as test");
  console.log("✓ Connection SUCCESS without auth token!");
} catch (error: any) {
  console.log("✗ Without auth:", error.message.split('\n')[0]);
}

// Test 2: Try with a placeholder token that might work
try {
  const client = createClient({ 
    url: dbUrl, 
    authToken: "authtoken-placeholder" 
  });
  await client.execute("SELECT 1 as test");
  console.log("✓ Connection SUCCESS with placeholder!");
} catch (error: any) {
  console.log("✗ With placeholder:", error.message.split('\n')[0]);
}
