#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""周报数据采集（只读）。输出 JSON 到 stdout。
用法: python3 collect.py [锚点日期 YYYY-MM-DD]
默认锚点 = 今天。窗口=自然周(周一00:00 -> 周日23:59:59)，统计"上一个完整周"。
"""
import json
import subprocess
import sys
from datetime import date, datetime, timedelta

DB = "yumaoqiu"
MYSQL = [
    "mysql", "-h127.0.0.1", "-uyumaoqiu_app",
    "-p42794160f7ba0908dc666e4751382a502db8fcfaadd27fcb",
    DB, "-N", "-B",
]


def q(sql):
    p = subprocess.run(MYSQL + ["-e", sql], capture_output=True, text=True)
    if p.returncode != 0:
        return {"__error__": p.stderr.strip()[:300]}
    rows = []
    for line in p.stdout.strip().split("\n"):
        if not line.strip():
            continue
        rows.append([c if c != "NULL" else None for c in line.split("\t")])
    return rows


def one(sql, default=0):
    r = q(sql)
    if isinstance(r, dict) or not r or not r[0]:
        return default
    v = r[0][0]
    try:
        return int(v) if v not in (None, "") else default
    except ValueError:
        try:
            return float(v)
        except ValueError:
            return default


def week_bounds(anchor):
    monday = anchor - timedelta(days=anchor.weekday())
    last_mon = monday - timedelta(days=7)
    last_sun = monday - timedelta(days=1)
    prev_mon = last_mon - timedelta(days=7)
    prev_sun = last_mon - timedelta(days=1)
    return (prev_mon, prev_sun, last_mon, last_sun, monday)


def d(x):
    return x.strftime("%Y-%m-%d")


def dts(x, end=False):
    return x.strftime("%Y-%m-%d 23:59:59") if end else x.strftime("%Y-%m-%d 00:00:00")


def main():
    anchor = date.today()
    if len(sys.argv) > 1:
        anchor = datetime.strptime(sys.argv[1], "%Y-%m-%d").date()
    prev_mon, prev_sun, last_mon, last_sun, this_mon = week_bounds(anchor)

    def rng(a, b):
        return f"'{dts(a)}' AND '{dts(b, True)}'"

    LW = rng(last_mon, last_sun)   # 上周
    PW = rng(prev_mon, prev_sun)   # 上上周
    NW = rng(this_mon, anchor)     # 本周至今

    out = {"generatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    out["window"] = {
        "last": [d(last_mon), d(last_sun)],
        "prev": [d(prev_mon), d(prev_sun)],
        "thisWeek": [d(this_mon), d(anchor)],
        "isoWeek": last_mon.isocalendar()[1],
    }

    # ① 待办
    out["todo"] = {
        "tournamentPending": one("SELECT COUNT(*) FROM `Tournament` WHERE approvalStatus<>'APPROVED'"),
        "registrationPending": one("SELECT COUNT(*) FROM `Registration` WHERE status='PENDING'"),
        "photoRequestPending": one("SELECT COUNT(*) FROM `PhotoManagementRequest` WHERE status='PENDING'"),
        "matchLive": one("SELECT COUNT(*) FROM `Match` WHERE status='LIVE'"),
        "overdueMatch": one(
            "SELECT COUNT(*) FROM `Match` WHERE status='PENDING' "
            f"AND scheduledAt BETWEEN {NW} AND NOW() - INTERVAL 120 MINUTE"
        ),
        "teamMatchLive": one("SELECT COUNT(*) FROM `TeamMatch` WHERE status='LIVE'"),
    }

    # ② 概览（上周 vs 上上周）
    def pair(sql_lw, sql_pw):
        return {"last": one(sql_lw), "prev": one(sql_pw), "delta": one(sql_lw) - one(sql_pw)}

    out["overview"] = {
        "newTournament": pair(
            f"SELECT COUNT(*) FROM `Tournament` WHERE createdAt BETWEEN {LW}",
            f"SELECT COUNT(*) FROM `Tournament` WHERE createdAt BETWEEN {PW}",
        ),
        "newRegistration": pair(
            f"SELECT COUNT(*) FROM `Registration` WHERE createdAt BETWEEN {LW}",
            f"SELECT COUNT(*) FROM `Registration` WHERE createdAt BETWEEN {PW}",
        ),
        "completedMatch": pair(
            f"SELECT COUNT(*) FROM `Match` WHERE status='COMPLETED' AND finishedAt BETWEEN {LW}",
            f"SELECT COUNT(*) FROM `Match` WHERE status='COMPLETED' AND finishedAt BETWEEN {PW}",
        ),
        "newUser": pair(
            f"SELECT COUNT(*) FROM `User` WHERE createdAt BETWEEN {LW}",
            f"SELECT COUNT(*) FROM `User` WHERE createdAt BETWEEN {PW}",
        ),
        "newPhoto": pair(
            f"SELECT COUNT(*) FROM `Photo` WHERE uploadedAt BETWEEN {LW} AND deletedAt IS NULL",
            f"SELECT COUNT(*) FROM `Photo` WHERE uploadedAt BETWEEN {PW} AND deletedAt IS NULL",
        ),
    }

    # ③ 赛事
    out["tournament"] = {
        "byStatus": {r[0]: int(r[1]) for r in q("SELECT status, COUNT(*) FROM `Tournament` GROUP BY status") if len(r) > 1},
        "total": one("SELECT COUNT(*) FROM `Tournament`"),
        "upcomingCount": one(
            f"SELECT COUNT(*) FROM `Tournament` WHERE startDate BETWEEN '{d(anchor)}' AND '{d(anchor + timedelta(days=14))}'"
        ),
        "upcoming": [
            {"name": r[0], "start": r[1], "status": r[2]}
            for r in q(
                "SELECT name, DATE(startDate), status FROM `Tournament` "
                f"WHERE startDate BETWEEN '{d(anchor)}' AND '{d(anchor + timedelta(days=14))}' "
                "ORDER BY startDate LIMIT 5"
            ) if len(r) > 2
        ],
    }

    # ④ 报名
    out["registration"] = {
        "byStatus": {r[0] or "UNKNOWN": int(r[1]) for r in q("SELECT status, COUNT(*) FROM `Registration` GROUP BY status") if len(r) > 1},
        "lastWeekApproved": one(f"SELECT COUNT(*) FROM Registration WHERE status='APPROVED' AND createdAt BETWEEN {LW}"),
        "topGroups": [
            {"name": r[0], "count": int(r[1])}
            for r in q(
                "SELECT eventName, COUNT(*) c FROM `Registration` "
                f"WHERE createdAt BETWEEN {LW} GROUP BY eventName ORDER BY c DESC LIMIT 3"
            ) if len(r) > 1 and r[0]
        ],
    }

    # ⑤ 比赛
    avg_min = q(
        "SELECT ROUND(AVG(TIMESTAMPDIFF(MINUTE, startedAt, finishedAt)),1) FROM `Match` "
        f"WHERE status='COMPLETED' AND finishedAt BETWEEN {LW} AND startedAt IS NOT NULL"
    )
    out["match"] = {
        "byStatus": {r[0]: int(r[1]) for r in q("SELECT status, COUNT(*) FROM `Match` GROUP BY status") if len(r) > 1},
        "completedLastWeek": one(f"SELECT COUNT(*) FROM `Match` WHERE status='COMPLETED' AND finishedAt BETWEEN {LW}"),
        "unscheduled": one("SELECT COUNT(*) FROM `Match` WHERE status='PENDING' AND scheduledAt IS NULL"),
        "avgMinutes": float(avg_min[0][0]) if avg_min and not isinstance(avg_min, dict) and avg_min[0][0] else 0,
    }

    # ⑥ 团体赛
    out["team"] = {
        "byStatus": {r[0]: int(r[1]) for r in q("SELECT status, COUNT(*) FROM `TeamMatch` GROUP BY status") if len(r) > 1},
        "completedLastWeek": one(f"SELECT COUNT(*) FROM `TeamMatch` WHERE status='COMPLETED' AND updatedAt BETWEEN {LW}"),
        "competitions": one("SELECT COUNT(*) FROM `TeamCompetition`"),
    }

    # ⑦ 用户
    out["user"] = {
        "total": one("SELECT COUNT(*) FROM `User`"),
        "byRole": {r[0]: int(r[1]) for r in q("SELECT role, COUNT(*) FROM `User` GROUP BY role") if len(r) > 1},
        "newLastWeek": one(f"SELECT COUNT(*) FROM `User` WHERE createdAt BETWEEN {LW}"),
        "newThisWeek": one(f"SELECT COUNT(*) FROM `User` WHERE createdAt BETWEEN {NW}"),
        "disabled": one("SELECT COUNT(*) FROM `User` WHERE status<>'ACTIVE'"),
    }

    # ⑧ 财务
    out["finance"] = {
        "paidRegistrations": one(r"SELECT COUNT(*) FROM `Registration` WHERE paidAt IS NOT NULL"),
        "paidCentsLastWeek": one(rf"SELECT COALESCE(SUM(paidAmount),0) FROM `Registration` WHERE paidAt BETWEEN {LW}"),
        "paidCentsPrevWeek": one(rf"SELECT COALESCE(SUM(paidAmount),0) FROM `Registration` WHERE paidAt BETWEEN {PW}"),
        "paidCountLastWeek": one(rf"SELECT COUNT(*) FROM `Registration` WHERE paidAt BETWEEN {LW}"),
        "paymentRecords": one("SELECT COUNT(*) FROM `OnlineRegistrationPayment`"),
        "paidRate": round(
            one("SELECT COUNT(*) FROM `Registration` WHERE paidAt IS NOT NULL") * 100.0
            / max(one("SELECT COUNT(*) FROM `Registration` WHERE status='APPROVED'"), 1), 1
        ),
    }

    # ⑨ 相册
    out["photo"] = {
        "total": one("SELECT COUNT(*) FROM `Photo` WHERE deletedAt IS NULL"),
        "newLastWeek": one(f"SELECT COUNT(*) FROM `Photo` WHERE uploadedAt BETWEEN {LW} AND deletedAt IS NULL"),
        "views": one("SELECT COALESCE(SUM(viewCount),0) FROM `Photo`"),
        "downloads": one("SELECT COALESCE(SUM(downloadCount),0) FROM `Photo`"),
        "topViewed": [
            {"views": int(r[0]) or 0, "file": (r[1] or "")[-28:]}
            for r in q(
                "SELECT viewCount, fullPath FROM `Photo` WHERE deletedAt IS NULL ORDER BY viewCount DESC LIMIT 3"
            ) if len(r) > 1
        ],
    }

    # ⑩ 安全 / 主机
    out["security"] = {
        "failedLogins": one("SELECT COALESCE(SUM(failedLoginCount),0) FROM `User`"),
        "lockedAccounts": one("SELECT COUNT(*) FROM `User` WHERE lockedUntil IS NOT NULL AND lockedUntil > NOW()"),
        "emailSent": one("SELECT COUNT(*) FROM `email_logs` WHERE status='SENT'"),
        "emailFailed": one("SELECT COUNT(*) FROM `email_logs` WHERE status='FAILED'"),
    }

    # ⑩a 运营以来累计（运营起点 2026-10-25）
    OPS = "2026-10-25 00:00:00"
    out["opsSince"] = OPS[:10]
    out["opsDays"] = (anchor - datetime.strptime(OPS[:10], "%Y-%m-%d").date()).days + 1
    out["ops"] = {
        "registration": one(f"SELECT COUNT(*) FROM `Registration` WHERE createdAt >= '{OPS}'"),
        "registrationApproved": one(f"SELECT COUNT(*) FROM `Registration` WHERE createdAt >= '{OPS}' AND status='APPROVED'"),
        "matchCompleted": one(f"SELECT COUNT(*) FROM `Match` WHERE status='COMPLETED' AND finishedAt >= '{OPS}'"),
        "newUser": one(f"SELECT COUNT(*) FROM `User` WHERE createdAt >= '{OPS}'"),
        "tournament": one(f"SELECT COUNT(*) FROM `Tournament` WHERE createdAt >= '{OPS}'"),
        "revenue": one(f"SELECT COALESCE(SUM(paidAmount),0) FROM `Registration` WHERE paidAt >= '{OPS}'"),
        "paidCount": one(f"SELECT COUNT(*) FROM `Registration` WHERE paidAt >= '{OPS}'"),
        "photo": one(f"SELECT COUNT(*) FROM `Photo` WHERE uploadedAt >= '{OPS}' AND deletedAt IS NULL"),
        "photoViews": one(f"SELECT COALESCE(SUM(viewCount),0) FROM `Photo` WHERE uploadedAt >= '{OPS}'"),
    }

    # ⑩a2 运营以来细分维度
    out["daily"] = [
        {"d": r[0], "reg": int(r[1] or 0), "match": int(r[2] or 0)}
        for r in q(
            "SELECT DATE(createdAt) d, COUNT(*) c, 0 FROM `Registration` "
            f"WHERE createdAt >= '{OPS}' GROUP BY d ORDER BY d"
        ) if len(r) > 2
    ]
    out["hourly"] = {int(r[0]): int(r[1]) for r in q(
        "SELECT HOUR(DATE_ADD(scheduledAt, INTERVAL 8 HOUR)) h, COUNT(*) c FROM `Match` "
        "WHERE scheduledAt IS NOT NULL GROUP BY h ORDER BY h") if len(r) > 1 and r[0] is not None}
    out["colleges"] = [
        {"name": r[0], "count": int(r[1])}
        for r in q("SELECT college, COUNT(*) c FROM `Registration` "
                   "WHERE college IS NOT NULL AND college<>'' GROUP BY 1 ORDER BY c DESC LIMIT 10")
        if len(r) > 1]
    out["venues"] = [
        {"name": r[0], "count": int(r[1])}
        for r in q("SELECT v.name, COUNT(*) c FROM `Match` m JOIN `Venue` v ON v.id=m.venueId "
                   "GROUP BY 1 ORDER BY c DESC LIMIT 8") if len(r) > 1]
    out["referees"] = [
        {"name": r[0], "count": int(r[1])}
        for r in q("SELECT u.username, COUNT(*) c FROM `Match` m JOIN `User` u ON u.id=m.refereeId "
                   "WHERE m.refereeId IS NOT NULL GROUP BY 1 ORDER BY c DESC LIMIT 5") if len(r) > 1]
    out["eventTypes"] = {r[0]: int(r[1]) for r in q(
        "SELECT type, COUNT(*) FROM `Event` GROUP BY type ORDER BY 2 DESC") if len(r) > 1}
    out["formats"] = {r[0]: int(r[1]) for r in q(
        "SELECT format, COUNT(*) FROM `Event` GROUP BY format ORDER BY 2 DESC LIMIT 5") if len(r) > 1}
    out["scales"] = {r[0]: int(r[1]) for r in q(
        "SELECT CASE WHEN c<30 THEN 'lt30' WHEN c<80 THEN 's30' WHEN c<150 THEN 's80' "
        "WHEN c<250 THEN 's150' ELSE 's250' END k, COUNT(*) FROM ("
        "SELECT e.tournamentId, COUNT(*) c FROM `Registration` r JOIN `Event` e ON e.id=r.eventId "
        "WHERE r.status='APPROVED' GROUP BY 1) t GROUP BY 1") if len(r) > 1}
    out["entrant"] = {r[0]: int(r[1]) for r in q(
        "SELECT entrantType, COUNT(*) FROM `Registration` WHERE status='APPROVED' GROUP BY 1") if len(r) > 1}
    # ── 学校排行：与后台「赛事统计」同口径（学生组、姓名+学校去重、别名归并）──
    aliases = {}
    for r in q("SELECT alias, canonical, ignored FROM `school_aliases`"):
        if len(r) >= 3 and r[0]:
            aliases[r[0]] = (r[1], (r[2] or "0") in ("1", "true"))

    import re
    import unicodedata

    PLACEHOLDERS = {"未填写学校", "未填写", "无", "暂无", "-", "--", "—", "/", "0", "个人", "个人参赛"}

    def norm(s):
        v = unicodedata.normalize("NFKC", s or "")
        v = re.sub(r"\s+", "", v)
        v = re.sub(r"\([^()]*校区[^()]*\)", "", v)
        return v

    def resolve_school(aff):
        a = norm(aff)
        if not a or a in PLACEHOLDERS:
            return None
        cur = a
        seen = set()
        for _ in range(8):
            if cur not in aliases or cur in seen:
                break
            seen.add(cur)
            canon, ign = aliases[cur]
            if ign:
                return ""
            nxt = norm(canon)
            if not nxt or nxt == cur:
                break
            cur = nxt
        # 明显非校名（纯数字、单字）不计入高校数
        if len(cur) < 2 or re.fullmatch(r"[0-9]+", cur):
            return None
        return cur

    UNIV = re.compile(r"([\u4e00-\u9fa5]{2,10}大学)")
    FULL_UNIV = re.compile(r"大学$")

    def host_school(org, loc, name=None):
        """从赛事名称/主办单位/场馆里取出校名（仅认「XX大学」）"""
        for src in (name or "", org or "", loc or ""):
            src = re.sub(r"^\s*\d{4}\s*年?|^\s*第?\s*\d+\s*届", "", src)
            m = UNIV.search(src)
            if m:
                got = re.sub(r"^[年第届]+", "", m.group(1))
                if len(got) >= 4:
                    return got
        return None

    recs = []
    for r in q("SELECT p1.name, p1.affiliation, p2.name, p2.affiliation, t.organizer, t.location, t.name FROM `Registration` r "
               "JOIN `Event` e ON e.id=r.eventId JOIN `Tournament` t ON t.id=e.tournamentId "
               "LEFT JOIN `Player` p1 ON p1.id=r.player1Id LEFT JOIN `Player` p2 ON p2.id=r.player2Id "
               "WHERE r.status='APPROVED' AND e.entrantType='SCHOOL'"):
        if len(r) < 4:
            continue
        host = host_school(r[4] if len(r) > 4 else None,
                           r[5] if len(r) > 5 else None,
                           r[6] if len(r) > 6 else None)
        for nm, aff in ((r[0], r[1]), (r[2], r[3])):
            if not nm:
                continue
            sch = resolve_school(aff)
            if host and sch is not None and not FULL_UNIV.search(sch):
                sch = host
            if sch == "":
                continue
            recs.append((norm(nm), sch))

    # 团体赛队员（按队伍所属单位计入，同后台口径）
    for r in q("SELECT p.name, t.affiliation FROM `Team` t "
               "JOIN `TeamMember` tm ON tm.teamId=t.id "
               "JOIN `Player` p ON p.id=tm.playerId "
               "JOIN `TeamCompetition` tc ON tc.id=t.teamCompetitionId "
               "WHERE tc.entrantType='SCHOOL'"):
        if len(r) < 2 or not r[0]:
            continue
        sch = resolve_school(r[1])
        if sch == "":
            continue
        recs.append((norm(r[0]), sch))

    # 按姓名去重：同名视为同一人，学校取首个非空值
    by_name = {}
    for nm, sch in recs:
        if not nm:
            continue
        if nm not in by_name or (not by_name[nm] and sch):
            by_name[nm] = sch

    school_count = {}
    unspecified = 0
    for nm, sch in by_name.items():
        if not sch:
            unspecified += 1
        else:
            school_count[sch] = school_count.get(sch, 0) + 1

    people_total = len(by_name)
    top = sorted(school_count.items(), key=lambda kv: -kv[1])[:10]
    out["schoolTopSystem"] = [{"name": k, "count": v} for k, v in top]
    out["schoolCount"] = len(school_count)
    out["schoolPeople"] = people_total - unspecified
    out["schoolUnspecified"] = unspecified
    out["schoolPeopleTotal"] = people_total

    out["schoolTop"] = [
        {"name": r[0], "count": int(r[1])}
        for r in q("SELECT partnerSchool, COUNT(*) c FROM `Registration` "
                   "WHERE status='APPROVED' AND partnerSchool IS NOT NULL AND CHAR_LENGTH(partnerSchool)>=3 "
                   "AND partnerSchool<>'个人' AND partnerSchool REGEXP '[^0-9]' "
                   "GROUP BY 1 ORDER BY c DESC LIMIT 10") if len(r) > 1]
    out["personal"] = one("SELECT COUNT(*) FROM `Registration` WHERE status='APPROVED' AND partnerSchool='个人'")
    out["schoolMissing"] = one("SELECT COUNT(*) FROM `Registration` WHERE status='APPROVED' "
                               "AND (partnerSchool IS NULL OR partnerSchool='')")
    out["schoolFilled"] = one("SELECT COUNT(*) FROM `Registration` WHERE status='APPROVED' "
                              "AND partnerSchool IS NOT NULL AND partnerSchool<>'' AND partnerSchool<>'个人'")
    out["referee"] = {
        "matches": one("SELECT COUNT(*) FROM `Match` WHERE refereeId IS NOT NULL"),
        "people": one("SELECT COUNT(DISTINCT refereeId) FROM `Match` WHERE refereeId IS NOT NULL"),
    }
    out["tournaments"] = [
        {"id": r[0], "location": r[1] or "", "organizer": r[2] or "",
         "matches": int(r[3] or 0), "regs": int(r[4] or 0)}
        for r in q("SELECT t.id, REPLACE(COALESCE(t.location,''),CHAR(9),' '), "
                   "REPLACE(COALESCE(t.organizer,''),CHAR(9),' '), "
                   "(SELECT COUNT(*) FROM `Match` m JOIN `Event` e ON e.id=m.eventId "
                   " WHERE e.tournamentId=t.id AND m.status='COMPLETED'), "
                   "(SELECT COUNT(*) FROM `Registration` r2 JOIN `Event` e2 ON e2.id=r2.eventId "
                   " WHERE e2.tournamentId=t.id) FROM `Tournament` t ORDER BY 4 DESC")
        if len(r) > 4]
    out["photos"] = [r[0] for r in q(
        "SELECT thumbnailPath FROM `Photo` WHERE deletedAt IS NULL ORDER BY viewCount DESC LIMIT 3")
        if r and r[0]]

    # ⑩b 近 8 周序列（ISO 周，周一起）
    def series(sql_tpl):
        rows = q(sql_tpl)
        if isinstance(rows, dict):
            return []
        out_s = []
        for r in rows:
            if len(r) < 3 or r[0] is None:
                continue
            out_s.append({"y": int(r[0]), "w": int(r[1]), "v": float(r[2] or 0)})
        return out_s

    out["series"] = {
        "registration": series(
            "SELECT YEARWEEK(createdAt,3) y, WEEK(createdAt,3) w, COUNT(*) c FROM `Registration` "
            "WHERE createdAt >= CURDATE() - INTERVAL 63 DAY GROUP BY y,w ORDER BY y"
        ),
        "match": series(
            "SELECT YEARWEEK(finishedAt,3) y, WEEK(finishedAt,3) w, COUNT(*) c FROM `Match` "
            "WHERE status='COMPLETED' AND finishedAt >= CURDATE() - INTERVAL 63 DAY GROUP BY y,w ORDER BY y"
        ),
        "user": series(
            "SELECT YEARWEEK(createdAt,3) y, WEEK(createdAt,3) w, COUNT(*) c FROM `User` "
            "WHERE createdAt >= CURDATE() - INTERVAL 63 DAY GROUP BY y,w ORDER BY y"
        ),
        "revenue": series(
            "SELECT YEARWEEK(paidAt,3) y, WEEK(paidAt,3) w, COALESCE(SUM(paidAmount),0)/100 FROM `Registration` "
            "WHERE paidAt IS NOT NULL AND paidAt >= CURDATE() - INTERVAL 63 DAY GROUP BY y,w ORDER BY y"
        ),
    }

    # ⑪ 主机
    try:
        df = subprocess.run(["df", "-k", "/"], capture_output=True, text=True).stdout.strip().split("\n")[-1].split()
        used, total = int(df[2]), int(df[1])
        out["host"] = {"diskUsedPct": round(used * 100.0 / total, 1)}
    except Exception:
        out["host"] = {"diskUsedPct": None}
    try:
        pem = subprocess.run(
            "echo | openssl s_client -servername ydysyumao.cn -connect ydysyumao.cn:443 2>/dev/null | "
            "openssl x509 -noout -enddate",
            shell=True, capture_output=True, text=True).stdout.strip().replace("notAfter=", "")
        end = datetime.strptime(pem, "%b %d %H:%M:%S %Y GMT")
        out["host"]["certDays"] = (end - datetime.utcnow()).days
    except Exception:
        out["host"]["certDays"] = None

    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
