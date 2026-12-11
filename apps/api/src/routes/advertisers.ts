import { Hono } from 'hono';
import { requireAuth, requireScope, type Env } from '../lib/auth.js';
import {
  createAdvertiser,
  getAdvertiserByOwnerEmail,
  updateAdvertiserProfile,
} from '../services/advertisers.js';
import { getAdvertiserStats } from '../services/advertiser-stats.js';
import { getAiTips, getRuleBasedTips } from '../services/ai-advisor.js';
import { checkGenerationRateLimit } from '../lib/rate-limit.js';
import { getWallet } from '../services/wallet.js';
import { AppError } from '../lib/errors.js';
import { listCampaignsForAdvertiser } from '../services/campaigns.js';

export const advertisersRouter = new Hono<Env>();
advertisersRouter.use('*', requireAuth);
advertisersRouter.use('*', requireScope('advertiser'));

advertisersRouter.post('/', async (c) => {
  const REGISTRATION_CLOSED = process.env.NODE_ENV !== 'test'; // Set to false to reopen registration
  if (REGISTRATION_CLOSED) {
    throw new AppError(
      403,
      'Skráning nýrra auglýsenda er tímabundið lokuð.',
      'REGISTRATION_CLOSED',
    );
  }

  const user = c.get('user');
  const body = await c.req.json();
  const adv = await createAdvertiser({ ownerEmail: user.email, ...body });
  return c.json(adv, 201);
});

advertisersRouter.put('/me', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const adv = await updateAdvertiserProfile(user.email, body);
  return c.json(adv);
});

advertisersRouter.get('/me', async (c) => {
  const user = c.get('user');
  const adv = await getAdvertiserByOwnerEmail(user.email);
  if (!adv) {
    throw new AppError(404, 'Advertiser profile not found', 'NOT_FOUND');
  }
  return c.json(adv);
});

advertisersRouter.get('/me/stats', async (c) => {
  const user = c.get('user');
  const adv = await getAdvertiserByOwnerEmail(user.email);
  if (!adv) {
    throw new AppError(404, 'Advertiser profile not found', 'NOT_FOUND');
  }
  const queryTimeframe = c.req.query('timeframe');
  const startDate = c.req.query('startDate');
  const endDate = c.req.query('endDate');

  let stats;
  if (startDate && endDate) {
    stats = await getAdvertiserStats(adv.id, { startDate, endDate });
  } else {
    const parsedTimeframe = queryTimeframe ? parseInt(queryTimeframe, 10) : 7;
    const timeframe = isNaN(parsedTimeframe) ? 7 : parsedTimeframe;
    stats = await getAdvertiserStats(adv.id, { timeframeDays: timeframe });
  }
  return c.json(stats);
});

advertisersRouter.get('/me/ai-tips', async (c) => {
  const user = c.get('user');
  const adv = await getAdvertiserByOwnerEmail(user.email);
  if (!adv) {
    throw new AppError(404, 'Advertiser profile not found', 'NOT_FOUND');
  }
  const [stats, wallet, campaigns] = await Promise.all([
    getAdvertiserStats(adv.id, 7),
    getWallet(adv.id),
    listCampaignsForAdvertiser(adv.id),
  ]);
  const ctr = stats.impressions > 0 ? Math.min(100, (stats.clicks / stats.impressions) * 100) : 0;
  const activeCampaigns = campaigns.filter((camp) => camp.status === 'active').length;
  const advisorContext = {
    impressions: stats.impressions,
    clicks: stats.clicks,
    ctr,
    spendIsk: stats.spendIsk,
    balanceIsk: wallet?.balanceIsk ?? 0,
    activeCampaigns,
    totalCampaigns: campaigns.length,
  };
  // The dashboard asks for tips on every visit and each answer is a Gemini
  // call. Over the daily cap (or when the limiter fails closed) the advertiser
  // still gets tips — the free rule-based ones — instead of an error.
  const { allowed } = await checkGenerationRateLimit('ai-tips', adv.id);
  const tips = allowed ? await getAiTips(advisorContext) : getRuleBasedTips(advisorContext);
  return c.json({ tips });
});
