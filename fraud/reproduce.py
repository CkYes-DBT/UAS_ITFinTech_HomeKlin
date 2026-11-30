"""[UBAHAN PRAKTIKUM] Praktikum: 01, 02, 03 dijalankan terpisah dan dibandingkan dengan mata. Di sini satu perintah menjalankan ketiganya, membandingkan angka
(toleransi 1%, kode keluar 1 bila beda) dan menambah Bagian 3 [BARU].

`python run.py reproduce`: semua langkah praktikum diulang dan dibandingkan dengan angka praktikum, lalu Bagian 3.

  Langkah 01  dataset (01_generate_dataset.py): dibangkitkan ulang dari seed 42, SHA-256 dicocokkan (tidak butuh CSV).
  Langkah 02  eksperimen (02_experiment.py): tabel metrik | praktikum | ulang | selisih % | status (toleransi 1%).
  Langkah 03  grafik (03_charts): chart_pr.png dan chart_cost.png ditulis ulang ke docs/hasil; titik kerja aturan dihitung.
  Langkah 04  Bagian 3: kebijakan praktikum vs lanjutan dihitung ulang dari nol (bukan dibaca dari berkas) dan dicetak,
              lalu dicocokkan dengan docs/hasil/hasil_lanjutan.json (toleransi 1%).

Keluar dengan kode 1 bila ada langkah yang angkanya beda >1% (latensi tidak dihitung: bergantung mesin).
`--cepat` melewati langkah 04 (sekitar 40 detik lebih singkat).
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

from . import baseline, data

HASIL = Path(__file__).resolve().parent / "praktikum_hasil.json"
TOLERANSI = 0.01


def ratakan(d: dict, awal: str = "") -> dict:
    out = {}
    for k, v in d.items():
        kunci = f"{awal}{k}"
        if isinstance(v, dict):
            out.update(ratakan(v, kunci + "."))
        else:
            out[kunci] = v
    return out


def bandingkan(ref: dict, baru: dict):
    """Kembalikan baris (metrik, ref, baru, selisih%, status) dan jumlah kegagalan non-latensi."""
    baris, gagal = [], 0
    for k, a in ref.items():
        b = baru.get(k)
        latensi = k.startswith("lat_")
        if b is None:
            baris.append((k, a, None, None, "HILANG"))
            gagal += 0 if latensi else 1
            continue
        sel = 0.0 if a == b else (abs(b - a) / abs(a) * 100 if a else float("inf"))
        if latensi:
            status = "latensi (tergantung mesin)"
        elif sel < TOLERANSI * 100:
            status = "OK"
        else:
            status = "BEDA"
            gagal += 1
        baris.append((k, a, b, sel, status))
    return baris, gagal


def _cetak_tabel(baris):
    print(f"{'metrik':28s} {'praktikum':>18s} {'ulang':>18s} {'selisih %':>10s}  status")
    for k, a, b, s, st in baris:
        fb = "-" if b is None else f"{b:.6g}"
        fs = "-" if s is None else f"{s:.4f}"
        print(f"{k:28s} {a:18.6g} {fb:>18s} {fs:>10s}  {st}")


def langkah_01():
    t = time.perf_counter()
    df = data.generate()
    cocok = data.csv_sha256(df) == data.expected_checksum()
    print(f"[01 dataset]    dibangkitkan ulang dari seed {data.SEED}: {len(df)} baris, fraud {df.is_fraud.mean()*100:.3f}%, "
          f"SHA-256 {'cocok' if cocok else 'BEDA'} dengan praktikum ({time.perf_counter()-t:.1f} dtk)")
    return df, 0 if cocok else 1


def langkah_02(df):
    ref = ratakan(json.loads(HASIL.read_text(encoding="utf-8")))
    res, obj = baseline.jalankan(df, return_objek=True)
    baris, gagal = bandingkan(ref, ratakan(res))
    print("\n[02 eksperimen] angka praktikum vs ulang")
    _cetak_tabel(baris)
    print(f"Angka non-latensi yang berbeda >1%: {gagal}")
    return res, obj, gagal


def langkah_03(res, obj):
    from . import charts
    berkas = charts.grafik_praktikum(res, obj)
    ada = all(p.exists() and p.stat().st_size > 1000 for p in berkas)
    r = res["rule"]
    print(f"\n[03 grafik]     {' + '.join(p.name for p in berkas)} ditulis ke {berkas[0].parent} ({'OK' if ada else 'GAGAL'})")
    print(f"                titik kerja aturan (dihitung): recall {r['rec']:.4f}, presisi {r['prec']:.4f}, TP {r['tp']}, FP {r['fp']}, FN {r['fn']}")
    return 0 if ada else 1


def langkah_04():
    from . import advanced, evaluasi
    t = time.perf_counter()
    print("\n[04 Bagian 3]   menghitung ulang kebijakan praktikum vs lanjutan (sekitar 40 detik) ...")
    res = evaluasi.jalankan(simpan=False)
    evaluasi.cetak_ringkasan(res)
    gagal = 0
    if advanced.HASIL_JSON.exists():
        simpan = json.loads(advanced.HASIL_JSON.read_text(encoding="utf-8"))["kebijakan"]
        for nama, r in res["kebijakan"].items():
            for m in ("biaya_nominal_nyata", "recall", "alert"):
                a, b = simpan[nama][m], r[m]
                if abs(b - a) > TOLERANSI * abs(a) + 1e-9:
                    gagal += 1
                    print(f"  BEDA {nama}.{m}: berkas {a:.6g} vs hitung ulang {b:.6g}")
    print(f"[04 Bagian 3]   dicocokkan dengan docs/hasil/hasil_lanjutan.json: {'OK' if not gagal else str(gagal) + ' angka BEDA >1%'} ({time.perf_counter()-t:.0f} dtk)")
    return gagal


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    df, g1 = langkah_01()
    res, obj, g2 = langkah_02(df)
    g3 = langkah_03(res, obj)
    g4 = 0 if "--cepat" in argv else langkah_04()
    print("\n=== Ringkasan reproduce ===")
    for nama, g in (("01 dataset", g1), ("02 eksperimen", g2), ("03 grafik", g3), ("04 Bagian 3", g4)):
        if nama.startswith("04") and "--cepat" in argv:
            print(f"  {nama:<14s} dilewati (--cepat)")
        else:
            print(f"  {nama:<14s} {'OK' if g == 0 else 'GAGAL'}")
    total = g1 + g2 + g3 + g4
    print("HASIL: " + ("SEMUA LANGKAH COCOK dengan praktikum." if total == 0 else f"ADA KETIDAKCOCOKAN ({total}); lihat baris BEDA di atas."))
    return 1 if total else 0


if __name__ == "__main__":
    sys.exit(main())
