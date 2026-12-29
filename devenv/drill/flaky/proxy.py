"""Drill behind a proxy whose /profiles.json fails for a while.

Used by devenv/app-test-cancel-failure.sh. Everything is passed through to
UPSTREAM unchanged, except GET /profiles.json, which answers 503 from the
first /query.json until FAIL_PROFILES_FOR seconds later. In that window the
plugin's cancel after a query timeout fails, and its background retry has to
pick the query up once the window closes.
"""
import http.client
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

UPSTREAM = urlsplit(os.environ.get("UPSTREAM", "http://drill:8047"))
FAIL_FOR = float(os.environ.get("FAIL_PROFILES_FOR", "12"))
HOP_BY_HOP = {"connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-connection", "host"}

lock = threading.Lock()
first_query = None  # monotonic time of the first /query.json


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write(time.strftime("%H:%M:%S ") + (fmt % args) + "\n")

    def handle_any(self):
        global first_query
        with lock:
            if self.path.startswith("/query.json") and first_query is None:
                first_query = time.monotonic()
            first = first_query
        if self.path.startswith("/profiles.json") and first is not None and time.monotonic() - first < FAIL_FOR:
            self.log_message("503 for %s, %.0f s into the failure window", self.path, time.monotonic() - first)
            self.send_response(503)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
        conn = http.client.HTTPConnection(UPSTREAM.hostname, UPSTREAM.port or 80, timeout=3600)
        try:
            conn.request(self.command, self.path, body=body, headers=headers)
            resp = conn.getresponse()
            data = resp.read()
            self.send_response(resp.status)
            for k, v in resp.getheaders():
                if k.lower() not in HOP_BY_HOP and k.lower() != "content-length":
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            # The plugin gave up on the request while Drill was still working on it.
            self.log_message("client went away during %s %s", self.command, self.path)
        finally:
            conn.close()

    do_GET = do_POST = do_PUT = do_DELETE = handle_any


if __name__ == "__main__":
    sys.stderr.write("proxying to %s; /profiles.json fails for %.0f s after the first query\n" % (UPSTREAM.geturl(), FAIL_FOR))
    ThreadingHTTPServer(("", 8047), Handler).serve_forever()
