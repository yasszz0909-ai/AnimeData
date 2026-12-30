import { chromium } from "playwright";

const targets = [
  "https://otakudesu.host/",
  "https://kuronime.sbs/",
  "https://v21.kuramanime.bet/",
];

const browser = await chromium.launch();
for (const url of targets) {
  const ctx = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    locale: "id-ID",
  });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(6000);
    const title = await page.title();
    const html = await page.content();
    console.log(`${url} status=${res?.status()} title=${title} len=${html.length}`);
    console.log(html.replace(/\s+/g, " ").slice(0, 200));
  } catch (error) {
    console.log(`${url} error=${error instanceof Error ? error.message : String(error)}`);
  }
  await ctx.close();
}
await browser.close();
