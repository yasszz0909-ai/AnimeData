import { chromium } from "playwright";

const targets = ["https://v21.kuramanime.bet/"];

const browser = await chromium.launch({
  headless: process.env.HEADLESS !== "0",
  args: ["--disable-blink-features=AutomationControlled"],
});
for (const url of targets) {
  const ctx = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    locale: "id-ID",
    timezoneId: "Asia/Jakarta",
    viewport: { width: 1366, height: 768 },
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    let title = await page.title();
    for (let i = 0; i < 15 && /Tunggu sebentar|Just a moment/i.test(title); i += 1) {
      await page.waitForTimeout(3000);
      title = await page.title();
      console.log(`  tunggu ${i + 1}: ${title}`);
    }
    const html = await page.content();
    console.log(`${url} status=${res?.status()} title=${title} len=${html.length}`);
    console.log(html.replace(/\s+/g, " ").slice(0, 300));
    if (!/Tunggu sebentar|Attention Required/i.test(title)) {
      await ctx.storageState({ path: "/tmp/storageState.json" });
      console.log("storage state tersimpan");
      const links = await page.$$eval("a[href*='/anime/']", (els) =>
        els.slice(0, 5).map((el) => el.getAttribute("href"))
      );
      console.log("contoh link:", links.join(", "));
    }
  } catch (error) {
    console.log(`${url} error=${error instanceof Error ? error.message : String(error)}`);
  }
  await ctx.close();
}
await browser.close();
