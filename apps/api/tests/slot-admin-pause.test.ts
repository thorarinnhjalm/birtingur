import { vi, describe, it, expect, beforeEach } from 'vitest';
import { app } from '../src/index';
import { auth, db } from '../src/lib/firebase';
import { clearFirestoreEmulator } from './helpers/emulator';
import { COLLECTIONS } from '@ada/shared/firestore';
import { createSlot, getSlot, updateSlot, updateSlotStatus } from '../src/services/slots';
import { diagnoseSlotDelivery } from '../src/services/slot-delivery';
import { getPublisherById } from '../src/services/publishers';

import type * as firebaseModule from '../src/lib/firebase';

vi.mock('../src/lib/firebase', async (importOriginal) => {
  const original = await importOriginal<typeof firebaseModule>();
  return {
    ...original,
    auth: { ...original.auth, verifyIdToken: vi.fn() },
  };
});

// A slot an admin paused must stay paused until an admin reopens it. `status`
// is one shared field, so before the `adminPaused` marker the owner could undo
// a moderation pause with an ordinary PATCH (or the MCP `update_slot` tool).
describe('admin pause on a slot', () => {
  const owner = { uid: 'user-owner', email: 'eigandi@example.is', email_verified: true };
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' };

  let publisherId: string;

  beforeEach(async () => {
    await clearFirestoreEmulator();
    vi.resetAllMocks();
    vi.mocked(auth.verifyIdToken).mockResolvedValue(owner as never);
    const res = await app.request('/v1/publishers', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        domain: 'eigandi.is',
        displayName: 'Eigandi',
        payoutMethod: {
          type: 'bank',
          iban: 'IS260123456789012345678901',
          kennitala: '1234567890',
          accountName: 'Eigandi ehf.',
        },
        contentPolicy: { blockedCategories: [], requireManualApproval: false },
        categories: ['taekni'],
      }),
    });
    publisherId = ((await res.json()) as { id: string }).id;
  });

  async function makeSlot() {
    return createSlot({
      publisherId,
      name: 'Hliðarstika',
      sizes: [{ width: 300, height: 250 }],
      pricing: { mode: 'cpm', cpmIsk: 150 },
      placement: { pageMatcher: '/*', position: 'sidebar' },
    });
  }

  function patch(slotId: string, body: unknown) {
    return app.request(`/v1/publishers/me/slots/${slotId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    });
  }

  it('the owner cannot reactivate a slot an admin paused', async () => {
    const slot = await makeSlot();
    await updateSlotStatus(slot.id, 'paused');

    const res = await patch(slot.id, { status: 'active' });

    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain('SLOT_ADMIN_PAUSED');
    const stored = await getSlot(slot.id);
    expect(stored?.status).toBe('paused');
    expect(stored?.adminPaused).toBe(true);
  });

  it('the owner cannot clear the marker by sending it in the body', async () => {
    const slot = await makeSlot();
    await updateSlotStatus(slot.id, 'paused');

    const res = await patch(slot.id, { adminPaused: false, name: 'Nýtt nafn' });

    expect(res.status).toBe(200);
    const stored = await getSlot(slot.id);
    expect(stored?.adminPaused).toBe(true);
    expect(stored?.status).toBe('paused');
    expect((await patch(slot.id, { status: 'active' })).status).toBe(403);
  });

  it('the owner cannot set the marker either, on a slot nobody paused', async () => {
    const slot = await makeSlot();

    const res = await patch(slot.id, { adminPaused: true });

    expect(res.status).toBe(200);
    const raw = await db.collection(COLLECTIONS.slots).doc(slot.id).get();
    expect(raw.data()?.adminPaused).toBeUndefined();
  });

  it('the owner can still edit other fields of an admin-paused slot', async () => {
    const slot = await makeSlot();
    await updateSlotStatus(slot.id, 'paused');

    const res = await patch(slot.id, { name: 'Nýtt nafn', status: 'paused' });

    expect(res.status).toBe(200);
    const stored = await getSlot(slot.id);
    expect(stored?.name).toBe('Nýtt nafn');
    expect(stored?.status).toBe('paused');
    expect(stored?.adminPaused).toBe(true);
  });

  it("the owner's own pause stays the owner's to undo", async () => {
    const slot = await makeSlot();
    await updateSlot(slot.id, { status: 'paused' });

    const res = await patch(slot.id, { status: 'active' });

    expect(res.status).toBe(200);
    const stored = await getSlot(slot.id);
    expect(stored?.status).toBe('active');
    expect(stored?.adminPaused).toBeUndefined();
  });

  it('an admin pause on top of an owner pause takes the slot out of the owner’s hands', async () => {
    const slot = await makeSlot();
    await updateSlot(slot.id, { status: 'paused' });
    await updateSlotStatus(slot.id, 'paused');

    expect((await patch(slot.id, { status: 'active' })).status).toBe(403);
  });

  it('an admin reactivation clears the marker, in Firestore too', async () => {
    const slot = await makeSlot();
    await updateSlotStatus(slot.id, 'paused');
    const reopened = await updateSlotStatus(slot.id, 'active');

    expect(reopened.status).toBe('active');
    expect(reopened.adminPaused).toBeUndefined();
    const raw = await db.collection(COLLECTIONS.slots).doc(slot.id).get();
    expect(raw.data()?.adminPaused).toBeUndefined();

    // …and from then on the owner controls the status again.
    expect((await patch(slot.id, { status: 'paused' })).status).toBe(200);
    expect((await patch(slot.id, { status: 'active' })).status).toBe(200);
  });

  it('the admin route itself sets the marker, and a non-admin cannot call it', async () => {
    const slot = await makeSlot();
    const adminPath = `/v1/admin/entities/slots/${slot.id}/status`;
    const body = JSON.stringify({ status: 'paused' });

    // The owner is not an admin: the route must refuse and change nothing.
    expect((await app.request(adminPath, { method: 'POST', headers, body })).status).toBe(403);
    expect((await getSlot(slot.id))?.status).toBe('active');

    vi.mocked(auth.verifyIdToken).mockResolvedValue({
      uid: 'u-admin',
      email: 'stjori@example.is',
      email_verified: true,
      admin: true,
    } as never);
    expect((await app.request(adminPath, { method: 'POST', headers, body })).status).toBe(200);
    expect((await getSlot(slot.id))?.adminPaused).toBe(true);

    vi.mocked(auth.verifyIdToken).mockResolvedValue(owner as never);
    expect((await patch(slot.id, { status: 'active' })).status).toBe(403);
    expect((await getSlot(slot.id))?.status).toBe('paused');
  });

  it('the delivery diagnosis tells the owner to contact Birtingur, not to call update_slot', async () => {
    const slot = await makeSlot();
    const paused = await updateSlotStatus(slot.id, 'paused');
    const publisher = (await getPublisherById(publisherId))!;

    const d = await diagnoseSlotDelivery(paused, publisher);

    expect(d.status).toBe('slot_paused');
    expect(d.nextSteps.join(' ')).toContain('Hafðu samband');
    expect(d.nextSteps.join(' ')).not.toContain('Settu plássið í "active"');
  });
});
