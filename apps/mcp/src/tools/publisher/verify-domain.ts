import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { apiCall } from '../../lib/api-client.js';

const Input = z.object({
  publisherId: z
    .string()
    .optional()
    .describe(
      'Auðkenni vefsins sem á að staðfesta, t.d. "pub_abc123". Sleppa má ef aðgangurinn á aðeins einn vef.',
    ),
});

interface VerifyResponse {
  verified: boolean;
  unreachable: boolean;
  method?: string;
  publisher: { id: string; domain: string; domainVerification?: unknown };
}

/**
 * A publisher's slots serve no advertiser campaigns until the domain is
 * verified, and `check_slot_delivery` reports that as `domain_unverified`
 * with the token and where to put it. This is the step after that: ask the
 * API to look at the site.
 */
export function registerVerifyDomain(server: McpServer, apiKey: string) {
  server.registerTool(
    'verify_domain',
    {
      title: 'Staðfesta lén',
      description:
        'Biður Birting um að sækja vefinn og athuga hvort þar sé sönnun þess að þessi aðgangur ráði yfir léninu: skráin /.well-known/birtingur-verification.txt, <meta name="birtingur-site-verification"> merki í <head> á forsíðunni, eða auglýsingapláss frá þessum útgefanda í HTML-kóða forsíðunnar. Pláss birta engar auglýsingar frá auglýsendum fyrr en lénið er staðfest. check_slot_delivery sýnir stöðuna (domain_unverified) og staðfestingarkóðann. Ef vefurinn á engan staðfestingarkóða enn býr fyrsta kallið hann til og skilar honum í domainVerification.token án þess að athuga vefinn. Skilar verified: true/false; unreachable: true þýðir að vefurinn svaraði ekki á https.',
      inputSchema: Input.shape,
    },
    async ({ publisherId }) => {
      const r = await apiCall<VerifyResponse>('/v1/publishers/me/verify-domain', {
        method: 'POST',
        body: publisherId ? { publisherId } : {},
        apiKey,
      });
      // Only what the agent needs — the full profile carries payout details.
      const summary = {
        verified: r.verified,
        unreachable: r.unreachable,
        ...(r.method ? { method: r.method } : {}),
        publisherId: r.publisher.id,
        domain: r.publisher.domain,
        domainVerification: r.publisher.domainVerification ?? null,
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(summary, null, 2) }] };
    },
  );
}
