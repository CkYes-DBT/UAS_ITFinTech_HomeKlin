"""Evaluasi Bagian 3: kebijakan praktikum vs lanjutan pada 60.000 baris uji yang sama, bootstrap, sensitivitas, laporan.

[BARU, di luar praktikum] (evaluasi 02_experiment.py dibangun ulang dengan bootstrap; fungsi yang meminjam logika praktikum ditandai [UBAHAN PRAKTIKUM]).
Fungsi publik dipanggil lewat fraud.advanced (jalankan, cetak_ringkasan).
"""
from __future__ import annotations

import json
import time

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score, roc_auc_score

from . import advanced as A
from . import baseline, data
from . import pipeline as P

N_BOOT = A.N_BOOT


# ------------------------------------------------------------------ kebijakan & metrik
def grid_ambang(skor) -> np.ndarray:
    """Grid ambang seperti praktikum: kuantil .90-.9999 dari skor."""
    return np.unique(np.quantile(skor, np.linspace(.90, .9999, 400)))


def kode_ambang(skor, thr) -> np.ndarray:
    """Kebijakan praktikum: skor >= ambang -> ditandai (dianggap review), selain itu allow."""
    return (np.asarray(skor) >= thr).astype(int)


# [UBAHAN PRAKTIKUM] rumus biaya praktikum: FP x Rp25.000 + FN x rata-rata nominal fraud; sama persis, dijadikan fungsi agar dipakai tiap kebijakan.
def biaya_def1(kode, y, avg_fraud, c_fp=baseline.C_FP):
    """Definisi biaya praktikum: FP * 25.000 + FN * rata-rata nominal fraud."""
    alert = np.asarray(kode) > 0
    return float((alert & (y == 0)).sum() * c_fp + (~alert & (y == 1)).sum() * avg_fraud)


# [UBAHAN PRAKTIKUM] pencarian ambang praktikum (kuantil skor, biaya minimum); yang berubah: dipanggil pada data validasi, bukan data uji.
def pilih_ambang(skor, y, amount, fungsi_biaya):
    thrs = grid_ambang(skor)
    biaya = np.array([fungsi_biaya(kode_ambang(skor, t), y, amount) for t in thrs])
    return float(thrs[int(biaya.argmin())]), thrs, biaya


def baris_kebijakan(kode, y, amount, avg_fraud, c_review=P.C_REVIEW, c_block=P.C_BLOCK_GOOD) -> dict:
    """Vektor per baris (untuk metrik dan bootstrap)."""
    kode, y, amount = np.asarray(kode), np.asarray(y), np.asarray(amount, float)
    alert = kode > 0
    return dict(
        biaya1=((alert & (y == 0)) * baseline.C_FP + (~alert & (y == 1)) * avg_fraud),
        biaya2=P.biaya_nyata(kode, amount, y, c_review, c_block),
        tp=(alert & (y == 1)).astype(float), alert=alert.astype(float), fraud=(y == 1).astype(float),
        hilang=(~alert & (y == 1)) * amount, review=(kode == 1).astype(float), block=(kode == 2).astype(float),
        blok_baik=((kode == 2) & (y == 0)).astype(float))


def ringkas(v: dict, w=None) -> dict:
    w = np.ones(len(v["alert"])) if w is None else w
    s = {k: float(w @ a) for k, a in v.items()}
    return dict(biaya_def_praktikum=s["biaya1"], biaya_nominal_nyata=s["biaya2"], recall=s["tp"] / s["fraud"],
                presisi=s["tp"] / max(s["alert"], 1e-9), fraud_hilang_rp=s["hilang"], alert=s["alert"],
                review=s["review"], block=s["block"], blokir_pelanggan_baik=s["blok_baik"])


def bootstrap(vektor: dict, n_boot=N_BOOT, seed=0, referensi="lanjutan"):
    """Bootstrap baris uji (indeks sama untuk semua kebijakan -> selisih berpasangan). CI 95% persentil."""
    n = len(next(iter(vektor.values()))["alert"])
    rng = np.random.default_rng(seed)
    hasil = {k: [] for k in vektor}
    selisih = {k: [] for k in vektor}
    for _ in range(n_boot):
        w = np.bincount(rng.integers(0, n, n), minlength=n).astype(float)
        r = {k: ringkas(v, w) for k, v in vektor.items()}
        for k in vektor:
            hasil[k].append(r[k])
            selisih[k].append(r[k]["biaya_nominal_nyata"] - r[referensi]["biaya_nominal_nyata"])
    out = {}
    for k in vektor:
        ci = {m: [float(np.percentile([h[m] for h in hasil[k]], 2.5)), float(np.percentile([h[m] for h in hasil[k]], 97.5))]
              for m in hasil[k][0]}
        out[k] = dict(ci95=ci, selisih_biaya_vs_lanjutan_ci95=[float(np.percentile(selisih[k], 2.5)), float(np.percentile(selisih[k], 97.5))])
    return out


def tabel_reliabilitas(p, y, edges=A.EDGES_ECE):
    p, y = np.asarray(p), np.asarray(y)
    out = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p < hi)
        out.append(dict(lo=lo, hi=min(hi, 1.0), n=int(m.sum()), rata_prediksi=float(p[m].mean()) if m.any() else None,
                        frac_fraud=float(y[m].mean()) if m.any() else None))
    return out


# [UBAHAN PRAKTIKUM] GBM praktikum (HistGradientBoosting 200 iterasi, balanced) apa adanya, hanya untuk mengukur kebocoran ambang pada beberapa split.
def _gbm_praktikum(Xa, ya):
    return HistGradientBoostingClassifier(max_iter=200, learning_rate=.1, class_weight="balanced", random_state=42).fit(Xa, ya)


def kebocoran_ambang(df, seeds=(A.SEED_SPLIT, 0, 1, 2, 3, 4)):
    """Ukur efek memilih ambang di data uji (bocor) vs di validasi; model praktikum dilatih di data latih saja."""
    X, y, Xtr, Xte, ytr, yte = baseline.siapkan(df)
    avg = float(df.loc[df.is_fraud == 1, "amount"].mean())
    f1 = lambda k, yy, a: biaya_def1(k, yy, avg)  # noqa: E731
    baris = []
    for sd in seeds:
        ia, iv, _ = A.buat_split(df, sd)
        g = _gbm_praktikum(X.loc[ia], y[ia])
        sv, st = g.predict_proba(X.loc[iv])[:, 1], g.predict_proba(Xte)[:, 1]
        tv, _, _ = pilih_ambang(sv, y[iv], df.amount.values[iv], f1)
        tt, _, _ = pilih_ambang(st, yte, df.amount.values[Xte.index.values], f1)
        c_val = biaya_def1(kode_ambang(st, tv), yte, avg)
        c_uji = biaya_def1(kode_ambang(st, tt), yte, avg)
        baris.append(dict(seed=sd, ambang_validasi=tv, ambang_uji=tt, biaya_uji_ambang_validasi=c_val, biaya_uji_ambang_uji=c_uji,
                          optimisme_rp=c_val - c_uji, optimisme_persen=(c_val - c_uji) / c_val * 100))
    opt = np.array([b["optimisme_persen"] for b in baris])
    return dict(per_seed=baris, optimisme_persen_rata2=float(opt.mean()), optimisme_persen_min=float(opt.min()), optimisme_persen_maks=float(opt.max()))


def pelanggan_pertama(model, df, te, y_te):
    """Kontrafaktual: pelanggan sah di data uji dijadikan 'pelanggan pertama' (umur akun 1 hari, perangkat+penerima baru, Rp250rb)."""
    sah = df.iloc[te][y_te == 0].copy()
    for k, v in dict(acct_age_days=1, new_device=1, new_beneficiary=1, amount=250_000, amount_vs_avg=1.0).items():
        sah[k] = v
    p = model.proba(P.kolom_dari_df(sah))
    kode, _ = P.keputusan(p, sah.amount.values)
    frac = np.bincount(kode, minlength=3) / len(kode)
    return dict(n=int(len(kode)), frac_allow=float(frac[0]), frac_review=float(frac[1]), frac_block=float(frac[2]),
                median_skor=float(np.median(p)), p95_skor=float(np.percentile(p, 95)),
                catatan="Kontrafaktual pada pelanggan sah; data sintetis hampir tidak memuat pelanggan sah baru, jadi ini ekstrapolasi model.")


# ------------------------------------------------------------------ utama
def jalankan(simpan: bool = True) -> dict:
    """Seluruh Bagian 3; hasil ke docs/hasil/hasil_lanjutan.json, hasil.md dan fraud/artifacts/bukti.npz."""
    t0 = time.perf_counter()
    df = data.load()
    res0, ob = baseline.jalankan(df, ukur_latensi=False, return_objek=True)
    X, y, Xte, yte, s_gbm = ob["X"], ob["y"], ob["Xte"], ob["yte"], ob["s_gbm"]
    te = Xte.index.values
    avg = res0["avg_fraud_amount"]
    amount = df.amount.values
    amt_te = amount[te]
    model, info, d = A.latih_model(df)
    assert np.array_equal(te, d["idx_te"]), "uji harus sama dengan praktikum"
    idx_a, idx_v = d["idx_a"], d["idx_v"]
    assert not (set(idx_a) & set(idx_v)) and not ((set(idx_a) | set(idx_v)) & set(te)), "ada kebocoran antar split"

    X_te_f = P.bangun_fitur(P.kolom_dari_df(df.iloc[te]))
    p_raw = model.proba_mentah(X_te_f)
    p_cal = model.kal.transform(p_raw)

    # --- kebijakan praktikum
    kode_p1 = kode_ambang(s_gbm, res0["best_thr"])                       # ambang dipilih di UJI (bocor)
    g98 = _gbm_praktikum(X.loc[idx_a], y[idx_a])
    sv98, st98 = g98.predict_proba(X.loc[idx_v])[:, 1], g98.predict_proba(Xte)[:, 1]
    f1 = lambda k, yy, a: biaya_def1(k, yy, avg)  # noqa: E731
    f2 = lambda k, yy, a: float(P.biaya_nyata(k, a, yy).sum())  # noqa: E731
    t_v1, grid_v, kurva_val1 = pilih_ambang(sv98, y[idx_v], amount[idx_v], f1)
    t_v2, _, _ = pilih_ambang(sv98, y[idx_v], amount[idx_v], f2)
    kode_p2, kode_p2b = kode_ambang(st98, t_v1), kode_ambang(st98, t_v2)
    kurva_uji1 = np.array([biaya_def1(kode_ambang(st98, t), yte, avg) for t in grid_v])

    # --- kebijakan lanjutan
    kap = int(round(A.KAPASITAS_FRAC * len(te)))
    kode_l, _ = P.keputusan(p_cal, amt_te, kapasitas=kap)
    kode_ln, _ = P.keputusan(p_cal, amt_te)
    kebijakan = {
        "tanpa_model": np.zeros(len(te), int),
        "praktikum_ambang_di_uji": kode_p1,
        "praktikum_ambang_di_validasi": kode_p2,
        "praktikum_ambang_validasi_biaya_nominal": kode_p2b,
        "lanjutan_tanpa_batas_kapasitas": kode_ln,
        "lanjutan": kode_l,
        "lanjutan_pagar": P.pagar(kode_l, df.failed_login_24h.values[te], df.new_device.values[te]),
    }
    vektor = {k: baris_kebijakan(v, yte, amt_te, avg) for k, v in kebijakan.items()}
    titik = {k: ringkas(v) for k, v in vektor.items()}
    boot = bootstrap(vektor)
    kebijakan_out = {k: dict(**titik[k], **boot[k]) for k in vektor}

    kal = dict(
        praktikum_skor_mentah=A.metrik_kalibrasi(s_gbm, yte),
        lanjutan_belum_dikalibrasi=A.metrik_kalibrasi(p_raw, yte),
        lanjutan_terkalibrasi=A.metrik_kalibrasi(p_cal, yte),
        praktikum_dikalibrasi_validasi=A.metrik_kalibrasi(P.Kalibrator("isotonic").fit(sv98, y[idx_v]).transform(st98), yte),
        praktikum_98k_skor_mentah=A.metrik_kalibrasi(st98, yte),
        metode=info["kalibrasi"],
        reliabilitas=dict(praktikum=tabel_reliabilitas(s_gbm, yte), mentah=tabel_reliabilitas(p_raw, yte), terkalibrasi=tabel_reliabilitas(p_cal, yte)))
    peringkat = dict(
        pr_auc_praktikum=float(average_precision_score(yte, s_gbm)), pr_auc_lanjutan=float(average_precision_score(yte, p_cal)),
        roc_auc_praktikum=float(roc_auc_score(yte, s_gbm)), roc_auc_lanjutan=float(roc_auc_score(yte, p_cal)))

    # --- sensitivitas
    sens_review, sens_block, sens_kap = [], [], []
    for cr in (10_000, 25_000, 100_000, 250_000):
        k, _ = P.keputusan(p_cal, amt_te, c_review=cr)
        fb = lambda kk, yy, a, cr=cr: float(P.biaya_nyata(kk, a, yy, c_review=cr).sum())  # noqa: E731
        tcr, _, _ = pilih_ambang(sv98, y[idx_v], amount[idx_v], fb)
        kp = kode_ambang(st98, tcr)
        sens_review.append(dict(c_review=cr, lanjutan=ringkas(baris_kebijakan(k, yte, amt_te, avg, c_review=cr)),
                                praktikum_ambang_validasi=ringkas(baris_kebijakan(kp, yte, amt_te, avg, c_review=cr))))
    for cb in (50_000, 150_000, 300_000, 500_000):
        k, _ = P.keputusan(p_cal, amt_te, c_block=cb)
        sens_block.append(dict(c_block=cb, lanjutan=ringkas(baris_kebijakan(k, yte, amt_te, avg, c_block=cb)),
                               praktikum_ambang_validasi=ringkas(baris_kebijakan(kode_p2b, yte, amt_te, avg, c_block=cb))))
    for kp_ in (None, kap, 60, 30, 15, 0):   # kapasitas review per 60.000 transaksi
        k, _ = P.keputusan(p_cal, amt_te, kapasitas=kp_)
        sens_kap.append(dict(kapasitas_review=kp_, lanjutan=ringkas(baris_kebijakan(k, yte, amt_te, avg))))

    res = dict(
        asumsi=dict(c_review=P.C_REVIEW, c_block_pelanggan_baik=P.C_BLOCK_GOOD, c_fn="nominal transaksi itu sendiri",
                    review_dianggap_menyelesaikan_kasus=True, kapasitas_review_per_60000=kap,
                    catatan_def_praktikum="FP*25.000 + FN*rata-rata nominal fraud (Rp%.0f); alert pada fraud tidak berbiaya" % avg,
                    catatan_def_nominal="fraud lolos = nominal; tiap review = Rp25.000 (fraud atau bukan); blokir pelanggan baik = Rp150.000"),
        split=dict(n_latih=info["n_latih"], n_validasi=info["n_validasi"], n_uji=info["n_uji"],
                   fraud_latih=int(y[idx_a].sum()), fraud_validasi=int(y[idx_v].sum()), fraud_uji=int(yte.sum()),
                   uji_sama_dengan_praktikum=True),
        seleksi_model=info["kandidat"], model_terpilih=info["terpilih"], metode_kalibrasi=info["kalibrasi"],
        peringkat=peringkat, kalibrasi=kal, kebijakan=kebijakan_out,
        kebocoran_ambang=kebocoran_ambang(df),
        ambang_praktikum=dict(di_uji=res0["best_thr"], di_validasi_def_praktikum=t_v1, di_validasi_def_nominal=t_v2),
        sensitivitas=dict(c_review=sens_review, c_block=sens_block, kapasitas=sens_kap),
        pelanggan_pertama=pelanggan_pertama(model, df, te, yte),
        praktikum_asli=dict(best_cost=res0["best_cost"], nomodel_cost=res0["nomodel_cost"], best_tp=res0["best_tp"], best_fp=res0["best_fp"], best_fn=res0["best_fn"]),
        detik_total=time.perf_counter() - t0, detik_latih=info["detik"])
    if simpan:
        A.HASIL_DIR.mkdir(parents=True, exist_ok=True)
        A.HASIL_JSON.write_text(json.dumps(res, indent=1, default=float), encoding="utf-8")
        np.savez_compressed(data.ARTIFACTS / "bukti.npz", y=yte, amount=amt_te, s_praktikum=s_gbm, p_raw=p_raw, p_cal=p_cal,
                            grid=grid_v, kurva_val=kurva_val1, kurva_uji=kurva_uji1, thr_uji=res0["best_thr"], thr_val=t_v1,
                            kode_lanjutan=kode_l, kode_p1=kode_p1, kode_p2=kode_p2)
        tulis_markdown(res)
    return res


# ------------------------------------------------------------------ keluaran
def _rp(x):
    return "Rp{:,.0f}".format(x).replace(",", ".")


def _ci(r, m, f=_rp):
    lo, hi = r["ci95"][m]
    return f"{f(lo)} - {f(hi)}"


NAMA = {
    "tanpa_model": "Tanpa model",
    "praktikum_ambang_di_uji": "Praktikum (ambang dipilih di data uji)",
    "praktikum_ambang_di_validasi": "Praktikum (ambang dipilih di validasi)",
    "praktikum_ambang_validasi_biaya_nominal": "Praktikum (ambang validasi, biaya nominal)",
    "lanjutan_tanpa_batas_kapasitas": "Lanjutan (tanpa batas kapasitas)",
    "lanjutan": "Lanjutan (kapasitas 1%)",
    "lanjutan_pagar": "Lanjutan + pagar (dipakai web)",
}


def tulis_markdown(res: dict):
    L = ["# Hasil pengembangan lanjutan (otomatis dari `python -m fraud.advanced`)", "",
         "Data uji: 60.000 baris yang sama dengan praktikum (%d fraud). Latih %s, validasi %s (ambang + kalibrasi hanya dipilih di validasi)." % (
             res["split"]["fraud_uji"], f"{res['split']['n_latih']:,}".replace(",", "."), f"{res['split']['n_validasi']:,}".replace(",", ".")), "",
         "Asumsi biaya: review Rp25.000/transaksi (fraud atau bukan), blokir pelanggan baik Rp150.000 (ASUMSI), fraud lolos = nominal transaksi, "
         "kapasitas analis 600 review per 60.000 transaksi. Interval = CI 95% bootstrap (1.000x) atas baris uji.", "",
         "## 1. Sebelum vs sesudah", "",
         "| Kebijakan | Biaya nominal nyata (CI95) | Biaya definisi praktikum | Recall | Presisi | Fraud lolos (Rp) | Alert |", "|---|---|---|---|---|---|---|"]
    for k, r in res["kebijakan"].items():
        L.append(f"| {NAMA[k]} | {_rp(r['biaya_nominal_nyata'])} ({_ci(r, 'biaya_nominal_nyata')}) | {_rp(r['biaya_def_praktikum'])} ({_ci(r, 'biaya_def_praktikum')}) | "
                 f"{r['recall']:.3f} ({r['ci95']['recall'][0]:.3f}-{r['ci95']['recall'][1]:.3f}) | {r['presisi']:.3f} | {_rp(r['fraud_hilang_rp'])} | {r['alert']:.0f} |")
    L += ["", "Selisih biaya nominal (kebijakan - lanjutan), CI95 berpasangan:", "", "| Kebijakan | Selisih | CI95 |", "|---|---|---|"]
    ref = res["kebijakan"]["lanjutan"]["biaya_nominal_nyata"]
    for k, r in res["kebijakan"].items():
        if k != "lanjutan":
            lo, hi = r["selisih_biaya_vs_lanjutan_ci95"]
            L.append(f"| {NAMA[k]} | {_rp(r['biaya_nominal_nyata'] - ref)} | {_rp(lo)} s.d. {_rp(hi)} |")
    kb = res["kebocoran_ambang"]
    L += ["", "## 2. Kebocoran ambang di praktikum", "",
          f"Praktikum memilih ambang pada data uji lalu melaporkan biaya pada data uji yang sama. Dengan model praktikum yang dilatih di data latih saja dan {len(kb['per_seed'])} pembagian latih/validasi berbeda (termasuk split utama, seed 7), "
          f"biaya uji dengan ambang dari validasi lebih tinggi {kb['optimisme_persen_rata2']:.1f}% rata-rata (rentang {kb['optimisme_persen_min']:.1f}% s.d. {kb['optimisme_persen_maks']:.1f}%) "
          "dibanding ambang yang dipilih di uji. Selisih itu adalah optimisme (kebocoran) pada angka praktikum.", "",
          "| seed | ambang validasi | ambang uji | biaya uji (ambang validasi) | biaya uji (ambang uji) | optimisme % |", "|---|---|---|---|---|---|"]
    for b in kb["per_seed"]:
        L.append(f"| {b['seed']} | {b['ambang_validasi']:.3f} | {b['ambang_uji']:.3f} | {_rp(b['biaya_uji_ambang_validasi'])} | {_rp(b['biaya_uji_ambang_uji'])} | {b['optimisme_persen']:.1f} |")
    k = res["kalibrasi"]
    L += ["", "## 3. Kalibrasi (data uji)", "", "| Skor | Brier | ECE | Log-loss |", "|---|---|---|---|"]
    for nm, key in (("Praktikum (GBM balanced, skor mentah)", "praktikum_skor_mentah"), ("Praktikum dilatih di data latih saja, skor mentah", "praktikum_98k_skor_mentah"),
                    ("Praktikum dilatih di data latih saja, dikalibrasi isotonic di validasi", "praktikum_dikalibrasi_validasi"), ("Lanjutan sebelum kalibrasi", "lanjutan_belum_dikalibrasi"),
                    (f"Lanjutan sesudah kalibrasi ({k['metode']})", "lanjutan_terkalibrasi")):
        L.append(f"| {nm} | {k[key]['brier']:.5f} | {k[key]['ece']:.5f} | {k[key]['logloss']:.4f} |")
    pr = res["peringkat"]
    L += ["", f"Peringkat (hampir tidak berubah): PR-AUC praktikum {pr['pr_auc_praktikum']:.3f} vs lanjutan {pr['pr_auc_lanjutan']:.3f}; ROC-AUC {pr['roc_auc_praktikum']:.4f} vs {pr['roc_auc_lanjutan']:.4f}.", "",
          "## 4. Seleksi model (hanya di validasi)", "", "| Kandidat | PR-AUC val | Kalibrasi terpilih | Biaya nominal val |", "|---|---|---|---|"]
    for nm, r in res["seleksi_model"].items():
        L.append(f"| {nm}{' (terpilih)' if nm == res['model_terpilih'] else ''} | {r['pr_auc_val']:.3f} | {r['metode_terpilih']} | {_rp(r['biaya_val'])} |")
    L += ["", "## 5. Sensitivitas", "", "### Biaya review", "",
          "| C_review | Lanjutan: biaya | alert | recall | Praktikum (ambang validasi): biaya | alert | recall |", "|---|---|---|---|---|---|---|"]
    for r in res["sensitivitas"]["c_review"]:
        a, b = r["lanjutan"], r["praktikum_ambang_validasi"]
        L.append(f"| {_rp(r['c_review'])} | {_rp(a['biaya_nominal_nyata'])} | {a['alert']:.0f} | {a['recall']:.3f} | {_rp(b['biaya_nominal_nyata'])} | {b['alert']:.0f} | {b['recall']:.3f} |")
    L += ["", "### Biaya blokir pelanggan baik (asumsi)", "", "| C_block | Lanjutan: biaya | block | blokir pelanggan baik | Praktikum (ambang validasi): biaya |", "|---|---|---|---|---|"]
    for r in res["sensitivitas"]["c_block"]:
        a, b = r["lanjutan"], r["praktikum_ambang_validasi"]
        L.append(f"| {_rp(r['c_block'])} | {_rp(a['biaya_nominal_nyata'])} | {a['block']:.0f} | {a['blokir_pelanggan_baik']:.0f} | {_rp(b['biaya_nominal_nyata'])} |")
    L += ["", "### Kapasitas analis", "", "| Kapasitas review | Biaya | recall | review | block | fraud lolos |", "|---|---|---|---|---|---|"]
    for r in res["sensitivitas"]["kapasitas"]:
        a = r["lanjutan"]
        kp = "tak terbatas" if r["kapasitas_review"] is None else f"{r['kapasitas_review']} per 60.000"
        L.append(f"| {kp} | {_rp(a['biaya_nominal_nyata'])} | {a['recall']:.3f} | {a['review']:.0f} | {a['block']:.0f} | {_rp(a['fraud_hilang_rp'])} |")
    pp = res["pelanggan_pertama"]
    L += ["", "## 6. Pelanggan pertama yang sah", "",
          f"Kontrafaktual ({pp['n']} pelanggan sah uji dijadikan umur akun 1 hari, perangkat baru, penerima baru, Rp250.000): "
          f"allow {pp['frac_allow']*100:.1f}%, review {pp['frac_review']*100:.1f}%, block {pp['frac_block']*100:.1f}%. " + pp["catatan"], ""]
    (A.HASIL_DIR / "hasil.md").write_text("\n".join(L), encoding="utf-8")


def cetak_ringkasan(res: dict | None = None):
    """Cetak tabel Bagian 3. Tanpa `res`: baca hasil_lanjutan.json (dihitung dulu bila belum ada)."""
    if res is None:
        if not A.HASIL_JSON.exists():
            jalankan()
        res = json.loads(A.HASIL_JSON.read_text(encoding="utf-8"))
    print("\n=== Bagian 3: lanjutan vs praktikum (data uji 60.000 sama) ===")
    print(f"{'kebijakan':44s} {'biaya nominal nyata':>20s} {'CI95':>34s} {'recall':>7s} {'presisi':>8s} {'alert':>6s}")
    for k, r in res["kebijakan"].items():
        print(f"{NAMA[k]:44s} {_rp(r['biaya_nominal_nyata']):>20s} {_ci(r, 'biaya_nominal_nyata'):>34s} {r['recall']:7.3f} {r['presisi']:8.3f} {r['alert']:6.0f}")
    kb = res["kebocoran_ambang"]
    print(f"Kebocoran ambang praktikum: optimisme {kb['optimisme_persen_rata2']:.1f}% (rentang {kb['optimisme_persen_min']:.1f}-{kb['optimisme_persen_maks']:.1f}%)")
    k = res["kalibrasi"]
    print("Brier/ECE: praktikum %.5f/%.5f | lanjutan mentah %.5f/%.5f | terkalibrasi %.5f/%.5f" % (
        k["praktikum_skor_mentah"]["brier"], k["praktikum_skor_mentah"]["ece"], k["lanjutan_belum_dikalibrasi"]["brier"], k["lanjutan_belum_dikalibrasi"]["ece"],
        k["lanjutan_terkalibrasi"]["brier"], k["lanjutan_terkalibrasi"]["ece"]))
