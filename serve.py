"""Serve the web app locally without browser caching: python3 serve.py [port]

The plain `python3 -m http.server` lets the browser reuse old script files, so after
an update the page can run a mix of old and new code. This server tells the browser
to check every file each time.
"""
import functools
import http.server
import os
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
DOCS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "docs")


class NoCache(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


handler = functools.partial(NoCache, directory=DOCS)
print(f"Web-app op http://localhost:{PORT}  (stoppen: Ctrl+C)")
http.server.ThreadingHTTPServer(("localhost", PORT), handler).serve_forever()
