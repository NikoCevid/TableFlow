# Legal drafts

**EXTERNAL VALIDATION REQUIRED.** Everything here is a draft for a lawyer. No
lawyer has read it, and nothing here claims that TableFlow or a café complies
with any law. Do not sign either document, or send it to a café as final,
before a lawyer has finished it.

| File                                                    | What                                              | Language |
| ------------------------------------------------------- | ------------------------------------------------- | -------- |
| [ugovor-s-kaficem.md](ugovor-s-kaficem.md)              | the service contract between TableFlow and a café | Croatian |
| [ugovor-o-obradi.md](ugovor-o-obradi.md)                | the data processing agreement (GDPR Art. 28)      | Croatian |
| `apps/web/src/lib/legal/privacy.ts`, page `/privatnost` | the privacy policy guests and staff read          | hr, en   |
| `apps/web/src/lib/legal/terms.ts`, page `/uvjeti`       | the terms of use                                  | hr, en   |

## How to use the drafts

- `[IN CAPITALS IN BRACKETS]` is a value we do not have or a decision nobody
  has made. Nothing was filled in by guessing.
- **Za pravnika** marks a question for the lawyer. Remove these notes from the
  final text.
- A retention period is named only where a setting decides it and the software
  deletes by it (notes, guest sessions). Everywhere else the drafts say "Za
  pravnika" and the pages "Rok čuvanja još se utvrđuje." (A-219). What the
  software does today without a setting (sign-ins, backups) is in
  [PRIVACY.md](../PRIVACY.md), for the lawyer to decide on.
- What the documents say about the software (what is stored, for how long, how
  it is protected) is taken from [PRIVACY.md](../PRIVACY.md) and
  [SECURITY.md](../SECURITY.md). When the software changes, the two pages, the
  DPA and PRIVACY.md change in the same commit.

## What the owner has to supply

1. The operator's company name, OIB, address and the e-mail for privacy requests:
   for the pages in `env/web.env` (`LEGAL_*`, [ENVIRONMENT.md](../ENVIRONMENT.md)),
   and for both documents. Staging and production do not start without them
   (A-219); in development the pages show "nije upisano".
2. For each café: legal name, OIB, address and contact, entered in its settings
   on the platform. The guest reads them on both pages after scanning a code.
3. The price, the term and the notice period.
4. The retention settings, if the lawyer asks for something other than 30 days.

When the texts have been approved, the notice "Nacrt" on the two pages is removed
and the date of the text is changed, in the same files.
