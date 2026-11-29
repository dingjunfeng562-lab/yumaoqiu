#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""自动补名次赛下一轮名单（仅繁星杯）。
- 5-8名半决赛：8进4 的负者
- 5-6名 / 7-8名：5-8名半决赛的胜者 / 负者
- 3-4名 / 1-2名：半决赛的负者 / 胜者
只更新 PENDING 场次，已开赛或已结束的不动。
"""
import subprocess
import sys

TOURNAMENT_ID = "cmwsvqp4j00050164zbijr1wq"
DB = [
    "mysql", "-h127.0.0.1", "-uyumaoqiu_app",
    "-p42794160f7ba0908dc666e4751382a502db8fcfaadd27fcb",
    "yumaoqiu", "-N", "-B",
]


def rows(sql):
    p = subprocess.run(DB + ["-e", sql], capture_output=True, text=True)
    if p.returncode:
        print("SQL_ERROR", p.stderr.strip()[:300], file=sys.stderr)
        sys.exit(1)
    return [line.split("\t") for line in p.stdout.strip().split("\n") if line.strip()]


def main():
    data = rows(
        "select e.id, m.id, m.round, m.matchNo, m.status, "
        "coalesce(m.side1Id,''), coalesce(m.side2Id,''), coalesce(m.winnerSide,'') "
        "from `Match` m join `Event` e on e.id=m.eventId "
        f"where e.tournamentId='{TOURNAMENT_ID}' and m.round in "
        "('QF','SF','5-8名半决赛','5-6名决赛','7-8名决赛','BRONZE','F')"
    )
    events = {}
    for r in data:
        if len(r) < 8:
            continue
        eid, mid, rnd, no, status, s1, s2, w = r[0], r[1], r[2], int(r[3]), r[4], r[5], r[6], r[7]
        events.setdefault(eid, {}).setdefault(rnd, {})[no] = {
            "id": mid, "status": status, "s1": s1, "s2": s2, "w": w,
        }

    def loser(m):
        if not m or m["status"] != "COMPLETED" or not m["w"]:
            return None
        return m["s2"] if m["w"] == "1" else m["s1"]

    def winner(m):
        if not m or m["status"] != "COMPLETED" or not m["w"]:
            return None
        return m["s1"] if m["w"] == "1" else m["s2"]

    updates = []
    for eid, rounds in events.items():
        qf = rounds.get("QF", {})
        r58 = rounds.get("5-8名半决赛", {})
        r56 = rounds.get("5-6名决赛", {})
        r78 = rounds.get("7-8名决赛", {})
        sf = rounds.get("SF", {})
        br = rounds.get("BRONZE", {})
        fn = rounds.get("F", {})

        # 5-8 名半决赛：8进4 负者
        pairs = [(5, 1, 2), (6, 3, 4)]
        for target_no, qa, qb in pairs:
            target = r58.get(target_no)
            if not target or target["status"] != "PENDING":
                continue
            a, b = loser(qf.get(qa)), loser(qf.get(qb))
            if a and b and (target["s1"] != a or target["s2"] != b):
                updates.append((target["id"], a, b, "5-8名半决赛"))

        # 5-6 / 7-8：5-8 半决赛胜者 / 负者
        semi_a, semi_b = r58.get(5), r58.get(6)
        for target, pick, label in ((r56.get(3), winner, "5-6名决赛"), (r78.get(4), loser, "7-8名决赛")):
            if not target or target["status"] != "PENDING":
                continue
            a, b = pick(semi_a), pick(semi_b)
            if a and b and (target["s1"] != a or target["s2"] != b):
                updates.append((target["id"], a, b, label))

        # 3-4 / 1-2：半决赛负者 / 胜者
        sf_a, sf_b = sf.get(1), sf.get(2)
        for target, pick, label in ((br.get(2), loser, "3-4名决赛"), (fn.get(1), winner, "1-2名决赛")):
            if not target or target["status"] != "PENDING":
                continue
            a, b = pick(sf_a), pick(sf_b)
            if a and b and (target["s1"] != a or target["s2"] != b):
                updates.append((target["id"], a, b, label))

    if not updates:
        return
    sql = ["START TRANSACTION;"]
    for mid, a, b, label in updates:
        sql.append(f"UPDATE `Match` SET side1Id='{a}', side2Id='{b}' WHERE id='{mid}' AND status='PENDING';")
    sql.append("COMMIT;")
    p = subprocess.run(DB[:-2] + ["-e", "\n".join(sql)], capture_output=True, text=True)
    if p.returncode:
        print("UPDATE_ERROR", p.stderr.strip()[:300], file=sys.stderr)
        sys.exit(1)
    print(f"updated {len(updates)} matches: " + ", ".join(f"{u[3]}" for u in updates))


if __name__ == "__main__":
    main()
