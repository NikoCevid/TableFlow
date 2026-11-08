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
- [ ] Owner and managers enrolled with a second factor; recovery codes kept
      somewhere safe (Q-07: there is no self-service reset of a lost factor).
- [ ] Staff trained (below), the fallback sheet printed and at the bar.

## Onboarding a venue (about two hours, on site)

1. **Account**: platform admin creates the venue (`POST /platform/venues`);
   the owner accepts the invitation, sets a password, enrols the second
   factor. Legal data (legal name, OIB) entered by the owner.
2. **Settings**: acceptance mode (MANUAL is the default: staff accept each
   order), guest session length, alarm for unaccepted orders.
3. **Menu**: categories, products with prices (gross, as on the venue's
   price list), modifiers, photos. Check every price against the cash
   register's price list together with the owner: the order total is only
   informative, but guests will compare it with the receipt.
4. **Tables and QR codes**: create tables with the numbers the staff use;
   print the QR codes, place them, scan **every** code once with a phone to
   check it opens the right table.
5. **Staff**: invite managers and waiters; each signs in on the board device.
6. **Training (30 min)**: accept → in preparation → ready → delivered;
   cancelling (with reason); what the alarm means; what guests see; the
   fallback sheet (runbooks/venue-fallback.md), including the "stop ordering"
   switch. Do a full round with real phones: order, accept, deliver.
7. **Support contact** written on the fallback sheet.

## Manual check on a real tablet (floor plan and board)

The automated tests run in Chromium with touch emulated; these need a person
with the real devices. Do the list once on an **iPad (Safari)** and once on an
**Android tablet (Chrome)**, on the venue's Wi-Fi, signed in as a waiter, with a
second phone as the guest. Note the device, OS and browser version.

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
- [ ] **New order seen from afar**: from 3 m away, a new table (orange, pill,
      pulsing ring) is told apart from an accepted one (teal, tick) and a
      free one, in the venue's real light.

## Running the pilot

- Week 1: one area of the venue (a few tables) or quiet hours only; the
  operator watches the dashboards during opening hours.
- Weeks 2–4: the whole venue, normal hours.
- Weekly call with the owner: problems, wishes, what staff do differently.

Watch (from metrics, no personal data):

| Signal                                              | Expectation                                                  |
| --------------------------------------------------- | ------------------------------------------------------------ |
| order creation failures / orders placed             | < 0.5 % (excluding refusals such as price changed or paused) |
| time from order to accepted (MANUAL)                | median < 2 min; `TableflowOrdersNotAccepted` rare            |
| board disconnected (staff report, realtime refused) | rare and short; polling covers it                            |
| fallback used                                       | count and reason every time (incident log)                   |
| guest complaints about totals vs receipt            | zero; any one is investigated (menu price out of date?)      |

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
