"""排字合成封面：先 python3 render.py 渲染主视觉，再 python3 cover.py"""
import pathlib, shutil, subprocess, tempfile
HERE = pathlib.Path(__file__).parent
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
CSS = """*{margin:0}body{position:relative;overflow:hidden;background:#111;color:#f4f2ee;font-family:"PingFang SC",sans-serif;-webkit-font-smoothing:antialiased}
img{position:absolute;left:-1%;top:0;width:102%;height:102%}div{position:absolute}h1{font-weight:500;line-height:1.3;letter-spacing:.03em}p{color:#b3b1ac;letter-spacing:.04em}"""
VIEWS = {
    "wide": (900, 383, '<div style="left:64px;top:92px"><h1 style="font-size:60px">所有的事，<br>都交给它</h1><p style="font-size:19px;margin-top:20px">我的私人 Agent 助理 Steward</p></div>'),
    "square": (500, 500, '<div style="left:0;right:0;top:50px;text-align:center"><h1 style="font-size:54px;line-height:1.28"><span style="margin-right:-.5em">所有的事，</span><br>都交给它</h1><p style="font-size:19px;margin-top:14px">我的私人 Agent 助理</p></div>'),
}
for name, (w, h, body) in VIEWS.items():
    d = pathlib.Path(tempfile.mkdtemp())
    try:
        (d/"c.html").write_text(f'<meta charset="utf-8"><style>{CSS}body{{width:{w}px;height:{h+40}px}}main{{position:absolute;overflow:hidden;width:{w+4}px;height:{h+4}px}}</style><main><img src="{(HERE/f"bell-{name}.png").as_uri()}">{body}</main>')
        subprocess.run([CHROME, "--headless=new", f"--user-data-dir={d}/p", "--no-first-run", "--hide-scrollbars", "--force-device-scale-factor=3",
            f"--window-size={w+4},{h+40}", f"--screenshot={HERE}/cover-{name}.png", (d/"c.html").as_uri()], check=True, stderr=subprocess.DEVNULL, timeout=90)
        # Chrome 截图最底几行会有杂色，多截一截再裁回目标尺寸（偏移写 0 会被 sips 当成居中）
        subprocess.run(["sips", "-c", str(h*3), str(w*3), "--cropOffset", "1", "1", f"{HERE}/cover-{name}.png"], check=True, stdout=subprocess.DEVNULL)
    finally:
        shutil.rmtree(d, ignore_errors=True)
