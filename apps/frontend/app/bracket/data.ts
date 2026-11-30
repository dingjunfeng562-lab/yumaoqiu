import type { KnockoutBracketData } from '@/components/bracket/KnockoutBracket';

const API_BASE = (typeof window === 'undefined' ? process.env.INTERNAL_API_URL : undefined) ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';

type BracketsResponse = {
  brackets?: KnockoutBracketData[];
};

export async function getBracketList(tournamentId?: string): Promise<KnockoutBracketData[]> {
  try {
    const query = tournamentId ? `?tournamentId=${encodeURIComponent(tournamentId)}` : '';
    const res = await fetch(`${API_BASE}/public/brackets${query}`, { cache: 'no-store' });
    if (!res.ok) return [];
    const data = (await res.json()) as BracketsResponse;
    return data.brackets ?? [];
  } catch {
    return [];
  }
}
