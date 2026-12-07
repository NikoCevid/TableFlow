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

1. **Venue and owner**: "Dodaj kafić" → the venue's data → the owner's e-mail.
   The owner scans the QR code shown once (valid 7 days) on their phone and sets a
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
5. **Staff**: in "Osoblje i prijave" add each waiter (A-213: OWNER and WAITER are the only roles); each scans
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

## Test u lokalnoj mreži

A-211. Ovo je ručni test demoa na pravom tabletu (konobar) i mobitelu (gost) u
vlastitoj Wi-Fi mreži, prije prvog pravog lokala. Ponašanje aplikacije isto je
kao u običnom demou. Razlika je samo u tome kako je demo izložen:

- izložen je preko **HTTPS-a**, na **jednoj** LAN adresi računala;
- certifikat potpisuje lokalni CA koji Caddy stvara sam (`tls internal`);
- Postgres i Redis ostaju samo na računalu.

Nikad ne koristite javne tunele (ngrok, Cloudflare Tunnel) ni
`0.0.0.0`. Skripta odbija i `0.0.0.0` i javne adrese.

HTTPS je nužan. Zaključavanje ekrana (Wake Lock) i zvuk alarma rade samo na
sigurnom ishodištu (secure context). Obični `http://192.168.x.x` to nije.

**Što treba:**

- računalo s Docker Desktopom i Node.js-om;
- tablet (Xiaomi Redmi Pad 2, Chrome) i mobitel, oba na **istoj** Wi-Fi mreži
  kao računalo;
- na tabletu i mobitelu zaključavanje zaslona s PIN-om ili uzorkom. Android
  bez njega ne dopušta instalaciju CA certifikata. To nije isto što i
  automatsko zaključavanje, koje za test isključujete.

### 1. Pokretanje (računalo)

```
pnpm demo:up:lan
```

Isto radi dvoklik na `scripts/demo/start-lan.bat` (Windows) ili
`start-lan.command` (macOS).

- Skripta pronalazi privatnu LAN adresu računala (Wi-Fi) i ispisuje je.
- Ako računalo ima više adresa, ispiše ih i traži da odaberete:
  `pnpm demo:up:lan --ip 192.168.1.11` ili `start-lan.bat 192.168.1.11`.
- Port je 8443 (`--port` ga mijenja).
- Prvo pokretanje gradi web aplikaciju za tu adresu i traje nekoliko minuta.

Na kraju skripta ispisuje:

- adresu, npr. `https://192.168.1.11:8443/login`;
- poveznicu na CA certifikat i njegov SHA-256 otisak;
- naredbe za vatrozid;
- korisnike i poveznice gostiju;
- QR kod stola 1 u terminalu.

Javni dio CA-a skripta sprema u `.demo-lan/tableflow-demo-ca.crt`. Ključevi
ostaju u Docker volumenu `tableflow-demo_demo-lan-caddy`. Ni jedno ni drugo
nikad nije u repozitoriju (`.gitignore`).

Ako se LAN adresa promijeni (drugi Wi-Fi, DHCP), ponovno pokrenite
`pnpm demo:up:lan`. Web se tada ponovno gradi za novu adresu.

### 2. Windows vatrozid (PowerShell kao administrator)

Skripta na kraju ispisuje **točno** pravilo za adresu koju koristi:

- samo dolazni TCP na port 8443;
- samo na toj adresi i tom mrežnom sučelju;
- samo s uređaja iz iste podmreže;
- samo za profil koji Windows stvarno primjenjuje na to sučelje.

Pravilo se zove `TableFlow demo LAN <adresa>`. Kopirajte ga iz ispisa. Primjer
za kućni Wi-Fi s profilom Private:

```powershell
New-NetFirewallRule -DisplayName "TableFlow demo LAN 192.168.1.11" -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 8443 -LocalAddress 192.168.1.11 -RemoteAddress 192.168.1.0/24 `
  -InterfaceAlias "Wi-Fi" -Profile Private
Get-NetFirewallRule -DisplayName "TableFlow demo LAN 192.168.1.11" | Format-List DisplayName, Enabled, Profile, Direction, Action
```

Nikad ne isključujte vatrozid i ne dodajte pravilo za sve profile i sve
adrese.

Docker Desktop pri instalaciji ponekad doda vlastita pravila. Pogledajte ih:

```powershell
Get-NetFirewallRule -DisplayName "*Docker*" | Format-Table DisplayName, Enabled, Profile, Direction, Action
```

Ako neko od njih dopušta ulaz i na profilu **Public**, demo bi bio dostupan i
na javnoj mreži (kafić, hotel). Za vrijeme testa budite samo na kućnoj mreži
ili na vlastitom hotspotu.

**Poslije testa** zatvorite port. Naredbu ispisuje i skripta:

```powershell
Remove-NetFirewallRule -DisplayName "TableFlow demo LAN 192.168.1.11"
```

### 2a. Ako kućni router izolira uređaje: Windows Mobile hotspot

Neki routeri ne puštaju Wi-Fi uređaje da se vide međusobno (izolacija
klijenata, "AP isolation"). Primjer su neki HT routeri. Znak je ovaj: s
mobitela se ne otvara **ništa** na računalu, čak ni `python -m http.server` s
isključenim vatrozidom. Tada se tablet i mobitel spajaju na **hotspot
računala**, a ne na router. Internet nije potreban.

1. Na računalu otvorite **Postavke → Mreža i internet → Mobilna pristupna
   točka**. Uključite je, a pod "Svojstva" zapišite naziv mreže i lozinku.
2. Na tabletu i mobitelu spojite se na tu mrežu.
3. Na računalu, u PowerShellu, pronađite adresu hotspota. Obično je
   `192.168.137.1`, na sučelju "Lokalna veza* N" (Microsoft Wi-Fi Direct
   Virtual Adapter):

   ```powershell
   Get-NetIPAddress -AddressFamily IPv4 | Where-Object IPAddress -like '192.168.137.*'
   Get-NetConnectionProfile
   ```

   Hotspot sučelje obično **nema** mrežni profil, pa se ne pojavljuje u
   `Get-NetConnectionProfile`. Windows vatrozid na takvo sučelje primjenjuje
   profil **Public**. Pravilo se zato ograničava na to sučelje, tu adresu i
   podmrežu `192.168.137.0/24`.

4. Pokrenite demo za tu adresu: `pnpm demo:down:lan`, zatim
   `pnpm demo:up:lan --ip 192.168.137.1` (ili `start-lan.bat 192.168.137.1`).
   Web se gradi za novu adresu.
5. Pravilo vatrozida kopirajte iz ispisa skripte. Za hotspot ono izgleda
   ovako:

   ```powershell
   New-NetFirewallRule -DisplayName "TableFlow demo LAN 192.168.137.1" -Direction Inbound -Action Allow `
     -Protocol TCP -LocalPort 8443 -LocalAddress 192.168.137.1 -RemoteAddress 192.168.137.0/24 `
     -InterfaceAlias "Lokalna veza* 2" -Profile Public
   ```

6. **CA certifikat ostaje isti.** Caddy ga čuva u volumenu i njime potpisuje
   certifikat za novu adresu. Certifikat koji je već na uređajima vrijedi i
   dalje; otisak u ispisu je isti.
7. Prijava je na `https://192.168.137.1:8443/login`, a QR kodovi i poveznice
   gostiju koriste tu adresu.

Ako se hotspot ugasi i ponovno upali, adresa ili naziv sučelja mogu se
promijeniti. Tada ponovite korake 3–5.

Poslije testa:

- ugasite hotspot;
- uklonite pravilo: `Remove-NetFirewallRule -DisplayName "TableFlow demo LAN 192.168.137.1"`.

### 3. CA certifikat na tabletu i mobitelu

Certifikat se instalira **samo za ovaj test**. Uklonite ga čim završite.
Sve dok je instaliran, uređaj vjeruje svemu što ovaj CA potpiše.

**Android (Redmi Pad 2 i Android mobitel, Chrome).** Nazivi izbornika
razlikuju se po verziji HyperOS-a ili MIUI-ja. Ako ne nađete stavku, u
Postavkama potražite "certifikat".

1. U Chromeu otvorite `https://192.168.1.11:8443/tableflow-demo-ca.crt`.
2. Chrome upozorava da veza nije privatna, jer certifikat još nije
   instaliran. Dodirnite **Napredno → Nastavi na 192.168.1.11**. To je
   potrebno samo za ovo jedno preuzimanje.
3. Datoteka `tableflow-demo-ca.crt` sprema se u Preuzimanja.
4. Otvorite **Postavke → Lozinke i sigurnost** (ili **Sigurnost**) →
   **Privatnost / Više sigurnosnih postavki** → **Šifriranje i vjerodajnice**.
5. Dodirnite **Instaliraj certifikat → CA certifikat → Svejedno instaliraj**.
   Potvrdite PIN-om i odaberite `tableflow-demo-ca.crt` iz Preuzimanja.
6. Provjerite instalaciju u **Šifriranje i vjerodajnice → Pouzdane
   vjerodajnice → Korisnik**. Treba postojati **"Caddy Local Authority – …
   ECC Root"**. Dodirnite ga: SHA-256 otisak mora biti jednak ispisu
   skripte.
7. Potpuno zatvorite Chrome (iz popisa nedavnih aplikacija) i ponovno ga
   otvorite. `https://192.168.1.11:8443/login` sada se otvara bez
   upozorenja, s lokotom.

**iPhone (Safari), ako je mobitel gosta iPhone:**

1. U Safariju otvorite istu poveznicu. Nakon upozorenja dodirnite **Prikaži
   detalje → posjeti web-mjesto**, pa **Dopusti** preuzimanje profila.
2. **Postavke → Općenito → VPN i upravljanje uređajem** → profil →
   **Instaliraj**.
3. **Postavke → Općenito → Informacije → Postavke povjerenja certifikata** →
   uključite potpuno povjerenje za "Caddy Local Authority".

**Uklanjanje poslije testa:**

- Android: **Pouzdane vjerodajnice → Korisnik → Caddy Local Authority →
  Ukloni**. Nemojte koristiti "Izbriši vjerodajnice", jer briše **sve**
  korisničke certifikate.
- iPhone: **VPN i upravljanje uređajem →** profil → **Ukloni profil**.
- Računalo:
  - `pnpm demo:down:lan`;
  - ako CA više ne treba ni za sljedeći test,
    `docker volume rm tableflow-demo_demo-lan-caddy` i brisanje mape
    `.demo-lan`. Sljedeći `demo:up:lan` tada stvara **novi** CA, koji
    treba ponovno instalirati.

Web aplikacija šalje HSTS zaglavlje, ali preglednici HSTS ne pamte za IP
adrese. Zato na uređajima ne ostaje ništa osim certifikata koji ste sami
instalirali.

### 4. Test, korak po korak

**Priprema:**

- Za korak 13 (tlocrt) tlocrt mora postojati. Demo ga nema, a slaže ga samo
  platforma. Na računalu se prijavite kao `admin@tableflow.test`, otvorite
  **Kafić Demo → Tlocrt**, postavite stolove 1–3 i odaberite **Zaključaj i
  objavi**.
- QR listovi za ispis (korak 16) imaju sliku samo za kodove izdane
  **nakon** pokretanja `demo:up:lan`. Seed ne sprema slike. Zato prije
  koraka 16 kao platforma (`admin@tableflow.test`), u **Kafić Demo → Stolovi i
  QR → QR**, za stolove 1–3 odaberite **Zamijeni QR kod**. Novi kod sadrži LAN adresu.
  Stari kod još kratko vrijedi (prijelazno razdoblje), zatim prestaje.
- Lozinka za sve korisnike je `tableflow-dev-password`. MFA je u demou
  isključen.
- **E-mailovi se u demou NE šalju** (A-213), samo se zapisuju u dnevnik
  API-ja. Link pozivnice ili nove prijave vidi se na ekranu, u prozoru s
  linkom i QR kodom ("Nije poslan e-mailom…"); svaki poslani e-mail je u
  `pnpm demo:logs api`.

Upišite uređaj, verziju Androida ili HyperOS-a, verziju Chromea i datum. Za
svaki korak ispunite stupce "Stvarno" i "Prošlo/palo".

| #   | Korak                                                                                                                                                      | Očekivano                                                                                                                              | Stvarno | Prošlo/palo | Napomena |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----------- | -------- |
| 1   | Pokretanje: `pnpm demo:up:lan` (ili `start-lan.bat`), pravilo vatrozida dodano                                                                             | Ispis adrese `https://<LAN IP>:8443`, otiska CA-a, korisnika i QR koda; `docker ps` pokazuje samo `<LAN IP>:8443` i `127.0.0.1:5434`   |         |             |          |
| 2   | Instalacija CA na tablet i mobitel (odjeljak 3)                                                                                                            | Otisak jednak ispisu; `https://<LAN IP>:8443/login` se otvara bez upozorenja, s lokotom                                                |         |             |          |
| 3   | Ploča na tabletu: prijava kao `waiter@kafic-demo.test`, **Otvori narudžbe**                                                                                | Ploča "Narudžbe", stanje veze **Uživo**                                                                                                |         |             |          |
| 4   | Postavke tableta: na punjaču, automatsko zaključavanje (vrijeme isključivanja zaslona) **isključeno**, glasnoća medija visoka, način "Ne ometaj" isključen | Zaslon ne gasne; "Zaslon ostaje upaljen" se prikazuje                                                                                  |         |             |          |
| 5   | Dodir na oznaku "Zvuk isključen — dodirnite za uključivanje"                                                                                               | Oznaka nestaje, zvono pokazuje da je zvuk uključen                                                                                     |         |             |          |
| 6   | Gost skenira QR kod stola 1 mobitelom (s terminala ili ispisa)                                                                                             | Otvara se meni stola 1 na `https://<LAN IP>:8443/…/menu`, bez upozorenja                                                               |         |             |          |
| 7   | Gost naruči proizvod s napomenom ("Bez šećera") i pošalje                                                                                                  | Gost: "Narudžba je poslana" i broj; tablet: kartica se pojavi **bez osvježavanja** u stupcu novih, s napomenom                         |         |             |          |
| 8   | Alarm: narudžbu ne dirajte dulje od praga lokala (60 s)                                                                                                    | Kartica postaje alarmna (narančasta, pulsira), čuje se zvučni signal koji se ponavlja; nakon nekog vremena oznaka "Eskalirano"         |         |             |          |
| 9   | Prihvat: **Prihvati** na kartici                                                                                                                           | Alarm i zvuk prestaju; kartica u stupcu prihvaćenih                                                                                    |         |             |          |
| 10  | Gost vidi uživo                                                                                                                                            | Na mobitelu, bez osvježavanja, "Narudžba je prihvaćena"                                                                                |         |             |          |
| 11  | Odbijanje s razlogom: gost pošalje novu narudžbu; **Odbij → Artikl je upravo rasprodan. → Da, odbij**                                                      | Bez razloga ništa se ne šalje; s razlogom kartica je otkazana; gost vidi "otkazana" i razlog                                           |         |             |          |
| 12  | Rasprodano jednim dodirom: iz ploče stola ili **Ponuda**, jedan proizvod označite rasprodanim                                                              | Nema skočne tipkovnice; na mobitelu gosta proizvod je rasprodan u nekoliko sekundi i ne može se naručiti; **Poništi** ga vraća         |         |             |          |
| 13  | Tlocrt (A-199): na ploči **Tlocrt**; dodir na stol, dva prsta (pinch), jedan prst (pomicanje)                                                              | Dodir otvara ploču stola odmah; pinch glatko zumira oko prstiju, stranica se ne zumira; **Cijeli tlocrt** vraća cijeli plan            |         |             |          |
| 14  | Prekid Wi-Fi-ja na tabletu 1 min; za to vrijeme gost naruči; Wi-Fi natrag                                                                                  | Ploča kaže da je izvan mreže; nakon povratka u 30 s **Uživo** i nova narudžba, bez osvježavanja                                        |         |             |          |
| 15  | Zaključavanje zaslona tableta (tipka), 1 min, otključavanje                                                                                                | Ploča se oporavi (**Uživo**, narudžbe ažurne). Ako je zvono isključeno ili se vrati oznaka zvuka: jedan dodir. Upišite što se dogodilo |         |             |          |
| 16  | Ispis QR lista: kao voditelj **Stolovi i QR → Ispiši QR kodove** (nakon "Zamijeni QR kod", vidi pripremu)                                                  | Na listu su QR kodovi stolova; skeniran mobitelom svaki otvara pravi stol na `https://<LAN IP>:8443`                                   |         |             |          |

**Kraj testa:**

1. `pnpm demo:down:lan`, ili dvoklik na `scripts/demo/stop-lan.bat`.
2. Uklonite pravila vatrozida (odjeljak 2, za hotspot 2a) i ugasite hotspot
   ako ste ga koristili.
3. Uklonite CA s tableta i mobitela (odjeljak 3).
4. Upišite rezultate i otvorite zadatak za svaki korak koji je pao.

Obični `pnpm demo:up` (localhost) nakon toga radi kao i prije. Ne pokrećite
ga dok LAN demo radi: oba koriste iste spremnike.

## Narudžba za prazan stol (A-212 D)

Na ploči stigne narudžba za stol za kojim nema nikoga (netko je otišao s
otvorenim menijem, poslao je fotografiju QR koda ili se šali).

**Konobar:**

1. Pogleda stol. Ako za njim nema nikoga, na narudžbi odabere **Odbij** i
   razlog **"Nema nikoga za stolom"**.
2. Time je gotovo. Narudžba je odbijena, a sesija s koje je poslana završava
   odmah. Gost na mobitelu vidi da je narudžba odbijena jer za stolom nije bilo
   nikoga i da treba ponovno skenirati QR kod. Ostali gosti za tim stolom
   nastavljaju normalno.
3. Ako se za stolom ipak netko pojavi, samo ponovno skenira QR kod i naruči.

**Ako se ponavlja** (nekoliko puta u večeri za isti stol), konobar javlja
voditelju smjene, a voditelj:

1. u **Stolovi i QR** odabere **Zamijeni QR kod** za taj stol: fotografirani
   kod prestaje vrijediti; ispiše se novi i stavi na stol;
2. do zamjene konobar (ili voditelj) može **pauzirati naručivanje** na tom
   stolu: na ploči **Tlocrt** → dodir na stol → **Pauziraj naručivanje na
   stolu N**. Gost tada vidi da je naručivanje pauzirano i da pozove konobara.
   Istim mjestom (**Nastavi naručivanje na stolu N**) se vraća. Pauza se odmah vidi na
   svim pločama i u **Stolovi i QR**.

**Novi stol** dodan u **Stolovi i QR** odmah se pojavi na tlocrtu: pokraj
stola koji je kopiran ili blizu ostalih stolova tog prostora. Ako u prostoriji
nema mjesta, stavlja se u zonu **"Novi stolovi"** na dnu tlocrta; voditelj ga
kasnije premjesti u uređivaču tlocrta.

**Što sustav ne radi:** ne blokira nikoga po IP adresi (svi gosti na Wi-Fiju
lokala dijele istu adresu), ne traži od gosta ništa više od skeniranja.
Sesija gosta i bez toga sama istječe nakon 30 minuta bez aktivnosti i najkasnije
nakon 3 sata (oboje u **Postavke lokala**). Narudžba koju lokal još obrađuje
zadržava sesiju dok je gost prati.

## Stol od narudžbe do "Dovršeno" (A-212 C)

Boje stola na tlocrtu (uz svaku ide i ikona i riječ):

- **bijelo**: nema narudžbe;
- **crveno, treperi, zvono, "Nova (2)"**: stigla je narudžba koju još nitko
  nije prihvatio (uz smanjeno kretanje ne treperi, nego ima dvostruki rub);
  nakon praga alarma piše **"Čeka N min"**;
- **žuto, kvačica, "Prihvaćeno"**: narudžba je prihvaćena i čeka da se odnese;
- **opet bijelo** nakon **"Dovršeno"**.

**Konobar:**

1. Dodirne crveni stol (ili na **Popisu** pogleda tiket stola). Sve nove
   narudžbe tog stola su na **jednom tiketu**, i kad ih je poslalo više gostiju.
   **Prihvati** prihvaća sve. Pojedinu narudžbu i dalje može **odbiti** na
   njezinoj kartici.
2. Ako jedna narudžba ne prođe (netko ju je u međuvremenu promijenio ili
   otkazao), ona je na tiketu označena s **"Nije prihvaćena"** i razlogom.
   Ostale ostaju prihvaćene. Konobar je pogleda i odluči ponovno.
3. Kad odnese narudžbe na stol: **Dovršeno** (na kartici stola ili na Popisu
   uz prihvaćene narudžbe tog stola) → **Da, dovršeno**. Narudžbe idu u
   **Završeno danas** (na dnu Popisa, otvara se dodirom), stol je opet bijel.
   U **Završeno danas** svaka narudžba ima oznaku s ikonom i bojom:
   **Dostavljena** (zelena kvačica), **Odbijena** (crveni križić; odbijena
   prije prihvata) ili **Otkazana** (siva prekrižena kružnica; otkazana
   nakon prihvata). Dostavljene su prve. Odbijene i otkazane su ispod njih u
   sklopljenoj skupini **Odbijene i otkazane (N)**, koja se otvara dodirom.
   Tamo konobar vidi što je gost pročitao kad pita gdje mu je narudžba.
4. Gosti za stolom na mobitelu vide da je narudžba dostavljena; za novu
   narudžbu ponovno skeniraju QR kod. Ako za stolom još čeka neprihvaćena
   narudžba, dijalog to kaže; ta narudžba ostaje, a gost koji ju je poslao
   i dalje je prati.

Prihvaćena narudžba više ne nestaje sama nakon 15 minuta: ostaje žuta dok
konobar ne pritisne **Dovršeno** (ili je ne otkaže).

## Provjera lokacije gosta (A-213 B15)

Postavka je po kafiću i **zadano isključena**. Uključuje je samo platform
admin, u postavkama kafića, uz položaj kafića i polumjer. Prvi pilot kreće
bez nje. Uključuje se tek za test u nastavku, i to dogovoreno s vlasnikom.

**Polumjer: najmanje 100–150 m.** Zadano je 150 m. Mobitel u zatvorenom
prostoru (zidovi, strop, susjedne zgrade) često ne dobije GPS, nego položaj
procijeni iz Wi-Fi mreža i baznih stanica. Ta procjena zna odstupati
desetke, a ponekad i stotine metara. Kad mobitel sam javi da je njegova
točnost lošija od polumjera, ishod je **"nepoznato"**: gost ne može naručiti
dok ga konobar ne propusti. Zato je manji polumjer više "nepoznatih" gostiju
i više posla konobaru, a ne bolja zaštita. Ispod 100 m ne preporučujemo.

**Položaj kafića** se upisuje kao geografska širina i dužina ulaza ili sredine
lokala (npr. očitano s karte na licu mjesta). Terasa mora biti unutar
polumjera.

### Test u pravom kafiću (prije nego se uključi za stalno)

Cilj je izmjeriti koliko gostiju dobije "nepoznato" i koliko puta konobar
mora propuštati. Dok ne vidimo te brojke, ponašanje "nepoznatog" ostaje
kakvo jest: nema narudžbe dok konobar ne propusti stol.

1. **Priprema:** platform admin upiše položaj i polumjer 150 m, uključi
   provjeru za tri do pet večeri s uobičajenom gužvom, uključujući barem
   jedan petak ili subotu. Konobari znaju gdje je gumb za propuštanje: na
   ploči **Tlocrt** dodir na stol pa **Dopusti naručivanje bez lokacije (stol N)**.
2. **Na licu mjesta, prvu večer:** s dva-tri različita mobitela (iPhone i
   Android, Wi-Fi lokala uključen i isključen) sjednite za stol u
   najdaljem kutu, za stol do prozora i na terasu. Za svaki pokušaj zapišite
   ishod ("u kafiću", "izvan", "nepoznato").
3. **Svake večeri:** konobar na listić uz ploču crticom bilježi svako
   propuštanje i, ako gost kaže, razlog ("nepoznato", "odbio lokaciju",
   "piše da je izvan").
4. **Na kraju svake večeri**, operater broji ishode iz baze (samo brojevi,
   bez sesija i bez gostiju; koordinate se ionako nigdje ne spremaju):

   ```sql
   -- Ishod po sesiji za tu večer. Spremljen je zadnji ishod: gost koji je
   -- prvo dobio "nepoznato", a u drugom pokušaju prošao, broji se kao INSIDE.
   SELECT location_outcome, count(*)
     FROM guest_sessions
    WHERE venue_id = '<venue id>'
      AND created_at >= '<početak večeri>' AND created_at < '<kraj večeri>'
    GROUP BY 1 ORDER BY 1;

   -- Koliko puta je konobar propuštao stol i koliko je sesija time prošlo.
   SELECT count(*) AS propustanja, sum((after->>'sessions')::int) AS sesija
     FROM audit_logs
    WHERE venue_id = '<venue id>' AND action = 'table.location_pass'
      AND created_at >= '<početak večeri>' AND created_at < '<kraj večeri>';
   ```

   Sesije gostiju brišu se 30 dana nakon isteka (`GUEST_SESSION_RETENTION_DAYS`),
   pa brojite na kraju večeri, a ne na kraju pilota.

5. **Zapišite po večeri:** broj sesija s provjerom; udio `UNAVAILABLE`
   ("nepoznato") i `STAFF_ALLOWED` (propustio konobar); broj propuštanja s
   listića i iz audita; prijave gostiju ili konobara.
6. **Odluka (zajedno s vlasnikom):** ako "nepoznato" ili propuštanja
   opterećuju konobare (npr. više od jednog propuštanja na deset stolova u
   večeri), prvo povećajte polumjer i ponovite test. Ako ni to ne pomogne,
   provjera za taj kafić ostaje isključena. Promjena ponašanja za
   "nepoznato" je zasebna odluka, na temelju ovih brojki.

Pravna procjena provjere lokacije nije dio ovog testa: **EXTERNAL VALIDATION
REQUIRED** (docs/PRIVACY.md).

## Running the pilot

- Week 1: one area of the venue (a few tables) or quiet hours only; the
  operator watches the dashboards during opening hours.
- Weeks 2–4: the whole venue, normal hours.
- Weekly call with the owner: problems, wishes, what staff do differently.
- **After every start or refresh of the waiters' board** on a tablet or a
  phone: tap the banner "Zvuk isključen — dodirnite za uključivanje".
  Browsers block sound until a tap; the banner stays until the sound really
  runs, and a new order would otherwise come in silently.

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
