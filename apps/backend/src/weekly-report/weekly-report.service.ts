import { Injectable } from '@nestjs/common';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signedPhotoPreviewUrl } from '../photos/photo-file-access';

/**
 * 运营周报（超级管理员）。
 *
 * 图片由服务器上的 scripts/weekly-report/generate.sh 生成到 uploads/weekly/，
 * 文件名就是统计窗口的最后一天（周日），例如 2026-11-30.png。这里只负责列目录
 * 并签发短期访问链接；生成动作通过 regenerate.flag 交给宿主机定时任务执行
 * （后端容器里没有 python 运行环境）。
 */
const DIR = join(process.cwd(), 'uploads', 'weekly');
const FLAG = join(DIR, 'regenerate.flag');

export type WeeklyReportItem = {
  date: string;
  weekLabel: string;
  url: string;
  sizeKb: number;
  updatedAt: string;
};

function weekLabel(date: string) {
  // 文件名是统计窗口的周一（北京时间）。容器按 UTC 跑，这里统一用 UTC 计算，
  // 避免 +08:00 换算把日期整体挪前一天。
  const [year, month, day] = date.split('-').map(Number);
  const end = new Date(Date.UTC(year, month - 1, day + 6));
  return `${month} 月 ${day} 日 – ${end.getUTCMonth() + 1} 月 ${end.getUTCDate()} 日`;
}

@Injectable()
export class WeeklyReportService {
  list(): { reports: WeeklyReportItem[]; regenerateQueued: boolean } {
    if (!existsSync(DIR)) return { reports: [], regenerateQueued: false };
    const reports = readdirSync(DIR)
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.png$/.test(name))
      .sort()
      .reverse()
      .map((name) => {
        const stats = statSync(join(DIR, name));
        const date = name.replace('.png', '');
        return {
          date,
          weekLabel: weekLabel(date),
          url: signedPhotoPreviewUrl(`weekly/${name}`),
          sizeKb: Math.round(stats.size / 1024),
          updatedAt: stats.mtime.toISOString(),
        };
      });
    return { reports, regenerateQueued: existsSync(FLAG) };
  }

  regenerate() {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FLAG, new Date().toISOString(), 'utf8');
    return { queued: true };
  }
}
