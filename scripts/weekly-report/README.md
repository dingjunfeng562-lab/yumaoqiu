# 运营周报

超级管理员后台「周报」页面的图片生成器。

## 流程

1. `collect.py` 只读查询生产库，输出最近一个完整自然周（周一 00:00 – 周日 23:59）的统计 JSON。
2. `render_infographic.py data.json out.png` 按人民日报数据图解风格出图。
3. `generate.sh` 把两步串起来，输出到 `/data/yumaoqiu/uploads/weekly/<周一日期>.png`。

图片通过后端 `GET /api/uploads/weekly/<文件名>?expires=&signature=` 提供（HMAC 短期签名，仅限超级管理员页面），
列表与「生成最新一期」按钮走 `GET|POST /api/admin/weekly-report`。

## 定时任务（宿主机 root crontab）

```
10 6 * * 1 /opt/yumaoqiu/scripts/weekly-report/generate.sh >> /var/log/weekly-report.log 2>&1
* * * * * if [ -f /data/yumaoqiu/uploads/weekly/regenerate.flag ]; then rm -f /data/yumaoqiu/uploads/weekly/regenerate.flag; /opt/yumaoqiu/scripts/weekly-report/generate.sh >> /var/log/weekly-report.log 2>&1; fi
```

第二行处理后台「生成最新一期」按钮：接口只写 flag，宿主机一分钟内跑脚本。

## 依赖

- `python3-pil`、`python3-qrcode`
- 字体：`/usr/share/fonts/opentype/fandol/*.otf`、`/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf`
- 数据库连接读写权限（脚本用只读查询；凭据写在 `collect.py` 顶部，与后端 `.env` 同源）

## 注意

- `render_infographic.py` 的坐标必须传 tuple：Pillow 10 起 list of list 会报 `incorrect coordinate type`。
- 统计窗口由 `collect.py` 的锚点日期决定，默认「今天所在的上一周」；补历史期用 `python3 collect.py 2026-11-16`。
