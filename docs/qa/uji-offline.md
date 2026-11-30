# Uji offline (30 Nov 2026)

Tujuan: membuktikan bahwa HomeKlin berjalan penuh tanpa internet dan tidak ada yang keluar dari komputer.

## Cara
`python scripts/offline-proof.py` (Windows; hentikan run.py lain dulu). Skrip ini:

1. Menjalankan `python run.py --offline --deny-network --no-browser --rebuild`. Opsi `--deny-network` memasang penjaga jaringan di semua proses anak: `local/netguard.cjs` (Node: gateway, simulator, Next.js, seed) dan `local/netguard/sitecustomize.py` (Python: layanan fraud). Sambungan ke alamat selain loopback (127.0.0.0/8, ::1, localhost) ditolak dan dicatat di `.local/logs/netguard.log`; DNS ke nama luar ikut ditolak.
2. Memainkan skenario persona di browser sungguhan (`e2e/uas-persona.spec.ts`: daftar, bayar QRIS, VA, kartu 3DS, ditahan, disetujui admin, diblokir, webhook palsu 403, inbox) dan di dalamnya mengecek bahwa browser hanya menghubungi `localhost` dan `127.0.0.1`.
3. Selama skenario, tabel TCP (`netstat -ano`) dicuplik tiap detik untuk semua proses turunan run.py: tidak boleh ada sambungan ke alamat non-loopback.

Kontrol positif penjaga (di luar skenario): `node --require local/netguard.cjs` menolak `http://example.org` (DNS) dan `https://1.1.1.1` (connect); Python menolak `example.org` dan `8.8.8.8:53`, sedangkan 127.0.0.1 tetap boleh. Diuji juga di `tests_py/test_launcher.py`.

## Hasil
| Pemeriksaan | Hasil |
|---|---|
| Skenario persona | 9 dari 9 lulus |
| Cuplikan TCP proses run.py | 285 cuplikan ESTABLISHED, semuanya loopback; sambungan non-loopback: 0 |
| Penolakan penjaga jaringan | 0 baris di netguard.log |

Temuan yang sudah diperbaiki lewat uji ini: `next build` menghubungi `registry.npmjs.org` untuk memeriksa lockfile (ditolak penjaga). Sekarang `run.py` mengisi `NEXT_IGNORE_INCORRECT_LOCKFILE=1`, dan uji diulang dengan `--rebuild` sehingga build ikut tercakup.

`.env` lama (kunci cloud) tidak pernah dipakai: `run.py` mengosongkan setiap nama variabel yang ada di berkas `.env*` tetapi tidak ia isi sendiri (`shadow_dotenv`, diuji di `tests_py/test_launcher.py`), dan `scripts/seed.mjs local` tidak membaca `.env`.

Batas: penjaga bekerja di dalam proses Node dan Python yang dijalankan run.py; browser uji dibatasi lewat pemeriksaan host di spec, dan seluruh proses dipantau lewat tabel TCP.
