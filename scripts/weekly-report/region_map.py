# -*- coding: utf-8 -*-
"""按主办单位/场馆名称识别赛事所属省、市。仅覆盖可明确判断的机构。"""

REGION_RULES = [
    # (关键词, 省, 市)
    ("闽侯", "福建", "福州"),
    ("闽北职业", "福建", "南平"),
    ("希平", "福建", "厦门"),
    ("皖江工学院", "安徽", "马鞍山"),
    ("安徽国际商务", "安徽", "合肥"),
    ("阜阳", "安徽", "阜阳"),
    ("西交院", "陕西", "西安"),
    ("商洛学院", "陕西", "商洛"),
    ("芳草湖", "新疆", "昌吉"),
    ("燕山大学", "河北", "秦皇岛"),
    ("河北工程大学", "河北", "邯郸"),
    ("邯郸", "河北", "邯郸"),
    ("张家口", "河北", "张家口"),
    ("松山学院", "广东", "韶关"),
    ("私立华联", "广东", "广州"),
    ("深圳城市职业", "广东", "深圳"),
    ("山西应用科技", "山西", "太原"),
    ("山西通用航空", "山西", "太原"),
    ("济宁学院", "山东", "济宁"),
    ("潍坊", "山东", "潍坊"),
    ("萍乡", "江西", "萍乡"),
    ("扬州", "江苏", "扬州"),
    ("阿坝师范", "四川", "汶川"),
    ("中原工学院", "河南", "郑州"),
    ("郑州信息科技", "河南", "郑州"),
    ("河南医学", "河南", "郑州"),
    ("沈阳城市", "辽宁", "沈阳"),
    ("辽工大", "辽宁", "阜新"),
    ("定河县", "山西", "晋城"),
]


def locate(t):
    """返回 (省, 市) 或 (None, None)"""
    text = f"{t.get('organizer', '')} {t.get('location', '')}"
    for kw, prov, city in REGION_RULES:
        if kw in text:
            return prov, city
    return None, None


def aggregate(tournaments):
    """按省聚合：返回 [(省, 场次, 报名, 赛事数, [城市...])]，按场次降序"""
    agg = {}
    unknown = {"matches": 0, "regs": 0, "count": 0}
    for t in tournaments:
        prov, city = locate(t)
        if not prov:
            unknown["matches"] += t["matches"]
            unknown["regs"] += t["regs"]
            unknown["count"] += 1
            continue
        d = agg.setdefault(prov, {"matches": 0, "regs": 0, "count": 0, "cities": set()})
        d["matches"] += t["matches"]
        d["regs"] += t["regs"]
        d["count"] += 1
        d["cities"].add(city)
    rows = [(p, v["matches"], v["regs"], v["count"], sorted(v["cities"]))
            for p, v in agg.items() if v["matches"] > 0]
    rows.sort(key=lambda x: -x[1])
    return rows, unknown
