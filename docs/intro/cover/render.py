"""渲染服务铃主视觉：python3 render.py [采样数] [缩放]，输出 bell-wide.png / bell-square.png"""
import http.server, pathlib, shutil, subprocess, sys, tempfile, threading, time
HERE = pathlib.Path(__file__).parent
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
SPP = int(sys.argv[1]) if len(sys.argv) > 1 else 900
SCALE = float(sys.argv[2]) if len(sys.argv) > 2 else 1
# 名称: 宽, 高, 铃的水平偏移, 垂直偏移, 焦距
VIEWS = {"wide": (2700, 1149, .60, -.05, 2.6), "square": (1500, 1500, 0, -.2, 2.1)}
def render(name):
    w, h, sx, sy, zoom = VIEWS[name]; w, h = int(w*SCALE), int(h*SCALE)
    got, ev = [], threading.Event()
    class S(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_GET(self):
            self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers()
            self.wfile.write((HERE/"bell.html").read_bytes())
        def do_POST(self):
            got.append(self.rfile.read(int(self.headers["Content-Length"]))); self.send_response(204); self.end_headers(); ev.set()
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), S); threading.Thread(target=srv.serve_forever, daemon=True).start()
    d = tempfile.mkdtemp()
    try:
        t0 = time.time()
        p = subprocess.Popen([CHROME, "--headless=new", f"--user-data-dir={d}", "--no-first-run", "--use-angle=metal", "--remote-debugging-port=0",
            f"http://127.0.0.1:{srv.server_port}/?w={w}&h={h}&spp={SPP}&sx={sx}&sy={sy}&zoom={zoom}"], stderr=subprocess.DEVNULL)
        ok = ev.wait(550); p.terminate(); p.wait(); srv.shutdown()
    finally:
        shutil.rmtree(d, ignore_errors=True)
    if not ok or got[0][:3] == b"ERR": sys.exit(f"{name} 渲染失败: {got[:1] or '超时'}")
    (HERE/f"bell-{name}.png").write_bytes(got[0]); print(name, w, h, f"{time.time()-t0:.0f}s")
for n in VIEWS: render(n)
