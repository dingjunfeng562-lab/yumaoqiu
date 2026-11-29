#!/usr/bin/env bash
# 生成一期运营周报：采集 → 出图 → /data/yumaoqiu/uploads/weekly/<统计窗口周一>.png
set -euo pipefail
cd /opt/yumaoqiu/scripts/weekly-report
OUT=/data/yumaoqiu/uploads/weekly
mkdir -p "$OUT"
python3 collect.py > /tmp/weekly-data.json
DATE=$(python3 -c "import json;print(json.load(open('/tmp/weekly-data.json'))['window']['last'][0])")
REPORT_SCALE=2 python3 render_infographic.py /tmp/weekly-data.json "$OUT/$DATE.png"
echo "$(date -Is) generated $OUT/$DATE.png"
