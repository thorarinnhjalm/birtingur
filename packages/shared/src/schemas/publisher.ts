import { z } from 'zod';
import { AD_CATEGORY_SLUGS } from '../constants.js';

/**
 * Icelandic kennitala: 10 digits.
 * (We accept the canonical form without dash; UI may format with dash.)
 */
const KennitalaSchema = z
  .string()
  .transform((val) => val.replace(/[-\s]/g, ''))
  .pipe(z.string().regex(/^\d{10}$/, 'Kennitala must be exactly 10 digits'));

/**
 * IBAN or 12-digit Icelandic bank account number.
 * We strip spaces and hyphens before validating.
 */
const IbanSchema = z
  .string()
  .transform((val) => val.replace(/[-\s]/g, '').toUpperCase())
  .pipe(
    z
      .string()
      .refine(
        (val) => /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(val) || /^\d{12}$/.test(val),
        'Invalid bank format. Please enter a valid 12-digit Icelandic bank account or an IBAN.',
      ),
  );

const DomainSchema = z.string().regex(/^([a-z0-9](-?[a-z0-9])*\.)+[a-z]{2,}$/i, 'Invalid domain');

export const PayoutMethodSchema = z.object({
  type: z.literal('bank'),
  iban: IbanSchema,
  kennitala: KennitalaSchema,
  accountName: z.string().min(1).max(100),
});
export type PayoutMethod = z.infer<typeof PayoutMethodSchema>;

export const ContentPolicySchema = z.object({
  blockedCategories: z.array(z.string()),
  requireManualApproval: z.boolean().default(false),
});
export type ContentPolicy = z.infer<typeof ContentPolicySchema>;

export const PublisherStatusSchema = z.enum(['active', 'suspended']);
export type PublisherStatus = z.infer<typeof PublisherStatusSchema>;

/**
 * Publishers created before this moment predate domain verification and are
 * grandfathered: nothing changed for sites that were already serving.
 *
 * It has to be LATER than the production deploy of the code that first writes
 * `domainVerification`: a publisher registered by the old code after this
 * moment has no field and would lose its campaigns when the new code ships.
 * Erring late is cheap (new code writes the field on every registration);
 * erring early is not. If the deploy slips past this date, move it.
 */
export const DOMAIN_VERIFICATION_REQUIRED_FROM = new Date('2026-12-15T00:00:00.000Z');

/**
 * Proof that the account controls the domain it registered. `pending` means no
 * campaign is cached for the publisher's slots (see api `lib/push-cache.ts`),
 * so an unproven domain earns nothing.
 */
export const DomainVerificationSchema = z.object({
  status: z.enum(['pending', 'verified']),
  /** Random value the owner places on the site. Not a secret: it only proves anything when found ON the domain. */
  token: z.string().min(16),
  /** ISO timestamp. */
  verifiedAt: z.string().optional(),
  method: z.enum(['meta', 'file', 'embed']).optional(),
});
export type DomainVerification = z.infer<typeof DomainVerificationSchema>;

/**
 * Whether campaigns may serve on this publisher's domain.
 *
 * A missing `domainVerification` counts as verified ONLY for a publisher
 * created before `DOMAIN_VERIFICATION_REQUIRED_FROM`. It must not be "absent
 * means verified" for everyone: code that predates the field (an old
 * deployment still reachable by URL, a rollback, a raw-writing script)
 * rewrites the document without it, and that would turn any pending publisher
 * into a verified one. `createdAt` survives those rewrites. Anything else
 * without the field is unverified and gets a token on its next verification
 * attempt or profile save.
 *
 * `createdAt` is a Date on the server and an ISO string in API responses.
 */
export function isDomainVerified(publisher: {
  domainVerification?: DomainVerification | undefined;
  createdAt?: Date | string | number | undefined;
}): boolean {
  if (publisher.domainVerification) return publisher.domainVerification.status === 'verified';
  if (publisher.createdAt === undefined || publisher.createdAt === null) return false;
  const created = new Date(publisher.createdAt).getTime();
  return Number.isFinite(created) && created < DOMAIN_VERIFICATION_REQUIRED_FROM.getTime();
}

export const PublisherSchema = z.object({
  id: z.string().min(1),
  ownerEmail: z.string().email(),
  domain: DomainSchema,
  displayName: z.string().min(1).max(100),
  payoutMethod: PayoutMethodSchema.optional(),
  contentPolicy: ContentPolicySchema,
  status: PublisherStatusSchema,
  createdAt: z.date(),
  integrationPreference: z.enum(['widget', 'mcp', 'both']).default('widget'),
  estimatedSlotsCount: z.number().int().nonnegative().optional(),
  vatNumber: z.string().optional(),
  categories: z.array(z.enum(AD_CATEGORY_SLUGS as [string, ...string[]])).min(1),
  domainVerification: DomainVerificationSchema.optional(),
});
export type Publisher = z.infer<typeof PublisherSchema>;

export const SizeSchema = z.object({
  width: z.number().int().positive().max(2000),
  height: z.number().int().positive().max(2000),
});
export type Size = z.infer<typeof SizeSchema>;

export const PricingSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('cpm'),
    cpmIsk: z.number().int().positive(),
  }),
  z.object({
    mode: z.literal('slot'),
    slotPriceIsk: z.number().int().positive(),
    slotPeriodDays: z.number().int().positive(),
  }),
]);
export type Pricing = z.infer<typeof PricingSchema>;

export const PlacementPositionSchema = z.enum(['above_fold', 'in_content', 'sidebar']);

export const PlacementSchema = z.object({
  pageMatcher: z.string().min(1),
  position: PlacementPositionSchema,
});
export type Placement = z.infer<typeof PlacementSchema>;

export const SlotStatusSchema = z.enum(['active', 'paused']);

export const SlotSchema = z.object({
  id: z.string().min(1),
  publisherId: z.string().min(1),
  name: z.string().min(1).max(100),
  sizes: z.array(SizeSchema).min(1),
  pricing: PricingSchema,
  placement: PlacementSchema,
  status: SlotStatusSchema,
  fallbackType: z.enum(['house_ad', 'transparent']).default('house_ad'),
  // Set when an ADMIN paused the slot. `status` alone could not tell an
  // owner's own pause from a moderation pause, so the owner could simply set
  // the slot back to `active`. Only the admin status route sets or clears it.
  adminPaused: z.boolean().optional(),
});
export type Slot = z.infer<typeof SlotSchema>;
