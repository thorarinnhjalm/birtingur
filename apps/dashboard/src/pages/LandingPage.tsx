import { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import PublicHeader from '@/components/layout/PublicHeader';
import PublicFooter from '@/components/layout/PublicFooter';
import { updateSEO } from '@/lib/seo';
import { Button } from '@/components/ui/Button';
import {
  AD_CATEGORIES,
  FLAT_CPM_ISK,
  MIN_PAYOUT_ISK,
  formatNumberIs,
  grossIskForImpressions,
  publisherNetIsk,
} from '@ada/shared';

type TabType = 'home' | 'advertisers' | 'publishers' | 'faq' | 'terms';
type CalcRole = 'advertiser' | 'publisher';

function fmtNum(n: number): string {
  return formatNumberIs(Math.round(n));
}

const PRINCIPLES = [
  {
    title: 'Fast verð í öllum efnisflokkum',
    desc: `${fmtNum(FLAT_CPM_ISK)} kr. fyrir hverjar 1.000 sýnilegar birtingar. Engin uppboð, ekkert flækjustig og sama verð óháð flokki.`,
  },
  {
    title: 'Flokkakaup í stað stakra vefja',
    desc: 'Auglýsendur velja efnisflokk og fjárhagsáætlun. Kerfið dreifir birtingum yfir íslenska vefi í þeim flokki.',
  },
  {
    title: 'Sýnileikatengdar birtingar',
    desc: 'Birting telst aðeins þegar auglýsingin hefur verið sýnileg lesanda samkvæmt IAB-viðmiðum. Tölfræði uppfærist á klukkustundar fresti.',
  },
  {
    title: 'Engar kökur við birtingu',
    desc: 'Engar þriðja-aðila kökur og birtingarþjónustan setur engar kökur yfirhöfuð. Tíðnistýring í vafrakóða krefst samþykkis.',
  },
  {
    title: '80/20 tekjuskipting',
    desc: `Útgefendur halda 80% af nettó tekjum með mánaðarlegri útborgun frá ${fmtNum(MIN_PAYOUT_ISK)} kr. lágmarki.`,
  },
  {
    title: 'Fjárhagsáætlun sem heldur',
    desc: 'Herferðir stöðvast sjálfkrafa þegar fjárhæð er náð, með 24% VSK sundurliðuðum og Teya-greiðslum.',
  },
];

const MCP_GUARDRAILS = [
  {
    title: 'API-lykill stofnaður af eiganda',
    desc: 'Sérhvert kall á mcp.birtingur.app krefst ak_ API-lykils sem eigandi býr til í stjórnborði. Engin sjálfvirk skráning án aðkomu manns.',
  },
  {
    title: 'Valfrjáls kaupheimild og mánaðarþak',
    desc: 'Kaup í gegnum API-lykil eru slökkt sjálfgefið og virða alltaf fast mánaðarlegt hámark þegar þau eru virkjuð.',
  },
  {
    title: 'Samþykki eiganda yfir mörkum',
    desc: 'Herferðir yfir sjálfvirku samþykkismörkunum bíða samþykkis eiganda í stjórnborði. Innborgun á veski og endurgreiðslur eru eingöngu í stjórnborði.',
  },
];

export default function LandingPage() {
  const [searchParams] = useSearchParams();
  const [currentTab, setCurrentTab] = useState<TabType>('home');
  const [calcRole, setCalcRole] = useState<CalcRole>('advertiser');
  const [selectedCategory, setSelectedCategory] = useState<string>(
    AD_CATEGORIES[0]?.slug ?? 'matur',
  );
  const [budgetIsk, setBudgetIsk] = useState<number>(50_000);
  const [monthlyImpressions, setMonthlyImpressions] = useState<number>(50_000);

  const navigate = useNavigate();

  useEffect(() => {
    const tabParam = searchParams.get('tab') as TabType;
    if (tabParam === 'advertisers') {
      navigate('/auglysendur', { replace: true });
    } else if (tabParam === 'publishers') {
      navigate('/midlar', { replace: true });
    } else if (tabParam === 'faq') {
      navigate('/faq', { replace: true });
    } else if (tabParam === 'terms') {
      navigate('/skilmalar', { replace: true });
    } else {
      setCurrentTab('home');
    }
  }, [searchParams, navigate]);

  useEffect(() => {
    const titleText = `Birtingaþjónusta á netinu, fast ${fmtNum(FLAT_CPM_ISK)} kr. CPM verð | Birtingur`;
    const descriptionText = `Kökulaus birtingaþjónusta fyrir íslenskar vefauglýsingar: fast ${fmtNum(FLAT_CPM_ISK)} kr. CPM, 80% til útgefenda og engin uppboð. Skráðu þig á biðlista.`;

    updateSEO(titleText, descriptionText, '');

    return () => {
      document.title = 'Birtingur';
    };
  }, []);

  const changeTab = (tab: TabType) => {
    if (tab === 'advertisers') {
      navigate('/auglysendur');
      return;
    }
    if (tab === 'publishers') {
      navigate('/midlar');
      return;
    }
    if (tab === 'faq') {
      navigate('/faq');
      return;
    }
    if (tab === 'terms') {
      navigate('/skilmalar');
      return;
    }
    navigate('/');
    setCurrentTab('home');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openWaitlist = () => {
    const event = new window.CustomEvent('open-public-support', {
      detail: {
        subject: 'Biðlisti: Vil kaupa auglýsingar',
        body: 'Góðan daginn. Ég hef áhuga á að auglýsa í Birtingi þegar opnað verður fyrir skráningu nýrra auglýsenda. Vinsamlegast látið mig vita.',
      },
    });
    window.dispatchEvent(event);
  };

  const activeCategory =
    AD_CATEGORIES.find((c) => c.slug === selectedCategory) ?? AD_CATEGORIES[0]!;

  // Advertiser calculator (derived directly from FLAT_CPM_ISK and publisherNetIsk)
  const estimatedImpressions = Math.floor((budgetIsk / FLAT_CPM_ISK) * 1000);
  const advertiserToPublishers = publisherNetIsk(budgetIsk);
  const advertiserPlatformFee = budgetIsk - advertiserToPublishers;

  // Publisher calculator (single source of truth via @ada/shared)
  const publisherGrossIsk = grossIskForImpressions(monthlyImpressions);
  const publisherMonthlyNetIsk = publisherNetIsk(publisherGrossIsk);

  return (
    <div className="flex min-h-screen flex-col bg-white font-sans text-slate-900 antialiased selection:bg-primary selection:text-white">
      {/* Real business state banner: advertiser registration is currently waitlist-only */}
      <div className="flex flex-wrap items-center justify-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-center text-sm text-slate-600">
        <span>
          Birtingur er í uppbyggingu. Við erum að skrá nýja íslenska vefi en skráning auglýsenda
          opnar fljótlega.{' '}
          <button
            id="banner-waitlist-btn"
            type="button"
            onClick={openWaitlist}
            className="inline cursor-pointer border-none bg-transparent p-0 font-semibold text-primary underline hover:text-slate-900"
          >
            Skrá á biðlista auglýsenda
          </button>
        </span>
      </div>

      <PublicHeader onTabChange={changeTab} currentTab={currentTab} />

      <main className="grow">
        {/* ============ HERO + INTERACTIVE CALCULATOR ============ */}
        <section
          aria-labelledby="landing-hero-heading"
          className="border-b border-slate-200 bg-white"
          style={{
            paddingTop: 'clamp(56px, 8vw, 96px)',
            paddingBottom: 'clamp(56px, 8vw, 96px)',
          }}
        >
          <div className="mx-auto max-w-[1120px] px-6 sm:px-10">
            <div className="max-w-3xl">
              <h1
                id="landing-hero-heading"
                className="m-0 font-extrabold text-slate-900"
                style={{
                  fontSize: 'clamp(40px, 6.5vw, 76px)',
                  letterSpacing: '-0.035em',
                  lineHeight: 0.98,
                  textWrap: 'balance',
                }}
              >
                Auglýstu eftir áhuga, ekki eftir vefjum
              </h1>
              <p className="mt-6 max-w-[54ch] text-base leading-relaxed text-slate-600 sm:text-lg">
                Fast {fmtNum(FLAT_CPM_ISK)} kr. CPM í öllum efnisflokkum. Auglýsendur velja flokk og
                fjárhagsáætlun, útgefendur halda 80% af nettó tekjum og birting setur engar kökur.
              </p>
              <div className="mt-8 flex flex-wrap items-center gap-3.5">
                <Button id="hero-cta-advertiser" onClick={() => changeTab('advertisers')}>
                  Stofna herferð
                </Button>
                <Button
                  id="hero-cta-publisher"
                  variant="secondary"
                  onClick={() => changeTab('publishers')}
                >
                  Skrá vef
                </Button>
              </div>
            </div>

            {/* Interactive 550 kr. CPM & 80/20 Workbench */}
            <div
              id="landing-calculator"
              className="mt-14 rounded-2xl border border-slate-200 bg-surface-container-low/60 p-6 sm:p-8"
            >
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5">
                <h2 className="m-0 text-lg font-bold tracking-tight text-slate-900">
                  Reiknaðu birtingar og tekjuskiptingu
                </h2>
                <div
                  role="group"
                  aria-label="Veldu hlutverk í reiknivél"
                  className="inline-grid grid-cols-2 rounded-full border border-slate-200 bg-white p-1"
                >
                  <button
                    id="calc-role-advertiser"
                    type="button"
                    aria-pressed={calcRole === 'advertiser'}
                    onClick={() => setCalcRole('advertiser')}
                    className={`cursor-pointer rounded-full px-4 py-1.5 text-sm font-semibold transition-colors ${
                      calcRole === 'advertiser'
                        ? 'bg-primary text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Auglýsendur
                  </button>
                  <button
                    id="calc-role-publisher"
                    type="button"
                    aria-pressed={calcRole === 'publisher'}
                    onClick={() => setCalcRole('publisher')}
                    className={`cursor-pointer rounded-full px-4 py-1.5 text-sm font-semibold transition-colors ${
                      calcRole === 'publisher'
                        ? 'bg-primary text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Útgefendur
                  </button>
                </div>
              </div>

              {calcRole === 'advertiser' ? (
                <div className="mt-7 grid grid-cols-1 gap-8 md:grid-cols-2 md:items-center">
                  <div>
                    <label
                      htmlFor="calc-category-select"
                      className="flex items-baseline justify-between text-sm font-medium text-slate-600"
                    >
                      <span>Efnisflokkur</span>
                      <span className="font-semibold text-slate-900">{activeCategory.label}</span>
                    </label>
                    <select
                      id="calc-category-select"
                      value={selectedCategory}
                      onChange={(e) => setSelectedCategory(e.target.value)}
                      className="mt-2 mb-6 w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-primary focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
                    >
                      {AD_CATEGORIES.map((cat) => (
                        <option key={cat.slug} value={cat.slug}>
                          {cat.label}
                        </option>
                      ))}
                    </select>

                    <label
                      htmlFor="calc-budget-slider"
                      className="flex items-baseline justify-between text-sm font-medium text-slate-600"
                    >
                      <span>Fjárhagsáætlun herferðar</span>
                      <span className="font-bold text-primary tabular-nums">
                        {fmtNum(budgetIsk)} kr.
                      </span>
                    </label>
                    <input
                      id="calc-budget-slider"
                      type="range"
                      min={10_000}
                      max={250_000}
                      step={5_000}
                      value={budgetIsk}
                      onChange={(e) => setBudgetIsk(Number(e.target.value))}
                      className="mt-3 w-full cursor-pointer accent-primary"
                    />
                    <div className="mt-1 flex justify-between text-xs text-slate-500 tabular-nums">
                      <span>10.000 kr.</span>
                      <span>250.000 kr.</span>
                    </div>
                  </div>

                  <div className="border-t border-slate-200 pt-6 md:border-t-0 md:border-l md:pt-0 md:pl-8">
                    <div className="text-4xl font-extrabold tracking-tight text-slate-900 tabular-nums sm:text-5xl">
                      {fmtNum(estimatedImpressions)}
                    </div>
                    <p className="mt-2 text-sm text-slate-600">
                      Sýnilegar IAB-birtingar í flokknum{' '}
                      <strong className="text-slate-900">{activeCategory.label}</strong> á föstu{' '}
                      {fmtNum(FLAT_CPM_ISK)} kr. CPM. Tölur uppfærast á klukkustundar fresti.
                    </p>

                    <div className="mt-6">
                      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
                        <div className="w-4/5 bg-primary" />
                        <div className="w-1/5 bg-slate-400" />
                      </div>
                      <div className="mt-2.5 flex flex-wrap justify-between gap-2 text-xs text-slate-600 tabular-nums">
                        <span>
                          Til íslenskra vefa (80%):{' '}
                          <strong className="text-slate-900">
                            {fmtNum(advertiserToPublishers)} kr.
                          </strong>
                        </span>
                        <span>
                          Rekstur kerfis (20%):{' '}
                          <strong className="text-slate-900">
                            {fmtNum(advertiserPlatformFee)} kr.
                          </strong>
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="mt-7 grid grid-cols-1 gap-8 md:grid-cols-2 md:items-center">
                  <div>
                    <label
                      htmlFor="calc-publisher-slider"
                      className="flex items-baseline justify-between text-sm font-medium text-slate-600"
                    >
                      <span>Áætlaðar sýnilegar birtingar á mánuði</span>
                      <span className="font-bold text-primary tabular-nums">
                        {fmtNum(monthlyImpressions)}
                      </span>
                    </label>
                    <input
                      id="calc-publisher-slider"
                      type="range"
                      min={10_000}
                      max={500_000}
                      step={10_000}
                      value={monthlyImpressions}
                      onChange={(e) => setMonthlyImpressions(Number(e.target.value))}
                      className="mt-3 w-full cursor-pointer accent-primary"
                    />
                    <div className="mt-1 flex justify-between text-xs text-slate-500 tabular-nums">
                      <span>10.000</span>
                      <span>500.000</span>
                    </div>
                  </div>

                  <div className="border-t border-slate-200 pt-6 md:border-t-0 md:border-l md:pt-0 md:pl-8">
                    <div className="text-4xl font-extrabold tracking-tight text-slate-900 tabular-nums sm:text-5xl">
                      {fmtNum(publisherMonthlyNetIsk)} kr.
                    </div>
                    <p className="mt-2 text-sm text-slate-600 tabular-nums">
                      80% nettó hlutur af {fmtNum(publisherGrossIsk)} kr. brúttó á mánuði.{' '}
                      {publisherMonthlyNetIsk >= MIN_PAYOUT_ISK
                        ? `Yfir ${fmtNum(MIN_PAYOUT_ISK)} kr. mánaðarlegu útborgunarlágmarki.`
                        : `Safnast áfram þar til ${fmtNum(MIN_PAYOUT_ISK)} kr. útborgunarlágmarki er náð.`}
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* ============ CORE PRINCIPLES (1px hairline architectural grid) ============ */}
        <section
          aria-labelledby="principles-heading"
          className="bg-white"
          style={{
            paddingTop: 'clamp(64px, 9vw, 112px)',
            paddingBottom: 'clamp(64px, 9vw, 112px)',
          }}
        >
          <div className="mx-auto max-w-[1120px] px-6 sm:px-10">
            <h2
              id="principles-heading"
              className="m-0 max-w-[20ch] font-extrabold text-slate-900"
              style={{
                fontSize: 'clamp(28px, 3.8vw, 44px)',
                letterSpacing: '-0.025em',
                lineHeight: 1.06,
              }}
            >
              Einfalt kerfi fyrir íslenska vefi og auglýsendur
            </h2>
            <p className="mt-4 max-w-[60ch] text-base leading-relaxed text-slate-600">
              Birtingur tengir saman íslenska sérhæfða vefi og auglýsendur án þriðja-aðila rakningar
              og án ógegnsærra uppboða.
            </p>

            <div className="mt-12 grid grid-cols-1 gap-x-12 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
              {PRINCIPLES.map((item) => (
                <div key={item.title} className="border-t border-slate-200 pt-6">
                  <h3 className="m-0 text-lg font-bold tracking-tight text-slate-900">
                    {item.title}
                  </h3>
                  <p className="mt-2.5 text-sm leading-relaxed text-slate-600">{item.desc}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ============ FULL-BLEED NAVY ECONOMICS BAND ============ */}
        <section
          aria-labelledby="pricing-band-heading"
          className="bg-primary text-white"
          style={{
            paddingTop: 'clamp(64px, 9vw, 108px)',
            paddingBottom: 'clamp(64px, 9vw, 108px)',
          }}
        >
          <div className="mx-auto max-w-[1120px] px-6 sm:px-10">
            <h2
              id="pricing-band-heading"
              className="m-0 max-w-[20ch] font-extrabold text-white"
              style={{
                fontSize: 'clamp(28px, 3.8vw, 44px)',
                letterSpacing: '-0.025em',
                lineHeight: 1.06,
              }}
            >
              Eitt fast verð. Gagnsæjar tölur.
            </h2>

            <div className="mt-12 grid grid-cols-2 gap-8 border-t border-white/20 pt-10 md:grid-cols-4">
              <div>
                <div className="text-sm text-white/75">Fast verð í öllum flokkum</div>
                <div className="mt-2 text-3xl font-extrabold tracking-tight text-white tabular-nums">
                  {fmtNum(FLAT_CPM_ISK)} kr. CPM
                </div>
              </div>
              <div>
                <div className="text-sm text-white/75">Hlutur útgefenda</div>
                <div className="mt-2 text-3xl font-extrabold tracking-tight text-white tabular-nums">
                  80% nettó
                </div>
              </div>
              <div>
                <div className="text-sm text-white/75">Virkir efnisflokkar</div>
                <div className="mt-2 text-3xl font-extrabold tracking-tight text-white tabular-nums">
                  {AD_CATEGORIES.length}
                </div>
              </div>
              <div>
                <div className="text-sm text-white/75">Útgreiðslulágmark</div>
                <div className="mt-2 text-3xl font-extrabold tracking-tight text-white tabular-nums">
                  {fmtNum(MIN_PAYOUT_ISK)} kr.
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* ============ MCP & AGENT GUARDRAILS BAND ============ */}
        <section
          aria-labelledby="mcp-heading"
          className="bg-surface-container-low/60"
          style={{
            paddingTop: 'clamp(64px, 9vw, 108px)',
            paddingBottom: 'clamp(64px, 9vw, 108px)',
          }}
        >
          <div className="mx-auto max-w-[1120px] px-6 sm:px-10">
            <div className="grid grid-cols-1 gap-12 lg:grid-cols-12 lg:items-start">
              <div className="lg:col-span-5">
                <h2
                  id="mcp-heading"
                  className="m-0 font-extrabold text-slate-900"
                  style={{
                    fontSize: 'clamp(26px, 3.4vw, 38px)',
                    letterSpacing: '-0.025em',
                    lineHeight: 1.08,
                  }}
                >
                  Stýrt aðgengi fyrir gervigreindar-agenta
                </h2>
                <p className="mt-4 text-base leading-relaxed text-slate-600">
                  Birtingur rekur MCP-þjón á{' '}
                  <strong className="font-semibold text-slate-900">mcp.birtingur.app</strong> með
                  verkfærum fyrir bæði útgefendur og auglýsendur, með skýrum peningagirðingum.
                </p>
                <div className="mt-7 flex flex-wrap gap-3">
                  <Button id="bottom-cta-advertiser" onClick={() => changeTab('advertisers')}>
                    Fyrir auglýsendur
                  </Button>
                  <Button
                    id="bottom-cta-publisher"
                    variant="secondary"
                    onClick={() => changeTab('publishers')}
                  >
                    Fyrir útgefendur
                  </Button>
                </div>
              </div>

              <ul className="m-0 list-none border-t border-slate-200 p-0 lg:col-span-7">
                {MCP_GUARDRAILS.map((item) => (
                  <li key={item.title} className="border-b border-slate-200 py-5">
                    <h3 className="m-0 text-base font-bold text-slate-900">{item.title}</h3>
                    <p className="mt-1.5 mb-0 text-sm leading-relaxed text-slate-600">
                      {item.desc}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>
      </main>

      <PublicFooter onTabChange={changeTab} />
    </div>
  );
}
