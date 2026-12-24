"""生成产品架构图 architecture.svg。改完跑：python3 docs/intro/architecture.py"""
from pathlib import Path

W, H = 1600, 1030
INK, SUB, LINE, BG = "#171717", "#6b6b6b", "#d9d9d9", "#fafafa"
out = []
def rect(x, y, w, h, fill="#fff", stroke=LINE, r=12, sw=1.5):
    out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}"/>')
def text(x, y, s, size=18, fill=INK, weight=400, anchor="start"):
    out.append(f'<text x="{x}" y="{y}" font-size="{size}" fill="{fill}" font-weight="{weight}" text-anchor="{anchor}">{s}</text>')
def arrow(x1, y1, x2, y2, color=INK):
    """只画横线或竖线，箭头手绘，不依赖 marker"""
    out.append(f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{color}" stroke-width="2.5"/>')
    a = 8
    if x1 == x2:
        d = a if y2 > y1 else -a
        pts = f"{x2-6},{y2-d} {x2+6},{y2-d} {x2},{y2+d*0.4}"
    else:
        d = a if x2 > x1 else -a
        pts = f"{x2-d},{y2-6} {x2-d},{y2+6} {x2+d*0.4},{y2}"
    out.append(f'<polygon points="{pts}" fill="{color}"/>')
def cell(x, y, w, h, title, sub, stroke=LINE):
    rect(x, y, w, h, "#fff", stroke, 10)
    text(x + w / 2, y + h / 2 - 7, title, 18, INK, 600, "middle")
    text(x + w / 2, y + h / 2 + 19, sub, 14, SUB, 400, "middle")

rect(0, 0, W, H, "#fff", "#fff", 0)
text(40, 56, "Steward 产品架构", 30, INK, 700)
text(W - 40, 54, "调度和数据都在你自己的 Mac 上，模型用 Claude", 17, SUB, 400, "end")

# 你
rect(300, 86, 1000, 118, "#171717", "#171717", 16)
text(324, 118, "你 · 桌面客户端", 19, "#fff", 700)
for i, (t, s) in enumerate([("今日", "派活、日程、待办"), ("待你决定", "改两笔就能发"), ("对话 / 终端 / 改动", "随时接手"), ("流水 / 搜索", "它做过什么")]):
    x = 324 + i * 241
    out.append(f'<rect x="{x}" y="132" width="229" height="56" rx="9" fill="#2b2b2b"/>')
    text(x + 114, 156, t, 16, "#fff", 600, "middle")
    text(x + 114, 177, s, 13, "#b5b5b5", 400, "middle")

# 你 <-> agentd
arrow(620, 204, 620, 262)
text(608, 240, "派活、拍板", 16, INK, 600, "end")
arrow(980, 266, 980, 210, "#b45309")
text(994, 240, "要你定的、做完的", 16, "#b45309", 600)

# agentd
rect(300, 268, 1000, 584, BG, "#a3a3a3", 16, 2)
text(324, 300, "agentd · 常驻后台", 19, INK, 700)
rows = [
    ("接活", "#6d28d9", "#f3efff", [("攒消息、套剧本", "连发几条合成一件"), ("认出是哪件事", "一件事一条对话"), ("排队", "同时跑几个可配")]),
    ("干活", "#15803d", "#ecfdf3", [("Claude Code 终端", "一个任务一个"), ("独立 worktree", "分支由你定"), ("你的 skills / MCP", "分诊时只带必需的")]),
    ("守住", "#b45309", "#fff7e6", [("执行前", "解析命令，拦或问你"), ("执行时", "git pre-push 兜底"), ("记账", "先记后做，结果回填")]),
    ("不掉线", "#0369a1", "#eaf6fd", [("等人", "对方回了接着做"), ("重启 / 断网", "续同一个会话"), ("合盖", "真醒了再跑")]),
]
RY, RH, GAP = 318, 108, 24
for i, (name, c, bg, cells) in enumerate(rows):
    y = RY + i * (RH + GAP)
    rect(324, y, 952, RH, bg, bg, 12)
    text(384, y + RH / 2 + 7, name, 21, c, 700, "middle")
    for j, (t, s) in enumerate(cells):
        cell(450 + j * 274, y + 14, 262, RH - 28, t, s)
    if i < 2:
        arrow(384, y + RH, 384, y + RH + GAP - 4)

# 左：来源
def side(x, title, items):
    rect(x, 268, 200, 584, "#fff", LINE, 16)
    text(x + 100, 300, title, 19, INK, 700, "middle")
    for i, (t, s) in enumerate(items):
        cell(x + 14, 318 + i * 105, 172, 91, t, s)
side(40, "活从哪来", [("你", "一句话派活"), ("Slack", "私信、@ 你"), ("Meegle", "需求、缺陷、排期"), ("Google 日历", "只读"), ("定时", "周报、到点提醒")])
side(1360, "活干到哪去", [("Git / GitLab", "推功能分支"), ("Slack", "回到原会话"), ("浏览器", "页面走查"), ("MCP / CLI", "公司内部系统"), ("合并 MR", "只能你来")])
arrow(240, 372, 318, 372, "#6d28d9")
yc = RY + 2 * (RH + GAP) + RH / 2
arrow(1276, yc, 1354, yc, "#b45309")
yd = RY + 3 * (RH + GAP) + RH / 2
arrow(1360, yd, 1282, yd, "#0369a1")
text(1318, yc - 12, "放行", 14, "#b45309", 600, "middle")
text(1318, yd - 12, "回音", 14, "#0369a1", 600, "middle")

# 本地数据
arrow(800, 852, 800, 886)
rect(300, 892, 1000, 100, "#fff", "#a3a3a3", 16, 2)
text(324, 924, "本地数据 ~/.personal-agent", 18, INK, 700)
for i, (t, s) in enumerate([("ledger.sqlite", "任务、动作、决定、待办"), ("transcripts/", "完整执行日志"), ("playbooks/", "你的剧本，不进仓库"), ("config.yaml", "仓库、受保护分支、并发数")]):
    x = 324 + i * 241
    text(x, 953, t, 16, INK, 600)
    text(x, 975, s, 14, SUB)

svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" font-family="PingFang SC, -apple-system, system-ui, sans-serif">\n' + "\n".join(out) + "\n</svg>\n"
Path(__file__).with_name("architecture.svg").write_text(svg)
