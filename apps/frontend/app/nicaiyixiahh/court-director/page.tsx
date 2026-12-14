import { CourtDirector } from './CourtDirector';

export const metadata = { title: '3D 导演台 · 羽动云赛' };

export default async function CourtDirectorPage({ searchParams }: {
  searchParams: Promise<{ tournamentId?: string | string[] }>;
}) {
  const { tournamentId } = await searchParams;
  return <CourtDirector requestedId={typeof tournamentId === 'string' ? tournamentId : ''} />;
}
