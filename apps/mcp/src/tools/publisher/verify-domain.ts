import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { apiCall } from '../../lib/api-client.js';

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
        'Biður Birting um að sækja forsíðu lénsins og athuga hvort þar sé sönnun þess að þessi aðgangur ráði yfir því: innsett auglýsingapláss frá þessum útgefanda, <meta name="birtingur-site-verification"> merki eða skráin /.well-known/birtingur-verification.txt. Pláss birta engar auglýsingar frá auglýsendum fyrr en lénið er staðfest. check_slot_delivery sýnir stöðuna (domain_unverified) og staðfestingarkóðann. Skilar verified: true/false.',
      inputSchema: {},
    },
    async () => {
      const r = await apiCall<unknown>('/v1/publishers/me/verify-domain', {
        method: 'POST',
        body: {},
        apiKey,
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify(r, null, 2) }] };
    },
  );
}
