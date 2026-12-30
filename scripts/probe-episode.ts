import { SourceHttpClient } from "../src/lib/animehub/source-http";

const url = process.argv[2];
if (!url) { console.error("url wajib"); process.exit(1); }
const client = new SourceHttpClient(0);
try {
  const html = await client.requestText(url, { headers: { referer: "https://oploverz.xin/" } });
  console.log("OK length", html.length);
} catch (e) {
  console.log("ERR", e instanceof Error ? e.message : e);
}
