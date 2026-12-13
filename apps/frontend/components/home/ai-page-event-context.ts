const EVENT_ID = /^[a-z0-9_-]{1,64}$/i;

export function pageTournamentId(pathname: string, query: Pick<URLSearchParams, 'getAll'>): string | null {
  const competition = /^\/nicaiyixiahh\/competitions\/([^/]+)(?:\/|$)/.exec(pathname)?.[1];
  if (competition) return EVENT_ID.test(competition) ? competition : null;
  if (pathname !== '/nicaiyixiahh/check-in') return null;
  const ids = query.getAll('tournamentId');
  return ids.length === 1 && EVENT_ID.test(ids[0]) ? ids[0] : null;
}
