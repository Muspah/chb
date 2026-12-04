# chb

https://stops.gtfs.be

## Haltes bewerken (curatoren)

Alles begint in het detailpaneel: klik een halte op de kaart of zoek ze op. De regels zelf (welk type,
wanneer groeperen, namen) staan in *Business Rules CHB* in de ndov-repo; de ?-knopjes in de viewer vatten
ze samen.

### 1. Eén halte: het formulier "Bewerken"

Bijna elke wijziging gebeurt hier. Eén keer opslaan wijzigt alles samen (`chb.update_stop`).

| veld | StopPlace | quay |
|---|---|---|
| Interne naam | ja (niet bij een wrapper: wijzig de quay) | ja |
| Type | ja | alleen in een wrapper; onder een echte StopPlace wijzig je het type op die StopPlace |
| Publieke code | nee | ja |
| Ouder-id / "kies ouder" | onder een general hangen of eraf halen | naar een andere StopPlace verplaatsen; leeg = loskoppelen in een nieuwe wrapper |

Het type van een quay is altijd dat van zijn StopPlace. Een gekozen type geeft quays zonder modus
meteen de bijbehorende modus (`busStation` → `bus`, `tramStation` → `tram`, `ferryStop` → `ferry`). Een
quay met een andere modus blijft zoals hij is; past het type daar niet bij, dan weigert de database het
(UC006): verplaats dan de quay.

### 2. Attributen

Losse sleutels en waarden onder het formulier. Gebruik ze voor vertaalde namen (`name_nl`, `name_fr`,
`name_de`, ...) en andere vrije sleutels. Het blok "Namen" toont ze alleen. Type, naam, code en ouder
horen in het formulier, niet hier.

### 3. Meerdere haltes: de werkbalk

- **Groeperen**: losse quays of wrappers worden één nieuwe StopPlace met het gekozen type (ook de
  ontbrekende modi van de quays); echte StopPlaces komen onder een nieuwe general.
- **Samenvoegen**: dubbele objecten (dezelfde fysieke paal uit twee bronnen) worden er één. Iets anders
  dan verplaatsen.
- **Nieuwe StopPlace** en **wrapper promoveren**: een structuur van nul opbouwen.

De werklijsten onder Review openen telkens de halte in het detailpaneel; daar werk je verder met het
formulier.

**Vuistregel:** eigenschappen van één halte → "Bewerken". Haltes samen in of uit een structuur →
Groeperen of Samenvoegen. Attributen alleen voor namen en vrije sleutels.

### Wat de import doet met je wijzigingen

Een gekozen type en een aangevulde modus blijven staan tot de import echt iets anders ziet (bv. nieuwe
ritten met een andere modus). Dan wint de import, en de geschiedenis van de halte toont het met de
notitie `overrides curatie`.
