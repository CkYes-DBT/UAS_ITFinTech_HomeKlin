"""[BARU, di luar praktikum] skenario analis (praktikum tidak punya demo).
Demo persona: Rani, analis risiko pembayaran HomeKlin. `python -m fraud.demo`

Memakai layanan sungguhan lewat HTTP di FRAUD_URL (default http://127.0.0.1:54340); bila tidak berjalan, layanan
dinyalakan di dalam proses ini. Mencetak langkah, hasil, dan metrik keberhasilan yang diukur, lalu tabel Bagian 3 (praktikum vs lanjutan) yang dihitung ulang.
`--cepat` melewati penghitungan ulang Bagian 3.
"""
from __future__ import annotations

import http.client
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

import numpy as np
import pandas as pd

from . import advanced as A
from . import data

SKENARIO = Path(__file__).resolve().parent / "scenarios.json"
N_FRAUD, N_SAH = 200, 3000
TARGET = dict(recall=0.80, antrean_review_per_60rb=600, p95_ms=50.0)


class Klien:
    def __init__(self, url: str):
        u = urlparse(url)
        self.host, self.port = u.hostname, u.port or 80
        self.c = http.client.HTTPConnection(self.host, self.port, timeout=10)

    def minta(self, metode, path, obj=None):
        body = None if obj is None else json.dumps(obj)
        self.c.request(metode, path, body=body, headers={"Content-Type": "application/json"} if body else {})
        r = self.c.getresponse()
        return r.status, json.loads(r.read() or b"{}")


def rp(x):
    return "Rp{:,.0f}".format(x).replace(",", ".")


def main() -> int:
    url = os.environ.get("FRAUD_URL", "http://127.0.0.1:54340")
    k = Klien(url)
    srv = None
    try:
        k.minta("GET", "/health")
    except OSError:
        from . import service
        print(f"[demo] layanan di {url} tidak berjalan; menyalakan di dalam proses ini...")
        u = urlparse(url)
        srv, _ = service.jalankan_di_thread(u.port or 54340)
        k = Klien(url)

    print("=" * 78)
    print("Persona: Rani, analis risiko pembayaran HomeKlin")
    print("Tujuan: memastikan pesanan sah lolos cepat, pesanan berisiko tertahan, dan antrean review muat di kapasitas tim.")
    print("=" * 78)
    gagal = []

    print("\nLangkah 1. Rani memeriksa layanan skor")
    st, h = k.minta("GET", "/health")
    print(f"  GET /health -> {st} | model {h['model_version']} | {h['model_status']}")

    print("\nLangkah 2. Rani mencoba skenario pesanan HomeKlin")
    sk = json.loads(SKENARIO.read_text(encoding="utf-8"))["skenario"]
    cocok = 0
    for s in sk:
        st, r = k.minta("POST", "/score", s["request"])
        ok = r["decision"] in s["expected"]
        cocok += ok
        alasan = ", ".join(f"{a['feature']}(+{a['impact']})" for a in r["reasons"][:3]) or "-"
        print(f"  [{'OK ' if ok else 'BEDA'}] {s['nama'][:62]:62s} -> {r['decision']:6s} skor {r['score']:.4f} | alasan: {alasan}")
    print(f"  Skenario sesuai harapan: {cocok}/{len(sk)}")
    if cocok < len(sk):
        gagal.append("skenario")

    print("\nLangkah 3. Rani memutar ulang transaksi uji (sampel berstrata, dibobot ke 60.000 transaksi)")
    df = data.load()
    _, _, idx_te = A.buat_split(df)
    te = df.iloc[idx_te]
    fr, sah = te[te.is_fraud == 1], te[te.is_fraud == 0]
    sampel = pd.concat([fr.sample(N_FRAUD, random_state=1), sah.sample(N_SAH, random_state=1)])
    w = np.where(sampel.is_fraud.values == 1, len(fr) / N_FRAUD, len(sah) / N_SAH)
    lat, kode, kolom = [], [], ["channel"] + A.P.RAW_NUM
    for _, row in sampel.iterrows():
        req = {c: (row[c] if c == "channel" else float(row[c])) for c in kolom}
        for c in ("hour", "new_device", "new_beneficiary", "txn_count_1h", "txn_count_24h", "failed_login_24h"):
            req[c] = int(req[c])
        t = time.perf_counter()
        st, r = k.minta("POST", "/score", req)
        lat.append((time.perf_counter() - t) * 1000)
        kode.append(A.P.KODE.index(r["decision"]) if st == 200 else -1)
    kode, y, amt = np.array(kode), sampel.is_fraud.values, sampel.amount.values
    alert = kode > 0
    recall = float((w * (alert & (y == 1))).sum() / (w * (y == 1)).sum())
    antrean = float((w * (kode == 1)).sum())
    blok_baik = float((w * ((kode == 2) & (y == 0))).sum())
    tanpa = float((w * (y == 1) * amt).sum())
    lolos = float((w * ((~alert) & (y == 1)) * amt).sum())
    p95 = float(np.percentile(lat, 95))
    print(f"  {len(sampel)} permintaan sungguhan ke {url}")
    print(f"  Fraud tertangkap (review/block): {recall*100:.1f}%  (target >= {TARGET['recall']*100:.0f}%)")
    print(f"  Kerugian fraud tanpa model: {rp(tanpa)} -> dengan model: {rp(lolos)} (hemat {rp(tanpa - lolos)})")
    print(f"  Antrean review per 60.000 transaksi: {antrean:.0f}  (kapasitas {TARGET['antrean_review_per_60rb']})")
    print(f"  Pelanggan sah diblokir per 60.000 transaksi: {blok_baik:.0f}")
    print(f"  Latensi klien p50/p95: {np.percentile(lat, 50):.1f} / {p95:.1f} ms  (target p95 < {TARGET['p95_ms']:.0f} ms)")
    if recall < TARGET["recall"]:
        gagal.append("recall")
    if antrean > TARGET["antrean_review_per_60rb"]:
        gagal.append("antrean")
    if p95 >= TARGET["p95_ms"]:
        gagal.append("latensi")

    print("\nLangkah 4. Rani menguji masukan tidak sah dan data pribadi")
    uji = [("bidang email (PII)", dict(sk[0]["request"], email="rani@example.com")), ("channel tidak dikenal", dict(sk[0]["request"], channel="Tunai")),
           ("nominal negatif", dict(sk[0]["request"], amount=-5)), ("bidang hilang", {"amount": 1000})]
    ditolak = 0
    for nama, req in uji:
        st, r = k.minta("POST", "/score", req)
        ditolak += st == 422
        print(f"  {nama:24s} -> HTTP {st}")
    if ditolak != len(uji):
        gagal.append("validasi")

    print("\nLangkah 5. Rani membaca metrik layanan")
    st, m = k.minta("GET", "/metrics")
    print(f"  requests: {m['requests']} | latensi layanan p95 {m['latency_ms']['p95']} ms")

    print("\nRingkasan: " + ("SEMUA TARGET TERCAPAI" if not gagal else "GAGAL: " + ", ".join(gagal)))
    if srv:
        srv.shutdown()
        srv.server_close()
    return 1 if gagal else 0


if __name__ == "__main__":
    sys.exit(main())
