#!/usr/bin/env python3
"""HomeKlin, offline: one command starts the whole product on this machine.

    python run.py                 start everything (first run: set up, migrate, seed, build)
    python run.py --reset         delete the local database first (fresh demo data)
    python run.py --offline       never touch the network (fails clearly if a prerequisite is missing)
    python run.py --no-browser    do not open the browser
    python run.py test            typecheck, vitest (against a throw-away gateway), pytest
    python run.py e2e [names]     Playwright e2e on throw-away local services (default: a subset)
    python run.py reproduce       the practicum numbers again (python -m fraud.reproduce)
    python run.py demo            the scripted analyst scenario (python -m fraud.demo)

Standard library only. It builds .venv for the Python parts, uses the system Node (>=22) or the
nodejs-wheel package, runs `npm ci` when node_modules is missing, then supervises:

    web (Next.js)      http://localhost:3000
    gateway (Node)     http://127.0.0.1:54321   Supabase-compatible API on an embedded Postgres; /inbox = local mail
    payment simulator  http://127.0.0.1:54330   Midtrans Sandbox stand-in
    fraud service      http://127.0.0.1:54340   POST /score

Ctrl+C stops them all. Logs: .local/logs/. See markdown/tasks/offline-contract.md.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LOCAL = ROOT / ".local"
LOGS = LOCAL / "logs"
VENV = ROOT / ".venv"
STATE_FILE = LOCAL / "state.json"
SECRETS_FILE = LOCAL / "secrets.json"
IS_WINDOWS = os.name == "nt"

WEB_PORT = 3000
GATEWAY_PORT = 54321
SMTP_PORT = 54325
PAYMENT_PORT = 54330
FRAUD_PORT = 54340
DEMO_PASSWORD = "HomeklinDemo2026"
MIN_NODE = 22


class Fail(Exception):
    """A problem the user can fix; printed without a traceback."""


def say(message: str = "") -> None:
    print(message, flush=True)


def warn(message: str) -> None:
    print(f"[warn] {message}", flush=True)


# ----------------------------------------------------------------------------- small helpers

def sha256_of(*parts: bytes | str) -> str:
    digest = hashlib.sha256()
    for part in parts:
        digest.update(part if isinstance(part, bytes) else part.encode())
        digest.update(b"\0")
    return digest.hexdigest()


def read_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def write_state(**changes) -> None:
    state = read_state()
    state.update(changes)
    LOCAL.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")


def port_in_use(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.3):
            return True
    except OSError:
        return False


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http_status(url: str, timeout: float = 3.0) -> int | None:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code
    except (OSError, ValueError):
        return None


def tail(path: Path, lines: int = 25) -> str:
    try:
        return "\n".join(path.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:])
    except OSError:
        return "(no log)"


def run_quiet(argv: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(argv, capture_output=True, text=True, **kw)


# ----------------------------------------------------------------------------- python venv

def venv_python() -> Path:
    return VENV / ("Scripts/python.exe" if IS_WINDOWS else "bin/python")


def ensure_venv(offline: bool) -> Path:
    if sys.version_info < (3, 11):
        raise Fail(f"Dibutuhkan Python 3.11 atau lebih baru (ini {sys.version.split()[0]}).")
    python = venv_python()
    requirements = ROOT / "requirements.txt"
    wanted = sha256_of(requirements.read_bytes(), sys.version.split()[0][:4]) if requirements.exists() else ""
    marker = VENV / ".homeklin-requirements"
    if python.exists() and marker.exists() and marker.read_text().strip() == wanted:
        return python
    if offline:
        if python.exists():
            warn("requirements.txt berubah sejak .venv dibuat, tetapi --offline aktif: .venv dipakai apa adanya.")
            return python
        raise Fail("Lingkungan Python (.venv) belum dibuat. Jalankan sekali tanpa --offline (butuh internet untuk memasang requirements.txt).")
    if not python.exists():
        say("[1/6] Menyiapkan lingkungan Python (.venv) ...")
        result = run_quiet([sys.executable, "-m", "venv", str(VENV)])
        if result.returncode != 0:
            raise Fail(f"Gagal membuat .venv: {result.stderr.strip() or result.stdout.strip()}")
    say("[1/6] Memasang paket Python dari requirements.txt (pertama kali, atau berkas berubah) ...")
    result = subprocess.run([str(python), "-m", "pip", "install", "--disable-pip-version-check", "-q", "-r", str(requirements)])
    if result.returncode != 0:
        raise Fail("pip gagal memasang requirements.txt. Periksa koneksi internet, lalu jalankan lagi.")
    check_imports(python)
    marker.write_text(wanted)
    return python


def check_imports(python: Path) -> None:
    """Windows Application Control can block a freshly installed .pyd once ("DLL load failed"): retry a few times."""
    code = "import numpy, pandas, sklearn, scipy, matplotlib, joblib, pytest"
    for attempt in range(5):
        result = run_quiet([str(python), "-c", code])
        if result.returncode == 0:
            return
        time.sleep(2 + attempt * 2)
    raise Fail(f"Paket Python sudah terpasang tetapi tidak dapat dimuat: {result.stderr.strip()[-600:]}")


# ----------------------------------------------------------------------------- node and npm

class Node:
    def __init__(self, exe: str, npm_cli: str | None):
        self.exe = exe
        self.npm_cli = npm_cli

    def npm(self, *args: str) -> list[str]:
        if self.npm_cli:
            return [self.exe, self.npm_cli, *args]
        found = shutil.which("npm")
        if not found:
            raise Fail("npm tidak ditemukan di samping Node.")
        return [found, *args]

    def env(self, base: dict[str, str]) -> dict[str, str]:
        env = dict(base)
        env["PATH"] = str(Path(self.exe).parent) + os.pathsep + env.get("PATH", "")
        return env


def node_major(exe: str) -> int | None:
    result = run_quiet([exe, "--version"])
    match = re.match(r"v(\d+)\.", result.stdout.strip()) if result.returncode == 0 else None
    return int(match.group(1)) if match else None


def find_wheel_node() -> Node | None:
    packages = list(VENV.glob("Lib/site-packages/nodejs_wheel")) + list(VENV.glob("lib/python*/site-packages/nodejs_wheel"))
    for package in packages:
        names = ["node.exe"] if IS_WINDOWS else ["node"]
        exe = next((p for name in names for p in package.rglob(name) if p.is_file()), None)
        cli = next((p for p in (package / "lib/node_modules/npm/bin/npm-cli.js", package / "node_modules/npm/bin/npm-cli.js") if p.exists()), None)
        cli = cli or next((p for p in package.rglob("npm-cli.js") if p.parent.name == "bin" and "test" not in p.parts), None)
        if exe:
            return Node(str(exe), str(cli) if cli else None)
    return None


def npm_cli_beside(exe: str) -> str | None:
    base = Path(exe).resolve().parent
    for candidate in (base / "node_modules/npm/bin/npm-cli.js", base.parent / "lib/node_modules/npm/bin/npm-cli.js"):
        if candidate.exists():
            return str(candidate)
    return None


def ensure_node(python: Path, offline: bool) -> Node:
    system = shutil.which("node")
    if system and (node_major(system) or 0) >= MIN_NODE:
        return Node(system, npm_cli_beside(system))
    wheel = find_wheel_node()
    if wheel:
        return wheel
    reason = f"Node {MIN_NODE} atau lebih baru tidak ditemukan" if not system else f"Node {node_major(system)} terlalu lama (butuh {MIN_NODE}+)"
    if offline:
        raise Fail(f"{reason}, dan --offline aktif. Pasang Node {MIN_NODE}+ dari nodejs.org, atau jalankan sekali tanpa --offline agar Node diambil lewat pip.")
    say(f"[2/6] {reason}: Node dipasang lewat pip (paket nodejs-wheel, sudah termasuk npm) ...")
    result = subprocess.run([str(python), "-m", "pip", "install", "--disable-pip-version-check", "-q", "-r", str(ROOT / "requirements-node.txt")])
    wheel = find_wheel_node() if result.returncode == 0 else None
    if not wheel:
        raise Fail(f"Node tidak berhasil didapat. Pasang Node {MIN_NODE}+ dari nodejs.org lalu jalankan lagi.")
    return wheel


def ensure_node_modules(node: Node, offline: bool, env: dict[str, str]) -> None:
    lock = ROOT / "package-lock.json"
    wanted = sha256_of(lock.read_bytes(), (ROOT / "package.json").read_bytes())
    present = (ROOT / "node_modules" / ".package-lock.json").exists()
    if present and read_state().get("npm_hash") == wanted:
        return
    if present and offline:
        return
    if present and read_state().get("npm_hash") is None:
        # An install from before this launcher: trust it once.
        write_state(npm_hash=wanted)
        return
    if offline:
        raise Fail("node_modules belum ada dan --offline aktif. Jalankan `npm ci` sekali dengan internet, atau run.py tanpa --offline.")
    say("[3/6] Memasang paket Node (npm ci, pertama kali beberapa menit) ...")
    result = subprocess.run(node.npm("ci", "--no-audit", "--no-fund"), cwd=ROOT, env=env)
    if result.returncode != 0:
        raise Fail("`npm ci` gagal. Periksa koneksi internet dan package-lock.json.")
    write_state(npm_hash=wanted)


# ----------------------------------------------------------------------------- secrets and environment

def load_secrets() -> dict[str, str]:
    LOCAL.mkdir(parents=True, exist_ok=True)
    try:
        data = json.loads(SECRETS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    wanted = {
        "SUPABASE_SECRET_KEY": lambda: "sb_secret_" + secrets.token_urlsafe(32),
        "LOCAL_JWT_SECRET": lambda: secrets.token_hex(32),
        "MIDTRANS_SERVER_KEY": lambda: "SB-Mid-server-" + secrets.token_urlsafe(24),
        "CRON_SECRET": lambda: secrets.token_urlsafe(32),
    }
    changed = False
    for key, make in wanted.items():
        if not data.get(key):
            data[key] = make()
            changed = True
    if changed:
        SECRETS_FILE.write_text(json.dumps(data, indent=2), encoding="utf-8")
        try:
            os.chmod(SECRETS_FILE, 0o600)
        except OSError:
            pass
        say("Kunci rahasia acak dibuat di .local/secrets.json (tidak ikut git, hanya untuk komputer ini).")
    return data


def app_environment(node: Node, secret: dict[str, str]) -> dict[str, str]:
    env = node.env(os.environ.copy())
    env.update({
        "NEXT_TELEMETRY_DISABLED": "1",
        # `next build` otherwise asks registry.npmjs.org to check the lockfile (found by the offline proof).
        "NEXT_IGNORE_INCORRECT_LOCKFILE": "1",
        "NEXT_PUBLIC_SUPABASE_URL": f"http://127.0.0.1:{GATEWAY_PORT}",
        "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY": "sb_publishable_local",
        "SUPABASE_SECRET_KEY": secret["SUPABASE_SECRET_KEY"],
        "LOCAL_JWT_SECRET": secret["LOCAL_JWT_SECRET"],
        "MIDTRANS_API_URL": f"http://127.0.0.1:{PAYMENT_PORT}",
        "NEXT_PUBLIC_MIDTRANS_URL": f"http://127.0.0.1:{PAYMENT_PORT}",
        "MIDTRANS_SERVER_KEY": secret["MIDTRANS_SERVER_KEY"],
        "MIDTRANS_CLIENT_KEY": "local-client",
        "FRAUD_URL": f"http://127.0.0.1:{FRAUD_PORT}",
        "SITE_URL": f"http://localhost:{WEB_PORT}",
        "CRON_SECRET": secret["CRON_SECRET"],
        "LOCAL_MAIL_URL": f"http://127.0.0.1:{GATEWAY_PORT}/inbox",
        "SEED_DEMO_PASSWORD": DEMO_PASSWORD,
        # Order emails go to the local mailbox through the SMTP sink (any login is accepted).
        "SMTP_HOST": "127.0.0.1",
        "SMTP_PORT": str(SMTP_PORT),
        "SMTP_USER": "local",
        "SMTP_PASS": "local",
        "EMAIL_FROM": "HomeKlin <noreply@homeklin.local>",
    })
    env.pop("NODE_OPTIONS", None)
    shadow_dotenv(env)
    return env


def shadow_dotenv(env: dict[str, str]) -> None:
    """Keep a developer's .env (it may hold live keys for the old cloud setup) out of the local run.

    Next.js and scripts/seed.mjs read .env files, but never override a variable that already exists in
    the process environment. So every name found in a .env file that this launcher did not set itself
    is set to an empty string here, which makes the file's value unreachable."""
    for name in (".env", ".env.local", ".env.production", ".env.production.local", ".env.development", ".env.development.local"):
        try:
            text = (ROOT / name).read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for line in text.splitlines():
            match = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
            if match and match.group(1) not in env:
                env[match.group(1)] = ""


# ----------------------------------------------------------------------------- processes

_job = None


def windows_job():
    """A job object that kills every child when this launcher dies, however it dies (Windows)."""
    global _job
    if _job is not None or not IS_WINDOWS:
        return _job
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = kernel32.CreateJobObjectW(None, None)

        class Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

        class IoCounters(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in ("a", "b", "c", "d", "e", "f")]

        class Extended(ctypes.Structure):
            _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", IoCounters), ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

        info = Extended()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        kernel32.SetInformationJobObject(handle, 9, ctypes.byref(info), ctypes.sizeof(info))
        _job = (kernel32, handle)
    except Exception:  # best effort only
        _job = False
    return _job


class Service:
    def __init__(self, name: str, argv: list[str], env: dict[str, str], *, port: int, health: str, critical: bool,
                 ready_timeout: float = 60.0, ok_below: int = 500):
        self.name, self.argv, self.env = name, argv, env
        self.port, self.health, self.critical = port, health, critical
        self.ready_timeout, self.ok_below = ready_timeout, ok_below
        self.proc: subprocess.Popen | None = None
        self.log = LOGS / f"{name}.log"
        self.reported = False

    def start(self) -> None:
        LOGS.mkdir(parents=True, exist_ok=True)
        handle = open(self.log, "w", encoding="utf-8", errors="replace")
        kwargs: dict = {}
        if IS_WINDOWS:
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        else:
            kwargs["start_new_session"] = True
        self.proc = subprocess.Popen(self.argv, cwd=ROOT, env=self.env, stdin=subprocess.DEVNULL, stdout=handle,
                                     stderr=subprocess.STDOUT, **kwargs)
        job = windows_job()
        if job:
            try:
                job[0].AssignProcessToJobObject(job[1], int(self.proc._handle))  # type: ignore[attr-defined]
            except Exception:
                pass

    def wait_ready(self) -> bool:
        deadline = time.time() + self.ready_timeout
        while time.time() < deadline:
            if self.proc and self.proc.poll() is not None:
                return False
            status = http_status(self.health)
            if status is not None and status < self.ok_below:
                return True
            time.sleep(0.4)
        return False

    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def stop(self, grace: float = 8.0) -> None:
        proc = self.proc
        if not proc or proc.poll() is not None:
            return
        try:
            if IS_WINDOWS:
                proc.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                os.killpg(proc.pid, signal.SIGTERM)
        except (OSError, ValueError):
            pass
        try:
            proc.wait(timeout=grace)
            return
        except subprocess.TimeoutExpired:
            pass
        if IS_WINDOWS:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
        else:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass


def stop_gateway(service: Service, secret_key: str, port: int = GATEWAY_PORT) -> None:
    """The database must close cleanly: ask the gateway to shut itself down first."""
    if not service.alive():
        return
    try:
        request = urllib.request.Request(f"http://127.0.0.1:{port}/_local/shutdown", method="POST",
                                         headers={"apikey": secret_key, "authorization": f"Bearer {secret_key}"})
        urllib.request.urlopen(request, timeout=5).read()
        service.proc.wait(timeout=20)  # type: ignore[union-attr]
    except Exception:
        pass
    service.stop(grace=5)


# ----------------------------------------------------------------------------- build

def hash_sources(env: dict[str, str]) -> str:
    digest = hashlib.sha256()
    files: list[Path] = []
    for folder in ("src", "public"):
        base = ROOT / folder
        if base.exists():
            files += [p for p in base.rglob("*") if p.is_file() and not p.name.endswith(".d.json.ts")]
    for name in ("next.config.ts", "package.json", "package-lock.json", "tsconfig.json", "postcss.config.mjs", "next-env.d.ts"):
        if (ROOT / name).exists() and name != "next-env.d.ts":
            files.append(ROOT / name)
    for path in sorted(files):
        digest.update(str(path.relative_to(ROOT)).replace("\\", "/").encode())
        digest.update(path.read_bytes())
    for key in sorted(k for k in env if k.startswith("NEXT_PUBLIC_")):
        digest.update(f"{key}={env[key]}".encode())
    return digest.hexdigest()


def next_bin() -> str:
    return str(ROOT / "node_modules" / "next" / "dist" / "bin" / "next")


def ensure_build(node: Node, env: dict[str, str], force: bool) -> None:
    wanted = hash_sources(env)
    built = (ROOT / ".next" / "BUILD_ID").exists()
    if built and not force and read_state().get("build_hash") == wanted:
        say("[5/6] Build web sudah terbaru, dilewati.")
        return
    say("[5/6] Membangun aplikasi web (next build; pertama kali beberapa menit) ...")
    log = LOGS / "build.log"
    LOGS.mkdir(parents=True, exist_ok=True)
    with open(log, "w", encoding="utf-8", errors="replace") as handle:
        result = subprocess.run([node.exe, next_bin(), "build"], cwd=ROOT, env=env, stdout=handle, stderr=subprocess.STDOUT)
    if result.returncode != 0:
        raise Fail(f"`next build` gagal. Baris terakhir .local/logs/build.log:\n{tail(log, 30)}")
    write_state(build_hash=wanted)


# ----------------------------------------------------------------------------- commands

def seed(node: Node, env: dict[str, str]) -> list[tuple[str, str, str]]:
    say("[4/6] Mengisi data demo (aman diulang) ...")
    log = LOGS / "seed.log"
    result = subprocess.run([node.exe, "scripts/seed.mjs", "local"], cwd=ROOT, env=env, capture_output=True, text=True)
    log.write_text(result.stdout + result.stderr, encoding="utf-8")
    if result.returncode != 0:
        raise Fail(f"Pengisian data demo gagal:\n{(result.stdout + result.stderr).strip()[-1500:]}")
    accounts = []
    for line in result.stdout.splitlines():
        match = re.match(r"^\s+(?:created|updated)\s+(\w+)\s+(\S+@\S+)\s+(.*)$", line)
        if match:
            accounts.append((match.group(1), match.group(2), match.group(3).strip()))
    return accounts


def cron_loop(secret: str, stop: threading.Event) -> None:
    """Vercel ran these on a schedule; offline they run from here. Only the recording clean-up."""
    while not stop.wait(6 * 3600):
        try:
            request = urllib.request.Request(f"http://localhost:{WEB_PORT}/api/cron/recordings", headers={"authorization": f"Bearer {secret}"})
            urllib.request.urlopen(request, timeout=60).read()
        except Exception:
            pass


def cmd_start(args: argparse.Namespace) -> int:
    python = ensure_venv(args.offline)
    node = ensure_node(python, args.offline)
    secret = load_secrets()
    env = app_environment(node, secret)
    ensure_node_modules(node, args.offline, env)
    guard_python_path = ""
    if args.deny_network:
        # The offline proof: Node processes load local/netguard.cjs, Python processes local/netguard/sitecustomize.py.
        LOGS.mkdir(parents=True, exist_ok=True)
        (LOGS / "netguard.log").write_text("", encoding="utf-8")
        env["HOMEKLIN_NETGUARD_LOG"] = str(LOGS / "netguard.log")
        env["NODE_OPTIONS"] = f'--require "{(ROOT / "local" / "netguard.cjs").as_posix()}"'
        guard_python_path = str(ROOT / "local" / "netguard")
        say("--deny-network: setiap sambungan keluar dari komputer ini ditolak dan dicatat di .local/logs/netguard.log")

    wanted_ports = {"web": WEB_PORT, "gateway": GATEWAY_PORT, "mail (SMTP)": SMTP_PORT, "payment simulator": PAYMENT_PORT, "fraud service": FRAUD_PORT}
    busy = [f"  port {port} ({name})" for name, port in wanted_ports.items() if port_in_use(port)]
    if busy:
        raise Fail("Port berikut sedang dipakai, kemungkinan run.py lain atau proses lama yang belum berhenti:\n" + "\n".join(busy) +
                   "\nHentikan dulu (Windows: `netstat -ano | findstr \":3000 :54321\"` lalu `taskkill /PID <nomor> /F`; tutup jendela run.py yang lama; port yang dipakai: 3000, 54321, 54325, 54330, 54340), kemudian jalankan lagi.")

    if args.reset:
        say("--reset: menghapus database, berkas, dan kunci lokal ...")
        for path in (LOCAL / "db", LOCAL / "storage", LOCAL / "payment", LOCAL / "fraud"):
            shutil.rmtree(path, ignore_errors=True)
        (LOCAL / "jwt-es256.json").unlink(missing_ok=True)

    services: list[Service] = []
    gateway_env = dict(env, LOCAL_GATEWAY_PORT=str(GATEWAY_PORT), LOCAL_SMTP_PORT=str(SMTP_PORT), LOCAL_DB_DIR=str(LOCAL / "db"))
    gateway = Service("gateway", [node.exe, "local/server.mjs"], gateway_env, port=GATEWAY_PORT,
                      health=f"http://127.0.0.1:{GATEWAY_PORT}/_local/health", critical=True, ready_timeout=180, ok_below=300)
    services.append(gateway)
    stop_flag = threading.Event()

    def shutdown(code: int = 0) -> int:
        stop_flag.set()
        say("\nMenghentikan semua layanan ...")
        for service in reversed(services):
            if service is gateway:
                stop_gateway(service, secret["SUPABASE_SECRET_KEY"])
            else:
                service.stop()
        say("Berhenti. Database tersimpan di .local/db.")
        return code

    # Ctrl+C or a terminate signal ends up in the same clean shutdown.
    def on_signal(_signo, _frame):
        raise KeyboardInterrupt

    for name in ("SIGTERM", "SIGBREAK"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), on_signal)

    try:
        say("[4/6] Menyalakan gateway lokal (database, login, penyimpanan, kotak surat) ...")
        gateway.start()
        if not gateway.wait_ready():
            raise Fail(f"Gateway tidak mau menyala. Baris terakhir .local/logs/gateway.log:\n{tail(gateway.log)}")

        payment_script = ROOT / "local" / "payment" / "server.mjs"
        if payment_script.exists():
            payment_env = dict(env, MIDTRANS_SIM_PORT=str(PAYMENT_PORT), MIDTRANS_NOTIFY_URL=f"http://localhost:{WEB_PORT}/api/payments/midtrans",
                               MIDTRANS_SIM_DATA=str(LOCAL / "payment"), MIDTRANS_APP_ORIGIN=f"http://localhost:{WEB_PORT}")
            payment = Service("payment", [node.exe, "local/payment/server.mjs"], payment_env, port=PAYMENT_PORT,
                              health=f"http://127.0.0.1:{PAYMENT_PORT}/health", critical=False, ready_timeout=30)
            services.append(payment)
            payment.start()
            if not payment.wait_ready():
                warn(f"Simulator pembayaran tidak menyala; pembayaran tidak akan jalan. Lihat .local/logs/payment.log:\n{tail(payment.log, 8)}")
        else:
            warn("local/payment/server.mjs tidak ada: jalan tanpa simulator pembayaran.")

        if (ROOT / "fraud" / "service.py").exists():
            fraud_env = dict(os.environ, PYTHONUNBUFFERED="1", FRAUD_PORT=str(FRAUD_PORT))
            if guard_python_path:
                fraud_env.update(PYTHONPATH=guard_python_path + os.pathsep + fraud_env.get("PYTHONPATH", ""), HOMEKLIN_NETGUARD_LOG=env["HOMEKLIN_NETGUARD_LOG"])
            fraud = Service("fraud", [str(python), "-m", "fraud.service", "--port", str(FRAUD_PORT)], fraud_env, port=FRAUD_PORT,
                            health=f"http://127.0.0.1:{FRAUD_PORT}/health", critical=False, ready_timeout=180)
            services.append(fraud)
            fraud.start()
            if not fraud.wait_ready():
                warn(f"Layanan skor fraud tidak menyala; aplikasi memakai aturan cadangan. Lihat .local/logs/fraud.log:\n{tail(fraud.log, 8)}")
        else:
            warn("fraud/service.py tidak ada: jalan tanpa layanan fraud (aplikasi memakai aturan cadangan).")

        accounts = [] if args.no_seed else seed(node, env)
        ensure_build(node, env, args.rebuild)

        web = Service("web", [node.exe, next_bin(), "start", "-p", str(WEB_PORT), "-H", "localhost"], dict(env, NODE_ENV="production"), port=WEB_PORT,
                      health=f"http://localhost:{WEB_PORT}/", critical=True, ready_timeout=90, ok_below=500)
        services.append(web)
        say("[6/6] Menyalakan aplikasi web ...")
        web.start()
        if not web.wait_ready():
            raise Fail(f"Aplikasi web tidak mau menyala. Baris terakhir .local/logs/web.log:\n{tail(web.log)}")
        threading.Thread(target=cron_loop, args=(secret["CRON_SECRET"], stop_flag), daemon=True).start()

        say("\n" + "=" * 70)
        say("HomeKlin sudah jalan (semuanya di komputer ini, tanpa internet)")
        say("=" * 70)
        say(f"  Situs web          http://localhost:{WEB_PORT}")
        say(f"  Kotak surat lokal  http://127.0.0.1:{GATEWAY_PORT}/inbox   (kode masuk dan email pesanan muncul di sini)")
        say(f"  Simulator bayar    http://127.0.0.1:{PAYMENT_PORT}/simulator")
        say(f"  Layanan skor fraud http://127.0.0.1:{FRAUD_PORT}/health")
        say(f"  Catatan (log)      {LOGS}")
        if accounts:
            say(f"\n  Akun demo (fiktif, hanya lokal), kata sandi semuanya: {DEMO_PASSWORD}")
            for role, email, name in accounts:
                say(f"    {role:<9} {email:<30} {name}")
        say("\nTekan Ctrl+C untuk menghentikan semuanya.\n")
        if not args.no_browser:
            webbrowser.open(f"http://localhost:{WEB_PORT}")

        while True:
            time.sleep(0.7)
            for service in services:
                if service.proc and service.proc.poll() is not None and not service.reported:
                    service.reported = True
                    message = f"{service.name} berhenti sendiri (kode {service.proc.returncode}). Baris terakhir {service.log.name}:\n{tail(service.log, 10)}"
                    if service.critical:
                        say(f"[error] {message}")
                        return shutdown(1)
                    warn(message)
    except KeyboardInterrupt:
        return shutdown(0)
    except Fail as error:
        say(f"\n[error] {error}")
        shutdown(1)
        return 1
    except BaseException:
        shutdown(1)
        raise


def run_stream(argv: list[str], env: dict[str, str], label: str) -> int:
    say(f"\n== {label}")
    return subprocess.run(argv, cwd=ROOT, env=env).returncode


def cmd_test(args: argparse.Namespace) -> int:
    python = ensure_venv(args.offline)
    node = ensure_node(python, args.offline)
    secret = load_secrets()
    env = app_environment(node, secret)
    ensure_node_modules(node, args.offline, env)
    results: dict[str, int] = {}

    if not args.skip_typecheck:
        results["typecheck"] = run_stream(node.npm("run", "typecheck"), env, "typecheck (next typegen && tsc --noEmit)")

    if not args.skip_js:
        port = free_port()
        key, jwt = "sb_secret_" + secrets.token_urlsafe(24), secrets.token_hex(24)
        gateway_env = dict(env, LOCAL_GATEWAY_PORT=str(port), LOCAL_DB_DIR="memory", LOCAL_SMTP_PORT="off", SUPABASE_SECRET_KEY=key,
                           LOCAL_JWT_SECRET=jwt, LOCAL_RATE_LIMIT="0", LOCAL_EMAIL_COOLDOWN="0")
        gateway = Service("gateway-test", [node.exe, "local/server.mjs"], gateway_env, port=port,
                          health=f"http://127.0.0.1:{port}/_local/health", critical=True, ready_timeout=180, ok_below=300)
        say(f"\nMenyalakan gateway uji sekali pakai di port {port} (database di memori) ...")
        gateway.start()
        try:
            if not gateway.wait_ready():
                raise Fail(f"Gateway uji tidak menyala:\n{tail(gateway.log)}")
            # The unit tests expect an environment without the offline app's settings (Midtrans, SMTP ...).
            clean = node.env(os.environ.copy())
            for name in env:
                if name != "PATH" and name not in os.environ:
                    clean.pop(name, None)
            test_env = dict(clean, NEXT_TELEMETRY_DISABLED="1", TEST_SUPABASE_URL=f"http://127.0.0.1:{port}", TEST_SUPABASE_PUBLISHABLE_KEY="sb_publishable_local",
                            TEST_SUPABASE_SECRET_KEY=key, TEST_SEED_DEMO_PASSWORD=DEMO_PASSWORD, NODE_ENV="test")
            test_env.pop("NEXT_PUBLIC_SUPABASE_URL", None)  # the tests refuse a test URL equal to the "live" one
            vitest = [node.exe, str(ROOT / "node_modules" / "vitest" / "vitest.mjs"), "run", *args.vitest_args]
            results["vitest"] = run_stream(vitest, test_env, "vitest (unit + integration against the test gateway)")
        finally:
            stop_gateway(gateway, key, port)

    if not args.skip_py:
        if (ROOT / "tests_py").exists():
            pytest_env = dict(os.environ, PYTHONPATH=str(ROOT), PYTHONUTF8="1")
            results["pytest"] = run_stream([str(python), "-m", "pytest", "tests_py", "-q"], pytest_env, "pytest (tests_py)")
        else:
            warn("tests_py/ tidak ada: pytest dilewati.")

    say("\n== ringkasan")
    for name, code in results.items():
        say(f"  {name:<10} {'lulus' if code == 0 else 'GAGAL'}")
    return 0 if all(code == 0 for code in results.values()) else 1


E2E_WEB_PORT, E2E_GATEWAY_PORT, E2E_PAYMENT_PORT, E2E_FRAUD_PORT = 3100, 54421, 54430, 54440
E2E_DEFAULT = ["landing", "catalog", "auth-customer", "booking-flow", "payment", "admin-console"]


def cmd_e2e(args: argparse.Namespace) -> int:
    """Playwright e2e suite against throw-away local services (no Supabase test project, no keys).

    Starts a gateway with an in-memory database, the payment simulator and the fraud service on their
    own ports (so a running `python run.py` is not disturbed, except that the web build in .next is
    replaced: run.py rebuilds it on its next start), then runs `npx playwright test` on the given
    spec names (default: a reasonable subset). The app under test is built and started by Playwright
    itself (playwright.config.ts) on port 3100."""
    python = ensure_venv(args.offline)
    node = ensure_node(python, args.offline)
    secret = load_secrets()
    env = app_environment(node, secret)
    ensure_node_modules(node, args.offline, env)
    busy = [f"  port {p}" for p in (E2E_WEB_PORT, E2E_GATEWAY_PORT, E2E_PAYMENT_PORT, E2E_FRAUD_PORT) if port_in_use(p)]
    if busy:
        raise Fail("Port uji e2e sedang dipakai:\n" + "\n".join(busy))
    key, jwt = "sb_secret_" + secrets.token_urlsafe(24), secrets.token_hex(24)
    sim_key = "SB-Mid-server-" + secrets.token_urlsafe(16)
    site = f"http://localhost:{E2E_WEB_PORT}"
    base = dict(env, LOCAL_JWT_SECRET=jwt, SUPABASE_SECRET_KEY=key, MIDTRANS_SERVER_KEY=sim_key, SITE_URL=site,
                MIDTRANS_API_URL=f"http://127.0.0.1:{E2E_PAYMENT_PORT}", NEXT_PUBLIC_MIDTRANS_URL=f"http://127.0.0.1:{E2E_PAYMENT_PORT}",
                FRAUD_URL=f"http://127.0.0.1:{E2E_FRAUD_PORT}", LOCAL_MAIL_URL=f"http://127.0.0.1:{E2E_GATEWAY_PORT}/inbox")
    gateway = Service("gateway-e2e", [node.exe, "local/server.mjs"], dict(base, LOCAL_GATEWAY_PORT=str(E2E_GATEWAY_PORT), LOCAL_DB_DIR="memory",
                      LOCAL_SMTP_PORT="off", LOCAL_RATE_LIMIT="0", LOCAL_EMAIL_COOLDOWN="0", LOCAL_AUTOCONFIRM="1"), port=E2E_GATEWAY_PORT,
                      health=f"http://127.0.0.1:{E2E_GATEWAY_PORT}/_local/health", critical=True, ready_timeout=180, ok_below=300)
    payment = Service("payment-e2e", [node.exe, "local/payment/server.mjs"], dict(base, MIDTRANS_SIM_PORT=str(E2E_PAYMENT_PORT),
                      MIDTRANS_NOTIFY_URL=f"{site}/api/payments/midtrans", MIDTRANS_SIM_DATA=str(LOCAL / "payment-e2e"), MIDTRANS_APP_ORIGIN=site),
                      port=E2E_PAYMENT_PORT, health=f"http://127.0.0.1:{E2E_PAYMENT_PORT}/health", critical=False, ready_timeout=30)
    fraud = Service("fraud-e2e", [str(python), "-m", "fraud.service", "--port", str(E2E_FRAUD_PORT)], dict(os.environ, PYTHONUNBUFFERED="1"),
                    port=E2E_FRAUD_PORT, health=f"http://127.0.0.1:{E2E_FRAUD_PORT}/health", critical=False, ready_timeout=180)
    started: list[Service] = []
    try:
        say(f"\nMenyalakan layanan uji e2e (gateway {E2E_GATEWAY_PORT}, simulator {E2E_PAYMENT_PORT}, fraud {E2E_FRAUD_PORT}) ...")
        for service in (gateway, payment, fraud):
            service.start()
            started.append(service)
            if not service.wait_ready():
                raise Fail(f"{service.name} tidak menyala:\n{tail(service.log)}")
        # The suite's web build prerenders pages from the catalog, so the catalog must
        # exist before Playwright builds the app: seed the throw-away database first.
        seed_env = dict(base, NEXT_PUBLIC_SUPABASE_URL=f"http://127.0.0.1:{E2E_GATEWAY_PORT}")
        catalog_js = ('import { createClient } from "@supabase/supabase-js"; import { seedCatalog, seedFaq } from "./scripts/seed.mjs"; '
                      'const c = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } }); '
                      'console.log(JSON.stringify(await seedCatalog({ client: c }))); await seedFaq({ client: c });')
        seeded = subprocess.run([node.exe, "--input-type=module", "-e", catalog_js], cwd=ROOT, env=seed_env, capture_output=True, text=True)
        if seeded.returncode != 0:
            raise Fail("Pengisian katalog uji gagal:\n" + (seeded.stdout + seeded.stderr).strip()[-1200:])
        test_env = node.env(os.environ.copy())
        for name in base:
            if name != "PATH" and name not in os.environ:
                test_env.pop(name, None)
        test_env.update({k: base[k] for k in ("MIDTRANS_SERVER_KEY", "MIDTRANS_API_URL", "NEXT_PUBLIC_MIDTRANS_URL", "FRAUD_URL", "SITE_URL", "CRON_SECRET",
                                              "LOCAL_JWT_SECRET", "LOCAL_MAIL_URL", "MIDTRANS_CLIENT_KEY", "NEXT_TELEMETRY_DISABLED")})
        test_env.update(TEST_SUPABASE_URL=f"http://127.0.0.1:{E2E_GATEWAY_PORT}", TEST_SUPABASE_PUBLISHABLE_KEY="sb_publishable_local",
                        TEST_SUPABASE_SECRET_KEY=key, TEST_SEED_DEMO_PASSWORD=DEMO_PASSWORD, PW_PORT=str(E2E_WEB_PORT),
                        SEED_DEMO_PASSWORD=DEMO_PASSWORD, SMTP_USER="", SMTP_PASS="", PW_WORKERS=os.environ.get("PW_WORKERS", "3"))
        test_env.pop("NEXT_PUBLIC_SUPABASE_URL", None)
        specs = args.specs or E2E_DEFAULT
        npx = shutil.which("npx") or shutil.which("npx.cmd") or "npx"
        say(f"Menjalankan Playwright: {' '.join(specs)}")
        code = run_stream([npx, "playwright", "test", *specs, *(["--project", args.project] if args.project else [])], test_env, "playwright e2e")
        write_state(build_hash="")  # the e2e build replaced .next; the next normal start builds again
        return code
    finally:
        for service in reversed(started):
            if service is gateway:
                stop_gateway(service, key, E2E_GATEWAY_PORT)
            else:
                service.stop()


def cmd_module(module: str, extra: list[str], args: argparse.Namespace) -> int:
    python = ensure_venv(args.offline)
    env = dict(os.environ, PYTHONUTF8="1", PYTHONPATH=str(ROOT), PYTHONUNBUFFERED="1", FRAUD_URL=f"http://127.0.0.1:{FRAUD_PORT}")
    return subprocess.run([str(python), "-m", module, *extra], cwd=ROOT, env=env).returncode


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="run.py", description="HomeKlin offline launcher.", formatter_class=argparse.RawDescriptionHelpFormatter,
                                     epilog="Subcommands: test | reproduce | demo   (python run.py <name> --help)")
    parser.add_argument("--offline", action="store_true", help="never touch the network; fail clearly if a prerequisite is missing")
    parser.add_argument("--reset", action="store_true", help="delete the local database and files first")
    parser.add_argument("--no-browser", action="store_true", help="do not open the browser")
    parser.add_argument("--no-seed", action="store_true", help="do not run the (idempotent) demo seed")
    parser.add_argument("--deny-network", action="store_true", help="refuse every connection that leaves this machine (Node and Python) and log it to .local/logs/netguard.log: the offline proof")
    parser.add_argument("--rebuild", action="store_true", help="force `next build`")
    sub = parser.add_subparsers(dest="command")
    test = sub.add_parser("test", help="typecheck, vitest against a throw-away gateway, pytest")
    test.add_argument("--skip-typecheck", action="store_true")
    test.add_argument("--skip-js", action="store_true")
    test.add_argument("--skip-py", action="store_true")
    test.add_argument("vitest_args", nargs="*", help="extra arguments for vitest, e.g. tests/integration/booking.test.ts")
    e2e = sub.add_parser("e2e", help="Playwright e2e suite against throw-away local services (default: a subset)")
    e2e.add_argument("--project", choices=["mobile", "desktop"], help="only this Playwright project")
    e2e.add_argument("specs", nargs="*", help="spec name filters, e.g. landing payment (default: landing catalog auth-customer booking-flow payment admin-console)")
    sub.add_parser("reproduce", help="the practicum numbers again").add_argument("rest", nargs=argparse.REMAINDER)
    sub.add_parser("demo", help="the scripted analyst scenario").add_argument("rest", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    os.environ.setdefault("NEXT_TELEMETRY_DISABLED", "1")
    try:
        if args.command == "test":
            return cmd_test(args)
        if args.command == "e2e":
            return cmd_e2e(args)
        if args.command == "reproduce":
            return cmd_module("fraud.reproduce", args.rest, args)
        if args.command == "demo":
            return cmd_module("fraud.demo", args.rest, args)
        return cmd_start(args)
    except Fail as error:
        say(f"[error] {error}")
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
