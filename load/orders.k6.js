// k6 load test (phase 10): a busy evening in one café.
//
//  - burst: 50 guests, each at their own table, send an order at the same moment;
//  - service: the same 50 guests keep ordering for a few minutes while
//    5 waiters work the board (poll, accept, move to delivered).
//
// All guests share ONE client address, as on a café's Wi-Fi: the API's
// default per-address limits are part of what is tested.
//
// Started by load/run.ts (fresh database, real API and worker). Environment:
//   API (http://localhost:3201/api/v1), ORIGIN, OWNER_EMAIL, WAITER_EMAIL,
//   PASSWORD (development seed only), GUESTS, SERVICE_DURATION.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const API = __ENV.API;
const ORIGIN = __ENV.ORIGIN;
const GUESTS = Number(__ENV.GUESTS || 50);
const SERVICE = __ENV.SERVICE_DURATION || '3m';
const JSON_HEADERS = { 'Content-Type': 'application/json', Origin: ORIGIN };

const orderCreate = new Trend('order_create_ms', true);
const ordersCreated = new Counter('orders_created');
const ordersRefusedBusy = new Counter('orders_refused_open_limit');
const transitionsDone = new Counter('transitions_done');
const transitionConflicts = new Counter('transition_conflicts');

export const options = {
  // A guest keeps their session cookie for the whole visit (k6 would clear it each iteration).
  noCookiesReset: true,
  scenarios: {
    // A production API is warm: two guests use it for a while first (their
    // requests are tagged `warmup` and not judged).
    warmup: {
      executor: 'constant-vus',
      vus: 2,
      duration: '20s',
      exec: 'warmup',
    },
    // Every guest sits down at the same moment and orders at once (the burst),
    // then keeps ordering every 1-2 minutes (the service).
    guests: {
      executor: 'constant-vus',
      vus: GUESTS,
      duration: SERVICE,
      exec: 'guest',
      startTime: '25s',
      gracefulStop: '5s',
    },
    waiters: {
      executor: 'constant-vus',
      vus: 5,
      duration: SERVICE,
      exec: 'waiter',
      startTime: '25s',
      gracefulStop: '5s',
    },
  },
  thresholds: {
    // Expected answers (a refused open-order limit, a lost race between waiters) are not failures.
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'order_create_ms{phase:service}': ['p(95)<500', 'p(99)<1000'],
    // 50 orders of one venue at the same instant are serialised by the venue's
    // order-number counter (gap-free numbers): the last one waits for the
    // others. Measured 1.3-1.6 s p95 on a 2-core machine running everything (A-154).
    'order_create_ms{phase:burst}': ['p(95)<2000'],
    'http_req_duration{name:board}': ['p(95)<300'],
    // Every menu load coincides with the burst (50 guests scan at once).
    'http_req_duration{name:menu}': ['p(95)<1000'],
    // One read of a version instead of a whole menu (A-184): a median of 14 ms, and
    // p95 271-307 ms because a guest's first revalidations fall in the burst.
    'http_req_duration{name:menu-revalidate}': ['p(95)<500'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

/** Logs the first few unexpected answers (status and error code only). */
let unexpected = 0;
function report(what, response) {
  if (unexpected >= 3) return;
  unexpected += 1;
  let code;
  try {
    code = response.json().error.code;
  } catch {
    code = '';
  }
  // k6 prints console output in its log: the only way to report from a VU.
  // eslint-disable-next-line no-console
  console.warn(`${what}: ${response.status} ${code}`);
}

function signIn(email) {
  const response = http.post(
    `${API}/auth/login`,
    JSON.stringify({ email, password: __ENV.PASSWORD }),
    { headers: JSON_HEADERS, tags: { name: 'login' } },
  );
  if (!check(response, { 'signed in': (r) => r.status === 200 })) report('login', response);
  return response.status === 200;
}

/** A random UUID (version 4) for the Idempotency-Key. */
function uuidv4() {
  const hex = [];
  for (let i = 0; i < 32; i += 1) hex.push(Math.floor(Math.random() * 16).toString(16));
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** One table (and its QR code) per guest, created by the owner. */
export function setup() {
  signIn(__ENV.OWNER_EMAIL);
  const me = http.get(`${API}/auth/me`).json();
  const venueId = me.memberships[0].venueId;
  const tokens = [];
  // One table per guest, and two for the warm-up.
  for (let i = 0; i < GUESTS + 2; i += 1) {
    const response = http.post(
      `${API}/venues/${venueId}/tables`,
      JSON.stringify({ number: `L${i + 1}` }),
      { headers: JSON_HEADERS, tags: { name: 'setup' } },
    );
    if (response.status !== 201) throw new Error(`table: ${response.status} ${response.body}`);
    tokens.push(response.json().qrCode.url.split('/t/')[1]);
  }
  return { venueId, tokens };
}

/**
 * Each guest VU sits at its table for the whole scenario (one scan). k6 may
 * reuse a VU across scenarios, so the seat is kept per scenario.
 */
const seats = {};
const menuTags = {};
function seat(data, tableIndex) {
  const scenario = exec.scenario.name;
  if (seats[scenario] !== undefined) return seats[scenario];
  const token = data.tokens[tableIndex];
  const session = http.post(`${API}/guest/sessions`, JSON.stringify({ token }), {
    headers: JSON_HEADERS,
    tags: { name: 'scan' },
  });
  if (!check(session, { seated: (r) => r.status === 201 || r.status === 200 })) {
    report('scan', session);
    return null;
  }
  const menu = http.get(`${API}/guest/menu`, { tags: { name: 'menu' } });
  if (!check(menu, { 'menu loaded': (r) => r.status === 200 })) {
    report('menu', menu);
    return null;
  }
  menuTags[scenario] = menu.headers.Etag;
  seats[scenario] = menu
    .json()
    .categories.flatMap((category) => category.products)
    .filter(
      (product) => product.available && product.modifierGroups.every((g) => g.minSelect === 0),
    );
  return seats[scenario];
}

function placeOrder(products, phase) {
  const product = products[Math.floor(Math.random() * products.length)];
  const quantity = 1 + Math.floor(Math.random() * 2);
  const response = http.post(
    `${API}/guest/orders`,
    JSON.stringify({
      items: [{ productId: product.id, quantity }],
      expectedTotal: product.priceGross * quantity,
    }),
    {
      headers: { ...JSON_HEADERS, 'Idempotency-Key': uuidv4() },
      tags: { name: phase === 'warmup' ? 'warmup' : 'order', phase },
      // 409 with the open-order limit is the API's spam protection working.
      responseCallback: http.expectedStatuses(201, 409),
    },
  );
  if (response.status === 201) {
    orderCreate.add(response.timings.duration, { phase });
    ordersCreated.add(1);
  } else if (response.status === 409) {
    ordersRefusedBusy.add(1);
  }
  if (
    !check(response, { 'order accepted or limited': (r) => r.status === 201 || r.status === 409 })
  ) {
    report('order', response);
  }
}

export function warmup(data) {
  const products = seat(data, GUESTS + (exec.vu.idInTest % 2));
  if (products === null) {
    sleep(5);
    return;
  }
  http.get(`${API}/guest/menu`, { tags: { name: 'warmup' } });
  placeOrder(products, 'warmup');
  http.get(`${API}/guest/orders`, { tags: { name: 'warmup' } });
  sleep(3);
}

export function guest(data) {
  // VU ids are shared by all scenarios; two guests may share a table, which is fine.
  const products = seat(data, (exec.vu.idInTest - 1) % GUESTS);
  if (products === null) {
    sleep(10); // never hammer: a failed scan waits
    return;
  }
  placeOrder(products, exec.vu.iterationInScenario === 0 ? 'burst' : 'service');
  // A guest watches their order, then orders again some time later: about one
  // order every 1-2 minutes, a busy evening.
  http.get(`${API}/guest/orders`, { tags: { name: 'guest-orders' } });
  // The guest moves between menu and basket: the browser asks every time, and
  // nothing changed, so each is one read of the menu's version (A-184).
  for (let i = 0; i < 3; i += 1) {
    const again = http.get(`${API}/guest/menu`, {
      headers: { 'If-None-Match': menuTags[exec.scenario.name] },
      tags: { name: 'menu-revalidate' },
      responseCallback: http.expectedStatuses(304),
    });
    check(again, { 'menu not changed': (r) => r.status === 304 });
  }
  sleep(60 + Math.random() * 60);
}

// The order flow: a waiter accepts an order, nothing further (A-182).
const NEXT = { PENDING: 'CONFIRMED' };
const waiterState = { signedIn: false };

export function waiterLoop(data) {
  if (!waiterState.signedIn) {
    waiterState.signedIn = signIn(__ENV.WAITER_EMAIL);
    if (!waiterState.signedIn) {
      sleep(10);
      return;
    }
  }
  const board = http.get(`${API}/venues/${data.venueId}/orders?board=true&limit=100`, {
    tags: { name: 'board' },
  });
  if (!check(board, { 'board loaded': (r) => r.status === 200 })) {
    report('board', board);
    sleep(2);
    return;
  }
  const orders = board.json().items;
  // Take a few at random (several waiters work the same board).
  for (const order of orders.sort(() => Math.random() - 0.5).slice(0, 5)) {
    const to = NEXT[order.status];
    if (to === undefined) continue;
    const response = http.post(
      `${API}/venues/${data.venueId}/orders/${order.id}/transitions`,
      JSON.stringify({ to }),
      {
        headers: { ...JSON_HEADERS, 'If-Match': `"${order.version}"` },
        tags: { name: 'transition' },
        responseCallback: http.expectedStatuses(200, 409),
      },
    );
    if (response.status === 200) transitionsDone.add(1);
    else if (response.status === 409) transitionConflicts.add(1);
    check(response, { 'moved or lost the race': (r) => r.status === 200 || r.status === 409 });
  }
  sleep(2);
}
export { waiterLoop as waiter };
