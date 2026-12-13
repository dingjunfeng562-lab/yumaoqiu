import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageTournamentId } from './ai-page-event-context.ts';

test('reads the target from a competition page or the check-in selection', () => {
  assert.equal(pageTournamentId('/nicaiyixiahh/competitions/event-a/photos', new URLSearchParams('tournamentId=event-b')), 'event-a');
  assert.equal(pageTournamentId('/nicaiyixiahh/check-in', new URLSearchParams('tournamentId=event-b')), 'event-b');
});

test('rejects ambiguous IDs and leaves unrelated pages unbound', () => {
  assert.equal(pageTournamentId('/nicaiyixiahh/check-in', new URLSearchParams('tournamentId=event-a&tournamentId=event-b')), null);
  assert.equal(pageTournamentId('/nicaiyixiahh/check-in', new URLSearchParams('tournamentId=../event-b')), null);
  assert.equal(pageTournamentId('/nicaiyixiahh/photo-activities/event-a/photos', new URLSearchParams('tournamentId=event-a')), null);
});
