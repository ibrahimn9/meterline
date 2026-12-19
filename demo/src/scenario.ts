/**
 * The synthetic workspace: "Halden AI", an invented speech and language API company, and its
 * invented customers. Nothing here is a real company or person (NFR-PRIV-03).
 */
export const WORKSPACE = {
  name: 'Halden AI',
  email: 'ops@halden.example',
  invoicePrefix: 'HALDEN',
} as const;

export const METRICS = [
  { code: 'llm_tokens', name: 'LLM tokens', aggregation: 'sum', property: 'tokens' },
  { code: 'api_requests', name: 'API requests', aggregation: 'count' },
  { code: 'audio_seconds', name: 'Audio transcribed (s)', aggregation: 'sum', property: 'seconds' },
  { code: 'active_seats', name: 'Active seats', aggregation: 'unique_count', property: 'user_id' },
  { code: 'storage_gb', name: 'Vector storage (GB, peak)', aggregation: 'max', property: 'gb' },
] as const;
export type MetricCode = (typeof METRICS)[number]['code'];

const tokenTiers = (first: string, second: string, third: string) => ({
  tiers: [
    { up_to: '10000000', unit_price: first },
    { up_to: '100000000', unit_price: second },
    { up_to: null, unit_price: third },
  ],
});

export const PLANS = [
  {
    code: 'starter',
    name: 'Starter',
    base_fee: '29.00',
    charges: [
      {
        metric_code: 'llm_tokens',
        model: 'per_unit',
        free_units: '1000000',
        config: { unit_price: '0.000008' },
      },
      { metric_code: 'api_requests', model: 'per_unit', config: { unit_price: '0.0004' } },
    ],
  },
  {
    code: 'growth',
    name: 'Growth',
    base_fee: '249.00',
    charges: [
      {
        metric_code: 'llm_tokens',
        model: 'graduated',
        free_units: '5000000',
        config: tokenTiers('0.000007', '0.0000055', '0.000004'),
      },
      {
        metric_code: 'api_requests',
        model: 'package',
        free_units: '10000',
        config: { package_size: '10000', package_price: '2.50' },
      },
      { metric_code: 'audio_seconds', model: 'per_unit', config: { unit_price: '0.0001' } },
      {
        metric_code: 'active_seats',
        model: 'per_unit',
        free_units: '5',
        config: { unit_price: '12.00' },
      },
    ],
  },
  {
    code: 'scale',
    name: 'Scale',
    base_fee: '990.00',
    charges: [
      {
        metric_code: 'llm_tokens',
        model: 'graduated',
        free_units: '20000000',
        config: tokenTiers('0.000006', '0.0000045', '0.000003'),
      },
      {
        metric_code: 'api_requests',
        model: 'package',
        free_units: '50000',
        config: { package_size: '10000', package_price: '2.00' },
      },
      { metric_code: 'audio_seconds', model: 'per_unit', config: { unit_price: '0.00008' } },
      {
        metric_code: 'active_seats',
        model: 'per_unit',
        free_units: '20',
        config: { unit_price: '9.00' },
      },
      {
        metric_code: 'storage_gb',
        model: 'volume',
        config: {
          tiers: [
            { up_to: '100', unit_price: '0.30' },
            { up_to: '500', unit_price: '0.24' },
            { up_to: null, unit_price: '0.18' },
          ],
        },
      },
    ],
  },
] as const;

/** How the simulated card answers: declines once then recovers, always declines, or no card. */
export type Card = 'ok' | 'recovers' | 'declined' | 'none';

export interface DemoCustomer {
  externalId: string;
  name: string;
  email: string;
  city: string;
  country: string;
  plan: 'starter' | 'growth' | 'scale';
  /** UTC midnight of the first day; its day of the month anchors the periods. */
  start: string;
  /** Token events on a first weekday; every other metric follows from it. */
  perDay: number;
  tokensPerEvent: number;
  /** Growth per month. */
  growth: number;
  seats: number;
  card: Card;
  /** Cents of prepaid credit granted on the start day. */
  credit?: number;
  /** Events that arrive after their period was invoiced (BR-53). */
  late?: boolean;
}

const customer = (
  externalId: string,
  name: string,
  place: [city: string, country: string],
  plan: DemoCustomer['plan'],
  start: string,
  [perDay, tokensPerEvent, growth, seats]: [number, number, number, number],
  extra: Partial<Pick<DemoCustomer, 'card' | 'credit' | 'late'>> = {},
): DemoCustomer => ({
  externalId,
  name,
  email: `billing@${externalId.replace(/^cus_/, '').replaceAll('_', '-')}.example`,
  city: place[0],
  country: place[1],
  plan,
  start,
  perDay,
  tokensPerEvent,
  growth,
  seats,
  card: 'ok',
  ...extra,
});

export const CUSTOMERS: readonly DemoCustomer[] = [
  customer(
    'cus_kestrel_notes',
    'Kestrel Notes',
    ['Lyon', 'FR'],
    'scale',
    '2026-09-03',
    [900, 7200, 0.14, 46],
    { late: true },
  ),
  customer(
    'cus_fjordline',
    'Fjordline Travel',
    ['Bergen', 'NO'],
    'scale',
    '2026-09-08',
    [760, 6400, 0.09, 38],
  ),
  customer(
    'cus_mercato_vivo',
    'Mercato Vivo',
    ['Bologna', 'IT'],
    'scale',
    '2026-09-15',
    [640, 6900, 0.11, 31],
    { credit: 150_000 },
  ),
  customer(
    'cus_lantern_legal',
    'Lantern Legal',
    ['Dublin', 'IE'],
    'growth',
    '2026-09-05',
    [310, 5200, 0.08, 14],
  ),
  customer(
    'cus_tidepool_labs',
    'Tidepool Labs',
    ['Porto', 'PT'],
    'growth',
    '2026-09-11',
    [280, 4700, 0.16, 11],
    { card: 'recovers' },
  ),
  customer(
    'cus_atelier_nord',
    'Atelier Nord',
    ['Copenhagen', 'DK'],
    'growth',
    '2026-09-17',
    [240, 4300, 0.05, 9],
  ),
  customer(
    'cus_quillwork',
    'Quillwork',
    ['Ghent', 'BE'],
    'growth',
    '2026-09-22',
    [330, 3900, 0.12, 12],
  ),
  customer(
    'cus_brightloom',
    'Brightloom Health',
    ['Utrecht', 'NL'],
    'growth',
    '2026-10-06',
    [290, 5600, 0.1, 16],
    { card: 'declined' },
  ),
  customer(
    'cus_pinegate_post',
    'Pinegate Post',
    ['Graz', 'AT'],
    'growth',
    '2026-10-13',
    [210, 4100, 0.07, 8],
  ),
  customer(
    'cus_sable_studio',
    'Sable Studio',
    ['Valencia', 'ES'],
    'starter',
    '2026-09-10',
    [70, 3100, 0.06, 4],
  ),
  customer(
    'cus_ostrava_dev',
    'Ostrava Dev Co',
    ['Ostrava', 'CZ'],
    'starter',
    '2026-09-18',
    [55, 2600, 0.1, 3],
  ),
  customer(
    'cus_petit_pois',
    'Petit Pois',
    ['Nantes', 'FR'],
    'starter',
    '2026-10-02',
    [48, 2900, 0.04, 2],
    { card: 'none' },
  ),
  customer(
    'cus_waveform_fm',
    'Waveform FM',
    ['Leipzig', 'DE'],
    'growth',
    '2026-10-16',
    [260, 3600, 0.15, 10],
  ),
  customer(
    'cus_harbor_desk',
    'Harbor Desk',
    ['Tallinn', 'EE'],
    'starter',
    '2026-11-12',
    [80, 3300, 0.08, 4],
  ),
];
