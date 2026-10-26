# Rezervni način rada za lokal (kad TableFlow ne radi)

Ovaj list je za **osoblje lokala**. Ispišite ga i držite uz šank. Dio na kraju
("Za operatera") je za nas.

TableFlow je samo kanal za narudžbe. **Vaša blagajna i fiskalizacija rade kao
i uvijek**, neovisno o TableFlowu: gost plaća konobaru, račun izdaje vaša
blagajna. Narudžba u TableFlowu nije račun. Kad TableFlow ne radi, radite
kao prije TableFlowa i ništa ne morate naknadno upisivati.

## Kada prijeći na rezervni način

- Ploča s narudžbama se ne učitava ili piše **"Niste povezani"** dulje od
  2–3 minute, a internet u lokalu radi.
- Gosti javljaju da ne mogu poslati narudžbu ili da im meni ne radi.
- Tablet/mobitel za narudžbe je pokvaren, ispražnjen ili nema interneta.
- Ne stižete pratiti narudžbe (gužva) pa ne želite nove narudžbe preko QR-a.
- Mi (TableFlow) javimo da imamo smetnju.

## Što napraviti (2 minute)

1. **Zaustavite naručivanje preko QR koda** (vlasnik ili manager):
   admin → **Pregled** → **"Zaustavi naručivanje preko QR koda"** → **"Da,
   zaustavi"**. Gosti tada na mobitelu vide da naruče kod konobara, a na
   ploči piše da je naručivanje zaustavljeno.
   Ako se admin ne može otvoriti, preskočite ovaj korak.
2. **Postavite karticu "Naručite kod konobara"** na šank ili na stolove
   (držite nekoliko ispisanih uz ovaj list).
3. **Primajte narudžbe usmeno**, kao prije. Naplata ide kroz blagajnu kao i
   uvijek.
4. Narudžbe koje su gosti **već poslali** prije smetnje: ako se ploča može
   otvoriti, pogledajte ih tamo; ako ne može, pitajte goste za stolovima
   koji su skenirali QR je li im narudžba stigla.

## Kad sve opet radi

1. Otvorite ploču i pogledajte narudžbe koje čekaju ili su u pripremi.
   Narudžbe koje ste u međuvremenu poslužili na stari način **otkažite**
   (razlog npr. "posluženo tijekom smetnje"; otkazivanje narudžbe koja je
   već u pripremi ili spremna smije samo vlasnik ili manager).
2. Ponovno uključite naručivanje: admin → **Pregled** → **"Ponovno uključi
   naručivanje"** → **"Da, uključi"**. Stolovi koje ste pauzirali
   pojedinačno ostaju pauzirani dok ih ne uključite na stranici Stolovi.
3. Maknite kartice "Naručite kod konobara".

## Narudžba čeka predugo (alarm na ploči)

Ploča glasno upozorava kad narudžba nije prihvaćena na vrijeme. Najčešći
razlozi nisu kvar:

- tablet je zaključan ili ugašen ekran: držite ploču otvorenu u prvom planu,
  na punjaču (na većini uređaja ploča sama drži ekran budnim dok je otvorena);
- tablet je izgubio Wi-Fi: provjerite ikonu i natpis "Niste povezani";
- nitko nije uz ploču: dogovorite tko u smjeni prati ploču.

Ako ne možete pratiti narudžbe, zaustavite naručivanje (korak 1 gore).

## Prije svake smjene (30 sekundi)

- Tablet napunjen, na punjaču, ploča otvorena i prijavljena.
- Na ploči nema natpisa "Niste povezani".
- Ovaj list i kartice "Naručite kod konobara" su uz šank.

## Kontakt za pomoć

- TableFlow podrška: **\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_** (upisuje operater pri uvođenju)
- Odgovorna osoba u lokalu: **\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_\_**

---

## Za operatera (TableFlow)

- Ovaj list se predaje i prolazi s osobljem pri uvođenju lokala
  (docs/PILOT.md), s ispisanim karticama "Naručite kod konobara".
- Kod svake smetnje koja pogađa lokale (`page` alarmi; runbooks/incident.md)
  **prvo** javi lokalima da prijeđu na ovaj način rada, tek onda istražuj.
  Kad Redis ne radi, gosti ionako ne mogu naručiti (zaštita od spama radi
  "fail closed"; runbooks/redis-outage.md).
- Zaustavljanje za cijeli lokal je `venues.ordering_enabled`; svaka promjena
  je u audit logu (`venue.updated`, before/after). Alarm
  `TableflowVenueOrderingPaused` (metrika `tableflow_venues_ordering_paused`)
  javlja kad je naručivanje zaustavljeno dulje od 12 sati: nazovi lokal, možda
  su ga zaboravili ponovno uključiti.
- `TableflowOrdersNotAccepted` / `TableflowOrderWaitingVeryLong`: nazovi
  lokal, gotovo uvijek je to tablet, ne sustav.
