# Ugovor o obradi osobnih podataka

> **NACRT ZA PRAVNIKA. Nije za potpis.** Predložak prema čl. 28. Opće uredbe o
> zaštiti podataka (GDPR). Opisuje kako aplikacija stvarno radi. Pravnik ga
> nije pregledao i ne tvrdi se da je obrada usklađena s propisima. Polja u
> uglatim zagradama treba popuniti, a napomene „Za pravnika” ukloniti.

**Voditelj obrade (kafić):** [NAZIV], OIB [OIB], [ADRESA], kontakt za zaštitu podataka: [IME, E-MAIL, TELEFON]

**Izvršitelj obrade (pružatelj usluge TableFlow):** [NAZIV], OIB [OIB], [ADRESA], kontakt za zaštitu podataka: [E-MAIL]

Ovaj je ugovor Prilog 1 Ugovoru o korištenju usluge TableFlow od [DATUM].

> Za pravnika: potvrditi podjelu uloga. Pružatelj bi mogao biti samostalni voditelj za dio obrade, na primjer za sigurnosne zapise ili račune svojih administratora.

## 1. Predmet i trajanje

Izvršitelj za voditelja obrađuje osobne podatke potrebne za naručivanje sa stola. Obrada traje koliko i ugovor o korištenju, a nakon njega do brisanja prema članku 10. Opis obrade je u Dodatku A.

## 2. Upute voditelja

1. Izvršitelj obrađuje podatke samo prema dokumentiranim uputama voditelja. Upute su ovaj ugovor, postavke kafića u aplikaciji i pisani zahtjevi voditelja.
2. Ako smatra da uputa krši propise, izvršitelj o tome odmah obavještava voditelja.
3. Izvršitelj podatke ne prodaje i ne koristi za oglašavanje ni za praćenje gostiju.

## 3. Povjerljivost

Pristup podacima imaju samo osobe kojima treba za rad i koje su se obvezale na povjerljivost. Administrator platforme može uređivati kafić u njegovo ime. Takve se radnje bilježe, a vlasnik ih vidi u zapisima o radnjama.

## 4. Sigurnost obrade

Izvršitelj primjenjuje mjere iz Dodatka B. Smije ih mijenjati ako se razina zaštite ne smanjuje.

## 5. Podizvršitelji

1. Voditelj odobrava podizvršitelje iz Dodatka C.
2. Novog podizvršitelja izvršitelj najavljuje pisano najmanje [BROJ] dana unaprijed. Voditelj se u tom roku može usprotiviti.
3. Izvršitelj podizvršiteljima ugovorom nameće iste obveze zaštite podataka i voditelju odgovara za njihov rad.

## 6. Prijenos izvan EU-a

Podaci se čuvaju u EU-u, u regijama iz Dodatka C. Neki su podizvršitelji društva iz SAD-a ili su s njima povezani.

> Za pravnika: provjeriti osnovu prijenosa za Supabase, Backblaze i Sentry (odluka o primjerenosti, standardne ugovorne klauzule) i treba li procjena učinka prijenosa.

## 7. Prava ispitanika

1. Zahtjev koji primi izravno izvršitelj prosljeđuje voditelju u roku od [BROJ] dana i ne odgovara umjesto njega bez upute.
2. Izvršitelj voditelju pomaže ovako:
   - **Gosti** nemaju račun, pa aplikacija ne može sama prepoznati čije su narudžbe. Gost kafiću navodi stol i približno vrijeme, a kafić pronalazi narudžbu.
   - **Napomenu u narudžbi** vlasnik briše sam, gumbom „Obriši napomenu”.
   - **Osoblje** može dobiti izvoz svojih podataka, ispravak imena i e-maila te pseudonimizaciju računa. To na zahtjev radi izvršitelj.

> Za pravnika: je li pseudonimizacija dovoljna kao brisanje za bivše osoblje? U zapisima o radnjama ostaju oznaka korisnika, otisak IP adrese i vrsta preglednika.

## 8. Povreda osobnih podataka

1. Izvršitelj o povredi obavještava voditelja bez nepotrebnog odgađanja, najkasnije [BROJ] sati nakon što za nju sazna, na kontakt s početka ugovora.
2. Obavijest sadrži ono što je tada poznato: što se dogodilo, koje podatke i koliko osoba obuhvaća, moguće posljedice i poduzete mjere. Ostalo se dostavlja naknadno.
3. Nadzorno tijelo i ispitanike obavještava voditelj. Izvršitelj mu u tome pomaže.

## 9. Pomoć i nadzor

1. Izvršitelj pomaže voditelju pri procjeni učinka na zaštitu podataka i savjetovanju s nadzornim tijelom.
2. Izvršitelj daje informacije potrebne za dokazivanje obveza iz čl. 28. i omogućuje reviziju, najavljenu [BROJ] dana unaprijed, najviše [BROJ] puta godišnje, osim nakon povrede.
3. Troškove revizije snosi [STRANA].

## 10. Brisanje i povrat po prestanku

1. Po prestanku ugovora izvršitelj, prema izboru voditelja, vraća ili briše osobne podatke u roku od [BROJ] dana, osim onih koje mora čuvati prema propisima.
2. Podaci u sigurnosnim kopijama baze ostaju šifrirani dok kopije ne isteknu. Rok: **Za pravnika**.

> Za pravnika i izvršitelja: aplikacija danas nema automatsko brisanje cijelog kafića, a zapisi o radnjama i povijest narudžbi u bazi se ne mogu mijenjati redovnim putem. Rok i postupak treba dogovoriti prije potpisa. Kopije slika menija čuvaju se bez roka i za njih treba pravilo.

## 11. Završne odredbe

[ODGOVORNOST, MJERODAVNO PRAVO I NADLEŽNOST UPISUJE PRAVNIK, USKLAĐENO S GLAVNIM UGOVOROM]

| Za voditelja (kafić)    | Za izvršitelja          |
| ----------------------- | ----------------------- |
| [IME, FUNKCIJA, POTPIS] | [IME, FUNKCIJA, POTPIS] |

## Dodatak A: opis obrade

**Svrha:** primanje i posluživanje narudžbi sa stola, rad osoblja u aplikaciji, zaštita od zlouporabe.

**Ispitanici:** gosti kafića, osoblje i vlasnik kafića.

| Podaci                                                                             | Ispitanici | Rok čuvanja                                                                                                                                            |
| ---------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sesija za stolom: otisak slučajne oznake, stol, vremena                            | gosti      | briše se nakon isteka, u roku iz postavke (postavka `GUEST_SESSION_RETENTION_DAYS`, zadano 30 dana), osim ako je uz nju narudžba; tada **Za pravnika** |
| IP adresa, samo kao otisak s tajnim ključem (HMAC)                                 | gosti      | kao sesija (postavka `GUEST_SESSION_RETENTION_DAYS`, zadano 30 dana)                                                                                   |
| Narudžba: stol, proizvodi, količine, cijene, vremena, stanje                       | gosti      | **Za pravnika:** rok nije određen                                                                                                                      |
| Napomena uz narudžbu ili stavku (slobodan tekst)                                   | gosti      | od narudžbe (postavka `ORDER_NOTE_RETENTION_DAYS`, zadano 30 dana), ili prije na zahtjev                                                               |
| Ishod provjere lokacije i vrijeme, samo ako je kafić uključi. Položaj se ne sprema | gosti      | kao sesija                                                                                                                                             |
| Ime, e-mail, jezik, uloga, otisak lozinke, drugi faktor prijave                    | osoblje    | dok račun postoji, zatim pseudonimizacija; **Za pravnika:** rok nije određen                                                                           |
| Prijave: vremena, otisak IP adrese, vrsta preglednika                              | osoblje    | **Za pravnika:** rok nije određen u postavkama                                                                                                         |
| Zapisi o radnjama: tko, što i kada, otisak IP adrese, vrsta preglednika            | osoblje    | **Za pravnika:** rok nije određen                                                                                                                      |
| Pozivnice: e-mail i uloga                                                          | osoblje    | **Za pravnika:** rok nije određen; e-mail se zamjenjuje pri pseudonimizaciji                                                                           |

**Posebne kategorije:** ne traže se. Gost ih ipak može upisati u napomenu, na primjer alergiju. Uz polje piše da se za alergije može obratiti konobaru.

> Za pravnika: odrediti rokove za narudžbe, prijave, zapise o radnjama, pozivnice i sigurnosne kopije, potvrditi rok za napomene i pravnu osnovu za podatak o zdravlju u napomeni. Navedeni su samo rokovi koji postoje kao postavka; oni se mogu promijeniti. Provjera lokacije zadano je isključena i ne uključuje se prije pravnog mišljenja.

## Dodatak B: tehničke i organizacijske mjere

- **Odvojenost kafića:** svaki redak u bazi pripada jednom kafiću, a pristup tuđim podacima sprječavaju i aplikacija i pravila u samoj bazi.
- **Šifriranje prijenosa:** promet preko interneta ide kroz HTTPS, a veza s bazom kroz TLS s provjerom certifikata.
- **Lozinke i tajne:** lozinke se spremaju kao Argon2id otisak, oznake sesija i QR kodova kao SHA-256 otisak, a tajna drugog faktora šifrirana (AES-256-GCM).
- **Pristup:** uloge s najmanjim potrebnim ovlastima; drugi faktor obavezan je administratorima platforme; prijava se može opozvati odmah.
- **Zaštita od zlouporabe:** ograničen broj zahtjeva i pokušaja prijave.
- **Zapisi:** radnje osoblja i platforme bilježe se i ne mogu se naknadno mijenjati. Dnevnici aplikacije ne sadrže IP adrese, e-mail, oznake prijave ni sadržaj napomena.
- **Dojave o greškama:** prije slanja uklanjaju se osobni podaci; preglednik gosta ne šalje ništa izravno trećoj strani.
- **Sigurnosne kopije:** dnevno, šifrirane ključem koji nije na poslužitelju, kod drugog pružatelja; vraćanje se provjerava vježbom.
- **Automatsko brisanje** prema rokovima iz Dodatka A.

> Za pravnika i izvršitelja: ovo su svojstva softvera i predviđenog postavljanja. Prije potpisa provjeriti da su na stvarnom poslužitelju i uključena (docs/DEPLOYMENT.md, odjeljak 11).

## Dodatak C: podizvršitelji

| Podizvršitelj | Svrha                                 | Podaci                                                                            | Mjesto čuvanja |
| ------------- | ------------------------------------- | --------------------------------------------------------------------------------- | -------------- |
| Supabase      | baza podataka i slike menija          | svi iz Dodatka A                                                                  | EU (Frankfurt) |
| Hetzner       | poslužitelj na kojem aplikacija radi  | svi iz Dodatka A dok se obrađuju; na poslužitelju ostaju samo postavke i dnevnici | EU (Njemačka)  |
| Brevo         | slanje e-maila za lozinku i pozivnicu | e-mail osoblja, poveznica, naziv kafića                                           | EU             |
| Sentry        | dojave o greškama, ako su uključene   | vrsta i mjesto greške; osobni se podaci uklanjaju prije slanja                    | EU (Frankfurt) |
| Backblaze     | sigurnosne kopije                     | svi iz Dodatka A, šifrirani ključem koji Backblaze nema                           | EU (Amsterdam) |

> Za pravnika: upisati pune nazive i sjedišta društava iz njihovih ugovora o obradi i priložiti te ugovore. Nijedan još nije sklopljen. Regije su planirane i potvrđuju se pri otvaranju računa.
