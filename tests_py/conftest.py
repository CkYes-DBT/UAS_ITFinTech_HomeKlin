"""Fixture bersama: dataset, model terlatih (di direktori sementara), server di thread."""
import http.client
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

CONTOH = dict(channel="QRIS", hour=14, amount=250000, acct_age_days=700, new_device=0, new_beneficiary=0, txn_count_1h=0,
              txn_count_24h=1, failed_login_24h=0, geo_distance_km=5, amount_vs_avg=1.0)


@pytest.fixture(scope="session")
def df():
    from fraud import data
    return data.generate()


@pytest.fixture(scope="session")
def artefak(tmp_path_factory, df):
    """Latih sekali; mengembalikan (direktori, model, kartu)."""
    from fraud import train
    d = tmp_path_factory.mktemp("artefak")
    model, kartu = train.latih_dan_simpan(d, df=df, verbose=False)
    return d, model, kartu


@pytest.fixture(scope="session")
def server(artefak, tmp_path_factory):
    from fraud import service
    log = tmp_path_factory.mktemp("log") / "keputusan.jsonl"
    srv, _ = service.jalankan_di_thread(0, artifact_dir=artefak[0], log_path=log)
    srv.log_path_uji = log
    yield srv
    srv.shutdown()
    srv.server_close()


class Klien:
    def __init__(self, port):
        self.c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)

    def minta(self, metode, path, obj=None, mentah=None):
        body = mentah if mentah is not None else (None if obj is None else json.dumps(obj))
        self.c.request(metode, path, body=body, headers={"Content-Type": "application/json"} if body is not None else {})
        r = self.c.getresponse()
        return r.status, json.loads(r.read() or b"{}")


@pytest.fixture()
def klien(server):
    return Klien(server.server_address[1])
