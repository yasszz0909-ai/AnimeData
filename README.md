# AnimeHub Collector

Repo ini adalah pengumpul, verifikasi metadata, dan verifikasi stream anime Sub Indo untuk YasHub. YasHub hanya membaca hasilnya dari Convex; repo ini tidak berjalan di dalam aplikasi YasHub.

Status saat ini:

- Sumber aktif: **Otakudesu** (discovery, detail, resolusi stream).
- Antrean dan penyimpanan: **Convex**.
- Worker: **GitHub Actions**, tiap 15 menit dan bisa dijalankan manual.
- Target sumber berikutnya: Kuronime, Oploverz, Samehadaku, Kuramanime.
- Aturan publikasi: anime baru tampil sebagai `PLAYABLE` kalau semua episode yang diketahui sudah lolos verifikasi byte video. Anime `UPCOMING` tampil sebagai `COMING_SOON`. Data sensitif sumber tidak pernah dikirim ke browser.

## Alur

1. Worker mengambil job `discover`, membaca halaman sumber, kemudian membuat job `detail`.
2. Job `detail` mengambil metadata dan daftar episode, lalu membuat job `verify`.
3. Job `verify` membuka halaman episode, menemukan embed, mengekstrak URL media, dan membaca sebagian kecil byte video untuk memastikan stream benar-benar bisa diputar.
4. Convex menghitung ulang status publikasi berdasarkan metadata dan status episode.
5. YasHub membaca katalog dengan query publik Convex. Pemutaran memakai `playback.getStream` yang dilindungi token server-ke-server.

Semua data sumber (URL halaman, URL media, header) hanya disimpan untuk kebutuhan collector dan pemutaran. Query katalog publik tidak mengembalikannya.

## Menyiapkan Convex

> Penting: deployment harus **cloud**, bukan anonymous lokal. Kalau `.env.local` berisi `CONVEX_URL=http://127.0.0.1:3210`, worker GitHub Actions tidak akan bisa terhubung. Login dulu lewat `npx convex login` sebelum membuat deployment.

1. Login dan buat deployment cloud Convex di folder ini:

   ```bash
   npx convex login
   npx convex dev --once
   ```

   Langkah ini juga membuat tipe di `convex/_generated/`. Pastikan `CONVEX_URL` yang dihasilkan diawali `https://`.

2. Set dua token di deployment Convex. Gunakan nilai acak panjang dan berbeda. Jangan menaruh token di repo.

   ```bash
   npx convex env set COLLECTOR_TOKEN "<token-pemilik-worker>"
   npx convex env set YASHUB_PLAYBACK_TOKEN "<token-server-yashub>"
   ```

3. Ambil URL deployment (`https://<nama>.convex.cloud`).

4. Di GitHub → Settings → Secrets and variables → Actions, tambahkan:

   - `CONVEX_URL`: URL deployment Convex.
   - `COLLECTOR_TOKEN`: sama dengan `COLLECTOR_TOKEN` di Convex.

Jangan pernah mengirim token lewat chat atau commit.

## Menjalankan worker

Setelah secret tersedia, jalankan workflow **AnimeHub Collector** dari tab Actions, atau tunggu jadwal 15 menit. Worker otomatis membuat job halaman awal Otakudesu (`ongoing` dan `completed`) jika belum ada.

Test manual dari mesin lokal:

```bash
cp .env.example .env
# isi CONVEX_URL dan COLLECTOR_TOKEN, lalu:
npx tsx src/worker.ts
```

`MAX_DISCOVERY_PAGE` membatasi jumlah halaman yang ditelusuri (default 240). Total 400 job diproses per eksekusi worker, dan waktu maksimal 5,5 jam.

## Pengembangan lokal

```bash
npm install
npm run typecheck
npx tsx scripts/smoke-otakudesu.ts
npx tsx scripts/smoke-otakudesu-play.ts
```

`smoke-otakudesu-play.ts` membuktikan metadata dan stream nyata (membaca sebagian byte video). Gunakan dengan hemat.

## Catatan kapasitas

Free tier Convex saat ini 0,5 GB database. Jangan menyimpan file video di Convex; yang disimpan hanya metadata, URL, header, dan hasil verifikasi. Kelima sumber dapat menambah jumlah data, jadi pantau pemakaian database dan I/O.

## Keamanan

- `COLLECTOR_TOKEN` hanya dipakai worker untuk mutasi antrean/ingestion.
- `YASHUB_PLAYBACK_TOKEN` hanya dipakai server YasHub untuk meminta URL pemutaran.
- Browser menerima ID stream internal, bukan URL media atau nama server.
- Jangan menonaktifkan pengecekan token pada mutasi collector.
