"""[BARU, di luar praktikum] grafik Bagian 3 (empat PNG); `grafik_praktikum` menulis ulang grafik praktikum (03_charts) dan ditandai di tempatnya.
Grafik hasil ke docs/hasil/*.png (label Indonesia). `python -m fraud.charts`

Membaca docs/hasil/hasil_lanjutan.json + fraud/artifacts/bukti.npz (dibuat oleh fraud.advanced; dijalankan bila belum ada).
"""
from __future__ import annotations

import json

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from sklearn.metrics import precision_recall_curve  # noqa: E402

from . import advanced as A  # noqa: E402
from . import baseline, data  # noqa: E402

BIRU, ORANYE, ABU, HIJAU, MERAH = "#0072B2", "#E69F00", "#6b6b6b", "#009E73", "#D55E00"
plt.rcParams.update({"font.size": 11, "axes.spines.top": False, "axes.spines.right": False, "axes.grid": True, "grid.alpha": .25,
                     "figure.dpi": 100, "savefig.dpi": 150, "legend.frameon": False})


def juta(x, _=None):
    return f"{x/1e6:.0f}"


def muat():
    if not A.HASIL_JSON.exists() or not (data.ARTIFACTS / "bukti.npz").exists():
        A.jalankan()
    return json.loads(A.HASIL_JSON.read_text(encoding="utf-8")), np.load(data.ARTIFACTS / "bukti.npz")


def grafik_pr(res, b):
    fig, ax = plt.subplots(figsize=(7.5, 5))
    y = b["y"]
    for nama, s, w in (("Praktikum (GBM balanced)", b["s_praktikum"], BIRU), ("Lanjutan (terkalibrasi)", b["p_cal"], ORANYE)):
        p, r, _ = precision_recall_curve(y, s)
        ax.plot(r, p, color=w, lw=2, label=nama)
    for kunci, w, nama in (("praktikum_ambang_di_uji", BIRU, "titik kerja praktikum"), ("lanjutan", ORANYE, "titik kerja lanjutan")):
        r_ = res["kebijakan"][kunci]
        ax.scatter([r_["recall"]], [r_["presisi"]], color=w, s=70, zorder=5, edgecolor="black", label=nama)
    ax.set_xlabel("Recall (fraud tertangkap)")
    ax.set_ylabel("Presisi (alert yang benar-benar fraud)")
    ax.set_title("Kurva presisi-recall pada 60.000 data uji yang sama")
    ax.set_xlim(0, 1.01)
    ax.set_ylim(0, 1.02)
    ax.legend(loc="lower left")
    fig.tight_layout()
    fig.savefig(A.HASIL_DIR / "pr_curves.png")
    plt.close(fig)


def grafik_biaya_ambang(res, b):
    fig, ax = plt.subplots(figsize=(7.5, 5))
    g, cv, cu = b["grid"], b["kurva_val"], b["kurva_uji"]
    ax.plot(g, cu / 1e6, color=BIRU, lw=2, label="Biaya di data uji (60.000)")
    # biaya validasi berasal dari 42.000 baris -> skalakan ke 60.000 agar sebanding
    ax.plot(g, cv / 1e6 * 60000 / 42000, color=ORANYE, lw=2, label="Biaya di validasi (diskalakan ke 60.000)")
    iu, iv = int(np.argmin(cu)), int(np.argmin(cv))
    ax.scatter([g[iu]], [cu[iu] / 1e6], color=BIRU, s=80, zorder=5, edgecolor="black")
    ax.scatter([g[iv]], [cu[iv] / 1e6], color=ORANYE, s=80, zorder=5, edgecolor="black")
    ax.annotate(f"ambang dipilih di UJI (bocor)\nbiaya uji Rp{cu[iu]/1e6:.1f} jt", (g[iu], cu[iu] / 1e6), xytext=(0.55, 0.30), textcoords="axes fraction",
                arrowprops=dict(arrowstyle="->", color=ABU))
    ax.annotate(f"ambang dipilih di VALIDASI\nbiaya uji Rp{cu[iv]/1e6:.1f} jt", (g[iv], cu[iv] / 1e6), xytext=(0.12, 0.52), textcoords="axes fraction",
                arrowprops=dict(arrowstyle="->", color=ABU))
    ax.set_ylim(10, 70)
    ax.set_xlim(0, 1)
    kb = res["kebocoran_ambang"]
    ax.set_title(f"Biaya vs ambang (definisi praktikum)"+chr(10)+f"optimisme rata-rata {kb['optimisme_persen_rata2']:.1f}% (split utama {kb['per_seed'][0]['optimisme_persen']:.0f}%)", fontsize=11)
    ax.set_xlabel("Ambang skor GBM praktikum (dilatih di data latih saja)")
    ax.set_ylabel("Biaya total (Rp juta)")
    ax.legend(loc="upper center")
    fig.tight_layout()
    fig.savefig(A.HASIL_DIR / "biaya_vs_ambang.png")
    plt.close(fig)


def grafik_sebelum_sesudah(res):
    keys = ["praktikum_ambang_di_uji", "praktikum_ambang_di_validasi", "praktikum_ambang_validasi_biaya_nominal", "lanjutan"]
    nama = ["Praktikum\n(ambang di uji,\nbocor)", "Praktikum\n(ambang di\nvalidasi)", "Praktikum\n(ambang validasi,\nbiaya nominal)", "Lanjutan\n(Bayes per\ntransaksi)"]
    warna = [BIRU, BIRU, BIRU, ORANYE]
    fig, axs = plt.subplots(1, 2, figsize=(11, 5))
    for ax, m, judul in ((axs[0], "biaya_nominal_nyata", "Biaya dengan nominal NYATA\n(fraud lolos = nominal, review Rp25rb)"),
                         (axs[1], "biaya_def_praktikum", "Biaya definisi praktikum\n(FN = rata-rata fraud Rp677rb)")):
        v = [res["kebijakan"][k][m] for k in keys]
        lo = [res["kebijakan"][k][m] - res["kebijakan"][k]["ci95"][m][0] for k in keys]
        hi = [res["kebijakan"][k]["ci95"][m][1] - res["kebijakan"][k][m] for k in keys]
        ax.bar(range(4), v, color=warna, yerr=[lo, hi], capsize=5, edgecolor="black", lw=.6)
        for i, x in enumerate(v):
            ax.text(i, x * 0.5, f"{x/1e6:.1f}", ha="center", color="white", fontweight="bold")
        ax.set_xticks(range(4))
        ax.set_xticklabels(nama, fontsize=9)
        ax.set_ylabel("Biaya total (Rp juta)")
        ax.yaxis.set_major_formatter(juta)
        ax.set_title(judul, fontsize=11)
    fig.suptitle("Sebelum vs sesudah pada 60.000 data uji yang sama (batang kesalahan = CI 95% bootstrap)", fontsize=12)
    fig.tight_layout()
    fig.savefig(A.HASIL_DIR / "biaya_sebelum_sesudah.png")
    plt.close(fig)


def grafik_kalibrasi(res):
    fig, ax = plt.subplots(figsize=(6.5, 6))
    ax.plot([1e-4, 1], [1e-4, 1], color=ABU, ls="--", label="kalibrasi sempurna")
    for kunci, nama, w, mk in (("praktikum", "Praktikum (GBM balanced)", BIRU, "o"), ("mentah", "Lanjutan sebelum kalibrasi", HIJAU, "s"), ("terkalibrasi", "Lanjutan sesudah kalibrasi", ORANYE, "^")):
        t = [r for r in res["kalibrasi"]["reliabilitas"][kunci] if r["n"] >= 5 and r["rata_prediksi"]]
        ax.plot([r["rata_prediksi"] for r in t], [max(r["frac_fraud"], 1e-4) for r in t], marker=mk, color=w, lw=1.8, label=nama)
    k = res["kalibrasi"]
    ax.set_xscale("log")
    ax.set_yscale("log")
    ax.set_xlabel("Probabilitas prediksi rata-rata per bin")
    ax.set_ylabel("Proporsi fraud sebenarnya per bin")
    ax.set_title(f"Diagram reliabilitas (log-log)\nECE: praktikum {k['praktikum_skor_mentah']['ece']:.4f} | lanjutan {k['lanjutan_belum_dikalibrasi']['ece']:.4f} -> {k['lanjutan_terkalibrasi']['ece']:.4f}", fontsize=10.5)
    ax.legend(loc="upper left")
    fig.tight_layout()
    fig.savefig(A.HASIL_DIR / "kalibrasi.png")
    plt.close(fig)


# [UBAHAN PRAKTIKUM] grafik PR dan biaya-vs-ambang milik praktikum (03_charts) ditulis ulang di sini dari objek baseline.jalankan,
# supaya `python run.py reproduce` bisa menghasilkannya lagi tanpa berkas praktikum. Titik kerja aturan dihitung, tidak ditulis tangan.
def grafik_praktikum(res, obj, folder=None):
    """Tulis chart_pr.png dan chart_cost.png (logika praktikum: PR iso/gbm/hybrid + titik aturan; biaya vs ambang GBM)."""
    folder = folder or A.HASIL_DIR
    folder.mkdir(parents=True, exist_ok=True)
    yte = obj["yte"]
    fig, ax = plt.subplots(figsize=(7.5, 5))
    for nama, s, w in (("Isolation Forest", obj["s_iso"], ABU), ("GBM balanced", obj["s_gbm"], BIRU), ("Hybrid", obj["hyb"], HIJAU)):
        p, r, _ = precision_recall_curve(yte, s)
        ax.plot(r, p, color=w, lw=2, label=nama)
    ax.scatter([res["rule"]["rec"]], [res["rule"]["prec"]], color=MERAH, s=80, zorder=5, edgecolor="black",
               label=f"Aturan (recall {res['rule']['rec']:.3f}, presisi {res['rule']['prec']:.3f})")
    ax.set_xlabel("Recall")
    ax.set_ylabel("Presisi")
    ax.set_title("Praktikum: kurva presisi-recall (uji 60.000 baris)")
    ax.set_xlim(0, 1.01)
    ax.set_ylim(0, 1.02)
    ax.legend(loc="lower left")
    fig.tight_layout()
    fig.savefig(folder / "chart_pr.png")
    plt.close(fig)
    fig, ax = plt.subplots(figsize=(7.5, 5))
    s, thrs, avg = obj["s_gbm"], obj["thrs"], res["avg_fraud_amount"]
    biaya = np.array([(((s >= t) & (yte == 0)).sum() * baseline.C_FP + ((s < t) & (yte == 1)).sum() * avg) for t in thrs])
    ax.plot(thrs, biaya / 1e6, color=BIRU, lw=2, label="Biaya total (FP x Rp25rb + FN x rata-rata fraud)")
    ax.scatter([res["best_thr"]], [res["best_cost"] / 1e6], color=MERAH, s=80, zorder=5, edgecolor="black", label=f"Ambang terbaik {res['best_thr']:.3f}")
    ax.axhline(res["def_cost"] / 1e6, color=ABU, ls="--", label="Ambang bawaan 0,5")
    ax.set_ylim(10, 80)
    ax.set_xlabel("Ambang skor GBM")
    ax.set_ylabel("Biaya total (Rp juta)")
    ax.set_title("Praktikum: biaya vs ambang (uji 60.000 baris)")
    ax.legend(loc="upper left")
    fig.tight_layout()
    fig.savefig(folder / "chart_cost.png")
    plt.close(fig)
    return [folder / "chart_pr.png", folder / "chart_cost.png"]


def main():
    A.HASIL_DIR.mkdir(parents=True, exist_ok=True)
    res, b = muat()
    grafik_pr(res, b)
    grafik_biaya_ambang(res, b)
    grafik_sebelum_sesudah(res)
    grafik_kalibrasi(res)
    print("grafik ditulis ke", A.HASIL_DIR)


if __name__ == "__main__":
    main()
