import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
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
 * verification existed (no `domainVerification` field).
 */
export function DomainVerificationCard({ publisher }: { publisher: Publisher }) {
  const qc = useQueryClient();
  const [failure, setFailure] = useState<string | null>(null);

  const verify = useMutation({
    mutationFn: () =>
      apiFetch<VerifyResponse>('/v1/publishers/me/verify-domain', {
        method: 'POST',
        body: JSON.stringify({ publisherId: publisher.id }),
      }),
    onMutate: () => setFailure(null),
    onSuccess: (result) => {
      if (result.verified) {
        qc.invalidateQueries({ queryKey: ['publisher', 'me'] });
        qc.invalidateQueries({ queryKey: ['publishers', 'all'] });
        return;
      }
      setFailure(
        result.unreachable
          ? `Við náðum ekki sambandi við https://${publisher.domain}. Athugaðu að vefurinn sé opinn á https og reyndu aftur.`
          : `Við fundum hvorki pláss, merki né skrá á ${publisher.domain}. Ef þú varst að setja það inn getur tekið nokkrar mínútur þar til vefurinn sýnir breytinguna.`,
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

  const verification = publisher.domainVerification;
  if (!verification || verification.status !== 'pending') return null;

  const metaTag = `<meta name="${META_NAME}" content="${verification.token}">`;
  const headingId = `domain-verify-${publisher.id}`;

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-card border border-amber-200 bg-amber-50 p-6"
    >
      <h2 id={headingId} className="text-base font-bold text-slate-900">
        Staðfestu lénið {publisher.domain}
      </h2>
      <p className="mt-1 max-w-prose text-sm font-medium leading-relaxed text-slate-700">
        Auglýsingar frá auglýsendum birtast ekki á vefnum og hann skilar engum tekjum fyrr en við
        höfum fengið staðfest að þú ráðir yfir léninu. Ein af þessum þremur leiðum dugar.
      </p>

      <ol className="mt-4 list-decimal space-y-4 pl-5 text-sm text-slate-800 marker:font-bold">
        <li>
          <strong className="font-bold">Settu auglýsingapláss á forsíðuna.</strong> Ef pláss frá þér
          er þegar á forsíðunni þarftu ekkert annað að gera en að smella á hnappinn hér fyrir neðan.
        </li>
        <li>
          <strong className="font-bold">Eða bættu þessu merki í &lt;head&gt; á forsíðunni.</strong>
          <CopyRow label="Afrita merkið" value={metaTag} />
        </li>
        <li>
          <strong className="font-bold">Eða vistaðu textaskrá á vefnum</strong> á slóðinni{' '}
          <code className="break-all font-mono text-[13px]">
            https://{publisher.domain}
            {FILE_PATH}
          </code>{' '}
          með þessu innihaldi og engu öðru.
          <CopyRow label="Afrita innihald skrárinnar" value={verification.token} />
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
