import { PortalFeaturePage } from '@/components/home/PortalFeaturePage';
import { SchoolPointsBoard, type SchoolTournamentOption } from '@/components/ranking/SchoolPointsBoard';

export const dynamic = 'force-dynamic';
const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';

export default async function SchoolPointsPage() {
  let tournaments: SchoolTournamentOption[] = [];
  let loadError = false;
  try {
    const response = await fetch(`${API_BASE}/public/school-points`, { cache: 'no-store' });
    if (!response.ok) throw new Error('赛事加载失败');
    tournaments = (await response.json()).tournaments ?? [];
  } catch {
    loadError = true;
  }

  return (
    <PortalFeaturePage
      activeHref="/ranking"
      eyebrow="Ranking"
      title="学校积分榜"
      description="按各项目前 1–8 名累加学校积分，点击学校展开选手与每场比分。"
      back={{ href: '/ranking', label: '成绩排行' }}
    >
      <SchoolPointsBoard tournaments={tournaments} loadError={loadError} />
    </PortalFeaturePage>
  );
}
