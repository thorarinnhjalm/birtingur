import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { isDomainVerified } from '@ada/shared';
import type { Publisher } from '@ada/shared';
import { apiFetch, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { InlineAlert } from '@/components/ui/InlineAlert';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';

const META_NAME = 'birtingur-site-verification';
const FILE_PATH = '/.well-known/birtingur-verification.txt';
const COPY_MESSAGES = { copied: 'Afritað', failed: 'Ekki tókst að afrita' };

interface VerifyResponse {
  verified: boolean;
  unreachable: boolean;
  publisher: Publisher;
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const { message, copy } = useCopyFeedback(COPY_MESSAGES);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <code className="min-w-0 basis-full break-all rounded-lg sm:flex-1 sm:basis-0 border border-slate-200 bg-white px-3 py-2 font-mono text-[13px] text-slate-800">
        {value}
      </code>
      <button
        type="button"
        onClick={() => copy(value)}
        aria-label={label}
        className="inline-flex min-h-10 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-800 transition-colors duration-150 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
      >
        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
          content_copy
        </span>
        Afrita
      </button>
      <span role="status" className="basis-full text-xs font-medium text-slate-600 empty:hidden">
        {message}
      </span>
    </div>
  );
}

/**
 * Shown while a publisher's domain is unverified: the site gets no advertiser
 * campaigns (and earns nothing) until the API finds proof on the domain. Says
 * so plainly, lists the three ways to prove it, and runs the check.
 *
 * Renders nothing for a verified publisher or one registered before
 * verification existed (`isDomainVerified`).
 */
export function DomainVerificationCard({ publisher }: { publisher: Publisher }) {
  const qc = useQueryClient();
  const [failure, setFailure] = useState<string | null>(null);
  const verification = publisher.domainVerification;

  const verify = useMutation({
    mutationFn: () =>
      apiFetch<VerifyResponse>('/v1/publishers/me/verify-domain', {
        method: 'POST',
        body: JSON.stringify({ publisherId: publisher.id }),
      }),
    onMutate: () => setFailure(null),
    onSuccess: (result) => {
      // Always refresh: a verified site drops the warning everywhere, and a
      // miss can still have issued a token the card needs to show.
      qc.invalidateQueries({ queryKey: ['publisher', 'me'] });
      qc.invalidateQueries({ queryKey: ['publishers', 'all'] });
      if (result.verified || !verification) return;
      setFailure(
        result.unreachable
          ? `Við náðum ekki sambandi við https://${publisher.domain}. Athugaðu að vefurinn sé opinn á https og reyndu aftur.`
          : `Við fundum hvorki skrá, merki né pláss í HTML-kóða ${publisher.domain}. Ef þú varst að setja það inn getur tekið nokkrar mínútur þar til vefurinn sýnir breytinguna.`,
      );
    },
    onError: (err) => {
      setFailure(
        err instanceof ApiError && err.status >= 400 && err.status < 500
          ? err.message
          : 'Ekki tókst að athuga lénið. Reyndu aftur eftir smá stund.',
      );
    },
  });

  if (isDomainVerified(publisher)) {
    // Verified just now, from this card: say so once instead of vanishing.
    if (!verify.data?.verified) return null;
    return (
      <p
        role="status"
        className="flex items-center gap-2 rounded-card border border-emerald-200 bg-emerald-50 px-6 py-4 text-sm font-semibold text-emerald-900"
      >
        <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
          check_circle
        </span>
        Lénið {publisher.domain} er staðfest. Auglýsingar geta nú birst á vefnum.
      </p>
    );
  }

  const headingId = `domain-verify-${publisher.id}`;
  const intro = (
    <>
      <h2 id={headingId} className="text-base font-bold text-slate-900">
        Staðfestu lénið {publisher.domain}
      </h2>
      <p className="mt-1 max-w-prose text-sm font-medium leading-relaxed text-slate-700">
        Auglýsingar frá auglýsendum birtast ekki á vefnum og hann skilar engum tekjum fyrr en við
        höfum fengið staðfest að þú ráðir yfir léninu.
      </p>
    </>
  );

  if (!verification) {
    // Unverified without a token yet: the first call issues one.
    return (
      <section
        aria-labelledby={headingId}
        className="rounded-card border border-amber-200 bg-amber-50 p-6"
      >
        {intro}
        <div className="mt-5">
          <Button type="button" onClick={() => verify.mutate()} loading={verify.isPending}>
            Sækja staðfestingarkóða
          </Button>
        </div>
        {failure && (
          <InlineAlert className="mt-4" onDismiss={() => setFailure(null)}>
            {failure}
          </InlineAlert>
        )}
      </section>
    );
  }

  const metaTag = `<meta name="${META_NAME}" content="${verification.token}">`;

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-card border border-amber-200 bg-amber-50 p-6"
    >
      {intro}
      <p className="mt-2 text-sm font-medium text-slate-700">Ein af þessum þremur leiðum dugar.</p>

      <ol className="mt-4 list-decimal space-y-4 pl-5 text-sm text-slate-800 marker:font-bold">
        <li>
          <strong className="font-bold">Vistaðu textaskrá á vefnum</strong> á slóðinni{' '}
          <code className="break-all font-mono text-[13px]">
            https://{publisher.domain}
            {FILE_PATH}
          </code>{' '}
          með þessu innihaldi og engu öðru.
          <CopyRow label="Afrita innihald skrárinnar" value={verification.token} />
        </li>
        <li>
          <strong className="font-bold">Eða bættu þessu merki í &lt;head&gt; á forsíðunni.</strong>
          <CopyRow label="Afrita merkið" value={metaTag} />
        </li>
        <li>
          <strong className="font-bold">Eða hafðu auglýsingapláss frá þér á forsíðunni.</strong> Það
          dugar ef plássið er í HTML-kóða síðunnar eins og vefþjónninn sendir hann. Ef plássið er
          teiknað í vafranum eftir á, til dæmis með React, skaltu nota skrána eða merkið.
        </li>
      </ol>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button type="button" onClick={() => verify.mutate()} loading={verify.isPending}>
          Staðfesta lén
        </Button>
      </div>

      {failure && (
        <InlineAlert className="mt-4" onDismiss={() => setFailure(null)}>
          {failure}
        </InlineAlert>
      )}
    </section>
  );
}
