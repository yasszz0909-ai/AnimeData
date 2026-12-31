import assert from "node:assert/strict";
import { test } from "node:test";

import {
  normalizeAiringTime,
  titleKey,
  wibParts,
} from "../src/lib/animehub/schedule-utils";

const epoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);

test("wibParts memetakan hari & jam WIB dengan benar (0=Senin .. 6=Minggu)", () => {
  assert.deepEqual(wibParts(epoch("2026-01-01T00:00:00Z")), { day: 3, time: "07:00" });
  assert.deepEqual(wibParts(epoch("2026-01-01T18:00:00Z")), { day: 4, time: "01:00" });
  assert.deepEqual(wibParts(epoch("2026-01-04T16:59:00Z")), { day: 6, time: "23:59" });
  assert.deepEqual(wibParts(epoch("2026-01-04T17:00:00Z")), { day: 0, time: "00:00" });
  assert.deepEqual(wibParts(epoch("2026-01-05T12:34:59Z")), { day: 0, time: "19:34" });
});

test("wibParts selalu menghasilkan jam dua digit 00..23", () => {
  for (let hour = 0; hour < 24; hour += 1) {
    const base = epoch("2026-03-10T00:00:00Z") + hour * 3600;
    const { time } = wibParts(base);
    assert.match(time, /^([01]\d|2[0-3]):[0-5]\d$/);
  }
});

test("titleKey menormalkan judul untuk pencocokan", () => {
  assert.equal(titleKey("One Piece"), titleKey("  one   PIECE  "));
  assert.equal(titleKey("Shingeki no Kyojin: Final Season"), "shingeki no kyojin final season");
  assert.equal(titleKey("Kimetsu no Yaiba Sub Indo"), "kimetsu no yaiba");
  assert.equal(titleKey("Pokémon (2023)"), "pokemon 2023");
  assert.equal(titleKey("!!!"), "");
  // Judul Jepang tidak boleh menyisakan angka saja (dulu "第2クール" -> "2").
  assert.equal(titleKey("嘆きの亡霊は引退したい 第2クール"), "");
  assert.equal(titleKey("転生したらスライムだった件 第4期"), "");
  assert.notEqual(titleKey("Odekake Kozame Season 2"), "2");
});

test("normalizeAiringTime menerima format valid dan menolak yang tidak valid", () => {
  assert.equal(normalizeAiringTime("7:5"), null);
  assert.equal(normalizeAiringTime("07:05"), "07:05");
  assert.equal(normalizeAiringTime("7:05"), "07:05");
  assert.equal(normalizeAiringTime("24:00"), null);
  assert.equal(normalizeAiringTime("12:60"), null);
  assert.equal(normalizeAiringTime(null), null);
  assert.equal(normalizeAiringTime(""), null);
});
