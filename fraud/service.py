"""[BARU, di luar praktikum] (praktikum tidak punya layanan; keputusan allow/review/block lewat HTTP untuk aplikasi web).
Layanan skor fraud HomeKlin: `python -m fraud.service --port 54340` (stdlib http.server, bind 127.0.0.1).

POST /score  -> {score, decision, expected_loss_idr, reasons, model_version, thresholds}; 422 untuk masukan tidak sah.
GET  /health, GET /metrics.
Tidak menerima data pribadi: bidang tak dikenal ditolak; log keputusan tanpa PII ke .local/fraud_decisions.jsonl.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import threading
import time
import uuid
from collections import Counter, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

from . import data
from . import pipeline as P
from . import train

MAKS_BODY = 4096
BUANG_BODY = 65_536
CHANNELS = set(P.CHANNELS)
LOG_DEFAULT = data.ROOT / ".local" / "fraud_decisions.jsonl"

# nama -> (tipe, minimum, maksimum, harus bulat)
ATURAN = {
    "hour": ("num", 0, 23, True),
    "amount": ("num", 1, 1e11, False),
    "acct_age_days": ("num", 0, 36500, False),
    "new_device": ("flag", 0, 1, True),
    "new_beneficiary": ("flag", 0, 1, True),
    "txn_count_1h": ("num", 0, 10000, True),
    "txn_count_24h": ("num", 0, 10000, True),
    "failed_login_24h": ("num", 0, 10000, True),
    "geo_distance_km": ("num", 0, 20100, False),
    "amount_vs_avg": ("num", 0, 1e6, False),
}
BIDANG = ["channel"] + list(ATURAN)


def validasi(payload) -> tuple[dict | None, list[dict]]:
    """Validasi ketat: semua bidang wajib, tipe/rentang benar, tidak ada bidang lain. Kembalikan (bersih, daftar kesalahan)."""
    if not isinstance(payload, dict):
        return None, [dict(field="(body)", message="harus objek JSON")]
    err = [dict(field=k, message="bidang tidak dikenal (data pribadi tidak diterima)") for k in payload if k not in BIDANG]
    bersih = {}
    for k in BIDANG:
        if k not in payload:
            err.append(dict(field=k, message="wajib diisi"))
            continue
        v = payload[k]
        if k == "channel":
            if not isinstance(v, str) or v not in CHANNELS:
                err.append(dict(field=k, message="harus salah satu dari " + ", ".join(sorted(CHANNELS))))
            else:
                bersih[k] = v
            continue
        tipe, lo, hi, bulat = ATURAN[k]
        if tipe == "flag" and isinstance(v, bool):
            v = int(v)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or (isinstance(v, float) and not math.isfinite(v)):
            err.append(dict(field=k, message="harus angka"))
        elif not (lo <= v <= hi):
            err.append(dict(field=k, message=f"di luar rentang {lo}..{hi}"))
        elif bulat and float(v) != int(v):
            err.append(dict(field=k, message="harus bilangan bulat"))
        else:
            bersih[k] = float(v) if not bulat else int(v)
    return (None, err) if err else (bersih, [])


class Layanan:
    """Status bersama: model, kartu, penghitung, jendela latensi, log keputusan."""

    def __init__(self, model, kartu, status_muat: str, log_path: Path | None = None):
        self.model, self.kartu, self.status_muat = model, kartu, status_muat
        self.mulai = time.time()
        self.kunci = threading.Lock()
        self.hitung = Counter()
        self.latensi = deque(maxlen=2000)
        self.log_path = Path(os.environ.get("FRAUD_LOG_PATH", log_path or LOG_DEFAULT))

    def skor(self, req: dict) -> dict:
        # expected_loss_idr = p x nominal: yang hilang bila pembayaran diloloskan (bukan biaya tindakan yang dipilih).
        p, alasan = self.model.nilai_alasan(req)
        kode, _biaya_tindakan = P.keputusan([p], [req["amount"]], self.model.c_review, self.model.c_block)
        if int(P.pagar(kode, [req["failed_login_24h"]], [req["new_device"]])[0]) != int(kode[0]):
            kode = P.pagar(kode, [req["failed_login_24h"]], [req["new_device"]])
            if not any(a["feature"] == "failed_login_24h" for a in alasan):  # analis harus melihat sebab penahanan
                semua = self.model.nilai_alasan(req, maks=len(req))[1]
                sebab = next((a for a in semua if a["feature"] == "failed_login_24h"), dict(feature="failed_login_24h", value=req["failed_login_24h"], impact=0.0))
                alasan = [sebab, *alasan][:4]
        return dict(score=round(p, 6), decision=P.KODE[int(kode[0])], expected_loss_idr=round(p * float(req["amount"]), 2), reasons=alasan,
                    model_version=self.model.versi, thresholds={k: round(v, 4) for k, v in P.ambang(req["amount"], self.model.c_review, self.model.c_block).items()})

    def tambah(self, kunci: str):
        with self.kunci:
            self.hitung[kunci] += 1

    def catat(self, req: dict, hasil: dict, ms: float):
        """Log tanpa PII: hanya nominal, kanal, skor, keputusan."""
        baris = dict(ts=time.strftime("%Y-%m-%dT%H:%M:%S%z"), id=uuid.uuid4().hex[:12], decision=hasil["decision"], score=hasil["score"],
                     expected_loss_idr=hasil["expected_loss_idr"], amount=req["amount"], channel=req["channel"],
                     model_version=hasil["model_version"], latency_ms=round(ms, 2))
        with self.kunci:
            self.hitung["score_ok"] += 1
            self.hitung["decision_" + hasil["decision"]] += 1
            self.latensi.append(ms)
            try:
                self.log_path.parent.mkdir(parents=True, exist_ok=True)
                with open(self.log_path, "a", encoding="utf-8") as f:
                    f.write(json.dumps(baris) + "\n")
            except OSError:
                self.hitung["log_gagal"] += 1

    def metrics(self) -> dict:
        with self.kunci:
            lat = np.array(self.latensi) if self.latensi else np.array([0.0])
            h = dict(self.hitung)
        return dict(uptime_detik=round(time.time() - self.mulai, 1), model_version=self.model.versi, model_status=self.status_muat,
                    requests=h, latency_ms=dict(n=len(self.latensi), p50=round(float(np.percentile(lat, 50)), 2),
                                                p95=round(float(np.percentile(lat, 95)), 2), p99=round(float(np.percentile(lat, 99)), 2), maks=round(float(lat.max()), 2)))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "HomeKlinFraud/1.0"
    timeout = 10
    wbufsize = 65536

    def log_message(self, fmt, *args):  # senyap; keputusan dicatat terpisah tanpa PII
        pass

    def _kirim(self, kode: int, obj: dict):
        isi = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(kode)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(isi)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(isi)

    def do_GET(self):
        L: Layanan = self.server.layanan
        if self.path == "/health":
            self._kirim(200, dict(status="ok", model_version=L.model.versi, model_status=L.status_muat,
                                  model_sha256=L.kartu.get("model_sha256"), uptime_detik=round(time.time() - L.mulai, 1)))
        elif self.path == "/metrics":
            self._kirim(200, L.metrics())
        else:
            self._kirim(404, dict(error="not_found"))

    def do_POST(self):
        L: Layanan = self.server.layanan
        if self.path != "/score":
            return self._kirim(404, dict(error="not_found"))
        t0 = time.perf_counter()
        try:
            n = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self.close_connection = True
            return self._kirim(411, dict(error="content_length_required"))
        if n < 0 or n > MAKS_BODY:
            self.close_connection = True
            # Badan dibuang (paling banyak BUANG_BODY byte) tanpa diproses: bila soket ditutup selagi klien masih
            # mengirim, Windows memutus sambungan dan klien tidak sempat membaca jawaban 413.
            if 0 < n <= BUANG_BODY:
                self.rfile.read(n)
            L.tambah("ditolak_413")
            return self._kirim(413, dict(error="payload_too_large", max_bytes=MAKS_BODY))
        mentah = self.rfile.read(n)

        def tolak_konstanta(c):
            raise ValueError(c)
        try:
            payload = json.loads(mentah.decode("utf-8"), parse_constant=tolak_konstanta)
        except (ValueError, UnicodeDecodeError):
            L.tambah("ditolak_422")
            return self._kirim(422, dict(error="validation_error", details=[dict(field="(body)", message="JSON tidak sah")]))
        req, err = validasi(payload)
        if err:
            L.tambah("ditolak_422")
            return self._kirim(422, dict(error="validation_error", details=err))
        try:
            hasil = L.skor(req)
        except Exception:  # jangan membocorkan detail internal
            L.tambah("error_500")
            return self._kirim(500, dict(error="internal_error"))
        ms = (time.perf_counter() - t0) * 1000
        L.catat(req, hasil, ms)
        self._kirim(200, hasil)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def buat_server(host: str = "127.0.0.1", port: int = 54340, artifact_dir: Path | None = None, log_path: Path | None = None, verbose: bool = True) -> Server:
    """Muat model (latih bila perlu), siapkan server dan lakukan pemanasan."""
    try:
        from threadpoolctl import threadpool_limits
        threadpool_limits(1)    # prediksi 1 baris lebih cepat tanpa overhead OpenMP
    except Exception:
        pass
    model, kartu, status = train.muat_model(artifact_dir, verbose=verbose)
    layanan = Layanan(model, kartu, status, log_path)
    srv = Server((host, port), Handler)
    srv.layanan = layanan
    contoh = dict(channel="QRIS", hour=14, amount=250000, acct_age_days=700, new_device=0, new_beneficiary=0, txn_count_1h=0,
                  txn_count_24h=1, failed_login_24h=0, geo_distance_km=5, amount_vs_avg=1.0)
    for _ in range(20):
        layanan.skor(contoh)
    return srv


def jalankan_di_thread(port: int = 0, **kw) -> tuple[Server, threading.Thread]:
    srv = buat_server(port=port, verbose=False, **kw)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    return srv, th


def main(argv=None):
    ap = argparse.ArgumentParser(description="Layanan skor fraud HomeKlin")
    ap.add_argument("--port", type=int, default=int(os.environ.get("FRAUD_PORT", 54340)))
    ap.add_argument("--host", default="127.0.0.1")
    a = ap.parse_args(argv)
    srv = buat_server(a.host, a.port)
    print(f"[fraud] siap di http://{a.host}:{a.port} | model {srv.layanan.model.versi} ({srv.layanan.status_muat})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
