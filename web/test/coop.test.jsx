/**
 * Co-op UI: owner approval/revocation/invite, guest accept + pairing + leave,
 * and the fleet "Ask to join" button.
 */
import { describe, expect, test } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { APP_CONFIG, fakeApi, makePc, makeUser, renderWithApp } from './helpers.jsx';
import { AskToJoin, CoopBanner, CoopOwnerPanel, CoopWindow } from '../src/components/Coop.jsx';
import { EVENT_NAMES } from '../src/lib/events.js';

const ctx = { app: { ...APP_CONFIG, coop: { enabled: true, maxParticipants: 1 } } };
const session = { id: 7, status: 'active' };
const guest = (over = {}) => ({
  id: 3, sessionId: 7, origin: 'request', purpose: 'gaming', scope: 'view_and_input', message: 'player 2?', status: 'pending',
  owner: { id: 1, name: 'Alex' }, guest: { id: 2, name: 'Sam' }, pc: { id: 1, name: 'PC1' }, paired: false, sessionEndsAt: Date.now() + 3_600_000, ...over,
});

describe('owner panel', () => {
  test('approve a request only after confirming, then remove the guest', async () => {
    let rows = [guest()];
    const api = fakeApi({
      'GET /api/sessions/:id/coop': () => ({ available: true, reason: null, capacity: 1, viewOnly: false, participants: rows }),
      'GET /api/sessions/:id/coop/candidates': () => ({ users: [] }),
      'POST /api/coop/:id/accept': () => {
        rows = [guest({ status: 'approved' })];
        return { participant: rows[0] };
      },
      'POST /api/coop/:id/revoke': () => {
        rows = [guest({ status: 'ended', endReason: 'revoked' })];
        return { participant: rows[0] };
      },
    });
    renderWithApp(<CoopOwnerPanel session={session} />, { api, ctx });
    expect(await screen.findByText('asks to join', { exact: false })).toBeTruthy();
    expect(screen.getByText('"player 2?"')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(api.calls.some((c) => c.url === '/api/coop/3/accept')).toBe(false); // confirm first
    const dialog = await screen.findByRole('dialog', { name: /Let Sam join/ });
    expect(within(dialog).getByText(/every guest can use mouse, keyboard and controllers/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.calls.some((c) => c.url === '/api/coop/3/accept')).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.calls.some((c) => c.url === '/api/coop/3/revoke')).toBe(true));
  });

  test('invite someone from the candidate list', async () => {
    const api = fakeApi({
      'GET /api/sessions/:id/coop': () => ({ available: true, reason: null, capacity: 1, viewOnly: false, participants: [] }),
      'GET /api/sessions/:id/coop/candidates': () => ({ users: [{ id: 2, name: 'Sam' }] }),
      'POST /api/sessions/:id/coop/invites': () => ({ participant: guest({ origin: 'invite' }) }),
    });
    renderWithApp(<CoopOwnerPanel session={session} />, { api, ctx });
    const select = await screen.findByRole('combobox', { name: 'Invite who' });
    await screen.findByRole('option', { name: 'Sam' });
    fireEvent.change(select, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Work together' }));
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }));
    await waitFor(() => expect(api.calls.find((c) => c.url === '/api/sessions/7/coop/invites')?.body).toEqual({ userId: 2, purpose: 'work' }));
  });

  test('explains why co-op is unavailable', async () => {
    const api = fakeApi({ 'GET /api/sessions/:id/coop': () => ({ available: false, reason: 'HOST_SINGLE_CLIENT', capacity: 0, participants: [] }) });
    renderWithApp(<CoopOwnerPanel session={session} />, { api, ctx });
    expect(await screen.findByText(/streams to one device at a time/)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Invite who' })).toBeNull();
  });

  test('renders nothing when co-op is off', () => {
    const { container } = renderWithApp(<CoopOwnerPanel session={session} />, { api: fakeApi({}) });
    expect(container.textContent).toBe('');
  });
});

describe('guest side', () => {
  test('accept an invitation, then the co-op window opens', async () => {
    const api = fakeApi({
      'GET /api/coop': () => ({ enabled: true, items: [guest({ origin: 'invite' })] }),
      'POST /api/coop/:id/accept': () => ({ participant: guest({ origin: 'invite', status: 'approved' }) }),
      'GET /api/coop/:id': () => ({ participant: guest({ origin: 'invite', status: 'approved', pc: { id: 1, name: 'PC1', ipAddress: '10.10.50.10' } }) }),
    });
    renderWithApp(<CoopBanner />, { api, ctx });
    expect(await screen.findByText(/Alex invites you to play co-op on PC1/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByText('10.10.50.10')).toBeTruthy();
  });

  test('pair Moonlight and leave from the co-op window', async () => {
    let p = guest({ status: 'approved', pc: { id: 1, name: 'PC1', ipAddress: '10.10.50.10' } });
    const api = fakeApi({
      'GET /api/coop/:id': () => ({ participant: p }),
      'POST /api/coop/:id/pair': (body) => {
        expect(body).toEqual({ pin: '1234' });
        p = { ...p, paired: true };
        return { participant: p };
      },
      'POST /api/coop/:id/revoke': () => ({ participant: { ...p, status: 'ended', endReason: 'left' } }),
    });
    renderWithApp(<CoopWindow participantId={3} onClose={() => {}} />, { api, ctx });
    fireEvent.change(await screen.findByLabelText('Moonlight PIN'), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    await waitFor(() => expect(screen.queryByLabelText('Moonlight PIN')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Leave co-op' }));
    expect(await screen.findByText(/Access ended \(left\)/)).toBeTruthy();
  });
});

describe('Ask to join', () => {
  const other = { sessionId: 7, userId: 9, playerName: 'Alex', endsAt: Date.now() + 3_600_000, status: 'active' };

  test('shown on a ready PC someone else plays on, and sends a request', async () => {
    const api = fakeApi({ 'POST /api/sessions/:id/coop/requests': () => ({ participant: guest() }) });
    renderWithApp(<AskToJoin pc={makePc({ status: 'in_session', coopReady: true, currentSession: other })} />, { api, ctx });
    fireEvent.click(screen.getByRole('button', { name: 'Ask to join' }));
    fireEvent.change(await screen.findByLabelText('Message (optional)'), { target: { value: 'player 2?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(api.calls.find((c) => c.url === '/api/sessions/7/coop/requests')?.body).toEqual({ purpose: 'gaming', message: 'player 2?' }));
  });

  test('hidden for my own session, a PC that cannot share, or when co-op is off', () => {
    const me = makeUser();
    const cases = [
      [makePc({ coopReady: true, currentSession: { ...other, userId: me.id } }), ctx],
      [makePc({ coopReady: false, currentSession: other }), ctx],
      [makePc({ coopReady: true, currentSession: other }), {}],
    ];
    for (const [pc, c] of cases) {
      const { container, unmount } = renderWithApp(<AskToJoin pc={pc} />, { user: me, ctx: c.app ? c : {} });
      expect(container.textContent).toBe('');
      unmount();
    }
  });

  test('the SSE hub subscribes to coop events', () => {
    expect(EVENT_NAMES).toContain('coop');
  });
});
