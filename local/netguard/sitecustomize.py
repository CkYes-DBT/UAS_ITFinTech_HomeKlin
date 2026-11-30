"""Offline proof for Python (python run.py --deny-network): any connection to an address that is not on
this machine is refused and written to HOMEKLIN_NETGUARD_LOG. Python imports this file by itself because
run.py puts this folder first on PYTHONPATH."""
import os
import socket
import time

_LOG = os.environ.get("HOMEKLIN_NETGUARD_LOG")
_real_connect = socket.socket.connect
_real_connect_ex = socket.socket.connect_ex
_real_getaddrinfo = socket.getaddrinfo
_real_sendto = socket.socket.sendto


def _is_local(host) -> bool:
    if host is None or host == "":
        return True
    value = str(host).lower().strip("[]")
    return value in ("localhost", "::1", "::", "0.0.0.0", "::ffff:127.0.0.1") or value.startswith("127.")


def _refuse(kind: str, host, port=None) -> OSError:
    if _LOG:
        try:
            with open(_LOG, "a", encoding="utf-8") as handle:
                handle.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} pid={os.getpid()} {kind} {host}:{port if port is not None else ''}\n")
        except OSError:
            pass
    return OSError(101, f"netguard: {kind} to {host} refused (this run may not leave the machine)")


def _address(address):
    return (address[0], address[1] if len(address) > 1 else None) if isinstance(address, tuple) else (None, None)


def _connect(self, address):
    host, port = _address(address)
    if self.family in (socket.AF_INET, socket.AF_INET6) and not _is_local(host):
        raise _refuse("connect", host, port)
    return _real_connect(self, address)


def _connect_ex(self, address):
    host, port = _address(address)
    if self.family in (socket.AF_INET, socket.AF_INET6) and not _is_local(host):
        _refuse("connect", host, port)
        return 101
    return _real_connect_ex(self, address)


def _sendto(self, data, *rest):
    address = rest[-1] if rest else None
    host, port = _address(address)
    if self.family in (socket.AF_INET, socket.AF_INET6) and address is not None and not _is_local(host):
        raise _refuse("udp", host, port)
    return _real_sendto(self, data, *rest)


def _getaddrinfo(host, *args, **kwargs):
    if host is not None and not _is_local(host):
        try:
            socket.inet_pton(socket.AF_INET, host)
        except (OSError, TypeError):
            try:
                socket.inet_pton(socket.AF_INET6, host)
            except (OSError, TypeError):
                raise socket.gaierror(socket.EAI_NONAME, str(_refuse("dns", host)))
    return _real_getaddrinfo(host, *args, **kwargs)


socket.socket.connect = _connect
socket.socket.connect_ex = _connect_ex
socket.socket.sendto = _sendto
socket.getaddrinfo = _getaddrinfo
