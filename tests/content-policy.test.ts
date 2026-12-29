import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyContentPolicy } from "../src/lib/animehub/content-policy";

test("hentai and explicit adult genres are hard-blocked", () => {
  for (const genre of [
    "Hentai",
    "Adult",
    "R-18+",
    "18+",
    "NSFW",
    "Erotika",
    "Dewasa",
  ]) {
    assert.equal(
      classifyContentPolicy({ title: "Contoh", genres: [genre] }).blocked,
      true,
      `genre ${genre} harus diblokir`
    );
  }
});

test("ecchi and non-adult genres are not classified as hentai", () => {
  for (const genre of ["Ecchi", "Action", "Romance", "Mystery"]) {
    assert.equal(
      classifyContentPolicy({ title: "Contoh", genres: [genre] }).blocked,
      false,
      `genre ${genre} tidak boleh diblokir`
    );
  }
});
