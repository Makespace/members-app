/**
 * @jest-environment jsdom
 */
import * as O from 'fp-ts/Option';
import {UUID} from 'io-ts-types';
import {
  PurchaseRequestFormViewModel,
  renderSubmitForm,
} from '../../../src/commands/purchase-request/render-submit-form';
import {classifyPurchase} from '../../../src/purchasing/classify-purchase';

const renderToDom = (body: string) => {
  const dom = document.createElement('body');
  dom.innerHTML = body;
  return dom;
};

const text = (page: HTMLElement) => page.textContent.replace(/\s+/g, ' ');

const hidden = (page: HTMLElement) =>
  Object.fromEntries(
    [...page.querySelectorAll<HTMLInputElement>('form input[type="hidden"]')].map(
      input => [input.name, input.value]
    )
  );

const requestId = '33333333-3333-4333-8333-333333333333' as UUID;

const woodShop = {
  id: '11111111-1111-4111-8111-111111111111' as UUID,
  name: 'Wood Shop',
  areaIds: ['44444444-4444-4444-8444-444444444444' as UUID],
  areaNames: ['Wood Shop'],
  purchaserMemberNumbers: [],
  yearlyBudgetPence: 100_000,
  smallPurchaseAmountPence: 100_000,
  spentThisYearPence: 42_000,
  remainingPence: 58_000,
};

const purchases = [
  {
    shop: 'jewson.co.uk',
    items: [
      {
        url: 'https://www.jewson.co.uk/p/plywood-PEGF8418',
        sku: 'PEGF8418',
        quantity: 1,
        costPence: 5_000,
        notes: null,
      },
      {
        url: null,
        sku: 'PBJT4750',
        quantity: 4,
        costPence: 10_000,
        notes: '4.8m',
      },
    ],
    deliveryPence: 10_000,
  },
];

const onPage = (
  step: number,
  overrides: Partial<PurchaseRequestFormViewModel> = {}
): PurchaseRequestFormViewModel => ({
  requestId,
  budgetYear: 2026,
  purchasingAreas: [woodShop],
  step,
  answers: {
    purchasingAreaId: woodShop.id,
    summary: 'Saw blades',
    justification: 'Blunt',
    purchases: [
      {
        shop: 'jewson.co.uk',
        delivery: '100',
        items: [
          {
            url: 'https://www.jewson.co.uk/p/plywood-PEGF8418',
            sku: 'PEGF8418',
            quantity: '1',
            cost: '50',
            notes: '',
          },
          {url: '', sku: 'PBJT4750', quantity: '4', cost: '100', notes: '4.8m'},
        ],
      },
    ],
    purchaseType: 'improvements',
    isMemberPaidConsumable: 'false',
    affectsOtherAreas: 'false',
    affectedAreaIds: [],
    healthAndSafetyRisk: 'false',
    buyingDirectly: '',
    amount: '',
    outsideBudget: '',
    proposal: {need: '', options: [], preferred: '', risks: [], location: '', owner: '', training: ''},
  },
  problems: [],
  chosen: O.some(woodShop),
  buyerRole: 'neither',
  affectedAreaNames: [],
  areas: [
    {id: '66666666-6666-4666-8666-666666666666' as UUID, name: 'Metal Shop'},
    {id: '77777777-7777-4777-8777-777777777777' as UUID, name: 'Textiles'},
  ],
  result:
    step === 4
      ? O.some({
          purchases,
          totalPence: 25_000,
          affectedAreaNames: [],
          classification: classifyPurchase({
        affectedAreaNames: [],
        healthAndSafetyRisk: false,
            isMemberPaidConsumable: false,
            amountPence: 25_000,
            yearlyBudgetPence: woodShop.yearlyBudgetPence,
            smallPurchaseAmountPence: 100_000,
            spentThisYearPence: woodShop.spentThisYearPence,
          }),
        })
      : O.none,
  ...overrides,
});

const render = (viewModel: PurchaseRequestFormViewModel) =>
  renderToDom(renderSubmitForm(viewModel));

describe('purchase request form', () => {
  describe('page 1', () => {
    const page = render(onPage(2));

    it('asks for the area, summary and why, carrying the rest', () => {
      expect(text(page)).toContain('Page 2 of 4');
      expect(page.querySelector('#summary')).not.toBeNull();
      expect(page.querySelector('#justification')).not.toBeNull();
      expect(hidden(page)).toMatchObject({
        step: '3',
        id: requestId,
        'purchases[0][shop]': 'jewson.co.uk',
        'purchases[0][items][1][notes]': '4.8m',
        purchaseType: 'improvements',
      });
      expect(hidden(page)).not.toHaveProperty('summary');
    });

    it("doesn't ask whether members pay for it: the type of purchase says", () => {
      expect(page.textContent).not.toContain('SumUp');
    });

    it('asks whether it affects other areas, offering them, and about safety', () => {
      expect(page.querySelector('#affects-yes')).not.toBeNull();
      expect(
        [
          ...page.querySelectorAll<HTMLInputElement>(
            'input[name="affectedAreaIds"]'
          ),
        ].map(box => box.closest('label')!.textContent.trim())
      ).toStrictEqual(['Metal Shop', 'Textiles']);
      expect(text(page)).toContain(
        'Does it present a moderate to high health and safety risk that will need to be mitigated?'
      );
      expect(page.querySelector('#risk-no')).not.toBeNull();
    });

    it('moves on to the costs and budget, or back to the type of purchase', () => {
      expect(page.querySelector('form button')?.textContent).toContain(
        'Next: Costs and budget'
      );
      expect(
        new URLSearchParams(
          page.querySelector('.step-nav a')!.getAttribute('href')!.slice(1)
        ).get('step')
      ).toBe('1');
    });
  });

  describe('the area, once one is chosen', () => {
    const craft = {...woodShop, id: '22222222-2222-4222-8222-222222222222' as UUID, name: 'Craft & Art'};
    const areaNames = (root: Element | null) =>
      [...(root?.querySelectorAll('input[name="purchasingAreaId"]') ?? [])].map(
        input => input.closest('.fieldset-item')!.querySelector('span')?.textContent
      );

    it('shows just that one, the others folded away', () => {
      const page = render(onPage(2, {purchasingAreas: [woodShop, craft]}));
      const folded = page.querySelector('details.purchase-request__other-areas');

      expect(folded).not.toBeNull();
      expect(folded!.hasAttribute('open')).toBe(false);
      expect(areaNames(folded)).toStrictEqual(['Craft & Art']);
      expect(
        page.querySelector<HTMLInputElement>(
          'input[name="purchasingAreaId"]:checked'
        )?.value
      ).toBe(woodShop.id);
    });

    it('shows them all while none is chosen', () => {
      const page = render(
        onPage(2, {
          purchasingAreas: [woodShop, craft],
          answers: {...onPage(2).answers, purchasingAreaId: ''},
        })
      );
      expect(page.querySelector('details.purchase-request__other-areas')).toBeNull();
      expect(areaNames(page)).toHaveLength(2);
    });
  });

  describe('the type of purchase, first', () => {
    const page = render(onPage(1));
    const cards = () => [...page.querySelectorAll('.purchase-type-card')];

    it('offers maintenance, improvements and both kinds of consumable as cards', () => {
      expect(
        cards().map(card =>
          card.querySelector('strong')?.textContent?.replace(/\s+/g, ' ').trim()
        )
      ).toStrictEqual([
        '⚙️ Maintenance',
        '✨ Improvements',
        '🧵 Non-recoverable consumables',
        '🪙 Recoverable consumables',
      ]);
    });

    it('says only recoverable consumables stay out of the yearly budget', () => {
      expect(
        cards().map(card =>
          card.querySelector('.purchase-type-card__budget')?.textContent?.trim()
        )
      ).toStrictEqual([
        undefined,
        undefined,
        undefined,
        "Doesn't come out of the yearly budget",
      ]);
    });

    it('keeps the type already chosen', () => {
      expect(
        page.querySelector<HTMLInputElement>('input[name="purchaseType"]:checked')
          ?.value
      ).toBe('improvements');
    });

    it('moves on to the request itself, with no Back', () => {
      expect(page.querySelector('form button')?.textContent).toContain(
        'Next: About the request'
      );
      expect(page.querySelector('.step-nav a')).toBeNull();
    });
  });

  describe('page 2', () => {
    it('asks for the shop and each item from it', () => {
      const page = render(onPage(3));
      expect(text(page)).toContain('Page 3 of 4');
      const names = [...page.querySelectorAll('form [name]')].map(field =>
        field.getAttribute('name')
      );
      expect(names).toEqual(
        expect.arrayContaining([
          'purchases[0][shop]',
          'purchases[0][delivery]',
          'purchases[0][items][0][url]',
          'purchases[0][items][0][sku]',
          'purchases[0][items][0][quantity]',
          'purchases[0][items][0][cost]',
          'purchases[0][items][0][notes]',
        ])
      );
      expect(
        page.querySelector<HTMLInputElement>(
          '[name="purchases[0][items][1][notes]"]'
        )!.value
      ).toBe('4.8m');
    });

    it("shows the area's budget, with room for the result", () => {
      const page = render(onPage(3));
      expect(text(page)).toContain('Wood Shop yearly budget');
      expect(
        page.querySelector<HTMLElement>('[data-budget-verdict]')!.hidden
      ).toBe(true);
      expect(page.querySelectorAll('template[data-verdict-template]')).toHaveLength(5);
    });

    it('asks for detailed notes on each item', () => {
      const page = render(onPage(3));
      const notes = page.querySelector<HTMLTextAreaElement>(
        'textarea[name="purchases[0][items][1][notes]"]'
      )!;
      expect(notes.value.trim()).toBe('4.8m');
      const label = page.querySelector(`label[for="${notes.id}"]`)!;
      expect(label.textContent.replace(/\s+/g, ' ')).toContain(
        'Notes (important)'
      );
      expect(
        page.querySelector(`#${notes.getAttribute('aria-describedby')}`)!
          .textContent.replace(/\s+/g, ' ')
      ).toContain(
        'Please explain in all possible detail what the item is - lengths, widths, weight, connections'
      );
    });

    it("makes clear an item's cost is its total, including VAT", () => {
      const page = render(onPage(3));
      const cost = page.querySelector<HTMLInputElement>(
        '[name="purchases[0][items][0][cost]"]'
      )!;
      expect(
        page.querySelector(`label[for="${cost.id}"]`)!.textContent.trim()
      ).toBe('Total cost (inc. VAT)');
      expect(
        page
          .querySelector(`#${cost.getAttribute('aria-describedby')}`)!
          .textContent.replace(/\s+/g, ' ')
          .trim()
      ).toBe(
        'The total for the whole quantity, including VAT and after any discount - not the price of one.'
      );
    });

    it('needs the first shop, quantity and cost', () => {
      const page = render(onPage(3));
      const required = (name: string) =>
        page.querySelector<HTMLInputElement>(`[name="${name}"]`)!.required;
      expect(required('purchases[0][shop]')).toBe(true);
      expect(required('purchases[0][items][0][quantity]')).toBe(true);
      expect(required('purchases[0][items][0][cost]')).toBe(true);
      expect(required('purchases[0][items][0][sku]')).toBe(false);
    });

    it('offers blank shops and items without JavaScript', () => {
      const page = render(
        onPage(3, {answers: {...onPage(3).answers, purchases: []}})
      );
      const shops = page.querySelectorAll('[data-shop-entry]');
      expect(shops).toHaveLength(2);
      expect(shops[0].querySelectorAll('[data-item-entry]')).toHaveLength(3);
    });

    it('carries page 1, and goes back to it with everything', () => {
      const page = render(onPage(3));
      expect(hidden(page)).toStrictEqual({
        step: '4',
        id: requestId,
        purchasingAreaId: woodShop.id,
        summary: 'Saw blades',
        justification: 'Blunt',
        purchaseType: 'improvements',
        affectsOtherAreas: 'false',
        healthAndSafetyRisk: 'false',
      });
      const back = page.querySelector('.step-nav a')!.getAttribute('href')!;
      const query = new URLSearchParams(back.slice(1));
      expect(query.get('step')).toBe('2');
      expect(query.get('purchases[0][items][0][sku]')).toBe('PEGF8418');
    });
  });

  describe('page 3', () => {
    const page = render(onPage(4));

    it('sums up the request, with the budget it comes out of', () => {
      expect(text(page)).toContain('Page 4 of 4');
      const summary = Object.fromEntries(
        [...page.querySelectorAll('.purchase-summary dt')].map(dt => [
          dt.textContent.trim(),
          dt.nextElementSibling!.textContent.replace(/\s+/g, ' ').trim(),
        ])
      );
      expect(summary).toStrictEqual({
        Area: 'Wood Shop',
        // Editable here, below.
        Summary: '',
        "Why it's needed": 'Blunt',
        Total: '£250',
        'Other areas': 'None',
        'Health and safety': 'No moderate or high risk',
        Budget: 'Yearly budget',
        Why: 'This comes out of the yearly budget, leaving £330.00 of £1,000.00 for the rest of the year.',
      });
      expect(text(page)).not.toContain('Wood Shop yearly budget');
    });

    it('names the other areas and the safety risk when there are some', () => {
      const page = render(
        onPage(4, {
          answers: {
            ...onPage(4).answers,
            affectsOtherAreas: 'true',
            affectedAreaIds: ['66666666-6666-4666-8666-666666666666'],
            healthAndSafetyRisk: 'true',
          },
          result: O.some({
            purchases,
            totalPence: 25_000,
            affectedAreaNames: ['Metal Shop'],
            classification: classifyPurchase({
              affectedAreaNames: ['Metal Shop'],
              healthAndSafetyRisk: true,
              isMemberPaidConsumable: false,
              amountPence: 25_000,
              yearlyBudgetPence: woodShop.yearlyBudgetPence,
              smallPurchaseAmountPence: 100_000,
              spentThisYearPence: woodShop.spentThisYearPence,
            }),
          }),
        })
      );
      expect(text(page)).toContain('Other areas Metal Shop');
      expect(text(page)).toContain(
        'Health and safety Moderate to high risk; needs a risk assessment'
      );
      expect(text(page)).toContain('Proposal needed');
    });

    it('lists each shop and its items with the total', () => {
      const rows = [...page.querySelectorAll('.purchase-breakdown tbody tr')];
      expect(
        rows.map(row => row.textContent.replace(/\s+/g, ' ').trim())
      ).toStrictEqual([
        'jewson.co.uk',
        'jewson.co.uk PEGF8418 1 £50.00',
        'PBJT4750 4.8m 4 £100.00',
        'Delivery £100.00',
        'jewson.co.uk total £250.00',
      ]);
      expect(
        page.querySelector('.purchase-breakdown a')?.getAttribute('href')
      ).toBe('https://www.jewson.co.uk/p/plywood-PEGF8418');
      expect(
        page.querySelector('.purchase-breakdown tfoot')?.textContent
      ).toContain('£250.00');
    });

    it('sends everything to the submit command', () => {
      const form = page.querySelector<HTMLFormElement>('form[method="post"]')!;
      expect(form.getAttribute('action')).toBe(
        `/purchase-requests/submit?next=${encodeURIComponent(
          `/purchase-requests/view/${requestId}?sent=1`
        )}`
      );
      // The summary and why can still be edited, so they're sent from their
      // own fields rather than hidden ones.
      const summary = page.querySelector<HTMLInputElement>('#summary')!;
      expect(summary.value).toBe('Saw blades');
      expect(summary.getAttribute('form')).toBe(form.id);
      expect(
        page.querySelector<HTMLTextAreaElement>('#justification')!.getAttribute('form')
      ).toBe(form.id);
      expect(hidden(page)).not.toHaveProperty('summary');
      expect(hidden(page)).toMatchObject({
        id: requestId,
        'purchases[0][delivery]': '100',
        'purchases[0][items][0][cost]': '50',
        'purchases[0][items][1][quantity]': '4',
        purchaseType: 'improvements',
        affectsOtherAreas: 'false',
        healthAndSafetyRisk: 'false',
      });
      expect(form.querySelector('button')?.textContent).toContain('Send request');
    });

    it('says when a proposal is needed', () => {
      const proposal = render(
        onPage(4, {
          result: O.some({
            purchases,
            totalPence: 60_000,
            affectedAreaNames: [],
            classification: classifyPurchase({
        affectedAreaNames: [],
        healthAndSafetyRisk: false,
              isMemberPaidConsumable: false,
              amountPence: 60_000,
              yearlyBudgetPence: woodShop.yearlyBudgetPence,
              smallPurchaseAmountPence: 100_000,
              spentThisYearPence: woodShop.spentThisYearPence,
            }),
          }),
        })
      );
      expect(text(proposal)).toContain('Proposal needed');
      expect(text(proposal)).toContain('over the yearly budget');
    });
  });

  describe('the proposal on page 3', () => {
    const needingProposal = (risky: boolean) =>
      render(
        onPage(4, {
          answers: {
            ...onPage(4).answers,
            healthAndSafetyRisk: risky ? 'true' : 'false',
          },
          result: O.some({
            purchases,
            totalPence: 25_000,
            affectedAreaNames: [],
            classification: classifyPurchase({
              affectedAreaNames: [],
              healthAndSafetyRisk: risky,
              isMemberPaidConsumable: false,
              amountPence: risky ? 25_000 : 120_000,
              yearlyBudgetPence: woodShop.yearlyBudgetPence,
              smallPurchaseAmountPence: 100_000,
              spentThisYearPence: woodShop.spentThisYearPence,
            }),
          }),
        })
      );
    const proposalNames = (page: HTMLElement) => [
      ...new Set(
        [...page.querySelectorAll('[data-proposal-form] [name]')].map(field =>
          field
            .getAttribute('name')!
            .replace(/\[\d+\]/g, '[]')
        )
      ),
    ];

    it('is not asked for when no proposal is needed', () => {
      expect(render(onPage(4)).querySelector('[data-proposal-form]')).toBeNull();
    });

    it('asks for the need, options, preferred option and what applies', () => {
      const page = needingProposal(false);
      expect(proposalNames(page)).toStrictEqual([
        'proposal[need]',
        'proposal[options][][description]',
        'proposal[options][][cost]',
        'proposal[options][][pros]',
        'proposal[options][][cons]',
        'proposal[preferred]',
        'proposal[location]',
        'proposal[owner]',
        'proposal[training]',
      ]);
      expect(
        page.querySelector<HTMLTextAreaElement>('[name="proposal[need]"]')!
          .value.trim()
      ).toBe('Blunt');
      expect(
        page.querySelector<HTMLTextAreaElement>('[name="proposal[need]"]')!
          .required
      ).toBe(true);
      expect(page.querySelector('[data-proposal-form]')?.closest('form')?.method).toBe('post');
    });

    it('offers options and a preferred one as optional, open without JavaScript', () => {
      const page = needingProposal(false);
      const options = page.querySelector<HTMLDetailsElement>(
        'details[data-proposal-section]'
      )!;
      expect(options.open).toBe(true);
      expect(options.querySelector('summary')!.textContent.replace(/\s+/g, ' ')).toContain(
        'Options (optional)'
      );
      expect(options.textContent.replace(/\s+/g, ' ')).toContain(
        "Your proposal is more likely to be accepted if you show that you've considered multiple options and settled on one for a particular reason."
      );
      expect(options.querySelector('[name="proposal[preferred]"]')).not.toBeNull();
      expect(
        [...options.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].some(
          field => field.required
        )
      ).toBe(false);
    });

    it('explains why to add options before the section is opened', () => {
      const summary = needingProposal(false).querySelector(
        'details[data-proposal-section] > summary'
      )!;
      const text = summary.textContent.replace(/\s+/g, ' ');
      expect(text).toContain(
        "Your proposal is more likely to be accepted if you show that you've considered multiple options and settled on one for a particular reason. Give each its pros, cons and cost - doing nothing can be one of them."
      );
      expect(text).toContain('Add options');
    });

    it('sets each part of the proposal apart in its own section', () => {
      const sections = needingProposal(true).querySelectorAll(
        '[data-proposal-form] .proposal-form__section'
      );
      expect(
        [...sections].map(section =>
          (section.querySelector('label, h3')!.textContent ?? '')
            .replace(/\s+/g, ' ')
            .trim()
        )
      ).toStrictEqual([
        'The need',
        'Options',
        'Risk assessment',
        'Where it goes (optional)',
        'Who owns it (optional)',
        'Training and servicing (optional)',
      ]);
    });

    it('asks for a risk assessment only when there is a safety risk', () => {
      const page = needingProposal(true);
      expect(proposalNames(page)).toEqual(
        expect.arrayContaining([
          'proposal[risks][][hazard]',
          'proposal[risks][][harm]',
          'proposal[risks][][severity]',
          'proposal[risks][][probability]',
          'proposal[risks][][actions]',
          'proposal[risks][][residualSeverity]',
          'proposal[risks][][residualProbability]',
        ])
      );
      const names = proposalNames(page);
      expect(
        [
          'proposal[risks][][harm]',
          'proposal[risks][][severity]',
          'proposal[risks][][probability]',
          'proposal[risks][][actions]',
          'proposal[risks][][residualSeverity]',
          'proposal[risks][][residualProbability]',
        ].map(name => names.indexOf(name))
      ).toStrictEqual([...Array(6).keys()].map(i => names.indexOf('proposal[risks][][harm]') + i));
      const severity = page.querySelector<HTMLSelectElement>(
        'select[name="proposal[risks][0][severity]"]'
      )!;
      expect(severity.required).toBe(true);
      expect([...severity.options].map(option => option.textContent.trim())).toStrictEqual([
        'Choose 1 to 5',
        '1 - Negligible',
        '2 - Minor',
        '3 - Moderate',
        '4 - Major',
        '5 - Severe',
      ]);
      expect(text(page)).toContain(
        "What's the scope of the risk? Is it just to the user, people in the surrounding area, equipment, infrastructure?"
      );
      expect(text(page)).toContain(
        'What will be done to reduce both the probability and severity'
      );
      expect(text(page)).toContain('Risk assessment');
      expect(text(needingProposal(false))).not.toContain('Risk assessment');
    });
  });

  it('says what still needs sorting out when sent back', () => {
    const page = render(
      onPage(3, {
        problems: ['jewson.co.uk, item 2: please say how much they cost in total.'],
      })
    );
    expect(page.querySelector('[role="alert"]')?.textContent).toContain(
      'jewson.co.uk, item 2: please say how much they cost in total.'
    );
  });

  it('ticks and links back to finished pages', () => {
    const steps = render(onPage(4)).querySelectorAll('.step-progress__step');
    expect(steps[0].querySelector('a')).not.toBeNull();
    expect(steps[3].getAttribute('aria-current')).toBe('step');
  });

  describe('the budget panel', () => {
    const panelFor = (spentThisYearPence: number) => {
      const area = {
        ...woodShop,
        spentThisYearPence,
        remainingPence: woodShop.yearlyBudgetPence - spentThisYearPence,
      };
      return render(
        onPage(3, {purchasingAreas: [area], chosen: O.some(area)})
      ).querySelector<HTMLElement>(`[data-budget-for="${area.id}"]`)!;
    };

    it("shows the area's budget, spend and what is left", () => {
      const values = [...panelFor(42_000).querySelectorAll('dd')].map(
        dd => dd.textContent
      );
      expect(values).toStrictEqual(['£1,000', '£420', '£580']);
    });

    it('leaves out the budget line while under or exactly on budget', () => {
      expect(panelFor(42_000).querySelector('.purchase-bar__limit')).toBeNull();
      expect(panelFor(100_000).querySelector('.purchase-bar__limit')).toBeNull();
    });

    it('marks where the budget ends once spending has gone past it', () => {
      const bar = panelFor(125_000).querySelector('[data-budget-bar]')!;
      const limit = bar.querySelector<HTMLElement>('.purchase-bar__limit');
      expect(limit!.style.left).toBe('calc(80% - 3px)');
      expect(bar.textContent?.replace(/\s+/g, ' ')).toContain('Yearly budget');
    });
  });

  it('points anyone with nothing to request for to trouble tickets', () => {
    const page = render(onPage(2, {purchasingAreas: []}));
    expect(page.querySelector('form')).toBeNull();
    expect(page.textContent).toContain('raise a trouble ticket');
  });
});
