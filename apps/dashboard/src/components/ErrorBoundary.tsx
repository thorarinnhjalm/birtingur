import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Eyebrow, EditorialH1 } from '@/components/ui/editorial';
import { Button } from '@/components/ui/Button';

/**
 * A lazy-loaded page chunk that no longer exists on the server (the user had
 * the tab open across a deploy) fails like this. Retrying the render cannot
 * fix it; only a reload fetches the new index.html.
 */
function isStaleChunkError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported|Loading chunk/i.test(
    message,
  );
}

interface Props {
  children: ReactNode;
  /** When this value changes (e.g. the route), a shown error is cleared. */
  resetKey?: string;
}

interface State {
  error: unknown;
  hasError: boolean;
}

/**
 * Without this, any error thrown while rendering unmounts the whole React
 * tree and the user is left with a blank white page and no way forward.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, hasError: false };

  static getDerivedStateFromError(error: unknown): State {
    return { error, hasError: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  override componentDidUpdate(prev: Props) {
    if (this.state.hasError && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null, hasError: false });
    }
  }

  override render() {
    if (!this.state.hasError) return this.props.children;

    const stale = isStaleChunkError(this.state.error);
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6 text-on-background">
        <div role="alert" className="w-full max-w-xl">
          <Eyebrow>{stale ? 'Ný útgáfa' : 'Villa'}</Eyebrow>
          <div className="mt-3">
            <EditorialH1>
              {stale ? 'Birtingur var uppfærður' : 'Eitthvað fór úrskeiðis'}
            </EditorialH1>
          </div>
          <p className="mt-4 max-w-[52ch] text-[15px] leading-normal text-slate-500">
            {stale
              ? 'Síðan sem þú varst með opna er úr eldri útgáfu. Endurhlaðdu til að sækja þá nýju.'
              : 'Síðan náði ekki að birtast. Gögnin þín eru óbreytt. Prófaðu aftur, og ef þetta endurtekur sig skaltu endurhlaða síðuna.'}
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            {!stale && (
              <Button type="button" onClick={() => this.setState({ error: null, hasError: false })}>
                Reyna aftur
              </Button>
            )}
            <Button
              type="button"
              variant={stale ? 'primary' : 'secondary'}
              onClick={() => window.location.reload()}
            >
              Endurhlaða síðu
            </Button>
            <a
              href="/"
              className="inline-flex items-center px-5 py-3 text-sm font-semibold text-slate-600 no-underline hover:text-slate-900"
            >
              Fara á forsíðu
            </a>
          </div>
        </div>
      </main>
    );
  }
}
