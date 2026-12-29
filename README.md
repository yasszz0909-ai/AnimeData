# AnimeHub Collector

Repo ini adalah pengumpul, verifikasi metadata, dan verifikasi stream anime Sub Indo untuk YasHub. YasHub membaca katalog dan data pemutaran langsung dari Turso (libSQL); repo ini tidak berjalan di dalam aplikasi YasHub.

Status saat ini:

- Sumber aktif: **Otakudesu, Kuronime, Kuramanime, Oploverz, Samehadaku**.
- Antrean dan penyimpanan: **Turso (libSQL)**.
- Worker: GitHub Actions (manual) dan bisa dijalankan lokal lewat `npx tsx src/worker.ts`.
- Aturan publikasi: anime baru tampil sebagai `PLAYABLE` kalau metadata wajib terisi dan minimal satu episode reguler sudah lolos verifikasi. Anime `UPCOMING` tampil sebagai `COMING_SOON`. Data sensitif sumber tidak pernah dikirim ke browser.

## Alur

1. Worker mengambil job `discover`, membaca halaman sumber, kemudian membuat job `detail`.
2. Job `detail` mengambil metadata dan daftar episode, lalu membuat job `verify`.
3. Job `verify` membuka halaman episode, menemukan embed, mengekstrak URL media, dan membaca sebagian kecil byte video untuk memastikan stream benar-benar bisa diputar.
4. Turso menghitung ulang status publikasi berdasarkan metadata dan status episode.
5. YasHub membaca katalog langsung dari Turso. Pemutaran memakai route stream server-side yang meminta URL media dari database; browser hanya menerima ID stream internal.

Semua data sumber (URL halaman, URL media, header) hanya disimpan untuk kebutuhan collector dan pemutaran. Query katalog publik tidak mengembalikannya.

## Menyiapkan Turso

1. Buat database di <https://turso.tech> dan ambil `TURSO_DATABASE_URL` (`libsql://...`) beserta auth token-nya.
2. Isi env lokal dan/atau tambahkan GitHub → Settings → Secrets and variables → Actions:

   - `TURSO_DATABASE_URL`
   - `TURSO_AUTH_TOKEN`
   - `COLLECTOR_TOKEN`

3. Set `ANIMEHUB_DATABASE=turso` (worker sekarang hanya mendukung Turso).
4. Set `YASHUB_PLAYBACK_TOKEN` dengan nilai yang sama di environment Vercel project YasHub.

Jangan pernah mengirim token lewat chat atau commit.

## Menjalankan worker

```bash
cp .env.example .env
# isi TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, COLLECTOR_TOKEN, YASHUB_PLAYBACK_TOKEN
npx tsx src/worker.ts
```

`MAX_DISCOVERY_PAGE` membatasi jumlah halaman yang ditelusuri. Total job per eksekusi dibatasi `WORKER_MAX_JOBS` (maksimal waktu `WORKER_MAX_RUNTIME_MS`).

## Pengembangan lokal

```bash
npm install
npm run typecheck
npm test
```

## Keamanan

- `COLLECTOR_TOKEN` hanya dipakai worker untuk mutasi antrean/ingestion.
- `YASHUB_PLAYBACK_TOKEN` hanya dipakai server YasHub untuk meminta URL pemutaran.
- Browser menerima ID stream internal, bukan URL media atau nama server.
- Jangan menonaktifkan pengecekan token pada mutasi collector.
