import { Hono } from 'hono';
import { CreateWaitlistInputSchema } from '@ada/shared/schemas';
import { COLLECTIONS, waitlistEntryConverter } from '@ada/shared/firestore';
import type { WaitlistEntry } from '@ada/shared/types';
import { db } from '../lib/firebase.js';
import { generateId } from '../lib/id.js';
import { sendWaitlistWelcomeEmail } from '../services/mail.js';
import { createNotification } from '../services/notifications.js';
import { isHourlyRateLimited } from '../lib/rate-limit.js';

export const waitlistRoute = new Hono();

const WAITLIST_LIMIT_PER_HOUR = 5; // per IP and per email

function isRateLimited(key: string): Promise<boolean> {
  return isHourlyRateLimited('waitlist', key, WAITLIST_LIMIT_PER_HOUR);
}

// POST /v1/waitlist — Public signup endpoint (Rate-limited, Zod-validated, awaited Resend email)
waitlistRoute.post('/', async (c) => {
  const ip = c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip') || 'unknown-ip';

  // Prefix the dimension into the key: without it a spoofed x-forwarded-for
  // of literally "email:victim@x.is" would increment that email's counter
  // and lock the victim out of signing up.
  if (await isRateLimited(`ip:${ip}`)) {
    return c.json(
      {
        error: 'TOO_MANY_REQUESTS',
        message: 'Too many waitlist submissions from this IP. Please try again later.',
      },
      429,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const parsed = CreateWaitlistInputSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(
      {
        error: 'BAD_REQUEST',
        message: 'Invalid waitlist input',
        details: parsed.error.format(),
      },
      400,
    );
  }

  const { email, role, websiteUrl, category, country } = parsed.data;

  // Rate limit by email as well to prevent spamming single address
  if (await isRateLimited(`email:${email}`)) {
    return c.json(
      {
        error: 'TOO_MANY_REQUESTS',
        message: 'Too many submissions for this email address.',
      },
      429,
    );
  }

  // Check if email is already registered on waitlist
  const existing = await db
    .collection(COLLECTIONS.waitlist)
    .where('email', '==', email)
    .limit(1)
    .get();

  if (!existing.empty) {
    return c.json({
      success: true,
      message: 'You are already registered on the waitlist.',
      id: existing.docs[0]!.id,
    });
  }

  const id = generateId('wtl');
  const entry: WaitlistEntry = {
    id,
    email,
    role,
    websiteUrl: websiteUrl || undefined,
    category: category || undefined,
    country: country || undefined,
    createdAt: new Date(),
  };

  await db
    .collection(COLLECTIONS.waitlist)
    .doc(id)
    .withConverter(waitlistEntryConverter)
    .set(entry);

  // Properly AWAITED email send with SENDER_EMAIL fallback from mail.ts
  await sendWaitlistWelcomeEmail(email, role, category);

  // In-app heads-up for admins (same 'admin' sentinel as creatives/support);
  // a failed notification must never fail the signup itself.
  try {
    await createNotification({
      userEmail: 'admin',
      role: 'admin',
      type: 'info',
      title: 'Ný skráning á biðlista',
      message: `${email} skráði sig á enska biðlistann sem ${role}${category ? ` (flokkur: ${category})` : ''}.`,
      link: '/admin',
    });
  } catch (err) {
    console.error('Error creating admin waitlist notification:', err);
  }

  return c.json(
    {
      success: true,
      message: 'Thank you for joining the waitlist!',
      id,
    },
    201,
  );
});
