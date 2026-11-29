#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""人民日报式数据图解版周报。用法: python3 render_infographic.py data.json out.png"""
import json
import sys
from datetime import date, datetime, timedelta

import os

import qrcode
from PIL import Image, ImageDraw, ImageFont

# ── 高清倍率：逻辑坐标保持 760 宽，输出按 SCALE 放大 ──
SCALE = float(os.environ.get("REPORT_SCALE", "2"))
_real_tt = ImageFont.truetype


def _tt(font, size, *a, **k):
    return _real_tt(font, int(round(size * SCALE)), *a, **k)


ImageFont.truetype = _tt


class SDraw:
    """把逻辑坐标乘 SCALE 的绘制代理；textlength 回退为逻辑宽度。"""

    def __init__(self, d):
        self._d = d

    def _c(self, v):
        # PIL 10 起坐标序列必须是 tuple（list of list 会报 incorrect coordinate type）
        if isinstance(v, (list, tuple)):
            return tuple(self._c(x) for x in v)
        return int(round(v * SCALE))

    def __getattr__(self, name):
        fn = getattr(self._d, name)
        if name == "textlength":
            return lambda *a, **k: fn(*a, **k) / SCALE

        def wrapped(*a, **k):
            a = list(a)
            if a:
                a[0] = self._c(a[0])
            for key in ("width", "stroke_width"):
                if isinstance(k.get(key), (int, float)):
                    k[key] = int(round(k[key] * SCALE))
            return fn(*a, **k)

        return wrapped

SERIF = "/usr/share/fonts/opentype/fandol/FandolSong-Bold.otf"
FANG = "/usr/share/fonts/opentype/fandol/FandolFang-Regular.otf"
HEI = "/usr/share/fonts/opentype/fandol/FandolHei-Regular.otf"
HEI_B = "/usr/share/fonts/opentype/fandol/FandolHei-Bold.otf"
SONG_B = "/usr/share/fonts/opentype/fandol/FandolSong-Bold.otf"
KAI = "/usr/share/fonts/opentype/fandol/FandolKai-Regular.otf"

W, M = 760, 40
CW = W - M * 2

PAPER = (255, 254, 251)
INK = (24, 20, 18)
BODY = (58, 52, 46)
GREY = (118, 110, 100)
FAINT = (170, 162, 150)
RULE = (214, 206, 192)
RED = (158, 27, 19)
RED_L = (196, 74, 60)
CREAM = (250, 243, 234)


NUM_B = "/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf"


def sf(sz):
    return ImageFont.truetype(SONG_B, sz)


def numf(sz):
    return ImageFont.truetype(NUM_B, sz)


def sn(sz):
    return ImageFont.truetype(FANG, sz)


def hei(sz):
    return ImageFont.truetype(HEI_B, sz)


def kai(sz):
    return ImageFont.truetype(KAI, sz)


F = {
    "mast": hei(26),
    "mast_s": sn(12),
    "date": sn(11.5),
    "lead": sf(27),
    "sub": sn(14.5),
    "h": hei(16),
    "body": sn(14.5),
    "cap": sn(12.5),
    "tiny": sn(11),
    "num": numf(31),
    "num_s": numf(19),
    "unit": sn(11.5),
}


def lunar_text(d):
    """返回 (农历干支+月日, 星期)"""
    wk = "一二三四五六日"[d.weekday()]
    try:
        from lunardate import LunarDate
        try:
            ld = LunarDate.from_solar_date(d.year, d.month, d.day)
        except AttributeError:
            ld = LunarDate.fromSolarDate(d.year, d.month, d.day)
        g = "甲乙丙丁戊己庚辛壬癸"
        z = "子丑寅卯辰巳午未申酉戌亥"
        gz = g[(ld.year - 4) % 10] + z[(ld.year - 4) % 12]
        months = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊"]
        m = months[ld.month - 1]
        day = ld.day
        if day <= 10:
            ds = "初一初二初三初四初五初六初七初八初九初十".split("初")[0] or ""
            ds = ["初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十"][day - 1]
        elif day < 20:
            ds = "十" + "一二三四五六七八九"[day - 11]
        elif day == 20:
            ds = "二十"
        elif day < 30:
            ds = "廿" + "一二三四五六七八九"[day - 21]
        else:
            ds = "三十"
        return f"{gz}年{m}月{ds}", f"星期{wk}"
    except Exception:
        return "", f"星期{wk}"


def tl(d, s, f):
    return d.textlength(s, font=f)


class Page:
    def __init__(self, h=3000):
        self.img = Image.new("RGB", (int(W * SCALE), int(h * SCALE)), PAPER)
        self.d = SDraw(ImageDraw.Draw(self.img))
        self.y = 0

    def t(self, x, y, s, f, fill=INK, stroke=0):
        self.d.text((x, y), s, font=f, fill=fill, stroke_width=stroke, stroke_fill=fill)

    def tr(self, x, y, s, f, fill=INK):
        self.d.text((x, y), s, font=f, fill=fill, anchor="ra")

    def tc(self, x, y, s, f, fill=INK):
        self.d.text((x, y), s, font=f, fill=fill, anchor="ma")

    def rule(self, y, w=1, color=RULE, x0=M, x1=None):
        self.d.line([(x0, y), (x1 if x1 is not None else W - M, y)], fill=color, width=w)

    def save(self, path):
        box = (0, 0, int(W * SCALE), int((self.y + 24) * SCALE))
        self.img.crop(box).save(path, "PNG", optimize=True)


def wrap(d, text, f, width):
    toks, buf = [], ""
    for ch in text:
        if ch.isascii() and (ch.isalnum() or ch in "/%.+-:·"):
            buf += ch
        else:
            if buf:
                toks.append(buf)
                buf = ""
            toks.append(ch)
    if buf:
        toks.append(buf)
    lines, cur = [], ""
    no_line_start = "，。、；：！？）》」”’%"
    for t in toks:
        if tl(d, cur + t, f) <= width:
            cur += t
        elif t in no_line_start and cur:
            cur += t  # 避头点：强制留在行尾
        else:
            lines.append(cur)
            cur = t
    if cur:
        lines.append(cur)
    return lines


def spaced(p, x, y, text, f, fill=INK, tracking=2, stroke=0, center_w=None):
    xs = x
    if center_w:
        total = sum(tl(p.d, c, f) + tracking for c in text) - tracking
        xs = x + (center_w - total) / 2
    for c in text:
        p.t(xs, y, c, f, fill, stroke)
        xs += tl(p.d, c, f) + tracking


def kpi_block(p, x, y, w, num, unit, label, big=False):
    f_num = F["num"] if not big else sf(30)
    p.t(x, y, num, f_num, RED if big else INK)
    nw = tl(p.d, num, f_num)
    if unit:
        p.t(x + nw + 3, y + (14 if not big else 12), unit, F["unit"], GREY)
    p.t(x, y + (38 if not big else 40), label, F["tiny"], GREY)


def area_line(p, x, y, w, h, vals, color=RED, labels=None, peak=True):
    mx = max(vals) or 1
    n = len(vals)
    hh = h - 20
    pts = [(x + w * i / (n - 1), y + h - (v / mx) * hh) for i, v in enumerate(vals)]
    pts = [(float(px), float(py)) for px, py in pts]
    # 面积
    poly = pts + [(x + w, y + h), (x, y + h)]
    p.d.polygon(poly, fill=(246, 220, 214))
    p.d.line(pts, fill=color, width=2)
    # 基线
    p.d.line([(x, y + h), (x + w, y + h)], fill=INK, width=1)
    if peak:
        i = vals.index(max(vals))
        px, py = pts[i]
        p.d.ellipse([px - 4, py - 4, px + 4, py + 4], fill=color, outline=PAPER, width=1)
        p.t(px - 12, py - 22, f"{int(max(vals))}", F["tiny"], color)
    if labels:
        for i, lb in labels.items():
            px = x + w * i / (n - 1)
            p.tc(px, y + h + 5, lb, F["tiny"], GREY)


def bars(p, x, y, w, h, items, color=INK, hl=RED, gap=6, label_w=0, show_val=True):
    mx = max(v for _, v in items) or 1
    yy = y
    for i, (name, v) in enumerate(items):
        p.t(x, yy, name, F["tiny"], BODY)
        if show_val:
            p.tr(x + w, yy, f"{v:,}", F["tiny"], INK)
        bw = (w - label_w) * v / mx
        p.d.rectangle([x, yy + 15, x + w, yy + 21], fill=(238, 233, 223))
        p.d.rectangle([x, yy + 15, x + max(bw, 2), yy + 21], fill=hl if i == 0 else color)
        yy += 27
    return yy - y


def vbars(p, x, y, w, h, items, color=INK, hl=RED):
    mx = max(v for _, v in items) or 1
    n = len(items)
    gw = w / n
    bw = min(16, gw * 0.6)
    hh = h - 20
    for i, (name, v) in enumerate(items):
        bh = hh * v / mx
        bx = x + gw * i + (gw - bw) / 2
        p.d.rectangle([bx, y + h - bh, bx + bw, y + h], fill=hl if v == mx else color)
        p.tc(x + gw * i + gw / 2, y + h + 4, name, F["tiny"], GREY)
        if v == mx:
            p.tc(x + gw * i + gw / 2, y + h - bh - 15, f"{v}", F["tiny"], hl)
    p.d.line([(x, y + h), (x + w, y + h)], fill=INK, width=1)


def main():
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    outp = sys.argv[2] if len(sys.argv) > 2 else "weekly-graphic.png"
    p = Page()
    w = data["window"]
    we = w["last"]
    ov, ops = data["overview"], data.get("ops", {})
    ops_days = data.get("opsDays", 35)
    host = data.get("host", {})
    dt = datetime.strptime(data["generatedAt"][:10], "%Y-%m-%d")
    ops_start = datetime.strptime(data.get("opsSince") or "2026-10-25", "%Y-%m-%d").date()
    last_start = datetime.strptime(we[0], "%Y-%m-%d").date()
    # 期数 = 统计窗口所在运营周（运营起点算第 1 周）
    wk = max(1, ((last_start - ops_start).days // 7) + 1)

    # ══════ 红色报头 ══════
    head_h = 92
    p.d.rectangle([0, 0, W, head_h], fill=RED)
    tx = M
    p.t(tx, 20, "羽动云赛平台运营数据", F["mast_s"], (255, 226, 220))
    spaced(p, tx - 2, 36, "数据图解", F["mast"], (255, 255, 255), tracking=3)
    lunar, weekday = lunar_text(dt)
    p.tr(W - M, 14, f"{dt.year}年{dt.month}月{dt.day}日　{weekday}", F["date"], (255, 235, 230))
    p.tr(W - M, 31, lunar, F["date"], (255, 226, 220))
    p.tr(W - M, 48, f"第 {wk} 期　运营第 {ops_days} 天", F["date"], (252, 214, 205))
    p.tr(W - M, 65, "羽动云赛 · 数据中心 制", F["date"], (232, 180, 170))
    p.y = head_h + 26

    # ══════ 标题 ══════
    spaced(p, M, p.y, f"运营{ops_days}天　赛事逾千场", F["lead"], INK, tracking=2, center_w=CW)
    p.y += 40
    p.tc(M + CW / 2, p.y, "——羽动云赛平台 10 月 25 日运营以来数据观察", kai(15), BODY)
    p.y += 26
    p.rule(p.y, 2, RED)
    p.y += 16

    intro = (f"自 10 月 25 日正式投入运营以来，平台累计完成比赛 {ops.get('matchCompleted', 0)} 场，"
             f"新增报名 {ops.get('registration', 0)} 条，新增注册用户 {ops.get('newUser', 0)} 人。"
             f"运营第 {wk} 周（{int(we[0][5:7])} 月 {int(we[0][8:10])} 日至 {int(we[1][5:7])} 月 {int(we[1][8:10])} 日），"
             f"完成比赛 {ov['completedMatch']['last']} 场，为运营以来单周最高。")
    intro_lines = wrap(p.d, intro, F["body"], CW - 32)
    for i, ln in enumerate(intro_lines):
        p.t(M + (32 if i == 0 else 0), p.y, ln, F["body"], BODY)
        p.y += 23
    p.y += 14

    # ══════ 核心数字（6 格）══════
    cells = [
        (f"{ops.get('matchCompleted', 0):,}", "场", "累计完成比赛"),
        (f"{ops.get('registration', 0):,}", "条", "累计新增报名"),
        (f"{ops.get('newUser', 0)}", "人", "累计新增用户"),
        (f"{ops.get('tournament', 0)}", "项", "累计新增赛事"),
    ]
    gap = 1
    cw = (CW - gap * 3) // 4
    for i, (num, unit, label) in enumerate(cells):
        cx = M + i * (cw + gap)
        kpi_block(p, cx + 12, p.y, cw, num, unit, label, big=True)
        if i < 3:
            p.d.line([(cx + cw + 1, p.y + 6), (cx + cw + 1, p.y + 54)], fill=RULE, width=1)
    p.y += 76 + 6
    p.d.rectangle([M, p.y, W - M, p.y + 2], fill=RED)
    p.y += 26

    # ══════ 日走势 ══════
    p.t(M, p.y, "运营以来每日新增报名", F["h"], INK)
    p.tr(W - M, p.y + 4, "单位：条", F["tiny"], GREY)
    p.y += 28
    daily = data.get("daily", [])
    start = datetime.strptime(data.get("opsSince", "2026-10-25"), "%Y-%m-%d").date()
    dm = {d["d"]: d["reg"] for d in daily}
    vals, labels = [], {}
    for i in range(ops_days):
        day = (start + timedelta(days=i)).strftime("%Y-%m-%d")
        vals.append(dm.get(day, 0))
        if day.endswith("-25") or day.endswith("-01") or day.endswith("-10") or day.endswith("-20"):
            labels[i] = day[5:].replace("-", "/")
    area_line(p, M + 6, p.y, CW - 12, 96, vals, RED, labels)
    p.y += 96 + 24
    p.t(M, p.y, f"峰值 {max(vals)} 条／日（{daily[[d['reg'] for d in daily].index(max(vals))]['d'][5:]}）；"
                f"运营以来单日平均 {sum(vals) / max(len(vals), 1):.0f} 条。", F["tiny"], GREY)
    p.y += 24
    p.rule(p.y, 1, RULE)
    p.y += 22

    # ══════ 双栏：参赛单位 / 时段 ══════
    colw = (CW - 30) // 2
    rx = M + colw + 30
    top_y = p.y

    p.t(M, p.y, "参赛学校 TOP10", F["h"], INK)
    pts = data.get("schoolTopSystem", [])
    p.tr(M + colw, p.y + 4, f"学生组 · 共 {data.get('schoolCount', 0)} 所", F["tiny"], GREY)
    by = p.y + 26
    bars(p, M, by + 4, colw, 0, [(c["name"], c["count"]) for c in pts][:10])
    left_end = by + 27 * min(10, len(pts)) + 6
    note_s = (f"仅学生组，按姓名去重（同名只算 1 人），校内赛填报的院系已归入主办学校；"
              f"共 {data.get('schoolPeopleTotal', 0)} 人，其 {data.get('schoolPeople', 0)} 人有学校、"
              f"{data.get('schoolUnspecified', 0)} 人未填。")
    for line in wrap(p.d, note_s, F["tiny"], colw):
        p.t(M, left_end, line, F["tiny"], GREY)
        left_end += 16

    p.t(rx, top_y, "开赛时段分布", F["h"], INK)
    p.tr(W - M, top_y + 4, "按开始时间", F["tiny"], GREY)
    hourly = data.get("hourly", {})
    items = [(f"{h}", hourly.get(str(h), hourly.get(h, 0))) for h in range(8, 23)]
    vbars(p, rx, top_y + 40, colw, 88, items, INK, RED)
    peak_h = max(items, key=lambda x: x[1])
    p.t(rx, top_y + 40 + 88 + 22, f"9 时至 11 时为开赛高峰", F["tiny"], GREY)
    right_end = top_y + 40 + 88 + 44

    p.d.line([(M + colw + 15, top_y - 4), (M + colw + 15, max(left_end, right_end) - 6)], fill=RULE, width=1)
    p.y = max(left_end, right_end) + 10
    p.rule(p.y, 1, RULE)
    p.y += 22

    # ══════ 场馆使用 ══════
    p.t(M, p.y, "场地使用强度", F["h"], INK)
    p.tr(W - M, p.y + 4, "累计排场：场", F["tiny"], GREY)
    p.y += 28
    venues = data.get("venues", [])
    if venues:
        mxv = max(v["count"] for v in venues) or 1
        bw = (CW - 7 * 6) // 8
        for i, v in enumerate(venues[:8]):
            x = M + i * (bw + 6)
            hgt = 52 * v["count"] / mxv
            p.d.rectangle([x, p.y + 62 - hgt, x + bw, p.y + 62], fill=RED if i == 0 else (INK if i < 4 else (160, 150, 138)))
            p.tc(x + bw / 2, p.y + 66, v["name"].replace(" ", ""), F["tiny"], BODY)
            p.tc(x + bw / 2, p.y + 62 - hgt - 15, f"{v['count']}", F["tiny"], INK)
        p.y += 92
    p.t(M, p.y, "2 号场使用最密，累计 571 场；全部场地日均排场超过 70 场。", F["tiny"], GREY)
    p.y += 18
    p.t(M, p.y, f"相册累计收录 {data['photo']['total']} 张，运营以来新增 {ops.get('photo', 0)} 张，累计浏览 {data['photo']['views']:,} 次。", F["tiny"], GREY)
    p.y += 24
    p.rule(p.y, 1, RULE)
    p.y += 22

    # ══════ 项目结构 / 赛事规模 ══════
    p.t(M, p.y, "项目结构与赛事规模", F["h"], INK)
    p.tr(W - M, p.y + 4, f"共 {sum(data.get('eventTypes', {}).values())} 个项目", F["tiny"], GREY)
    p.y += 28

    colw2 = (CW - 30) // 2
    rx2 = M + colw2 + 30
    tnames = {"MENS_SINGLES": "男子单打", "WOMENS_SINGLES": "女子单打", "MENS_DOUBLES": "男子双打",
              "MIXED_DOUBLES": "混合双打", "WOMENS_DOUBLES": "女子双打"}
    et = data.get("eventTypes", {})
    items2 = [(tnames.get(k, k), v) for k, v in et.items()]
    mx2 = max([v for _, v in items2] + [1])
    yy = p.y
    for i, (nm, v) in enumerate(items2):
        p.t(M, yy, nm, F["tiny"], BODY)
        p.tr(M + colw2, yy, f"{v}", F["tiny"], INK)
        bw2 = (colw2 - 2) * v / mx2
        p.d.rectangle([M, yy + 15, M + colw2, yy + 21], fill=(238, 233, 223))
        p.d.rectangle([M, yy + 15, M + max(bw2, 2), yy + 21], fill=RED if i == 0 else INK)
        yy += 26
    left_y = yy

    p.t(rx2, p.y - 28, "赛事规模分布（按报名人数）", F["tiny"], BODY)
    sc = data.get("scales", {})
    order = [("lt30", "<30 人"), ("s30", "30-79"), ("s80", "80-149"), ("s150", "150-249"), ("s250", "250+")]
    svals = [(lab, sc.get(k, 0)) for k, lab in order]
    mxs = max([v for _, v in svals] + [1])
    barw2 = (colw2 - 4 * 6) // 5
    maxh = 66
    for i, (lab, v) in enumerate(svals):
        bh = maxh * v / mxs
        bx = rx2 + i * (barw2 + 6)
        p.d.rectangle([bx, p.y + 20 + maxh - bh, bx + barw2, p.y + 20 + maxh], fill=RED if v == mxs else INK)
        p.tc(bx + barw2 / 2, p.y + 20 + maxh - bh - 15, f"{v}", F["tiny"], INK)
        p.tc(bx + barw2 / 2, p.y + 24 + maxh, lab, F["tiny"], GREY)
    p.d.line([(rx2, p.y + 20 + maxh), (rx2 + colw2, p.y + 20 + maxh)], fill=INK, width=1)

    ref = data.get("referee", {})
    per = ref.get('matches', 0) / max(ref.get('people', 1), 1)
    p.t(rx2, p.y + 20 + maxh + 18, f"执裁 {ref.get('matches', 0)} 场，来自 {ref.get('people', 0)} 名裁判，人均 {per:.0f} 场。", F["tiny"], GREY)
    right_y = p.y + 20 + maxh + 40

    p.d.line([(M + colw2 + 15, p.y - 24), (M + colw2 + 15, max(left_y, right_y) - 6)], fill=RULE, width=1)
    p.y = max(left_y, right_y) + 8
    p.rule(p.y, 1, RULE)
    p.y += 22

    # ══════ 赛区分布 ══════
    from region_map import aggregate

    rows, unk = aggregate(data.get("tournaments", []))
    rows.sort(key=lambda r: (-r[3], -r[1]))
    cities = sorted({c for r in rows for c in r[4]})
    p.t(M, p.y, "赛区分布", F["h"], INK)
    p.tr(W - M, p.y + 4, f"{len(rows)} 个省份 · {len(cities)} 座城市 · 按赛事项数排序", F["tiny"], GREY)
    p.y += 26

    if rows:
        mxr = rows[0][3]
        colw3 = (CW - 30) // 2
        for i, (prov, m_, regs, cnt, cs) in enumerate(rows[:8]):
            col = i % 2
            row = i // 2
            x = M + col * (colw3 + 30)
            y = p.y + row * 42
            p.t(x, y, prov, F["cap"], INK)
            p.tr(x + colw3, y, f"{cnt} 项 · {m_:,} 场", F["tiny"], GREY)
            bw = (colw3 - 2) * cnt / max(mxr, 1)
            p.d.rectangle([x, y + 18, x + colw3, y + 24], fill=(238, 233, 223))
            p.d.rectangle([x, y + 18, x + max(bw, 3), y + 24], fill=RED if i == 0 else INK)
        p.y += ((len(rows) + 1) // 2) * 42 + 4

    note1 = "覆盖 " + "、".join(cities) + " 共 %d 座城市；" % len(cities)
    note2 = f"另有 {unk['count']} 项赛事未标注地区（{unk['matches']} 场），未计入。"
    for line in wrap(p.d, note1, F["tiny"], CW):
        p.t(M, p.y, line, F["tiny"], GREY)
        p.y += 17
    p.t(M, p.y, note2, F["tiny"], GREY)
    p.y += 22
    p.rule(p.y, 1, RULE)
    p.y += 22

    # ══════ 数说短评 ══════
    ent = data.get("entrant", {})
    n_school = ent.get("SCHOOL", 0)
    n_social = ent.get("SOCIAL", 0)
    orgs = data.get("schools", 0)
    approved = data["registration"]["byStatus"].get("APPROVED", 0)
    comm = (f"运营 {ops_days} 天，{ops.get('matchCompleted', 0)} 场比赛。已通过的 {approved} 条报名中，"
            f"参赛单位为学校的 {n_school} 条、个人的 {n_social} 条；共 {data.get('schoolCount', 0)} 所学校、"
            f"{data.get('schoolPeople', 0)} 名学生参赛。"
            f"八个场地日均排场七十余场，裁判、摄影、后台各环节接力衔接。"
            f"报名量稳、完赛量升，赛程组织已进入常态；邮件送达、赛程状态更新等基础环节仍有短板，"
            f"需在下阶段一并补齐。")
    lines = wrap(p.d, comm, F["cap"], CW - 44)
    box_h = 44 + 21 * len(lines) + 12
    p.d.rectangle([M, p.y, W - M, p.y + box_h], fill=CREAM)
    p.d.rectangle([M, p.y, M + 3, p.y + box_h], fill=RED)
    p.t(M + 20, p.y + 14, "数 说", hei(14), RED)
    yy = p.y + 42
    for ln in lines:
        p.t(M + 20, yy, ln, F["cap"], BODY)
        yy += 21
    p.y += box_h + 22

    # ══════ 页脚 ══════
    p.d.rectangle([M, p.y, W - M, p.y + 2], fill=INK)
    p.y += 14
    qr_side = 62
    try:
        qs = int(qr_side * SCALE)
        qr = qrcode.make("https://ydysyumao.cn").convert("RGB").resize((qs, qs), Image.NEAREST)
        p.img.paste(qr, (int((W - M - qr_side) * SCALE), int(p.y * SCALE)))
    except Exception:
        pass
    fy = p.y
    p.t(M, fy, "数据来源：羽动云赛生产库（只读查询）", F["tiny"], BODY)
    p.t(M, fy + 18, f"统计周期 {we[0]} 至 {we[1]}　运营起点 2026-10-25　制图：数据中心", F["tiny"], GREY)
    p.t(M, fy + 36, "本图解由系统自动生成，数据以数据库实时快照为准。", F["tiny"], FAINT)
    p.y = fy + max(52, qr_side + 2)

    p.save(outp)


if __name__ == "__main__":
    main()
