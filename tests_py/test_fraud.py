"""Uji paket fraud: reproduksi, generator, split, keputusan, kalibrasi, API, latensi, skenario."""
import json
import shutil
import time
from pathlib import Path

import numpy as np
import pytest

from conftest import CONTOH
from fraud import advanced as A
from fraud import baseline, data, reproduce
from fraud import pipeline as P
from fraud import service, train

SKENARIO = json.loads((Path(__file__).resolve().parent.parent / "fraud" / "scenarios.json").read_text(encoding="utf-8"))["skenario"]


# ----------------------------------------------------------------- data & reproduksi
def test_generator_checksum_sama_dengan_praktikum(df):
    assert data.csv_sha256(df) == data.expected_checksum()
    assert df.shape == (200_000, 13) and int(df.is_fraud.sum()) == 1048


def test_reproduksi_angka_praktikum_dalam_1_persen(df):
    ref = reproduce.ratakan(json.loads(reproduce.HASIL.read_text(encoding="utf-8")))
    baru = reproduce.ratakan(baseline.jalankan(df, ukur_latensi=False))
    baris, gagal = reproduce.bandingkan({k: v for k, v in ref.items() if not k.startswith("lat_")}, baru)
    assert gagal == 0, [b for b in baris if b[4] != "OK"]


# ----------------------------------------------------------------- split & kebocoran
def test_split_tanpa_kebocoran_dan_uji_sama_dengan_praktikum(df):
    ia, iv, ite = A.buat_split(df)
    _, _, _, Xte, _, _ = baseline.siapkan(df)
    assert np.array_equal(ite, Xte.index.values)               # 60.000 baris uji yang sama
    assert len(ite) == 60_000 and len(ia) + len(iv) + len(ite) == len(df)
    assert not (set(ia) & set(iv)) and not (set(ia) & set(ite)) and not (set(iv) & set(ite))


def test_ambang_dan_kalibrasi_hanya_dari_validasi(df, monkeypatch):
    """Kalibrator tidak pernah melihat baris uji: ukuran data kalibrasi akhir = ukuran validasi."""
    ukuran = []
    asli = P.Kalibrator.fit

    def rekam(self, p, y):
        ukuran.append(len(p))
        return asli(self, p, y)
    monkeypatch.setattr(P.Kalibrator, "fit", rekam)
    _, info, d = A.latih_model(df)
    assert max(ukuran) == len(d["idx_v"]) == info["n_validasi"]
    assert ukuran[-1] == len(d["idx_v"])


# ----------------------------------------------------------------- keputusan, kalibrasi
def test_keputusan_monoton_terhadap_nominal():
    for p in (0.02, 0.1, 0.4, 0.7, 0.9, 0.99):
        kode = [int(P.keputusan([p], [a])[0][0]) for a in np.linspace(1_000, 5_000_000, 400)]
        assert kode == sorted(kode), p                           # makin besar nominal, tidak makin longgar


def test_kapasitas_review_dihormati():
    rng = np.random.default_rng(0)
    p, a = rng.uniform(0.01, 0.8, 5000), rng.uniform(1e5, 1e6, 5000)
    k_bebas, _ = P.keputusan(p, a)
    k_cap, _ = P.keputusan(p, a, kapasitas=50)
    assert (k_bebas == 1).sum() > 50 and (k_cap == 1).sum() <= 50


def test_biaya_nyata_per_baris():
    kode, y, a = np.array([0, 0, 1, 2, 2]), np.array([1, 0, 1, 0, 1]), np.array([500_000.0] * 5)
    assert P.biaya_nyata(kode, a, y).tolist() == [500_000, 0, 25_000, 150_000, 0]


def test_skor_terkalibrasi_dalam_rentang_dan_monoton(artefak, df):
    _, model, _ = artefak
    s = df.iloc[:3000]
    raw = model.proba_mentah(P.bangun_fitur(P.kolom_dari_df(s)))
    cal = model.kal.transform(raw)
    assert cal.min() >= P.P_MIN and cal.max() <= 1 - P.P_MIN
    o = np.argsort(raw)
    assert np.all(np.diff(cal[o]) >= -1e-12)                     # kalibrasi tidak mengubah urutan (monoton)


@pytest.mark.parametrize("metode", ["sigmoid", "isotonic"])
def test_kalibrator_memperbaiki_skor_menyimpang(metode):
    rng = np.random.default_rng(1)
    benar = rng.beta(0.3, 8, 20000)
    y = (rng.random(20000) < benar).astype(int)
    skor = np.clip(benar * 3 + 0.2, 0, 1)                         # skor yang tidak terkalibrasi
    kal = P.Kalibrator(metode).fit(skor, y).transform(skor)
    assert A.ece(kal, y) < A.ece(skor, y)


def test_kalibrasi_lanjutan_lebih_baik_dari_skor_praktikum(artefak):
    m = artefak[2]["metrik_uji"]
    assert m["brier"] < 0.00483 and m["ece"] < 0.0138            # angka skor mentah praktikum (hasil_lanjutan.json)


# ----------------------------------------------------------------- validasi masukan
@pytest.mark.parametrize("ubah", [
    {"channel": "Tunai"}, {"amount": -5}, {"amount": "250000"}, {"hour": 24}, {"hour": 1.5}, {"new_device": 2},
    {"txn_count_1h": -1}, {"geo_distance_km": float("inf")}, {"amount_vs_avg": True}, {"channel": None},
])
def test_validasi_menolak_masukan_tidak_sah(ubah):
    bersih, err = service.validasi(dict(CONTOH, **ubah))
    assert bersih is None and err


def test_validasi_bidang_hilang_dan_bukan_objek():
    assert service.validasi({"amount": 1000})[0] is None
    assert service.validasi([1, 2, 3])[0] is None
    bersih, err = service.validasi(CONTOH)
    assert bersih and not err


# ----------------------------------------------------------------- API
def test_expected_loss_adalah_skor_kali_nominal(klien):
    """expected_loss_idr = p x nominal (rugi bila diloloskan), bukan biaya tindakan yang dipilih."""
    for nominal in (85000, 400000):
        st, r = klien.minta("POST", "/score", dict(CONTOH, amount=nominal))
        assert st == 200
        assert abs(r["expected_loss_idr"] - r["score"] * nominal) <= 0.01 * nominal * 0.0001 + 0.5


def test_api_kontrak_respons(klien):
    st, r = klien.minta("POST", "/score", CONTOH)
    assert st == 200
    assert set(r) == {"score", "decision", "expected_loss_idr", "reasons", "model_version", "thresholds"}
    assert 0 <= r["score"] <= 1 and r["decision"] in ("allow", "review", "block")
    assert set(r["thresholds"]) == {"review", "block"} and len(r["reasons"]) <= 4
    for a in r["reasons"]:
        assert set(a) == {"feature", "value", "impact"}
    assert r["expected_loss_idr"] >= 0 and r["model_version"].startswith("hk-fraud-")
    st, h = klien.minta("GET", "/health")
    assert st == 200 and h["status"] == "ok"
    st, m = klien.minta("GET", "/metrics")
    assert st == 200 and m["requests"]["score_ok"] >= 1 and "p95" in m["latency_ms"]


def test_api_menolak_bidang_tak_dikenal_pii(klien):
    st, r = klien.minta("POST", "/score", dict(CONTOH, email="rani@example.com"))
    assert st == 422 and r["details"][0]["field"] == "email"
    st, r = klien.minta("POST", "/score", dict(CONTOH, customer_name="Budi"))
    assert st == 422


def test_api_422_json_rusak_dan_nan(klien):
    assert klien.minta("POST", "/score", mentah="{bukan json")[0] == 422
    assert klien.minta("POST", "/score", mentah=json.dumps(CONTOH).replace("250000", "NaN"))[0] == 422


def test_api_batas_ukuran_body(server):
    from conftest import Klien
    k = Klien(server.server_address[1])
    st, _ = k.minta("POST", "/score", mentah=json.dumps(dict(CONTOH, x="a" * 10_000)))
    assert st == 413


def test_log_keputusan_tanpa_pii(klien, server):
    klien.minta("POST", "/score", CONTOH)
    baris = [json.loads(x) for x in Path(server.log_path_uji).read_text(encoding="utf-8").splitlines()]
    assert baris and set(baris[-1]) == {"ts", "id", "decision", "score", "expected_loss_idr", "amount", "channel", "model_version", "latency_ms"}


def test_latensi_p95_di_bawah_50ms(klien):
    lat = []
    for _ in range(150):
        t = time.perf_counter()
        st, _ = klien.minta("POST", "/score", dict(CONTOH, amount=100_000 + 1000 * len(lat)))
        lat.append((time.perf_counter() - t) * 1000)
        assert st == 200
    assert np.percentile(lat, 95) < 50


@pytest.mark.parametrize("s", SKENARIO, ids=[s["id"] for s in SKENARIO])
def test_skenario_homeklin(klien, s):
    st, r = klien.minta("POST", "/score", s["request"])
    assert st == 200 and r["decision"] in s["expected"], (s["nama"], r["decision"], r["score"])


# ----------------------------------------------------------------- artefak
def test_artefak_checksum_tidak_cocok_ditolak_dan_dilatih_ulang(artefak, tmp_path):
    d, _, kartu = artefak
    salin = tmp_path / "a"
    shutil.copytree(d, salin)
    model, k, status = train.muat_model(salin, verbose=False)
    assert status == "dimuat" and k["model_sha256"] == kartu["model_sha256"]
    with open(salin / train.NAMA_MODEL, "ab") as f:             # rusak sedikit
        f.write(b"x")
    _, k2, status2 = train.muat_model(salin, verbose=False)
    assert "checksum" in status2 and train.sha256_file(salin / train.NAMA_MODEL) == k2["model_sha256"]


def test_alasan_hanya_fitur_yang_menaikkan_risiko(artefak):
    _, model, _ = artefak
    skenario = [s for s in SKENARIO if s["id"] == "akun_baru_serangan"][0]["request"]
    skor, alasan = model.nilai_alasan(skenario)
    assert skor > 0.5 and 1 <= len(alasan) <= 4 and all(a["impact"] > 0 for a in alasan)
    _, aman = model.nilai_alasan(CONTOH)
    assert all(a["impact"] > 0 for a in aman)


def test_pagar_pengambilalihan_akun_tidak_pernah_lolos(klien):
    """3 gagal login + perangkat baru: minimal ditahan, dan sebabnya terlihat; tanpa salah satunya tidak berubah."""
    dasar = dict(CONTOH, amount=85_000, acct_age_days=900, new_device=1, new_beneficiary=0, txn_count_1h=0, txn_count_24h=0,
                 failed_login_24h=3, geo_distance_km=2, amount_vs_avg=1.0)
    st, j = klien.minta("POST", "/score", dasar)
    assert st == 200 and j["decision"] in ("review", "block")
    assert any(a["feature"] == "failed_login_24h" for a in j["reasons"]) and len(j["reasons"]) <= 4
    assert klien.minta("POST", "/score", dict(dasar, new_device=0))[1]["decision"] == "allow"
    assert klien.minta("POST", "/score", dict(dasar, failed_login_24h=2))[1]["decision"] == "allow"


def test_pagar_hanya_menaikkan_allow():
    kode = P.pagar([0, 1, 2, 0, 0], [3, 3, 3, 2, 5], [1, 1, 1, 1, 0])
    assert list(kode) == [1, 1, 2, 0, 0]
