import { GeneratedPreviewManifestSchema } from '@ada/shared';
import type {
  GeneratedCopyVariant,
  GeneratedPreviewImage,
  GeneratedPreviewManifest,
} from '@ada/shared';
import { AppError } from '../../lib/errors.js';
import type { SiteContext } from './index.js';
import {
  pickAspectRatioForSize,
  type CreativeGenerator,
  type NanoBananaAspectRatio,
  type ReferenceImageInput,
} from './gemini.js';
import type { CreativeUploader } from './storage.js';
import { ssrfGuardedFetchBinary } from './ssrf.js';
import { renderBannerSvg, type TemplateId } from './templates.js';
import { renderSvgToPng } from './render.js';
import { savePreviewManifest } from './previews.js';

const MAX_OG_IMAGE_BYTES = 2 * 1024 * 1024;
const OG_IMAGE_OVERALL_TIMEOUT_MS = 4_000;

/**
 * Sniffs actual PNG, JPEG, or WebP magic bytes instead of trusting an external
 * server's `Content-Type` header. A soft-404 HTML page or SVG masquerading as
 * `image/jpeg` would otherwise cause Gemini to 400 on every aspect-ratio bucket.
 */
export function detectImageMimeFromMagicBytes(
  buf: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Best-effort SSRF-guarded fetch of the landing page's `og:image` to pass as a
 * visual product/brand reference to Nano Banana 3. Bounded to 4s overall so a
 * slow external host cannot eat into Vercel's 60s function limit; never throws.
 */
async function fetchOgImageReference(ogImageUrl: string): Promise<ReferenceImageInput | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fetchPromise = ssrfGuardedFetchBinary(ogImageUrl, { maxBytes: MAX_OG_IMAGE_BYTES });
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), OG_IMAGE_OVERALL_TIMEOUT_MS);
    });
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    if (!res || res.truncated || res.body.length === 0) return null;
    const mimeType = detectImageMimeFromMagicBytes(res.body);
    if (!mimeType) return null;
    return {
      data: res.body,
      base64: res.body.toString('base64'),
      mimeType,
      role: 'product',
    };
  } catch (err) {
    console.warn('[render-variant] ogImage fetch skipped:', err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface RenderCreativeVariantParams {
  /** Already-fetched manifest (routes/creatives.ts fetches it once, to
   * validate the variantId BEFORE consuming a rate-limit slot, then passes
   * it here rather than this function re-reading Firestore). */
  manifest: GeneratedPreviewManifest;
  variantId: string;
  /**
   * User-edited headline/subline/CTA (route-level Zod validation already
   * enforced the same `GeneratedCopyVariantSchema` length caps AI copy is
   * held to). When present it REPLACES the variant's stored copy wholesale
   * and is persisted as-is — see the `edited` flag doc on
   * `GeneratedPreviewVariantSchema` for why that's an acceptable bypass of
   * the Gemini claims guardrail.
   */
  editedCopy?: GeneratedCopyVariant;
  /** Non-empty, route-validated subset of IAB_STANDARD_SIZES — renders ONLY
   * these, not every IAB size (the split flow's whole point). */
  sizes: Array<{ width: number; height: number }>;
  templateId: TemplateId;
  generator: CreativeGenerator;
  uploader: CreativeUploader;
}

/**
 * Step 2 of the split generation flow (creative-wizard, 2026-07-27 plan) —
 * what used to be all of generate.ts's one-shot orchestration (copy +
 * background + render-every-IAB-size + upload), now scoped to the ONE
 * variant and ONE caller-chosen {sizes, templateId} the advertiser picked in
 * the wizard's "Útlit" step. Renders and re-uploads that variant's `images`
 * (replacing whatever was there before, e.g. from an earlier render attempt
 * with different sizes) and flips the manifest to `status: 'rendered'`.
 */
export async function renderCreativeVariant(
  params: RenderCreativeVariantParams,
): Promise<GeneratedPreviewManifest> {
  const { manifest, variantId, editedCopy, sizes, templateId, generator, uploader } = params;
  const advertiserId = manifest.advertiserId;

  const variantIndex = manifest.variants.findIndex((v) => v.variantId === variantId);
  if (variantIndex === -1) {
    throw new AppError(404, 'Valið afbrigði fannst ekki í forskoðuninni.', 'NOT_FOUND');
  }
  const variant = manifest.variants[variantIndex]!;

  const copy: GeneratedCopyVariant = editedCopy ?? variant.copy;
  const edited = !!editedCopy;

  // Reconstruct the SiteContext from what the copy step persisted, rather
  // than re-fetching (and re-running the SSRF guard against) the landing
  // page a second time. `extract` is optional on the schema (Fix 6,
  // self-healing tolerance) purely so a manifest written by the
  // previously-deployed one-shot `/v1/creatives/generate` route — which
  // never persisted this field at all — still parses; it falls back to
  // empty strings here rather than crashing on `undefined.title`.
  const ctx: SiteContext = {
    url: manifest.landingUrl,
    title: manifest.extract?.title ?? '',
    description: manifest.extract?.description ?? '',
    siteName: manifest.extract?.siteName ?? '',
    ogImage: manifest.extract?.ogImage,
    // Logo acquisition already happened at the copy step (see copy.ts) and
    // its result is persisted on `manifest.logo`, not re-derived here.
    logoCandidates: [],
  };

  // Fetch advertiser logo and landing-page og:image in parallel
  // so external image fetching never adds sequential latency before Gemini.
  const logoMime: 'image/png' | 'image/jpeg' = manifest.logo?.mime ?? 'image/png';
  const [logoBuffer, ogRef] = await Promise.all([
    manifest.logo
      ? uploader.download(manifest.logo.storagePath).catch((err) => {
          console.warn('[render-variant] logo download failed, rendering without logo:', err);
          return null;
        })
      : Promise.resolve(null),
    ctx.ogImage ? fetchOgImageReference(ctx.ogImage) : Promise.resolve(null),
  ]);
  const logoPngBase64 = logoBuffer ? logoBuffer.toString('base64') : null;

  // Group requested IAB sizes into Nano Banana 3 aspect-ratio buckets (e.g.
  // 728x90 + 980x120 share one 8:1 call; 300x250 gets 4:3; 300x600 gets 9:16)
  // and generate each unique bucket in parallel. That gives every banner shape
  // a natively composed visual without multiplying calls for same-ratio sizes.
  const backgroundsByRatio = new Map<
    NanoBananaAspectRatio,
    { base64: string; mimeType: 'image/png' | 'image/jpeg' }
  >();
  // Every template gets a generated background (owner's call 2026-12-12);
  // `tone` steers the image toward the template's text treatment.
  {
    const referenceImages: ReferenceImageInput[] = [];
    if (ogRef) referenceImages.push(ogRef);
    if (logoBuffer && logoPngBase64) {
      referenceImages.push({
        data: logoBuffer,
        base64: logoPngBase64,
        mimeType: logoMime,
        role: 'logo',
      });
    }

    const uniqueRatios = Array.from(
      new Set(sizes.map((s) => pickAspectRatioForSize(s.width, s.height))),
    );
    const results = await Promise.all(
      uniqueRatios.map(async (aspectRatio) => {
        const bg = await generator.generateBackground(ctx, variantIndex, {
          aspectRatio,
          referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
          tone: templateId === 'light' ? 'light' : 'dark',
        });
        return { aspectRatio, bg };
      }),
    );
    for (const { aspectRatio, bg } of results) {
      if (bg) {
        backgroundsByRatio.set(aspectRatio, {
          base64: bg.buffer.toString('base64'),
          mimeType: bg.mimeType,
        });
      }
    }
  }

  const images: GeneratedPreviewImage[] = [];
  for (const size of sizes) {
    const ratio = pickAspectRatioForSize(size.width, size.height);
    const bg = backgroundsByRatio.get(ratio);
    const svg = renderBannerSvg({
      width: size.width,
      height: size.height,
      copy,
      templateId,
      backgroundPng: bg?.base64 ?? null,
      backgroundMime: bg?.mimeType,
      logoPng: logoPngBase64,
      logoMime,
    });
    const png = renderSvgToPng(svg);
    const filename = `${variantId}-${size.width}x${size.height}.png`;
    const url = await uploader.upload({ advertiserId, filename, pngBuffer: png });
    images.push({
      sizeKey: `${size.width}x${size.height}`,
      width: size.width,
      height: size.height,
      url,
    });
  }

  const updatedVariants = [...manifest.variants];
  updatedVariants[variantIndex] = { ...variant, copy, images, templateId, edited };

  const updatedManifest = GeneratedPreviewManifestSchema.parse({
    ...manifest,
    status: 'rendered',
    variants: updatedVariants,
  });
  await savePreviewManifest(updatedManifest);
  return updatedManifest;
}
