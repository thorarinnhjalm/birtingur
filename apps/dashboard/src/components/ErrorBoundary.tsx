import { Component, type ErrorInfo, type ReactNode } from 'react';
import { EditorialH1 } from '@/components/ui/editorial';
import { Button } from '@/components/ui/Button';

/**
 * A lazy-loaded page chunk that no longer exists on the server (the user had
 * the tab open across a deploy) fails like this. Retrying the render cannot
 * fix it; only a reload fetches the new index.html.
 */
function isStaleChunkError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported|Loading chunk|Unable to preload CSS/i.test(
    message,
  );
}

interface Props {
  children: ReactNode;
  /** When this value changes (e.g. the route), a shown error is cleared. */
  resetKey?: string;
  /** Fill the surrounding area instead of the whole screen (inside the app shell). */
  inline?: boolean;
}

interface State {
  error: unknown;
  hasError: boolean;
  /** The resetKey that was current when the error happened. */
  errorKey: string | undefined | typeof NOT_RECORDED;
}

const NOT_RECORDED = Symbol('not-recorded');
const NO_ERROR: State = { error: null, hasError: false, errorKey: NOT_RECORDED };

/**
 * Without this, any error thrown while rendering unmounts the whole React
 * tree and the user is left with a blank white page and no way forward.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = NO_ERROR;

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error, hasError: true, errorKey: NOT_RECORDED };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (!state.hasError) return null;
    // First render after the error: remember where it happened.
    if (state.errorKey === NOT_RECORDED) return { errorKey: props.resetKey };
    // The user moved on: clear it, once.
    if (state.errorKey !== props.resetKey) return NO_ERROR;
    return null;
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  override render() {
    if (!this.state.hasError) return this.props.children;

    const stale = isStaleChunkError(this.state.error);
    return (
      <div
        className={
          this.props.inline
            ? 'flex min-h-[50vh] items-center justify-center py-10'
            : 'flex min-h-screen items-center justify-center bg-background p-6 text-on-background'
        }
      >
        <div className="w-full max-w-xl">
          <div role="alert">
            <EditorialH1>
              {stale ? 'Birtingur var uppfærður' : 'Eitthvað fór úrskeiðis'}
            </EditorialH1>
            <p className="mt-4 max-w-[52ch] text-[15px] leading-normal text-slate-500">
              {stale
                ? 'Síðan sem þú varst með opna er úr eldri útgáfu. Endurhladdu síðuna til að sækja þá nýju.'
                : 'Síðan náði ekki að birtast. Prófaðu aftur, og ef þetta endurtekur sig skaltu endurhlaða síðuna.'}
            </p>
          </div>
          <div className="mt-8 flex flex-wrap gap-3">
            {!stale && (
              <Button type="button" onClick={() => this.setState(NO_ERROR)}>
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
            {!this.props.inline && (
              <a
                href="/"
                className="inline-flex items-center px-5 py-3 text-sm font-semibold text-slate-600 no-underline hover:text-slate-900"
              >
                Fara á forsíðu
              </a>
            )}
          </div>
        </div>
      </div>
    );
  }
}
