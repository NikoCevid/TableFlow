# Pilot plan

Goal: one or two real cafés use TableFlow Lite for real guests for several
weeks, with the old way of working always available, so we learn what
breaks before more venues rely on it. There is no pilot venue yet; this is
the plan for when there is one.

Lite reminder for everyone involved: TableFlow takes orders. **It does not
take payments, issue receipts or fiscalise.** The venue's cash register stays
the only fiscal system; guests pay staff as before. An order is not a
receipt (the guest UI says so).

## Go / no-go before the first real guest

Every item is a yes, or the pilot does not start.

**Product and operations**

- [ ] Staging ran for at least two weeks with the release that goes to the
      pilot: CI green, e2e (all three modes) green, smoke green.
- [ ] Production environment provisioned in the EU (DEPLOYMENT.md), TLS,
      separate secrets, `ops verify` clean.
- [ ] Restore drill passed on production-like data (runbooks/restore.md);
      RPO/RTO measured and accepted (Q-05).
- [ ] Alerts deployed (`infrastructure/observability/alerts.yml`) and routed:
      `page` to a phone that someone answers during the venue's opening
      hours, `ticket` to e-mail. One test alert actually received.
- [ ] Someone is on call during every opening hour of the pilot venue
      (evenings and nights included), with access to the runbooks.
- [ ] SMTP provider configured; a password reset and an invitation e-mail
      actually received at the venue's addresses (and not in spam).
- [ ] Load test at the venue's expected peak passed on production sizing
      (k6, docs/TESTING.md).

**Legal (EXTERNAL VALIDATION REQUIRED, docs/PRIVACY.md)**

- [ ] DPA signed between TableFlow and the venue; sub-processor DPAs in place.
- [ ] Privacy information for guests and staff agreed and visible.
- [ ] The venue confirms, with its accountant, that QR orders do not change
      its fiscal obligations (the cash register still issues every receipt).

**The venue**

- [ ] Wi-Fi coverage at every table area and at the board.
- [ ] A dedicated tablet (or phone) for the board: always on charge, screen
      lock off while the board is open, a recent browser.
- [ ] Owner and managers have strong passwords of their own. A second factor
      is optional for them (A-192): offer it ("Moj račun"); whoever turns it on
      keeps the recovery codes somewhere safe (Q-07: there is no self-service
      reset of a lost factor).
- [ ] Staff trained (below), the fallback sheet printed and at the bar.

## Onboarding a venue (about two hours, on site)

The platform administrator does it in the **platform console** (README, "Adding
a new venue"), with the owner present. Nobody types a password for anyone else.

1. **Venue and owner**: "Dodaj lokal" → the type (Kafić/bar or Restoran) → the venue's data → the owner's e-mail.
   The owner scans the QR code shown once (24 hours) on their phone and sets a
   password; a second factor is optional ("Moj račun"). Legal data (legal name,
   OIB) in the wizard or later in "Postavke".
2. **Menu**: copy a similar venue's menu (with or without prices) or start
   empty, then fix it in "Meni i cijene": categories, products with prices
   (gross, as on the venue's price list), modifiers, photos. Check every price
   against the cash register's price list together with the owner: the order
   total is only informative, but guests will compare it with the receipt.
3. **Settings**: acceptance mode (MANUAL is the default: staff accept each
   order), guest session length, alarm for unaccepted orders.
4. **Floor plan and tables**: in "Tlocrt", lay the room out and add its tables
   with the numbers the staff use (each gets its QR code), then "Zaključaj i
   objavi". Print the QR codes ("Stolovi i QR"), place them, scan **every** code
   once with a phone to check it opens the right table.
5. **Staff**: in "Osoblje i prijave" add each manager and waiter; each scans
   their link once on the board tablet or their phone and sets a password.
   Someone who forgot theirs gets "Nova prijava" (it signs them out everywhere).
6. **Training (30 min)**: the board by tables and the list; accept, reject,
   cancel (with reason); sold out from a table's panel and from "Ponuda"; what
   the alarm means; what guests see; the fallback sheet
   (runbooks/venue-fallback.md), including the "stop ordering" switch. Do a full
   round with real phones: order, accept, deliver.
7. **Support contact** written on the fallback sheet.

The platform can keep setting the venue up afterwards (menu, tables, floor plan,
staff), audited as "Platforma (name)" in the owner's log; it never sees the
venue's orders, guests or reports.

## Manual check on a real tablet (floor plan and board)

The automated tests run in Chromium with touch emulated; these need a person
with the real devices. Do the list once on an **iPad (Safari)** and once on an
**Android tablet (Chrome)**, on the venue's Wi-Fi, signed in as a waiter, with a
second phone as the guest. Note the device, OS and browser version.

- [ ] **Set up as in service**: the tablet on its charger, automatic lock
      (auto-lock / screen timeout) **off** in the system settings. iOS and
      Android silence the alarm's sound once the screen locks, so a locked
      tablet misses orders without a sound. Every check below runs this way.
- [ ] **Touch**: a tap on a table opens its panel at once; a tap on the plan
      or the X closes it; buttons react to the first tap (no double tap, no
      zoom of the page); nothing on the plan moves when dragged.
- [ ] **Pinch zoom and pan**: two fingers zoom the plan smoothly around the
      fingers, one finger pans; the page itself does not zoom or scroll;
      "Cijeli tlocrt" brings the whole plan back.
- [ ] **Alarm sound**: switch the sound on (the bell); a guest order left
      unaccepted past the venue's threshold beeps and repeats; it stops once
      accepted. Check with the tablet's volume and silent switch as staff
      leave them, and after the tablet was locked and unlocked (iOS suspends
      audio: the bell shows it is off, switch it on again).
- [ ] **Screen stays on**: with the board open and on charge, the screen does
      not dim or lock for 15 minutes ("Zaslon ostaje upaljen" shows).
- [ ] **Sold out**: from a line in a table's panel and from "Ponuda" (no
      keyboard pops up when it opens); the guest's phone shows the product as
      sold out within a few seconds and cannot order it; "Poništi" brings it
      back.
- [ ] **Lost Wi-Fi**: turn the tablet's Wi-Fi off for a minute while a guest
      orders; the board says it is offline; Wi-Fi back on: within 30 s it says
      "Uživo" and shows the order, without a reload. Publish a changed plan
      (platform admin) while it is off: it shows once back.
- [ ] **New order seen from afar**: from 3 m away, a new table (amber with a
      thick edge, a pill with the count, a pulsing ring) is told apart from an
      accepted one (green, tick) and a free one (white), on the light board, in
      the venue's real light (A-191 c; `docs/design/screens/redesign/c-after/alarm-far.png`).
- [ ] **Alarm heard in a noisy venue**: during busy hours (music, guests,
      the coffee machine), with the volume as staff leave it, the alarm's
      beep is heard from 2–3 m by a waiter who is not looking at the tablet.
- [ ] **Plan readable from 2–3 m, in both lights**: table numbers and the
      three states (new, accepted, free) are read from 2–3 m once in daylight
      (sun on or near the screen, as where the tablet stands) and once in the
      venue's evening light (dimmed lamps, as in service).

## Running the pilot

- Week 1: one area of the venue (a few tables) or quiet hours only; the
  operator watches the dashboards during opening hours.
- Weeks 2–4: the whole venue, normal hours.
- Weekly call with the owner: problems, wishes, what staff do differently.
- **After every start or refresh of a tablet** (the waiters' board, the
  kitchen screen): tap the banner "Zvuk isključen — dodirnite za
  uključivanje". Browsers block sound until a tap; the banner stays until the
  sound really runs, and a new order would otherwise come in silently.

Watch (from metrics, no personal data):

| Signal                                              | Expectation                                                  |
| --------------------------------------------------- | ------------------------------------------------------------ |
| order creation failures / orders placed             | < 0.5 % (excluding refusals such as price changed or paused) |
| time from order to accepted (MANUAL)                | median < 2 min; `TableflowOrdersNotAccepted` rare            |
| board disconnected (staff report, realtime refused) | rare and short; polling covers it                            |
| fallback used                                       | count and reason every time (incident log)                   |
| guest complaints about totals vs receipt            | zero; any one is investigated (menu price out of date?)      |

### A restaurant: "kuhinjski tablet je pao" (A-205 phase 2)

For a venue with the kitchen flow. The kitchen's tablet is off, frozen, lost
or without network, and orders wait in "Prihvaćena" or "U pripremi".

1. **Tell the kitchen by voice**; the kitchen keeps cooking from what the
   waiters tell it.
2. **The owner or the manager** (never a waiter: the board does not offer it
   to them) opens the waiters' board on their own device. On a kitchen
   order they take the kitchen's steps:
   - "Počni pripremu (mimo kuhinje)" when the kitchen starts;
   - "Spremno (mimo kuhinje)" when the dish is ready.

   The waiter then serves it ("Posluženo") as usual.

3. Every such step is marked in the order's history as **outside the
   kitchen** and audited (`order.kitchen_step_outside`, with who did it).
   The owner can read them all in "Zapisnik promjena".
4. **Fix the tablet:** restart it, check the network. A paired kitchen
   tablet (A-205 phase 2e) needs no sign-in: it opens the kitchen screen by
   itself. Tap "Zvuk isključen — dodirnite za uključivanje". Once it works,
   the kitchen takes its steps again; nothing needs undoing.
   - **Lost, stolen or replaced:** the owner or a manager opens
     "Zaposlenici" → "Kuhinjski uređaji" and chooses "Opozovi" at once
     (the tablet loses access immediately; the managers get a security
     e-mail). Then "Upari kuhinjski tablet" for the new one.
   - Not used for 14 days, or 90 days after pairing, a tablet is signed out
     by itself: pair it again.
5. If it lasts more than one service, write it in the incident log (as the
   fallback above): when, how long, how many orders went outside the
   kitchen.

An order not served two hours after it was made is marked **"Zastarjelo"**
on the board. The manager serves it ("Posluženo") or cancels it with a
reason, so that it does not hold its table.

### A restaurant: setting up the kitchen (A-205 phase 2e)

1. The platform turns on "Kuhinjski tok" and, if drinks are served from the
   bar, "Stanice" for the restaurant (they are never on by themselves).
2. The owner or a manager sets "Gdje se priprema" on the menu's categories
   (Šank, Kuhinja), and on a product where it differs.
3. In "Zaposlenici" → "Kuhinjski uređaji": "Upari kuhinjski tablet", with a
   name ("Kuhinja 1"). On the kitchen tablet, scan the QR code (or open the
   link) within 10 minutes: it opens the kitchen screen. The link works once.
4. Tap the sound banner, place a test order with a dish, and take it through
   "Počni" and "Spremno" while a waiter serves it.

## Stop criteria

The pilot pauses (venue switches to the old way permanently until fixed) if:

- an order was lost (placed and confirmed to the guest, never on the board);
- data of one venue was visible to another (stop everything; incident and
  breach process, runbooks/incident.md);
- the venue had to use the fallback more than twice in a week because of us.

## After the pilot

A short written review: incidents, the numbers above, what the venue wants
changed, whether the fallback was ever needed and how it went. The decision
on more venues is made on that review, not on a date.
