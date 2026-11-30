"""run.py and the network guard: the .env of the old cloud setup must never reach the offline run, and the
guard must refuse anything that is not on this machine."""
import importlib
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_run():
    sys.path.insert(0, str(ROOT))
    return importlib.import_module("run")


def test_dotenv_values_are_shadowed(tmp_path, monkeypatch):
    run = load_run()
    (tmp_path / ".env").write_text("SUPABASE_ACCESS_TOKEN=sbp_live\nexport LIVEKIT_API_KEY = live\nNEXT_PUBLIC_SUPABASE_URL=https://x.supabase.co\n# note\n", encoding="utf-8")
    monkeypatch.setattr(run, "ROOT", tmp_path)
    env = {"NEXT_PUBLIC_SUPABASE_URL": "http://127.0.0.1:54321"}
    run.shadow_dotenv(env)
    assert env["NEXT_PUBLIC_SUPABASE_URL"] == "http://127.0.0.1:54321"  # what run.py sets itself stays
    assert env["SUPABASE_ACCESS_TOKEN"] == "" and env["LIVEKIT_API_KEY"] == ""  # the rest is blanked, so .env cannot fill it


def test_app_environment_points_everything_at_this_machine():
    run = load_run()
    env = run.app_environment(run.Node("node", None), {"SUPABASE_SECRET_KEY": "k", "LOCAL_JWT_SECRET": "j", "MIDTRANS_SERVER_KEY": "m", "CRON_SECRET": "c"})
    for name in ("NEXT_PUBLIC_SUPABASE_URL", "MIDTRANS_API_URL", "FRAUD_URL", "SITE_URL", "LOCAL_MAIL_URL", "SMTP_HOST"):
        assert "127.0.0.1" in env[name] or "localhost" in env[name], name
    assert env["SMTP_PORT"] == "54325"


def test_network_guard_refuses_outside_addresses_and_allows_loopback(tmp_path):
    log = tmp_path / "guard.log"
    code = (
        "import socket\n"
        "try:\n    socket.create_connection(('8.8.8.8', 53), timeout=2); print('REACHED')\n"
        "except OSError as e:\n    print('refused')\n"
        "server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(1)\n"
        "socket.create_connection(server.getsockname(), timeout=2); print('loopback ok')\n"
    )
    env = dict(os.environ, PYTHONPATH=str(ROOT / "local" / "netguard"), HOMEKLIN_NETGUARD_LOG=str(log))
    out = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=30).stdout.split()
    assert out == ["refused", "loopback", "ok"]
    assert "8.8.8.8" in log.read_text(encoding="utf-8")
