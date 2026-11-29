import { apiFetch } from './api';
import { registrationPaymentPage, type PaymentGroupView } from './payments';

type LookupIdentity = { name: string; contact: string };

function lookupStorageKey(competitionId: string, groupId?: string | null) {
  return `existing-registration-payment:${competitionId}:${groupId ?? ''}`;
}

function payableGroup(groups: PaymentGroupView[], competitionId: string, groupId?: string | null) {
  const matching = groups.filter((group) => group.competitionId === competitionId && group.required);
  return groupId ? matching.find((group) => group.groupId === groupId) : matching.length === 1 ? matching[0] : undefined;
}

async function lookupGroups({ name, contact }: LookupIdentity) {
  const search = new URLSearchParams({ name: name.trim(), contact: contact.trim() });
  return (await apiFetch<{ groups: PaymentGroupView[] }>(`/payments/lookup?${search}`, {
    redirectOnForbidden: false, cache: 'no-store',
  })).groups;
}

export async function existingRegistrationPaymentPage({ competitionId, groupId, token, name, contact }: LookupIdentity & {
  competitionId: string;
  groupId?: string | null;
  token?: string;
}) {
  try {
    const groups = token ? await apiFetch<PaymentGroupView[]>('/payments/me', {
      token, redirectOnForbidden: false, cache: 'no-store',
    }) : await lookupGroups({ name, contact });
    const group = payableGroup(groups, competitionId, groupId);
    if (!group) return null;
    const page = registrationPaymentPage({ competitionId, groupId: group.groupId, status: 'approved', hasFee: true });
    if (!page || token) return page;
    sessionStorage.setItem(lookupStorageKey(competitionId, group.groupId), JSON.stringify({
      name: name.trim(), contact: contact.trim(), expiresAt: Date.now() + 15 * 60_000, group,
    }));
    return `${page}${page.includes('?') ? '&' : '?'}existing=1`;
  } catch {
    return null;
  }
}

export async function loadExistingGuestPayment(competitionId: string, groupId: string | undefined, refresh: boolean) {
  const key = lookupStorageKey(competitionId, groupId);
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (!saved || typeof saved.name !== 'string' || typeof saved.contact !== 'string' ||
        typeof saved.expiresAt !== 'number' || saved.expiresAt <= Date.now()) {
      sessionStorage.removeItem(key);
      return null;
    }
    const groups = refresh ? await lookupGroups(saved) : [saved.group];
    const group = payableGroup(groups, competitionId, groupId);
    if (refresh && group) sessionStorage.setItem(key, JSON.stringify({ ...saved, group }));
    return group ?? null;
  } catch {
    return null;
  }
}
