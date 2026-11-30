#!/usr/bin/env python3
"""Offline proof (Windows): runs the whole product with `python run.py --offline --deny-network`, plays the
persona scenario in a real browser, and shows that nothing left the machine, in two independent ways:

  1. the network guards (local/netguard.cjs for Node, local/netguard/sitecustomize.py for Python) refuse any
     connection to a non-loopback address and log it: the log must stay empty;
  2. while the scenario runs, the TCP table (netstat) is sampled every second for every process that
     run.py started: no connection to a non-loopback address may appear.

    python scripts/offline-proof.py          (stop any other run.py first: the ports must be free)

The result is printed and written to .local/offline-proof.json. Standard library only.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOGS = ROOT / ".local" / "logs"


def descendants(root_pid: int) -> set[int]:
    """The process ids below root_pid (Windows, one PowerShell call)."""
    out = subprocess.run(
        ["powershell", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress"],
        capture_output=True, text=True, timeout=30,
    ).stdout
    rows = json.loads(out or "[]")
    children: dict[int, list[int]] = {}
    for row in rows:
        children.setdefault(row["ParentProcessId"], []).append(row["ProcessId"])
    found, todo = {root_pid}, [root_pid]
    while todo:
        for child in children.get(todo.pop(), []):
            if child not in found:
                found.add(child)
                todo.append(child)
    return found


def is_loopback(address: str) -> bool:
    address = address.strip("[]")
    return address.startswith("127.") or address in ("::1", "0.0.0.0", "::", "*", "localhost") or address.startswith("::ffff:127.")


def main() -> int:
    if os.name != "nt":
        print("The connection sampling uses Windows tools; on this system only the network guard log applies (run.py --offline --deny-network).")
        return 2
    python = sys.executable
    guard_log = LOGS / "netguard.log"
    print("Starting: python run.py --offline --deny-network --no-browser --rebuild ...")
    stack = subprocess.Popen([python, "run.py", "--offline", "--deny-network", "--no-browser"], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             text=True, encoding="utf-8", errors="replace", creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
    lines: list[str] = []
    ready = threading.Event()

    def pump() -> None:
        for line in stack.stdout:  # type: ignore[union-attr]
            lines.append(line.rstrip())
            if "Tekan Ctrl+C untuk menghentikan semuanya" in line or "[error]" in line:
                ready.set()
        ready.set()

    threading.Thread(target=pump, daemon=True).start()
    started = time.time()
    if not ready.wait(600) or not any("Tekan Ctrl+C untuk menghentikan semuanya" in line for line in lines):
        print("The stack did not start:\n" + "\n".join(lines[-15:]))
        stack.kill()
        return 1
    print(f"Stack up after {time.time() - started:.0f} s.")

    seen: dict[str, int] = {}
    outside: set[str] = set()
    stop = threading.Event()

    def sample() -> None:
        pids: set[int] = set()
        refreshed = 0.0
        while not stop.is_set():
            if time.time() - refreshed > 3:
                try:
                    pids = descendants(stack.pid)
                except Exception:
                    pass
                refreshed = time.time()
            text = subprocess.run(["netstat", "-ano", "-p", "tcp"], capture_output=True, text=True).stdout
            for row in text.splitlines():
                parts = row.split()
                if len(parts) < 5 or parts[0] != "TCP" or not parts[4].isdigit() or int(parts[4]) not in pids:
                    continue
                state, remote = parts[3], parts[2].rsplit(":", 1)[0]
                if state == "LISTENING":
                    continue
                seen[state] = seen.get(state, 0) + 1
                if not is_loopback(remote):
                    outside.add(f"{parts[1]} -> {parts[2]} {state} pid {parts[4]}")
            stop.wait(1.0)

    sampler = threading.Thread(target=sample, daemon=True)
    sampler.start()

    npx = shutil.which("npx") or shutil.which("npx.cmd") or "npx"
    print("Playing the persona scenario (real browser) ...")
    scenario = subprocess.run([npx, "playwright", "test", "--config", "playwright.uas.config.ts"], cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace")
    passed = re.search(r"(\d+) passed", scenario.stdout)
    failed = re.search(r"(\d+) failed", scenario.stdout)
    time.sleep(2)
    stop.set()
    sampler.join(timeout=5)

    stack.send_signal(signal.CTRL_BREAK_EVENT)
    try:
        stack.wait(30)
    except subprocess.TimeoutExpired:
        stack.kill()

    refused = [line for line in guard_log.read_text(encoding="utf-8").splitlines() if line.strip()] if guard_log.exists() else []
    result = {
        "scenario_passed": int(passed.group(1)) if passed else 0,
        "scenario_failed": int(failed.group(1)) if failed else 0,
        "tcp_samples_by_state": seen,
        "non_loopback_connections": sorted(outside),
        "netguard_refusals": refused,
    }
    (ROOT / ".local" / "offline-proof.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps(result, indent=2))
    ok = result["scenario_passed"] > 0 and not result["scenario_failed"] and not outside and not refused
    print("\nOFFLINE PROOF: " + ("PASSED, nothing left this machine." if ok else "FAILED, see above."))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
