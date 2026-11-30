# Uji mesin bersih (30 Nov 2026)

Tujuan: membuktikan bahwa proyek bisa dijalankan dari nol dengan satu perintah.

## Cara
Proyek disalin ke folder baru dengan spasi pada namanya (`...\Mesin Bersih Uji\HomeKlin`) TANPA `node_modules`, `.next`, `.venv`, `.local`, `.env`, `clips`, `test-results` dan tangkapan layar. Node sistem **disembunyikan dari PATH** (tidak ada `node`/`npm`), lalu dijalankan `python run.py --no-browser`. Folder salinan dihapus setelah uji.

## Hasil
| Tahap | Waktu kumulatif |
|---|---|
| [1/6] `.venv` dan `pip install -r requirements.txt` | 43 dtk |
| [2/6] Node tidak ada: dipasang lewat pip (`nodejs-wheel~=22.0`, sudah membawa npm) | 46 dtk |
| [3/6] `npm ci --no-audit --no-fund` (430 paket) | 71 dtk |
| [4/6] gateway, migrasi, seed data demo | 88 dtk |
| [5/6] `next build` | 116 dtk |
| [6/6] web menyala, URL dan akun demo dicetak | **117 dtk** (percobaan pertama: 115 dtk) |

Pemeriksaan setelah menyala: web `/` 200, gateway `/_local/health` 200, simulator `/health` 200, fraud `/health` 200; masuk sebagai `pelanggan@example.com` dengan kata sandi demo berhasil (token diterima).

Port sibuk: menjalankan `python run.py` kedua saat yang pertama hidup menampilkan pesan Indonesia yang jelas (daftar port yang dipakai dan perintah `netstat`/`taskkill`), tanpa traceback.

Di proyek asli: `python run.py reproduce` selesai 14 dtk (SHA-256 dataset cocok, angka non-latensi berbeda >1%: 0); `python run.py demo` selesai 14 dtk ("SEMUA TARGET TERCAPAI"); `python run.py test`: typecheck, vitest 123 berkas / 1271 tes, pytest 42 tes, semuanya lulus (sekitar 2 menit).

Catatan: Node sistem 22+ dipakai bila ada (lebih cepat); `requirements-node.txt` hanya dipasang otomatis oleh run.py ketika Node tidak ada. Pesan awal run.py yang masih berbahasa Inggris pada salinan pertama sudah diterjemahkan.
