"""Networking helpers for yt-dlp on a host whose default route is a Tailscale
exit node.

A tiny local HTTP CONNECT proxy binds every outbound socket to the physical
interface (SO_BINDTODEVICE), bypassing the exit node without touching system
routing. yt-dlp/ffmpeg downloads can then reach YouTube directly.
"""
import os
import socket
import socketserver
import subprocess
import threading

_PROXY_URL = None
_PROXY_LOCK = threading.Lock()


def source_address():
    """Kept for callers that still want a bindable local IPv4 address."""
    candidates = []
    configured = (os.environ.get("YTDLP_SOURCE_ADDRESS") or "").strip()
    if configured:
        candidates.append(configured)
    try:
        out = subprocess.check_output(["hostname", "-I"], timeout=2)
        candidates.extend(out.decode().split())
    except Exception:
        pass
    seen = set()
    for ip in candidates:
        ip = ip.strip()
        if not ip or ip in seen or ":" in ip:
            continue
        seen.add(ip)
        if (ip.startswith("127.") or ip.startswith("169.254.")
                or ip.startswith("100.") or ip.startswith("172.17.")):
            continue
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind((ip, 0))
            return ip
        except OSError:
            continue
        finally:
            sock.close()
    return None


def physical_interface():
    configured = (os.environ.get("YTDLP_INTERFACE") or "").strip()
    if configured:
        return configured
    try:
        with open("/proc/net/route") as f:
            next(f)
            for line in f:
                parts = line.split()
                if len(parts) < 2:
                    continue
                iface, dest = parts[0], parts[1]
                if dest != "00000000":
                    continue
                if iface.startswith(("tailscale", "lo", "docker", "veth", "br-")):
                    continue
                return iface
    except Exception:
        pass
    for iface in ("wlo1", "wlan0", "eth0"):
        if os.path.isdir(f"/sys/class/net/{iface}"):
            return iface
    return None


def _connect_out(host, port, iface):
    infos = socket.getaddrinfo(host, int(port), socket.AF_INET, socket.SOCK_STREAM)
    last_err = None
    for family, socktype, proto, _, addr in infos:
        sock = socket.socket(family, socktype, proto)
        try:
            if iface:
                sock.setsockopt(socket.SOL_SOCKET, 25, iface.encode())
            sock.settimeout(30)
            sock.connect(addr)
            return sock
        except OSError as e:
            last_err = e
            try:
                sock.close()
            except OSError:
                pass
    raise last_err or OSError("Could not connect")


class _ProxyHandler(socketserver.StreamRequestHandler):
    def handle(self):
        iface = getattr(self.server, "iface", None)
        try:
            request = self.rfile.readline(65536).decode("latin-1")
            if not request:
                return
            parts = request.strip().split(" ", 2)
            if len(parts) < 2 or parts[0].upper() != "CONNECT":
                self.wfile.write(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
                return
            host, _, port = parts[1].rpartition(":")
            while True:
                line = self.rfile.readline(65536)
                if not line or line in (b"\r\n", b"\n"):
                    break
            upstream = _connect_out(host, int(port), iface)
            self.connection.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")

            def pipe(src, dst):
                try:
                    while True:
                        data = src.recv(65536)
                        if not data:
                            break
                        dst.sendall(data)
                except OSError:
                    pass
                try:
                    dst.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

            t1 = threading.Thread(target=pipe, args=(self.connection, upstream), daemon=True)
            t2 = threading.Thread(target=pipe, args=(upstream, self.connection), daemon=True)
            t1.start()
            t2.start()
            t1.join()
            t2.join()
            upstream.close()
        except Exception:
            try:
                self.connection.close()
            except OSError:
                pass


class _ProxyServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def local_proxy_url():
    """Start (once per process) the local interface-bound proxy."""
    global _PROXY_URL
    if _PROXY_URL:
        return _PROXY_URL
    with _PROXY_LOCK:
        if _PROXY_URL:
            return _PROXY_URL
        iface = physical_interface()
        if not iface:
            return None
        server = _ProxyServer(("127.0.0.1", 0), _ProxyHandler)
        server.iface = iface
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        _PROXY_URL = f"http://127.0.0.1:{server.server_address[1]}"
        return _PROXY_URL
