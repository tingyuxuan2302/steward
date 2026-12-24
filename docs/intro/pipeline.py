"""象形流水线图。改完跑：python3 docs/intro/pipeline.py，输出 pipeline.svg 和 images/09-pipeline.png"""
import shutil, subprocess, tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
W, H = 1600, 760
INK, AMBER, PALE, GRAY = "#171717", "#f59e0b", "#fde9c4", "#e7e7e7"
BELT = 500  # 传送带上沿
out = []
add = out.append
S = f'stroke="{INK}" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"'

def g(x, y, body, rot=0, k=1):
    add(f'<g transform="translate({x} {y}) rotate({rot}) scale({k})">{body}</g>')
# 以下零件的原点都在底边中点
def bubble(fill="#fff", inner="dots"):
    b = f'<path d="M-32 -72h64a16 16 0 0 1 16 16v28a16 16 0 0 1 -16 16h-36l-18 12v-12h-10a16 16 0 0 1 -16 -16v-28a16 16 0 0 1 16 -16z" fill="{fill}" {S}/>'
    return b + "".join(f'<circle cx="{x}" cy="-42" r="5" fill="{INK}"/>' for x in (-19, 0, 19))
DOC = (f'<path d="M-32 -88h44l22 22v66h-66z" fill="#fff" {S}/><path d="M12 -88v22h22" fill="none" {S}/>'
       f'<path d="M-17 -46h34M-17 -30h34M-17 -14h20" fill="none" {S}/>')
def box(mark="", w=100, h=84):
    return (f'<rect x="{-w/2}" y="{-h}" width="{w}" height="{h}" rx="6" fill="{PALE}" {S}/>'
            f'<path d="M{-w/2} {-h+24}h{w}" fill="none" {S}/><path d="M-10 {-h}v24h20v-24" fill="#fff" {S}/>' + mark)
CODE = f'<path d="M-16 -44l-14 14l14 14M16 -44l14 14l-14 14M5 -48l-10 36" fill="none" {S}/>'
SEAL = f'<circle cx="0" cy="-30" r="21" fill="{AMBER}" {S}/><path d="M-9 -30l7 7l12 -13" fill="none" {S}/>'

add(f'<rect width="{W}" height="{H}" fill="#fff"/>')
X = [180, 490, 800, 1110, 1420]

# 你：站在传送带后面，举着印章
px = X[3]
add(f'<path d="M{px-78} {BELT}v-120a56 56 0 0 1 56 -56h44a56 56 0 0 1 56 56v120z" fill="{AMBER}" {S}/>')
add(f'<path d="M{px-18} 330v-34h36v34l-18 20z" fill="#fff" {S}/>')
add(f'<circle cx="{px}" cy="252" r="52" fill="#fff" {S}/>')
add(f'<path d="M{px-52} 250c-6 -48 26 -68 56 -66c34 0 54 28 48 66c-12 -4 -20 -14 -24 -28c-20 14 -52 18 -80 28z" fill="{INK}" {S}/>')
add(f'<circle cx="{px-17}" cy="262" r="5" fill="{INK}"/><circle cx="{px+19}" cy="262" r="5" fill="{INK}"/><path d="M{px-10} 280q11 9 22 0" fill="none" {S}/>')

# 机器人：站在传送带后面
rx = X[2]
add(f'<path d="M{rx} 188v-30" fill="none" {S}/><circle cx="{rx}" cy="148" r="12" fill="{AMBER}" {S}/>')
add(f'<rect x="{rx-62}" y="336" width="124" height="{BELT-336}" rx="22" fill="{GRAY}" {S}/>')
add(f'<rect x="{rx-22}" y="308" width="44" height="28" fill="#fff" {S}/>')
add(f'<rect x="{rx-92}" y="228" width="184" height="52" rx="12" fill="{GRAY}" {S}/><rect x="{rx-74}" y="188" width="148" height="122" rx="30" fill="#fff" {S}/>')
add(f'<rect x="{rx-52}" y="212" width="104" height="58" rx="20" fill="{INK}"/>')
add(f'<circle cx="{rx-22}" cy="241" r="10" fill="{AMBER}"/><circle cx="{rx+22}" cy="241" r="10" fill="{AMBER}"/><path d="M{rx-14} 289h28" fill="none" {S}/>')

# 传送带
for x in (150, 490, 800, 1110, 1450):
    add(f'<path d="M{x} {BELT+56}v56M{x-26} {BELT+112}h52" fill="none" {S}/>')
add(f'<rect x="60" y="{BELT}" width="1480" height="60" rx="30" fill="{INK}"/>')
for i in range(17):
    x = 90 + i * 88.75
    add(f'<circle cx="{x}" cy="{BELT+30}" r="17" fill="#fff"/><circle cx="{x}" cy="{BELT+30}" r="5" fill="{INK}"/>')

# 1 活进来：消息掉进漏斗
g(112, 132, bubble(), -14, .92); g(236, 116, bubble(PALE), 10, .92); g(176, 214, bubble(AMBER), -4, .92)
fx = X[0]
add(f'<path d="M{fx-108} 236h216l-66 86v44h-84v-44z" fill="{GRAY}" {S}/><path d="M{fx-122} 236h244" fill="none" {S} />')
g(fx, BELT - 3, bubble(), 0)
g(335, BELT - 3, bubble(), 0)

# 2 它先查：放大镜
mx = X[1]
add('<g transform="translate(0 -30)">')
add(f'<path d="M{mx+54} 384l74 -92" fill="none" stroke="{INK}" stroke-width="24" stroke-linecap="round"/><path d="M{mx+76} 357l50 -62" fill="none" stroke="{AMBER}" stroke-width="13" stroke-linecap="round"/>')
add(f'<circle cx="{mx}" cy="432" r="80" fill="#fff" {S}/><circle cx="{mx}" cy="432" r="66" fill="{PALE}" {S}/>')
add(f'<path d="M{mx-20} 414a20 20 0 1 1 30 18q-10 6 -10 18" fill="none" stroke="{INK}" stroke-width="10" stroke-linecap="round"/><circle cx="{mx}" cy="468" r="6.5" fill="{INK}"/>')
add('</g>')
g(640, BELT - 3, DOC)

# 3 它来干：机械臂夹着箱子
g(rx, BELT - 3, box(CODE, 108, 92))
for s in (-1, 1):
    add(f'<path d="M{rx+s*62} 364L{rx+s*94} 404L{rx+s*62} 446" fill="none" stroke="{INK}" stroke-width="22" stroke-linejoin="round" stroke-linecap="round"/>'
        f'<path d="M{rx+s*62} 364L{rx+s*94} 404L{rx+s*62} 446" fill="none" stroke="#fff" stroke-width="12" stroke-linejoin="round" stroke-linecap="round"/>'
        f'<circle cx="{rx+s*94}" cy="404" r="11" fill="{AMBER}" {S}/><circle cx="{rx+s*60}" cy="448" r="13" fill="#fff" {S}/>')
g(961, BELT - 3, box(CODE))

# 4 你拍板：印章
g(px, BELT - 3, box("", 108, 66))
add(f'<rect x="{px-40}" y="404" width="80" height="22" rx="5" fill="{INK}" {S}/><path d="M{px-9} 376h18v28h-18z" fill="{INK}" {S}/>')
for c, w in ((INK, 36), (AMBER, 26)):
    add(f'<path d="M{px+62} 356L{px+70} 398L{px+24} 382" fill="none" stroke="{c}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/>')
add(f'<circle cx="{px+2}" cy="374" r="18" fill="#fff" {S}/>')
g(1262, BELT - 3, box(SEAL))

# 5 交出去
g(X[4], BELT - 3, box(SEAL.replace('r="21"', 'r="27"').replace('cy="-30"', 'cy="-40"').replace("M-9 -30l7 7l12 -13", "M-12 -40l9 9l16 -17"), 136, 112))
add(f'<path d="M{X[4]-52} 352l-14 -26M{X[4]} 340v-32M{X[4]+52} 352l14 -26" fill="none" {S.replace(INK, AMBER)}/>')

for x, s in zip(X, ("活进来", "它先查", "它来干", "你拍板", "交出去")):
    you = s == "你拍板"
    if you:
        add(f'<rect x="{x-74}" y="640" width="148" height="58" rx="29" fill="{AMBER}"/>')
    add(f'<text x="{x}" y="681" font-size="34" font-weight="600" text-anchor="middle" fill="{INK}">{s}</text>')

svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" font-family="PingFang SC, -apple-system, system-ui, sans-serif">\n' + "\n".join(out) + "\n</svg>\n"
(HERE / "pipeline.svg").write_text(svg)
d = Path(tempfile.mkdtemp())
try:
    (d / "p.html").write_text(f'<meta charset="utf-8"><style>*{{margin:0}}svg{{display:block}}</style>{svg}')
    subprocess.run([CHROME, "--headless=new", f"--user-data-dir={d}/p", "--no-first-run", "--hide-scrollbars", "--force-device-scale-factor=2",
        f"--window-size={W},{H}", f"--screenshot={HERE}/images/09-pipeline.png", (d / "p.html").as_uri()], check=True, stderr=subprocess.DEVNULL, timeout=90)
finally:
    shutil.rmtree(d, ignore_errors=True)
